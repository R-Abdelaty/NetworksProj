-- schema.sql: the SQLite tables behind db.js.
-- db.js runs this file every time the server starts. "IF NOT EXISTS" makes
-- that safe: tables are created the first time and left alone after that.

-- One row per registered user. We never store the password itself, only a
-- random salt and the scrypt hash of (password + salt).
CREATE TABLE IF NOT EXISTS users (
  username   TEXT PRIMARY KEY,           -- lowercase, unique
  salt       TEXT NOT NULL,              -- hex, random per user
  hash       TEXT NOT NULL,              -- hex, scrypt(password, salt)
  created_at INTEGER NOT NULL            -- ms since epoch
);

-- Login tokens. A token is handed out on login/register and the client keeps
-- it in localStorage. Stored here (not in memory) so a server restart does not
-- log everyone out.
CREATE TABLE IF NOT EXISTS tokens (
  token      TEXT PRIMARY KEY,           -- 64 random hex characters
  username   TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);

-- Every chat message ever sent. This table is what makes the reliability
-- rules in AGENTS.md work:
--   * seq is AUTOINCREMENT, so every stored message gets a bigger number
--     than the one before. Clients remember the highest seq they have seen
--     and ask for "everything after it" when they reconnect.
--   * id is UNIQUE. The client makes the id, and a retry reuses it, so
--     "INSERT OR IGNORE" quietly refuses a second copy of the same message.
CREATE TABLE IF NOT EXISTS messages (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,       -- client-made UUID
  type       TEXT NOT NULL,              -- normally 'chat'
  from_user  TEXT NOT NULL,              -- set by the server from the token
  to_user    TEXT,                       -- recipient of a direct message, else NULL
  group_id   TEXT,                       -- group of a group message, else NULL
  body       TEXT NOT NULL,              -- the envelope's body, saved as JSON text
  ts         INTEGER NOT NULL,           -- client send time
  server_ts  INTEGER NOT NULL            -- time the server stored it
);

-- Groups and who is in them.
CREATE TABLE IF NOT EXISTS groups (
  group_id   TEXT PRIMARY KEY,           -- UUID
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id   TEXT NOT NULL REFERENCES groups(group_id),
  username   TEXT NOT NULL REFERENCES users(username),
  PRIMARY KEY (group_id, username)       -- a user is in a group at most once
);
