// storage.js (Ramy): Feature 1 comparison. Saves N messages one at a time (like the server does)
// with SQLite's default mode and with WAL mode, and prints how fast each is.
// Run: node tests/perf/storage.js [count]   (no server needed)

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const COUNT = Number(process.argv[2]) || 1000;
const SCHEMA = fs.readFileSync(path.join(__dirname, '..', '..', 'server', 'store', 'schema.sql'), 'utf8');

// Same insert as db.js saveMessage.
const INSERT = `INSERT OR IGNORE INTO messages (id, type, from_user, to_user, group_id, body, ts, server_ts)
                VALUES (?, 'chat', 'lat_a', 'lat_b', NULL, ?, ?, ?)`;

// Saves COUNT messages in a fresh database file using the given pragmas.
// Returns { perSec, avgMs, p95Ms }.
function run(pragmas) {
  const file = path.join(os.tmpdir(), 'storage-test-' + crypto.randomBytes(4).toString('hex') + '.db');
  const db = new Database(file);
  pragmas.forEach((p) => db.pragma(p));
  db.exec(SCHEMA);
  const insert = db.prepare(INSERT);

  const times = [];
  const start = performance.now();
  for (let i = 0; i < COUNT; i++) {
    const t = performance.now();
    insert.run(crypto.randomBytes(16).toString('hex'), JSON.stringify('message ' + i), Date.now(), Date.now());
    times.push(performance.now() - t);
  }
  const totalMs = performance.now() - start;

  db.close();
  for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });

  times.sort((a, b) => a - b);
  const r = (x) => Math.round(x * 100) / 100;
  return {
    perSec: Math.round(COUNT / (totalMs / 1000)),
    avgMs: r(totalMs / COUNT),
    p95Ms: r(times[Math.floor(COUNT * 0.95)]),
  };
}

console.log('Saving', COUNT, 'messages one at a time\n');
const def = run(['journal_mode = DELETE', 'synchronous = FULL']);
console.log('Default (waits for disk on every save):', def);
const wal = run(['journal_mode = WAL', 'synchronous = NORMAL']);
console.log('WAL (our setting):                     ', wal);
console.log('\nWAL is', Math.round(wal.perSec / def.perSec) + 'x faster');
