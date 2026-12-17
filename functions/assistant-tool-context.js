"use strict";

// What every assistant tool runs with (createToolContext, used by the MCP server and the app's
// undo callable alike) and the helpers tools share: reading snapshots, sending push hints, and
// saving a change (applyChange). Every Firestore path is derived from ctx.uid, the uid of the
// verified access token or callable caller.

const { LIMITS, consume } = require("./assistant-limits");
const {
  COLLECTIONS, readAppliedState, readDevices, readLatestSnapshot, readSnapshot, readSnapshotTimes, recordChange,
} = require("./assistant-data");
const { ensureDemoPhone, isDemoAccount, isDemoDelivery } = require("./assistant-demo-phone");
const { deliveryFields, errorFields, logEvent } = require("./assistant-log");
const { canReceive, deviceName, sendToDevices } = require("./assistant-push");
const { RecordError } = require("./assistant-records");
const { changeAlert } = require("./assistant-settings");
const { ToolError, appLink, normalizeSnapshot, relativeAge } = require("./assistant-snapshot");

const POLL_MS = 1500;
/** Ends a change's delivery note until the phone confirms it; MCP writes replace it with the outcome. */
const CONFIRM_LATER = "; call confirm_change with this changeId to check the phone applied it.";

/**
 * `deps`: db, uid, grant ({grantId, logId, clientName, assistant, scopes, setupConfirmedAt}), logId
 * (when the grant has none), origin, now, sleep, messaging, apns, logger, accountEmails(uid), demoUid
 * (the review account, assistant-demo-phone.js; empty for none). Usage counts
 * and the debugging trace for one call collect on the context (ctx.counts, ctx.trace). Log lines
 * name the account by ctx.logId, never ctx.uid (assistant-log.js).
 */
function createToolContext(deps) {
  const { db, uid, grant, now, logger } = deps;
  const counts = {};
  const ctx = {
    db,
    uid,
    logId: grant.logId ?? deps.logId ?? null,
    grant,
    origin: deps.origin,
    now,
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    messaging: deps.messaging,
    apns: deps.apns ?? null,
    logger,
    demoUid: deps.demoUid || null,
    counts,
    trace: {},
    count: (name, amount = 1) => {
      counts[name] = (counts[name] ?? 0) + amount;
    },
    accountEmails: () => (deps.accountEmails ? deps.accountEmails(uid) : []),
    pushAllowed: () => consume(db, `push|${grant.grantId}`, LIMITS.push, now()),
    confirmSetup: async () => {
      grant.setupConfirmedAt = now();
      await db.collection(COLLECTIONS.grants).doc(grant.grantId).update({ setupConfirmedAt: new Date(grant.setupConfirmedAt) });
    },
  };
  return ctx;
}

/**
 * Before a tool runs for the review account, makes sure its stand-in phone is registered and
 * current (assistant-demo-phone.js). Does nothing for any other account, and a failure only
 * leaves the account without a phone for this call.
 */
async function prepareContext(ctx) {
  if (!isDemoAccount(ctx.uid, ctx.demoUid)) return;
  try {
    await ensureDemoPhone(ctx.db, ctx.uid, ctx.now(), ctx.demoUid);
  } catch (error) {
    logEvent(ctx.logger, "warn", "demo_phone.failed", { logId: ctx.logId, ...errorFields(error) });
  }
}

/** Whether a device of this account can be messaged right away (a push token, or the review account's stand-in phone). */
const canMessage = (ctx, device) => canReceive(device, isDemoDelivery(ctx.uid, device, ctx.demoUid));

function result(text, data = {}) {
  return { text, data };
}

/** Ids and outcomes for this call's debugging log line (assistant-log.js). */
const trace = (ctx, fields) => Object.assign(ctx.trace, fields);

const usable = (snapshot) => (snapshot && snapshot.payload && snapshot.publishedAt ? normalizeSnapshot(snapshot) : null);

/** The newest snapshot, normalized, or null (none, or its payload can't be read). Only that snapshot is read. */
async function latestSnapshot(ctx) {
  return cached(ctx, "latest", async () => {
    const snapshot = usable(await readLatestSnapshot(ctx.db, ctx.uid));
    if (!snapshot) return null;
    // A phone deletes its device document when it signs out or its account stops being connected,
    // and the server deletes it when its push token dies. Its snapshot can outlive it (offline at
    // sign-out, an account switch). With no phone left on the account, that copy is old and
    // nothing sent here reaches a phone.
    return { ...snapshot, signedOut: (await currentDevices(ctx)).length === 0 };
  });
}

