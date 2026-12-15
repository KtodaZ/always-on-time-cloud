"use strict";

// Real-time Outlook calendar updates for Android (docs/OUTLOOK_GRAPH_SYNC.md). The phone creates a
// Microsoft Graph subscription itself, with a random `state` as its clientState, and registers the
// subscription here with its FCM token. When Graph posts a change or lifecycle notification, this
// sends the phone a data-only hint; the phone then reads Outlook itself. The server never sees a
// Microsoft token or any event data, and stores the state only as its SHA-256 hash.

const { createHash } = require("node:crypto");

const COLLECTION = "outlookSubscriptions";

// 32 random bytes as unpadded base64url.
const STATE = /^[A-Za-z0-9_-]{43}$/;
// Graph subscription ids are GUIDs.
const SUBSCRIPTION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Same alphabet the account rules accept for fcmToken, with a length bound.
const FCM_TOKEN = /^[A-Za-z0-9_:-]{1,4096}$/;

const MINUTE = 60 * 1000;
// Graph's longest lifetime for Outlook event subscriptions is 10080 minutes. The phone sends the
// expiry Graph returned, which is Graph's clock; CLOCK_SKEW_MS tolerates a small difference from ours.
const MAX_LIFETIME_MS = 7 * 24 * 60 * MINUTE;
const CLOCK_SKEW_MS = 5 * MINUTE;

// A hint older than this is useless: the phone reconciles on its own schedule anyway.
const FCM_TTL_MS = 60 * MINUTE;

// Graph wants an answer within 3 seconds, so in-process retries stop well before that. Anything
// still failing for a transient reason answers 503 and Graph redelivers the batch later.
const RETRY_DELAYS_MS = [250, 750];
const RETRY_BUDGET_MS = 2000;

// A batch larger than this is not from Graph.
const MAX_NOTIFICATIONS = 1000;
const MAX_VALIDATION_TOKEN_LENGTH = 4096;

// Tokens FCM will never accept again; their registration is removed (as in assistant-push.js).
const PERMANENT_ERRORS = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);
// Worth another attempt now, and then from Graph's redelivery.
const TRANSIENT_ERRORS = new Set([
  "messaging/internal-error",
  "messaging/server-unavailable",
  "messaging/unknown-error",
  "messaging/message-rate-exceeded",
]);

const PRUNE_BATCH = 400;

class OutlookRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OutlookRequestError";
    this.code = code;
  }
}

const stateHash = (state) => createHash("sha256").update(state, "utf8").digest("hex");

/** Firestore returns Timestamps; tests and fresh writes use Dates or numbers. */
function toMillis(value) {
  if (value == null) return NaN;
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toMillis === "function") return value.toMillis();
  return NaN;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function requireState(data) {
  if (!isObject(data) || typeof data.state !== "string" || !STATE.test(data.state)) {
    throw new OutlookRequestError("invalid-argument", "state must be 43 base64url characters");
  }
  return data.state;
}

/** Validates outlookRegister input; returns the fields to store. */
function parseRegistration(data, now) {
  const state = requireState(data);
  const { subscriptionId, expiresAt, token } = data;
  if (typeof subscriptionId !== "string" || !SUBSCRIPTION_ID.test(subscriptionId)) {
    throw new OutlookRequestError("invalid-argument", "subscriptionId must be a Graph subscription id");
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + MAX_LIFETIME_MS + CLOCK_SKEW_MS) {
    throw new OutlookRequestError("invalid-argument", "expiresAt must be epoch milliseconds within the next 7 days");
  }
  if (typeof token !== "string" || !FCM_TOKEN.test(token)) {
    throw new OutlookRequestError("invalid-argument", "token must be an FCM registration token");
  }
  return { hash: stateHash(state), subscriptionId: subscriptionId.toLowerCase(), expiresAt, token };
}

/**
 * Registers or renews a subscription. The same state may register again at any time: a new FCM
 * token, a renewed expiry or a replacement Graph subscription simply overwrite the previous values.
 */
