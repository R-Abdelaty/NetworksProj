// codec.js: turns message objects into text (encode) and back (decode),
// checking that every message follows the envelope format in AGENTS.md.
class ProtocolError extends Error {
  constructor(code, message) {
    super(message);          // keep the normal error message
    this.name = 'ProtocolError';
    this.code = code;        // our extra field
  }
}


const VERSION = 1;

// Every message type allowed in our protocol
// "auth" is the token login used as the first WebSocket frame 
const TYPES = new Set([
  'register', 'login', 'auth', 'auth_ok',
  'chat', 'ack', 'sync',
  'group_create', 'group_info',
  'presence', 'error',
]);

// rules to check
function validate(env) {
  // Must be a real object, not null, a number, or a list
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    throw new ProtocolError('BAD_FORMAT', 'Message must be a JSON object');
  }
  if (env.v !== VERSION) {
    throw new ProtocolError('BAD_FORMAT', 'Unsupported version');
  }
  if (!TYPES.has(env.type)) {
    throw new ProtocolError('BAD_FORMAT', 'Unknown type: ' + env.type);
  }
  if (typeof env.id !== 'string' || env.id === '') {
    throw new ProtocolError('BAD_FORMAT', '"id" must be a non-empty string');
  }
  if (typeof env.ts !== 'number') {
    throw new ProtocolError('BAD_FORMAT', '"ts" must be a number');
  }
  if (!('body' in env)) {
    throw new ProtocolError('BAD_FORMAT', 'Missing "body"');
  }
  for (const field of ['to', 'groupId']) {
    if (env[field] != null && typeof env[field] !== 'string') {
      throw new ProtocolError('BAD_FORMAT', '"' + field + '" must be a string or null');
    }
  }
}

// Turns a message object into text, ready to send.
// In: a message object. Out: a JSON string. Throws ProtocolError if invalid.
function encode(env) {
  validate(env);               // never send a broken message
  return JSON.stringify(env);
}
// Turns received text back into a message object.
// In: raw text from the network. Out: a valid message object.
// Throws ProtocolError if the text isn't JSON or breaks the rules.
function decode(raw) {
  let env;
  try {
    env = JSON.parse(raw);
  } catch (e) {
    throw new ProtocolError('BAD_FORMAT', 'Not valid JSON');
  }
  validate(env);
  return env;
}

module.exports = { encode, decode, validate, ProtocolError };