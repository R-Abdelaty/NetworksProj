# AGENTS.md — CSEN 503 Real-Time Messaging System

> Put this file at the repo root. Every team member gives it to their coding agent.
> **These are shared contracts. Do not change anything in sections 1–4 without telling the whole team.**

Team: Hemida · Ramy Ahmed · Ahmed Sheta · Justin
Setup: one laptop = server, each team member's phone = client (mobile web page), all on the same Wi-Fi.

---

## 0. Rules for every agent

1. **Only edit files your human owns** (see section 5). If you need a change in someone else's file, tell your human; don't edit it yourself.
2. **Follow the contracts in sections 2–4 exactly.** Function names, field names and message types must match.
3. **Keep commits small and frequent**, made from your human's own GitHub account. Grading checks that everyone contributes about equally.
4. **Comment every file and every exported function**: what it does, what goes in, what comes out.
5. **Your human must understand every line.** The TA will question each member alone in the oral defense, and a member who can't explain the code can lose up to 100% of their grade. After each piece of work, explain it to your human in plain words and point out what they'd be asked about.
6. Keep it simple. No frameworks beyond the stack below, and no build step.

---

## 1. Stack (decided)

| Part | Choice |
|---|---|
| Server | **Node.js 20+**, **Express** (HTTP + SSE), **ws** (WebSocket) |
| Database | **SQLite** via **better-sqlite3** (file: `data/chat.db`) |
| Password hashing | Node built-in `crypto.scrypt` (no extra package) |
| IDs | `crypto.randomUUID()` (both server and browser) |
| Client | Plain **HTML + CSS + JavaScript** in `public/`, served by the same Express server |
| Port | `3000`, listen on `0.0.0.0` so phones can reach the laptop's LAN IP |

Run: `npm install` then `npm start` → open `http://<laptop-LAN-IP>:3000` on each phone.

---

## 2. Message envelope (every message, both protocols)

Every message is **one JSON object**:

```json
{
  "v": 1,
  "id": "3f2a…-uuid",
  "type": "chat",
  "from": "ramy",
  "to": "justin",
  "groupId": null,
  "body": "hello",
  "ts": 1764500000000,
  "seq": 42,
  "serverTs": 1764500000050
}
```

| Field | Who sets it | Meaning |
|---|---|---|
| `v` | sender | Protocol version, always `1` |
| `id` | **client** | UUID made once per message. **Retries reuse the same id**; that is how duplicates are detected |
| `type` | sender | One of the types below |
| `from` | server (overwrites) | Username of the sender, taken from the auth session, never trusted from the client |
| `to` | client | Recipient username for a direct message, otherwise `null` |
| `groupId` | client | Group id for a group message, otherwise `null` |
| `body` | sender | Text, or a JSON object for control messages (see below) |
| `ts` | client | Client send time (ms since epoch) |
| `seq` | **server** | Increasing number given when the message is stored. Clients remember the highest `seq` they have seen |
| `serverTs` | server | Time the server stored the message (ms) |

### Message types

| `type` | Direction | `body` | Notes |
|---|---|---|---|
| `register` | C→S | `{username, password}` | Reply: `auth_ok` or `error` |
| `login` | C→S | `{username, password}` | Reply: `auth_ok {token, username}` or `error` |
| `auth_ok` | S→C | `{token, username}` | Client keeps the token in `localStorage` |
| `chat` | both | text | DM (`to` set) or group (`groupId` set) |
| `ack` | S→C | `{id, seq, serverTs}` | Sent to the **sender** once the message is saved |
| `sync` | C→S | `{sinceSeq}` | Sent on every (re)connect: "send me everything after this seq" |
| `group_create` | C→S | `{name, members:[usernames]}` | Reply: `group_info` |
| `group_info` | S→C | `{groupId, name, members}` | Sent to every member |
| `presence` | S→C | `{username, online:true/false}` | Broadcast on connect/disconnect |
| `error` | S→C | `{code, message}` | e.g. `BAD_FORMAT`, `AUTH_FAILED`, `NOT_MEMBER` |

