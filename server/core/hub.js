// hub.js (Hemida): the centre of the server. It knows every connected phone
// and decides who receives each message.
//
// The protocol adapters (ws.js, sse.js) do the talking to phones. For every
// connection they hand the hub a "transport" { kind, send(envelope), close() }
// and then call:
//   connect(clientId, username, transport)  when a phone has logged in
//   onMessage(clientId, envelope)           for every message it sends
//   disconnect(clientId)                    when its connection closes
// The hub never cares whether a phone uses WebSocket or SSE: it just calls
// transport.send(). That's why both protocols can chat with each other.
//
// Reliability rules (AGENTS.md section 2) are carried out here:
//   chat -> save in SQLite (INSERT OR IGNORE on id) -> ack to the sender
//        -> deliver to the recipients, but ONLY if it wasn't a duplicate.
//   sync -> send group_info for the user's groups, then every message they
//           missed after sinceSeq.

const crypto = require('crypto');
const db = require('../store/db');
const groups = require('./groups');
const metrics = require('./metrics');

const MAX_BODY = 2000; // longest chat text we accept (characters)

// Every live connection: clientId -> { clientId, username, transport }.
// One user can have several (two phones, or a phone plus a laptop tab).
const clients = new Map();

// An error the hub sends back to the phone as an "error" envelope.
class HubError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Builds a message sent by the server itself (ack, presence, error).
// In: type and body. Out: an envelope in the AGENTS.md format.
function serverEnvelope(type, body) {
  return {
    v: 1,
    id: crypto.randomUUID(),
    type,
    from: null,
    to: null,
    groupId: null,
    body,
    ts: Date.now(),
  };
}

// Size of an envelope on the wire, for the metrics. In: envelope. Out: bytes.
function sizeOf(env) {
  return Buffer.byteLength(JSON.stringify(env));
}

// Sends to ONE connection. A broken connection must never stop the server or
// the other phones, so any error is caught, logged and that client dropped.
// In: client record, envelope. Out: true if it was handed to the transport.
function sendToClient(client, env) {
  if (clients.get(client.clientId) !== client) return false; // already dropped
  try {
    client.transport.send(env);
    metrics.recordOut(client.transport.kind, sizeOf(env));
    return true;
  } catch (err) {
    console.error('[hub] send to', client.username, 'failed, dropping it:', err.message);
    disconnect(client.clientId);
    return false;
  }
}

// ---------------------------------------------------------------------------
// The functions the adapters call (AGENTS.md section 4)
// ---------------------------------------------------------------------------

// Registers a phone that just logged in.
// In: clientId (unique per connection), username, transport { kind, send, close }.
// Out: nothing. Sends presence so everyone's green dots stay right.
function connect(clientId, username, transport) {
  const name = db.normalizeUsername(username); // "Ramy" and "ramy" are one user
  const wasOnline = isOnline(name);
  const client = { clientId, username: name, transport };
  clients.set(clientId, client);
  metrics.connectionOpened(transport.kind);

  // Tell the new phone who is already online...
  for (const user of onlineUsers()) {
    if (user !== name) sendToClient(client, serverEnvelope('presence', { username: user, online: true }));
  }
  if (!clients.has(clientId)) return; // its connection broke right away: it's gone

  // ...and tell everyone else that this user came online (once, not per device).
  if (!wasOnline) broadcast(serverEnvelope('presence', { username: name, online: true }), name);

  console.log(`[hub] + ${name} (${transport.kind}) connections=${clients.size}`);
}

// Removes a closed connection. Safe to call twice or with an unknown id:
// it must never throw, or one phone leaving could crash the others.
// In: clientId. Out: nothing.
function disconnect(clientId) {
  const client = clients.get(clientId);
  if (!client) return;
  clients.delete(clientId);
  metrics.connectionClosed(client.transport.kind);

  // Only say "offline" when the user's LAST connection is gone.
  if (!isOnline(client.username)) {
    broadcast(serverEnvelope('presence', { username: client.username, online: false }), client.username);
  }
  console.log(`[hub] - ${client.username} (${client.transport.kind}) connections=${clients.size}`);
}

