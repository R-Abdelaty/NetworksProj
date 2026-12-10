// db.js: SQLite storage for users, tokens, messages and groups. Only the server calls it.
// better-sqlite3 is synchronous: every function returns its result directly.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

// Tests set CHAT_DB=':memory:' for a throwaway database.
const DB_PATH = process.env.CHAT_DB || path.join(__dirname, '..', '..', 'data', 'chat.db');
if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('foreign_keys = ON');
// WAL + synchronous=NORMAL: no disk wait per insert (~50 -> ~3000 msgs/s).
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

// --- users -------------------------------------------------------------------

const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const MIN_PASSWORD = 4;

// Lowercase + trim, so "Ramy" and "ramy" are one account.
function normalize(username) {
  return String(username ?? '').trim().toLowerCase();
}

// scrypt is slow on purpose (hard to brute-force); the salt makes equal passwords hash differently.
function hashPassword(password, saltHex) {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

const insertUser = db.prepare('INSERT INTO users (username, salt, hash, created_at) VALUES (?, ?, ?, ?)');
const selectUser = db.prepare('SELECT username, salt, hash FROM users WHERE username = ?');

// Returns { ok: true, username } or { ok: false, error: BAD_USERNAME | BAD_PASSWORD | USERNAME_TAKEN }.
function createUser(username, password) {
  const name = normalize(username);
  if (!USERNAME_RE.test(name)) return { ok: false, error: 'BAD_USERNAME' };
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return { ok: false, error: 'BAD_PASSWORD' };
  if (selectUser.get(name)) return { ok: false, error: 'USERNAME_TAKEN' };

  const salt = crypto.randomBytes(16).toString('hex');
  insertUser.run(name, salt, hashPassword(password, salt), Date.now());
  return { ok: true, username: name };
}

// True if the password matches. timingSafeEqual stops timing attacks.
function verifyUser(username, password) {
  const row = selectUser.get(normalize(username));
  if (!row || typeof password !== 'string') return false;
  return crypto.timingSafeEqual(
    Buffer.from(hashPassword(password, row.salt), 'hex'),
    Buffer.from(row.hash, 'hex'),
  );
}

function userExists(username) {
  return !!selectUser.get(normalize(username));
}

// --- tokens ------------------------------------------------------------------

const insertToken = db.prepare('INSERT INTO tokens (token, username, created_at) VALUES (?, ?, ?)');
const selectToken = db.prepare('SELECT username FROM tokens WHERE token = ?');

// New random 256-bit token (64 hex chars).
function createToken(username) {
  const token = crypto.randomBytes(32).toString('hex');
  insertToken.run(token, normalize(username), Date.now());
  return token;
}

// Username for a token, or null.
function userFromToken(token) {
  if (typeof token !== 'string') return null;
  return selectToken.get(token)?.username ?? null;
}

// --- messages ----------------------------------------------------------------

// OR IGNORE: a retry with an existing id inserts nothing (dedup).
const insertMessage = db.prepare(`
  INSERT OR IGNORE INTO messages (id, type, from_user, to_user, group_id, body, ts, server_ts)
  VALUES (@id, @type, @from, @to, @groupId, @body, @ts, @serverTs)
`);
const selectMessageById = db.prepare('SELECT seq, server_ts FROM messages WHERE id = ?');

// Saves a message (env.from must already be set by the server).
// Returns { seq, serverTs, duplicate }; a duplicate returns the original seq/serverTs.
function saveMessage(env) {
  const serverTs = Date.now();
  const result = insertMessage.run({
    id: env.id,
    type: env.type,
    from: normalize(env.from),
    to: env.to == null ? null : normalize(env.to),
    groupId: env.groupId ?? null,
    body: JSON.stringify(env.body),
    ts: env.ts,
    serverTs,
  });
  if (result.changes === 1) return { seq: Number(result.lastInsertRowid), serverTs, duplicate: false };

  const old = selectMessageById.get(env.id);
  return { seq: old.seq, serverTs: old.server_ts, duplicate: true };
}

// Messages after sinceSeq that the user may see: DMs to/from them and their groups' messages.
const selectSince = db.prepare(`
  SELECT * FROM messages
  WHERE seq > @sinceSeq
    AND (to_user = @user
         OR from_user = @user
         OR group_id IN (SELECT group_id FROM group_members WHERE username = @user))
  ORDER BY seq
`);

// Offline sync and history. sinceSeq 0 = full history. Returns envelopes ordered by seq.
function getMessagesSince(username, sinceSeq) {
  return selectSince.all({ user: normalize(username), sinceSeq: Number(sinceSeq) || 0 }).map((row) => ({
    v: 1,
    id: row.id,
    type: row.type,
    from: row.from_user,
    to: row.to_user,
    groupId: row.group_id,
    body: JSON.parse(row.body),
    ts: row.ts,
    seq: row.seq,
    serverTs: row.server_ts,
  }));
}

// --- groups ------------------------------------------------------------------

const insertGroup = db.prepare('INSERT INTO groups (group_id, name, created_at) VALUES (?, ?, ?)');
const insertMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, username) VALUES (?, ?)');
const selectMembers = db.prepare('SELECT username FROM group_members WHERE group_id = ? ORDER BY username');
const selectUserGroups = db.prepare(`
  SELECT g.group_id, g.name FROM groups g
  JOIN group_members m ON m.group_id = g.group_id
  WHERE m.username = ?
  ORDER BY g.created_at
`);

// Group and members are saved together or not at all.
const insertGroupWithMembers = db.transaction((groupId, name, members) => {
  insertGroup.run(groupId, name, Date.now());
  for (const m of members) insertMember.run(groupId, m);
});

// Creates a group (caller includes the creator). Returns the groupId.
// Throws an Error with code UNKNOWN_USER if a member isn't registered.
function createGroup(name, members) {
  const unique = [...new Set(members.map(normalize))];
  const unknown = unique.find((m) => !userExists(m));
  if (unknown) {
    const err = new Error('Unknown user: ' + unknown);
    err.code = 'UNKNOWN_USER';
    throw err;
  }
  const groupId = crypto.randomUUID();
  insertGroupWithMembers(groupId, String(name).trim() || 'Group', unique);
  return groupId;
}

// Usernames in a group (empty if it doesn't exist).
function getGroupMembers(groupId) {
  return selectMembers.all(groupId).map((r) => r.username);
}

// A user's groups as group_info bodies: [{ groupId, name, members }].
function getUserGroups(username) {
  return selectUserGroups.all(normalize(username)).map((g) => ({
    groupId: g.group_id,
    name: g.name,
    members: getGroupMembers(g.group_id),
  }));
}

module.exports = {
  normalizeUsername: normalize,
  createUser, verifyUser, userExists,
  createToken, userFromToken,
  saveMessage, getMessagesSince,
  createGroup, getGroupMembers, getUserGroups,
};
