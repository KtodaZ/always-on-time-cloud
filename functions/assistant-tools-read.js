"use strict";

// Read tools: upcoming alarms, event search and explanations, calendars, settings and history.
// They answer from the phone's latest snapshot and the account's synced records.

const z = require("zod");

const {
  DAY_MS, HISTORY_DAYS, SNAPSHOT_WINDOW_DAYS, readDevices, readValues, refs, toMillis,
} = require("./assistant-data");
const {
  PAUSED_UNTIL, PREFERENCE_NAMES, RETIRED_PREFERENCES, isRecordId,
} = require("./assistant-records");
const {
  SETTINGS, describePause, leadTimesText, parseStored, tidyLeadTimes,
} = require("./assistant-settings");
const {
  ToolError, basedOn, basis, calendarName, cleanText, formatTime, isoLocal, minutesLabel, parseTime, quoted,
  resolveCalendar, resolveEvent, searchEvents, shortKey, windowNote,
} = require("./assistant-snapshot");
const {
  accountEmails, hasPlus, latestSnapshot, requireSnapshot, result,
} = require("./assistant-tool-context");

const MAX_LIST = 100;
const MAX_EVENTS = 20;
// find_events without a query lists the schedule: next LIST_DEFAULT_DAYS days, at most MAX_SCHEDULE events.
const MAX_SCHEDULE = 60;
const LIST_DEFAULT_DAYS = 7;
// get_alarm_history summary reads at most this many of the newest entries.
const SUMMARY_READ_LIMIT = 500;
// A title needs this many alarms in the window before the summary counts it on its own line.
const SUMMARY_MIN_ALARMS = 3;
const MAX_HISTORY = 50;
// How many of the newest history entries one call reads, before filtering by days and title.
const HISTORY_READ_LIMIT = MAX_HISTORY * 4;
const MAX_RANGE_DAYS = SNAPSHOT_WINDOW_DAYS + 1;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const eventInputs = {
  event: z.string().max(80).optional().describe("Event key (e_...) from find_events or list_upcoming_alarms; the short form shown in results works too."),
  googleCalendarId: z.string().max(300).optional().describe("Google Calendar calendarId (e.g. the user's email for their primary calendar)."),
  googleEventId: z.string().max(1100).optional().describe("Google Calendar event id. For one occurrence of a recurring event use the instance id (seriesId_20261020T150000Z)."),
  recurringEventId: z.string().max(1100).optional().describe("Google recurringEventId of an occurrence, if the connector gave one."),
  originalStartTime: z.string().max(40).optional().describe("Google originalStartTime (dateTime or date) of an occurrence, if the connector gave one."),
};

function alarmView(alarm, snapshot) {
  return {
    at: isoLocal(alarm.at, snapshot.timeZone),
    atMillis: alarm.at,
    kind: alarm.kind,
    minutes: alarm.minutes,
    source: alarm.source,
    ...(alarm.ruleIds ? {ruleIds:alarm.ruleIds} : {}),
    ...(alarm.label ? {label:alarm.label} : {}),
    ...(alarm.style ? {style:alarm.style} : {}),
    status: alarm.status,
  };
}

function eventView(event, snapshot) {
  const cal = snapshot.calendars.find((item) => item.key && item.key === event.calendarKey);
  return {
    eventKey: event.eventKey,
    seriesKey: event.seriesKey,
    calendarKey: event.calendarKey,
    calendar: cal?.name || null,
    ...(cal?.color ? { calendarColor: cal.color } : {}),
    title: event.title,
    start: isoLocal(event.start, snapshot.timeZone),
    end: Number.isFinite(event.end) ? isoLocal(event.end, snapshot.timeZone) : null,
    allDay: event.allDay,
    recurring: event.recurring,
    rsvp: event.rsvp,
    ...(event.silencedByRules ? {silencedByRules:event.silencedByRules} : {}),
    alarms: event.alarms.map((alarm) => alarmView(alarm, snapshot)),
    ...(event.skippedByKeyword ? { skippedByKeyword: event.skippedByKeyword } : {}),
  };
}

