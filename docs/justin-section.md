# Feature 2 (Group chat), Mobile UI and Network conditions (Justin)

Draft of my part of the 3-page PDF. Numbers marked TBD are filled in after the
real run on the phones.

## Mobile client UI

- **One page, no framework.** `public/index.html` + `css/style.css` + `js/app.js`, served by the same Express server. Phones open `http://<laptop-ip>:3000`.
- **Separate chat per user and per group.** Each conversation has a key: `u:<username>` for a DM (the *other* person, so both sides of a DM land in one chat) or `g:<groupId>` for a group.
- **Ordering.** Messages are sorted by the server's `seq`; messages still waiting for their `ack` (no `seq` yet) go at the end. A 🕓 means "in the outbox", ✓ means "stored on the server".
- **Unread badges** per chat; the highest `seq` already read is kept in `localStorage`, so reloading doesn't mark old history as new.
- **Protocol toggle (WS / SSE)** on the log-in screen and in Settings. Switching closes the old transport, waits until it is offline, and attaches the new one to the same reliability layer, so the outbox and `lastSeq` are kept: nothing lost, nothing repeated.
- **Safety.** Network text is only shown with `textContent` (never `innerHTML`), so a message like `<img onerror=…>` is displayed as text, not run.
- **Offline UX.** A banner shows when the connection is down; messages typed while offline stay in the outbox and send automatically on reconnect.

## Feature 2: group chat

- **Create:** the client sends `group_create {name, members}`. `server/core/groups.js` checks it (name 1–40 chars, members are usernames, creator added, repeats removed, at least 2 people) and calls `db.createGroup` (one SQLite transaction).
- **Announce:** the server sends `group_info {groupId, name, members}` to every member who is online.
- **Send:** a group message is a normal `chat` envelope with `groupId` set. The hub asks `groupRecipients(groupId, from)` for the member list and fans the message out to every member's live connections (the sender's other devices too). It is stored **once**, with one `seq`, so reliability (ack, dedup, sync) works exactly like for DMs.
- **Membership check:** a sender who isn't a member gets `error NOT_MEMBER`; nothing is stored or delivered.
- **Offline members:** on `sync`, the server first sends a `group_info` for each of the user's groups (`sendUserGroups`), then the missed messages, so a phone that was off when the group was made still learns its name and members.
- **Tests:** `node tests/groups-test.js` (20 checks: validation, membership, fan-out list, sync).

## Performance metric: network conditions (near vs far from the router)

- **Question:** how does the phone's distance from the Wi-Fi router change delay, jitter and loss?
- **How (phone):** Settings → *Wi-Fi test*. At each spot the phone sends N HTTP requests to `GET /health` one after another (pure Wi-Fi round trip) and 20 chat messages to itself over the selected protocol, timing each until its `ack` (the delay a user actually feels). Results are saved on the phone and exported as CSV.
- **How (laptop, optional):** `node tests/perf/network-conditions.js run <ip>:3000 <near|far> 100 <metres>` does the same from a second laptop; `… summary <file.csv>` prints the table below.
- **Metrics:** average, p95 (95% of samples were faster), jitter (average change between consecutive samples), loss (% with no answer within 2 s for pings / 5 s for acks).
- **Setup:** TBD (router model/band, laptop on cable or Wi-Fi, phone model, N = 100, spots: near = same room ~2 m, far = ~TBD m through TBD walls).

| Spot | Distance | Ping avg | Ping p95 | Jitter | Loss | Msg ack avg (WS) | Msg ack avg (SSE) |
|---|---|---|---|---|---|---|---|
| Near | TBD m | TBD | TBD | TBD | TBD | TBD | TBD |
| Far | TBD m | TBD | TBD | TBD | TBD | TBD | TBD |

- **Takeaway:** TBD (expected: average delay grows only a little with distance, but p95, jitter and loss grow much more, because a weaker signal makes Wi-Fi drop to a slower rate and retransmit frames at the link layer. Our app-level reliability (outbox + ack + retry) hides any loss from the user; it shows up only as extra delay.)
