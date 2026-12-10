// tests/perf/compare.js
//
// Performance metric: Protocol Comparison (WebSocket vs HTTP+SSE).
//
// What this does:
//   1. Registers (or logs in) two test users: "perf_sender" and "perf_receiver".
//   2. Over WebSocket: sender sends N chat messages to the receiver.
//      - "ack latency"     = time from sending a message to getting its ack back.
//      - "receive latency" = time from sending to the receiver actually getting it.
//      - bytes sent/received are measured from the raw JSON on the wire.
//   3. Over HTTP+SSE: same thing, but sending = POST /api/messages,
//      receiving = reading the open GET /api/stream connection.
//      (Both the sender and the receiver keep a stream open, because the
//      server sends the "ack" for a POST back through the sender's own
//      stream — see server/protocols/sse.js.)
//   4. Prints an average for each, and a markdown table you can paste
//      straight into docs/sheta-section.md in place of the TBD values.
//
// How to run:
//   1. Make sure the server is running in another terminal: npm start
//   2. In a second terminal, from the project folder, run:
//        node tests/perf/compare.js

const crypto = require('crypto');
const { WebSocket } = require('ws');

const CONFIG = {
  baseUrl: 'http://localhost:3000',
  wsUrl: 'ws://localhost:3000/ws',
  messageCount: 20,
  perMessageTimeoutMs: 5000,
};

function makeId() {
  return crypto.randomUUID();
}

// NOTE: for a "chat" message, body must be a plain string (the text itself),
// per hub.js's handleChat. Other message types (register/login/auth/sync)
// take an object body.
function envelope(type, from, to, body) {
  return {
    v: 1,
    id: makeId(),
    type,
    from: from || null,
    to: to || null,
    groupId: null,
    body,
    ts: Date.now(),
  };
}

async function registerOrLogin(username, password) {
  const base = CONFIG.baseUrl;
  let res = await fetch(base + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope('register', null, null, { username, password })),
  });
  let data = await res.json();
  if (data.type === 'auth_ok') return data.body;

  // already registered: log in instead
  res = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope('login', null, null, { username, password })),
  });
  data = await res.json();
  if (data.type !== 'auth_ok') {
    throw new Error('Could not register or log in as ' + username + ': ' + JSON.stringify(data));
  }
  return data.body; // { token, username }
}

function mean(nums) {
  if (nums.length === 0) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function fmt(n) {
  return n == null ? 'N/A (no data yet)' : n.toFixed(1);
}

// ---------- WebSocket protocol test ----------

function wsConnectAndAuth(token) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(CONFIG.wsUrl);
    function onMsg(raw) {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'auth_ok') {
        socket.off('message', onMsg);
        resolve({ socket, token: msg.body.token, username: msg.body.username });
      } else if (msg.type === 'error') {
        socket.off('message', onMsg);
        reject(new Error('WS auth failed: ' + msg.body.message));
      }
    }
    socket.on('open', () => {
      socket.send(JSON.stringify(envelope('auth', null, null, { token })));
    });
    socket.on('message', onMsg);
    socket.on('error', reject);
  });
}

async function runWsTest(senderCreds, receiverCreds) {
  const sender = await wsConnectAndAuth(senderCreds.token);
  const receiver = await wsConnectAndAuth(receiverCreds.token);

  const receiveTimes = new Map(); // message id -> time received
  const receivedBytes = [];
  const errors = [];
  receiver.socket.on('message', (raw) => {
    const str = raw.toString();
    receivedBytes.push(Buffer.byteLength(str));
    let msg;
    try { msg = JSON.parse(str); } catch { return; }
    if (msg.type === 'chat') receiveTimes.set(msg.id, Date.now());
  });

  const ackLatencies = [];
  const receiveLatencies = [];
  const sentBytes = [];

  for (let i = 0; i < CONFIG.messageCount; i++) {
    const env = envelope('chat', null, receiverCreds.username, 'perf test #' + i);
    const raw = JSON.stringify(env);
    sentBytes.push(Buffer.byteLength(raw));

    const sentAt = Date.now();
    const ackPromise = new Promise((resolve) => {
      const onMsg = (rawReply) => {
        let msg;
        try { msg = JSON.parse(rawReply.toString()); } catch { return; }
        if (msg.type === 'ack' && msg.body && msg.body.id === env.id) {
          sender.socket.off('message', onMsg);
          resolve(Date.now());
        } else if (msg.type === 'error' && msg.body && msg.body.id === env.id) {
          sender.socket.off('message', onMsg);
          errors.push(msg.body.message);
          resolve(null);
        }
      };
      sender.socket.on('message', onMsg);
      setTimeout(() => { sender.socket.off('message', onMsg); resolve(null); }, CONFIG.perMessageTimeoutMs);
    });

    sender.socket.send(raw);
    const ackAt = await ackPromise;
    if (ackAt) ackLatencies.push(ackAt - sentAt);

    // give the receiver a brief moment to have gotten it, then check
    await new Promise((r) => setTimeout(r, 150));
    if (receiveTimes.has(env.id)) {
      receiveLatencies.push(receiveTimes.get(env.id) - sentAt);
    }
  }

  sender.socket.close();
  receiver.socket.close();

  if (errors.length) console.log('  (WS server errors seen: ' + errors[0] + ', x' + errors.length + ')');

  return {
    ackLatencyAvgMs: mean(ackLatencies),
    receiveLatencyAvgMs: mean(receiveLatencies),
    bytesSentAvg: mean(sentBytes),
    bytesReceivedAvg: mean(receivedBytes),
  };
}