async function register({ db, now = Date.now }, data) {
  const at = now();
  const { hash, subscriptionId, expiresAt, token } = parseRegistration(data, at);
  await db.collection(COLLECTION).doc(hash).set({
    subscriptionId,
    fcmToken: token,
    expiresAt: new Date(expiresAt),
    updatedAt: new Date(at),
  });
  return { ok: true };
}

/** Removes a registration. Unknown or already removed states succeed too. */
async function unregister({ db }, data) {
  const hash = stateHash(requireState(data));
  await db.collection(COLLECTION).doc(hash).delete();
  return { ok: true };
}

/**
 * Groups a Graph notification batch by state hash. Entries without a well-formed clientState and
 * subscriptionId are dropped before any lookup. Returns Map<hash, Map<subscriptionId, renew>>,
 * where renew is true when any entry for that subscription was a lifecycle notification.
 */
function groupNotifications(body) {
  const groups = new Map();
  const value = isObject(body) && Array.isArray(body.value) ? body.value.slice(0, MAX_NOTIFICATIONS) : [];
  let ignored = 0;
  for (const item of value) {
    if (!isObject(item) || typeof item.clientState !== "string" || !STATE.test(item.clientState)
      || typeof item.subscriptionId !== "string" || !SUBSCRIPTION_ID.test(item.subscriptionId)) {
      ignored += 1;
      continue;
    }
    const hash = stateHash(item.clientState);
    const subscriptions = groups.get(hash) ?? new Map();
    const id = item.subscriptionId.toLowerCase();
    const lifecycle = typeof item.lifecycleEvent === "string" && item.lifecycleEvent.length > 0;
    subscriptions.set(id, (subscriptions.get(id) ?? false) || lifecycle);
    groups.set(hash, subscriptions);
  }
  return { groups, ignored, received: value.length };
}

/**
 * Looks up each state hash and keeps those whose stored subscription id matches one in the batch
 * and whose registration has not expired. Returns [{hash, token, renew}].
 */
async function resolveTargets(db, groups, at) {
  const entries = [...groups];
  const docs = await Promise.all(entries.map(([hash]) => db.collection(COLLECTION).doc(hash).get()));
  const targets = [];
  docs.forEach((doc, index) => {
    if (!doc.exists) return;
    const [hash, subscriptions] = entries[index];
    const stored = doc.data();
    if (typeof stored.subscriptionId !== "string" || !subscriptions.has(stored.subscriptionId)) return;
    if (!(toMillis(stored.expiresAt) > at)) return;
    if (typeof stored.fcmToken !== "string" || stored.fcmToken.length === 0) return;
    targets.push({ hash, token: stored.fcmToken, renew: subscriptions.get(stored.subscriptionId) });
  });
  return targets;
}

function buildMessage({ hash, token, renew }) {
  const data = { type: "outlook_sync", stateHash: hash };
  if (renew) data.renew = "1";
  return { token, data, android: { priority: "high", ttl: FCM_TTL_MS } };
}

/** Deletes a registration whose token FCM rejected for good, unless the phone has registered a new one since. */
async function removeIfTokenUnchanged(db, hash, failedToken) {
  const ref = db.collection(COLLECTION).doc(hash);
  return db.runTransaction(async (transaction) => {
    const doc = await transaction.get(ref);
    if (!doc.exists || doc.data().fcmToken !== failedToken) return false;
    transaction.delete(ref);
    return true;
  });
}

/**
 * Sends one hint per target, retrying transient failures while the time budget allows.
 * Returns counts and whether any transient failure remains.
 */
