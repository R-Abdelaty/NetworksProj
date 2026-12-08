# CSEN 503 Real-Time Messaging System

Team: Hemida · Ramy Ahmed · Ahmed Sheta · Justin

One laptop runs the server; every phone on the same Wi-Fi opens the chat page in its browser.
The contracts every part follows (message envelope, protocols, module interfaces) are in [AGENTS.md](AGENTS.md).

## Run it

```
npm install
npm start
```

Then on each phone open `http://<laptop-LAN-IP>:3000` (find the IP with `ipconfig` on Windows or `ipconfig getifaddr en0` on macOS).
If phones can't connect, allow Node through the laptop's firewall for private networks.

## Tests

```
node tests/db-test.js            # Ramy: database, auth, duplicates, sync
node tests/reliability-test.mjs  # Ramy: client outbox, retry, dedup
node tests/codec-test.js         # Ahmed Sheta: envelope encode/decode
node tests/groups-test.js        # Justin: group creation, membership, sync
```

Performance scripts are in `tests/perf/`, one per person.

---

## Server core, connections and metrics (Hemida)

_To be written by Hemida._

## Reliability, storage and registration (Ramy)

_To be written by Ramy. Draft PDF section: [docs/ramy-section.md](docs/ramy-section.md)._

## Protocols: WebSocket and HTTP + SSE (Ahmed Sheta)

_To be written by Ahmed Sheta._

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
4. In a chat, 🕓 next to your message means it is still in the outbox; ✓ means the server stored it.
   If the phone goes offline, keep typing: the messages send by themselves when it reconnects.
5. **Settings** (⚙︎): switch protocol, see the average ack time of your messages, run the Wi-Fi test, open the server dashboard, log out.

### How app.js is built

- It only decides what to **show**. Sending/receiving goes through Ahmed Sheta's `createTransport` (WS or SSE), and
  Ramy's `reliability.js` handles the outbox, retries, duplicate removal and `lastSeq`.
- Login: on WebSocket it sends the `login`/`register` frame as the first frame and waits for `auth_ok`;
  on SSE it POSTs to `/api/login` or `/api/register`. The token is kept in `localStorage`, so a reload logs straight back in.
- Every chat message goes into a conversation keyed `u:<other user>` or `g:<groupId>`, sorted by server `seq`.
- Switching WS ↔ SSE: close the old transport, wait for it to go offline, then attach a new one to the same reliability layer.
- Everything from the network is shown with `textContent`, never `innerHTML`.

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
