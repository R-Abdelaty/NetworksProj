// hub-test.js (Hemida): checks hub.js routing with fake phones, no network.
// Uses a throwaway in-memory database. Run with: node tests/hub-test.js

process.env.CHAT_DB = ':memory:'; // must be set before db.js is loaded
const db = require('../server/store/db');
const hub = require('../server/core/hub');
const metrics = require('../server/core/metrics');

let failed = 0;
// Prints PASS or FAIL for one check.
function check(name, ok) {
  console.log(ok ? 'PASS' : 'FAIL', '-', name);
  if (!ok) failed++;
}

// A fake phone connection: it just remembers what the hub sent it.
function fakePhone(kind = 'ws') {
  const inbox = [];
  return { inbox, transport: { kind, send: (env) => inbox.push(env), close() {} } };
}

// Builds an envelope like a phone would send.
let n = 0;
function env(type, body, extra = {}) {
  return { v: 1, id: 'm' + (++n), type, to: null, groupId: null, body, ts: Date.now(), ...extra };
}
const ofType = (phone, type) => phone.inbox.filter((e) => e.type === type);

for (const u of ['ramy', 'justin', 'hemida', 'sheta']) db.createUser(u, 'secret1');

// --- connecting and presence ---
const ramy = fakePhone('ws');
const justin = fakePhone('sse');
hub.connect('c-ramy', 'Ramy', ramy.transport);     // typed with a capital: still "ramy"
hub.connect('c-justin', 'justin', justin.transport);
check('usernames are lowercased', hub.isOnline('ramy') && hub.isOnline('RAMY'));
check('new phone is told who is already online',
  ofType(justin, 'presence').some((p) => p.body.username === 'ramy' && p.body.online));
check('existing phones hear that a user came online',
  ofType(ramy, 'presence').some((p) => p.body.username === 'justin' && p.body.online));

// --- direct message: ack to sender, delivery to recipient ---
const dm = env('chat', 'hi justin', { to: 'justin', from: 'someone-else' });
hub.onMessage('c-ramy', dm);
const ack = ofType(ramy, 'ack').find((a) => a.body.id === dm.id);
check('sender gets an ack with a seq', ack && ack.body.seq > 0);
const got = ofType(justin, 'chat').filter((c) => c.id === dm.id);
check('recipient gets the message once', got.length === 1);
check('"from" comes from the login, not the phone', got[0].from === 'ramy');
check('delivered message carries seq and serverTs', got[0].seq === ack.body.seq && got[0].serverTs > 0);
check('cross-protocol works (ws sender, sse receiver)', got.length === 1);

// --- duplicate (retry with the same id) ---
hub.onMessage('c-ramy', { ...dm });
const acks = ofType(ramy, 'ack').filter((a) => a.body.id === dm.id);
check('retry is acked again with the same seq', acks.length === 2 && acks[1].body.seq === acks[0].body.seq);
check('retry is NOT delivered again', ofType(justin, 'chat').filter((c) => c.id === dm.id).length === 1);

// --- bad messages get an error, not a crash ---
hub.onMessage('c-ramy', env('chat', 'nobody', { to: 'ghost' }));
check('DM to unknown user -> UNKNOWN_USER', ofType(ramy, 'error').some((e) => e.body.code === 'UNKNOWN_USER'));
hub.onMessage('c-ramy', env('chat', '', { to: 'justin' }));
check('empty text -> BAD_FORMAT', ofType(ramy, 'error').some((e) => e.body.code === 'BAD_FORMAT'));
hub.onMessage('c-ramy', env('chat', 'both', { to: 'justin', groupId: 'g' }));
check('both "to" and "groupId" -> BAD_FORMAT', ofType(ramy, 'error').filter((e) => e.body.code === 'BAD_FORMAT').length === 2);
check('error says which message failed', ofType(ramy, 'error').every((e) => typeof e.body.id === 'string'));

// --- groups ---
hub.onMessage('c-ramy', env('group_create', { name: 'Team', members: ['justin', 'hemida'] }));
const info = ofType(justin, 'group_info')[0];
check('group_info sent to members', info && info.body.name === 'Team' && info.body.members.length === 3);
check('group_create is acked', ofType(ramy, 'ack').length === 3);

const gm = env('chat', 'hello team', { groupId: info.body.groupId });
hub.onMessage('c-justin', gm);
check('group message reaches other members', ofType(ramy, 'chat').some((c) => c.id === gm.id));

const sheta = fakePhone('ws');
hub.connect('c-sheta', 'sheta', sheta.transport);
hub.onMessage('c-sheta', env('chat', 'let me in', { groupId: info.body.groupId }));
check('non-member gets NOT_MEMBER', ofType(sheta, 'error').some((e) => e.body.code === 'NOT_MEMBER'));

// --- offline sync ---
const hemida = fakePhone('ws');
hub.connect('c-hemida', 'hemida', hemida.transport);   // was offline the whole time
hub.onMessage('c-hemida', env('sync', { sinceSeq: 0 }));
check('sync sends group_info first', hemida.inbox.findIndex((e) => e.type === 'group_info')
  < hemida.inbox.findIndex((e) => e.type === 'chat'));
check('sync returns the missed group message', ofType(hemida, 'chat').some((c) => c.id === gm.id));
check('sync does not leak DMs between others', !ofType(hemida, 'chat').some((c) => c.id === dm.id));

// --- several devices, disconnects ---
const ramy2 = fakePhone('sse');
hub.connect('c-ramy2', 'ramy', ramy2.transport);
const dm2 = env('chat', 'to both of your phones', { to: 'ramy' });
hub.onMessage('c-justin', dm2);
check('message reaches every device of a user',
  ofType(ramy, 'chat').some((c) => c.id === dm2.id) && ofType(ramy2, 'chat').some((c) => c.id === dm2.id));

const before = ofType(justin, 'presence').length;
hub.disconnect('c-ramy2');
check('no "offline" while another device is still connected', ofType(justin, 'presence').length === before);
hub.disconnect('c-ramy');
check('"offline" when the last device leaves',
  ofType(justin, 'presence').some((p) => p.body.username === 'ramy' && p.body.online === false));
hub.disconnect('c-ramy');           // twice
hub.disconnect('never-existed');    // unknown
check('disconnecting twice or unknown ids does not throw', true);

// --- a broken phone doesn't hurt the others ---
hub.connect('c-broken', 'ramy', { kind: 'ws', send() { throw new Error('socket gone'); }, close() {} });
const dm3 = env('chat', 'still works', { to: 'hemida' });
hub.onMessage('c-justin', dm3);
check('broken connection is dropped, others keep working',
  !hub.isOnline('ramy') && ofType(hemida, 'chat').some((c) => c.id === dm3.id));

// --- metrics ---
const m = metrics.snapshot();
check('metrics count open connections per protocol', m.activeConnections.ws === 2 && m.activeConnections.sse === 1);
check('metrics count incoming messages', m.totalMessages >= 10);

console.log(failed === 0 ? '\nAll checks passed' : '\n' + failed + ' check(s) failed');
process.exitCode = failed === 0 ? 0 : 1;
