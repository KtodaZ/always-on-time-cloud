"use strict";

// One answer to "is the phone on this account, current and answering?", shared by get_status,
// refresh, the write guard and the read warnings (assistant-tools.js). Each part is reported on its
// own: this connection being signed in, setup once confirmed, a phone signed in to the account, the
// phone answering now, and how old its copy of the alarms is. A confirmed setup or a signed-in
// connection never stands in for a phone that answers.

const { randomBytes } = require("node:crypto");

const { COLLECTIONS, readSnapshotTimes, toMillis } = require("./assistant-data");
const { errorFields, logEvent } = require("./assistant-log");
const { relativeAge } = require("./assistant-snapshot");
const { canMessage, currentDevices, deviceSnapshot, latestSnapshot, maskEmail, push, sleepUntil, trace } = require("./assistant-tool-context");

// A copy this new is current: no probe needed. Older copies are checked with a publish request.
const FRESH_MS = 10 * 60 * 1000;
// A phone that went this long without sharing is suspect even before a probe fails.
const QUIET_MS = 24 * 60 * 60 * 1000;
// How long a failed probe counts against the phone when nothing newer is known.
const NO_ANSWER_MEMORY_MS = 60 * 60 * 1000;
const PROBE_WAIT_MS = 8000;

/**
 * States, worst first:
 * - signedOut: no phone is signed in to this account, but one was (an old copy is left). Usually
 *   the assistant was connected with a different account than the phone uses.
 * - noPhone: no phone has ever connected to this account.
 * - unresponsive: a phone is signed in but didn't answer a publish request.
 * - stale: a phone is signed in, its copy is old and it wasn't asked (probe off or push allowance used).
 * - healthy: the copy is fresh, or the phone just answered.
 */
const UNHEALTHY = ["signedOut", "noPhone", "unresponsive"];

async function accountLabel(ctx) {
  try {
    const emails = await ctx.accountEmails();
    return maskEmail(emails?.[0]) ?? null;
  } catch (error) {
    logEvent(ctx.logger, "warn", "account_emails_failed", { logId: ctx.logId, ...errorFields(error) });
    return null;
  }
}

/** The last probe this connection made, if recent: { at, answered }. */
function recentProbe(ctx) {
  const probe = ctx.grant.lastProbe;
  const at = toMillis(probe?.at);
  if (at === null || ctx.now() - at > NO_ANSWER_MEMORY_MS) return null;
  return { at, answered: probe.answered === true };
}

async function recordProbe(ctx, answered) {
  const lastProbe = { at: new Date(ctx.now()), answered };
  ctx.grant.lastProbe = lastProbe;
  if (!ctx.grant.grantId) return;
  try {
    await ctx.db.collection(COLLECTIONS.grants).doc(ctx.grant.grantId).update({ lastProbe });
  } catch (error) {
    logEvent(ctx.logger, "warn", "grant.probe_record_failed", { logId: ctx.logId, ...errorFields(error) });
  }
}

/**
 * Asks the account's phones to publish now and waits for the answer. Returns the fresh snapshot,
 * or null when no phone answered; `limited` when the push allowance is used up (nothing was asked).
 */
async function probe(ctx, devices, waitMs = PROBE_WAIT_MS) {
  const requestId = `req_${randomBytes(12).toString("base64url")}`;
  trace(ctx, { requestId });
  const sent = await push(ctx, "publish", { requestId }, devices);
  if (sent.limited) return { limited: true, snapshot: null };
  const deadline = ctx.now() + waitMs;
  const answered = sent.sent.length ? await sleepUntil(ctx, deadline, async () => {
    const times = await readSnapshotTimes(ctx.db, ctx.uid);
    return times.find((item) => item.requestId === requestId) ?? null;
  }) : null;
  let fresh = answered ? await deviceSnapshot(ctx, answered.deviceId) : null;
  if (fresh && fresh.requestId !== requestId) fresh = null;
  await recordProbe(ctx, Boolean(fresh));
  // The account's latest snapshot may have changed; later reads in this call fetch it again.
  if (ctx.cache) delete ctx.cache.latest;
  return { limited: false, snapshot: fresh ? { ...fresh, signedOut: false } : null, sentTo: sent.sent };
}

