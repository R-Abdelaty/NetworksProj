const path = require('path');
const http = require('http');
const express = require('express');
const hub = require('./core/hub');

const PORT = 3000;
const HOST = '0.0.0.0';

const app = express();
app.use(express.json());

const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'csen503-chat-skeleton' });
});

const server = http.createServer(app);

server.on('upgrade', (req, socket) => {
  hub.logStubEvent('upgrade_attempt', { url: req.url });
  socket.destroy();
});

server.listen(PORT, HOST, () => {
  console.log(`[server/index.js] Listening on http://0.0.0.0:${PORT} (LAN access enabled)`);
});
