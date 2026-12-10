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

## Performance metric: protocol comparison
- **What:** for the same messages, compare (a) latency from send to `ack`, (b) latency from send to the receiver getting it, and (c) real bytes on the wire per message, WebSocket vs SSE.
- **How:** `tests/perf/compare.js <host> <count>` registers two test accounts, then sends N chat messages one at a time over each protocol (same payload, same two accounts), timing each send→ack and send→receive gap. Bytes are counted as they actually appear on the wire: for WebSocket, the JSON payload plus the real frame header (RFC 6455 — client→server frames are masked, +4 bytes; our payload sizes need the 16-bit extended length field, +2 bytes); for SSE, the JSON plus the real HTTP request line and headers we send (`Host`, `Content-Type`, `Authorization`, `Content-Length`) on the way out, and the full `id: N\ndata: {...}` event framing on the way in — not just the JSON by itself.
- **Setup — localhost (sanity check):** both test accounts on the same machine as the server, one sender and one receiver, 20 messages per protocol, short fixed text payload.
- **Setup — real Wi-Fi:** TBD — server on one laptop, `compare.js <laptop-ip>:3000` run from a second device on the same Wi-Fi, same message count.

| Measurement | WebSocket (localhost) | HTTP + SSE (localhost) | WebSocket (Wi-Fi) | HTTP + SSE (Wi-Fi) |
|---|---|---|---|---|
| Send → ack, avg (ms) | 1.0 | 3.6 | TBD | TBD |
| Send → receiver, avg (ms) | 1.3 | 3.8 | TBD | TBD |
| Bytes per message, sender side | 162.5 | 372.5 | TBD | TBD |
| Bytes per message, receiver side | 201.5 | 211.0 | TBD | TBD |

- **Takeaway (localhost):** even on the same machine, WebSocket was noticeably faster (1.0 ms vs. 3.6 ms to ack, 1.3 ms vs. 3.8 ms to the receiver), because each SSE send is a full HTTP request/response instead of a write onto an already-open socket. Counting the real bytes on the wire (not just the JSON) makes the gap much clearer than our first pass did: WebSocket's sender-side cost (162.5 B) is less than half of SSE's (372.5 B), since every SSE POST repeats the full request line, `Host`, `Content-Type`, `Authorization` and `Content-Length` headers, while a WebSocket frame only adds a few bytes of masking/length overhead. Receiver-side bytes are closer (201.5 vs. 211.0 B) because both protocols are pushing data over a connection that's already open; the small SSE edge there is just its `id:`/`data:` line framing.
- **Takeaway (Wi-Fi):** TBD — expect both latencies to rise with the real wireless hop, and the relative gap between the protocols to persist or widen, since SSE's extra HTTP overhead now also has to cross a slower link.