### Reliability rules (no loss, no duplication, offline sync)

1. The client creates `id` and keeps the message in an **outbox** until its `ack` arrives.
2. The server saves with `INSERT OR IGNORE` on `id`. **If the message already exists, it re-sends the same `ack` and does not deliver it again.**
3. After saving, the server sends the `chat` (now with `seq`) to every online recipient.
4. On every (re)connect the client: authenticates → sends `sync {sinceSeq: lastSeq}` → re-sends everything still in its outbox (same ids).
5. The receiving client ignores any `id` it has already shown.

---

## 3. Two application-layer protocols

### Protocol A: custom JSON protocol over WebSocket
- URL: `ws://<host>:3000/ws`
- **One WebSocket text frame = one JSON envelope.**
- The first frame must be `login`/`register`, or an auth frame `{type:"auth", body:{token}}`. Anything else before auth → `error AUTH_FAILED` and close.
- Heartbeat: the server pings every 5 s and drops a client that misses a ping (within 5–10 s).

### Protocol B: HTTP + Server-Sent Events
- **Send:** `POST /api/messages`, JSON body = envelope, header `Authorization: Bearer <token>` → response body = `ack` envelope.
- **Auth:** `POST /api/register`, `POST /api/login` → `auth_ok` envelope.
- **Receive:** `GET /api/stream?token=<token>` (EventSource). Each event:
  ```
  id: <seq>
  data: <envelope JSON>

  ```
  Using `seq` as the SSE event `id` means the browser sends `Last-Event-ID` automatically when it reconnects. The server treats that as `sync {sinceSeq}`.
- **Sync:** `GET /api/messages?sinceSeq=N` is also available.
- **Heartbeat:** plain SSE has no server-initiated ping, so the client sends `POST /api/heartbeat` every 4 s while its stream is open; the server drops a stream it hasn't heard from (heartbeat or message) in 12 s.

The client page has a **toggle (WS / SSE)** so both can be demoed and measured.

---

## 4. Module interfaces (the contract between owners)

### `server/core/hub.js` (Hemida)
```js
// A "transport" is created by a protocol adapter for each connected client:
//   { kind: 'ws' | 'sse', send(envelope), close() }

connect(clientId, username, transport)   // register an online client
disconnect(clientId)                     // remove it; must never crash other clients
onMessage(clientId, envelope)            // adapters call this for every incoming message
sendToUser(username, envelope)           // deliver to every live connection of that user
isOnline(username) -> boolean
```
The hub does the routing (DM / group fan-out), calls the store, and sends acks.

### `server/protocols/codec.js` (Ahmed Sheta)
```js
encode(envelope) -> string               // JSON.stringify + validation
decode(raw) -> envelope                  // parse + validate fields/types; throws ProtocolError
class ProtocolError extends Error { code }
```

### `server/protocols/ws.js` and `server/protocols/sse.js` (Ahmed Sheta)
Each one attaches to the Express/HTTP server, does auth, wraps the connection as a `transport`, and calls `hub.connect / hub.onMessage / hub.disconnect`. **No routing logic in here.**

### `server/store/db.js` (Ramy)
```js
createUser(username, password) -> {ok, error?}
verifyUser(username, password) -> boolean
createToken(username) -> token ; userFromToken(token) -> username | null
saveMessage(envelope) -> { seq, serverTs, duplicate: boolean }
getMessagesSince(username, sinceSeq) -> envelope[]   // DMs + groups this user belongs to
createGroup(name, members) -> groupId
getGroupMembers(groupId) -> string[]
```

### `server/core/metrics.js` (Hemida)
```js
recordIn(kind, bytes) ; recordOut(kind, bytes)
connectionOpened(kind) ; connectionClosed(kind)
snapshot() -> { activeConnections:{ws,sse}, msgsPerSecIn, msgsPerSecOut, bytesPerSecIn, bytesPerSecOut, totalMessages, uptime }
```
Exposed at `GET /api/metrics` (JSON) and `GET /dashboard` (live page that refreshes every second).

