"use strict";

// Write tools: each plans a change to account sync records, and writeTool saves it through
// applyChange (validated, canonical, logged for undo with an alert when alarms could go quiet,
// then announced to the phones).

const z = require("zod");

const {
  CHANGE_ID_PATTERN, DAY_MS, UNDO_DAYS, readDevices, readValues, refs,
} = require("./assistant-data");
const { deviceName } = require("./assistant-push");
const {
  PAUSED_UNTIL, RecordError, SKIP_KEYWORDS, decodeSkipKeywords, firstSkipMatch, isRecordId, samePayload, validatePayload,
} = require("./assistant-records");
const {
  RSVP_FILTER_VALUES, SETTINGS, ringOptionsInput, leadTimesInput, leadTimesText, parseStored, tidyLeadTimes,
} = require("./assistant-settings");
const {
  ToolError, formatTime, parseTime, quoted, resolveCalendar, resolveEvent,
} = require("./assistant-snapshot");
const {
  accountEmails, applyChange, hasCapability, latestSnapshot, noPhoneNow, phonesWithoutSkipKeywords, trace,
} = require("./assistant-tool-context");
const { eventInputs } = require("./assistant-tools-read");

const MAX_PAUSE_DAYS = 366;
const RESPECT_DND = "p_respect_dnd";

// Hints for clients (MCP tool annotations): any of these can stop alarms from ringing, so clients
// that confirm destructive actions ask first. resume_alarms only turns alarms back on.
const MAY_SILENCE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const RESTORES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const changeIdInput = (description) => z.string().regex(CHANGE_ID_PATTERN).describe(description);

/**
 * A write tool: `plan(ctx, args)` resolves what to change and returns applyChange's options
 * ({recordIds, build, summary, afterWrite}) plus an optional `finish(out)` to add to the result,
 * or {result} to answer without changing anything.
 */
function writeTool({ plan, ...tool }) {
  return {
    scope: "write",
    annotations: MAY_SILENCE,
    ...tool,
    async handler(ctx, args) {
      const { result, finish, ...change } = await plan(ctx, args);
      if (result) return result;
      const out = await applyChange(ctx, { tool: tool.name, ...change });
      if (finish) finish(out);
      return out;
    },
  };
}

const asObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

/** Builds an Override for set/off/reset from the stored one, keeping fields the assistant doesn't manage. */
function nextOverride(stored, mode, leadTimes, currentLeadTimes, ringOptions) {
  if (mode === "reset") return null;
  const base = { ...asObject(stored) };
  if (mode === "off") {
    return { ...base, leadTimes: base.leadTimes ?? currentLeadTimes ?? [], enabled: false };
  }
  const next = { ...base, leadTimes, enabled: true, ...(ringOptions !== undefined ? {ringOptions} : {}) };
  const added = (Array.isArray(base.addedLeadTimes) ? base.addedLeadTimes : []).filter((minutes) => leadTimes.includes(minutes));
  if (added.length) next.addedLeadTimes = added;
  else delete next.addedLeadTimes;
  return next;
}

/** The account's skip list record, read with every event or series change. */
const SKIP_RECORD = `p_${SKIP_KEYWORDS}`;

/**
 * The skip keyword in `title` on the account's list as the change reads it, or null. The account's
 * list is the truth: the latest snapshot can predate a list change, or come from a phone too old
 * to report keywords at all.
 */
const accountSkipMatch = (current, title) => (title ? firstSkipMatch(title, decodeSkipKeywords(parseStored(current[SKIP_RECORD]))) : null);

/**
 * Turning alarms on for an event a skip keyword holds off marks it as an exception, which is what
 * makes the on stick. Without the mark the keyword would keep it quiet.
 */
const pastKeyword = (override, mode, keyword) => (mode === "set" && keyword ? { ...override, keywordExempt: true } : override);

/** What to say about a skip keyword after a change to an event or series. */
function keywordNote(mode, keyword) {
  if (!keyword) return "";
  if (mode === "set") return ` Its title contains ${quoted(keyword)}, which is on the skip list, so this also marks it to ring anyway.`;
  if (mode === "reset") return ` Its title contains ${quoted(keyword)}, which is on the skip list, so its alarms stay off.`;
  return "";
}

