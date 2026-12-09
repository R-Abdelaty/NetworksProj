# Hemida: your part, ready to commit

Hi Hemida, this zip is the rest of your part from AGENTS.md: the real hub, live
metrics, the dashboard, server wiring, your scalability metric and your PDF
section. Ramy put it together with an AI coding assistant. It has been tested,
but **read every file before you commit it**. In the oral defense the TA will
ask *you* about hub.js and metrics.js, and section 7 lists the likely questions.

Date: 10 December 2026

---

## 1. What's in the zip

The files sit at the same paths as in the repo, so you can copy them straight in.

| File | New or replaces | What it is |
|---|---|---|
| `.gitignore` | new | keeps `node_modules/` and `data/` (the database) out of git |
| `server/core/metrics.js` | new | counts connections and messages, makes per-second rates |
| `server/core/hub.js` | **replaces the stub** | routing: DMs, groups, acks, duplicates, sync, presence |
| `server/index.js` | **replaces the skeleton** | plugs in ws.js, sse.js, `/api/metrics`, `/dashboard`, prints the LAN IP |
| `public/dashboard.html` | new | live metrics page, refreshes every second |
| `tests/hub-test.js` | new | 28 checks of hub.js with fake phones (no network) |
| `tests/perf/scalability.js` | new | your metric: 1/2/4/8 clients, latency and throughput |
| `docs/hemida-section.md` | new | your PDF section draft, with baseline numbers |
| `HEMIDA-START-HERE.md` | this file | **don't commit it** |

## 2. Before you start: what must already be on `main`

`hub.js` uses Justin's `server/core/groups.js`, which is still only on the
`justin/ui` branch. **Merge `justin/ui` into `main` first** (Justin or anyone
can do it; it merges cleanly). Without it the server stops at startup with
`Cannot find module './groups'`.

Ramy also has a speed fix for `db.js` on the `ramy/db` branch (SQLite WAL
mode, from ~50 to ~3000 messages/s). Everything works without it, just slower.
Your scalability numbers in `docs/hemida-section.md` were measured with it, so
make sure it's on `main` before you measure.

## 3. Copy, install, test

```powershell
git switch main
git pull
```
Unzip this folder's contents into the repo root (say yes to replacing `server/core/hub.js` and `server/index.js`), then:
```powershell
npm install
```
```powershell
node tests/hub-test.js
```
All 28 checks should print `PASS`. Then start the server:
```powershell
npm start
```
It prints `Phones: http://<laptop-ip>:3000`. Open that on two phones (or two
browsers), register two users, and chat. Open `/dashboard` on the laptop.

With the server running, in a second terminal:
```powershell
node tests/perf/scalability.js localhost:3000 100 1,2,4,8
```

## 4. Commit in small steps from your own account

Grading checks that everyone contributes, so commit file by file (spread over
the day if you like) and push:

```powershell
git add .gitignore; git commit -m "Add .gitignore for node_modules and the database"
```
```powershell
git add server/core/metrics.js; git commit -m "Add metrics: connections, messages and bytes per second"
```
```powershell
git add server/core/hub.js; git commit -m "Implement hub routing: DMs, groups, acks, dedup, sync, presence"
```
```powershell
git add tests/hub-test.js; git commit -m "Add hub tests with fake phones"
```
```powershell
git add server/index.js; git commit -m "Wire WebSocket, SSE, metrics and dashboard into the server"
```
```powershell
git add public/dashboard.html; git commit -m "Add live server dashboard"
```
```powershell
git add tests/perf/scalability.js; git commit -m "Add scalability metric script"
```
```powershell
git add docs/hemida-section.md; git commit -m "Draft PDF section for network, transport and server core"
```
```powershell
git push
```

`npm install` also creates `package-lock.json`. Committing it is good practice
(it pins the exact package versions everyone gets):
```powershell
git add package-lock.json; git commit -m "Add package-lock.json"
```

## 5. How the pieces fit

- A phone connects to **ws.js** (WebSocket) or **sse.js** (HTTP + SSE), both Ahmed's.
- The adapter checks the login, then wraps the connection as a **transport** `{ kind: 'ws' | 'sse', send(envelope), close() }`.
- It calls `hub.connect(clientId, username, transport)`, then `hub.onMessage(...)` for each message, and `hub.disconnect(...)` at the end.
- **hub.js** decides who receives what. It calls Ramy's `db.js` to store and Justin's `groups.js` for group rules. Then it calls `transport.send()` on the right connections, and doesn't care whether they are WS or SSE.
- **metrics.js** is told about every connection and every message by the hub. `/api/metrics` returns `metrics.snapshot()`, and `dashboard.html` fetches it every second.

### hub.js, function by function

