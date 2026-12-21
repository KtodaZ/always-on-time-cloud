"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RESET_VALUE } = require("firebase-functions/v2/options");

test("index exports the feedback trigger unchanged alongside the other functions", () => {
  const functions = require("../index");
  assert.deepEqual(Object.keys(functions).sort(), [
    "assistantDeviceApi",
    "assistantMcp",
    "assistantOauth",
    "calculateTravelRoute",
    "capAssistantDevices",
    "capAssistantSnapshots",
    "capSyncedHistory",
    "deleteOrphanFeedbackUploads",
    "deleteSyncedAccount",
    "listAssistantConnections",
    "outlookNotify",
    "outlookRegister",
    "outlookUnregister",
    "pruneAssistantConnections",
    "pruneOutlookSubscriptions",
    "pruneSyncedHistory",
    "publishFeedbackNotification",
    "resumeAccountDeletions",
    "revokeAssistantConnection",
    "scrubFeedbackDiagnostics",
    "sendAssistantUsageSummary",
    "undoAssistantChange",
  ]);

  const scrub = functions.scrubFeedbackDiagnostics.__endpoint;
  assert.equal(scrub.eventTrigger.eventType, "google.cloud.storage.object.v1.finalized");
  assert.deepEqual(scrub.eventTrigger.eventFilters, { bucket: "always-on-time-zombit-2026.firebasestorage.app" });
  assert.equal(scrub.secretEnvironmentVariables, RESET_VALUE, "the scrub reads no secrets");

  const feedback = functions.publishFeedbackNotification.__endpoint;
  assert.deepEqual(feedback.region, ["us-central1"]);
  assert.equal(feedback.maxInstances, 1);
  assert.equal(feedback.eventTrigger.eventType, "google.cloud.firestore.document.v1.created");
  assert.deepEqual(feedback.eventTrigger.eventFilterPathPatterns, { document: "feedback/{feedbackId}" });
  assert.equal(feedback.eventTrigger.retry, true);
  assert.deepEqual(feedback.secretEnvironmentVariables, [{ key: "FEEDBACK_DISCORD_WEBHOOK_URL" }],
    "the feedback trigger reads only its webhook secret, never the APNs key");

  // The iOS calendar relay runs on Cloudflare (workers/ios-relay), not here.
  assert.equal(Object.keys(functions).some((name) => /^(ios|scheduleIos|deliverIos)/.test(name)), false);

  const route = functions.calculateTravelRoute.__endpoint;
  assert.deepEqual(route.region, ["us-central1"]);
  assert.ok(route.callableTrigger, "the route proxy is a callable function");
  assert.deepEqual(route.secretEnvironmentVariables, [{ key: "TOMTOM_API_KEY" }, { key: "TRAVEL_ROUTE_API_KEY" }]);

  // The assistant endpoints are public HTTP (Hosting rewrites to them). Only the functions that can
  // push a change, ping or publish request to an iPhone read the APNs key; the others send only
  // `state`, which iPhones skip. Only the weekly summary reads the Discord webhook.
  for (const [name, secrets] of [["assistantMcp", [{ key: "APNS_AUTH_KEY_P8" }]], ["assistantOauth", RESET_VALUE]]) {
    const endpoint = functions[name].__endpoint;
    assert.deepEqual(endpoint.region, ["us-central1"], name);
    assert.deepEqual(endpoint.httpsTrigger, { invoker: ["public"] }, name);
    assert.deepEqual(endpoint.secretEnvironmentVariables, secrets, name);
  }
  for (const [name, secrets] of [
    ["listAssistantConnections", RESET_VALUE], ["revokeAssistantConnection", RESET_VALUE], ["undoAssistantChange", [{ key: "APNS_AUTH_KEY_P8" }]],
  ]) {
    assert.ok(functions[name].__endpoint.callableTrigger, name);
    assert.deepEqual(functions[name].__endpoint.secretEnvironmentVariables, secrets, name);
  }
  assert.equal(functions.pruneAssistantConnections.__endpoint.secretEnvironmentVariables, RESET_VALUE);
  // The iPhone extension's API authenticates with a per-device key and never reads a secret.
  const deviceApi = functions.assistantDeviceApi.__endpoint;
  assert.deepEqual(deviceApi.region, ["us-central1"]);
  assert.deepEqual(deviceApi.httpsTrigger, { invoker: ["public"] });
  assert.equal(deviceApi.secretEnvironmentVariables, RESET_VALUE, "the device API never touches the APNs key");
  assert.equal(deviceApi.maxInstances, 10);
  assert.equal(deviceApi.timeoutSeconds, 30);
  assert.equal(deviceApi.availableMemoryMb, 512);
  assert.deepEqual(functions.sendAssistantUsageSummary.__endpoint.secretEnvironmentVariables, [{ key: "FEEDBACK_DISCORD_WEBHOOK_URL" }]);
  assert.equal(functions.sendAssistantUsageSummary.__endpoint.scheduleTrigger.schedule, "every monday 09:00");

  // Storage caps: each trigger fires only on new documents in its own account collection.
  for (const [name, document] of [
    ["capSyncedHistory", "accounts/{uid}/history/{recordId}"],
    ["capAssistantDevices", "accounts/{uid}/assistantDevices/{deviceId}"],
    ["capAssistantSnapshots", "accounts/{uid}/assistantSnapshots/{deviceId}"],
  ]) {
    const endpoint = functions[name].__endpoint;
    assert.equal(endpoint.eventTrigger.eventType, "google.cloud.firestore.document.v1.created", name);
    assert.deepEqual(endpoint.eventTrigger.eventFilterPathPatterns, { document }, name);
    assert.equal(endpoint.secretEnvironmentVariables, RESET_VALUE, name);
  }
  for (const name of ["deleteOrphanFeedbackUploads", "resumeAccountDeletions"]) {
    assert.ok(functions[name].__endpoint.scheduleTrigger, name);
    assert.equal(functions[name].__endpoint.secretEnvironmentVariables, RESET_VALUE, name);
  }
  // Outlook: App Check callables, a public Graph webhook and a scheduled cleanup, none with secrets.
  for (const name of ["outlookRegister", "outlookUnregister"]) {
    const endpoint = functions[name].__endpoint;
    assert.deepEqual(endpoint.region, ["us-central1"], name);
    assert.ok(endpoint.callableTrigger, name);
    assert.equal(endpoint.secretEnvironmentVariables, RESET_VALUE, name);
  }
  const notify = functions.outlookNotify.__endpoint;
  assert.deepEqual(notify.region, ["us-central1"]);
  assert.deepEqual(notify.httpsTrigger, { invoker: ["public"] });
  assert.equal(notify.secretEnvironmentVariables, RESET_VALUE);
  assert.equal(functions.pruneOutlookSubscriptions.__endpoint.scheduleTrigger.schedule, "every 6 hours");

  // Deleting a large account can take minutes; a stopped deletion is resumed.
  assert.equal(functions.deleteSyncedAccount.__endpoint.timeoutSeconds, 540);
});