function modeOf(args, existingLeadTimes = null) {
  const mode = args.mode ?? "set";
  if (args.ringOptions !== undefined && mode !== "set") throw new ToolError("ringOptions only apply in set mode.");
  if (mode === "set" && !args.leadTimes && !(args.ringOptions !== undefined && existingLeadTimes?.length)) {
    throw new ToolError("Give leadTimes to set, or use mode \"off\" or \"reset\".");
  }
  if (mode !== "set" && args.leadTimes) throw new ToolError(`leadTimes only apply with mode "set".`);
  return mode;
}

const currentLeadMinutes = (event) => (event ? tidyLeadTimes(event.alarms.filter((alarm) => alarm.kind === "lead").map((alarm) => alarm.minutes)) : null);

const modeInput = (reset) => z.enum(["set", "off", "reset"]).optional()
  .describe(`set (default; needs leadTimes), off (no alarms), or reset (follow the ${reset} settings again).`);

const arriveEarlyInput = z.number().int().min(0).max(120).nullable()
  .describe("Minutes to arrive before this event's start (0-120, e.g. 30 for check-in; 0 = arrive on time; null = use the app-wide Arrive early setting). Recalculates this trip's leave time and travel alarms without changing other trips.");

function arriveEarlyText(minutes) {
  if (minutes === null) return "use the app's Arrive early setting";
  if (minutes === 0) return "arrive on time (0 min early)";
  return `arrive ${minutes} min early`;
}

function applyArriveEarly(stored, arriveEarlyMinutes) {
  const base = { ...asObject(stored) };
  if (arriveEarlyMinutes === null) {
    delete base.arriveEarlyMinutes;
    return Object.keys(base).length ? base : null;
  }
  return { ...base, arriveEarlyMinutes };
}

