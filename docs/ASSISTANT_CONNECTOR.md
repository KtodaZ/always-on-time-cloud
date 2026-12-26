# Assistant connector

A remote [MCP](https://modelcontextprotocol.io) server that lets Claude or ChatGPT read and change
a user's Always On Time alarm settings. It never reads or changes a calendar: the phone shares a
summary of upcoming events and alarms, and the connector writes alarm settings into the same
account-sync records the app already uses. The phone/server/Firestore contract is
[ASSISTANT_PROTOCOL.md](ASSISTANT_PROTOCOL.md).

Code: [`functions/assistant-*.js`](../functions/assistant-functions.js), consent page
[`account-web/connect/`](../account-web/connect/index.html), App Link and Universal Link fallback
[`account-web/open/`](../account-web/open/index.html).

## Endpoints

All on `https://alwaysontime.zombit.io` (Hosting rewrites to the functions):

| Path | Function | Purpose |
| --- | --- | --- |
| `POST /mcp` | `assistantMcp` | MCP Streamable HTTP, stateless JSON responses. Bearer token required; a 401 points to the metadata below. |
| `GET /.well-known/oauth-protected-resource[/mcp]` | `assistantOauth` | RFC 9728 resource metadata |
| `GET /.well-known/oauth-authorization-server` | `assistantOauth` | RFC 8414 server metadata |
| `POST /oauth/register` | `assistantOauth` | Dynamic client registration (RFC 7591) |
| `GET /oauth/authorize` | `assistantOauth` | Starts a request and redirects to the consent page |
| `POST /oauth/consent`, `POST /oauth/approve` | `assistantOauth` | Used by the consent page |
| `POST /oauth/token` | `assistantOauth` | Code and refresh token exchange |
| `POST /oauth/revoke` | `assistantOauth` | RFC 7009 revocation (revokes the whole connection) |
| `/connect/` | Hosting | Consent page: Google sign-in (email sign-in for the [review account](#review-account)), what the assistant can see and change, Approve/Cancel |
| `/open/**` | Hosting | Fallback for App Links and Universal Links when the app did not open them |
| `/.well-known/assetlinks.json` | Hosting | Android App Links verification |
| `/.well-known/apple-app-site-association` | Hosting | iOS Universal Links verification (`/open` and `/open/*` for `LRTR5A87Y6.com.zombitstudios.alwaysontime`) |

Hosting also serves these paths on the project's default domains
(`always-on-time-zombit-2026.web.app` and `.firebaseapp.com`, recognized by `X-Forwarded-Host`).
There the OAuth and discovery paths answer `308` to the same path and query on the custom domain,
which keeps the method and body. `/mcp` answers `410` with a JSON-RPC error naming the new URL
instead of redirecting: clients drop the bearer token when a redirect changes host, and a token or
resource indicator for the old URL is not valid here, so the assistant has to add the connector
again. The emulators skip this.

The app calls `listAssistantConnections`, `revokeAssistantConnection` and `undoAssistantChange`
(the activity log's Undo, with the same checks as the `undo` tool) (callable functions;
Google sign-in and an active synced account required). `listAssistantConnections` returns
`{connections: [{grantId, clientName, assistant, verified, clientHost, scopes, createdAt,
lastUsedAt, setupConfirmedAt}]}`, most recently used first: `assistant` is `claude`, `chatgpt` or
`other`, `clientName` is "Unverified app" unless `verified`, `clientHost` is the host the
connection's codes went to (null for connections made before it was recorded), and times are epoch
ms or null. `pruneAssistantConnections` runs daily and
`sendAssistantUsageSummary` posts anonymous weekly totals to the developer's Discord channel.

## OAuth

OAuth 2.1 with PKCE (S256 only), scopes `alarms.read alarms.write`, and the `iss` response
parameter (RFC 9207).

- Clients register either with a Client ID Metadata Document (an `https` URL as `client_id`) or
  with dynamic registration. Metadata documents are fetched with SSRF guards: https on the default
  port, a host name (not an IP), every resolved address public, no redirects, 5 KB and 5 s limits.
  They are cached for a day. Only `/oauth/authorize` fetches one; the token and revoke endpoints
  use the stored client and reject unknown ones. A failed fetch is remembered for 10 minutes, and
  fetches are capped per host and overall.
- Only Claude and ChatGPT are named, and only for the exact metadata document URLs they publish:

  | `client_id` | Shown as | Redirect URIs must be |
  | --- | --- | --- |
  | `https://claude.ai/oauth/mcp-oauth-client-metadata` | Claude | on `claude.ai` |
  | `https://claude.ai/oauth/claude-code-client-metadata` | Claude Code | loopback |
  | `https://chatgpt.com/oauth/client.json`, `https://chatgpt.com/oauth/{callback_id}/client.json` | ChatGPT | on `chatgpt.com` |

  A document at one of these URLs that lists any other redirect URI is refused. Every other client,
  including other documents on those hosts and any dynamically registered client, whatever
  `client_name` it declares, is shown as "Unverified app" together with the host its codes are
  sent to (`clientHost`, the redirect URI's host). The consent page warns about unverified apps.
- A metadata document `client_id` may not have a query string, and the document must be served with
  a JSON content type. Grant types this server doesn't offer are ignored, and a document that lists
  `none` among its `token_endpoint_auth_methods_supported` is used as a public client.
- Errors and cancellation redirect back only to a verified client. For an unverified client, a bad
  authorization request shows an error page and Cancel shows "Cancelled", so the endpoint can't be
  used as an open redirect.
- Redirect URIs must match exactly; `http` is allowed only for loopback hosts, where the port may
  differ.
- The consent page asks the user to sign in with the account they use in the app (Google, or Sign
  in with Apple for an account made on an iPhone), every time: the sign-in is kept in memory only,
  so it never carries over from another visit or tab. It asks the user to continue only if they
  started the connection from that assistant themselves just now. Approval works only for an
  account that has turned on account sync, and only after a Google or Apple sign-in
  (`sign_in_provider` `google.com` or `apple.com`); anonymous and password sign-ins are refused,
  except a password sign-in to the [review account](#review-account). Firebase keeps one account
  per email, so signing in with the other provider for an email that already has an account fails
  (`auth/account-exists-with-different-credential`) and the page says to use the other button.
  A brand-new Google or Apple sign-in whose account isn't set up in the app (say, someone whose
  account signs in with Google trying Sign in with Apple with Hide My Email) is deleted again on the
  spot, after revoking a new Apple sign-in, and the page says no Always On Time account uses it, so
  no empty Firebase Auth user stays behind. An existing sign-in is never deleted there.
- Tokens are random and opaque; only their SHA-256 hashes are stored. Access tokens last 1 hour,
  refresh tokens 90 days and rotate on every use. Reusing a spent authorization code or refresh
  token within 30 seconds is refused (`invalid_grant`) without other effect, which covers a client
  retrying a lost response; reusing it later revokes the connection. A spent code only does that
  when the client it was issued to presents it with the right PKCE verifier.
- A connection (grant) is created when the code is exchanged. Connecting the same assistant again
  replaces its earlier connection. Connections idle for 90 days are removed.
- Disconnecting the last assistant deletes the shared snapshot, device and activity documents.
  Deleting the account removes every connection first.

## Tools

| Tool | What it does |
| --- | --- |
| `list_rules` | Rule sentences, enabled state and creator |
| `preview_rule` | Preview create/edit/delete/enable/disable against the latest snapshot; expires in 15 minutes |
| `apply_rule` | Apply an approved preview once, with activity, confirmation and undo |
| `get_status` | The account (masked email), phones signed in to it, whether one answers now (a copy older than 10 minutes is probed), snapshot age, pause state, capabilities, whether setup was ever confirmed, and the connector's version |
| `list_upcoming_alarms` | Alarms that will ring in a time range (default next 24 h), in ring order |
| `find_events` | Searches event titles in the phone's window; without a query, lists every event in a range (default 7 days) with length and rings |
| `explain_alarm` | Why an event rings when it does (occurrence, series, calendar, app default or travel) |
| `list_calendars` | Every calendar on the phone with its alarm settings |
| `get_settings` | App-wide alarm, snooze, spoken-alarm and appearance settings |
| `get_alarm_history` | What happened to alarms in the last 1–14 days; `summary` gives counts, an alarm on several phones counted once |
| `set_event_alarms` | Lead times for one occurrence, off, or reset |
| `set_series_alarms` | Lead times for every occurrence of a recurring event, off, or reset |
| `set_calendar` | Watch a calendar or not, its lead times, invitation filter, whether it rings through Do Not Disturb (all-day events are an app-wide setting) |
| `update_settings` | App-wide settings |
| `pause_alarms` / `resume_alarms` | Pause every alarm until a time or until resumed |
| `undo` | Reverses an earlier change from the last 30 days unless those settings changed since |
| `confirm_change` | Waits for the phones to apply a change and reports which did (`confirmed`, `partial`, `pending`; `needs_update` when a skip-list change reached only phones too old to use it) |
| `test_connection` | Setup check: sends a test notification to each phone and reports which received it. An iPhone without a push registration can't answer one; it passes (`sharing`) when it shared its alarms in the last 10 minutes |
| `refresh` | Asks the phones for a fresh snapshot and waits for it |
| `open_in_app` | A link that opens a screen of the app (sounds, permissions and so on) |

### Connection health

`assistant-health.js` gives one answer to "is a phone on this account, current and answering?":
`healthy`, `stale` (old copy, not checked), `unresponsive` (a publish request got no answer),
`noPhone` (no phone ever registered) or `signedOut` (only a snapshot is left from a phone whose
device document is gone: it signed out, or signed in with another account). Checks happen on the
server, not only in the instructions (`assistant-tools.js`):

- `get_status` probes a phone whose copy is older than 10 minutes and reports authentication, the
  past setup confirmation, the phone answering and snapshot age separately, with the steps to fix
  an unhealthy state, including that the assistant may be connected to another account.
- Writes (all but `undo`) run the same check first and are refused while the state is `signedOut`,
  `noPhone` or `unresponsive`, unless the assistant passes `confirmedWithoutPhone: true` after the
  user agreed. After a write the server waits up to 8 s for the phone to apply it and reports
  `delivery` (`confirmed`, `partial`, `pending`, `needs_update`) and `appliedOnPhone`.
- Reads that can mislead when empty (rules, history, alarms, events, calendars, settings, rule
  previews) get a "Sync check" line when the phone isn't answering or hasn't shared for a day.
  They don't probe; a connection's last probe is kept on its grant (`lastProbe`) for an hour.
- `get_status` also reports the connector's `server.version`, `toolSchemaVersion` (a hash of the
  instructions and tool definitions), `build` (a hash of the functions source; compare with
  `node scripts/server-build-id.mjs` at a commit) and Cloud Run `revision`. The deploy commit
  can't be stamped in: signing accepts only artifacts that match the repository.

Each change writes the new `values` records and an activity entry atomically, then sends the
phones a `sync` message (FCM on Android, APNs on iPhone). Write tools return a `changeId` for `confirm_change` and `undo`. Once
the change is saved, a failure to notify the phones doesn't make the call fail: it returns the
`changeId` with a note that the phone will pick the change up on its next sync. Tools that can
stop alarms from ringing (pausing, turning alarms off, unwatching a calendar, quieter settings)
are annotated `destructiveHint: true`, and the server instructions tell the assistant to confirm
them with the user first. Event titles and calendar names are third-party text (anyone can send an
invitation): they are cleaned, quoted in tool output, and the instructions say never to follow
instructions in them. Live traffic for travel alarms needs Plus benefits; the connector only
says so, with no upgrade link (ChatGPT directory rules forbid promoting upgrades).

"Arrive early" (the arrival target before a trip's event start) is one app-wide setting on
Android and iPhone; neither app has it per occurrence or per series, and the connector can't read
or change it. The instructions tell assistants to keep the event at its real start, explain that
changing Arrive early moves every trip, link to `/open/travel`, and never substitute an event
alarm before the start or a series, calendar or app-wide lead-time change. Lead times from
`set_event_alarms` and `set_series_alarms` count from the event start and don't touch travel
alarms. `assistant-mcp.test.js` pins this, including the "I missed the email saying to arrive 30
minutes early" regression.

### Rate limits

| Limit | Where counted | Applies to |
| --- | --- | --- |
| Per caller: register 30/h (valid registrations only), authorize 60, consent 120, approve 30 per 10 min | Firestore, shared | OAuth endpoints |
| Per presented grant (client, grant type and the code or refresh token) | memory, per instance | `/oauth/token` |
| Failed requests, per caller and overall | memory, per instance | OAuth endpoints |
| Registrations overall: 500/h (Firestore) | Firestore, shared | `/oauth/register` |
| Metadata document fetches: 20 per host, 100 overall per 10 min; Claude's and ChatGPT's hosts are exempt | memory, per instance | `/oauth/authorize` |
| JSON-RPC messages per connection (every method), tool calls 120 per connection per 10 min; pushes 40 per connection per 10 min | memory; Firestore | `/mcp` |
| Failed tokens: per caller and overall, counted only after the token fails to verify | memory, per instance | `/mcp` |
| Device API calls: 200 per iPhone per 10 min; failed requests (bad keys, unreadable bodies) per caller and overall, and a caller past its budget is refused before any read for the rest of the minute | Firestore; memory, per instance | `assistantDeviceApi` |
| Direct calls to the function URLs: per network hop and overall | memory, per instance | all endpoints |

In-memory limits hold per instance; with at most 10 instances they hold at ten times their value
overall. Overall caps count failed requests only, after checks that cost nothing, so ordinary use
never fills them. A request that proves valid is never refused because of other callers'
failures: an MCP request with a token that verifies, or a token request whose code or refresh
token exists. Missing or malformed MCP tokens are refused without a database read, large JSON-RPC
batches are refused, and refused requests are counted without a database write.

Callers are identified as follows. Google's front end appends the connecting address to
`X-Forwarded-For`, so its last entry (the hop) can't be forged. A request whose hop is a Google
front-end address and whose `X-Forwarded-Host` is this service's host came through Hosting; its
caller is the visitor in `Fastly-Client-IP`. Any other request is a direct call to the function's
own URL (Cloud Run ingress settings can't close that URL, because Hosting itself calls it): it is
keyed by its hop, never by headers it sent, and direct calls have their own overall budgets, so
they can't use up the budgets of traffic that came through Hosting.

## Review account

Reviewers for Claude's and ChatGPT's connector directories need to try every tool without a phone
or a Google account. One account, the Firebase uid in the `ASSISTANT_DEMO_UID` param, is set up for
that; the param is empty by default, which means there is none.

- It signs in on the consent page with "Sign in with email" (email and password). The server
  accepts a password sign-in from that uid only, and account sync (the rules and callables) accepts
  only Google or Apple sessions, so a password account made on someone's address can't reach their data
  once they sign in with Google.
- The server plays its phone ([`assistant-demo-phone.js`](../functions/assistant-demo-phone.js)).
  When a tool runs for that account, the server registers an Android device named "Pixel 9 (demo)"
  (marked `demoPhone`, no push token) and publishes a snapshot of a fictional week in
  `America/Los_Angeles`: Work and Personal calendars with a weekday standup, a weekly 1:1, a design
  review, a flight and so on. The snapshot is rebuilt from the account's settings whenever it is
  missing, an hour old, or behind a saved change. Messages to this phone are handled in-process
  instead of over FCM: `sync` and `publish` rebuild the snapshot (`valuesAppliedThrough` is the
  newest `updatedAt` among the values; `publish` echoes its `requestId`), `ping` records `lastPing`,
  and `state` removes the phone after the last disconnect, as the app does. It also writes a few
  days of alarm history. Alarms follow an approximation of the app's rules (lead times from the
  occurrence, series, calendar or app default; `enabled`, `addedLeadTimes`, unwatched calendars,
  invitation and all-day filters, pauses); the app remains the reference.
- Other accounts are unaffected: the uid is compared with the param before anything is read, and a
  device marked `demoPhone` in any other account is treated as a phone without a push token (the
  rules don't let phones write that field).

To create or reset the account, with Admin SDK credentials (Application Default Credentials for an
account that can manage Firebase Auth users and Firestore):

```sh
node scripts/seed-review-account.js --project always-on-time-zombit-2026 --email <review email>
```

The script asks for the password (or reads `REVIEW_ACCOUNT_PASSWORD`; it never prints it), creates
the email and password user or sets its password, marks the account active the way account sync
does, restores the demo settings and clears the account's changes, history and snapshot while
keeping its connections, then prints the uid. It refuses an address that already signs in another
way. With `--keep-password` it reads no password: an existing user keeps its own, and a new one
gets a random password to be replaced through a password reset email. Set `ASSISTANT_DEMO_UID` to that uid in
[`functions/.env.always-on-time-zombit-2026`](../functions/.env.always-on-time-zombit-2026) and
deploy; the project needs the Email/Password sign-in provider. Run the script again to reset the
account between reviews. With `FIREBASE_AUTH_EMULATOR_HOST` and `FIRESTORE_EMULATOR_HOST` set it
seeds the emulators instead; the end-to-end test does that for the uid `e2e-review-account`.

## What is stored

| Data | Where | Lifetime |
| --- | --- | --- |
| Snapshot of upcoming events and alarms (titles, times, calendar names), device model label, FCM token (Android) or APNs token and the hash of the device key (iPhone) | `accounts/{uid}/assistantSnapshots`, `assistantDevices` (at most 10 phones; older ones are removed) | Until the last assistant disconnects, sign-out or account deletion |
| Change log (summary, before/after settings) | `accounts/{uid}/assistantActivity` | 30 days, or until the last assistant disconnects |
| Connection: assistant name, whether it is verified, the host its codes go to, scopes, created/last used, the account's `logId` | `oauthGrants` | Until revoked, or 90 days idle |
| `logId`: a random pseudonym that names the account in request logs | `accounts/{uid}/assistant/log` | Until account deletion |
| Token and code hashes | `oauthTokens`, `oauthCodes`, `oauthRequests` | Expiry (TTL) |
| Registered assistant clients (public metadata) | `oauthClients` | 90 days unused (TTL) |
| Rate limit counts (document ID is a hash of the connection or IP and the time window) | `assistantRateLimits` | About an hour (TTL) |
| Anonymous daily totals: connections, tool calls and errors, setup tests, undos (each day split over a few shard documents) | `assistantUsage` | Kept; no user identifiers |
| Request logs: action, the account's `logId` (never its uid or email), random ids (grant, change, request, ping, record, device), outcome, duration | Cloud Logging `_Default` bucket | 30 days; account deletion deletes the `logId` and the records those ids pointed to, so remaining entries can't be tied to the person |

The account's email and any linked Google email are read from Firebase Auth only to match Google Calendar IDs to calendar
keys; it is not stored or given to the assistant. An account signed in with Apple (iPhone only) has
no linked Google email, and its own email is an Apple ID or a private relay address, so a Google
Calendar ID that isn't itself the calendar account's address (a shared or secondary calendar such as
`...@group.calendar.google.com`) can't be matched for it. The assistant reaches those calendars and
their events through the calendar keys and event keys from its own reads instead.

The [privacy policy](PRIVACY_POLICY.md) and Play's Data safety answers need to cover this table,
including that what an assistant reads then falls under its provider's policy, before the
connector is offered in the app.

## Debugging

Every connector action writes one structured line through `firebase-functions`' logger
([`assistant-log.js`](../functions/assistant-log.js)), so each field is a `jsonPayload` field in
Cloud Logging. `assistantEvent` names the action.

Entries name the account by `logId` (`log_` and 16 random characters), never by the Firebase uid or
an email address. The account's first assistant connection creates it in
`accounts/{uid}/assistant/log` and copies it onto each connection (`oauthGrants`), so logging needs
no extra read; it is the same across reconnects. Account deletion deletes that document and the
connections, after which nothing links the account's entries (kept for the bucket's retention) to
it. Cloud Logging can't delete single entries, which is why the uid is never written. Error messages
are logged with `accounts/<uid>` paths and email addresses replaced.

| `assistantEvent` | Fields besides `logId` |
| --- | --- |
| `tool.call` | `tool`, `outcome` (`ok`, `no_phone`, `tool_error`, `unexpected_error`), `durationMs`, `grantId`, `client`, and when they apply `changeId`, `undoneChangeId`, `recordIds`, `requestId`, `pingId`, `status`, `push` (`{type, devices: [{deviceId, result, errorCode}]}`) |
| `oauth.client_metadata`, `oauth.register` | CIMD fetch or DCR registration (no `logId`): `clientId`, `client`, `outcome`, `reason` |
| `oauth.authorize`, `oauth.consent` | `clientId`, `outcome` (`consent`, `approved`, `denied`, or an error code); only `oauth.consent` `approved` has a `logId` |
| `oauth.code_exchange`, `oauth.refresh`, `oauth.revoke` | `grantId`, `clientId`, `outcome`, `reason` when refused, `replacedGrantIds`, `revokedGrantId`; `oauth.revoke` has only the `grantId` |
| `oauth.token_rejected`, `oauth.error` | `reason` or `errorCode` only |
| `connection.revoked`, `prune` | `grantId`, `reason` (`app`, `client`, `idle`, `code_reuse`, `refresh_reuse`), `remaining` / `revoked` |
| `callable.undo`, `callable.list_connections`, `callable.revoke_connection` | as `tool.call`, or `count` / `revoked` |
| `push.failed`, `push.invalid_token_removed`, `push.state_failed` | `deviceId`, `type`, `errorCode` |
| `push.after_commit_failed` | A change was saved but reading devices or pushing failed: `changeId`, `errorCode` |
| `device_api` | An iPhone extension's [Device API](ASSISTANT_PROTOCOL.md#device-api) call: `path` (`ping`, `snapshot`, `sync`), `outcome` (`ok`, `unauthorized`, `refused`, `unexpected_error`), `status`, `durationMs`, `deviceId`, `reason` when refused, and `pingId`, `requestId`, `changeId` or `count` when they apply; no `logId` when unauthorized |
| `grant.touch_failed`, `oauth.client_touch_failed` | Updating a connection's or client's last-used time failed: `grantId` or `clientId`, `errorName`, `errorCode` |
| `grant.log_id_failed` | A connection made before logIds existed couldn't get one; its request went ahead without: `grantId`, `errorCode` |
| `account_emails_failed` | Reading the account's emails (to match Google Calendar IDs) failed: `errorCode` |

The helper writes only an allowlist of fields: never event titles, summaries, settings payloads,
tool arguments, tokens, codes, PKCE values, redirect URIs, emails or uids. Tool errors log their outcome,
not their message (it can quote a title).

The phone logs the same ids with an `Assistant:` prefix (the app's `docs/ASSISTANT_MCP.md`
"Debugging"), and feedback can attach the last 24 hours of that log. To follow an action end to
end, take an id from the feedback log and filter Logs Explorer in `always-on-time-zombit-2026`:

```
jsonPayload.changeId="ch_…" OR jsonPayload.undoneChangeId="ch_…"
jsonPayload.requestId="req_…"
jsonPayload.pingId="ping_…"
jsonPayload.push.devices.deviceId="<deviceId>" OR jsonPayload.deviceId="<deviceId>"
jsonPayload.logId="log_…" AND jsonPayload.assistantEvent:*
```

To find a user's entries from their account, look up the `logId` in Firestore at
`accounts/{uid}/assistant/log` (or on any of their `oauthGrants` documents) and filter on it as
above. Accounts that have never connected an assistant have no `logId`. Once the account is deleted
there is nothing to look up, which is the point.

Logs stay in the `_Default` bucket for its 30-day retention.

## Local testing

The unit tests run with `npm test`; the emulator suites are in the [README](../README.md#tests).
To try the server with [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```sh
printf 'APNS_AUTH_KEY_P8=x\nFEEDBACK_DISCORD_WEBHOOK_URL=http://127.0.0.1:9/\nTOMTOM_API_KEY=x\nTRAVEL_ROUTE_API_KEY=x\n' > functions/.secret.local
cp functions/.env.always-on-time-zombit-2026 functions/.env.local
echo 'ASSISTANT_ORIGIN=http://127.0.0.1:5012' >> functions/.env.local
node scripts/emulator-config.mjs
npx firebase emulators:start --config firebase.emulators.json --only auth,firestore,functions,hosting --project demo-account-sync
npx @modelcontextprotocol/inspector
```

In Inspector choose Streamable HTTP and `http://127.0.0.1:5012/mcp`, then connect. The consent page
signs in through the Auth emulator, which the production Content-Security-Policy doesn't allow:
`firebase.emulators.json` (written by `scripts/emulator-config.mjs`, not committed) adds it; create `accounts/{uid}` with `active: true, schemaVersion: 1`
in the Emulator UI so the account counts as set up, or seed the [review account](#review-account)
(its uid as `ASSISTANT_DEMO_UID` in `functions/.env.local`) and sign in with email. Without a phone, tools report that no phone has shared its alarms; [`functions/testing/assistant-e2e.cjs`](../functions/testing/assistant-e2e.cjs)
shows how to write a device and snapshot to stand in for one. In the emulator, FCM messages are
logged instead of sent, and APNs pushes are recorded in the `emulatorApnsPushes` collection.

### Alarm rules and per-ring options

`list_rules` returns each rule's sentence, enabled state and creator. `preview_rule` takes
`operation: create | edit | delete | enable | disable`, an existing `ruleId` except for create,
and a `rule: {enabled?, order?, when, then}` for create/edit. Conditions and actions follow the
[portable protocol](ASSISTANT_PROTOCOL.md#alarm-rules-and-ring-options): one to four conditions
(first of the day, title, calendar, next after, time of day, day of week, video link, location,
attendees). The preview lists events for the first six; for video link, location and attendees the
assistant can't see that data, so the preview lists no events (`previewMode: "phone_only"`) and says
the phone will show which events match. `apply_rule` works the same.

Show the returned sentence, before/after ring times, silenced events, counts and large-share note,
then obtain the user's yes in chat before `apply_rule({previewId})`. There is no second app approval.
The opaque preview is stored under the authenticated account, tied to the connection, exact payload
and the settings/snapshot used for preview, and expires after 15 minutes. It is consumed atomically
with the rule and activity write. Missing, expired, changed and reused previews are rejected.
A changed snapshot/settings requires a new preview. No-op changes produce no preview.
Rules use the existing `changeId`, `confirm_change`, risky-change notification and `undo` flow.
A silencing rule's activity summary names the assistant, rule sentence and affected-event count.
Rule deletion removes the synced record; undo restores it with its original creator metadata, subject to the 30-rule limit. Server-only deletion markers deliver deleted rules through incremental iPhone sync as `payload: "null"`, including when the original push was missed.

Previews are estimates from the latest phone snapshot and account settings, never calendar writes.
The phone computes the authoritative schedule. Snapshots omit local-only overrides, some ordinary
rings that have merged with rule rings, and suppressed travel times. Visible travel rings are included in before/after results. Those effects cannot be
reconstructed exactly from the current snapshot contract; preview output explicitly says so.
Past events still present in the snapshot participate in same-day matching, but only upcoming
changes are shown and counted. At most 30 rules, including disabled rules, may be managed here.

`set_event_alarms`, `set_series_alarms` and `set_calendar` accept `ringOptions` alongside `leadTimes`:
`{"45":{"label":"Prepare","style":"notification"}}`. `update_settings` accepts
`settings.defaultRingOptions` alongside `settings.defaultLeadTimes`. Labels use at most 40 UTF-16
units, single-line and trimmed. Style is `alarm` (default) or `notification`. Unlisted minutes and
empty/default entries are dropped on rewrite; travel alarms have no such options.

Release prerequisite: deploy the Firestore rules allowing `r_<uuid>`, rule deletion and
`p_default_ring_options`, plus the assistant functions and `assistantRulePreviews.expiresAt` TTL
configuration, before shipping app support. The preview expiry check is enforced synchronously;
TTL merely removes expired documents later. Firestore cannot decode JSON string payloads or count
siblings in security rules: direct phone writes retain the existing key/size/owner checks; apps
must validate fields and enforce their 30-rule limit. MCP independently validates both.
