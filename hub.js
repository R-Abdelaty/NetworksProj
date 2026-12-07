const clients = new Map();

function connect(clientId, username, transport) {
  clients.set(clientId, { clientId, username, transport });
  console.log(`[hub stub] connect: user="${username}" clientId="${clientId}" total=${clients.size}`);
}

function disconnect(clientId) {
  const existing = clients.get(clientId);
  clients.delete(clientId);
  console.log(
    `[hub stub] disconnect: user="${existing ? existing.username : 'unknown'}" clientId="${clientId}" total=${clients.size}`
  );
}

function onMessage(clientId, envelope) {
  const sender = clients.get(clientId);
  console.log(
    `[hub stub] onMessage from clientId="${clientId}" (${sender ? sender.username : 'unregistered'}):`,
    JSON.stringify(envelope)
  );
}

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

function isOnline(username) {
  for (const client of clients.values()) {
    if (client.username === username) {
      return true;
    }
  }
  return false;
}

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
