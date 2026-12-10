// latency.js (Ramy's metric): average message latency over Protocol A (WebSocket).
//
// Two test users connect. "lat_a" sends N messages to "lat_b", one at a time.
// For each message we record:
//   * ack round trip: lat_a sends -> server saves -> ack back to lat_a
//   * one-way:        lat_a sends -> server forwards -> lat_b receives
// Both clients run in this one process, so they share a clock and the
// one-way time is exact (no clock sync between devices needed).
//
// Run (server must be running):  node tests/perf/latency.js [host] [count]
//   e.g. node tests/perf/latency.js 192.168.1.20:3000 200
// Run it from a second laptop on the Wi-Fi to include the wireless hop.
// Uses Node's built-in WebSocket (Node 22+), so no packages are needed.

const HOST = process.argv[2] || 'localhost:3000';
const COUNT = Number(process.argv[3]) || 100;
const PASSWORD = 'latency-test';

// Makes a random id like the browser client does.
function makeId() {
  return require('crypto').randomBytes(16).toString('hex');
}

// Builds an envelope in the AGENTS.md format.
function envelope(type, body, extra = {}) {
  return { v: 1, id: makeId(), type, to: null, groupId: null, body, ts: Date.now(), ...extra };
}

// Connects and logs in (registering first if the account doesn't exist).
// In: username. Out: Promise of an open, authenticated WebSocket.
async function connectAs(username) {
  for (const type of ['register', 'login']) {
    const ws = new WebSocket('ws://' + HOST + '/ws');
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.send(JSON.stringify(envelope(type, { username, password: PASSWORD })));
    // Wait for the login answer. Other frames (e.g. presence) can arrive
    // first, so skip anything that isn't auth_ok or error.
    const reply = await new Promise((res) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'auth_ok' || msg.type === 'error') res(msg);
      };
      ws.onclose = () => res({ type: 'error' }); // server hung up instead of answering
    });
    ws.onclose = null;
    if (reply.type === 'auth_ok') return ws;
    ws.close(); // register failed because the user exists: try login next
  }
  throw new Error('Could not log in as ' + username);
}

// In: array of numbers. Out: { avg, min, max, p95 } rounded to 0.1 ms.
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

  // Marks one half (ack or delivery) of a message as finished.
  function finish(id, part) {
    const w = waiting.get(id);
    if (!w || w[part] !== null) return; // unknown or already counted (duplicate)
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