const keyNote = (event) => (event.eventKey ? ` [${shortKey(event.eventKey)}]` : " [no key: change it in the app]");

function alarmDescription(alarm) {
  if (alarm.kind === "travel") return alarm.minutes ? `${alarm.minutes} min before leaving` : "time to leave";
  return minutesLabel(alarm.minutes ?? 0);
}

const SOURCE_TEXT = {
  app: "the app's default lead times",
  calendar: "the calendar's lead times",
  series: "the rule for this recurring series",
  event: "a setting for this occurrence only",
  travel: "the travel plan",
};

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function durationMinutes(event) {
  return Number.isFinite(event.end) && event.end > event.start ? Math.round((event.end - event.start) / 60000) : null;
}

function durationText(minutes) {
  if (minutes === null) return "";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function ringText(event) {
  if (event.skippedByKeyword) return `alarms off: the title contains ${quoted(event.skippedByKeyword)}`;
  if (event.silencedByRules?.length && !event.alarms.length) return "silenced by a rule";
  const parts = [];
  const of = (status) => event.alarms.filter((alarm) => alarm.status === status).map(alarmDescription).join(", ");
  if (of("on")) parts.push(`rings ${of("on")}`);
  if (of("paused")) parts.push(`paused: ${of("paused")}`);
  if (of("off")) parts.push(`turned off: ${of("off")}`);
  if (of("past")) parts.push(`already rang: ${of("past")}`);
  return parts.length ? parts.join("; ") : "no alarms";
}

/**
 * One history row per alarm. A phone and a tablet on the same account each write their own row
 * for the same ring, so rows for the same title, time and lead time collapse; any phone's
 * response counts (dismissing on one phone stops the alarm on the others).
 */
function dedupeHistory(entries) {
  const RANK = { dismissed: 4, snoozed: 3, interrupted: 2, missed: 1 };
  const rank = (entry) => RANK[String(entry.action ?? "").toLowerCase()] ?? 0;
  const byAlarm = new Map();
  for (const entry of entries) {
    const key = `${entry.title}\u0000${entry.scheduledTime}\u0000${entry.leadTimeMinutes ?? ""}`;
    const seen = byAlarm.get(key);
    if (!seen) { byAlarm.set(key, { ...entry }); continue; }
    if (rank(entry) > rank(seen)) Object.assign(seen, { action: entry.action, actionTime: entry.actionTime });
    seen.snoozeCount = Math.max(seen.snoozeCount, entry.snoozeCount);
  }
  return [...byAlarm.values()];
}

function summarizeHistory(entries, days) {
  const alarms = dedupeHistory(entries);
  const count = (action) => alarms.filter((entry) => String(entry.action ?? "").toLowerCase() === action).length;
  const totals = {
    alarms: alarms.length,
    dismissed: count("dismissed"),
    missed: count("missed"),
    otherOrOpen: 0,
    hadSnooze: alarms.filter((entry) => entry.snoozeCount > 0).length,
  };
  totals.otherOrOpen = totals.alarms - totals.dismissed - totals.missed;
  // Patterns count occurrences (an event's start), not rings: one meeting with three lead times is one.
  const occurrence = (entry) => (Number.isFinite(entry.eventStartTime) ? entry.eventStartTime
    : entry.scheduledTime + (entry.leadTimeMinutes ?? 0) * 60000);
  const byTitle = new Map();
  for (const entry of alarms) {
    const row = byTitle.get(entry.title) ?? { title: entry.title, occurrences: new Map() };
    const at = occurrence(entry);
    const seen = row.occurrences.get(at) ?? { snoozed: false, missed: false };
    if (entry.snoozeCount > 0) seen.snoozed = true;
    if (String(entry.action ?? "").toLowerCase() === "missed") seen.missed = true;
    row.occurrences.set(at, seen);
    byTitle.set(entry.title, row);
  }
  const titles = [...byTitle.values()].map(({ title, occurrences }) => {
    const list = [...occurrences.values()];
    return { title, occurrences: list.length, snoozed: list.filter((o) => o.snoozed).length, missed: list.filter((o) => o.missed).length };
  }).filter((row) => row.occurrences >= SUMMARY_MIN_ALARMS && (row.snoozed || row.missed))
    .sort((a, b) => (b.snoozed + b.missed) - (a.snoozed + a.missed) || b.occurrences - a.occurrences).slice(0, 10);
  const lines = [
    `Alarm summary, last ${plural(days, "day")} (an alarm that rang on several phones counts once; approximate):`,
    `- ${plural(totals.alarms, "alarm")}: ${totals.dismissed} dismissed, ${totals.missed} missed${totals.otherOrOpen ? `, ${totals.otherOrOpen} other or still open` : ""}. ${totals.hadSnooze} of them were snoozed first.`,
  ];
  if (titles.length) {
    lines.push(`Events on ${SUMMARY_MIN_ALARMS} or more occasions with a snooze or a missed alarm:`);
    for (const row of titles) lines.push(`- ${quoted(row.title)}: ${row.occurrences} times, snoozed on ${row.snoozed}, missed on ${row.missed}`);
  }
  lines.push("These are counts of what the alarms recorded, not of whether the user arrived on time.");
  return { lines, totals, titles };
}

const TOOLS = [
  {
    name: "list_upcoming_alarms",
    title: "Upcoming alarms",
    description: `Alarms that will ring in a time range (default: the next 24 hours), in ring order, for events on watched calendars up to ${SNAPSHOT_WINDOW_DAYS} days ahead. Times without an offset are in the phone's time zone. Answers questions like "what rings tomorrow?". Turned-off alarms are left out unless includeOff is true.`,
    inputSchema: {
      from: z.string().max(40).optional().describe("Start, ISO 8601 (e.g. 2026-10-20 or 2026-10-20T09:00). Default: now."),
      to: z.string().max(40).optional().describe(`End, ISO 8601. Default: 24 hours after from. At most ${MAX_RANGE_DAYS} days after from.`),
      calendar: z.string().max(300).optional().describe("Only this calendar: its key, name, or Google calendarId."),
      includeOff: z.boolean().optional().describe("Also list alarms that are turned off for their event."),
    },
    annotations: READ,
    scope: "read",
    async handler(ctx, args) {
      const snapshot = await requireSnapshot(ctx);
      const now = ctx.now();
      const from = args.from ? parseTime(args.from, snapshot.timeZone, "from") : now;
      const to = args.to ? parseTime(args.to, snapshot.timeZone, "to") : from + DAY_MS;
      if (to <= from) throw new ToolError("to must be after from.");
      if (to - from > MAX_RANGE_DAYS * DAY_MS) throw new ToolError(`The range can be at most ${MAX_RANGE_DAYS} days.`);
      const calendar = args.calendar ? resolveCalendar(snapshot, args.calendar, { accountEmails: await accountEmails(ctx) }) : null;
      const alarms = [];
      for (const event of snapshot.events) {
        if (calendar && event.calendarKey !== calendar.key) continue;
        for (const alarm of event.alarms) {
          if (alarm.at < from || alarm.at >= to || alarm.status === "past") continue;
          if (!args.includeOff && alarm.status === "off") continue;
          alarms.push({ alarm, event });
        }
      }
      alarms.sort((a, b) => a.alarm.at - b.alarm.at);
      const shown = alarms.slice(0, MAX_LIST);
      const range = `${formatTime(from, snapshot.timeZone)} and ${formatTime(to, snapshot.timeZone)}`;
      const lines = [basis(snapshot, now)];
      if (!shown.length) {
        const on = calendar ? ` on ${calendar.calendar?.name ? quoted(calendar.calendar.name) : "that calendar"}` : "";
        lines.push(`No alarms ring between ${range}${on} on watched calendars. An event may be on a calendar the app doesn't watch (see list_calendars) or filtered out by RSVP or all-day settings.`);
      } else {
        lines.push(`${plural(alarms.length, "alarm")} between ${range}${alarms.length > shown.length ? ` (first ${shown.length} shown)` : ""}:`);
        for (const { alarm, event } of shown) {
          const status = alarm.status === "paused" ? " (paused)" : alarm.status === "off" ? " (off)" : "";
          lines.push(`- ${formatTime(alarm.at, snapshot.timeZone)}: ${quoted(event.title)}, ${alarmDescription(alarm)}${status}${keyNote(event)}`);
        }
      }
      if (snapshot.windowEnd && to > snapshot.windowEnd) {
        lines.push(windowNote(snapshot));
      }
      return result(lines.join("\n"), {
        basedOn: basedOn(snapshot),
        timeZone: snapshot.timeZone,
        total: alarms.length,
        alarms: shown.map(({ alarm, event }) => ({
          ...alarmView(alarm, snapshot), title: event.title, eventKey: event.eventKey,
          seriesKey: event.seriesKey, calendar: calendarName(snapshot, event.calendarKey),
        })),
      });
    },
  },
  {
    name: "find_events",
    title: "Find events",
    description: `Searches event titles on watched calendars (up to ${SNAPSHOT_WINDOW_DAYS} days ahead; the phone may share fewer) and returns their keys and alarms. Without a query it lists the schedule instead: every event in the range (default the next ${LIST_DEFAULT_DAYS} days) with start, length and how its alarms ring, events without alarms included, for reviewing a week. Use the keys with explain_alarm, set_event_alarms or set_series_alarms. It only knows titles, times and invitation responses; it isn't a free/busy view of calendars the app doesn't watch.`,
    inputSchema: {
      query: z.string().min(1).max(100).optional().describe("Words from the event title (all must match, any case). Leave out to list every event in the range."),
      from: z.string().max(40).optional().describe("Earliest start, ISO 8601. Default: now."),
      to: z.string().max(40).optional().describe(`Latest start, ISO 8601. Default: the end of the phone's window with a query, ${LIST_DEFAULT_DAYS} days after from without one.`),
      calendar: z.string().max(300).optional().describe("Only this calendar: its key, name, or Google calendarId."),
    },
    annotations: READ,
    scope: "read",
    async handler(ctx, args) {
      const snapshot = await requireSnapshot(ctx);
      const now = ctx.now();
      const from = args.from ? parseTime(args.from, snapshot.timeZone, "from") : now;
      const listing = !args.query;
      const to = args.to ? parseTime(args.to, snapshot.timeZone, "to") : listing ? from + LIST_DEFAULT_DAYS * DAY_MS : Infinity;
      if (to <= from) throw new ToolError("to must be after from.");
      if (listing && to - from > MAX_RANGE_DAYS * DAY_MS) throw new ToolError(`The range can be at most ${MAX_RANGE_DAYS} days.`);
      const calendar = args.calendar ? resolveCalendar(snapshot, args.calendar, { accountEmails: await accountEmails(ctx) }) : null;
      const inRange = snapshot.events.filter((event) => (event.end ?? event.start) >= from && event.start <= to
        && (!calendar || event.calendarKey === calendar.key));
      if (listing) return listSchedule(snapshot, now, inRange, from, to);
      const matches = searchEvents(inRange, args.query);
      const shown = matches.slice(0, MAX_EVENTS);
      const lines = [basis(snapshot, now)];
      if (!shown.length) {
        lines.push(`No matching event on watched calendars. ${windowNote(snapshot)} It may be further out or on a calendar the app doesn't watch; list_calendars shows which calendars are watched.`);
      } else {
        lines.push(`${plural(matches.length, "matching event")}${matches.length > shown.length ? ` (first ${MAX_EVENTS} shown)` : ""}:`);
        for (const event of shown) {
          const name = calendarName(snapshot, event.calendarKey);
          lines.push(`- ${quoted(event.title)}: ${formatTime(event.start, snapshot.timeZone)}${name ? `, ${quoted(name)}` : ""}${event.recurring ? ", repeats" : ""}; ${ringText(event)}${keyNote(event)}`);
        }
      }
      return result(lines.join("\n"), {
        basedOn: basedOn(snapshot),
        total: matches.length,
        events: shown.map((event) => eventView(event, snapshot)),
      });
    },
  },
  {
    name: "explain_alarm",
    title: "Explain an event's alarms",
    description: "Explains when an event's alarms ring and which setting decides each one (this occurrence, its recurring series, its calendar, the app default, or a travel plan), or why it has none. Travel alarms are shown by ring time and minutes before leaving; the arrival target (Arrive early) and trip length aren't shared. Name the event by key or by Google Calendar ids; a series key explains its next occurrence.",
    inputSchema: eventInputs,
    annotations: READ,
    scope: "read",
    async handler(ctx, args) {
      const snapshot = await requireSnapshot(ctx);
      const now = ctx.now();
      const resolved = resolveEvent(snapshot, args, { accountEmails: await accountEmails(ctx), seriesMeansNext: true, now });
      const event = resolved.event;
      if (!event) {
        return result(`${basis(snapshot, now)}\nThat event isn't in what the phone shared. ${windowNote(snapshot)} Events that have already ended aren't in the upcoming list — call get_alarm_history to see whether an alarm rang, was snoozed, dismissed, or missed. Otherwise it may be beyond that window, on a calendar the app doesn't watch, or filtered out (declined invitations or all-day events, depending on settings). list_calendars shows which calendars ring.`, { found: false });
      }
      const ruleIds = [...new Set([...(event.silencedByRules ?? []), ...event.alarms.flatMap(a => a.ruleIds ?? [])])];
      const ruleKey = id => id.startsWith("r_") ? id : `r_${id}`;
      const ids = [event.eventKey, event.seriesKey, event.calendarKey, ...ruleIds.map(ruleKey)].filter(isRecordId);
      const docs = await Promise.all(ids.map((id) => refs.values(ctx.db, ctx.uid).doc(id).get()));
      // Only connector writes carry updatedAt; values a phone wrote are already on that phone.
      const ruleSentences = Object.fromEntries(docs.filter(doc => doc.exists && doc.id.startsWith("r_")).map(doc => {
        const rule = parseStored(doc.data().payload);
        return [doc.id, rule ? require("./assistant-alarm-rules").sentence(rule, snapshot.calendars) : doc.id];
      }));
      const describeRule = id => quoted(ruleSentences[ruleKey(id)] ?? id);
      const pending = docs.some((doc) => doc.exists && (toMillis(doc.data().updatedAt) ?? 0) > snapshot.valuesAppliedThrough);
      const devices = await readDevices(ctx.db, ctx.uid);
      const calendar = calendarName(snapshot, event.calendarKey);
      const lines = [basis(snapshot, now), `${quoted(event.title)}: ${formatTime(event.start, snapshot.timeZone)}${calendar ? ` on ${quoted(calendar)}` : ""}${event.recurring ? " (repeats)" : ""}.`];
      if (event.silencedByRules?.length) lines.push(`Silenced by rules: ${event.silencedByRules.map(describeRule).join(", ")}.`);
      if (!event.alarms.length && !event.silencedByRules?.length) {
        lines.push("It has no alarms: its settings leave no lead times. Use set_event_alarms or set_series_alarms to add some.");
      }
      if (event.skippedByKeyword) {
        lines.push(`Its alarms are off because the title contains ${quoted(event.skippedByKeyword)}, which is on the "Skip events containing" list. set_event_alarms or set_series_alarms with mode "set" makes it ring anyway; removing the word with update_settings brings back every event it turned off.`);
      }
      for (const alarm of event.alarms) {
        const source = alarm.source === "rule" ? `rule ${alarm.ruleIds?.map(describeRule).join(", ") ?? "shared by the phone"}` : alarm.source === "calendar" && calendar ? `the ${quoted(calendar)} calendar's lead times` : SOURCE_TEXT[alarm.source] ?? "the app";
        const status = alarm.status === "off" ? (event.skippedByKeyword ? "; off because of the skip list" : "; turned off for this event")
          : alarm.status === "paused" ? `; paused (alarms are ${describePause(snapshot.paused.until, snapshot.timeZone)})`
            : alarm.status === "past" ? "; already passed" : "";
        lines.push(`- ${formatTime(alarm.at, snapshot.timeZone, { timeOnly: true })}: ${alarmDescription(alarm)}${alarm.label ? ` · ${quoted(alarm.label)}` : ""}${alarm.style === "notification" ? " · notification" : ""}, from ${source}${status}.`);
      }
      lines.push("Own occurrence or series choices beat rules. Otherwise, rules combine with the calendar and app defaults; a Don’t ring rule wins over added rings.");
      if (pending) lines.push("A newer change to this event's settings hasn't reached the phone yet; refresh or confirm_change will show when it has.");
      const data = { found: true, event: eventView(event, snapshot), pendingChange: pending };
      // `plus` is reported by phones with Plus benefits (subscribed, or while Plus is free).
      if (event.alarms.some((alarm) => alarm.kind === "travel") && !hasPlus(devices)) {
        ctx.count("plusGate");
        lines.push("Leave times use the travel estimate saved on the phone; live traffic updates need Always On Time Plus.");
      }
      return result(lines.join("\n"), data);
    },
  },
  {
    name: "list_calendars",
    title: "Calendars on the phone",
    description: "Every calendar on the phone, watched or not, with its alarm settings and key. Local-only calendars are listed but can only be changed in the app. Adding a calendar account happens in the phone's settings, not here.",
    inputSchema: {},
    annotations: READ,
    scope: "read",
    async handler(ctx) {
      const snapshot = await requireSnapshot(ctx);
      // Ring-through is an Android-only calendar override that the snapshot doesn't carry, so it
      // comes from the calendar's synced record.
      const keys = [...new Set(snapshot.calendars.map((calendar) => calendar.key).filter(Boolean))];
      const records = await readValues(ctx.db, ctx.uid, keys);
      const ringsThrough = (calendar) => Boolean(calendar.key) && parseStored(records[calendar.key])?.overrides?.ringThroughDnd === true;
      const lines = [basis(snapshot, ctx.now())];
      const kind = (type) => (type === "com.google" ? "Google" : type === "LOCAL" || !type ? "local" : /exchange/i.test(type) ? "Exchange" : "other");
      for (const calendar of snapshot.calendars) {
        const settings = [];
        if (Array.isArray(calendar.leadTimes)) settings.push(`rings ${leadTimesText(tidyLeadTimes(calendar.leadTimes))}`);
        if (calendar.enabled === false) settings.push("alarms off");
        if (calendar.rsvpFilter) settings.push(`invitations: ${calendar.rsvpFilter.replace(/_/g, " ")}`);
        if (calendar.includeAllDay !== null) settings.push(`all-day events ${calendar.includeAllDay ? "ring" : "skipped"}`);
        if (ringsThrough(calendar)) settings.push("rings through Do Not Disturb");
        const key = calendar.key ? ` [${shortKey(calendar.key)}]` : " [local only: change it in the app]";
        lines.push(`- ${quoted(calendar.name || "Unnamed")} (${kind(calendar.accountType)}): ${calendar.watched ? "watched" : "not watched"}${settings.length ? `; ${settings.join("; ")}` : ""}${key}`);
      }
      if (!snapshot.calendars.length) lines.push("The phone reported no calendars. The app may not have calendar permission; open_in_app(\"permissions\") helps fix that.");
      return result(lines.join("\n"), {
        basedOn: basedOn(snapshot),
        calendars: snapshot.calendars.map((calendar) => ({
          key: calendar.key, name: calendar.name || null, accountType: calendar.accountType, watched: calendar.watched,
          leadTimes: calendar.leadTimes, enabled: calendar.enabled, rsvpFilter: calendar.rsvpFilter,
          includeAllDay: calendar.includeAllDay, ringsThroughDoNotDisturb: ringsThrough(calendar), changeable: Boolean(calendar.key),
          ...(calendar.color ? { color: calendar.color } : {}),
        })),
      });
    },
  },
  {
    name: "get_settings",
    title: "App settings",
    description: "The app-wide alarm, snooze, spoken-alarm and appearance settings synced to the user's account. Settings not listed use the app's default. Sounds and voices are chosen on the phone (open_in_app \"settings/sounds\"). Travel settings, including the app-wide Arrive early, aren't shared here (open_in_app \"travel\").",
    inputSchema: {},
    annotations: READ,
    scope: "read",
    async handler(ctx) {
      const recordIds = [...PREFERENCE_NAMES].filter((name) => !RETIRED_PREFERENCES.has(name)).map((name) => `p_${name}`);
      const values = await readValues(ctx.db, ctx.uid, recordIds);
      const settings = {};
      const lines = [];
      for (const [field, setting] of Object.entries(SETTINGS)) {
        const stored = parseStored(values[`p_${setting.record}`]);
        if (stored === null) continue;
        const shown = setting.decode ? setting.decode(stored) : stored;
        settings[field] = shown;
        lines.push(`- ${setting.label}: ${setting.describe ? setting.describe(shown) : Array.isArray(shown) ? leadTimesText(tidyLeadTimes(shown)) : typeof shown === "string" ? cleanText(shown) : shown}`);
      }
      const paused = parseStored(values[`p_${PAUSED_UNTIL}`]);
      if (paused !== null) settings.alarmsPausedUntil = paused;
      const text = lines.length
        ? `Synced settings (others use the app default):\n${lines.join("\n")}`
        : "No app-wide settings have been synced yet, so the app defaults apply (or the phone hasn't synced them).";
      return result(text, { settings, raw: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) });
    },
  },
  {
    name: "get_alarm_history",
    title: "Alarm history",
    description: `What happened to alarms in the last 1-${HISTORY_DAYS} days: when each rang, snoozes, and how it was dismissed, per phone. Answers "did I snooze my 9am yesterday?". With summary true it returns counts instead (alarms, dismissed, snoozed, missed, and the events snoozed or missed most), counting an alarm that rang on several phones once; use that to review patterns.`,
    inputSchema: {
      days: z.number().int().min(1).max(HISTORY_DAYS).optional().describe(`How many days back (default 7, at most ${HISTORY_DAYS}).`),
      query: z.string().max(100).optional().describe("Only events whose title contains these words."),
      summary: z.boolean().optional().describe("Return counts for the period instead of each alarm."),
    },
    annotations: READ,
    scope: "read",
    async handler(ctx, args) {
      const now = ctx.now();
      const days = args.days ?? 7;
      const snapshot = await latestSnapshot(ctx);
      const timeZone = snapshot?.timeZone ?? "UTC";
      // At most the newest HISTORY_READ_LIMIT entries in the window; the title filter runs here.
      const page = await refs.history(ctx.db, ctx.uid).where("createdAt", ">=", now - days * DAY_MS)
        .orderBy("createdAt", "desc").limit(args.summary ? SUMMARY_READ_LIMIT : HISTORY_READ_LIMIT).get();
      let entries = page.docs.map((doc) => parseStored(doc.data().payload))
        .filter((entry) => entry && typeof entry === "object" && Number.isFinite(entry.scheduledTime))
        .map((entry) => ({
          ...entry,
          title: cleanText(entry.title),
          deviceName: cleanText(entry.deviceName, 100) || null,
          action: cleanText(entry.action, 40) || null,
          snoozeCount: Number.isInteger(entry.snoozeCount) ? entry.snoozeCount : 0,
          snoozeMinutes: Number.isInteger(entry.snoozeMinutes) ? entry.snoozeMinutes : null,
        }));
      entries = searchEvents(entries, args.query).sort((a, b) => b.scheduledTime - a.scheduledTime);
      if (args.summary) {
        if (!entries.length) {
          return result(`No alarm history in the last ${plural(days, "day")}${args.query ? " for that title" : ""}. History syncs from phones signed in to the account.`, { timeZone, summary: null });
        }
        const summary = summarizeHistory(entries.map((entry) => ({
          ...entry, leadTimeMinutes: Number.isInteger(entry.leadTimeMinutes) ? entry.leadTimeMinutes : null,
        })), days);
        const partial = page.docs.length >= SUMMARY_READ_LIMIT;
        if (partial) summary.lines.push(`Based on the newest ${SUMMARY_READ_LIMIT} history entries, so older days are incomplete.`);
        return result(summary.lines.join("\n"), { timeZone, days, partial, summary: { ...summary.totals, titles: summary.titles } });
      }
      const shown = entries.slice(0, MAX_HISTORY);
      const lines = shown.map((entry) => {
        const parts = [];
        if (entry.snoozeCount) parts.push(`snoozed ${entry.snoozeCount}×${entry.snoozeMinutes ? ` (${entry.snoozeMinutes} min)` : ""}`);
        if (entry.action) parts.push(`${entry.action.toLowerCase().replace(/_/g, " ")}${Number.isFinite(entry.actionTime) ? ` at ${formatTime(entry.actionTime, timeZone, { timeOnly: true })}` : ""}`);
        if (!parts.length) parts.push(entry.firedTime ? "rang" : "scheduled");
        return `- ${formatTime(entry.scheduledTime, timeZone)}: ${quoted(entry.title)}: ${parts.join(", ")}${entry.deviceName ? ` (${entry.deviceName})` : ""}`;
      });
      const text = shown.length
        ? `Alarm history, last ${plural(days, "day")}${entries.length > shown.length ? ` (latest ${MAX_HISTORY})` : ""}:\n${lines.join("\n")}`
        : `No alarm history in the last ${plural(days, "day")}${args.query ? " for that title" : ""}. History syncs from phones signed in to the account.`;
      return result(text, {
        timeZone,
        total: entries.length,
        entries: shown.map((entry) => ({
          title: entry.title, scheduled: isoLocal(entry.scheduledTime, timeZone),
          fired: Number.isFinite(entry.firedTime) ? isoLocal(entry.firedTime, timeZone) : null,
          action: entry.action, actionTime: Number.isFinite(entry.actionTime) ? isoLocal(entry.actionTime, timeZone) : null,
          snoozeCount: entry.snoozeCount,
          snoozeMinutes: entry.snoozeMinutes,
          leadTimeMinutes: Number.isInteger(entry.leadTimeMinutes) ? entry.leadTimeMinutes : null,
          device: entry.deviceName,
        })),
      });
    },
  },
];

