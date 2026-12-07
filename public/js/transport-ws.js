// Makes a random unique id for a message (works on plain http pages,
// where crypto.randomUUID() is not available).
function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createTransport({ url, token, getSinceSeq }) {
  let socket = null;            // the live WebSocket (null when not connected)
  let wantOpen = false;         // true while the UI wants us connected
  const messageListeners = [];  // functions to call when a message arrives
  const statusListeners = [];   // functions to call when status changes
  const pendingAcks = new Map(); // message id -> { resolve, reject } waiting for its ack

  // Tell every status listener the new status.
  function setStatus(status) {
    statusListeners.forEach((fn) => fn(status));
  }

  // Opens the WebSocket and logs in with the token.
  function connect() {
    wantOpen = true;
    setStatus('connecting');
    socket = new WebSocket(url);

    // As soon as the line is open, the first message must be "auth"
    socket.onopen = () => {
      socket.send(JSON.stringify({
        v: 1, id: makeId(), type: 'auth',
        to: null, groupId: null,
        body: { token }, ts: Date.now(),
      }));
    };

    // Every message from the server arrives here
    socket.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return; // ignore anything that isn't JSON
      }

      if (msg.type === 'auth_ok') {
        // Logged in. First ask for everything we missed while offline,
        // then tell the UI we're online (so the outbox re-sends after sync).
        socket.send(JSON.stringify({
          v: 1, id: makeId(), type: 'sync',
          to: null, groupId: null,
          body: { sinceSeq: getSinceSeq ? getSinceSeq() : 0 },
          ts: Date.now(),
        }));
        setStatus('online');            // logged in, ready to chat
      } else if (msg.type === 'ack') {
        const waiting = pendingAcks.get(msg.body.id);
        if (waiting) {
          waiting.resolve(msg);         // tell send() "delivered"
          pendingAcks.delete(msg.body.id);
        }
      } else {
        messageListeners.forEach((fn) => fn(msg)); // chat, presence, etc. go to the UI
      }
    };

    // The connection closed (Wi-Fi lost, server stopped, or we closed it)
    socket.onclose = () => {
      socket = null;
      setStatus('offline');

      // Messages still waiting for an ack will never get one on this
      // connection, so fail them. Ramy's outbox will re-send them later.
      pendingAcks.forEach((waiting) => waiting.reject(new Error('offline')));
      pendingAcks.clear();

      // If the app still wants to be connected, try again in 2 seconds
      if (wantOpen) {
        setTimeout(() => { if (wantOpen) connect(); }, 2000);
      }
    };
  }

  // Sends one message. Returns a Promise that finishes with the server's
  // ack, or fails if we're offline or the connection drops first.
  function send(envelope) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('offline'));
    }
    return new Promise((resolve, reject) => {
      pendingAcks.set(envelope.id, { resolve, reject }); // wait for its ack
      socket.send(JSON.stringify(envelope));
    });
  }

  // Closes the connection on purpose (no automatic reconnect).
  function close() {
    wantOpen = false;
    if (socket) socket.close();
  }

  // Hand these to the UI.
  return {
    connect,
    close,
    send,
    onMessage: (fn) => messageListeners.push(fn),
    onStatus: (fn) => statusListeners.push(fn),
  };
}