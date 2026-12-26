"use strict";

// Connection tools: status, the setup test, refreshing and confirming against the phones, and
// App Links into the app.

const { randomBytes } = require("node:crypto");
const z = require("zod");

const {
  UNDO_DAYS, readAppliedState, readDevices, readSnapshotTimes, readValues, refs, toMillis,
} = require("./assistant-data");
const { deviceName } = require("./assistant-push");
const { SKIP_KEYWORDS, PAUSED_UNTIL } = require("./assistant-records");
const { describePause, parseStored } = require("./assistant-settings");
const {
  DESTINATIONS, ToolError, appLink, basedOn, basis, cleanText, formatTime, isoLocal, relativeAge, resolveCalendar, resolveEvent,
} = require("./assistant-snapshot");
const {
  canMessage, hasPlus, latestSnapshot, names, noPhone, noPhoneNow, phoneSignedOutHelp, push, result, sleepUntil, trace,
} = require("./assistant-tool-context");
const { changeIdInput } = require("./assistant-tools-write");
const { FRESH_MS, accountLabel, checkPhone, describeConnection, problem, recordProbe } = require("./assistant-health");
const { serverInfo } = require("./assistant-server-info");

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const CAPABILITIES = ["travel", "spokenAlarms", "plus", "pause"];

/**
 * Polls how far each phone has applied the account's values. Each poll reads only the snapshots'
 * publish times; a snapshot's payload is read again only after its phone published a new one, and
 * then only its valuesAppliedThrough is extracted (never the whole payload parsed).
 */
function appliedTracker(ctx) {
  const known = new Map();
  return async () => {
    const out = [];
    for (const { deviceId, publishedAt } of await readSnapshotTimes(ctx.db, ctx.uid)) {
      let entry = known.get(deviceId);
      if (!entry || entry.publishedAt !== publishedAt) {
        entry = { publishedAt, state: await readAppliedState(ctx.db, ctx.uid, deviceId) };
        known.set(deviceId, entry);
      }
      if (entry.state) out.push({ deviceId, valuesAppliedThrough: entry.state.appliedThrough, knowsSkipKeywords: entry.state.knowsSkipKeywords });
    }
    return out;
  };
}

/** Structured facts about each phone on the account, and any that left only a copy behind. */
function describePhones(ctx, { devices, snapshot: latest }, times) {
  const timeZone = latest?.timeZone ?? "UTC";
  const ids = new Set([...devices.map((device) => device.id), ...times.map((item) => item.deviceId)]);
  return [...ids].map((id) => {
    const device = devices.find((item) => item.id === id) ?? { id };
    const isLatest = latest?.deviceId === id;
    const shared = isLatest ? latest.builtAt : times.find((item) => item.deviceId === id)?.publishedAt ?? null;
    const signedIn = devices.some((item) => item.id === id);
    return {
      deviceId: id,
      shortId: id.slice(0, 8),
      name: cleanText(device.deviceName, 100) || (isLatest ? latest.device : null) || "phone",
      platform: device.platform === "android" || device.platform === "ios" ? device.platform : null,
      appVersion: cleanText(device.appVersion, 40) || null,
      capabilities: Array.isArray(device.capabilities) ? device.capabilities.filter((item) => CAPABILITIES.includes(item)) : [],
      signedIn,
      canReceiveMessages: signedIn && canMessage(ctx, device),
      lastSharedAt: shared ? isoLocal(shared, timeZone) : null,
      lastSharedMillis: shared,
    };
  });
}