/**
 * Reads shared by the checks around one tool call (assistant-tools.js resets ctx.cache per call),
 * so the safeguards don't read the devices or the latest snapshot a second time.
 */
function cached(ctx, key, load) {
  ctx.cache ??= {};
  if (!(key in ctx.cache)) ctx.cache[key] = load();
  return ctx.cache[key];
}

/** The account's phones (readDevices), once per tool call. */
const currentDevices = (ctx) => cached(ctx, "devices", () => readDevices(ctx.db, ctx.uid));

/** One phone's snapshot, normalized, or null. */
async function deviceSnapshot(ctx, deviceId) {
  return usable(await readSnapshot(ctx.db, ctx.uid, deviceId));
}

function noPhone(ctx) {
  const link = appLink(ctx.origin, "assistants");
  return result(
    `No phone has shared its alarms yet. Ask the user to open Always On Time on their phone, signed in with the same account; it finishes connecting automatically. Then try again. Link: ${link}`,
    { needsPhone: true, links: { assistants: link } },
  );
}

/** "sz…@gmail.com": enough for the user to recognize their account, not the whole address. */
function maskEmail(email) {
  if (typeof email !== "string") return null;
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  return `${email.slice(0, at > 2 ? 2 : 1)}…${email.slice(at)}`;
}

/**
 * What to tell the user when no phone is signed in to this account but one used to be: an old
 * snapshot is left from a phone that signed out or switched accounts. The usual cause is that the
 * assistant was connected with a different account than the one the phone uses.
 */
async function phoneSignedOutHelp(ctx, snapshot) {
  const account = appLink(ctx.origin, "account");
  const label = maskEmail((await accountEmails(ctx))[0]);
  const thisAccount = label ? `the account this assistant is connected to (${label})` : "the account this assistant is connected to";
  const text = `No phone is signed in to this account now. The last copy of the alarms came from ${snapshot.device} ${relativeAge(snapshot.builtAt, ctx.now())}; ` +
    "since then that phone signed out of Always On Time, switched to a different account, or was reinstalled, so that copy is not current and changes made here won't reach a phone until one connects to this account. " +
    "Tell the user the connector itself works but isn't linked to the account on their phone, and how to fix it: on the phone, open Always On Time, " +
    `Settings > Account & sync, and check which account it uses (${account}). Then either sign in there with ${thisAccount}, ` +
    "or remove this connection in the assistant's connector settings and connect again, signing in with the phone's account. " +
    "Anything already changed here (rules, alarm changes) stays with this account; after switching, make it again on the phone's account.";
  return { text, data: { needsPhone: true, phoneSignedOut: true, lastPhone: snapshot.device, lastSharedMillis: snapshot.builtAt, links: { account } } };
}

/** noPhone, or the signed-out explanation when an old copy from a phone that left is all there is. */
async function noPhoneNow(ctx) {
  const snapshot = await latestSnapshot(ctx);
  if (snapshot?.signedOut) {
    const help = await phoneSignedOutHelp(ctx, snapshot);
    return result(help.text, help.data);
  }
  return noPhone(ctx);
}

async function requireSnapshot(ctx) {
  const snapshot = await latestSnapshot(ctx);
  if (!snapshot) throw Object.assign(new Error("no snapshot"), { noPhone: true });
  return snapshot;
}

/** The account's Google emails, for Google calendar ids; without them only keys and names resolve. */
async function accountEmails(ctx) {
  try {
    return await ctx.accountEmails();
  } catch (error) {
    logEvent(ctx.logger, "warn", "account_emails_failed", { logId: ctx.logId, ...errorFields(error) });
    return [];
  }
}

const hasCapability = (devices, capability) => devices.some((device) => Array.isArray(device.capabilities) && device.capabilities.includes(capability));
/** `plus` means the phone has Plus benefits: subscribed, or Plus is free while the paywall is off. */
const hasPlus = (devices) => hasCapability(devices, "plus");

/** Sends a push hint (FCM or APNs) unless this connection has used up its push allowance. */
async function push(ctx, type, data, devices, options = {}) {
  let sent;
  if (!(await ctx.pushAllowed())) {
    ctx.count("rateLimited");
    sent = { limited: true, sent: [], failed: [], removed: [], errors: {}, skipped: [], noToken: devices ?? [] };
  } else {
    sent = await sendToDevices({
      db: ctx.db, messaging: ctx.messaging, apns: ctx.apns, logger: ctx.logger, logId: ctx.logId, now: ctx.now, demoUid: ctx.demoUid,
    }, ctx.uid, type, data, devices, options);
  }
  trace(ctx, { push: deliveryFields(type, sent) });
  return sent;
}

