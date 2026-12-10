# Network, transport and server core (Hemida)

Draft of my part of the 3-page PDF. Rows marked TBD are filled in after the
run on the real Wi-Fi.

## Network and link layer

- **Topology:** one laptop is the server and each phone is a client, all on the same Wi-Fi network. The access point bridges everyone at the link layer (802.11). The devices share one IP subnet (e.g. `192.168.1.0/24`), so no routing beyond the access point is needed.
- **Addressing:** each device gets its IP from the router by DHCP. On startup the server lists its own non-internal IPv4 addresses (`os.networkInterfaces()`) and prints the URL to open on the phones, e.g. `http://192.168.1.20:3000`.
- **Listening on `0.0.0.0`** binds to every network card. `127.0.0.1` would only accept connections from the laptop itself.
- **One port, 3000,** serves the web page, both protocols and the dashboard. Only one firewall rule is needed (Windows asks the first time Node listens).

## Transport layer

- **TCP under both protocols.** WebSocket and HTTP/SSE both run over TCP, which gives us ordered, error-checked bytes. Our own reliability layer (ids, acks, `seq`) covers what TCP can't: a connection that drops, and a phone that is offline.
- **Protocol A (WebSocket):** one long-lived TCP connection per phone, opened with an HTTP `Upgrade` and then full-duplex. `index.js` hands Node's HTTP server to `ws.js` so both share port 3000.
- **Protocol B (HTTP + SSE):** one long-lived TCP connection per phone for the SSE stream (server → phone), plus short HTTP `POST` requests for sending (phone → server).
- **Many connections at once:** Node's event loop handles every socket in one thread with non-blocking I/O. The hub keeps a `Map` of `clientId → {username, transport}`, and one user may have several connections (two phones).
- **Heartbeat:** the server pings every WebSocket every 5 s and drops a client that misses a ping (within 5-10 s), matching AGENTS.md, while SSE streams use client heartbeats every 4 s and drop after 12 s+ of silence.
- **Graceful disconnect:** `hub.disconnect()` never throws and ignores unknown or repeated ids. Every send to a phone is wrapped in `try/catch`, so a broken socket is dropped without affecting anyone else. `presence offline` is only sent when a user's *last* connection closes.

## Server core (hub)

- **Protocol-independent routing:** adapters give the hub a `transport {kind, send, close}`, and the hub only calls `send()`. That is why a WebSocket phone and an SSE phone can chat with each other.
- **`chat`:** check (exactly one of `to`/`groupId`, 1–2000 characters, recipient exists or sender is a group member) → `saveMessage` → ack to the sender → deliver to recipients **only if it was not a duplicate**. The sender's other devices get it too.
- **`sync`:** `group_info` for the user's groups first, then every message after `sinceSeq`.
- **Errors** become an `error {code, message, id}` envelope for that phone only (`BAD_FORMAT`, `UNKNOWN_USER`, `NOT_MEMBER`).

## Live metrics

- `metrics.js` counts connections per protocol and messages/bytes in and out. Rates are averaged over the last 3 complete seconds.
- `GET /api/metrics` returns the JSON. `GET /dashboard` is a page that refreshes every second: connections (WS/SSE), messages/s, bytes/s, totals, uptime, online users and a 60 s chart.

## Performance metric: scalability

- **Method:** `tests/perf/scalability.js` connects N clients (1, 2, 4, 8) in a ring. Each client sends 100 messages to the next one, each sent as soon as the previous is acked, all clients at the same time. We record the ack round trip, the server-wide throughput, and check every message arrived exactly once.
- **Baseline** (same laptop, no Wi-Fi, 10 Dec):

| Clients | Messages | Avg ack (ms) | p95 (ms) | Throughput (msgs/s) | Lost | Duplicates |
|---|---|---|---|---|---|---|
| 1 | 100 | 0.3 | 0.6 | 3030 | 0 | 0 |
| 2 | 200 | 0.8 | 1.8 | 2548 | 0 | 0 |
| 4 | 400 | 0.8 | 2.4 | 4643 | 0 | 0 |
| 8 | 800 | 3.1 | 4.8 | 2148 | 0 | 0 |

- **Over Wi-Fi** (script run from a second laptop): Not run from a second laptop (no second machine available during testing).
- **Takeaways:**
  - Latency grows with the number of clients because they share one Node thread: each message waits for the ones ahead of it. Throughput stays in the thousands per second, far above what 4 people typing need.
  - No loss or duplication at any load.
  - Before switching SQLite to WAL mode the server managed only ~50 msgs/s at ~20 ms per message, because it waited for the disk on every insert. The database, not the network, was the bottleneck.
