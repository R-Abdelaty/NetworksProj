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

// Speed: by default SQLite waits for the disk to confirm EVERY insert
// (~20 ms each on this laptop, so only ~50 messages/s). WAL ("write-ahead
// log") appends new rows to a side file and merges them later, and
// synchronous = NORMAL skips the wait on each insert. Measured: ~3000
// messages/s and 0.3 ms average ack. A crash of the server process still
// loses nothing; only a power cut could lose the last few hundred ms.
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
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
// In: username, password.
// Out: { ok: true, username } with the cleaned (lowercase) name the account is
// stored under, or { ok: false, error: CODE }.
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
  return { ok: true, username: name };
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

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

// "OR IGNORE": if a row with the same id already exists, do nothing instead
// of failing. That is how a retried message is stored only once.
const insertMessage = db.prepare(`
  INSERT OR IGNORE INTO messages (id, type, from_user, to_user, group_id, body, ts, server_ts)
  VALUES (@id, @type, @from, @to, @groupId, @body, @ts, @serverTs)
`);
const selectMessageById = db.prepare('SELECT seq, server_ts FROM messages WHERE id = ?');

// Saves a message, or recognises it as a retry of one already saved.
// In: an envelope whose "from" the hub has already set from the token.
// Out: { seq, serverTs, duplicate }. For a duplicate, seq and serverTs are
// the ORIGINAL values, so the hub can re-send exactly the same ack.
function saveMessage(env) {
  const serverTs = Date.now();
  const result = insertMessage.run({
    id: env.id,
    type: env.type,
    from: normalize(env.from),
    to: env.to == null ? null : normalize(env.to),
    groupId: env.groupId ?? null,
    body: JSON.stringify(env.body), // keeps text and objects exactly as sent
    ts: env.ts,
    serverTs,
  });

  if (result.changes === 1) {
    // A new row was inserted; SQLite gave it the next seq.
    return { seq: Number(result.lastInsertRowid), serverTs, duplicate: false };
  }
  // Nothing was inserted, so this id was already stored: a retry.
  const old = selectMessageById.get(env.id);
  return { seq: old.seq, serverTs: old.server_ts, duplicate: true };
}

// Every message after sinceSeq that this user should see: DMs sent to them,
// messages they sent themselves (so history shows up on a new device), and
// messages in any group they are a member of. Oldest first.
const selectSince = db.prepare(`
  SELECT * FROM messages
  WHERE seq > @sinceSeq
    AND (to_user = @user
         OR from_user = @user
         OR group_id IN (SELECT group_id FROM group_members WHERE username = @user))
  ORDER BY seq
`);

// Turns a database row back into a protocol envelope.
function rowToEnvelope(row) {
  return {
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
  };
}

// Used for offline sync and for loading history.
// In: username, the highest seq the client has (0 = everything).
// Out: array of envelopes, ordered by seq.
function getMessagesSince(username, sinceSeq) {
  const rows = selectSince.all({ user: normalize(username), sinceSeq: Number(sinceSeq) || 0 });
  return rows.map(rowToEnvelope);
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

const insertGroup = db.prepare('INSERT INTO groups (group_id, name, created_at) VALUES (?, ?, ?)');
const insertMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, username) VALUES (?, ?)');
const selectMembers = db.prepare('SELECT username FROM group_members WHERE group_id = ? ORDER BY username');
const selectUserGroups = db.prepare(`
  SELECT g.group_id, g.name FROM groups g
  JOIN group_members m ON m.group_id = g.group_id
  WHERE m.username = ?
  ORDER BY g.created_at
`);

// db.transaction wraps the inserts so the group and all its members are
// saved together, or not at all if something fails halfway.
const insertGroupWithMembers = db.transaction((groupId, name, members) => {
  insertGroup.run(groupId, name, Date.now());
  for (const m of members) insertMember.run(groupId, m);
});

// Creates a group. The caller (hub) should include the creator in members.
// In: group name, array of usernames.
// Out: the new groupId (UUID).
// Throws an Error with code 'UNKNOWN_USER' if a member is not registered.
function createGroup(name, members) {
  const unique = [...new Set(members.map(normalize))]; // drop repeats
  for (const m of unique) {
    if (!userExists(m)) {
      const err = new Error('Unknown user: ' + m);
      err.code = 'UNKNOWN_USER';
      throw err;
    }
  }
  const groupId = crypto.randomUUID();
  insertGroupWithMembers(groupId, String(name).trim() || 'Group', unique);
  return groupId;
}

// In: groupId. Out: array of usernames (empty if the group doesn't exist).
function getGroupMembers(groupId) {
  return selectMembers.all(groupId).map(r => r.username);
}

// All groups a user belongs to, so a reconnecting client can learn about
// groups that were created while it was offline.
// In: username. Out: array of { groupId, name, members }, the same shape as
// a group_info body.
function getUserGroups(username) {
  return selectUserGroups.all(normalize(username)).map(g => ({
    groupId: g.group_id,
    name: g.name,
    members: getGroupMembers(g.group_id),
  }));
}

module.exports = {
  normalizeUsername: normalize, // adapters use it so the hub tracks "ramy", never "Ramy"
  createUser, verifyUser, userExists,
  createToken, userFromToken,
  saveMessage, getMessagesSince,
  createGroup, getGroupMembers, getUserGroups,
};
