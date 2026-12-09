// index.js (Hemida): starts the server. Run with `npm start`.
//
// One Node process, one TCP port (3000), three jobs:
//   1. Serves the phone web page (public/) over HTTP.
//   2. Protocol A: WebSocket at ws://<laptop-ip>:3000/ws      (ws.js)
//   3. Protocol B: HTTP POST + Server-Sent Events at /api/...  (sse.js)
// plus the live metrics at /api/metrics and /dashboard.
//
// It listens on 0.0.0.0 (every network card), not 127.0.0.1 (this laptop
// only), so phones on the same Wi-Fi can reach it at the laptop's LAN IP.

const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const hub = require('./core/hub');
const metrics = require('./core/metrics');
const wsProtocol = require('./protocols/ws');
const sseProtocol = require('./protocols/sse');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const publicDir = path.join(__dirname, '..', 'public');

const app = express();
app.use(express.json({ limit: '64kb' })); // POST bodies are JSON envelopes

// Health check: the Wi-Fi test in the app pings this to measure round trips.
app.get('/health', (req, res) => {
  res.json({ ok: true, time: Date.now() });
});

// Live numbers for the dashboard. In: nothing. Out: JSON snapshot.
app.get('/api/metrics', (req, res) => {
  res.json({ ...metrics.snapshot(), onlineUsers: hub.onlineUsers() });
});

// The dashboard page itself (it polls /api/metrics every second).
app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(publicDir, 'dashboard.html'));
});

sseProtocol.attach(app);         // /api/register, /api/login, /api/stream, /api/messages
app.use(express.static(publicDir));

// Express runs on top of Node's own HTTP server. ws.js needs that server
// (not the Express app) because a WebSocket starts as an HTTP "Upgrade" request.
const server = http.createServer(app);
wsProtocol.attach(server);       // /ws

// Lists this laptop's IPv4 addresses on the network (Wi-Fi, Ethernet), so we
// know which URL to open on the phones. Out: array like ['192.168.1.20'].
function lanAddresses() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) found.push(addr.address);
    }
  }
  return found;
}

server.listen(PORT, HOST, () => {
  console.log(`Server listening on ${HOST}:${PORT}`);
  for (const ip of lanAddresses()) {
    console.log(`  Phones:    http://${ip}:${PORT}`);
    console.log(`  Dashboard: http://${ip}:${PORT}/dashboard`);
  }
});

// Ctrl+C: close cleanly so the database file is left in a good state.
process.on('SIGINT', () => {
  console.log('\nShutting down');
  server.close();
  process.exit(0);
});
