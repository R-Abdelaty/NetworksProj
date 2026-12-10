// latency.js (Ramy): WebSocket latency. lat_a sends N messages to lat_b, one at a time,
// timing send -> ack and send -> receiver. Both run in one process, so one clock.
// Run: node tests/perf/latency.js [host:port] [count]   (Node 22+, server running)

const crypto = require('crypto');

const HOST = process.argv[2] || 'localhost:3000';
const COUNT = Number(process.argv[3]) || 100;
const PASSWORD = 'latency-test';

function envelope(type, body, extra = {}) {
  return { v: 1, id: crypto.randomBytes(16).toString('hex'), type, to: null, groupId: null, body, ts: Date.now(), ...extra };
}

// Opens an authenticated socket: tries register, then login.
async function connectAs(username) {
  for (const type of ['register', 'login']) {
    const ws = new WebSocket('ws://' + HOST + '/ws');
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.send(JSON.stringify(envelope(type, { username, password: PASSWORD })));
    // Skip frames (e.g. presence) until auth_ok or error.
    const reply = await new Promise((res) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'auth_ok' || msg.type === 'error') res(msg);
      };
      ws.onclose = () => res({ type: 'error' });
    });
    ws.onclose = null;
    if (reply.type === 'auth_ok') return ws;
    ws.close(); // user exists: try login
  }
  throw new Error('Could not log in as ' + username);
}

// { avg, min, max, p95 } in ms, 1 decimal.
function summarize(list) {
  const sorted = [...list].sort((a, b) => a - b);
  const r = (x) => Math.round(x * 10) / 10;
  return {
    avg: r(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    min: r(sorted[0]),
    max: r(sorted[sorted.length - 1]),
    p95: r(sorted[Math.floor(sorted.length * 0.95)]),
  };
}

async function main() {
  const a = await connectAs('lat_a');
  const b = await connectAs('lat_b');

  const ackTimes = [];
  const oneWayTimes = [];
  const waiting = new Map(); // id -> { start, acked, received, done }

  // Records the ack or delivery time; resolves once both are in.
  function finish(id, part) {
    const w = waiting.get(id);
    if (!w || w[part] !== null) return; // unknown or duplicate
    w[part] = performance.now() - w.start;
    if (w.acked !== null && w.received !== null) {
      ackTimes.push(w.acked);
      oneWayTimes.push(w.received);
      waiting.delete(id);
      w.done();
    }
  }

  a.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'ack') finish(msg.body.id, 'acked');
  };
  b.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'chat' && msg.from === 'lat_a') finish(msg.id, 'received');
  };

  for (let i = 0; i < COUNT; i++) {
    const env = envelope('chat', 'latency test ' + i, { to: 'lat_b' });
    await new Promise((done) => {
      waiting.set(env.id, { start: performance.now(), acked: null, received: null, done });
      a.send(JSON.stringify(env));
    });
  }

  console.log('Messages:', COUNT, 'over WebSocket to', HOST);
  console.log('Ack round trip (ms):', summarize(ackTimes));
  console.log('Sender -> receiver (ms):', summarize(oneWayTimes));
  a.close();
  b.close();
}

main().catch((err) => {
  console.error('Latency test failed:', err.message);
  process.exitCode = 1;
});
