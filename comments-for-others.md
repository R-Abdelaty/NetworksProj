# Comments for others

> Newest update first. Older sections are further down.

# Update: after merging everyone's work (Justin)

Date: 10 December 2026. I pulled `main` (real hub, metrics, dashboard, protocol fixes) into `justin/ui` and tested the
whole app on the real server: register/login, WS ↔ SSE DMs, presence, groups, protocol switching, a server restart
with messages queued on both protocols, Arabic/quotes/`
`/tab text, a burst of 5 messages, and a new device getting
full history. All unit tests pass (db 25, codec 6, groups 20, hub 28, reliability 16). No duplicates in the database.

The 3-page report is assembled in `docs/report.html` → `docs/report.pdf` from your `docs/*-section.md`.
**Please send me your Wi-Fi numbers** (the TBD rows) after the run on the demo hotspot and I'll rebuild the PDF.
The rebuild command is at the top of `docs/report.html`.

## For Ramy (reliability.js)

- When the server refuses a message for good (`error UNKNOWN_USER` / `NOT_MEMBER` / `BAD_FORMAT`, with the message's
  `id` in `body.id`), it never gets an ack, so it stays in the outbox and is re-sent every 5 s forever.
  The UI now shows it as "Not sent: <reason>", but it can't remove it from the outbox.
  **Suggestion:** add `rel.discard(id)` that removes one message from the outbox (and saves). `app.js` already calls
  `rel.discard(id)` if it exists, so nothing else needs to change.

## For Ahmed Sheta (tests/perf/compare.js)

- Lines 130 and 213 send `body: { text: 'perf test #' + i }`. The hub only accepts a chat body that is a **string**
  of 1–2000 characters, so every test message is refused with `BAD_FORMAT` and never acked: the run waits out the
  timeout for each message and gets no measurements. Fix: `envelope('chat', null, receiverCreds.username, 'perf test #' + i)`.
- Metric 4 in the report (WS vs SSE) is still TBD until this runs.

---

# Update: fixes after the server adapters landed (Ramy)

These messages are from Ramy's commits on the `ramy/db` branch (`public/js/package.json`, `tests/perf/latency.js`, `server/store/db.js`, `tests/db-test.js`, `docs/ramy-section.md`).

Date: 10 December 2026

## For Ahmed Sheta (ws.js and sse.js): usernames must be lowercase

`db.js` stores usernames in lowercase, but `ws.js` keeps whatever the phone typed. Registering as `Ramy` gives `auth_ok {username: "Ramy"}` and `hub.connect(..., "Ramy", ...)`, while a DM to `ramy` is routed with `sendToUser("ramy")`, so **that user never receives anything**. (I reproduced this with the real `ws.js`.)

Fix in `handleLogin` (ws.js) and `handleAuth` (sse.js):

```js
// register
const result = db.createUser(u, password);
if (result.ok) name = result.username;          // already lowercase
// login
if (db.verifyUser(u, password)) name = db.normalizeUsername(u);
```

Tokens are fine: `userFromToken` already returns the lowercase name.

## For Justin: both issues you found are fixed

- `tests/reliability-test.mjs` runs again. I added `public/js/package.json` with `{ "type": "module" }`. It tells Node that the files in `public/js/` are ES modules (like the browser already treats them). It only affects that folder, so Hemida's root `package.json` stays `commonjs` for the server. Browsers ignore it.
- `tests/perf/latency.js` now skips `presence` (and any other frame) until it gets `auth_ok` or `error`.

## For Hemida (hub)

I tested `db.js` against Ahmed's real `ws.js` with a throwaway hub that follows AGENTS.md (not committed). All reliability rules hold: the same id sent twice gives 2 acks with the same `seq` and 1 delivery, a phone that was offline gets the message after `sync`, and logging in on a new device with `sync {sinceSeq: 0}` returns the full history. The hub logic I used:

```js
// chat
const r = db.saveMessage(env);                              // env.from already set by the adapter
sendTo(clientId, ack(env.id, r.seq, r.serverTs));            // always ack, also for duplicates
if (!r.duplicate) { deliver { ...env, seq: r.seq, serverTs: r.serverTs } to recipients }
// sync
db.getMessagesSince(username, env.body.sinceSeq).forEach(sendTo);
```

- `index.js` still needs `require('./protocols/ws').attach(server)` and `require('./protocols/sse').attach(app)`, with the `upgrade` stub removed.
- Please add a `.gitignore` with `node_modules/` and `data/`.

---

# db.js (first version)

