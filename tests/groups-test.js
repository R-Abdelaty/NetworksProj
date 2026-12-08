// groups-test.js: checks server/core/groups.js against a throwaway in-memory
// database, so the real data/chat.db is never touched.
// Run with: node tests/groups-test.js

process.env.CHAT_DB = ':memory:'; // must be set before db.js is loaded
const db = require('../server/store/db');
const groups = require('../server/core/groups');

let failed = 0;
// Prints PASS or FAIL for one check.
function check(name, ok) {
  console.log(ok ? 'PASS' : 'FAIL', '-', name);
  if (!ok) failed++;
}

// Runs fn and returns the error code it throws, or null if it doesn't throw.
function codeOf(fn) {
  try { fn(); return null; } catch (err) { return err.code || 'NO_CODE'; }
}

db.createUser('justin', 'pass1');
db.createUser('ramy', 'pass2');
db.createUser('hemida', 'pass3');
db.createUser('sheta', 'pass4');

// --- checking group_create bodies ---
const clean = groups.cleanGroupRequest('justin', { name: '  Team  ', members: ['Ramy', 'ramy', 'hemida', ' '] });
check('name is trimmed', clean.name === 'Team');
check('creator added, repeats and blanks dropped', clean.members.join() === 'justin,ramy,hemida');
check('missing body rejected', codeOf(() => groups.cleanGroupRequest('justin', null)) === 'BAD_FORMAT');
check('empty name rejected', codeOf(() => groups.cleanGroupRequest('justin', { name: ' ', members: ['ramy'] })) === 'BAD_FORMAT');
check('members must be a list', codeOf(() => groups.cleanGroupRequest('justin', { name: 'x', members: 'ramy' })) === 'BAD_FORMAT');
check('group with only yourself rejected', codeOf(() => groups.cleanGroupRequest('justin', { name: 'x', members: ['justin'] })) === 'BAD_FORMAT');

// --- creating a group sends group_info to every member ---
const sent = []; // [username, envelope] pairs the fake hub "sent"
const fakeSendToUser = (user, env) => sent.push([user, env]);
const createEnv = { from: 'justin', type: 'group_create', body: { name: 'Project', members: ['ramy', 'hemida'] } };
const info = groups.handleGroupCreate(createEnv, fakeSendToUser);

check('group gets an id', typeof info.groupId === 'string' && info.groupId.length > 0);
check('members are stored', info.members.join() === 'hemida,justin,ramy');
check('one group_info per member', sent.length === 3);
check('every group_info has the right type and body',
  sent.every(([, env]) => env.type === 'group_info' && env.v === 1 && env.body.groupId === info.groupId));
check('group_info goes to each member',
  sent.map(([user]) => user).sort().join() === 'hemida,justin,ramy');

check('unknown member rejected with UNKNOWN_USER',
  codeOf(() => groups.handleGroupCreate({ from: 'justin', body: { name: 'x', members: ['ghost'] } }, fakeSendToUser)) === 'UNKNOWN_USER');

// --- who receives a group message ---
check('member is a member', groups.isMember(info.groupId, 'Ramy') === true);
check('non-member is not', groups.isMember(info.groupId, 'sheta') === false);
check('recipients are all members',
  groups.groupRecipients(info.groupId, 'ramy').join() === 'hemida,justin,ramy');
check('non-member cannot post (NOT_MEMBER)',
  codeOf(() => groups.groupRecipients(info.groupId, 'sheta')) === 'NOT_MEMBER');
check('unknown group gives NOT_MEMBER',
  codeOf(() => groups.groupRecipients('no-such-group', 'justin')) === 'NOT_MEMBER');

// --- a reconnecting phone learns its groups ---
const toPhone = [];
const count = groups.sendUserGroups('hemida', (env) => toPhone.push(env));
check('sendUserGroups sends one group_info per group', count === 1 && toPhone.length === 1);
check('it carries the group name', toPhone[0].body.name === 'Project');
check('user in no groups gets nothing', groups.sendUserGroups('sheta', () => {}) === 0);

console.log(failed === 0 ? '\nAll group tests passed.' : `\n${failed} test(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
