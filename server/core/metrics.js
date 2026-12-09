// metrics.js (Hemida): live numbers about the server, for the dashboard.
// The hub reports every connection opened/closed and every message in/out
// (with its size); snapshot() turns that into rates per second.
//
// How the "per second" rates work: we count into the CURRENT second's bucket.
// A timer closes the bucket once a second and keeps the last few finished
// seconds. The rate shown is the average of those finished seconds, so the
// number doesn't jump around and never counts a half-finished second.

const KINDS = ['ws', 'sse'];
const WINDOW_SECONDS = 3;  // average the rates over the last 3 full seconds

const startedAt = Date.now();
const active = { ws: 0, sse: 0 };              // open connections right now
const totals = {                               // since the server started
  messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0, connections: 0,
  perKind: {
    ws: { messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 },
    sse: { messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 },
  },
};

// The second being counted now, and the last few finished seconds.
let current = emptyBucket();
const finished = [];

// Out: a fresh, zeroed one-second bucket.
function emptyBucket() {
  return { msgsIn: 0, msgsOut: 0, bytesIn: 0, bytesOut: 0 };
}

// Once a second: close the current bucket and start a new one.
// unref() lets Node exit even though this timer runs forever (tests need that).
setInterval(() => {
  finished.push(current);
  if (finished.length > WINDOW_SECONDS) finished.shift();
  current = emptyBucket();
}, 1000).unref();

// Keeps "kind" to the two we know, so a typo can't create a new counter.
function checkKind(kind) {
  return KINDS.includes(kind) ? kind : 'ws';
}

// A message arrived from a phone. In: 'ws' | 'sse', its size in bytes.
function recordIn(kind, bytes) {
  const k = checkKind(kind);
  current.msgsIn++;
  current.bytesIn += bytes;
  totals.messagesIn++;
  totals.bytesIn += bytes;
  totals.perKind[k].messagesIn++;
  totals.perKind[k].bytesIn += bytes;
}

// The server sent a message to a phone. In: 'ws' | 'sse', its size in bytes.
function recordOut(kind, bytes) {
  const k = checkKind(kind);
  current.msgsOut++;
  current.bytesOut += bytes;
  totals.messagesOut++;
  totals.bytesOut += bytes;
  totals.perKind[k].messagesOut++;
  totals.perKind[k].bytesOut += bytes;
}

// A phone logged in over 'ws' or 'sse'.
function connectionOpened(kind) {
  active[checkKind(kind)]++;
  totals.connections++;
}

// A phone's connection closed. Never goes below zero.
function connectionClosed(kind) {
  const k = checkKind(kind);
  active[k] = Math.max(0, active[k] - 1);
}

// Average per second over the finished buckets. In: field name. Out: number.
function perSecond(field) {
  if (finished.length === 0) return 0;
  const sum = finished.reduce((acc, b) => acc + b[field], 0);
  return Math.round((sum / finished.length) * 10) / 10;
}

// Everything the dashboard shows, as one plain object (sent as JSON).
// The first seven fields are the ones in AGENTS.md; the rest are extras.
function snapshot() {
  return {
    activeConnections: { ws: active.ws, sse: active.sse },
    msgsPerSecIn: perSecond('msgsIn'),
    msgsPerSecOut: perSecond('msgsOut'),
    bytesPerSecIn: perSecond('bytesIn'),
    bytesPerSecOut: perSecond('bytesOut'),
    totalMessages: totals.messagesIn,
    uptime: Math.round((Date.now() - startedAt) / 1000), // seconds
    totals,
    memoryMB: Math.round(process.memoryUsage().rss / 1048576),
  };
}

module.exports = { recordIn, recordOut, connectionOpened, connectionClosed, snapshot };
