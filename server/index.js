/**
 * @file server/index.js
 * @description Entry point for the CSEN 503 Real-Time Messaging System server skeleton.
 * Sets up the Express HTTP server, serves static client files from `public/`, exposes a
 * basic `/health` endpoint, logs WebSocket upgrade attempts via the hub stub, and listens
 * on `0.0.0.0:3000` so devices on the same Wi-Fi LAN can reach it.
 *
 * Inputs: HTTP requests to static assets or `/health`, and TCP/HTTP upgrade requests.
 * Outputs: Static web files, JSON health responses (`{ ok: true, service: ... }`), or
 *   destroyed upgrade sockets after stub logging.
 */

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

/**
 * Handles health check requests to verify the server skeleton is running.
 * @param {import('express').Request} req - Incoming HTTP GET request.
 * @param {import('express').Response} res - Express response object.
 * @returns {void} Sends a JSON status object with HTTP 200.
 */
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