### Client transports `public/js/transport-ws.js`, `public/js/transport-sse.js` (Ahmed Sheta)
Both export the **same shape** so the UI doesn't care which one is in use:
```js
createTransport({ url, token }) -> {
  connect(), close(),
  send(envelope) -> Promise<ackEnvelope>,
  onMessage(callback), onStatus(callback /* 'online' | 'offline' | 'connecting' */)
}
```

### Client UI `public/js/app.js` (Justin)
Uses only `createTransport`, plus the outbox/dedup helpers in `public/js/reliability.js` (Ramy).

---

## 5. Folder structure and ownership

```
/
├── AGENTS.md                  (everyone — contract changes need team agreement)
├── README.md                  (Justin assembles; everyone writes their own section)
├── package.json               (Hemida)
├── server/
│   ├── index.js               (Hemida)    entry point, Express + HTTP server, static files
│   ├── core/
│   │   ├── hub.js             (Hemida)    connections + routing
│   │   ├── groups.js          (Justin)    group routing helpers used by hub
│   │   └── metrics.js         (Hemida)
│   ├── protocols/
│   │   ├── codec.js           (Ahmed Sheta)
│   │   ├── ws.js              (Ahmed Sheta)
│   │   └── sse.js             (Ahmed Sheta)
│   └── store/
│       ├── db.js              (Ramy)
│       └── schema.sql         (Ramy)
├── public/
│   ├── index.html             (Justin)
│   ├── dashboard.html         (Hemida)
│   ├── css/style.css          (Justin)
│   └── js/
│       ├── app.js             (Justin)
│       ├── reliability.js     (Ramy)       outbox, retry, dedup, lastSeq
│       ├── transport-ws.js    (Ahmed Sheta)
│       └── transport-sse.js   (Ahmed Sheta)
├── tests/perf/                each person's metric script in its own file
└── docs/                      PDF + measurement results
```

| Person | Owns | Feature | Performance metric | PDF section |
|---|---|---|---|---|
| **Hemida** | Server core, connections, graceful disconnect, live metrics | — | **Scalability** (1/2/4/8 clients: latency & throughput) | Network/Link + Transport layers |
| **Ramy Ahmed** | DB, auth, ACK/dedup, offline sync, client outbox | **Registration + persistent history** | **Latency** (average sender→receiver, using ack round-trip) | Reliability + Feature 1 |
| **Ahmed Sheta** | Codec, Protocol A (WS), Protocol B (HTTP+SSE), client transports | — | **Protocol comparison** (WS vs SSE: latency, bytes per message) | Application-layer protocols |
| **Justin** | Mobile UI, separate chat logs, group chat | **Group chat** | **Network conditions** (near vs far from the router) | Feature 2 + assembling the PDF |

---

## 6. Build order

1. **Skeleton (Hemida, first):** `server/index.js` serves `public/`, plus a stub `hub.js` that logs messages. Push it the same day so everyone builds on it.
2. **In parallel:** Ahmed Sheta (codec + WS adapter), Ramy (db + auth), Justin (UI against fake messages), Hemida (real hub + metrics).
3. **First end-to-end:** two phones chatting over **Protocol A**.
4. **Then:** offline sync (Ramy + Hemida), group chat (Justin + Ramy), Protocol B (Ahmed Sheta).
5. **Then:** every person runs their metric and writes their PDF section in **bullet points** (the whole PDF must fit in 3 pages).
6. **Rehearse** the full demo on the real phones and laptop in under 5 minutes.

## 7. Demo checklist (from the grading sheet)
- [ ] All phones connect to the server
- [ ] Several clients connected at once, messages flow both ways
- [ ] A phone goes offline → messages sent to it appear immediately when it reconnects, no refresh
- [ ] No lost and no duplicated messages (also during flaky reconnects)
- [ ] Clean mobile UI with a separate chat for each user
- [ ] Live server metrics dashboard
- [ ] Killing one client doesn't affect the others
- [ ] Both protocols (WS and SSE) work, switchable in the UI
- [ ] Registration + history on another device · group chat
