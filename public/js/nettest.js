// nettest.js (Justin): the "near vs far from the router" measurement, run on a phone.
//
// The server laptop stays put; the phone is the thing that moves. So the test
// has to run in the phone's browser. It measures two things from where the
// phone is standing:
//
//   1. HTTP ping: N requests to GET /health, one after another. Each one is a
//      full Wi-Fi round trip phone -> router -> laptop -> router -> phone.
//      A request that takes more than 2 s counts as lost.
//   2. Chat ack time (optional): a few real chat messages sent to yourself over
//      the protocol you picked (WS or SSE), timed from send until the server's
//      ack. That is the delay a user actually feels.
//
// For each we report avg / min / max / p95 (95% of samples were faster than
// this), jitter (average change between two samples in a row; high jitter =
// unstable link) and loss (% that timed out).
// Results are kept in localStorage so a series of spots can be collected and
// copied out at the end for the PDF.

const RESULTS_KEY = 'nettest:results';
const PING_TIMEOUT_MS = 2000;

// Waits a number of milliseconds. In: ms. Out: Promise that resolves after it.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sends one HTTP ping to the server.
// In: sequence number (makes each URL unique so nothing is cached).
// Out: round-trip time in ms, or null if it failed or took longer than 2 s.
async function pingOnce(i) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  const start = performance.now();
  try {
    const res = await fetch('/health?nt=' + i + '&r=' + Math.random(), {
      cache: 'no-store',
      signal: controller.signal,
    });
    await res.text(); // the time includes reading the whole answer
    return res.ok ? performance.now() - start : null;
  } catch {
    return null; // timed out or no network
  } finally {
    clearTimeout(timer);
  }
}

// Turns a list of samples into the numbers we report.
// In: array of ms values where null means "lost".
// Out: { sent, received, lossPct, avg, min, max, p95, jitter } (ms, 0.1 precision),
//      or the same with nulls if nothing came back.
export function summarize(samples) {
  const ok = samples.filter((x) => x !== null);
  const r = (x) => Math.round(x * 10) / 10;
  const sent = samples.length;
  const lossPct = sent ? r(((sent - ok.length) / sent) * 100) : 0;
  if (!ok.length) {
    return { sent, received: 0, lossPct, avg: null, min: null, max: null, p95: null, jitter: null };
  }
  const sorted = [...ok].sort((a, b) => a - b);
  let diffSum = 0;
  for (let i = 1; i < ok.length; i++) diffSum += Math.abs(ok[i] - ok[i - 1]);
  return {
    sent,
    received: ok.length,
    lossPct,
    avg: r(ok.reduce((a, b) => a + b, 0) / ok.length),
    min: r(sorted[0]),
    max: r(sorted[sorted.length - 1]),
    p95: r(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]),
    jitter: ok.length > 1 ? r(diffSum / (ok.length - 1)) : 0,
  };
}

// Runs the whole test at one spot.
// In: {
//   label      'near' | 'far' | 'very-far'
//   distance   metres from the router as typed (may be empty)
//   count      how many HTTP pings
//   protocol   'ws' | 'sse' (only recorded, the pings always use HTTP)
//   chatCount  how many chat messages to time (0 = skip)
//   sendTimedMessage(i) -> Promise<ms | null>   given by app.js
//   onProgress(text)                             to show progress on screen
// }
// Out: the result object, also saved in localStorage.
export async function runNetTest({ label, distance, count, protocol, chatCount, sendTimedMessage, onProgress }) {
  const pings = [];
  for (let i = 0; i < count; i++) {
    pings.push(await pingOnce(i));
    onProgress(`Ping ${i + 1} / ${count}`);
    await sleep(50); // small gap so we measure the link, not a burst queue
  }

  const chats = [];
  for (let i = 0; i < chatCount; i++) {
    chats.push(await sendTimedMessage(i + 1));
    onProgress(`Message ${i + 1} / ${chatCount}`);
    await sleep(100);
  }

  // Chrome on Android reports the phone's own estimate of the link; others don't.
  const c = navigator.connection;
  const result = {
    time: new Date().toISOString(),
    label,
    distance: distance === '' || distance == null ? null : Number(distance),
    protocol,
    ping: summarize(pings),
    chat: chatCount ? summarize(chats) : null,
    browserEstimate: c ? { effectiveType: c.effectiveType, downlinkMbps: c.downlink, rttMs: c.rtt } : null,
    device: navigator.userAgent.replace(/^Mozilla\/5\.0 \(([^)]*)\).*$/, '$1'),
  };

  const all = loadResults();
  all.push(result);
  localStorage.setItem(RESULTS_KEY, JSON.stringify(all));
  return result;
}

// Out: every saved result, oldest first.
export function loadResults() {
  try {
    return JSON.parse(localStorage.getItem(RESULTS_KEY)) || [];
  } catch {
    return [];
  }
}

// Deletes every saved result.
export function clearResults() {
  localStorage.removeItem(RESULTS_KEY);
}

// Out: all results as CSV text (one line per run), ready to paste into a
// spreadsheet or the PDF table. Copying is done by the user because the
// clipboard API only works on https pages, and the phones use plain http.
export function resultsAsCsv() {
  const head = 'time,spot,distance_m,protocol,ping_avg_ms,ping_min_ms,ping_max_ms,ping_p95_ms,ping_jitter_ms,ping_loss_pct,msg_ack_avg_ms,msg_ack_p95_ms,msg_loss_pct,device';
  const rows = loadResults().map((x) => [
    x.time, x.label, x.distance ?? '', x.protocol,
    x.ping.avg, x.ping.min, x.ping.max, x.ping.p95, x.ping.jitter, x.ping.lossPct,
    x.chat?.avg ?? '', x.chat?.p95 ?? '', x.chat?.lossPct ?? '',
    '"' + String(x.device).replace(/"/g, "'") + '"',
  ].join(','));
  return [head, ...rows].join('\n');
}
