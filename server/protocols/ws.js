// ws.js: Protocol A on the server. Accepts phone WebSocket connections at /ws,
// checks who they are, then passes their messages to the hub.
// Inputs: raw WebSocket frames from clients, token/credentials for auth, envelopes.
// Outputs: encoded JSON envelopes over WebSocket and calls to hub connect/onMessage/disconnect.

const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const { encode, decode } = require('./codec');
const hub = require('../core/hub');
const db = require('../store/db');

const PING_EVERY_MS = 5000; // Ping every 5s so dead/airplane-mode connections drop within ~5-10s

/**
 * Plugs the WebSocket server into Hemida's HTTP server and runs the heartbeat check.
 * In: the HTTP server from index.js.
 * Out: nothing.
 */
function attach(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => handleConnection(socket));

  // Heartbeat: every 5s, drop phones that didn't answer the last ping,
  // then ping everyone again.
  const timer = setInterval(() => {
    wss.clients.forEach((socket) => {
      if (socket.isAlive === false) {
        socket.terminate();      // no answer for a whole round: hang up
        return;
      }
      socket.isAlive = false;    // will become true again when the pong arrives
      socket.ping();
    });
  }, PING_EVERY_MS);
  wss.on('close', () => clearInterval(timer));
}

/**
 * Builds a message sent by the server itself (like auth_ok or error).
 * In: type (string) and body (object).
 * Out: envelope object matching AGENTS.md section 2.
 */
function serverMessage(type, body) {
  return {
    v: 1, id: crypto.randomUUID(), type,
    from: null, to: null, groupId: null,
    body, ts: Date.now(),
  };
}

/**
 * Runs once for every phone that connects.
 * In: WebSocket client socket.
 * Out: nothing.
 */
function handleConnection(socket) {
  const clientId = crypto.randomUUID(); // a unique name for this one connection
  let username = null;                  // stays null until the phone logs in

  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; }); // the phone answered our ping

  /**
   * Sends one message to this phone, if the line is still open.
   * In: envelope object.
   * Out: nothing.
   */
  function sendTo(env) {
    if (socket.readyState !== socket.OPEN) return;
    try {
      socket.send(encode(env));
    } catch (err) {
      console.error('[ws] not sending a badly formatted message:', err.message);
    }
  }

  /**
   * Sends an error to this phone. If "hangUp" is true, also closes the line.
   * In: code (string), message (string), hangUp (boolean).
   * Out: nothing.
   */
  function sendError(code, message, hangUp) {
    sendTo(serverMessage('error', { code, message }));
    if (hangUp) socket.close();
  }

  // Every frame the phone sends arrives here
  socket.on('message', async (raw) => {
    let env;
    try {
      env = decode(raw.toString());     // your codec checks the format
    } catch (err) {
      // Before login, any bad frame ends the connection (AGENTS.md section 3)
      sendError(err.code || 'BAD_FORMAT', err.message, username === null);
      return;
    }

    try {
      if (username === null) {
        await handleLogin(env);         // first frame must be register/login/auth
      } else {
        env.from = username;            // never trust "from" sent by the phone
        await hub.onMessage(clientId, env);
      }
    } catch (err) {
      // A crash while handling one message must not kill the server
      console.error('[ws] error handling message:', err);
      sendError('SERVER_ERROR', 'Something went wrong');
    }
  });

  /**
   * Handles the first frame: register, login, or auth with a saved token.
   * In: decoded envelope.
   * Out: Promise resolving when login handling finishes.
   */
  async function handleLogin(env) {
    let name = null;

    if (env.type === 'register') {
      const { username: u, password } = env.body || {};
      const result = await db.createUser(u, password);
      if (result && result.ok) name = u;
    } else if (env.type === 'login') {
      const { username: u, password } = env.body || {};
      if (await db.verifyUser(u, password)) name = u;
    } else if (env.type === 'auth') {
      name = await db.userFromToken(env.body && env.body.token);
    }

    if (!name) {
      sendError('AUTH_FAILED', 'Login failed', true); // wrong password, unknown token or wrong first frame
      return;
    }

    // Use the name exactly as the database stores it (lowercase), so "Ramy"
    // and "ramy" are the same person everywhere
    const token = env.type === 'auth' ? env.body.token : await db.createToken(name);
    username = await db.userFromToken(token);

    // Tell the hub this user is online and how to send to this phone
    hub.connect(clientId, username, {
      kind: 'ws',
      send: sendTo,
      close: () => socket.close(),
    });

    sendTo(serverMessage('auth_ok', { token, username }));
  }

  // The line closed (phone left, Wi-Fi lost or we hung up)
  socket.on('close', () => {
    if (username !== null) {
      try {
        hub.disconnect(clientId);
      } catch (err) {
        console.error('[ws] error on disconnect:', err); // never crash the others
      }
    }
  });

  socket.on('error', () => {}); // errors are followed by "close" handled above
}

module.exports = { attach };
