// reliability-test.mjs: checks reliability.js without a browser or server.
// A fake transport plays the server, and can go offline or "lose" an ack.
// Run with: node tests/reliability-test.mjs

import { createReliability } from '../public/js/reliability.js';

let failed = 0;
// Prints PASS or FAIL for one check.
function check(name, ok) {
  console.log(ok ? 'PASS' : 'FAIL', '-', name);
  if (!ok) failed++;
}

// Lets pending promise callbacks (.then/.finally) run before we check.
const settle = () => new Promise((r) => setTimeout(r, 0));

// A stand-in for localStorage, kept in a Map.
function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
}

// A stand-in for transport-ws/sse. It acts like a server with
// INSERT OR IGNORE: each id is stored once and acked with the same seq.
function fakeTransport() {
  const stored = new Map(); // id -> seq
  let seq = 0;
  let msgFn = () => {}, statusFn = () => {};
  const t = {
    online: false,
    loseNextAck: false,
    sends: 0,               // how many times send() was called
    send(env) {
      t.sends++;
      if (!t.online) return Promise.reject(new Error('offline'));
      if (!stored.has(env.id)) stored.set(env.id, ++seq);
      if (t.loseNextAck) {
        t.loseNextAck = false;
        return Promise.reject(new Error('offline')); // saved, but the ack never came back
      }
      return Promise.resolve({ type: 'ack', body: { id: env.id, seq: stored.get(env.id), serverTs: 1 } });
    },
    onMessage: (fn) => { msgFn = fn; },
    onStatus: (fn) => { statusFn = fn; },
    setOnline(on) { t.online = on; statusFn(on ? 'online' : 'offline'); },
    push: (env) => msgFn(env),
    storedCount: () => stored.size,
  };
  return t;
}

const storage = fakeStorage();
const t = fakeTransport();
const rel = createReliability({ username: 'ramy', storage, retryMs: 60000 });
const shown = [];
const acked = [];
rel.onMessage((env) => shown.push(env));
rel.onAck((a) => acked.push(a));
rel.attach(t);

// --- sending while offline keeps the message ---
const m1 = rel.createMessage({ to: 'justin', body: 'sent while offline' });
await settle();
check('message gets an id', typeof m1.id === 'string' && m1.id.length === 32);
check('offline message stays in the outbox', rel.pending().length === 1);
check('outbox is saved to storage', JSON.parse(storage.getItem('outbox:ramy')).length === 1);

// --- coming online sends it ---
t.setOnline(true);
await settle();
check('going online flushes the outbox', rel.pending().length === 0);
check('ack reported to the UI', acked.length === 1 && acked[0].id === m1.id);

check('latency recorded for the acked send', rel.getStats().count === 1);

// --- lost ack: retry uses the same id, server stores it once ---
t.loseNextAck = true;
const m2 = rel.createMessage({ to: 'justin', body: 'ack gets lost' });
await settle();
check('lost ack keeps message in the outbox', rel.pending().length === 1);
rel.flush();
await settle();
check('retry clears the outbox', rel.pending().length === 0);
check('server stored it only once', t.storedCount() === 2);

// --- receiving: dedup and lastSeq ---
const incoming = { v: 1, id: 'x1', type: 'chat', from: 'justin', to: 'ramy', groupId: null, body: 'hi', ts: 1, seq: 7, serverTs: 1 };
t.push(incoming);
t.push({ ...incoming });  // same message again (e.g. live push + sync)
check('duplicate incoming message shown once', shown.filter((e) => e.id === 'x1').length === 1);
check('lastSeq follows the highest seq', rel.getLastSeq() === 7);
check('sync asks for everything after lastSeq', rel.syncEnvelope().body.sinceSeq === 7);

t.push({ v: 1, id: 'p1', type: 'presence', body: { username: 'justin', online: true }, ts: 1 });
check('non-chat messages pass straight through', shown.some((e) => e.type === 'presence'));

// --- our own message coming back is not shown twice ---
t.push({ ...m2, seq: 9, serverTs: 1 });
check('own message echoed back is not shown again', !shown.some((e) => e.id === m2.id));

// --- outbox survives a page reload ---
t.setOnline(false);
const m3 = rel.createMessage({ groupId: 'g1', body: 'written before reload' });
await settle();
rel.detach();
const afterReload = createReliability({ username: 'ramy', storage, retryMs: 60000 });
check('outbox survives a reload', afterReload.pending().some((e) => e.id === m3.id));
const t2 = fakeTransport();
afterReload.attach(t2);
t2.setOnline(true);
await settle();
check('reloaded outbox is sent on connect', afterReload.pending().length === 0);
afterReload.detach();

// --- a refused message is dropped from the outbox and never retried ---
const refusedStorage = fakeStorage();
const relR = createReliability({ username: 'ramy', storage: refusedStorage, retryMs: 60000 });
const tR = fakeTransport();
relR.attach(tR);
const bad = relR.createMessage({ to: 'nobody', body: 'to a user who does not exist' });
await settle();
relR.discard(bad.id);
check('discard removes the message from the outbox', relR.pending().length === 0);
check('discard is saved to storage', JSON.parse(refusedStorage.getItem('outbox:ramy')).length === 0);
const sendsBefore = tR.sends;
tR.setOnline(true);
await settle();
check('discarded message is not re-sent on connect', tR.sends === sendsBefore);
relR.detach();

console.log(failed === 0 ? '\nAll checks passed' : '\n' + failed + ' check(s) failed');
process.exitCode = failed === 0 ? 0 : 1;
