// network-conditions.js (Justin's metric): how distance from the Wi-Fi router
// changes delay, jitter and loss.
//
// The phones run the same test from the app (Settings -> Wi-Fi test) and give
// a CSV. This script does two things:
//
//   run      measure from THIS machine (e.g. a second laptop carried near / far
//            from the router) and append one line to docs/network-conditions.csv
//   summary  read a CSV (from the phones, this script, or both) and print a
//            near-vs-far table ready to paste into the PDF / README
//
// Usage (server must be running for "run"):
//   node tests/perf/network-conditions.js run <host:port> <near|far|very-far> [pings] [distance_m]
//   node tests/perf/network-conditions.js summary [file.csv]
// Examples:
//   node tests/perf/network-conditions.js run 192.168.1.20:3000 near 100 2
//   node tests/perf/network-conditions.js summary docs/network-conditions.csv
//
// Uses Node's built-in fetch and WebSocket (Node 22+), so no packages are needed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CSV_FILE = path.join(__dirname, '..', '..', 'docs', 'network-conditions.csv');
const CSV_HEAD = 'time,spot,distance_m,protocol,ping_avg_ms,ping_min_ms,ping_max_ms,ping_p95_ms,ping_jitter_ms,ping_loss_pct,msg_ack_avg_ms,msg_ack_p95_ms,msg_loss_pct,device';
const TEST_USER = 'net_test';
const TEST_PASSWORD = 'net-test-pass';
const PING_TIMEOUT_MS = 2000;
const ACK_TIMEOUT_MS = 5000;
const CHAT_COUNT = 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Builds an envelope in the AGENTS.md format.
function envelope(type, body, extra = {}) {
  return { v: 1, id: crypto.randomBytes(16).toString('hex'), type, to: null, groupId: null, body, ts: Date.now(), ...extra };
}

// Same maths as public/js/nettest.js, so phone and laptop numbers compare.
// In: array of ms values, null = lost. Out: { sent, received, lossPct, avg, min, max, p95, jitter }.
function summarize(samples) {
  const ok = samples.filter((x) => x !== null);
  const r = (x) => Math.round(x * 10) / 10;
  const sent = samples.length;
  const lossPct = sent ? r(((sent - ok.length) / sent) * 100) : 0;
  if (!ok.length) return { sent, received: 0, lossPct, avg: null, min: null, max: null, p95: null, jitter: null };
  const sorted = [...ok].sort((a, b) => a - b);
  let diff = 0;
  for (let i = 1; i < ok.length; i++) diff += Math.abs(ok[i] - ok[i - 1]);
  return {
    sent,
    received: ok.length,
    lossPct,
    avg: r(ok.reduce((a, b) => a + b, 0) / ok.length),
    min: r(sorted[0]),
    max: r(sorted[sorted.length - 1]),
    p95: r(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]),
    jitter: ok.length > 1 ? r(diff / (ok.length - 1)) : 0,
  };
}

// One HTTP round trip to GET /health. Out: ms, or null if it failed / took > 2 s.
async function pingOnce(host, i) {
  const start = performance.now();
  try {
    const res = await fetch(`http://${host}/health?nt=${i}`, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
    await res.text();
    return res.ok ? performance.now() - start : null;
  } catch {
    return null;
  }
}

// Opens a WebSocket and logs in as the test user (registering it the first time).
// Out: Promise of an authenticated WebSocket.
async function connectAsTestUser(host) {
  for (const type of ['register', 'login']) {
    const ws = new WebSocket(`ws://${host}/ws`);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('Cannot open ws://' + host + '/ws')); });
    ws.send(JSON.stringify(envelope(type, { username: TEST_USER, password: TEST_PASSWORD })));
    const reply = await new Promise((res) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'auth_ok' || msg.type === 'error') res(msg); // skip presence etc.
      };
    });
    if (reply.type === 'auth_ok') return ws;
    ws.close(); // register fails once the account exists: try login next
  }
  throw new Error('Could not log in as ' + TEST_USER);
}

