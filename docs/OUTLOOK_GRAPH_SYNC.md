# Outlook push updates

The Android app can follow an Outlook calendar through Microsoft Graph change notifications, so a
moved or cancelled meeting reaches the phone within seconds instead of at its next scheduled
refresh. The phone signs in to Microsoft and creates the Graph subscription itself. The server only
relays "something changed" from Graph to the phone; it never receives a Microsoft token or any
calendar data.

Code: [`functions/outlook-graph.js`](../functions/outlook-graph.js) and
[`outlook-graph-functions.js`](../functions/outlook-graph-functions.js). All functions run in
`us-central1`.

## Flow

1. The phone generates `state`: 32 random bytes as unpadded base64url (43 characters). It creates
   a Graph subscription with `clientState` set to `state`, and with `notificationUrl` and
   `lifecycleNotificationUrl` both pointing at `outlookNotify`.
2. The phone calls `outlookRegister` with `{state, subscriptionId, expiresAt, token}`.
3. Graph posts notifications to `outlookNotify`, which sends the phone a data-only FCM message.
4. The phone reads Outlook itself and reschedules alarms. When it renews or replaces the
   subscription, or its FCM token rotates, it calls `outlookRegister` again with the same `state`.
5. When the user removes the account, the phone deletes the Graph subscription and calls
   `outlookUnregister`.

## Functions

### `outlookRegister` (callable, App Check enforced)

Input `{state, subscriptionId, expiresAt, token}`:

- `state`: `^[A-Za-z0-9_-]{43}$`.
- `subscriptionId`: the Graph subscription id (a GUID). Stored lowercase.
- `expiresAt`: integer epoch milliseconds, in the future and at most 7 days ahead (Graph's limit
  for Outlook events), with 5 minutes of tolerance for clock differences.
- `token`: the FCM registration token (`^[A-Za-z0-9_:-]{1,4096}$`).

Writes `outlookSubscriptions/{sha256(state)}` and returns `{ok: true}`. Calling again with the same
state replaces the subscription id, token and expiry, so token rotation, renewal and a recreated
subscription all use the same call. Invalid input fails with `invalid-argument`.

Possession of `state` is what authorizes changes to its registration; there is no account. App
Check limits callers to genuine app installs.

### `outlookUnregister` (callable, App Check enforced)

Input `{state}`. Deletes the registration. Succeeds whether or not one existed.

### `outlookNotify` (public HTTPS)

Graph cannot authenticate to us, so every notification is checked against stored data:

- `POST ?validationToken=…`: answers `200`, `text/plain`, with the token exactly as received
  (Graph's subscription and lifecycle URL validation). Tokens over 4096 characters get `400`.
- `POST` with a notification batch (`{value: [...]}`, change or lifecycle notifications):
  1. Entries without a well-formed `clientState` and `subscriptionId` are dropped before any read.
  2. Entries are grouped by `sha256(clientState)`. Each group costs one document read.
  3. A group is sent only if its registration exists, has not expired, and its stored
     `subscriptionId` matches an entry in the batch.
  4. One FCM message per matching registration (duplicates in a batch coalesce):

     ```json
     {"type": "outlook_sync", "stateHash": "<lowercase sha256 hex of state>"}
     ```

     plus `"renew": "1"` when any matching entry was a lifecycle notification
     (`reauthorizationRequired`, `subscriptionRemoved`, `missed`). The phone then renews or
     recreates the subscription and reconciles. Messages are data-only, Android `priority: high`,
     TTL 1 hour, without a collapse key so a pending `renew` is never replaced by a plain sync.
  5. Answers `202`. Unknown or mismatched states get `202` as well, so nobody can probe which
     states exist.
- Other methods get `405`. A body that is not a notification batch gets `400`.

FCM failures:

- `registration-token-not-registered` and `invalid-registration-token` delete the registration,
  unless the phone registered a new token in the meantime.
- Internal, unavailable, unknown and project rate-limit errors, and a failed `sendEach` call, are
  retried after 250 ms and 750 ms while the request is under 2 seconds old (Graph expects an
  answer within 3 seconds). If some still fail, the answer is `503` and Graph redelivers the batch
  later; registrations already notified may get a second hint, which the phone treats as one more
  sync.
- Other errors are logged by code and dropped.

A Firestore failure also answers `503`.

### `pruneOutlookSubscriptions` (scheduled, every 6 hours)

Deletes registrations whose `expiresAt` has passed. `outlookNotify` already ignores expired ones.

## What is stored

`outlookSubscriptions/{sha256(state)}`: `subscriptionId`, `fcmToken`, `expiresAt`, `updatedAt`.
The raw `state` is never stored. The collection is server-only in
[`firestore.rules`](../firestore.rules). A registration lasts until it is unregistered, its token
is rejected, or it expires (at most about 7 days unless renewed).

## What is logged

Per batch: counts of entries received, ignored, states, matches, renew hints, messages sent,
removed, failed and transiently failed, and FCM error codes. Never a state, state hash, FCM token,
subscription id, tenant id, resource path or any other notification content.
