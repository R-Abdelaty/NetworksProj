// db-test.js: checks db.js against a throwaway in-memory database, so the
// real data/chat.db is never touched. Run with: node tests/db-test.js

process.env.CHAT_DB = ':memory:'; // must be set before db.js is loaded
const db = require('../server/store/db');

let failed = 0;
// Prints PASS or FAIL for one check.
function check(name, ok) {
  console.log(ok ? 'PASS' : 'FAIL', '-', name);
  if (!ok) failed++;
}

// Builds a chat envelope like the hub would hand to saveMessage.
function chat(id, from, to, groupId, body) {
  return { v: 1, id, type: 'chat', from, to, groupId, body, ts: Date.now() };
}

// --- users and passwords ---
check('register ramy, stored in lowercase', db.createUser('Ramy', 'secret1').username === 'ramy');
check('normalizeUsername lowercases and trims', db.normalizeUsername('  RaMy ') === 'ramy');
check('register justin', db.createUser('justin', 'secret2').ok);
check('register hemida', db.createUser('hemida', 'secret3').ok);
check('same name in other case is taken', db.createUser('RAMY', 'x1234').error === 'USERNAME_TAKEN');
check('too short username rejected', db.createUser('ab', 'secret').error === 'BAD_USERNAME');
check('too short password rejected', db.createUser('sheta', '12').error === 'BAD_PASSWORD');
check('right password accepted', db.verifyUser('ramy', 'secret1') === true);
check('wrong password rejected', db.verifyUser('ramy', 'nope') === false);
check('unknown user rejected', db.verifyUser('ghost', 'secret1') === false);

// --- tokens ---
const token = db.createToken('ramy');
check('token maps back to user', db.userFromToken(token) === 'ramy');
check('unknown token gives null', db.userFromToken('made-up') === null);

// --- messages, duplicates and seq ---
const first = db.saveMessage(chat('m1', 'ramy', 'justin', null, 'hi justin'));
check('first save is not a duplicate', first.duplicate === false && first.seq > 0);

const retry = db.saveMessage(chat('m1', 'ramy', 'justin', null, 'hi justin'));
check('retry with same id is a duplicate', retry.duplicate === true);
check('retry returns the original seq and serverTs',
  retry.seq === first.seq && retry.serverTs === first.serverTs);

const second = db.saveMessage(chat('m2', 'justin', 'ramy', null, 'hey ramy'));
check('seq keeps increasing', second.seq > first.seq);

// --- offline sync ---
const justinAll = db.getMessagesSince('justin', 0);
check('justin sees both DMs once each', justinAll.length === 2);
check('stored envelope comes back intact',
  justinAll[0].body === 'hi justin' && justinAll[0].from === 'ramy' && justinAll[0].seq === first.seq);
check('sinceSeq skips what the client already has',
  db.getMessagesSince('justin', first.seq).length === 1);
check('hemida sees none of the DMs', db.getMessagesSince('hemida', 0).length === 0);

// --- groups ---
const groupId = db.createGroup('Team', ['ramy', 'justin', 'ramy']);
check('group members, repeats dropped', db.getGroupMembers(groupId).join(',') === 'justin,ramy');

db.saveMessage(chat('g1', 'justin', null, groupId, 'hello team'));
check('group member gets the group message',
  db.getMessagesSince('ramy', second.seq).some(m => m.id === 'g1'));
check('non-member does not', db.getMessagesSince('hemida', 0).length === 0);
check('getUserGroups lists the group', db.getUserGroups('ramy')[0].name === 'Team');

let threw = false;
try { db.createGroup('Bad', ['ramy', 'ghost']); } catch (e) { threw = e.code === 'UNKNOWN_USER'; }
check('group with unknown member is refused', threw);

console.log(failed === 0 ? '\nAll checks passed' : '\n' + failed + ' check(s) failed');
process.exitCode = failed === 0 ? 0 : 1;