const names = (devices) => devices.map(deviceName).join(", ");

async function sleepUntil(ctx, deadline, check) {
  for (;;) {
    const done = await check();
    if (done) return done;
    if (ctx.now() + POLL_MS > deadline) return null;
    await ctx.sleep(POLL_MS);
  }
}

/**
 * Saves a change (validated, canonical, logged for undo with its alert) and nudges the phones.
 * Once the commit succeeds the change stands: failing to reach the phones afterwards only changes
 * the note, never the result.
 */
/**
 * The devices whose latest snapshot shows an app too old to know the skip list. Older apps ignore a
 * preference they don't know and still report it as applied, so only the snapshot tells them apart.
 */
async function phonesWithoutSkipKeywords(ctx) {
  const [devices, times] = await Promise.all([readDevices(ctx.db, ctx.uid), readSnapshotTimes(ctx.db, ctx.uid)]);
  const states = await Promise.all(times.map(async ({ deviceId }) => ({ deviceId, state: await readAppliedState(ctx.db, ctx.uid, deviceId) })));
  return states.filter(({ state }) => state && !state.knowsSkipKeywords)
    .map(({ deviceId }) => devices.find((device) => device.id === deviceId) ?? {});
}

async function applyChange(ctx, { recordIds, build, tool, summary, afterWrite, alert: alertForChange = changeAlert, ruleAlert, atomicReads }) {
  let saved;
  try {
    saved = await recordChange(ctx.db, ctx.uid, {
      recordIds, build, assistant: ctx.grant.clientName, tool, summary, now: ctx.now(), afterWrite, alert: alertForChange, ruleAlert, atomicReads,
    });
  } catch (error) {
    if (error instanceof RecordError) throw new ToolError(`That setting can't be saved: ${error.message}.`);
    throw error;
  }
  const { changeId, records, alert } = saved;
  if (!changeId) {
    trace(ctx, { status: "unchanged" });
    return result("That is already how it's set; nothing changed.", { changed: false });
  }
  trace(ctx, { changeId, recordIds: Object.keys(records), status: "changed" });
  ctx.count("changes");
  let delivery;
  let sentTo = [];
  try {
    const devices = await readDevices(ctx.db, ctx.uid);
    // iPhones show a change that could stop alarms with Undo, naming the assistant that made it.
    const sent = await push(ctx, "sync", { changeId }, devices, alert ? { alert, assistant: ctx.grant.clientName, ...(ruleAlert ? {ruleAlert} : {}) } : {});
    sentTo = sent.sent.map(deviceName);
    if (sent.sent.length) delivery = `Sent to ${names(sent.sent)}${CONFIRM_LATER}`;
    else if (!devices.length) {
      const last = await latestSnapshot(ctx);
      delivery = last?.signedOut
        ? `Saved to this account only. ${(await phoneSignedOutHelp(ctx, last)).text}`
        : "No phone is connected yet; the change applies when Always On Time next syncs on the user's phone.";
    }
    else delivery = "The phone couldn't be reached right now; it applies the change the next time Always On Time syncs (opening the app does it).";
  } catch (error) {
    logEvent(ctx.logger, "warn", "push.after_commit_failed", { logId: ctx.logId, changeId, type: "sync", ...errorFields(error) });
    trace(ctx, { status: "changed_not_notified" });
    delivery = "The phone couldn't be notified right now; it applies the change the next time Always On Time syncs (opening the app does it).";
  }
  return result(`${summary}. Saved as change ${changeId}. ${delivery} It can be reversed with undo.`, {
    changed: true, changeId, records: Object.keys(records), sentTo, ...(alert ? { alert } : {}),
  });
}

module.exports = {
  CONFIRM_LATER,
  accountEmails,
  applyChange,
  canMessage,
  createToolContext,
  hasCapability,
  hasPlus,
  deviceSnapshot,
  currentDevices,
  latestSnapshot,
  maskEmail,
  phonesWithoutSkipKeywords,
  names,
  noPhone,
  noPhoneNow,
  phoneSignedOutHelp,
  prepareContext,
  push,
  requireSnapshot,
  result,
  sleepUntil,
  trace,
};
