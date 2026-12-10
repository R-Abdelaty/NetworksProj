# CSEN 503 Real-Time Messaging System

Team: Hemida · Ramy Ahmed · Ahmed Sheta · Justin

A real-time chat for phones on the same Wi-Fi. One laptop runs the Node.js server; every phone opens
the chat page in its browser. Phones can chat one-to-one or in groups, over either of two
application-layer protocols (WebSocket, or HTTP + Server-Sent Events), with no lost or duplicated
messages, offline catch-up, accounts with persistent history, and a live server dashboard.

- **Report (3 pages):** [docs/report.pdf](docs/report.pdf) (source: [docs/report.html](docs/report.html))
- **Shared contracts** (message envelope, protocols, module interfaces): [AGENTS.md](AGENTS.md)

## Run it

Needs Node.js 20 or newer (the performance scripts in `tests/perf/` need Node.js 22 or newer, for the built-in WebSocket).

```
npm install
npm start
```

The server prints the address to open, e.g. `Phones: http://192.168.1.20:3000`.
Open it on each phone (same Wi-Fi as the laptop). The live dashboard is at `/dashboard`.

- If phones can't connect, allow Node through the laptop's firewall for **private** networks.
- Some hotspots block devices from reaching each other ("client isolation"); use a router or hotspot that doesn't.
- Before a demo, set every phone's auto-lock to 10 minutes so a locked screen doesn't drop its connection.
- Data is stored in `data/chat.db` (created on first start). Delete it to start from an empty database.

## Folder layout

```
server/index.js         starts Express + HTTP server on port 3000, /health, /api/metrics, /dashboard
server/core/            hub.js (connections, routing, acks), groups.js (group chat), metrics.js (live numbers)
server/protocols/       codec.js (envelope checks), ws.js (Protocol A), sse.js (Protocol B)
server/store/           db.js + schema.sql (SQLite: users, tokens, messages, groups)
public/                 the phone app: index.html, css/, js/ (app.js UI, reliability.js outbox,
                        transport-ws.js / transport-sse.js, nettest.js Wi-Fi test), dashboard.html
tests/                  unit tests; tests/perf/ one performance script per member
docs/                   the report and each member's section
```

## Tests

```
node tests/db-test.js            # Ramy: database, auth, duplicates, sync
node tests/reliability-test.mjs  # Ramy: client outbox, retry, dedup
node tests/codec-test.js         # Ahmed Sheta: envelope encode/decode
node tests/hub-test.js           # Hemida: routing, acks, duplicates, disconnects
node tests/groups-test.js        # Justin: group creation, membership, sync
```