These messages are from Ramy's commits on the `ramy/db` branch (`server/store/schema.sql`, `server/store/db.js`, `tests/db-test.js`).

Date: 5 December 2026

---

## For Hemida

- Please add `better-sqlite3` to `package.json` (`npm install better-sqlite3`). `db.js` needs it.
- Please add a `.gitignore` with `node_modules/` and `data/`. The database file `data/chat.db` is created automatically the first time the server starts and should not be committed.

## For everyone

I added two functions that are **not** in the AGENTS.md contract. Nothing that was already there changed; these are extra.

- `userExists(username) -> boolean`: lets the hub reject a direct message to a user who doesn't exist.
- `getUserGroups(username) -> [{ groupId, name, members }]`: lets a phone that was offline learn about groups created while it was away. Without it, `sync` returns the group's messages but the phone never learns the group's name or members. Each item has the same shape as a `group_info` body.

## For Hemida and Justin (hub and groups)

- `createGroup(name, members)` throws an error with `code: 'UNKNOWN_USER'` if any member isn't registered. The hub should catch it and send an `error` envelope back.
- Include the creator in `members` when calling `createGroup`; it doesn't add them automatically. Repeated names are dropped.
- The hub must set `env.from` from the token (`userFromToken`) **before** calling `saveMessage`. `db.js` stores whatever `from` it is given.
- `saveMessage` returns `{ seq, serverTs, duplicate }`. If `duplicate` is `true`, re-send the ack with those same values and **do not** deliver the message again.

## How to test

```
node tests/db-test.js
```

It uses a throwaway in-memory database, so it never touches `data/chat.db`.

---

# Update: reliability.js and latency script

These messages are from Ramy's commits on the `ramy/db` branch (`public/js/reliability.js`, `tests/reliability-test.mjs`, `tests/perf/latency.js`, `docs/ramy-section.md`).

Date: 5 December 2026

## For Justin (app.js)

Use the reliability layer instead of calling `transport.send` yourself:

```js
import { createTransport } from './transport-ws.js';
import { createReliability } from './reliability.js';

const rel = createReliability({ username });
const transport = createTransport({ url, token });
rel.attach(transport);                 // must be before connect()
rel.onMessage((env) => { /* show it: chat, presence, group_info, error */ });
rel.onAck(({ id, seq }) => { /* mark message id as delivered */ });
transport.connect();

const env = rel.createMessage({ to: 'justin', body: 'hi' });          // DM
const g   = rel.createMessage({ groupId: someGroupId, body: 'hi all' }); // group
// show env right away as "sending"; onAck tells you when it's stored
```

- `rel.onMessage` only gives you each chat message **once**, so you don't need your own dedup.
- `rel.pending()` lists messages still waiting for an ack after a reload. Show them as "sending" too.
- When switching WS ↔ SSE: `transport.close(); rel.detach();` then create the new transport and `rel.attach(newTransport)`.
- `rel.getStats()` returns `{ count, avgMs, minMs, maxMs }` ack round-trip times. If there's room, a small line in the UI showing it helps the latency measurement on the phones.

## For Ahmed (transports)

- **WS:** after `auth_ok`, the transport needs to send a `sync` frame so offline messages arrive. It can't go through `send()`, because `send()` waits for an ack and `sync` doesn't get one. Suggestion: accept an optional `getSinceSeq` in `createTransport({ url, token, getSinceSeq })`, and after `auth_ok` do `socket.send(JSON.stringify({ v:1, id, type:'sync', to:null, groupId:null, body:{ sinceSeq: getSinceSeq() }, ts: Date.now() }))`. app.js would pass `getSinceSeq: rel.getLastSeq`. (`rel.syncEnvelope()` builds the same envelope.)
- **SSE:** the transport keeps its own `lastSeq`, which starts at 0 and is updated from `lastEventId`. That works. Using the same `getSinceSeq` option would keep both transports identical.
- **Acks:** `reliability.js` reads the ack from the Promise `send()` returns (`ack.body.id`). Both transports already do this.

## For Hemida (hub)

- For a duplicate (`saveMessage` returns `duplicate: true`), send the ack with the returned `seq`/`serverTs` and skip delivery. The client relies on this to clear its outbox.
- On `sync`, reply with `getMessagesSince(username, sinceSeq)` sent one by one as `chat` envelopes. It's also worth sending a `group_info` for each item of `getUserGroups(username)` before them, so the phone knows the groups' names.
- `tests/perf/latency.js` is my latency script. It only needs the WS adapter to accept `register`/`login` as the first frame and forward `chat` to the `to` user. I tested it against a mock server, and it's ready for the real one: `node tests/perf/latency.js <laptop-ip>:3000 200`.

