// ws.js: Protocol A on the server. Accepts phone WebSocket connections ,
// checks who are they and  then passes their messages to the hub.

const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const { encode, decode } = require('./codec');
const hub = require('../core/hub');
const db = require('../store/db');

// Plugs the WebSocket server into Hemida's HTTP server.
// In: the HTTP server from index.js. Out: nothing.
function attach(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => handleConnection(socket));
}

// Builds a message sent by the server itself (like auth_ok or error).
function serverMessage(type, body) {
  return {
    v: 1, id: crypto.randomUUID(), type,
    from: null, to: null, groupId: null,
    body, ts: Date.now(),
  };
}

// Runs once for every phone that connects.
function handleConnection(socket) {
  const clientId = crypto.randomUUID(); // a unique name for this one connection
  let username = null;                  // stays null until the phone logs in

  // Sends one message to this phone, if the line is still open.
  function sendTo(env) {
    if (socket.readyState === socket.OPEN) socket.send(encode(env));
  }

  // (receiving messages goes here)
}

module.exports = { attach };