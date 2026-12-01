// codec-test.js: quick checks that codec.js accepts good messages
// and rejects bad ones. Run with: node tests/codec-test.js

const { encode, decode } = require('../server/protocols/codec');

// Runs one check and prints whether it passed.
function check(name, raw, shouldPass) {
  try {
    decode(raw);
    console.log(shouldPass ? 'PASS' : 'FAIL', '-', name, '(accepted)');
  } catch (err) {
    console.log(shouldPass ? 'FAIL' : 'PASS', '-', name, '(rejected:', err.code + ')');
  }
}

const good = { v: 1, id: 'abc-1', type: 'chat', to: 'justin', groupId: null, body: 'hello', ts: Date.now() };

check('good chat message', JSON.stringify(good), true);
check('not JSON at all', 'hello there', false);
check('wrong version', JSON.stringify({ ...good, v: 2 }), false);
check('unknown type', JSON.stringify({ ...good, type: 'dance' }), false);
check('missing id', JSON.stringify({ ...good, id: undefined }), false);
check('"to" is a number', JSON.stringify({ ...good, to: 5 }), false);

console.log('encode works:', encode(good).length > 0);