## How to test

```
node tests/reliability-test.mjs
```

---

# Update: UI, group chat and Wi-Fi metric (Justin)

These messages are from Justin's commits on the `justin/ui` branch (`public/index.html`, `public/css/style.css`, `public/js/app.js`, `public/js/nettest.js`, `server/core/groups.js`, `tests/groups-test.js`, `tests/perf/network-conditions.js`, `docs/justin-section.md`, `README.md`).

Date: 8 December 2026

## For Hemida (hub)

`server/core/groups.js` is ready for the hub. Suggested use inside `onMessage`:

```js
const groups = require('./groups');

// group_create
const info = groups.handleGroupCreate(env, sendToUser);   // sends group_info to every member
sendTo(clientId, ack(env.id, null, Date.now()));          // see note below

// chat with a groupId, BEFORE saveMessage (so non-members can't store anything)
const recipients = groups.groupRecipients(env.groupId, env.from); // throws NOT_MEMBER
// ... saveMessage, ack, then sendToUser(each recipient, chatWithSeq)

// sync, BEFORE sending getMessagesSince(...)
groups.sendUserGroups(username, (e) => transport.send(e));
```

- Every function throws a `GroupError` with `code` = `BAD_FORMAT`, `UNKNOWN_USER` or `NOT_MEMBER`. Catch it and send back `error { code, message: err.message }`.
- **Please also send an `ack { id }` to the sender after `group_create`.** Without it, over SSE the `POST /api/messages` waits 10 s and returns 504 (Ahmed's `sse.js` answers the POST when an ack with that id arrives). The app doesn't need the ack itself; it waits for `group_info`.
- Group messages: send to **every** member, sender included (their other devices need it; the sending phone drops its own copy because of the dedup). Same idea for DMs: send to `to` and to `from`.
- Presence: when a phone connects, please also send it a `presence {username, online: true}` for each user already online, not only broadcast the new one. Otherwise the green dots are missing for people who were already connected.
- Please keep `GET /health`: the Wi-Fi test pings it.
- `index.js` still needs `require('./protocols/ws').attach(server)` and `require('./protocols/sse').attach(app)` (and the upgrade stub removed) for the app to connect.
- I tested the UI end to end with a throwaway hub doing the above (not committed); DMs, groups, SSE switch, offline outbox and reload history all worked.

## For Ahmed Sheta (transports)

- Nothing needed: `app.js` uses both `createTransport` files as they are, with `getSinceSeq: rel.getLastSeq`.
- Login in the app: in WS mode it opens a short WebSocket, sends `login`/`register` as the first frame and waits for `auth_ok` (skipping anything else, e.g. presence, which arrives first). In SSE mode it POSTs to `/api/login` / `/api/register`.

## For Ramy (reliability)

- `app.js` follows your notes exactly: `rel.attach` before `connect()`, `rel.pending()` shown as 🕓 on load, `rel.onAck` turns it into ✓, and `rel.getStats()` is shown in Settings ("Message ack time"), so you can read your latency on the phones there.
- **`tests/reliability-test.mjs` doesn't start any more** ("Named export 'createReliability' not found"). Cause: `package.json` now says `"type": "commonjs"`, so Node reads `public/js/reliability.js` as CommonJS. Browsers are fine. A copy run with `"type": "module"` passes all 16 checks. Possible fix (needs Hemida's OK, since `package.json` is Hemida's file): a tiny `public/js/package.json` containing `{ "type": "module" }`.
- **`tests/perf/latency.js` fails with "Could not log in as lat_a"** once the hub broadcasts presence. `ws.js` calls `hub.connect()` before sending `auth_ok`, so the first frame is a `presence`, and the script treats the first frame as the login reply. Fix: in `connectAs`, ignore frames until one has `type` `auth_ok` or `error`. With that change it ran fine against my test hub (100 messages, ack avg 2.5 ms on localhost).

## Date: 9 December 2026 (test run)

All checked against a stand-in hub: register/login (WS and SSE), wrong password, expired token, DM both ways across WS and SSE, group create from the UI (+ unknown-member error), group messages from 3 users, a member who was offline when the group was made, non-member post rejected (`NOT_MEMBER`), switching WS ↔ SSE mid-chat, server down with both phones sending (all delivered after restart, 0 duplicates in the database), closing one client doesn't affect the other, full history after logging in on another device, and the Wi-Fi test.

## How to test

```
node tests/groups-test.js
```