// Sends chat messages to the test user itself over WebSocket, one at a time,
// and times each until its ack. Out: array of ms (null = no ack within 5 s).
async function timeChatAcks(host, label) {
  const ws = await connectAsTestUser(host);
  const waiting = new Map(); // message id -> resolve
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'ack' && waiting.has(msg.body.id)) waiting.get(msg.body.id)();
  };

  const times = [];
  for (let i = 1; i <= CHAT_COUNT; i++) {
    const env = envelope('chat', `Wi-Fi test #${i} (${label})`, { to: TEST_USER });
    const start = performance.now();
    times.push(await new Promise((resolve) => {
      const timer = setTimeout(() => { waiting.delete(env.id); resolve(null); }, ACK_TIMEOUT_MS);
      waiting.set(env.id, () => { clearTimeout(timer); waiting.delete(env.id); resolve(performance.now() - start); });
      ws.send(JSON.stringify(env));
    }));
    await sleep(100);
  }
  ws.close();
  return times;
}

// "run": measures from this machine and appends a CSV line.
async function run(host, label, count, distance) {
  console.log(`Pinging http://${host}/health ${count} times (spot: ${label})...`);
  const pings = [];
  for (let i = 0; i < count; i++) {
    pings.push(await pingOnce(host, i));
    await sleep(50);
  }
  console.log(`Sending ${CHAT_COUNT} chat messages over WebSocket and timing their acks...`);
  const acks = await timeChatAcks(host, label);

  const ping = summarize(pings);
  const chat = summarize(acks);
  console.log('HTTP ping (ms):', ping);
  console.log('Chat ack over WS (ms):', chat);

  const line = [
    new Date().toISOString(), label, distance ?? '', 'ws',
    ping.avg, ping.min, ping.max, ping.p95, ping.jitter, ping.lossPct,
    chat.avg, chat.p95, chat.lossPct, `"${os.hostname()} (${os.platform()})"`,
  ].join(',');
  fs.mkdirSync(path.dirname(CSV_FILE), { recursive: true });
  if (!fs.existsSync(CSV_FILE)) fs.writeFileSync(CSV_FILE, CSV_HEAD + '\n');
  fs.appendFileSync(CSV_FILE, line + '\n');
  console.log('Saved to', path.relative(process.cwd(), CSV_FILE));
}

// Splits one CSV line into fields (handles "quoted, text").
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

// "summary": averages every run per spot and prints a Markdown table.
function summary(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('time,'));
  if (!lines.length) {
    console.log('No results in', file);
    return;
  }
  const head = CSV_HEAD.split(',');
  const groups = new Map(); // spot -> rows
  for (const line of lines) {
    const f = parseCsvLine(line);
    const row = Object.fromEntries(head.map((h, i) => [h, f[i]]));
    if (!groups.has(row.spot)) groups.set(row.spot, []);
    groups.get(row.spot).push(row);
  }

  // Average of a numeric column over rows that have it. Out: string or '-'.
  const avg = (rows, col) => {
    const nums = rows.map((r) => r[col]).filter((x) => x !== '' && x != null).map(Number).filter((x) => !Number.isNaN(x));
    return nums.length ? String(Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10) : '-';
  };

  const order = ['near', 'far', 'very-far'];
  const spots = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99);

  console.log('| Spot | Runs | Distance (m) | Ping avg | Ping p95 | Jitter | Ping loss | Msg ack avg | Msg ack p95 | Msg loss |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const spot of spots) {
    const rows = groups.get(spot);
    console.log(`| ${spot} | ${rows.length} | ${avg(rows, 'distance_m')} | ${avg(rows, 'ping_avg_ms')} ms | ${avg(rows, 'ping_p95_ms')} ms | ${avg(rows, 'ping_jitter_ms')} ms | ${avg(rows, 'ping_loss_pct')}% | ${avg(rows, 'msg_ack_avg_ms')} ms | ${avg(rows, 'msg_ack_p95_ms')} ms | ${avg(rows, 'msg_loss_pct')}% |`);
  }
}

async function main() {
  const [mode, a, b, c, d] = process.argv.slice(2);
  if (mode === 'run' && a && b) return run(a, b, Number(c) || 50, d);
  if (mode === 'summary') return summary(a || CSV_FILE);
  console.log('Usage:\n  node tests/perf/network-conditions.js run <host:port> <near|far|very-far> [pings] [distance_m]\n  node tests/perf/network-conditions.js summary [file.csv]');
}

main().catch((err) => {
  console.error('Network test failed:', err.message);
  process.exitCode = 1;
});
