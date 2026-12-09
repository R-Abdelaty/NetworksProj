// scalability.js (Hemida's metric): how latency and throughput change with
// the number of clients connected at the same time (1, 2, 4, 8 by default).
//
// For each client count N:
//   * N test users (scale_1 ... scale_N) log in over WebSocket.
//   * They are arranged in a ring: client i sends to client i+1 (the last one
//     sends to the first; with N = 1 the client sends to itself).
//   * All N clients send at the same time. Each sends its next message as soon
//     as the previous one is acked ("closed loop"), so the server is kept busy.
//   * We record each ack round trip, the total time, and check every message
//     arrived exactly once at its receiver (no loss, no duplicates).
// Throughput = messages acked / seconds taken, for the whole server.
//
// Run (server must be running):
//   node tests/perf/scalability.js [host] [messagesPerClient] [counts]
//   e.g. node tests/perf/scalability.js 192.168.1.20:3000 100 1,2,4,8
// Uses Node's built-in WebSocket (Node 22+), so no packages are needed.

const crypto = require('crypto');

const HOST = process.argv[2] || 'localhost:3000';
const PER_CLIENT = Number(process.argv[3]) || 100;
const COUNTS = (process.argv[4] || '1,2,4,8').split(',').map(Number);
const PASSWORD = 'scale-test';

// Builds an envelope in the AGENTS.md format.
function envelope(type, body, extra = {}) {
  return { v: 1, id: crypto.randomUUID(), type, to: null, groupId: null, body, ts: Date.now(), ...extra };
}

// Connects and logs in, registering first if the account doesn't exist yet.
// In: username. Out: Promise of an open, logged-in WebSocket.
async function connectAs(username) {
  for (const type of ['register', 'login']) {
    const ws = new WebSocket('ws://' + HOST + '/ws');
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('Cannot reach ' + HOST)); });
    ws.send(JSON.stringify(envelope(type, { username, password: PASSWORD })));
    // Skip presence and anything else until the login answer arrives
    const reply = await new Promise((res) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'auth_ok' || msg.type === 'error') res(msg);
      };
      ws.onclose = () => res({ type: 'error' });
    });
    ws.onclose = null;
    if (reply.type === 'auth_ok') return ws;
    ws.close(); // register failed because the user exists: try login
  }
  throw new Error('Could not log in as ' + username);
}

// In: list of numbers. Out: { avg, p95, max } rounded to 0.1 ms.
function summarize(list) {
  const sorted = [...list].sort((a, b) => a - b);
  const r = (x) => Math.round(x * 10) / 10;
  return {
    avg: r(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    p95: r(sorted[Math.floor(sorted.length * 0.95)]),
    max: r(sorted[sorted.length - 1]),
  };
}

// Runs one round with N clients. Out: one result row.
async function runRound(n) {
  const names = Array.from({ length: n }, (_, i) => 'scale_' + (i + 1));
  const sockets = await Promise.all(names.map(connectAs));

  const ackTimes = [];
  const sentIds = new Set();
  const receivedCount = new Map(); // id -> how many times a receiver got it

  // Count every chat a client receives from the ring (ignore our own echoes).
  sockets.forEach((ws, i) => {
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'chat' && msg.to === names[i] && sentIds.has(msg.id)) {
        receivedCount.set(msg.id, (receivedCount.get(msg.id) || 0) + 1);
      }
      if (msg.type === 'ack' && ws.waiting && ws.waiting.id === msg.body.id) {
        ws.waiting.done();
      }
    };
  });

  // One client: send PER_CLIENT messages, each after the previous ack.
  async function clientLoop(ws, i) {
    const to = names[(i + 1) % n];
    for (let k = 0; k < PER_CLIENT; k++) {
      const env = envelope('chat', `scale test ${n}/${i}/${k}`, { to });
      sentIds.add(env.id);
      const start = performance.now();
      await new Promise((done) => {
        ws.waiting = { id: env.id, done };
        ws.send(JSON.stringify(env));
      });
      ackTimes.push(performance.now() - start);
    }
  }

  const t0 = performance.now();
  await Promise.all(sockets.map(clientLoop));
  const seconds = (performance.now() - t0) / 1000;

  await new Promise((r) => setTimeout(r, 300)); // let the last deliveries arrive
  sockets.forEach((ws) => ws.close());

  const lost = [...sentIds].filter((id) => !receivedCount.has(id)).length;
  const dupes = [...receivedCount.values()].filter((c) => c > 1).length;
  const lat = summarize(ackTimes);
  return {
    clients: n,
    messages: ackTimes.length,
    'avg ms': lat.avg,
    'p95 ms': lat.p95,
    'max ms': lat.max,
    'msgs/s': Math.round(ackTimes.length / seconds),
    lost,
    duplicates: dupes,
  };
}

async function main() {
  console.log(`Scalability over WebSocket to ${HOST}, ${PER_CLIENT} messages per client\n`);
  const rows = [];
  for (const n of COUNTS) {
    rows.push(await runRound(n));
    await new Promise((r) => setTimeout(r, 500)); // let presence settle between rounds
  }
  console.table(rows);
}

main().catch((err) => {
  console.error('Scalability test failed:', err.message);
  process.exitCode = 1;
});
