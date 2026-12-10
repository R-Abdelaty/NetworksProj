# Reliability, Feature 1 and Latency (Ramy)

Draft of my part of the 3-page PDF. Numbers marked TBD are filled in after the
real run on the phones.

## Reliability: no loss, no duplication, offline sync

- **Client-made message id.** Each message gets a random 128-bit id on the phone, once. Every retry reuses it, so the server can recognize a retry as the same message.
- **Outbox (`public/js/reliability.js`).** A message is saved to `localStorage` before it is sent and stays there until the server's `ack` arrives. A dropped connection, a lost ack or a closed tab does not lose it.
- **Retry.** The outbox is re-sent every time the transport comes back `online`, and every 5 s while online in case a single send failed.
- **Server-side dedup (`server/store/db.js`).** `messages.id` is `UNIQUE` and inserts use `INSERT OR IGNORE`. A retry inserts nothing (`changes = 0`), the server re-sends the original `ack` (same `seq`) and does not deliver it again.
- **Ordering with `seq`.** SQLite's `AUTOINCREMENT` gives every stored message a strictly increasing `seq`. Clients keep the highest `seq` they have seen (`lastSeq`).
- **Offline sync.** On every (re)connect the client sends `sync {sinceSeq: lastSeq}`. The server answers with every message after that number, so messages sent while a phone was offline appear right away with no refresh.
- **Client-side dedup.** The client remembers every id it has shown and drops a second copy (e.g. live push + sync overlap).

## Feature 1: registration and persistent history

- **Accounts.** `register` / `login` with username + password. Usernames are 3–20 letters, digits or `_`, case-insensitive.
- **Password storage.** Never stored in plain text. Each user gets a random 16-byte salt, and we store `scrypt(password, salt)`. scrypt is deliberately slow and memory-hard, so a stolen database can't be brute-forced quickly, and the salt means equal passwords get different hashes. Comparison uses `timingSafeEqual`.
- **Tokens.** After login the server issues a random 256-bit token. The client keeps it in `localStorage` and uses it for WS `auth` and the HTTP `Authorization: Bearer` header. Tokens are stored in SQLite, so a server restart does not log users out.
- **Persistent history.** All messages live in `data/chat.db` (SQLite). After logging in on any device the client starts with `lastSeq = 0`, so its first `sync` returns the full history: DMs sent to the user, DMs they sent, and messages in their groups.
- **Groups in storage.** `groups` and `group_members` tables. Group creation runs in one transaction (all or nothing).

### Feature 1 comparison: default SQLite vs WAL mode

- **How:** `tests/perf/storage.js` saves 1000 messages one at a time (like the server) in each mode, on the server PC's SSD.

| Mode | Messages/s | Avg per save (ms) |
|---|---|---|
| Default (`journal_mode=DELETE`, `synchronous=FULL`) | 264 | 3.79 |
| WAL (`journal_mode=WAL`, `synchronous=NORMAL`), our setting | 3592 | 0.28 |

- **Why:** default mode waits for the disk to confirm every save. WAL appends to a log file and skips that wait, so it is ~14× faster.
- **Trade-off:** a server crash loses nothing; only a power cut could lose the last few hundred ms of messages.

## Performance metric: latency

- **What:** time from a message being sent until (a) the sender gets the `ack` and (b) the receiver gets the message.
- **How:** `tests/perf/latency.js` connects two users in one process (same clock, so one-way time is exact) and sends N messages one at a time over WebSocket. The phone UI also records each message's ack round trip (`reliability.getStats()`).
- **Setup:** server on a desktop PC, script on a laptop, both on the same home Wi-Fi, 2.4 GHz, each ~5 m and one wall from the router (two wireless hops: laptop → router → PC). N = 200.

| Measurement | Avg (ms) | Min | Max | p95 |
|---|---|---|---|---|
| Ack round trip, over Wi-Fi | 83.3 | 4.6 | 546.3 | 247.6 |
| Sender → receiver, over Wi-Fi | 84.9 | 4.7 | 550.9 | 247.7 |
| Ack round trip, on a phone near the router (WebSocket) | ~10 | ~4 | ~60 | ~20 |
| Baseline: ack round trip, same machine (no Wi-Fi) | 0.3 | 0.1 | 12.1 | 0.5 |
| Baseline: sender → receiver, same machine (no Wi-Fi) | 0.4 | 0.1 | 12.2 | 0.6 |

- **Baseline:** server cost (parse, SQLite insert, forward) is well under 1 ms, so the rest of the Wi-Fi time is the network.
- **Takeaway:** the best case over Wi-Fi is ~5 ms, but the average is ~83 ms and p95 ~250 ms. The server adds < 1 ms, so the spread comes from Wi-Fi: both hops are wireless, and Wi-Fi power saving and link-layer retransmissions delay some packets by hundreds of ms.
- **Ack ≈ sender → receiver:** both cross the same two hops, so they differ by under 2 ms.
