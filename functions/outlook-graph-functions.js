"use strict";

const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const { logger } = require("firebase-functions");
const { HttpsError, onCall, onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");

const { OutlookRequestError, createNotifyHandler, pruneExpired, register, unregister } = require("./outlook-graph");

const REGION = "us-central1";

async function callable(action, request) {
  try {
    return await action({ db: getFirestore() }, request.data);
  } catch (error) {
    if (error instanceof OutlookRequestError) throw new HttpsError(error.code, error.message);
    logger.error("Outlook registration failed", { name: error?.name, code: error?.code });
    throw new HttpsError("internal", "Outlook registration failed");
  }
}

// Only genuine app installs (App Check) may register or remove an Outlook subscription. Holding the
// random state is what authorizes changes to its registration; no account is needed.
exports.outlookRegister = onCall(
  { region: REGION, enforceAppCheck: true, maxInstances: 10, timeoutSeconds: 10, memory: "256MiB" },
  (request) => callable(register, request),
);

exports.outlookUnregister = onCall(
  { region: REGION, enforceAppCheck: true, maxInstances: 10, timeoutSeconds: 10, memory: "256MiB" },
  (request) => callable(unregister, request),
);

// Microsoft Graph's notificationUrl and lifecycleNotificationUrl. Public: Graph cannot authenticate,
// so each notification is checked against the stored hash of its clientState and its subscription id.
let notifyHandler;
exports.outlookNotify = onRequest(
  { region: REGION, invoker: "public", maxInstances: 20, timeoutSeconds: 30, memory: "256MiB" },
  (req, res) => {
    notifyHandler ??= createNotifyHandler({ db: getFirestore(), messaging: getMessaging(), logger });
    return notifyHandler(req, res);
  },
);

exports.pruneOutlookSubscriptions = onSchedule(
  { schedule: "every 6 hours", region: REGION, maxInstances: 1, timeoutSeconds: 300 },
  async () => {
    const deleted = await pruneExpired({ db: getFirestore() });
    logger.info("Pruned expired Outlook subscriptions", { deleted });
  },
);