| Function | What it does |
|---|---|
| `connect` | Lowercases the name and stores the connection in the `clients` Map. Sends the new phone a `presence` for everyone already online, then tells everyone else this user is online (only on their first device). |
| `disconnect` | Removes the connection. Never throws, even for unknown ids. Sends `presence offline` only when the user's **last** device is gone. |
| `onMessage` | Counts the message for metrics, overwrites `from` with the logged-in name, and picks a handler by `type`. Any error becomes an `error` envelope sent to that phone only. |
| `handleChat` | Checks it: exactly one of `to`/`groupId`, text 1–2000 chars, recipient exists or sender is in the group. Then `db.saveMessage`, **always** an ack, and **only if not a duplicate** delivery to the recipients and the sender's other devices. |
| `handleGroupCreate` | `groups.handleGroupCreate` saves the group and sends `group_info` to every member, then the sender gets an ack (so an SSE `POST` gets its answer). |
| `handleSync` | Sends `group_info` for the user's groups first, then every stored message after `sinceSeq`. |
| `sendToClient` | Sends to one connection inside `try/catch`. If the socket is broken, that client is dropped and nothing else is affected. |
| `sendToUser` | Sends to every connection of one user (all their devices). |

### metrics.js, the per-second rates

Counts go into the bucket for the *current* second. Once a second a timer
closes that bucket and keeps the last 3 finished ones. The rate is their
average, so it never shows a half-finished second and doesn't jump around.
`setInterval(...).unref()` lets Node exit even though the timer runs forever
(the tests need that).

## 6. Your README section (for Justin's README)

> **Server core, connections and metrics (Hemida)**
> Files: `server/index.js`, `server/core/hub.js`, `server/core/metrics.js`, `public/dashboard.html`, `tests/hub-test.js`, `tests/perf/scalability.js`. PDF section: [docs/hemida-section.md](docs/hemida-section.md).
> - `npm start` listens on `0.0.0.0:3000` and prints the URL for the phones.
> - The hub routes every message (DMs, groups, acks, sync, presence) and doesn't care whether a phone uses WebSocket or SSE.
> - Live metrics: `http://<laptop-ip>:3000/dashboard` (JSON at `/api/metrics`).
> - Tests: `node tests/hub-test.js`. Metric: `node tests/perf/scalability.js <host> 100 1,2,4,8`.

## 7. Questions the TA will likely ask you

- **Why `0.0.0.0` and not `localhost`?** `localhost` only accepts connections from the laptop itself. `0.0.0.0` listens on every network card, including Wi-Fi, so phones can connect.
- **How do phones find the server?** They're on the same subnet. The server prints its LAN IP (DHCP gave it to the laptop), and we type it into the phone's browser. Packets go phone → access point → laptop with no routing.
- **How do you handle many clients at once?** Node's event loop: one thread, non-blocking sockets. A `Map` holds every connection, and a user can have several.
- **What happens if a phone's Wi-Fi dies without closing?** The heartbeat (ping every 15 s) notices no pong, and the socket is terminated within about 30 s. If a send fails first, `sendToClient` catches it and drops just that client.
- **Why does killing one client not affect the others?** Every send is in `try/catch`, `disconnect` never throws, and each connection is independent in the Map.
- **Why ack a duplicate again?** The first ack may have been lost, which is exactly why the phone retried. Without a new ack, the message would stay in its outbox forever. We don't *deliver* it again, so nobody sees it twice.
- **Why send a chat back to the sender?** Their other devices (laptop tab, second phone) need it. The sending phone ignores its own copy because it already has that id.
- **Why `presence offline` only on the last device?** Closing one of two devices doesn't make you offline.
- **How are "messages per second" calculated?** Per-second buckets, averaged over the last 3 finished seconds.
- **What limited scalability?** First, SQLite waiting for the disk on every insert (~50 msgs/s). After WAL mode we reached ~3000 msgs/s. Latency rises with more clients because they share one Node thread and queue behind each other.
- **TCP vs WebSocket vs HTTP?** TCP is the transport layer: ordered, reliable bytes. WebSocket and HTTP/SSE are application-layer protocols on top of it. WebSocket keeps one two-way TCP connection. SSE keeps one TCP connection for receiving, and sending uses separate POST requests.

## 8. Notes for the others (add to `comments-for-others.md` if you want)

- **Ahmed (sse.js):** when the hub rejects a message sent by POST (e.g. `NOT_MEMBER`), it sends an `error` with `body.id` = that message's id, but `sse.js` only answers a waiting POST on an `ack`. The POST then hangs for 10 s and returns 504. Suggestion: in the SSE transport's `send`, also answer the waiting POST when `env.type === 'error' && waitingPosts.has(env.body.id)`.
- **Ahmed (ws.js / sse.js):** the hub now lowercases usernames itself, so routing works even if you send "Ramy". But `auth_ok` still tells the phone `username: "Ramy"`, and the app compares that with the lowercase `from` on messages. Please still apply Ramy's lowercase fix (see `comments-for-others.md`).
- **Justin:** everything you asked for in your notes is in the hub: ack after `group_create`, group messages and DMs also sent to the sender, presence of already-online users sent to a new phone, `/health` kept, adapters wired in `index.js`. Tested with your real app: Alice on WebSocket and Bob on SSE chatting both ways, presence dots, ticks, dashboard.
