# Application-Layer Protocols (Ahmed Sheta)

## Shared message format (both protocols)

- **One JSON envelope per message** with the fields `v`, `id`, `type`, `from`, `to`, `groupId`, `body` and `ts`. The server adds `seq` and `serverTs` when it stores a message.
- **11 message types:** `register`, `login`, `auth`, `auth_ok`, `chat`, `ack`, `sync`, `group_create`, `group_info`, `presence`, `error`.
- **Codec (`server/protocols/codec.js`).** Every incoming message is parsed and checked: version is 1, the type is known, `id` is a non-empty string, `ts` is a number, `body` exists, and `to` / `groupId` are text or `null`. A bad message is answered with an `error` envelope (`BAD_FORMAT`). Outgoing messages are checked the same way.
- **`from` is never trusted.** The server overwrites it with the username of the logged-in connection, so a client can't send as someone else.
- **Same interface for both protocols.** Each adapter wraps a connection as a transport `{ kind, send, close }` and calls the same hub functions (`connect`, `onMessage`, `disconnect`). Routing, storage and reliability are therefore identical whichever protocol a phone uses. On the phone, both transports export the same `createTransport()` API, so the UI switches between them with a toggle.

## Protocol A: custom JSON protocol over WebSocket
- **Connection:** `ws://<laptop-ip>:3000/ws`, one persistent, full-duplex TCP connection. One WebSocket text frame = one envelope.
- **Login rule:** the first frame must be `register`, `login` or `auth {token}`. Anything else gets `AUTH_FAILED` and the connection is closed.
- **Sending:** the phone writes a frame; the server answers with an `ack` on the same connection. The client matches each ack to its message by `id`.
- **Receiving:** the server pushes `chat`, `presence` and `group_info` down the same connection the moment they happen.
- **Liveness:** the server pings every 15 s. A phone that hasn't answered by the next round is dropped (dead phones are detected within 30 s) and the hub is told, so presence updates.
- **Reconnect:** the client retries every 2 s. After `auth_ok` it sends `sync {sinceSeq}` before reporting "online", so missed messages arrive first and the outbox is re-sent after.
- **Fault isolation:** errors are caught per connection; one misbehaving phone cannot crash the server or other clients.

## Protocol B: HTTP + Server-Sent Events (SSE)
- **Two channels.** Sending: one `POST /api/messages` per message with `Authorization: Bearer <token>`; the HTTP response body is the `ack`. Receiving: `GET /api/stream?token=…`, a response that stays open (`text/event-stream`) where the server writes `id: <seq>` and `data: <envelope>` for each message.
- **Login:** `POST /api/register` and `POST /api/login` return `auth_ok {token, username}`. The stream takes the token in the URL because the browser's `EventSource` can't send headers.
- **Ack path:** the hub sends acks through the user's own open stream; the adapter catches each ack and returns it as the answer to the matching POST. A sender therefore needs its own open stream too, not just the receiver. If no ack comes within 10 s the POST fails (504) and the client's outbox retries.
- **Reconnect:** `EventSource` reconnects by itself and sends `Last-Event-ID` (the last `seq` it saw); the server treats that as `sync`. When our client reopens the stream itself it passes `sinceSeq` in the URL.
- **Keep-alive:** a comment line every 15 s stops idle streams from being cut.
- **Liveness:** unlike WebSocket, plain SSE gives the server no way to tell a connection died without a proper close (no FIN/RST, e.g. a phone going into airplane mode) — writing to a dead socket usually doesn't error for a long time. So the client sends `POST /api/heartbeat` every 4 s while its stream is open, and the server drops any stream it hasn't heard a heartbeat (or a message) from in 12 s, same as WebSocket's ping/pong does for Protocol A.
- **History:** `GET /api/messages?sinceSeq=N` returns stored messages directly.

## Design comparison
| | Protocol A: WebSocket | Protocol B: HTTP + SSE |
|---|---|---|
| Connections per phone | 1 persistent socket | 1 open stream + 1 HTTP request per message sent |
| Direction | Full duplex | Stream is server → phone only; phone → server uses separate POSTs |
| Overhead per message | 2–8 byte frame header + JSON | Full HTTP request line and headers + JSON |
| Ack | Frame on the same socket | Response to the POST |
| Catch-up after reconnect | Our code: retry every 2 s, then `sync` | Built into the browser: `Last-Event-ID` |
| Debugging | Needs a WebSocket client | Plain HTTP: works with `curl` and through proxies |
| Dead-connection detection | Built into the protocol: ping/pong | Added by us: `/api/heartbeat` + a server-side timeout, since plain SSE has no equivalent |

## Performance metric: protocol comparison
- **What:** for the same messages, compare (a) latency from send to `ack`, (b) latency from send to the receiver getting it, and (c) real bytes on the wire per message, WebSocket vs SSE.
- **How:** `tests/perf/compare.js <host> <count>` registers two test accounts, then sends N chat messages one at a time over each protocol (same payload, same two accounts), timing each send→ack and send→receive gap. Bytes are counted as they actually appear on the wire: for WebSocket, the JSON payload plus the real frame header (RFC 6455 — client→server frames are masked, +4 bytes; our payload sizes need the 16-bit extended length field, +2 bytes); for SSE, the JSON plus the real HTTP request line and headers we send (`Host`, `Content-Type`, `Authorization`, `Content-Length`) on the way out, and the full `id: N\ndata: {...}` event framing on the way in — not just the JSON by itself.
- **Setup — localhost (sanity check):** both test accounts on the same machine as the server, one sender and one receiver, 20 messages per protocol, short fixed text payload.
- **Setup — real Wi-Fi:** phone 2 m from the router, same test as Metric 3 in the team report (10+ samples, not a manual reading), ack time only — the team agreed to use this run for both the report and this section instead of each having a separate, smaller Wi-Fi test.

| Measurement | WebSocket (localhost) | HTTP + SSE (localhost) | WebSocket (Wi-Fi) | HTTP + SSE (Wi-Fi) |
|---|---|---|---|---|
| Send → ack, avg (ms) | 1.0 | 3.6 | 41.1 | 51.4 |
| Send → receiver, avg (ms) | 1.3 | 3.8 | 41.1 (note 1) | 51.4 (note 1) |
| Bytes per message, sender side | 162.5 | 372.5 | 162.5 (note 2) | 372.5 (note 2) |
| Bytes per message, receiver side | 201.5 | 211.0 | 201.5 (note 2) | 211.0 (note 2) |

Note 1: the Wi-Fi test only measured ack latency, not a separate send→receiver number; on localhost the two were always close to each other (within 0.3 ms), so the ack number is used as the closest available estimate for Wi-Fi receive latency too.

Note 2: bytes per message are a property of the protocol's framing, not the network path, so the localhost measurement applies unchanged over Wi-Fi.

- **Takeaway:** on localhost, WebSocket beats SSE on both latency (1.0 ms vs. 3.6 ms to ack) and bytes (162.5 B vs. 372.5 B sent), because an SSE send is a full HTTP request with headers, where a WebSocket frame is just the JSON plus a few bytes. Receiver-side bytes are close either way (201.5 vs. 211.0 B), since both are writing to a connection that's already open.
- **Wi-Fi vs. localhost:** both protocols got much slower over real Wi-Fi (1.0 ms → 41.1 ms for WS, 3.6 ms → 51.4 ms for SSE) — the wireless hop costs far more than either protocol's own overhead. WebSocket stayed faster, same as localhost, but the gap shrank from 3.5× to about 1.25×, since the Wi-Fi delay the two protocols share now dominates over either one's own overhead.