/**
 * The phone side of the connection. `probe`: ask a phone whose copy isn't fresh to publish ("auto"),
 * always ("always"), or never ("never"; a recent failed probe still counts).
 */
async function checkPhone(ctx, { probe: mode = "auto", waitMs } = {}) {
  const [devices, latest] = await Promise.all([currentDevices(ctx), latestSnapshot(ctx)]);
  const now = ctx.now();
  const base = { devices, snapshot: latest, probed: false, answered: null, limited: false };
  if (!devices.length) return { ...base, state: latest?.signedOut ? "signedOut" : "noPhone" };
  const fresh = latest && !latest.signedOut && now - latest.builtAt <= FRESH_MS;
  if (mode !== "always" && fresh) return { ...base, state: "healthy" };
  if (mode === "never" || !devices.some((device) => canMessage(ctx, device))) {
    const last = recentProbe(ctx);
    // A failed probe is outdated once the phone shared something newer.
    const failed = last && !last.answered && !(latest && latest.publishedAt > last.at);
    return { ...base, answered: last ? last.answered : null, state: failed ? "unresponsive" : fresh ? "healthy" : "stale" };
  }
  const out = await probe(ctx, devices, waitMs);
  if (out.limited) return { ...base, limited: true, state: fresh ? "healthy" : "stale" };
  return {
    ...base,
    probed: true,
    answered: Boolean(out.snapshot),
    snapshot: out.snapshot ?? latest,
    sentTo: out.sentTo,
    state: out.snapshot ? "healthy" : "unresponsive",
  };
}

/** Structured connection facts for a tool's result. */
function describeConnection(ctx, health) {
  const snapshot = health.snapshot;
  const now = ctx.now();
  return {
    state: health.state,
    healthy: health.state === "healthy",
    authenticated: true,
    setupConfirmedAt: ctx.grant.setupConfirmedAt ? new Date(toMillis(ctx.grant.setupConfirmedAt)).toISOString() : null,
    phoneSignedIn: health.devices.length > 0,
    phoneAnswered: health.answered,
    probedNow: health.probed,
    snapshotAgeMinutes: snapshot ? Math.max(0, Math.round((now - snapshot.builtAt) / 60000)) : null,
  };
}

/** One sentence on what is wrong, for the user, or null when healthy. */
function problem(ctx, health) {
  const snapshot = health.snapshot;
  const age = snapshot ? relativeAge(snapshot.builtAt, ctx.now()) : null;
  switch (health.state) {
    case "signedOut":
      return `No phone is signed in to this Always On Time account now (the last copy came from ${snapshot.device} ${age}). The assistant may be connected to a different account than the phone uses, or the app was reinstalled and hasn't connected again.`;
    case "noPhone":
      return "No phone has connected to this Always On Time account yet. If the app is already set up on a phone, the assistant may be connected to a different account than the phone uses.";
    case "unresponsive":
      return `The connector is signed in, but the phone didn't answer${snapshot ? `; its last copy is from ${age}` : ""}. It may be offline, restricted in the background, or signed in to a different account.`;
    case "stale":
      return snapshot
        ? `The phone's last copy is from ${age} and it wasn't checked just now.`
        : "The phone hasn't shared its alarms yet and couldn't be checked just now.";
    default:
      return null;
  }
}

/** True when the copy is old enough that empty or missing results say little about the phone. */
const quiet = (ctx, health) => !health.snapshot || ctx.now() - health.snapshot.builtAt > QUIET_MS;

module.exports = {
  FRESH_MS,
  QUIET_MS,
  UNHEALTHY,
  accountLabel,
  checkPhone,
  describeConnection,
  maskEmail,
  problem,
  quiet,
  recordProbe,
};
