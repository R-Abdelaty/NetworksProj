// sse.js: Protocol B on the server (HTTP + Server-Sent Events).
// Phones send with normal HTTP POST requests and receive through an SSE
// stream that stays open. Like ws.js, it only checks who the phone is and
// passes messages to the hub; the hub decides who receives them.

const crypto = require('crypto');
const { validate } = require('./codec');
const hub = require('../core/hub');
const db = require('../store/db');

const ACK_TIMEOUT_MS = 10000;   // give up on a POST if no ack comes back in 10 s
const KEEPALIVE_MS = 15000;     // send a tiny comment so idle streams don't time out

const streams = new Map();      // clientId -> username, for every open SSE stream
const waitingPosts = new Map(); // message id -> HTTP response waiting for its ack

// Builds a message sent by the server itself (like auth_ok or error).
function serverMessage(type, body) {
  return {
    v: 1, id: crypto.randomUUID(), type,
    from: null, to: null, groupId: null,
    body, ts: Date.now(),
  };
}

// Answers an HTTP request with an error envelope.
function replyError(res, status, code, message) {
  res.status(status).json(serverMessage('error', { code, message }));
}


async function userFromRequest(req) {
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
  if (!token) return null;
  return db.userFromToken(token);
}

// Plugs all Protocol B routes into Hemida's Express app.
// In: the Express app from index.js. Out: nothing.
function attach(app) {
  app.post('/api/register', (req, res) => handleAuth(req, res, 'register'));
  app.post('/api/login', (req, res) => handleAuth(req, res, 'login'));
  app.get('/api/stream', handleStream);
  app.post('/api/messages', handleSend);
  app.get('/api/messages', handleHistory);
}

// POST /api/register and /api/login. Body: a register/login envelope.
// Answers with an auth_ok envelope { token, username } or an error.
async function handleAuth(req, res, type) {
  try {
    validate(req.body);
    if (req.body.type !== type) return replyError(res, 400, 'BAD_FORMAT', 'Expected type ' + type);

    const { username, password } = req.body.body || {};
    let ok = false;
    if (type === 'register') {
      const result = await db.createUser(username, password);
      ok = Boolean(result && result.ok);
    } else {
      ok = await db.verifyUser(username, password);
    }
    if (!ok) return replyError(res, 401, 'AUTH_FAILED', 'Login failed');

    const token = await db.createToken(username);
    const storedName = await db.userFromToken(token); // the lowercase name the database uses
    res.json(serverMessage('auth_ok', { token, username: storedName }));
  } catch (err) {
    replyError(res, 400, err.code || 'BAD_FORMAT', err.message);
  }
}

// GET /api/stream?token=...&sinceSeq=N. Keeps the response open and pushes
// every message for this user as an SSE event: "id: <seq>\ndata: <json>\n\n".
async function handleStream(req, res) {
  const username = await userFromRequest(req);
  if (!username) return replyError(res, 401, 'AUTH_FAILED', 'Bad or missing token');

  // Tell the browser this is an event stream that stays open
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  const clientId = crypto.randomUUID();
  streams.set(clientId, username);

  // How the hub sends to this phone. Acks for a waiting POST go back as that
  // POST's answer; everything else is written to the stream.
  const transport = {
    kind: 'sse',
    send(env) {
      if (env.type === 'ack' && env.body && waitingPosts.has(env.body.id)) {
        const post = waitingPosts.get(env.body.id);
        waitingPosts.delete(env.body.id);
        post.json(env);
        return;
      }
      const idLine = env.seq != null ? 'id: ' + env.seq + '\n' : '';
      res.write(idLine + 'data: ' + JSON.stringify(env) + '\n\n');
    },
    close: () => res.end(),
  };
  hub.connect(clientId, username, transport);

  // Catch up: the browser sends Last-Event-ID by itself when it reconnects;
  // our client also puts sinceSeq in the URL. Either one means "sync".
  const sinceSeq = Number(req.get('Last-Event-ID') || req.query.sinceSeq || 0);
  const sync = serverMessage('sync', { sinceSeq });
  sync.from = username;
  try {
    await hub.onMessage(clientId, sync);
  } catch (err) {
    console.error('[sse] sync failed:', err);
  }

  // A comment line every 15 s keeps idle connections from being cut
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), KEEPALIVE_MS);

  // The phone left or lost the connection
  req.on('close', () => {
    clearInterval(keepAlive);
    streams.delete(clientId);
    try {
      hub.disconnect(clientId);
    } catch (err) {
      console.error('[sse] error on disconnect:', err); // never crash the others
    }
  });
}
