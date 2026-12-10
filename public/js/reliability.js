// reliability.js: the client half of "no loss, no duplication, offline sync".
// It sits between the UI (app.js) and a transport (WS or SSE):
//
//   * Outbox: every message we send is first saved in localStorage. It stays
//     there until the server's ack arrives, so a lost connection, a lost ack
//     or even closing the page can't lose it. Retries reuse the SAME id, and
//     the server ignores ids it already stored.
//   * Dedup: we remember every message id we've shown. If the same message
//     arrives twice (live push + sync, or a retry), the second copy is dropped.
//   * lastSeq: the highest seq we've received. On reconnect the client asks
//     the server for "everything after lastSeq" (the sync message).
//
// lastSeq and the seen ids live in memory only. After a page reload they start
// empty, so the first sync asks for everything (sinceSeq 0) and the server
// sends the full history. That is how history shows up on a new device too.

// Makes a random unique id (crypto.randomUUID() needs https, which a phone
// on http://<laptop-ip>:3000 doesn't have, so we build one from random bytes).
function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Creates the reliability layer for one logged-in user.
// In:
//   username  the logged-in user (the outbox is stored per user)
//   storage   where the outbox is kept; defaults to localStorage (tests pass a fake)
//   retryMs   how often to retry unacked messages while online (default 5 s)
// Out: an object with the functions listed at the bottom.
export function createReliability({ username, storage = globalThis.localStorage, retryMs = 5000 }) {
  const OUTBOX_KEY = 'outbox:' + username;

  let transport = null;       // the WS or SSE transport we're attached to
  let online = false;         // last status reported by the transport
  let lastSeq = 0;            // highest seq received so far
  let timer = null;           // the retry timer
  const seen = new Set();     // ids already shown (or created by us)
  const inFlight = new Set(); // ids sent and still waiting for an answer
  const messageListeners = [];
  const ackListeners = [];

  // --- outbox kept in storage ------------------------------------------------

  // Reads the outbox. Out: array of envelopes, oldest first.
  function loadOutbox() {
    try {
      return JSON.parse(storage.getItem(OUTBOX_KEY)) || [];
    } catch {
      return []; // storage blocked or corrupted: start empty rather than crash
    }
  }

  // Writes the outbox back. In: array of envelopes.
  function saveOutbox(list) {
    try {
      storage.setItem(OUTBOX_KEY, JSON.stringify(list));
    } catch {
      // storage full or blocked: the message still lives in memory until sent
    }
  }

  let outbox = loadOutbox();
  outbox.forEach((env) => seen.add(env.id)); // our own pending messages count as shown

  // --- sending ---------------------------------------------------------------

  // Builds a new chat message and puts it in the outbox, then tries to send it.
  // In: { to, groupId, body }  (set "to" for a DM or "groupId" for a group)
  // Out: the envelope, so the UI can show it right away as "sending".
  function createMessage({ to = null, groupId = null, body }) {
    const env = {
      v: 1,
      id: makeId(),       // made ONCE here; every retry reuses it
      type: 'chat',
      from: username,     // the server overwrites this from the token anyway
      to,
      groupId,
      body,
      ts: Date.now(),
    };
    seen.add(env.id);
    outbox.push(env);
    saveOutbox(outbox);
    trySend(env);
    return env;
  }

  // Sends one outbox message if we're online and it isn't already on its way.
  // If it fails (offline, connection dropped) it simply stays in the outbox.
  function trySend(env) {
    if (!transport || !online || inFlight.has(env.id)) return;
    inFlight.add(env.id);
    const start = performance.now(); // for the latency metric
    transport.send(env)
      .then((ack) => {
        recordLatency(performance.now() - start);
        handleAck(ack);
      })
      .catch(() => { /* still in the outbox; the next flush retries it */ })
      .finally(() => inFlight.delete(env.id));
  }

  // Re-sends everything still in the outbox, in the order it was written.
  function flush() {
    outbox.forEach(trySend);
  }

  // The server stored a message: remove it from the outbox and tell the UI.
  // In: ack envelope, body = { id, seq, serverTs }.
  function handleAck(ack) {
    const id = ack?.body?.id;
    if (!id) return;
    outbox = outbox.filter((env) => env.id !== id);
    saveOutbox(outbox);
    ackListeners.forEach((fn) => fn(ack.body));
  }

  // The server refused a message for good (error UNKNOWN_USER / NOT_MEMBER /
  // BAD_FORMAT with the message's id). It will never be acked, so retrying it
  // is pointless: remove it from the outbox. The id stays in `seen`, so the
  // message is still never shown twice. No ack listener is called: the UI
  // already marks it "Not sent". In: the refused message's id.
  function discard(id) {
    if (!id) return;
    outbox = outbox.filter((env) => env.id !== id);
    saveOutbox(outbox);
  }

  // --- latency metric --------------------------------------------------------
  // Ack round-trip time: from handing the message to the transport until the
  // server's ack comes back. That covers phone -> Wi-Fi -> server -> save in
  // SQLite -> back. Sender -> receiver latency is about half of the round trip
  // plus the server's forwarding time, so this is a close, measurable stand-in
  // that needs no clock sync between two phones.

  const latencies = []; // last 500 round-trip times in ms

  function recordLatency(ms) {
    latencies.push(ms);
    if (latencies.length > 500) latencies.shift();
  }

  // Out: { count, avgMs, minMs, maxMs } over the recorded sends.
  function getStats() {
    if (!latencies.length) return { count: 0, avgMs: 0, minMs: 0, maxMs: 0 };
    const sum = latencies.reduce((a, b) => a + b, 0);
    return {
      count: latencies.length,
      avgMs: Math.round((sum / latencies.length) * 10) / 10,
      minMs: Math.round(Math.min(...latencies) * 10) / 10,
      maxMs: Math.round(Math.max(...latencies) * 10) / 10,
    };
  }

  // --- receiving -------------------------------------------------------------

  // Every message from the transport comes through here first.
  // Chat messages are checked for duplicates and update lastSeq;
  // other types (presence, group_info, error) go straight to the UI.
  function handleIncoming(env) {
    if (env.type === 'ack') return handleAck(env); // in case a transport passes acks on
    if (env.type === 'chat') {
      if (typeof env.seq === 'number' && env.seq > lastSeq) lastSeq = env.seq;
      if (seen.has(env.id)) {
        // Already shown. If it's our own message coming back (from sync on
        // another device, or the server echoing it), it proves the server
        // stored it, so it can leave the outbox too.
        if (outbox.some((o) => o.id === env.id)) {
          handleAck({ body: { id: env.id, seq: env.seq, serverTs: env.serverTs } });
        }
        return;
      }
      seen.add(env.id);
    }
    messageListeners.forEach((fn) => fn(env));
  }

  // --- connecting to a transport ---------------------------------------------

  // Hooks this layer onto a transport made by createTransport().
  // When the transport comes online we re-send the outbox, and while online
  // we retry every retryMs in case a send failed without the connection dropping.
  function attach(t) {
    transport = t;
    transport.onMessage(handleIncoming);
    transport.onStatus((status) => {
      online = status === 'online';
      if (online) flush();
    });
    clearInterval(timer);
    timer = setInterval(() => { if (online && outbox.length) flush(); }, retryMs);
  }

  // Stops the retry timer (e.g. on logout or when switching WS <-> SSE).
  function detach() {
    clearInterval(timer);
    timer = null;
    transport = null;
    online = false;
  }

  // The sync request to send right after authenticating:
  // "send me everything after the last seq I have".
  function syncEnvelope() {
    return {
      v: 1, id: makeId(), type: 'sync',
      to: null, groupId: null,
      body: { sinceSeq: lastSeq },
      ts: Date.now(),
    };
  }

  return {
    createMessage,          // ({to, groupId, body}) -> envelope
    attach,                 // (transport)
    detach,                 // ()
    flush,                  // () re-send the outbox now
    discard,                // (id) drop a message the server refused for good
    handleIncoming,         // (envelope) exposed for tests
    syncEnvelope,           // () -> sync envelope
    getLastSeq: () => lastSeq,
    getStats,               // () -> { count, avgMs, minMs, maxMs } ack round-trip times
    pending: () => outbox.slice(),          // messages still waiting for an ack
    onMessage: (fn) => messageListeners.push(fn), // new, de-duplicated messages
    onAck: (fn) => ackListeners.push(fn),         // ({id, seq, serverTs}) a message was stored
  };
}
