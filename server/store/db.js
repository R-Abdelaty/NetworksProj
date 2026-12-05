// db.js: everything the server keeps on disk, in one SQLite file.
// Users and passwords, login tokens, every chat message, and groups.
// The hub calls these functions; nothing else talks to the database.
//
// better-sqlite3 is synchronous: each call runs the query and returns the
// result directly, no callbacks or promises. SQLite is fast enough on one
// laptop that this is simpler and still quick.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

// Where the database file lives. Tests set CHAT_DB=':memory:' to get a
// throwaway database that disappears when the process ends.
const DB_PATH = process.env.CHAT_DB || path.join(__dirname, '..', '..', 'data', 'chat.db');

if (DB_PATH !== ':memory:') {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true }); // make data/ if missing
}

const db = new Database(DB_PATH);
db.pragma('foreign_keys = ON'); // SQLite ignores REFERENCES unless this is on
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')); // create tables

// ---------------------------------------------------------------------------
// Users and passwords
// ---------------------------------------------------------------------------

// Usernames: 3 to 20 letters, digits or underscores. Stored in lowercase so
// "Ramy" and "ramy" are the same account.
const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const MIN_PASSWORD = 4;

// Cleans up a username the same way everywhere. In: anything. Out: string.
function normalize(username) {
  return String(username ?? '').trim().toLowerCase();
}

// Hashes a password with scrypt, a deliberately slow hash, so a stolen
// database can't be brute-forced quickly. The salt makes two users with the
// same password get different hashes.
// In: password string, salt as hex. Out: hash as hex (64 bytes).
function hashPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

const insertUser = db.prepare(
  'INSERT INTO users (username, salt, hash, created_at) VALUES (?, ?, ?, ?)'
);
const selectUser = db.prepare('SELECT username, salt, hash FROM users WHERE username = ?');

// Registers a new user.
// In: username, password. Out: { ok: true } or { ok: false, error: CODE }.
// CODE is BAD_USERNAME, BAD_PASSWORD or USERNAME_TAKEN.
function createUser(username, password) {
  const name = normalize(username);
  if (!USERNAME_RE.test(name)) return { ok: false, error: 'BAD_USERNAME' };
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return { ok: false, error: 'BAD_PASSWORD' };
  }
  if (selectUser.get(name)) return { ok: false, error: 'USERNAME_TAKEN' };

  const salt = crypto.randomBytes(16).toString('hex');
  insertUser.run(name, salt, hashPassword(password, salt), Date.now());
  return { ok: true };
}

// Checks a login. In: username, password. Out: true if they match.
function verifyUser(username, password) {
  const row = selectUser.get(normalize(username));
  if (!row || typeof password !== 'string') return false;
  const attempt = Buffer.from(hashPassword(password, row.salt), 'hex');
  const stored = Buffer.from(row.hash, 'hex');
  // timingSafeEqual takes the same time whether the first or last byte
  // differs, so an attacker can't guess the hash byte by byte from timing.
  return crypto.timingSafeEqual(attempt, stored);
}

// Tells whether an account exists, e.g. before sending it a direct message.
// In: username. Out: true or false.
function userExists(username) {
  return !!selectUser.get(normalize(username));
}

// ---------------------------------------------------------------------------
// Login tokens
// ---------------------------------------------------------------------------

const insertToken = db.prepare('INSERT INTO tokens (token, username, created_at) VALUES (?, ?, ?)');
const selectToken = db.prepare('SELECT username FROM tokens WHERE token = ?');

// Makes a new login token after a successful login or register.
// In: username. Out: a random 64-character hex string.
function createToken(username) {
  const token = crypto.randomBytes(32).toString('hex');
  insertToken.run(token, normalize(username), Date.now());
  return token;
}

// Looks up who a token belongs to. The adapters call this on every
// connection and every HTTP request instead of asking for the password again.
// In: token. Out: username, or null if the token is unknown.
function userFromToken(token) {
  if (typeof token !== 'string') return null;
  const row = selectToken.get(token);
  return row ? row.username : null;
}

module.exports = {
  createUser, verifyUser, userExists,
  createToken, userFromToken,
};
