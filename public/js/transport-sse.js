const HEARTBEAT_EVERY_MS = 4000; // stay well under the server's 12 s timeout

export function createTransport({ url, token, getSinceSeq }) {
  let stream = null;
  let wantOpen = false;
  let lastSeq = 0;
  let heartbeatTimer = null;
  const messageListeners = [];
  const statusListeners = [];

  function setStatus(status) {
    statusListeners.forEach((fn) => fn(status));
  }

  // Proves to the server we're still here. The keep-alive comment the
  // server writes only goes one way (server -> us); without this, a dead
  // phone (e.g. airplane mode, no proper close) looks "connected" to the
  // server for minutes, since nothing ever tells it otherwise.
  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      fetch(url + '/api/heartbeat', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
      }).catch(() => { /* onerror below handles a real disconnect */ });
    }, HEARTBEAT_EVERY_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function connect() {
    wantOpen = true;
    setStatus('connecting');
    stream = new EventSource(url + '/api/stream?token=' + encodeURIComponent(token)
      + '&sinceSeq=' + (getSinceSeq ? getSinceSeq() : lastSeq));

    stream.onopen = () => {
      setStatus('online');
      startHeartbeat();
    };

    stream.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (event.lastEventId) lastSeq = Number(event.lastEventId);
      messageListeners.forEach((fn) => fn(msg));
    };

    stream.onerror = () => {
      if (stream.readyState === EventSource.CONNECTING) {
        setStatus('connecting');
        return;
      }
      stopHeartbeat();
      stream.close();
      stream = null;
      setStatus('offline');
      if (wantOpen) {
        setTimeout(() => { if (wantOpen) connect(); }, 2000);
      }
    };
  }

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
      throw new Error('offline');
    }
    const reply = await response.json();
    if (!response.ok || reply.type === 'error') {
      throw new Error(reply.body?.code || 'SEND_FAILED');
    }
    return reply;
  }

  function close() {
    wantOpen = false;
    stopHeartbeat();
    if (stream) stream.close();
    stream = null;
    setStatus('offline');
  }

  return {
    connect,
    close,
    send,
    onMessage: (fn) => messageListeners.push(fn),
    onStatus: (fn) => statusListeners.push(fn),
  };
}
