// reliability.js: client side of "no loss, no duplicates, offline sync".
// - Outbox: each sent message waits in localStorage until its ack. Retries reuse the same id.
// - Dedup: ids already shown are dropped.
// - lastSeq: highest seq received; the transport sends it in `sync` on reconnect.

// Random 128-bit hex id (crypto.randomUUID needs https, which the phones don't have).
function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Creates the reliability layer for one user.
// storage: defaults to localStorage (tests pass a fake). retryMs: resend interval while online.
export function createReliability({ username, storage = globalThis.localStorage, retryMs = 5000 }) {
  const OUTBOX_KEY = 'outbox:' + username;

  let transport = null;
  let online = false;
  let lastSeq = 0;
  let timer = null;
  const seen = new Set();     // ids already shown or created here
  const inFlight = new Set(); // ids sent, waiting for an answer
  const latencies = [];       // last 500 ack round trips (ms)
  const messageListeners = [];
  const ackListeners = [];

  function loadOutbox() {
    try {
      return JSON.parse(storage.getItem(OUTBOX_KEY)) || [];
    } catch {
      return []; // storage blocked or corrupted
    }
  }

  function saveOutbox() {
    try {
      storage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
    } catch {
      // storage full: message still lives in memory
    }
  }

  let outbox = loadOutbox();
  outbox.forEach((env) => seen.add(env.id));

  // Removes one message from the outbox.
  function removeFromOutbox(id) {
    outbox = outbox.filter((env) => env.id !== id);
    saveOutbox();
  }

  // Builds a chat message (set `to` for a DM or `groupId` for a group), queues it and sends it.
  // Returns the envelope so the UI can show it as "sending".
  function createMessage({ to = null, groupId = null, body }) {
    const env = { v: 1, id: makeId(), type: 'chat', from: username, to, groupId, body, ts: Date.now() };
    seen.add(env.id);
    outbox.push(env);
    saveOutbox();
    trySend(env);
    return env;
  }

  // Sends one message if online and not already in flight. On failure it stays in the outbox.
  function trySend(env) {
    if (!transport || !online || inFlight.has(env.id)) return;
    inFlight.add(env.id);
    const start = performance.now();
    transport.send(env)
      .then((ack) => {
        latencies.push(performance.now() - start);
        if (latencies.length > 500) latencies.shift();
        handleAck(ack);
      })
      .catch(() => {}) // retried on the next flush
      .finally(() => inFlight.delete(env.id));
  }

  // Resends the whole outbox, oldest first.
  function flush() {
    outbox.forEach(trySend);
  }

  // Server stored the message: drop it from the outbox and tell the UI.
  function handleAck(ack) {
    const id = ack?.body?.id;
    if (!id) return;
    removeFromOutbox(id);
    ackListeners.forEach((fn) => fn(ack.body));
  }

  // Server refused the message for good (UNKNOWN_USER, NOT_MEMBER, BAD_FORMAT): stop retrying it.
  function discard(id) {
    if (id) removeFromOutbox(id);
  }

  // Ack round-trip stats: { count, avgMs, minMs, maxMs }.
  function getStats() {
    if (!latencies.length) return { count: 0, avgMs: 0, minMs: 0, maxMs: 0 };
    const r = (x) => Math.round(x * 10) / 10;
    return {
      count: latencies.length,
      avgMs: r(latencies.reduce((a, b) => a + b, 0) / latencies.length),
      minMs: r(Math.min(...latencies)),
      maxMs: r(Math.max(...latencies)),
    };
  }

  // Every incoming envelope passes here. Chats update lastSeq and are deduped;
  // other types (presence, group_info, error) go straight to the UI.
  function handleIncoming(env) {
    if (env.type === 'ack') return handleAck(env);
    if (env.type === 'chat') {
      if (typeof env.seq === 'number' && env.seq > lastSeq) lastSeq = env.seq;
      if (seen.has(env.id)) {
        // Our own message echoed back proves it was stored, so treat it as an ack.
        if (outbox.some((o) => o.id === env.id)) {
          handleAck({ body: { id: env.id, seq: env.seq, serverTs: env.serverTs } });
        }
        return;
      }
      seen.add(env.id);
    }
    messageListeners.forEach((fn) => fn(env));
  }

  // Hooks onto a transport: flush when it comes online, and retry every retryMs.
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

  // Unhooks from the transport (logout or WS <-> SSE switch).
  function detach() {
    clearInterval(timer);
    timer = null;
    transport = null;
    online = false;
  }

  return {
    createMessage, attach, detach, flush, discard, handleIncoming, getStats,
    getLastSeq: () => lastSeq,
    pending: () => outbox.slice(),
    onMessage: (fn) => messageListeners.push(fn),
    onAck: (fn) => ackListeners.push(fn),
  };
}