Performance scripts (Node.js 22+, server running; use the laptop's IP instead of `localhost` to include Wi-Fi):

```
node tests/perf/latency.js localhost:3000 200                    # Ramy: latency
node tests/perf/scalability.js localhost:3000 100 1,2,4,8        # Hemida: 1/2/4/8 clients
node tests/perf/compare.js                                       # Ahmed Sheta: WS vs SSE
node tests/perf/network-conditions.js run localhost:3000 near 100 2   # Justin: near vs far
```

---

## Server core, connections and metrics (Hemida)

Details: [docs/hemida-section.md](docs/hemida-section.md)

- `server/index.js` listens on `0.0.0.0:3000` (every network card), serves `public/`, attaches both protocols, and prints the phone URL.
- `server/core/hub.js` keeps every live connection (`clientId → {username, transport}`; one user may have several devices). For a `chat` it checks it, saves it, acks the sender, then delivers it to the recipients and the sender's other devices, but **only if it wasn't a duplicate**. For `sync` it sends the user's groups, then every message after `sinceSeq`.
- A broken connection is caught and dropped on its own; it never affects other phones. `presence offline` is sent only when a user's last connection closes.
- `server/core/metrics.js` counts connections per protocol and messages/bytes per second. `GET /api/metrics` returns them as JSON; `/dashboard` redraws every second.

## Reliability, storage and registration (Ramy)

Details: [docs/ramy-section.md](docs/ramy-section.md)

- **Accounts:** usernames 3–20 letters/digits/`_` (stored lowercase), passwords hashed with salted `scrypt`, never stored in plain text. Login returns a random token kept in the phone's `localStorage`.
- **No loss:** each message gets an id on the phone and waits in an **outbox** (`public/js/reliability.js`, saved in `localStorage`) until the server's `ack`; it is re-sent on reconnect and every 5 s.
- **No duplicates:** the server stores with `INSERT OR IGNORE` on the id, so a retry is stored once and re-acked, not re-delivered. The phone also drops any id it has already shown.
- **Offline sync / history:** every stored message gets an increasing `seq`. On (re)connect the phone asks for everything after the last `seq` it saw; a new device starts at 0 and gets the full history.

## Protocols: WebSocket and HTTP + SSE (Ahmed Sheta)

Details: [docs/sheta-section.md](docs/sheta-section.md)

- Both protocols carry the same JSON envelope (see AGENTS.md section 2); `server/protocols/codec.js` checks every message.
- **Protocol A, WebSocket** (`/ws`): one full-duplex connection. The first frame must be `register`, `login` or `auth {token}`. The server pings every 5 s and drops a phone that misses a ping (within 5–10 s).
- **Protocol B, HTTP + SSE:** sending is `POST /api/messages` (the response is the ack); receiving is one open `GET /api/stream` that pushes `id: <seq>` + `data: <envelope>` events. The browser reconnects by itself and sends `Last-Event-ID`. The phone POSTs `/api/heartbeat` every 4 s; a stream silent for 12 s is dropped.
- The phone's transports (`public/js/transport-ws.js`, `transport-sse.js`) have the same functions, so the app switches protocol with a toggle.

## Mobile UI, group chat and network conditions (Justin)

**Files:** `public/index.html`, `public/css/style.css`, `public/js/app.js`, `public/js/nettest.js`,
`server/core/groups.js`, `tests/groups-test.js`, `tests/perf/network-conditions.js`.
Draft PDF section: [docs/justin-section.md](docs/justin-section.md).

### Using the app

1. Open the page, pick **Register** the first time (username 3–20 letters/digits/_, password 4+), or **Log in**.
   Choose **WebSocket** or **HTTP + SSE** before logging in; it can be changed later in Settings.
2. The **Chats** screen lists one conversation per person and per group, newest first, with unread badges.
   The pill at the top shows the connection (green online, orange connecting, red offline) and the protocol.
3. Tap **+** → **New chat** (type a username) or **New group** (name + members; you are added automatically).
4. In a chat, 🕓 next to your message means it is still in the outbox; ✓ means the server stored it;
   a red outline with **Not sent: …** means the server refused it (e.g. no such user).
   If the phone goes offline, keep typing: the messages send by themselves when it reconnects
   (the app also reconnects at once when the phone's network comes back).
   On a phone, Enter adds a new line and ➤ sends; on a computer, Enter sends and Shift+Enter adds a line.
5. **Settings** (⚙︎): switch protocol, see the average ack time of your messages, run the Wi-Fi test, open the server dashboard, log out.

### How app.js is built

- It only decides what to **show**. Sending/receiving goes through Ahmed Sheta's `createTransport` (WS or SSE), and
  Ramy's `reliability.js` handles the outbox, retries, duplicate removal and `lastSeq`.
- Login: on WebSocket it sends the `login`/`register` frame as the first frame and waits for `auth_ok`;
  on SSE it POSTs to `/api/login` or `/api/register`. The token is kept in `localStorage`, so a reload logs straight back in.
- Every chat message goes into a conversation keyed `u:<other user>` or `g:<groupId>`, sorted by server `seq`.
- Switching WS ↔ SSE: close the old transport, wait for it to go offline, then attach a new one to the same reliability layer.
- Everything from the network is shown with `textContent`, never `innerHTML`. Text is sent exactly as typed
  (no trimming), and each line picks its own direction, so Arabic and English mix correctly.
- If the server answers a message with `error {code, id}` (unknown user, not a member), the bubble with that id
  is marked "Not sent" instead of waiting forever.

### Group chat (server side, `server/core/groups.js`)

The hub calls three functions:

| When | Call | What it does |
|---|---|---|
| `group_create` arrives | `handleGroupCreate(env, sendToUser)` | checks the body, adds the creator, saves the group in SQLite, sends `group_info` to every member |
| `chat` with a `groupId` | `groupRecipients(groupId, env.from)` | returns all members; throws `NOT_MEMBER` if the sender isn't one |
| a phone sends `sync` | `sendUserGroups(username, send)` | sends `group_info` for each of the user's groups before the missed messages |

Errors are thrown as `GroupError` with a `code` (`BAD_FORMAT`, `UNKNOWN_USER`, `NOT_MEMBER`) that the hub turns into an `error` envelope.

### Network conditions metric (near vs far from the router)

- **On a phone:** Settings → *Wi-Fi test*. Pick the spot (near / far / very far), type the distance, tap **Run test**.
  Do it at each spot (ideally with WS and again with SSE). Then **Show results as text** and copy the CSV.
- **From a laptop (optional):**
  ```
  node tests/perf/network-conditions.js run <laptop-ip>:3000 near 100 2
  node tests/perf/network-conditions.js run <laptop-ip>:3000 far 100 15
  ```
- **Make the table:** paste the phones' CSV lines into `docs/network-conditions.csv` (same columns), then
  ```
  node tests/perf/network-conditions.js summary
  ```