// ---------- HTTP + SSE protocol test ----------

async function openSseStream(token) {
  const res = await fetch(CONFIG.baseUrl + '/api/stream?token=' + encodeURIComponent(token));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const receiveTimes = new Map();
  const receivedBytes = [];
  let buffer = '';

  (async function pump() {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = rawEvent.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const json = dataLine.slice('data: '.length);
          receivedBytes.push(Buffer.byteLength(json));
          let msg;
          try { msg = JSON.parse(json); } catch { continue; }
          if (msg.type === 'chat') receiveTimes.set(msg.id, Date.now());
        }
      }
    } catch { /* stream cancelled */ }
  })();

  return { receiveTimes, receivedBytes, cancel: () => reader.cancel() };
}

async function runSseTest(senderCreds, receiverCreds) {
  // The sender also needs its own open stream: the server replies to a POST's
  // ack through the sender's stream, not in the HTTP response body directly.
  const senderStream = await openSseStream(senderCreds.token);
  const receiverStream = await openSseStream(receiverCreds.token);
  await new Promise((r) => setTimeout(r, 300)); // let both streams register with the hub

  const ackLatencies = [];
  const receiveLatencies = [];
  const sentBytes = [];
  const errors = [];

  for (let i = 0; i < CONFIG.messageCount; i++) {
    const env = envelope('chat', null, receiverCreds.username, 'perf test #' + i);
    const raw = JSON.stringify(env);
    sentBytes.push(Buffer.byteLength(raw));

    const sentAt = Date.now();
    try {
      const res = await fetch(CONFIG.baseUrl + '/api/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + senderCreds.token,
        },
        body: raw,
      });
      const data = await res.json();
      if (res.ok && data.type === 'ack') {
        ackLatencies.push(Date.now() - sentAt);
      } else {
        errors.push(data.body ? data.body.message : JSON.stringify(data));
      }
    } catch (err) {
      errors.push(err.message);
    }

    await new Promise((r) => setTimeout(r, 150));
    if (receiverStream.receiveTimes.has(env.id)) {
      receiveLatencies.push(receiverStream.receiveTimes.get(env.id) - sentAt);
    }
  }

  senderStream.cancel();
  receiverStream.cancel();

  if (errors.length) console.log('  (SSE server errors seen: ' + errors[0] + ', x' + errors.length + ')');

  return {
    ackLatencyAvgMs: mean(ackLatencies),
    receiveLatencyAvgMs: mean(receiveLatencies),
    bytesSentAvg: mean(sentBytes),
    bytesReceivedAvg: mean(receiverStream.receivedBytes),
  };
}

// ---------- Main ----------

async function main() {
  console.log('Setting up test users...');
  const sender = await registerOrLogin('perf_sender', 'perfpass123');
  const receiver = await registerOrLogin('perf_receiver', 'perfpass123');

  console.log('Running WebSocket test (' + CONFIG.messageCount + ' messages)...');
  const ws = await runWsTest(sender, receiver);

  console.log('Running HTTP+SSE test (' + CONFIG.messageCount + ' messages)...');
  const sse = await runSseTest(sender, receiver);

  console.log('\n=== Results ===\n');
  console.log('WebSocket:');
  console.log('  Send -> ack avg:      ' + fmt(ws.ackLatencyAvgMs) + ' ms');
  console.log('  Send -> receiver avg: ' + fmt(ws.receiveLatencyAvgMs) + ' ms');
  console.log('  Bytes sent avg:       ' + fmt(ws.bytesSentAvg) + ' B');
  console.log('  Bytes received avg:   ' + fmt(ws.bytesReceivedAvg) + ' B');

  console.log('\nHTTP + SSE:');
  console.log('  Send -> ack avg:      ' + fmt(sse.ackLatencyAvgMs) + ' ms');
  console.log('  Send -> receiver avg: ' + fmt(sse.receiveLatencyAvgMs) + ' ms');
  console.log('  Bytes sent avg:       ' + fmt(sse.bytesSentAvg) + ' B');
  console.log('  Bytes received avg:   ' + fmt(sse.bytesReceivedAvg) + ' B');

  console.log('\n=== Markdown table (paste into docs/sheta-section.md) ===\n');
  console.log('| Measurement | WebSocket | HTTP + SSE |');
  console.log('|---|---|---|');
  console.log('| Send -> ack, avg (ms) | ' + fmt(ws.ackLatencyAvgMs) + ' | ' + fmt(sse.ackLatencyAvgMs) + ' |');
  console.log('| Send -> receiver, avg (ms) | ' + fmt(ws.receiveLatencyAvgMs) + ' | ' + fmt(sse.receiveLatencyAvgMs) + ' |');
  console.log('| Bytes per message, sender side | ' + fmt(ws.bytesSentAvg) + ' | ' + fmt(sse.bytesSentAvg) + ' |');
  console.log('| Bytes per message, receiver side | ' + fmt(ws.bytesReceivedAvg) + ' | ' + fmt(sse.bytesReceivedAvg) + ' |');

  process.exit(0);
}

main().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
