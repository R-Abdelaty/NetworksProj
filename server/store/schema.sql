-- schema.sql: tables for db.js. Run on every start; IF NOT EXISTS makes that safe.

-- Passwords are never stored, only a salt and scrypt(password, salt).
CREATE TABLE IF NOT EXISTS users (
  username   TEXT PRIMARY KEY,   -- lowercase
  salt       TEXT NOT NULL,      -- hex
  hash       TEXT NOT NULL,      -- hex
  created_at INTEGER NOT NULL
);

-- Login tokens, kept here so a server restart doesn't log anyone out.
CREATE TABLE IF NOT EXISTS tokens (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL REFERENCES users(username),
  created_at INTEGER NOT NULL
);

-- seq orders messages for sync; UNIQUE id makes INSERT OR IGNORE drop retries.
CREATE TABLE IF NOT EXISTS messages (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,  -- client-made
  type       TEXT NOT NULL,
  from_user  TEXT NOT NULL,         -- set by the server from the token
  to_user    TEXT,                  -- DM recipient, else NULL
  group_id   TEXT,                  -- group, else NULL
  body       TEXT NOT NULL,         -- JSON
  ts         INTEGER NOT NULL,      -- client send time
  server_ts  INTEGER NOT NULL       -- server store time
);

CREATE TABLE IF NOT EXISTS groups (
  group_id   TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id   TEXT NOT NULL REFERENCES groups(group_id),
  username   TEXT NOT NULL REFERENCES users(username),
  PRIMARY KEY (group_id, username)
);
