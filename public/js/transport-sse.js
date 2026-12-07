export function createTransport({ url, token, getSinceSeq }) {
  let stream = null;            // the live EventSource (null when not connected)
  let wantOpen = false;         // true while the UI wants us connected
  let lastSeq = 0;              // highest seq received, used to catch up after a reconnect
  const messageListeners = [];  // functions to call when a message arrives
  const statusListeners = [];   // functions to call when status changes

  // Tell every status listener the new status.
  function setStatus(status) {
    statusListeners.forEach((fn) => fn(status));
  }

  // Opens the SSE stream so the server can push messages to us.
  function connect() {
    wantOpen = true;
    setStatus('connecting');
    stream = new EventSource(url + '/api/stream?token=' + encodeURIComponent(token)
      + '&sinceSeq=' + (getSinceSeq ? getSinceSeq() : lastSeq));

    // The stream is open: we can receive messages
    stream.onopen = () => setStatus('online');

    // Every message the server pushes arrives here
    stream.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return; // ignore anything that isn't JSON
      }
      if (event.lastEventId) lastSeq = Number(event.lastEventId); // remember where we are
      messageListeners.forEach((fn) => fn(msg));
    };

    // Something went wrong with the stream
    stream.onerror = () => {
      if (stream.readyState === EventSource.CONNECTING) {
        setStatus('connecting');   // the browser is already retrying by itself
        return;
      }
      // The browser gave up (e.g. server refused us): reopen it ourselves
      stream.close();
      stream = null;
      setStatus('offline');
      if (wantOpen) {
        setTimeout(() => { if (wantOpen) connect(); }, 2000);
      }
    };
  }

  // Sends one message with an HTTP POST. Returns a Promise that finishes
  // with the server's ack, or fails if the request doesn't get through.
  async function send(envelope) {
    let response;
    try {
      response = await fetch(url + '/api/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify(envelope),
      });
    } catch {
      throw new Error('offline'); // no network: Ramy's outbox will retry
    }
    const reply = await response.json();
    if (!response.ok || reply.type === 'error') {
      throw new Error(reply.body?.code || 'SEND_FAILED');
    }
    return reply; // the ack envelope
  }

  // Closes the stream on purpose (no automatic reconnect).
  function close() {
    wantOpen = false;
    if (stream) stream.close();
    stream = null;
    setStatus('offline');
  }

  // Hand these to the UI (same shape as transport-ws.js).
  return {
    connect,
    close,
    send,
    onMessage: (fn) => messageListeners.push(fn),
    onStatus: (fn) => statusListeners.push(fn),
  };
}