function listSchedule(snapshot, now, events, from, to) {
  const shown = events.slice(0, MAX_SCHEDULE);
  const range = `${formatTime(from, snapshot.timeZone)} and ${formatTime(to, snapshot.timeZone)}`;
  const lines = [basis(snapshot, now)];
  if (!shown.length) {
    lines.push(`No events between ${range} on watched calendars.`);
  } else {
    lines.push(`${plural(events.length, "event")} between ${range}${events.length > shown.length ? ` (first ${shown.length} shown)` : ""}:`);
    for (const event of shown) {
      const name = calendarName(snapshot, event.calendarKey);
      const length = event.allDay ? "all day" : durationText(durationMinutes(event));
      const rsvp = ["TENTATIVE", "DECLINED", "INVITED"].includes(event.rsvp) ? `, invitation ${event.rsvp === "INVITED" ? "not answered" : event.rsvp.toLowerCase()}` : "";
      lines.push(`- ${formatTime(event.start, snapshot.timeZone)}${length ? ` (${length})` : ""}: ${quoted(event.title)}${name ? `, ${quoted(name)}` : ""}${rsvp}; ${ringText(event)}${keyNote(event)}`);
    }
  }
  lines.push(`Only events on watched calendars; this isn't a free/busy view. ${windowNote(snapshot)}`);
  return result(lines.join("\n"), {
    basedOn: basedOn(snapshot),
    timeZone: snapshot.timeZone,
    windowEnd: snapshot.windowEnd ? isoLocal(snapshot.windowEnd, snapshot.timeZone) : null,
    total: events.length,
    truncated: events.length > shown.length,
    events: shown.map((event) => ({
      eventKey: event.eventKey, seriesKey: event.seriesKey, title: event.title,
      calendar: calendarName(snapshot, event.calendarKey),
      start: isoLocal(event.start, snapshot.timeZone),
      durationMinutes: event.allDay ? null : durationMinutes(event),
      allDay: event.allDay, recurring: event.recurring, rsvp: event.rsvp,
      rings: ringText(event),
    })),
  });
}

module.exports = { TOOLS, eventInputs };
