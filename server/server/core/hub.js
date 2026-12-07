/**
 * @file server/core/hub.js
 * @description Skeleton stub for the central connection and message hub owned by Hemida.
 * Tracks connected clients in memory and logs lifecycle and message events without altering
 * shared message envelope contracts or routing outside the skeleton scope.
 */

const clients = new Map();

/**
 * Registers an online client and its protocol transport in the hub map.
 * @param {string} clientId - Unique identifier for the client connection.
 * @param {string} username - Authenticated or session username for the client.
 * @param {{ kind?: string, send?: Function, close?: Function }} transport - Transport adapter object.
 * @returns {void} Logs connection registration and updates the active client map.
 */
function connect(clientId, username, transport) {
  clients.set(clientId, { clientId, username, transport });
  console.log(`[hub stub] connect: user="${username}" clientId="${clientId}" total=${clients.size}`);
}

/**
 * Removes a client connection safely so disconnecting one client never crashes others.
 * @param {string} clientId - Unique identifier for the client connection to remove.
 * @returns {void} Logs disconnection and updates the active client map.
 */
function disconnect(clientId) {
  const existing = clients.get(clientId);
  clients.delete(clientId);
  console.log(
    `[hub stub] disconnect: user="${existing ? existing.username : 'unknown'}" clientId="${clientId}" total=${clients.size}`
  );
}

/**
 * Handles an incoming message envelope from a connected client adapter in skeleton stub mode.
 * @param {string} clientId - Unique identifier of the sending client connection.
 * @param {object} envelope - Message envelope JSON object following the shared protocol schema.
 * @returns {void} Logs the incoming envelope and sender details.
 */
function onMessage(clientId, envelope) {
  const sender = clients.get(clientId);
  console.log(
    `[hub stub] onMessage from clientId="${clientId}" (${sender ? sender.username : 'unregistered'}):`,
    JSON.stringify(envelope)
  );
}

/**
 * Sends a message envelope to all active connections belonging to a target username.
 * @param {string} username - Recipient username to deliver the envelope to.
 * @param {object} envelope - Message envelope JSON object to send.
 * @returns {boolean} `true` if at least one active transport received the message, otherwise `false`.
 */
function sendToUser(username, envelope) {
  let delivered = false;
  for (const client of clients.values()) {
    if (client.username === username && client.transport && typeof client.transport.send === 'function') {
      client.transport.send(envelope);
      delivered = true;
    }
  }
  return delivered;
}

/**
 * Checks whether a given username currently has at least one registered connection.
 * @param {string} username - Username to check for active connection presence.
 * @returns {boolean} `true` if online in the hub map, otherwise `false`.
 */
function isOnline(username) {
  for (const client of clients.values()) {
    if (client.username === username) {
      return true;
    }
  }
  return false;
}

/**
 * Logs a labeled skeleton stub event with an associated payload for debugging.
 * @param {string} label - Short event name or category.
 * @param {*} payload - Event details or diagnostic data.
 * @returns {void} Writes formatted stub event output to console.
 */
function logStubEvent(label, payload) {
  console.log(`[hub stub] ${label}:`, payload);
}

module.exports = {
  connect,
  disconnect,
  onMessage,
  sendToUser,
  isOnline,
  logStubEvent,
};
