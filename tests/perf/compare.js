// tests/perf/compare.js
//
// Performance metric: Protocol Comparison (WebSocket vs HTTP+SSE).
//
// What this does:
//   1. Registers (or logs in) two test users: "perf_sender" and "perf_receiver".
//   2. Over WebSocket: sender sends N chat messages to the receiver.
//      - "ack latency"     = time from sending a message to getting its ack back.
//      - "receive latency" = time from sending to the receiver actually getting it.
//      - bytes sent/received count the REAL bytes on the wire: the JSON payload
//        plus the WebSocket frame header (2 base bytes, +2 for the extended
//        16-bit length our payloads need, +4 for the mask key a client must
//        send; server->client frames aren't masked, so 4 fewer bytes).
//   3. Over HTTP+SSE: same thing, but sending = POST /api/messages,
//      receiving = reading the open GET /api/stream connection.
//      Bytes sent count the REAL HTTP request line + the headers we actually
//      send (Host, Content-Type, Authorization, Content-Length) + the JSON
//      body — this is SSE's real extra cost per message, which a plain byte
//      count of just the JSON would hide. (A real browser's fetch/EventSource
//      adds a few more default headers on top of this, so this is a floor,
//      not a packet capture — noted so nobody mistakes it for exact.)
//      Bytes received count the full SSE event on the wire: "id: N\n" +
//      "data: {...}\n" + the blank line that ends it, not just the JSON part.
//
// How to run (server must be running):
//   node tests/perf/compare.js [host] [count]
//     e.g. node tests/perf/compare.js 192.168.1.20:3000 20
//   Matches the convention of tests/perf/latency.js: run it from a second
//   laptop on the same Wi-Fi to measure the real wireless hop, not localhost.

const crypto = require('crypto');
const { WebSocket } = require('ws');

const HOST = process.argv[2] || 'localhost:3000';
const CONFIG = {
  baseUrl: 'http://' + HOST,
  wsUrl: 'ws://' + HOST,
  messageCount: Number(process.argv[3]) || 20,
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

// Real bytes a WebSocket text frame takes on the wire (RFC 6455 section 5.2),
// for our payload sizes (always over 125 bytes, so the 16-bit extended
// length field is used; we never hit the 64-bit length case here).
function wsFrameBytes(payloadLen, masked) {
  const base = 2; // FIN+opcode byte, MASK bit + length byte
  const extendedLen = payloadLen >= 126 ? 2 : 0;
  const maskKey = masked ? 4 : 0;
  return base + extendedLen + maskKey + payloadLen;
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
    const socket = new WebSocket(CONFIG.wsUrl + '/ws');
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
    receivedBytes.push(wsFrameBytes(Buffer.byteLength(str), false)); // server->client: not masked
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
    sentBytes.push(wsFrameBytes(Buffer.byteLength(raw), true)); // client->server: must be masked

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

// Builds the real HTTP request line + headers we send for one POST, as they'd
// appear on the wire (CRLF-terminated, ending in the blank line before the
// body). This is the extra cost SSE pays on every send that a WebSocket frame
// doesn't. Note: a real browser's fetch/EventSource adds a few more default
// headers (Accept, Accept-Encoding, User-Agent, ...) on top of this, so this
// undercounts slightly rather than overstating SSE's cost.
function httpRequestHeaderBytes(host, token, bodyLen) {
  const lines = [
    'POST /api/messages HTTP/1.1',
    'Host: ' + host,
    'Content-Type: application/json',
    'Authorization: Bearer ' + token,
    'Content-Length: ' + bodyLen,
    'Connection: keep-alive',
    '',
    '',
  ];
  return Buffer.byteLength(lines.join('\r\n'));
}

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
          const rawEvent = buffer.slice(0, idx); // "id: N\ndata: {...}"
          buffer = buffer.slice(idx + 2);
          const dataLine = rawEvent.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          // Count the WHOLE event as it appeared on the wire (id line +
          // data line + the blank line that ends it), not just the JSON.
          receivedBytes.push(Buffer.byteLength(rawEvent) + 2);
          const json = dataLine.slice('data: '.length);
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
    const bodyLen = Buffer.byteLength(raw);
    sentBytes.push(httpRequestHeaderBytes(HOST, senderCreds.token, bodyLen) + bodyLen);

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
  console.log('Target:', HOST, '| messages per protocol:', CONFIG.messageCount);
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
  console.log('  Bytes sent avg (incl. frame overhead):     ' + fmt(ws.bytesSentAvg) + ' B');
  console.log('  Bytes received avg (incl. frame overhead): ' + fmt(ws.bytesReceivedAvg) + ' B');

  console.log('\nHTTP + SSE:');
  console.log('  Send -> ack avg:      ' + fmt(sse.ackLatencyAvgMs) + ' ms');
  console.log('  Send -> receiver avg: ' + fmt(sse.receiveLatencyAvgMs) + ' ms');
  console.log('  Bytes sent avg (incl. HTTP request + headers): ' + fmt(sse.bytesSentAvg) + ' B');
  console.log('  Bytes received avg (incl. SSE event framing):  ' + fmt(sse.bytesReceivedAvg) + ' B');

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
