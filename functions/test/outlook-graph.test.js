"use strict";

const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const test = require("node:test");

const { FakeFirestore } = require("../testing/fake-firestore");
const {
  CLOCK_SKEW_MS, COLLECTION, FCM_TTL_MS, MAX_LIFETIME_MS, OutlookRequestError,
  createNotifyHandler, pruneExpired, register, stateHash, unregister,
} = require("../outlook-graph");

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const newState = () => randomBytes(32).toString("base64url");
const SUB = "0f9c6a5e-1d2b-4c3d-8e7f-a1b2c3d4e5f6";
const SUB2 = "11111111-2222-4333-8444-555555555555";
const TOKEN = "fcm-token_A:1";

function registration(overrides = {}) {
  return { state: newState(), subscriptionId: SUB, expiresAt: NOW + 3 * 24 * HOUR, token: TOKEN, ...overrides };
}

function stubMessaging(script = () => ({ success: true })) {
  const calls = [];
  return {
    calls,
    async sendEach(messages) {
      calls.push(messages);
      const outcome = script(messages, calls.length);
      if (outcome instanceof Error) throw outcome;
      return { responses: messages.map((message, index) => (typeof outcome === "function" ? outcome(message, index) : outcome)) };
    },
  };
}

function stubResponse() {
  const res = { statusCode: null, headers: {}, body: undefined };
  res.set = (name, value) => { res.headers[name.toLowerCase()] = value; return res; };
  res.type = (value) => res.set("Content-Type", value);
  res.status = (code) => { res.statusCode = code; return res; };
  res.send = (body) => { res.body = body; return res; };
  return res;
}

const logs = [];
const logger = { info: (...args) => logs.push(["info", ...args]), error: (...args) => logs.push(["error", ...args]), warn: (...args) => logs.push(["warn", ...args]) };

function handler(db, messaging, { now = () => NOW } = {}) {
  const sleeps = [];
  const handle = createNotifyHandler({ db, messaging, logger, now, sleep: async (ms) => { sleeps.push(ms); } });
  return { handle, sleeps };
}

async function post(handle, body, query = {}) {
  const res = stubResponse();
  await handle({ method: "POST", query, body }, res);
  return res;
}

const change = (state, subscriptionId = SUB, extra = {}) => ({
  subscriptionId, clientState: state, changeType: "updated", resource: "Users/x/Events/y", tenantId: "t", ...extra,
});

test("stateHash is the lowercase SHA-256 hex of the state", () => {
  const state = newState();
  assert.equal(state.length, 43);
  assert.equal(stateHash(state), createHash("sha256").update(state).digest("hex"));
  assert.match(stateHash(state), /^[0-9a-f]{64}$/);
});

test("register stores only the hash, subscription, token and expiry", async () => {
  const db = new FakeFirestore();
  const input = registration();
  assert.deepEqual(await register({ db, now: () => NOW }, input), { ok: true });
  const stored = db.documents.get(`${COLLECTION}/${stateHash(input.state)}`);
  assert.deepEqual(Object.keys(stored).sort(), ["expiresAt", "fcmToken", "subscriptionId", "updatedAt"]);
  assert.equal(stored.subscriptionId, SUB);
  assert.equal(stored.fcmToken, TOKEN);
  assert.equal(stored.expiresAt.getTime(), input.expiresAt);
  assert.equal(JSON.stringify([...db.documents]).includes(input.state), false, "the raw state is never stored");
});

test("registering the same state again rotates the token and renews the subscription", async () => {
  const db = new FakeFirestore();
  const first = registration();
  await register({ db, now: () => NOW }, first);
  await register({ db, now: () => NOW + HOUR }, { ...first, token: "rotated", subscriptionId: SUB2.toUpperCase(), expiresAt: NOW + 6 * 24 * HOUR });
  const paths = [...db.documents.keys()].filter((path) => path.startsWith(`${COLLECTION}/`));
  assert.equal(paths.length, 1);
  const stored = db.documents.get(paths[0]);
  assert.equal(stored.fcmToken, "rotated");
  assert.equal(stored.subscriptionId, SUB2, "subscription ids are stored lowercase");
  assert.equal(stored.expiresAt.getTime(), NOW + 6 * 24 * HOUR);
});