const TOOLS = [
  {
    name: "get_status",
    title: "Connection status",
    description: "Which Always On Time account this connection uses, whether a phone is signed in to it and answering now, how old its copy of the alarms is, whether setup was ever confirmed, whether alarms are paused, and the connector's own version. A copy older than 10 minutes is checked with the phone first. Call it before telling the user the connection works, and whenever results look empty or old.",
    inputSchema: {},
    annotations: READ,
    scope: "read",
    waits: true,
    async handler(ctx) {
      // Probes a phone whose copy isn't fresh, so this reflects the phone now, not a past setup.
      const health = await checkPhone(ctx);
      const [times, values, account] = await Promise.all([
        readSnapshotTimes(ctx.db, ctx.uid), readValues(ctx.db, ctx.uid, [`p_${PAUSED_UNTIL}`]), accountLabel(ctx),
      ]);
      const { devices } = health;
      const latest = health.snapshot;
      const now = ctx.now();
      const timeZone = latest?.timeZone ?? "UTC";
      const phones = describePhones(ctx, health, times);
      const setupConfirmed = Boolean(ctx.grant.setupConfirmedAt);
      const connection = describeConnection(ctx, health);
      const server = serverInfo();
      const pausedRecord = parseStored(values[`p_${PAUSED_UNTIL}`]);
      const pausedUntil = latest && !latest.signedOut ? latest.paused.until : Number.isSafeInteger(pausedRecord) ? pausedRecord : 0;
      const lines = [`Connected as ${ctx.grant.clientName} to the Always On Time account ${account ?? "this connection signed in with"}.`];
      const data = { setupConfirmed, account: { label: account }, phoneSignedIn: devices.length > 0, connection, phones, server };
      const serverLine = `Connector: server ${server.version}, tools ${server.toolSchemaVersion}${server.build ? `, build ${server.build}` : ""}${server.revision ? `, revision ${server.revision}` : ""}.`;
      if (health.state === "noPhone") {
        const link = appLink(ctx.origin, "assistants");
        lines.push(`No phone has finished connecting. Ask the user to open Always On Time on their phone, signed in with the same account (${account ?? "the one used here"}). If the app is already set up, check its Settings > Account & sync shows that account; if it shows another, reconnect this assistant with the phone's account. Link: ${link}`);
        lines.push(serverLine);
        return result(lines.join("\n"), { ...data, links: { assistants: link } });
      }
      if (health.state === "signedOut") {
        const help = await phoneSignedOutHelp(ctx, latest);
        lines.push(`Health: not working. ${help.text}`);
        lines.push(serverLine);
        return result(lines.join("\n"), { ...data, links: help.data.links, timeZone });
      }
      lines.push(setupConfirmed
        ? `Setup confirmed ${formatTime(ctx.grant.setupConfirmedAt, timeZone)} (a past check; the health line says whether the phone answers now).`
        : "Setup is not confirmed yet: call test_connection now and tell the user the result.");
      for (const phone of phones) {
        const shared = phone.lastSharedMillis ? `last shared alarms ${relativeAge(phone.lastSharedMillis, now)}` : "hasn't shared alarms yet";
        const parts = [phone.platform === "ios" ? "iPhone" : phone.platform === "android" ? "Android" : null, phone.appVersion ? `app ${phone.appVersion}` : null,
          `id ${phone.shortId}`,
          !phone.signedIn ? "no longer signed in to this account" : phone.canReceiveMessages ? "can receive changes instantly" : phone.platform === "ios" ? "gets changes when Always On Time is open on it" : "gets changes on its next sync", shared].filter(Boolean);
        lines.push(`Phone: ${phone.name} (${parts.join("; ")}).`);
      }
      if (health.state === "healthy") {
        lines.push(health.probed ? "Health: working. The phone answered just now." : "Health: working. The phone's copy is current.");
      } else {
        const permissions = appLink(ctx.origin, "permissions");
        const battery = appLink(ctx.origin, "battery");
        lines.push(`Health: not confirmed. ${problem(ctx, health)} Don't present the alarms, rules, history or pause state below as current. ` +
          `Ask the user to open Always On Time on the phone, check Settings > Account & sync shows ${account ?? "the account used here"}, then call test_connection. ` +
          `If it still doesn't answer, check notifications and battery: ${permissions} and ${battery}`);
        data.links = { permissions, battery, account: appLink(ctx.origin, "account") };
      }
      lines.push(`Alarms are ${describePause(pausedUntil, timeZone)}.`);
      if (latest) lines.push(basis(latest, now));
      lines.push(serverLine);
      return result(lines.join("\n"), {
        ...data,
        alarms: { paused: pausedUntil !== 0, pausedUntil: pausedUntil > 0 ? isoLocal(pausedUntil, timeZone) : pausedUntil === -1 ? "until resumed" : null },
        timeZone,
        plus: hasPlus(devices),
      });
    },
  },
  {
    name: "confirm_change",
    title: "Confirm a change reached the phone",
    description: "Checks whether the user's phones applied a change, waiting up to waitSeconds, and reports which did. Use it after each change.",
    inputSchema: {
      changeId: changeIdInput("The changeId a change returned."),
      waitSeconds: z.number().int().min(0).max(15).optional().describe("How long to wait (default 10, at most 15)."),
    },
    annotations: READ,
    scope: "read",
    waits: true,
    async handler(ctx, args) {
      trace(ctx, { changeId: args.changeId });
      const activity = await refs.activity(ctx.db, ctx.uid).doc(args.changeId).get();
      if (!activity.exists) throw new ToolError(`No change with that changeId in the last ${UNDO_DAYS} days.`);
      // Written in the same commit as the values, so it is their updatedAt, which phones report back.
      const writtenAt = toMillis(activity.data().writtenAt);
      if (writtenAt === null) throw new Error("activity entry without writtenAt");
      const deadline = ctx.now() + (args.waitSeconds ?? 10) * 1000;
      const phones = await readDevices(ctx.db, ctx.uid);
      const poll = appliedTracker(ctx);
      let snapshots = [];
      // Only phones still signed in to the account count: a copy left by one that signed out never catches up.
      const signedIn = (list) => list.filter((snapshot) => phones.some((device) => device.id === snapshot.deviceId));
      if (phones.length) {
        await sleepUntil(ctx, deadline, async () => {
          snapshots = signedIn(await poll());
          return snapshots.length > 0 && snapshots.every((snapshot) => snapshot.valuesAppliedThrough >= writtenAt);
        });
      }
      const reached = snapshots.filter((snapshot) => snapshot.valuesAppliedThrough >= writtenAt);
      const waiting = snapshots.filter((snapshot) => snapshot.valuesAppliedThrough < writtenAt);
      // An older app ignores a preference it doesn't know yet reports it as applied.
      const usesList = !(`p_${SKIP_KEYWORDS}` in (activity.data().records ?? {}));
      const applied = reached.filter((snapshot) => usesList || snapshot.knowsSkipKeywords);
      const tooOld = reached.filter((snapshot) => !applied.includes(snapshot));
      const outcome = !snapshots.length || !reached.length ? "pending"
        : !applied.length ? "needs_update" : waiting.length || tooOld.length ? "partial" : "confirmed";
      ctx.count(`confirms.${outcome}`);
      trace(ctx, { status: outcome });
      const label = (snapshot) => deviceName(phones.find((device) => device.id === snapshot.deviceId) ?? {});
      const devices = (list) => list.map(label).join(", ");
      const updateNote = tooOld.length ? `${devices(tooOld)} runs an older version of Always On Time that doesn't use this list, so nothing changed there; updating the app applies it.` : "";
      let text;
      if (outcome === "confirmed") text = `Confirmed on ${devices(applied)}.`;
      else if (outcome === "needs_update") text = `Saved to the account, but ${updateNote}${waiting.length ? ` ${devices(waiting)} will apply it when it's online.` : ""}`;
      else if (outcome === "partial") text = `Confirmed on ${devices(applied)}${waiting.length ? `; ${devices(waiting)} will apply it when it's online` : ""}.${updateNote ? ` ${updateNote}` : ""}`;
      else text = "Saved; the phone will apply it when it's online (opening Always On Time syncs it right away).";
      return result(text, {
        outcome,
        appliedOn: applied.map(label),
        waitingOn: waiting.map(label),
        ...(tooOld.length ? { needsUpdate: tooOld.map(label) } : {}),
      });
    },
  },
  {
    name: "test_connection",
    title: "Test the connection to the phone",
    description: "Setup check: sends a test message to each connected phone (it shows a \"connected\" notification) and reports which received it. Run it the first time a connection is used, when get_status says setup isn't confirmed, or when changes don't seem to reach the phone.",
    inputSchema: { waitSeconds: z.number().int().min(1).max(20).optional().describe("How long to wait for phones to answer (default 15, at most 20).") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "read",
    waits: true,
    async handler(ctx, args) {
      const devices = await readDevices(ctx.db, ctx.uid);
      if (!devices.length) {
        ctx.count("setupTests.noDevices");
        trace(ctx, { status: "noDevices" });
        const last = await latestSnapshot(ctx);
        if (last?.signedOut) {
          const help = await phoneSignedOutHelp(ctx, last);
          return result(help.text, { outcome: "noDevices", ...help.data });
        }
        const link = appLink(ctx.origin, "assistants");
        return result(`Open Always On Time on your phone to finish connecting (signed in with the same account), then run this test again. Link: ${link}`, {
          outcome: "noDevices", links: { assistants: link },
        });
      }
      const pingId = `ping_${randomBytes(12).toString("base64url")}`;
      trace(ctx, { pingId });
      const sent = await push(ctx, "ping", { pingId, assistant: String(ctx.grant.clientName).slice(0, 60) }, devices);
      if (sent.limited) throw new ToolError("Too many messages to the phone recently; wait a few minutes and try again.");
      const reachable = sent.sent;
      const deadline = ctx.now() + (args.waitSeconds ?? 15) * 1000;
      let received = [];
      if (reachable.length) {
        await sleepUntil(ctx, deadline, async () => {
          const current = await readDevices(ctx.db, ctx.uid);
          received = current.filter((device) => device.lastPing?.id === pingId);
          return received.length === reachable.length;
        });
      }
      if (reachable.length) await recordProbe(ctx, received.length > 0);
      const missing = devices.filter((device) => !received.some((item) => item.id === device.id));
      const lines = [];
      if (received.length) lines.push(`Message received on ${names(received)}.`);
      const permissions = appLink(ctx.origin, "permissions");
      const battery = appLink(ctx.origin, "battery");
      const silent = missing.filter((device) => canMessage(ctx, device));
      if (silent.length) lines.push(`${names(silent)} didn't answer. Ask the user to open Always On Time, and check its notification and battery settings: ${permissions} and ${battery}`);
      const noToken = missing.filter((device) => !canMessage(ctx, device));
      // An iPhone without a push registration can't answer a message. A copy of its alarms shared
      // just now proves the same thing: the app is signed in to this account and reaches the server.
      const [health, times, account] = await Promise.all([checkPhone(ctx, { probe: "never" }), readSnapshotTimes(ctx.db, ctx.uid), accountLabel(ctx)]);
      const phones = describePhones(ctx, health, times);
      const sharedAt = (device) => phones.find((phone) => phone.deviceId === device.id)?.lastSharedMillis ?? null;
      const now = ctx.now();
      const sharing = noToken.filter((device) => device.platform === "ios" && sharedAt(device) !== null && now - sharedAt(device) <= FRESH_MS);
      for (const device of sharing) {
        lines.push(`${deviceName(device)} is connected: it shared its alarms ${relativeAge(sharedAt(device), now)}. It doesn't get instant messages from the assistant yet, so changes apply when Always On Time is open on it.`);
      }
      const quietIphones = noToken.filter((device) => device.platform === "ios" && !sharing.includes(device));
      if (quietIphones.length) lines.push(`${names(quietIphones)} hasn't shared its alarms in the last 10 minutes, so the connection can't be checked. Ask the user to close Always On Time on the iPhone, open it again, then run this test again.`);
      const otherPhones = noToken.filter((device) => device.platform !== "ios");
      if (otherPhones.length) lines.push(`${names(otherPhones)} can't receive messages from the assistant yet; changes reach it on its next sync.`);
      const working = received.length + sharing.length;
      const outcome = !working ? (silent.length ? "noAnswer" : "unreachable")
        : received.length === devices.length ? "received" : sharing.length === devices.length ? "sharing" : "partial";
      ctx.count(`setupTests.${outcome}`);
      trace(ctx, { status: outcome });
      if (working && !ctx.grant.setupConfirmedAt) {
        await ctx.confirmSetup();
        lines.push("Setup is confirmed.");
      }
      return result(lines.join("\n"), {
        outcome,
        received: received.map(deviceName),
        sharing: sharing.map(deviceName),
        noAnswer: silent.map(deviceName),
        cannotReceive: noToken.map(deviceName),
        setupConfirmed: Boolean(ctx.grant.setupConfirmedAt),
        account: { label: account },
        connection: describeConnection(ctx, working ? { ...health, state: "healthy", answered: received.length ? true : health.answered } : health),
        phones,
        links: silent.length ? { permissions, battery } : {},
      });
    },
  },
  {
    name: "refresh",
    title: "Refresh from the phone",
    description: "Asks the phones to share their alarms now and waits for a fresh copy; returns it, or the last one with its time. Use it when the snapshot looks old or right after the user changed something in the app. When it gets no answer, the connector is connected but the phone isn't responding: say so, and don't present the old copy as current.",
    inputSchema: { waitSeconds: z.number().int().min(1).max(15).optional().describe("How long to wait (default 10, at most 15).") },
    annotations: READ,
    scope: "read",
    waits: true,
    async handler(ctx, args) {
      const health = await checkPhone(ctx, { probe: "always", waitMs: (args.waitSeconds ?? 10) * 1000 });
      if (!health.devices.length) return noPhoneNow(ctx);
      if (health.limited) throw new ToolError("Too many messages to the phone recently; wait a few minutes and try again.");
      const fresh = health.answered;
      const snapshot = health.snapshot;
      if (!snapshot) return noPhone(ctx);
      trace(ctx, { status: fresh ? "fresh" : "stale" });
      const alarms = snapshot.events.reduce((total, event) => total + event.alarms.filter((alarm) => alarm.status === "on").length, 0);
      const summary = `${snapshot.events.length} events with ${alarms} upcoming alarms on ${snapshot.calendars.filter((c) => c.watched).length} watched calendars.`;
      const text = fresh
        ? `Fresh from ${snapshot.device}: ${summary}`
        : `${snapshot.device} didn't answer in time: the connector is connected, but the phone isn't responding, so this is not its current state. The last copy is ${relativeAge(snapshot.builtAt, ctx.now())} old. ${basis(snapshot, ctx.now())} ${summary} Call get_status for what to check.`;
      return result(text, {
        fresh: Boolean(fresh),
        connection: describeConnection(ctx, health),
        basedOn: basedOn(snapshot),
        events: snapshot.events.length,
        alarms,
      });
    },
  },
  {
    name: "open_in_app",
    title: "Link to a screen in the app",
    description: "Returns a link that opens a screen of Always On Time on the user's phone: an event, calendars, settings, permissions, battery guidance, travel, account, or connected assistants. Use it for anything that has to be done on the phone (sounds, voices, permissions). \"travel\" opens the Getting there settings, including the app-wide Arrive early; \"event\" opens one event, whose trip alarm sheet changes that same app-wide value. Links only open screens; they never change anything.",
    inputSchema: {
      destination: z.enum(DESTINATIONS),
      key: z.string().max(80).optional().describe("Event key for \"event\", calendar key for \"calendar\" (short forms work)."),
    },
    annotations: READ,
    scope: "read",
    async handler(ctx, args) {
      let key = args.key;
      if (args.destination === "event" || args.destination === "calendar") {
        if (!key) throw new ToolError(`${args.destination} links need a key.`);
        const snapshot = await latestSnapshot(ctx);
        key = args.destination === "event"
          ? resolveEvent(snapshot, { event: key }).eventKey
          : resolveCalendar(snapshot, key).key;
      }
      const link = appLink(ctx.origin, args.destination, key);
      return result(`Open in Always On Time: ${link}`, { link });
    },
  },
];

module.exports = { TOOLS };