// Handles one message from a logged-in phone. The adapter has already decoded
// it and set env.from from the token.
// In: clientId, envelope. Out: nothing (answers are sent through transports).
function onMessage(clientId, env) {
  const client = clients.get(clientId);
  if (!client) return; // connection closed meanwhile: nothing to do

  metrics.recordIn(client.transport.kind, sizeOf(env));
  env.from = client.username; // never trust "from" from the phone

  try {
    switch (env.type) {
      case 'chat':
        handleChat(client, env);
        break;
      case 'group_create':
        handleGroupCreate(client, env);
        break;
      case 'sync':
        handleSync(client, env);
        break;
      default:
        throw new HubError('BAD_FORMAT', 'Phones cannot send type ' + env.type);
    }
  } catch (err) {
    if (!err.code) console.error('[hub] unexpected error:', err); // a real bug: log it
    // body.id tells the phone (and sse.js) which message failed
    sendToClient(client, serverEnvelope('error', {
      code: err.code || 'SERVER_ERROR',
      message: err.code ? err.message : 'Something went wrong',
      id: env.id,
    }));
  }
}

// Delivers to every live connection of one user (all their devices).
// In: username, envelope. Out: true if at least one connection got it.
function sendToUser(username, env) {
  const name = db.normalizeUsername(username);
  let delivered = false;
  for (const client of [...clients.values()]) {
    if (client.username === name && sendToClient(client, env)) delivered = true;
  }
  return delivered;
}

// In: username. Out: true if that user has at least one live connection.
function isOnline(username) {
  const name = db.normalizeUsername(username);
  for (const client of clients.values()) {
    if (client.username === name) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// One function per message type
// ---------------------------------------------------------------------------

// chat: check it, save it, ack it, then deliver it (unless it's a retry).
function handleChat(client, env) {
  // A chat goes to exactly one person OR one group.
  const isDm = typeof env.to === 'string' && env.to !== '';
  const isGroup = typeof env.groupId === 'string' && env.groupId !== '';
  if (isDm === isGroup) throw new HubError('BAD_FORMAT', 'Set either "to" or "groupId"');
  if (typeof env.body !== 'string' || env.body.trim() === '' || env.body.length > MAX_BODY) {
    throw new HubError('BAD_FORMAT', 'Text must be 1 to ' + MAX_BODY + ' characters');
  }

  // Who gets it: the recipient(s) AND the sender, so the sender's other
  // devices see it too. The sending phone drops its own copy (dedup by id).
  let recipients;
  if (isDm) {
    env.to = db.normalizeUsername(env.to);
    if (!db.userExists(env.to)) throw new HubError('UNKNOWN_USER', 'No user called ' + env.to);
    recipients = [env.to, client.username];
  } else {
    recipients = groups.groupRecipients(env.groupId, client.username); // throws NOT_MEMBER
  }

  // INSERT OR IGNORE: a retry with the same id gets the ORIGINAL seq back.
  const saved = db.saveMessage(env);

  // Always ack, even a duplicate: the first ack may be what got lost.
  sendToClient(client, serverEnvelope('ack', { id: env.id, seq: saved.seq, serverTs: saved.serverTs }));

  if (saved.duplicate) return; // already delivered the first time: no second copy

  const out = { ...env, seq: saved.seq, serverTs: saved.serverTs };
  for (const user of new Set(recipients)) sendToUser(user, out);
}

// group_create: groups.js checks the request, saves it and sends group_info
// to every member. We then ack it so an SSE POST gets its answer.
function handleGroupCreate(client, env) {
  groups.handleGroupCreate(env, sendToUser); // throws BAD_FORMAT / UNKNOWN_USER
  sendToClient(client, serverEnvelope('ack', { id: env.id, seq: null, serverTs: Date.now() }));
}

// sync: "send me everything after sinceSeq". Groups first, so the phone
// knows a group's name before its messages arrive.
function handleSync(client, env) {
  const sinceSeq = Number(env.body && env.body.sinceSeq) || 0;
  groups.sendUserGroups(client.username, (e) => sendToClient(client, e));
  for (const msg of db.getMessagesSince(client.username, sinceSeq)) {
    sendToClient(client, msg);
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// Out: array of usernames with at least one live connection (no repeats).
function onlineUsers() {
  return [...new Set([...clients.values()].map((c) => c.username))];
}

// Sends one envelope to every connection except those of one user.
// In: envelope, username to skip.
function broadcast(env, exceptUser) {
  for (const client of [...clients.values()]) {
    if (client.username !== exceptUser) sendToClient(client, env);
  }
}

module.exports = {
  connect,
  disconnect,
  onMessage,
  sendToUser,
  isOnline,
  onlineUsers,
};