test("register rejects malformed input", async () => {
  const db = new FakeFirestore();
  const bad = [
    null,
    "string",
    registration({ state: "short" }),
    registration({ state: `${newState().slice(0, 42)}=` }),
    registration({ state: `${newState()}A` }),
    registration({ subscriptionId: "not-a-uuid" }),
    registration({ expiresAt: NOW }),
    registration({ expiresAt: NOW - 1 }),
    registration({ expiresAt: NOW + MAX_LIFETIME_MS + CLOCK_SKEW_MS + 1 }),
    registration({ expiresAt: String(NOW + HOUR) }),
    registration({ expiresAt: NOW + HOUR + 0.5 }),
    registration({ token: "" }),
    registration({ token: "has space" }),
    registration({ token: "x".repeat(4097) }),
  ];
  for (const input of bad) {
    await assert.rejects(register({ db, now: () => NOW }, input), (error) => error instanceof OutlookRequestError && error.code === "invalid-argument");
  }
  assert.equal(db.documents.size, 0);
  // Exactly seven days (Graph's maximum) is accepted, with a little clock skew.
  await register({ db, now: () => NOW }, registration({ expiresAt: NOW + MAX_LIFETIME_MS + CLOCK_SKEW_MS }));
});

test("unregister is idempotent and validates the state", async () => {
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);
  assert.deepEqual(await unregister({ db }, { state: input.state }), { ok: true });
  assert.deepEqual(await unregister({ db }, { state: input.state }), { ok: true });
  assert.deepEqual(await unregister({ db }, { state: newState() }), { ok: true });
  assert.equal(db.documents.size, 0);
  await assert.rejects(unregister({ db }, { state: "nope" }), OutlookRequestError);
  await assert.rejects(unregister({ db }, undefined), OutlookRequestError);
});

test("the validation token is echoed exactly as text/plain", async () => {
  const db = new FakeFirestore();
  const { handle } = handler(db, stubMessaging());
  const token = "Validation: Testing client application reachability for subscription Request-Id: 2b1a+/= é";
  const res = await post(handle, undefined, { validationToken: token });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, token);
  assert.equal(res.headers["content-type"], "text/plain");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(db.reads, 0);

  assert.equal((await post(handle, undefined, { validationToken: ["a", "b"] })).statusCode, 400);
  assert.equal((await post(handle, undefined, { validationToken: "x".repeat(4097) })).statusCode, 400);
  const get = stubResponse();
  await handle({ method: "GET", query: { validationToken: token } }, get);
  assert.equal(get.statusCode, 405);
});

test("a change notification sends one high-priority data-only hint", async () => {
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);
  const messaging = stubMessaging();
  const { handle } = handler(db, messaging);
  const res = await post(handle, { value: [change(input.state, SUB.toUpperCase())] });
  assert.equal(res.statusCode, 202);
  assert.equal(messaging.calls.length, 1);
  assert.deepEqual(messaging.calls[0], [{
    token: TOKEN,
    data: { type: "outlook_sync", stateHash: stateHash(input.state) },
    android: { priority: "high", ttl: FCM_TTL_MS },
  }]);
  assert.ok(FCM_TTL_MS > 0 && FCM_TTL_MS <= 24 * HOUR);
});

test("duplicates in a batch coalesce into one hint per state; any lifecycle event adds renew", async () => {
  const db = new FakeFirestore();
  const a = registration();
  const b = registration({ token: "token-b" });
  await register({ db, now: () => NOW }, a);
  await register({ db, now: () => NOW }, b);
  const messaging = stubMessaging();
  const { handle } = handler(db, messaging);
  const res = await post(handle, { value: [
    change(a.state), change(a.state, SUB, { changeType: "created" }), change(a.state),
    change(b.state), { subscriptionId: SUB, clientState: b.state, lifecycleEvent: "reauthorizationRequired" }, change(b.state),
  ] });
  assert.equal(res.statusCode, 202);
  assert.equal(messaging.calls.length, 1);
  const byToken = Object.fromEntries(messaging.calls[0].map((message) => [message.token, message.data]));
  assert.deepEqual(byToken, {
    [TOKEN]: { type: "outlook_sync", stateHash: stateHash(a.state) },
    "token-b": { type: "outlook_sync", stateHash: stateHash(b.state), renew: "1" },
  });
});

