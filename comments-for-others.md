# Comments for others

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