const TOOLS = [
  writeTool({
    name: "set_event_alarms",
    title: "Set alarms for one event",
    description: "Changes the alarms or per-trip arrival target (arriveEarlyMinutes, 0-120 or null to inherit) for one event occurrence only: set lead times, turn its alarms off, reset it to follow its series/calendar/app settings, or set arriveEarlyMinutes alone without changing its other alarms. leadTimes count from the event start; arriveEarlyMinutes sets how early to arrive for this trip so the phone recalculates its departure time and travel alarms without affecting other trips. For every occurrence of a recurring event use set_series_alarms. Returns a changeId for confirm_change.",
    inputSchema: { ...eventInputs, mode: modeInput("series/calendar/app"), leadTimes: leadTimesInput.optional(), ringOptions: ringOptionsInput.optional(), arriveEarlyMinutes: arriveEarlyInput.optional() },
    async plan(ctx, args) {
      const snapshot = await latestSnapshot(ctx);
      const resolved = resolveEvent(snapshot, args, { accountEmails: await accountEmails(ctx) });
      const event = resolved.event;
      const existingLeads = currentLeadMinutes(event);
      const hasArriveEarly = args.arriveEarlyMinutes !== undefined;
      const arrivalOnly = hasArriveEarly && args.mode === undefined && args.leadTimes === undefined && args.ringOptions === undefined;
      const mode = arrivalOnly ? null : modeOf(args, existingLeads);
      if (event && event.start <= ctx.now()) throw new ToolError("That event has already started, so its alarms can't change.");
      const leadTimes = args.leadTimes ? tidyLeadTimes(args.leadTimes) : (mode === "set" && args.ringOptions !== undefined ? existingLeads : null);
      const label = event ? `${quoted(event.title)} (${formatTime(event.start, snapshot.timeZone)})` : "that event";
      let keyword = null;
      const summary = arrivalOnly
        ? `Set ${label} to ${arriveEarlyText(args.arriveEarlyMinutes)}`
        : mode === "set"
          ? `Set ${label} to ring ${leadTimesText(leadTimes)}${hasArriveEarly ? ` and ${arriveEarlyText(args.arriveEarlyMinutes)}` : ""}`
          : mode === "off" ? `Turned off alarms for ${label}` : `Reset ${label} to follow its usual settings`;
      return {
        recordIds: [resolved.eventKey, SKIP_RECORD],
        summary,
        build: (current) => {
          const stored = parseStored(current[resolved.eventKey]);
          if (arrivalOnly) {
            return { [resolved.eventKey]: applyArriveEarly(stored, args.arriveEarlyMinutes) };
          }
          keyword = accountSkipMatch(current, event?.title);
          let next = pastKeyword(nextOverride(stored, mode, leadTimes, currentLeadMinutes(event), args.ringOptions), mode, keyword);
          if (hasArriveEarly && next !== null) next = applyArriveEarly(next, args.arriveEarlyMinutes);
          return { [resolved.eventKey]: next };
        },
        finish: (out) => {
          out.text += keywordNote(mode, keyword);
          if (!event) out.text += " That event isn't in what the phone shared yet, so it applies once the phone sees it.";
          out.data.eventKey = resolved.eventKey;
          if (leadTimes) out.data.leadTimes = leadTimes;
          if (hasArriveEarly) out.data.arriveEarlyMinutes = args.arriveEarlyMinutes;
        },
      };
    },
  }),
  writeTool({
    name: "set_series_alarms",
    title: "Set alarms for a recurring series",
    description: "Changes the alarms for every occurrence of a recurring event: set lead times, turn them off, or reset to follow the calendar and app settings. leadTimes count from each occurrence's start and never change the travel plan or Arrive early. Occurrences with their own setting keep it. Name the series by any of its event keys, its series key, or Google ids. Returns a changeId for confirm_change.",
    inputSchema: {
      ...eventInputs,
      event: z.string().max(80).optional().describe("Any event key (e_...) of the series, or its series key (s_...)."),
      mode: modeInput("calendar/app"),
      leadTimes: leadTimesInput.optional(), ringOptions: ringOptionsInput.optional(),
    },
    async plan(ctx, args) {
      const snapshot = await latestSnapshot(ctx);
      const resolved = resolveEvent(snapshot, args, { accountEmails: await accountEmails(ctx), needOccurrence: false });
      if (!resolved.seriesKey) throw new ToolError("That event isn't in what the phone shared, so its series is unknown. Use find_events, or Google Calendar ids (googleCalendarId and googleEventId).");
      if (resolved.recurring === false || (resolved.event && !resolved.event.recurring)) {
        throw new ToolError("That event doesn't repeat; use set_event_alarms for it.");
      }
      const sample = resolved.event ?? snapshot?.events.find((item) => item.seriesKey === resolved.seriesKey) ?? null;
      const existingLeads = currentLeadMinutes(sample);
      const mode = modeOf(args, existingLeads);
      const leadTimes = args.leadTimes ? tidyLeadTimes(args.leadTimes) : (mode === "set" && args.ringOptions !== undefined ? existingLeads : null);
      const label = sample ? `every ${quoted(sample.title)}` : "that recurring event";
      let keyword = null;
      return {
        recordIds: [resolved.seriesKey, SKIP_RECORD],
        summary: mode === "set" ? `Set ${label} to ring ${leadTimesText(leadTimes)}`
          : mode === "off" ? `Turned off alarms for ${label}` : `Reset ${label} to follow its calendar's settings`,
        build: (current) => {
          keyword = accountSkipMatch(current, sample?.title);
          return {
            [resolved.seriesKey]: pastKeyword(nextOverride(parseStored(current[resolved.seriesKey]), mode, leadTimes, currentLeadMinutes(sample), args.ringOptions), mode, keyword),
          };
        },
        finish: (out) => {
          out.text += keywordNote(mode, keyword);
          out.data.seriesKey = resolved.seriesKey;
          if (leadTimes) out.data.leadTimes = leadTimes;
        },
      };
    },
  }),
  writeTool({
    name: "set_calendar",
    title: "Change a calendar's alarms",
    description: "Changes one calendar on the phone: whether the app watches it (rings for its events), its default lead times, which invitations ring, and whether its alarms ring through Do Not Disturb (for important calendars when update_settings respectDoNotDisturb is on; otherwise alarms already ring whenever the system allows). All-day events are an app-wide setting (update_settings ignoreAllDayEvents). Local-only calendars can't be changed here. Returns a changeId for confirm_change.",
    inputSchema: {
      calendar: z.string().min(1).max(300).describe("Calendar key, name, or Google calendarId."),
      watched: z.boolean().optional().describe("true to ring for this calendar's events, false to stop."),
      leadTimes: leadTimesInput.optional(), ringOptions: ringOptionsInput.optional(),
      useAppDefaultLeadTimes: z.boolean().optional().describe("true to drop the calendar's own lead times and use the app default."),
      rsvpFilter: z.enum(RSVP_FILTER_VALUES).optional().describe("Which invitations ring."),
      ringThroughDoNotDisturb: z.boolean().optional()
        .describe("true for this calendar's alarms to ring with sound during Do Not Disturb while Respect Do Not Disturb is on; false to keep them silent then. Android only."),
    },
    async plan(ctx, args) {
      const { watched, leadTimes, useAppDefaultLeadTimes, rsvpFilter, ringThroughDoNotDisturb, ringOptions } = args;
      if ([watched, leadTimes, useAppDefaultLeadTimes, rsvpFilter, ringThroughDoNotDisturb, ringOptions].every((value) => value === undefined)) {
        throw new ToolError("Say what to change: watched, leadTimes, ringOptions, useAppDefaultLeadTimes, rsvpFilter or ringThroughDoNotDisturb.");
      }
      if (leadTimes && useAppDefaultLeadTimes) throw new ToolError("Use either leadTimes or useAppDefaultLeadTimes, not both.");
      if (ringOptions !== undefined && useAppDefaultLeadTimes) throw new ToolError("Use either ringOptions or useAppDefaultLeadTimes, not both.");
      const snapshot = await latestSnapshot(ctx);
      const { calendar, key } = resolveCalendar(snapshot, args.calendar, { accountEmails: await accountEmails(ctx) });
      const effectiveLeadTimes = leadTimes ?? (ringOptions !== undefined && calendar?.leadTimes?.length ? tidyLeadTimes(calendar.leadTimes) : null);
      if (ringOptions !== undefined && !effectiveLeadTimes?.length) {
        throw new ToolError("Include leadTimes with ringOptions when the calendar has no lead times yet.");
      }
      const name = calendar?.name ? quoted(calendar.name) : "that calendar";
      const parts = [];
      if (watched !== undefined) parts.push(watched ? "watched" : "not watched");
      if (leadTimes) parts.push(`ringing ${leadTimesText(tidyLeadTimes(leadTimes))}`);
      else if (ringOptions !== undefined) parts.push("updated ring labels/styles");
      if (useAppDefaultLeadTimes) parts.push("using the app's default lead times");
      if (rsvpFilter) parts.push(`invitations: ${rsvpFilter.replace(/_/g, " ")}`);
      if (ringThroughDoNotDisturb === true) {
        const respectDnd = parseStored((await readValues(ctx.db, ctx.uid, [RESPECT_DND]))[RESPECT_DND]) === true;
        parts.push(respectDnd ? "rings through Do Not Disturb"
          : "rings through Do Not Disturb once Respect Do Not Disturb is on (it is off, so alarms already ring when the system allows)");
      }
      if (ringThroughDoNotDisturb === false) parts.push("silent during Do Not Disturb while Respect Do Not Disturb is on");
      return {
        recordIds: [key],
        summary: `Set ${name}: ${parts.join(", ")}`,
        build: (current) => {
          // Fields this server doesn't know (from a newer app) stay as they are.
          const stored = asObject(parseStored(current[key]));
          const overrides = { ...asObject(stored.overrides) };
          if (effectiveLeadTimes) overrides.leadTimes = effectiveLeadTimes;
          if (ringOptions !== undefined) overrides.ringOptions = ringOptions;
          if (useAppDefaultLeadTimes) { delete overrides.leadTimes; delete overrides.ringOptions; }
          if (rsvpFilter) overrides.rsvpFilter = rsvpFilter;
          // Only true is stored; off is no override, as the app writes it.
          if (ringThroughDoNotDisturb === true) overrides.ringThroughDnd = true;
          if (ringThroughDoNotDisturb === false) delete overrides.ringThroughDnd;
          const meaningful = Object.values(overrides).some((value) => value !== null && value !== undefined);
          return { [key]: { ...stored, selected: watched ?? stored.selected ?? null, overrides: meaningful ? overrides : null } };
        },
      };
    },
  }),
  writeTool({
    name: "update_settings",
    title: "Change app settings",
    description: "Changes app-wide alarm, snooze, spoken-alarm and appearance settings. Travel settings, including Arrive early, aren't here: they are changed in the app (open_in_app \"travel\"). Only include the settings to change; null resets one to the app default. Pausing alarms has its own tools. Returns a changeId for confirm_change.",
    inputSchema: {
      settings: z.object(Object.fromEntries(Object.entries(SETTINGS).map(([field, setting]) => [field, setting.schema.nullable().optional()])))
        .strict().describe("Settings to change."),
    },
    async plan(ctx, args) {
      const entries = Object.entries(args.settings ?? {}).filter(([, value]) => value !== undefined);
      if (!entries.length) throw new ToolError("Include at least one setting to change.");
      const next = {};
      const parts = [];
      for (const [field, value] of entries) {
        const setting = SETTINGS[field];
        next[`p_${setting.record}`] = value === null ? null : setting.encode ? setting.encode(value) : value;
        const text = value === null ? "reset to default"
          : setting.describe ? setting.describe(setting.decode(next[`p_${setting.record}`])) : Array.isArray(value) ? leadTimesText(tidyLeadTimes(value)) : value;
        parts.push(`${setting.label.replace(/ \(.*\)$/, "").toLowerCase()} ${text}`);
      }
      // Turning vibration off silences vibrate-only alarms, so the alert type is read alongside.
      if (next.p_default_ring_options !== undefined && next.p_default_ring_options !== null && !next.p_default_lead_times_csv) throw new ToolError("Include defaultLeadTimes with defaultRingOptions.");
      const recordIds = Object.keys(next);
      if (recordIds.includes("p_default_lead_times_csv") && !recordIds.includes("p_default_ring_options")) recordIds.push("p_default_ring_options");
      if (next.p_vibration_enabled === false && !recordIds.includes("p_alert_type")) recordIds.push("p_alert_type");
      // A phone too old to use the list ignores it, so say so now; confirm_change says so too.
      const tooOld = recordIds.includes(`p_${SKIP_KEYWORDS}`) ? await phonesWithoutSkipKeywords(ctx) : [];
      return {
        recordIds,
        summary: `Changed settings: ${parts.join(", ")}`,
        build: (current) => {
          if (recordIds.includes("p_default_ring_options") && next.p_default_ring_options !== null) {
            const minutes = parseStored(next.p_default_lead_times_csv) ?? [];
            const options = parseStored(next.p_default_ring_options === undefined ? parseStored(current.p_default_ring_options) : next.p_default_ring_options) ?? {};
            next.p_default_ring_options = JSON.stringify(require("./assistant-records").canonicalRingOptions(options, minutes));
          }
          return next;
        },
        finish: (out) => {
          if (tooOld.length) out.text += ` ${tooOld.map(deviceName).join(", ")} runs an older version of Always On Time that doesn't use this list, so nothing changes there until the app is updated.`;
        },
      };
    },
  }),
  writeTool({
    name: "pause_alarms",
    title: "Pause alarms",
    description: "Pauses every Always On Time alarm on the user's phones until a time, or until resumed. Returns a changeId for confirm_change.",
    inputSchema: {
      until: z.string().max(40).optional().describe("When alarms start ringing again, ISO 8601 (phone's time zone if no offset). Omit with indefinitely=true."),
      indefinitely: z.boolean().optional().describe("true to pause until the user resumes."),
    },
    async plan(ctx, args) {
      const devices = await readDevices(ctx.db, ctx.uid);
      if (!devices.length) return { result: await noPhoneNow(ctx) };
      if (!hasCapability(devices, "pause")) {
        throw new ToolError("The app on the user's phone can't be paused remotely yet. They can update Always On Time, or pause it in the app.");
      }
      const snapshot = await latestSnapshot(ctx);
      const timeZone = snapshot?.timeZone ?? "UTC";
      let until;
      if (args.indefinitely) {
        if (args.until) throw new ToolError("Use either until or indefinitely.");
        until = -1;
      } else {
        if (!args.until) throw new ToolError("Give until, or indefinitely=true.");
        until = parseTime(args.until, timeZone, "until");
        if (until <= ctx.now()) throw new ToolError("until must be in the future.");
        if (until - ctx.now() > MAX_PAUSE_DAYS * DAY_MS) throw new ToolError("Alarms can be paused for at most a year; use indefinitely instead.");
      }
      return {
        recordIds: [`p_${PAUSED_UNTIL}`],
        summary: until === -1 ? "Paused alarms until resumed" : `Paused alarms until ${formatTime(until, timeZone)}`,
        build: () => ({ [`p_${PAUSED_UNTIL}`]: until }),
      };
    },
  }),
  writeTool({
    name: "resume_alarms",
    title: "Resume alarms",
    description: "Ends a pause so alarms ring again. Returns a changeId for confirm_change.",
    inputSchema: {},
    annotations: RESTORES,
    async plan() {
      return { recordIds: [`p_${PAUSED_UNTIL}`], summary: "Resumed alarms", build: () => ({ [`p_${PAUSED_UNTIL}`]: 0 }) };
    },
  }),
  writeTool({
    name: "undo",
    title: "Undo a change",
    description: `Reverses an earlier change (by its changeId) made through any assistant in the last ${UNDO_DAYS} days, unless those settings have changed again since. Returns a new changeId for confirm_change.`,
    inputSchema: { changeId: changeIdInput("The changeId the change returned.") },
    annotations: { ...MAY_SILENCE, idempotentHint: false },
    async plan(ctx, args) {
      trace(ctx, { undoneChangeId: args.changeId });
      const activityRef = refs.activity(ctx.db, ctx.uid).doc(args.changeId);
      const activity = await activityRef.get();
      const missing = `No change with that changeId in the last ${UNDO_DAYS} days.`;
      if (!activity.exists) throw new ToolError(missing);
      const original = activity.data();
      const originalIds = Object.keys(original.records ?? {}).filter(isRecordId);
      if (!originalIds.length) throw new ToolError("That change has nothing to undo.");
      // Turning vibration back off is judged against the alert type, so it is read too.
      const recordIds = originalIds.includes("p_vibration_enabled") && !originalIds.includes("p_alert_type")
        ? [...originalIds, "p_alert_type"] : originalIds;
      return {
        recordIds,
        atomicReads: originalIds.some(id => id.startsWith("r_")),
        summary: `Undid: ${original.summary}`,
        build: async (current, read) => {
          const fresh = await read(activityRef);
          if (!fresh.exists) throw new ToolError(missing);
          if (fresh.data().undoneAt) throw new ToolError("That change was already undone.");
          // Every change writes its records, so a missing occurrence record was deleted by a phone
          // after its event ended (firestore.rules); undo must not bring it back.
          if (originalIds.some((id) => id.startsWith("e_") && current[id] === null)) {
            throw new ToolError("That event has ended, so there is nothing to undo.");
          }
          // Compared by meaning: a phone re-encoding the same setting doesn't block undo.
          if (originalIds.some((id) => !samePayload(id, current[id], original.records[id].after))) {
            throw new ToolError("Those settings have changed again since, so undo would overwrite newer changes. Make the change you want directly instead.");
          }
          if (originalIds.some(id => id.startsWith("r_") && current[id] == null && parseStored(original.records[id].before))) {
            const rules = await read(refs.values(ctx.db,ctx.uid).orderBy("__name__").startAt("r_").endBefore("s_").limit(100));
            const count = rules.docs.filter(doc => parseStored(doc.data().payload)).length;
            const restoring = originalIds.filter(id => id.startsWith("r_") && current[id] == null && parseStored(original.records[id].before)).length;
            if (count + restoring > 30) throw new ToolError("Undo would exceed 30 rules. Delete another rule first.");
          }
          return Object.fromEntries(originalIds.map((id) => {
            const before = original.records[id].before;
            // The record didn't exist before: write the value that means "not set".
            if (before === null || before === undefined) return [id, id.startsWith("c_") ? {} : null];
            try {
              return [id, validatePayload(id, before)];
            } catch (error) {
              if (error instanceof RecordError) throw new ToolError("That change can't be undone: the setting it replaced is no longer valid.");
              throw error;
            }
          }));
        },
        // Guarded like the values, so two concurrent undos cannot both succeed.
        afterWrite: (batch, snapshotOf) => batch.update(activityRef, { undoneAt: new Date(ctx.now()) }, { lastUpdateTime: snapshotOf(activityRef).updateTime }),
        finish: (out) => {
          if (out.data.changed) ctx.count("undos");
        },
      };
    },
  }),
];

module.exports = { TOOLS, changeIdInput };