test("every lifecycle event, alone, sends a renew hint", async () => {
  for (const lifecycleEvent of ["reauthorizationRequired", "subscriptionRemoved", "missed"]) {
    const db = new FakeFirestore();
    const input = registration();
    await register({ db, now: () => NOW }, input);
    const messaging = stubMessaging();
    const { handle } = handler(db, messaging);
    const res = await post(handle, { value: [{ subscriptionId: SUB, clientState: input.state, lifecycleEvent, subscriptionExpirationDateTime: "2026-12-16T00:00:00Z" }] });
    assert.equal(res.statusCode, 202, lifecycleEvent);
    assert.deepEqual(messaging.calls[0][0].data, { type: "outlook_sync", stateHash: stateHash(input.state), renew: "1" }, lifecycleEvent);
  }
});

test("nothing is sent for an unknown state, a mismatched subscription, an expired registration or a malformed entry", async () => {
  const db = new FakeFirestore();
  const live = registration();
  const expired = registration({ expiresAt: NOW + HOUR });
  await register({ db, now: () => NOW }, live);
  await register({ db, now: () => NOW }, expired);
  const messaging = stubMessaging();
  const { handle } = handler(db, messaging, { now: () => NOW + 2 * HOUR });
  const res = await post(handle, { value: [
    change(newState()),
    change(live.state, SUB2),
    change(expired.state),
    { subscriptionId: SUB, clientState: "short" },
    { subscriptionId: "bad", clientState: live.state },
    { subscriptionId: SUB },
    "junk",
    // A lifecycle event for the right state but the wrong subscription must not renew the live one.
    { subscriptionId: SUB2, clientState: live.state, lifecycleEvent: "subscriptionRemoved" },
  ] });
  assert.equal(res.statusCode, 202, "Graph always gets 202, so states can't be probed");
  assert.equal(messaging.calls.length, 0);
  // Malformed entries are dropped before any Firestore read.
  assert.equal(db.reads, 3);
});

test("a batch with a mismatched and a matching subscription for one state sends one hint", async () => {
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);
  const messaging = stubMessaging();
  const { handle } = handler(db, messaging);
  await post(handle, { value: [{ subscriptionId: SUB2, clientState: input.state, lifecycleEvent: "subscriptionRemoved" }, change(input.state)] });
  assert.deepEqual(messaging.calls[0].map((message) => message.data), [{ type: "outlook_sync", stateHash: stateHash(input.state) }]);
});

test("malformed bodies get 400 and the raw body is parsed when needed", async () => {
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);
  const messaging = stubMessaging();
  const { handle } = handler(db, messaging);
  assert.equal((await post(handle, undefined)).statusCode, 400);
  assert.equal((await post(handle, { value: "x" })).statusCode, 400);
  const res = stubResponse();
  await handle({ method: "POST", query: {}, body: undefined, rawBody: Buffer.from(JSON.stringify({ value: [change(input.state)] })) }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(messaging.calls.length, 1);
});

test("a permanently invalid FCM token removes the registration unless it was replaced", async () => {
  const db = new FakeFirestore();
  const gone = registration({ token: "gone" });
  const rotated = registration({ token: "old" });
  await register({ db, now: () => NOW }, gone);
  await register({ db, now: () => NOW }, rotated);
  const messaging = stubMessaging(() => async () => null);
  messaging.sendEach = async (messages) => {
    // The second phone registers a new token while its old one is being rejected.
    await register({ db, now: () => NOW }, { ...rotated, token: "new" });
    return { responses: messages.map((message) => ({ success: false, error: { code: message.token === "gone" ? "messaging/registration-token-not-registered" : "messaging/invalid-registration-token" } })) };
  };
  const { handle } = handler(db, messaging);
  const res = await post(handle, { value: [change(gone.state), change(rotated.state)] });
  assert.equal(res.statusCode, 202);
  assert.equal(db.documents.has(`${COLLECTION}/${stateHash(gone.state)}`), false);
  assert.equal(db.documents.get(`${COLLECTION}/${stateHash(rotated.state)}`).fcmToken, "new");
});