async function sendHints({ db, messaging, now, sleep }, targets, startedAt) {
  const result = { sent: 0, removed: 0, failed: 0, transient: 0, errors: {} };
  let pending = targets;
  for (let attempt = 0; pending.length > 0; attempt += 1) {
    let responses;
    try {
      ({ responses } = await messaging.sendEach(pending.map(buildMessage)));
    } catch (error) {
      // The whole call failed (network, auth): every target is still pending.
      responses = pending.map(() => ({ success: false, error: { code: error?.code ?? "messaging/unknown-error" } }));
    }
    const retry = [];
    await Promise.all(responses.map(async (response, index) => {
      const target = pending[index];
      if (response?.success) {
        result.sent += 1;
        return;
      }
      const code = typeof response?.error?.code === "string" ? response.error.code : "messaging/unknown-error";
      if (TRANSIENT_ERRORS.has(code) || !code.startsWith("messaging/")) {
        retry.push({ target, code });
        return;
      }
      result.errors[code] = (result.errors[code] ?? 0) + 1;
      if (PERMANENT_ERRORS.has(code) && await removeIfTokenUnchanged(db, target.hash, target.token)) result.removed += 1;
      else result.failed += 1;
    }));
    const delay = RETRY_DELAYS_MS[attempt];
    if (retry.length === 0) break;
    if (delay === undefined || now() - startedAt + delay > RETRY_BUDGET_MS) {
      for (const { code } of retry) result.errors[code] = (result.errors[code] ?? 0) + 1;
      result.transient = retry.length;
      break;
    }
    await sleep(delay);
    pending = retry.map(({ target }) => target);
  }
  return result;
}

const isValidationToken = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_VALIDATION_TOKEN_LENGTH;

/**
 * The HTTPS handler Graph posts to, for both change and lifecycle notifications.
 * - `?validationToken=...`: echo it as text/plain within Graph's 10 seconds.
 * - A notification batch: answer 202 once every hint is sent or rejected for good; 503 when some
 *   failed transiently so Graph redelivers. Unknown or mismatched states still get 202 so a caller
 *   learns nothing about which states exist.
 */
function createNotifyHandler({ db, messaging, logger, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  return async function outlookNotify(req, res) {
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    if (req.method !== "POST") {
      res.set("Allow", "POST");
      res.status(405).send("");
      return;
    }
    const validationToken = req.query?.validationToken;
    if (validationToken !== undefined) {
      if (!isValidationToken(validationToken)) {
        res.status(400).send("");
        return;
      }
      res.status(200).type("text/plain").send(validationToken);
      return;
    }

    const startedAt = now();
    let body = req.body;
    if (!isObject(body) && Buffer.isBuffer(req.rawBody)) {
      try { body = JSON.parse(req.rawBody.toString("utf8")); } catch { body = null; }
    }
    if (!isObject(body) || !Array.isArray(body.value)) {
      res.status(400).send("");
      return;
    }

    let outcome;
    try {
      const { groups, ignored, received } = groupNotifications(body);
      const targets = await resolveTargets(db, groups, startedAt);
      const sent = await sendHints({ db, messaging, now, sleep }, targets, startedAt);
      outcome = { received, ignored, states: groups.size, matched: targets.length, renew: targets.filter((t) => t.renew).length,
        sent: sent.sent, removed: sent.removed, failed: sent.failed, transient: sent.transient, errors: sent.errors };
    } catch (error) {
      // Firestore unavailable or similar: let Graph redeliver.
      logger.error("Outlook notification failed", { name: error?.name, code: error?.code });
      res.status(503).send("");
      return;
    }
    logger.info("Outlook notifications", outcome);
    res.status(outcome.transient > 0 ? 503 : 202).send("");
  };
}

/** Deletes registrations whose Graph subscription has expired. Returns how many were deleted. */
async function pruneExpired({ db, now = Date.now, maxBatches = 50 }) {
  const cutoff = new Date(now());
  let deleted = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    // A phone can renew a route while the cleanup is running. Read and delete atomically.
    const count = await db.runTransaction(async (tx) => {
      const expired = db.collection(COLLECTION).where("expiresAt", "<=", cutoff).limit(PRUNE_BATCH);
      const snapshot = await tx.get(expired);
      for (const doc of snapshot.docs) tx.delete(doc.ref);
      return snapshot.size;
    });
    deleted += count;
    if (count < PRUNE_BATCH) break;
  }
  return deleted;
}

module.exports = {
  CLOCK_SKEW_MS,
  COLLECTION,
  FCM_TTL_MS,
  MAX_LIFETIME_MS,
  OutlookRequestError,
  buildMessage,
  createNotifyHandler,
  groupNotifications,
  parseRegistration,
  pruneExpired,
  register,
  stateHash,
  unregister,
};