test("transient FCM failures are retried, and 503 lets Graph redeliver when they persist", async () => {
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);

  // Recovers on the second attempt.
  let messaging = stubMessaging((messages, call) => (call === 1 ? { success: false, error: { code: "messaging/server-unavailable" } } : { success: true }));
  let { handle, sleeps } = handler(db, messaging);
  assert.equal((await post(handle, { value: [change(input.state)] })).statusCode, 202);
  assert.equal(messaging.calls.length, 2);
  assert.deepEqual(sleeps, [250]);

  // A thrown sendEach (network) counts as transient too; it never succeeds.
  messaging = stubMessaging(() => Object.assign(new Error("socket hang up"), { code: "app/network-error" }));
  ({ handle, sleeps } = handler(db, messaging));
  assert.equal((await post(handle, { value: [change(input.state)] })).statusCode, 503);
  assert.equal(messaging.calls.length, 3);
  assert.deepEqual(sleeps, [250, 750]);
  assert.ok(db.documents.has(`${COLLECTION}/${stateHash(input.state)}`), "a transient failure never removes the registration");

  // Retries stop when they would run past the time budget.
  let clock = NOW;
  messaging = stubMessaging(() => ({ success: false, error: { code: "messaging/internal-error" } }));
  ({ handle, sleeps } = handler(db, messaging, { now: () => { clock += 1900; return clock; } }));
  assert.equal((await post(handle, { value: [change(input.state)] })).statusCode, 503);
  assert.equal(messaging.calls.length, 1);
});

test("only failed targets are retried", async () => {
  const db = new FakeFirestore();
  const a = registration({ token: "a" });
  const b = registration({ token: "b" });
  await register({ db, now: () => NOW }, a);
  await register({ db, now: () => NOW }, b);
  const messaging = stubMessaging((messages, call) => (message) => (call === 1 && message.token === "b" ? { success: false, error: { code: "messaging/internal-error" } } : { success: true }));
  const { handle } = handler(db, messaging);
  assert.equal((await post(handle, { value: [change(a.state), change(b.state)] })).statusCode, 202);
  assert.deepEqual(messaging.calls.map((call) => call.map((message) => message.token)), [["a", "b"], ["b"]]);
});

test("a non-transient, non-permanent FCM error is dropped without retry or removal", async () => {
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);
  const messaging = stubMessaging(() => ({ success: false, error: { code: "messaging/invalid-argument" } }));
  const { handle } = handler(db, messaging);
  assert.equal((await post(handle, { value: [change(input.state)] })).statusCode, 202);
  assert.equal(messaging.calls.length, 1);
  assert.ok(db.documents.has(`${COLLECTION}/${stateHash(input.state)}`));
});

test("a Firestore failure answers 503", async () => {
  const db = new FakeFirestore();
  db.collection = () => ({ doc: () => ({ get: async () => { throw Object.assign(new Error("unavailable"), { code: 14 }); } }) });
  const { handle } = handler(db, stubMessaging());
  assert.equal((await post(handle, { value: [change(newState())] })).statusCode, 503);
});

test("logs carry counts only, never states, hashes, tokens or subscription ids", async () => {
  logs.length = 0;
  const db = new FakeFirestore();
  const input = registration();
  await register({ db, now: () => NOW }, input);
  const { handle } = handler(db, stubMessaging(() => ({ success: false, error: { code: "messaging/registration-token-not-registered" } })));
  await post(handle, { value: [change(input.state), change(newState())] });
  const text = JSON.stringify(logs);
  for (const secret of [input.state, stateHash(input.state), TOKEN, SUB]) assert.equal(text.includes(secret), false, secret);
  assert.match(text, /"removed":1/);
});

test("pruneExpired deletes expired registrations and keeps live ones", async () => {
  const db = new FakeFirestore();
  const live = registration({ expiresAt: NOW + 2 * HOUR });
  await register({ db, now: () => NOW }, live);
  for (let i = 0; i < 450; i += 1) await register({ db, now: () => NOW }, registration({ expiresAt: NOW + HOUR }));
  assert.equal(await pruneExpired({ db, now: () => NOW + HOUR }), 450);
  assert.deepEqual([...db.documents.keys()], [`${COLLECTION}/${stateHash(live.state)}`]);
  assert.equal(await pruneExpired({ db, now: () => NOW + HOUR }), 0);
});
