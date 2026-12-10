// app.js (Justin): the phone UI. Log in, a list of conversations, one chat
// screen per person or group, group creation, the WS / SSE switch and the
// near/far Wi-Fi test.
//
// How it fits with the teammates' files:
//   transport-ws.js / transport-sse.js (Ahmed Sheta)  move envelopes over the network
//   reliability.js (Ramy)                              outbox, retries, dedup, lastSeq
//   app.js (this file)                                 only decides what to SHOW
//
// So app.js never retries or de-duplicates by itself: every chat message goes
// out through rel.createMessage() and every message we show comes in through
// rel.onMessage(), which already drops duplicates.
//
// Safety: text from the network is only ever put on screen with textContent,
// never innerHTML, so a message like "<img onerror=...>" shows up as plain text.

import { createTransport as createWsTransport } from './transport-ws.js';
import { createTransport as createSseTransport } from './transport-sse.js';
import { createReliability } from './reliability.js';
import { runNetTest, loadResults, clearResults, resultsAsCsv } from './nettest.js';

// ===========================================================================
// State
// ===========================================================================

const USERNAME_RE = /^[a-z0-9_]{3,20}$/; // same rule as Ramy's db.js
// True on phones and tablets (finger instead of mouse). Changes what Enter does.
const isTouchScreen = window.matchMedia('(pointer: coarse)').matches;

let me = null;              // my username (lowercase)
let token = null;           // login token from auth_ok
let protocol = localStorage.getItem('protocol') === 'sse' ? 'sse' : 'ws';
let rel = null;             // Ramy's reliability layer for this session
let transport = null;       // the current WS or SSE transport
let connStatus = 'offline'; // 'online' | 'connecting' | 'offline'
let authMode = 'login';     // which tab is picked on the log-in screen
let switching = false;      // true while changing WS <-> SSE

// Every conversation, keyed 'u:<username>' for a direct chat or 'g:<groupId>' for a group.
// Value: { key, kind: 'dm'|'group', id, name, members, messages: [], unread, lastTs, addedTs }
const convos = new Map();
const messageById = new Map(); // message id -> { env, key } so an ack can find its bubble
const online = new Set();      // usernames the server told us are online (presence)
const ackWaiters = new Map();  // message id -> callback, used by the Wi-Fi test
const failed = new Map();      // message id -> reason, for messages the server refused
let currentKey = null;         // the conversation open on screen, or null
let pendingGroup = null;       // { id, name, timer } while waiting for our new group's group_info
let readMarks = {};            // conversation key -> highest seq already read (kept in localStorage)

// ===========================================================================
// Small helpers
// ===========================================================================

const $ = (id) => document.getElementById(id);

// Makes a random id (crypto.randomUUID() only exists on https pages, and the
// phones use plain http, so we build it from random bytes like reliability.js).
function makeId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Builds an envelope in the AGENTS.md format. In: type, body, extra fields. Out: envelope.
function envelope(type, body, extra = {}) {
  return { v: 1, id: makeId(), type, to: null, groupId: null, body, ts: Date.now(), ...extra };
}

// The WebSocket address of the same laptop that served this page.
function wsUrl() {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
}

// Creates an element with a class and optional text. Out: the element.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// Shows a short message at the bottom of the screen for a few seconds.
let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// Picks a stable colour for a name, so each person always has the same avatar colour.
function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 45%)`;
}

// Fills an avatar element with the first letter of a name.
function paintAvatar(node, name, isGroup) {
  node.textContent = isGroup ? '👥' : String(name).charAt(0).toUpperCase();
  node.style.background = isGroup ? 'var(--accent)' : colorFor(name);
}

// "14:05" for today, "Mon" this week, otherwise "3/12".
function shortTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'numeric' });
}

// The text to show for a message body (normally a string).
function bodyText(body) {
  return typeof body === 'string' ? body : JSON.stringify(body);
}

// ===========================================================================
// Screens and sheets
// ===========================================================================

// Shows one of 'auth', 'list', 'chat' and hides the others.
function showScreen(name) {
  for (const s of ['auth', 'list', 'chat']) $(s + '-screen').hidden = s !== name;
}

// Opens a bottom sheet by id and the dark backdrop behind it.
function openSheet(id) {
  closeSheets();
  $('fab-menu').hidden = true;
  $('sheet-backdrop').hidden = false;
  $(id).hidden = false;
  const first = $(id).querySelector('input');
  if (first && id !== 'settings-sheet') setTimeout(() => first.focus(), 50);
}

// Closes every bottom sheet.
function closeSheets() {
  for (const id of ['new-chat-sheet', 'new-group-sheet', 'settings-sheet']) $(id).hidden = true;
  $('sheet-backdrop').hidden = true;
}

// ===========================================================================
// Logging in
// ===========================================================================

// Sends register or login over the protocol picked on the log-in screen and
// waits for the answer.
// In: mode 'login' | 'register', username, password.
// Out: { token, username } from auth_ok. Throws Error(code) on failure.
async function authenticate(mode, username, password) {
  const env = envelope(mode, { username, password });
  const reply = protocol === 'sse' ? await authOverHttp(env) : await authOverWs(env);
  if (reply && reply.type === 'auth_ok') return reply.body;
  throw new Error((reply && reply.body && reply.body.code) || 'AUTH_FAILED');
}

// Protocol B: POST /api/login or /api/register. Out: the reply envelope.
async function authOverHttp(env) {
  let res;
  try {
    res = await fetch('/api/' + env.type, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(env),
    });
  } catch {
    throw new Error('NETWORK');
  }
  try {
    return await res.json();
  } catch {
    throw new Error('NETWORK');
  }
}

// Protocol A: open a WebSocket, send the login/register frame as the first
// frame, wait for auth_ok or error, then close. The real chat connection is
// opened afterwards by transport-ws.js using the token. Other messages that
// arrive first (e.g. a presence broadcast) are skipped. Out: the reply envelope.
function authOverWs(env) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl());
    const timer = setTimeout(() => { ws.close(); reject(new Error('NETWORK')); }, 8000);
    ws.onopen = () => ws.send(JSON.stringify(env));
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type !== 'auth_ok' && msg.type !== 'error') return;
      clearTimeout(timer);
      ws.close();
      resolve(msg);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('NETWORK')); };
  });
}

// Turns an error code into a sentence for the log-in screen.
function authErrorText(code, mode) {
  if (code === 'NETWORK') return "Can't reach the server. Is this phone on the same Wi-Fi as the laptop?";
  if (mode === 'register') return 'Could not register. The username may be taken.';
  return 'Wrong username or password.';
}

// Handles the log-in form: checks the fields, authenticates, starts the session.
async function onAuthSubmit(e) {
  e.preventDefault();
  const username = $('auth-username').value.trim().toLowerCase();
  const password = $('auth-password').value;
  const errorBox = $('auth-error');
  errorBox.hidden = true;

  if (!USERNAME_RE.test(username)) {
    errorBox.textContent = 'Username: 3 to 20 letters, digits or _.';
    errorBox.hidden = false;
    return;
  }
  if (password.length < 4) {
    errorBox.textContent = 'Password: at least 4 characters.';
    errorBox.hidden = false;
    return;
  }

  const button = $('auth-submit');
  button.disabled = true;
  button.textContent = authMode === 'login' ? 'Logging in…' : 'Registering…';
  try {
    const result = await authenticate(authMode, username, password);
    me = String(result.username).toLowerCase();
    token = result.token;
    localStorage.setItem('session', JSON.stringify({ me, token }));
    $('auth-password').value = '';
    startSession();
  } catch (err) {
    errorBox.textContent = authErrorText(err.message, authMode);
    errorBox.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = authMode === 'login' ? 'Log in' : 'Create account';
  }
}

// Switches the log-in screen between the "Log in" and "Register" tabs.
function setAuthMode(mode) {
  authMode = mode;
  document.querySelectorAll('[data-auth-mode]').forEach((b) => {
    b.setAttribute('aria-selected', String(b.dataset.authMode === mode));
  });
  $('auth-submit').textContent = mode === 'login' ? 'Log in' : 'Create account';
  $('auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('auth-error').hidden = true;
}

// Asks the server whether a saved token still works (e.g. the database was
// reset). Out: false only if the server clearly says 401; true otherwise.
async function tokenStillValid() {
  try {
    const res = await fetch('/api/messages?sinceSeq=' + Number.MAX_SAFE_INTEGER, {
      headers: { Authorization: 'Bearer ' + token },
      cache: 'no-store',
    });
    return res.status !== 401;
  } catch {
    return true; // can't tell while offline; the outbox still works
  }
}

// ===========================================================================
// Session: reliability layer + transport
// ===========================================================================

// Called once we have a token: sets up Ramy's reliability layer, shows any
// messages still waiting in the outbox from last time, and connects.
function startSession() {
  $('me-label').textContent = 'Signed in as ' + me;
  try { readMarks = JSON.parse(localStorage.getItem('read:' + me)) || {}; } catch { readMarks = {}; }
  rel = createReliability({ username: me });
  rel.onMessage(handleIncoming);
  rel.onAck(handleAck);

  // Messages that never got an ack (page was closed, or no Wi-Fi) are still in
  // the outbox. Show them as "sending"; the outbox re-sends them once online.
  for (const env of rel.pending()) addChat(env);

  connectTransport();
  showScreen('list');
  render();
}

// Creates a transport for the current protocol and plugs it into the reliability layer.
function connectTransport() {
  const make = protocol === 'sse' ? createSseTransport : createWsTransport;
  const url = protocol === 'sse' ? location.origin : wsUrl();
  transport = make({ url, token, getSinceSeq: rel.getLastSeq });
  transport.onStatus(setConnStatus);
  rel.attach(transport); // must be before connect() (see Ramy's notes)
  transport.connect();
}

// Closes a transport and waits until it says 'offline' (at most 1.5 s), so the
// old connection can't flip our status after the new one is already up.
function closeAndWait(t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    t.onStatus((s) => { if (s === 'offline') finish(); });
    t.close();
    setTimeout(finish, 1500);
  });
}

// Drops the current connection and opens a new one with the same protocol.
// Used when the phone's network comes back. Nothing is lost: the outbox and
// lastSeq live in the reliability layer, not in the connection.
async function reconnect() {
  if (!rel || switching || !transport) return;
  switching = true;
  try {
    await closeAndWait(transport);
    rel.detach();
    connectTransport();
  } finally {
    switching = false;
  }
}

// Switches between WebSocket and HTTP+SSE without logging out. The outbox and
// lastSeq stay in the reliability layer, so nothing is lost or repeated.
async function switchProtocol(next) {
  if (next === protocol || switching) return;
  protocol = next;
  localStorage.setItem('protocol', protocol);
  paintProtocolButtons();
  if (!rel) return; // still on the log-in screen: just remember the choice

  switching = true;
  try {
    await closeAndWait(transport);
    rel.detach();
    connectTransport();
    toast('Switched to ' + (protocol === 'ws' ? 'WebSocket' : 'HTTP + SSE'));
  } finally {
    switching = false;
  }
}

// Logs out: closes the connection, forgets the token and clears the screen.
// Unsent messages stay in this user's outbox and go out at the next log-in.
function logout(reason) {
  if (transport) transport.close();
  if (rel) rel.detach();
  transport = null;
  rel = null;
  me = null;
  token = null;
  localStorage.removeItem('session');
  convos.clear();
  messageById.clear();
  failed.clear();
  readMarks = {};
  online.clear();
  currentKey = null;
  closeSheets();
  setConnStatus('offline');
  showScreen('auth');
  if (reason) {
    $('auth-error').textContent = reason;
    $('auth-error').hidden = false;
  }
}

// Shows the connection status everywhere it appears.
// In: 'online' | 'connecting' | 'offline' (from the transport).
function setConnStatus(s) {
  connStatus = s;
  const pill = $('status-pill');
  pill.dataset.status = s;
  pill.querySelector('.status-text').textContent = s;
  pill.querySelector('.proto').textContent = protocol;
  $('chat-status-dot').dataset.status = s;
  $('chat-status-dot').title = s + ' (' + protocol + ')';
  $('offline-banner').hidden = s === 'online' || switching;
}

// ===========================================================================
// Incoming messages
// ===========================================================================

// Everything the reliability layer passes up arrives here (chat messages
// already de-duplicated; presence, group_info and error as they come).
function handleIncoming(env) {
  switch (env.type) {
    case 'chat':
      addChat(env);
      break;
    case 'group_info':
      upsertGroup(env.body);
      break;
    case 'presence':
      if (env.body && env.body.username) {
        if (env.body.online) online.add(env.body.username);
        else online.delete(env.body.username);
        render();
      }
      break;
    case 'error':
      handleServerError(env.body || {});
      break;
    default:
      break; // auth_ok etc. are handled by the transport
  }
}

// The server stored one of our messages: give its bubble a seq and a tick.
// In: { id, seq, serverTs } from reliability.js.
function handleAck({ id, seq, serverTs }) {
  const waiter = ackWaiters.get(id);
  if (waiter) waiter();

  const entry = messageById.get(id);
  if (!entry) return;
  entry.env.seq = seq;
  entry.env.serverTs = serverTs;
  sortConvo(convos.get(entry.key));
  if (entry.key === currentKey && !document.hidden) markRead(convos.get(entry.key));
  render();
}

// Shows an error the server sent back. The hub puts the id of the message
// that failed in body.id, so we can tell which message it is about.
// In: error body { code, message, id }.
function handleServerError({ code, message, id }) {
  const text = message || code || 'Server error';
  if (code === 'AUTH_FAILED' && me) {
    logout('Your session expired. Please log in again.');
    return;
  }

  // Our "create group" request was refused (e.g. a member doesn't exist).
  if (pendingGroup && (id === pendingGroup.id || id == null)) {
    clearTimeout(pendingGroup.timer);
    pendingGroup = null;
    $('new-group-submit').disabled = false;
    showSheetError('new-group-error', text);
    return;
  }

  // One of our chat messages was refused (no such user, not a group member,
  // empty text). The server never stored it, so it will never get an ack:
  // show it as "not sent" with the reason instead of "sending" forever.
  const entry = id && messageById.get(id);
  if (entry && entry.env.seq == null) {
    const isNew = !failed.has(id);
    failed.set(id, text);
    // reliability.js keeps unacked messages in its outbox and retries them.
    // If it offers a way to drop one, use it, so a refused message isn't retried.
    if (rel && typeof rel.discard === 'function') rel.discard(id);
    if (isNew) toast('Not sent: ' + text); // the outbox may retry it; tell the user once
    render();
    return;
  }

  toast(text);
}

// Which conversation a chat message belongs to.
// A group message -> that group. A direct message -> the OTHER person
// (whoever isn't me), so both sides of a DM land in the same chat.
function convoKeyFor(env) {
  if (env.groupId) return 'g:' + env.groupId;
  const other = env.from === me ? env.to : env.from;
  return 'u:' + other;
}

// Finds a conversation or makes an empty one.
// In: key ('u:name' or 'g:groupId'). Out: the conversation object.
function getConvo(key) {
  let c = convos.get(key);
  if (!c) {
    const isGroup = key.startsWith('g:');
    const id = key.slice(2);
    c = {
      key,
      kind: isGroup ? 'group' : 'dm',
      id,
      name: isGroup ? 'Group' : id, // a group's real name comes with group_info
      members: isGroup ? [] : [me, id],
      messages: [],
      unread: 0,
      lastTs: 0,  // time of the newest message (shown in the list)
      addedTs: 0, // when an empty conversation appeared (only for ordering)
    };
    convos.set(key, c);
  }
  return c;
}

// Order of messages in a chat: by server seq (the true order), and messages
// still waiting for their ack (no seq yet) at the end, by send time.
function compareMessages(a, b) {
  const sa = a.seq ?? Infinity;
  const sb = b.seq ?? Infinity;
  if (sa !== sb) return sa - sb;
  return a.ts - b.ts;
}

// Re-sorts a conversation's messages and updates its "last activity" time.
function sortConvo(c) {
  if (!c) return;
  c.messages.sort(compareMessages);
  const last = c.messages[c.messages.length - 1];
  c.lastTs = last ? (last.serverTs || last.ts) : c.lastTs;
}

// Puts a chat message into its conversation (once) and redraws.
// In: a chat envelope (ours from the outbox, or one from the server).
function addChat(env) {
  if (messageById.has(env.id)) return; // already on screen
  const key = convoKeyFor(env);
  const c = getConvo(key);
  messageById.set(env.id, { env, key });

  const last = c.messages[c.messages.length - 1];
  c.messages.push(env);
  if (last && compareMessages(last, env) > 0) c.messages.sort(compareMessages); // arrived out of order
  c.lastTs = Math.max(c.lastTs, env.serverTs || env.ts);

  // Unread = from someone else, not on screen right now, and newer than what
  // we had read before (so old history from a sync after a reload isn't "new").
  const lookingAtIt = key === currentKey && !document.hidden;
  if (lookingAtIt) markRead(c);
  else if (env.from !== me && (env.seq ?? Infinity) > (readMarks[key] || 0)) c.unread++;
  render();
}

// Marks everything in a conversation as read: clears the badge and remembers
// the highest seq in localStorage, so it stays read after a reload.
function markRead(c) {
  c.unread = 0;
  let top = readMarks[c.key] || 0;
  for (const m of c.messages) if (m.seq > top) top = m.seq;
  if (top !== (readMarks[c.key] || 0)) {
    readMarks[c.key] = top;
    localStorage.setItem('read:' + me, JSON.stringify(readMarks));
  }
}

// Adds or updates a group from a group_info body { groupId, name, members }.
function upsertGroup(info) {
  if (!info || !info.groupId) return;
  const c = getConvo('g:' + info.groupId);
  c.name = info.name || 'Group';
  c.members = Array.isArray(info.members) ? info.members : [];
  if (!c.addedTs) c.addedTs = Date.now(); // sorts a new, empty group to the top

  // Is this the group we just asked to create? Then open it.
  if (pendingGroup && pendingGroup.name === c.name) {
    clearTimeout(pendingGroup.timer);
    pendingGroup = null;
    $('new-group-submit').disabled = false;
    closeSheets();
    openConvo(c.key);
  }
  render();
}

// ===========================================================================
// Sending
// ===========================================================================

// Sends what's in the text box to the open conversation.
// The text is sent exactly as typed (spaces, tabs, new lines, quotes,
// backslashes, Arabic...): we only check it isn't blank. JSON.stringify in the
// transport escapes it, and the receiver's JSON.parse gives back the same text.
function sendCurrent() {
  const input = $('composer-input');
  const text = input.value;
  if (!text.trim() || !currentKey || !rel) return;
  const c = convos.get(currentKey);
  const env = c.kind === 'group'
    ? rel.createMessage({ groupId: c.id, body: text })
    : rel.createMessage({ to: c.id, body: text });
  addChat(env); // shown at once as "sending"; the ack adds the tick
  input.value = '';
  autosize();
  input.focus();
}

// Asks the server to create a group. The answer is a group_info message,
// handled by upsertGroup(), which then opens the new chat.
function createGroup(name, members) {
  if (!transport || connStatus !== 'online') {
    showSheetError('new-group-error', 'You are offline. Try again when connected.');
    return;
  }
  const env = envelope('group_create', { name, members });
  $('new-group-submit').disabled = true;
  pendingGroup = {
    id: env.id, // an error with this id is about this request
    name,
    timer: setTimeout(() => {
      pendingGroup = null;
      $('new-group-submit').disabled = false;
      showSheetError('new-group-error', 'No answer from the server. Try again.');
    }, 10000),
  };
  // group_create gets a group_info back, not necessarily an ack, so we don't
  // wait on send()'s promise; a failure here just means the timer above fires.
  transport.send(env).catch(() => {});
}

// Sends one test message to myself and measures the time until its ack.
// Used by the Wi-Fi test. In: number for the text. Out: Promise<ms | null>.
function sendTimedMessage(i) {
  return new Promise((resolve) => {
    const start = performance.now();
    const env = rel.createMessage({ to: me, body: `Wi-Fi test #${i} (${$('nt-label').value})` });
    addChat(env);
    ackWaiters.set(env.id, () => {
      ackWaiters.delete(env.id);
      resolve(performance.now() - start);
    });
    // 5 s without an ack counts as lost for the test. The message itself stays
    // in the outbox and is still delivered later; nothing is really lost.
    setTimeout(() => {
      if (ackWaiters.delete(env.id)) resolve(null);
    }, 5000);
  });
}

// ===========================================================================
// Drawing the screens
// ===========================================================================

let renderQueued = false;

// Redraws the screen 16 ms later (about one screen frame). Many messages
// arriving at once (a sync after being offline) cause only one redraw.
// A timer is used instead of requestAnimationFrame because browsers pause
// animation frames in background tabs, and then the "(3) Chat" unread count
// in the tab title would only update once you came back.
function render() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    renderList();
    if (currentKey) renderChat();
    updateTitle();
  }, 16);
}

// The browser tab title shows the total unread count, e.g. "(3) Chat".
function updateTitle() {
  let total = 0;
  for (const c of convos.values()) total += c.unread;
  document.title = total ? `(${total}) Chat` : 'Chat';
}

// The display name of a conversation ("Notes to self" for a chat with myself).
function convoName(c) {
  if (c.kind === 'dm' && c.id === me) return me + ' (you)';
  return c.name;
}

// Draws the conversation list, newest activity first.
function renderList() {
  const list = $('convo-list');
  const items = [...convos.values()].sort((a, b) => (b.lastTs || b.addedTs || 0) - (a.lastTs || a.addedTs || 0));
  list.replaceChildren();
  list.hidden = items.length === 0;
  $('empty-list').hidden = items.length > 0;

  for (const c of items) {
    const li = el('li', 'convo');
    li.tabIndex = 0;
    li.addEventListener('click', () => openConvo(c.key));

    const avatar = el('div', 'avatar');
    paintAvatar(avatar, c.name, c.kind === 'group');
    if (c.kind === 'dm' && online.has(c.id)) avatar.classList.add('online');

    const main = el('div', 'convo-main');
    const top = el('div', 'convo-top');
    top.append(el('span', 'convo-name', convoName(c)));
    if (c.lastTs) top.append(el('span', 'convo-time', shortTime(c.lastTs)));

    const bottom = el('div', 'convo-bottom');
    const last = c.messages[c.messages.length - 1];
    let preview = 'No messages yet';
    if (last) {
      const who = last.from === me ? 'You: ' : c.kind === 'group' ? last.from + ': ' : '';
      preview = who + bodyText(last.body);
    } else if (c.kind === 'group') {
      preview = c.members.join(', ');
    }
    bottom.append(el('span', 'convo-preview', preview));
    if (c.unread) bottom.append(el('span', 'badge', c.unread > 99 ? '99+' : String(c.unread)));

    main.append(top, bottom);
    li.append(avatar, main);
    list.append(li);
  }
}

// Opens a conversation on the chat screen and clears its unread count.
function openConvo(key) {
  const c = getConvo(key);
  if (!c.addedTs) c.addedTs = Date.now();
  currentKey = key;
  markRead(c);
  showScreen('chat');
  renderChat(true);
  updateTitle();
  renderList();
  history.pushState({ chat: key }, ''); // so the phone's Back button returns to the list
}

// Goes back to the conversation list.
function closeConvo() {
  currentKey = null;
  showScreen('list');
  render();
}

// Draws the open conversation. In: forceBottom = scroll to the newest message.
function renderChat(forceBottom = false) {
  const c = convos.get(currentKey);
  if (!c) return;

  $('chat-title').textContent = convoName(c);
  paintAvatar($('chat-avatar'), c.name, c.kind === 'group');
  if (c.kind === 'group') {
    $('chat-subtitle').textContent = c.members.length
      ? c.members.map((m) => (m === me ? 'you' : m)).join(', ')
      : 'group';
  } else {
    $('chat-subtitle').textContent = c.id === me ? 'messages to yourself'
      : online.has(c.id) ? 'online' : '';
  }

  const box = $('messages');
  // Only follow new messages if the user was already at the bottom.
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;

  box.replaceChildren();
  if (!c.messages.length) box.append(el('div', 'empty muted small', 'No messages yet. Say hi!'));
  let prevFrom = null;
  let prevDay = null;
  for (const m of c.messages) {
    const time = m.serverTs || m.ts;
    const day = new Date(time).toDateString();
    if (day !== prevDay) {
      box.append(el('div', 'day-sep', day === new Date().toDateString() ? 'Today' : new Date(time).toLocaleDateString()));
      prevDay = day;
      prevFrom = null;
    }

    const mine = m.from === me;
    const refused = failed.get(m.id);           // the server said no (see handleServerError)
    const pending = m.seq == null && !refused;  // no seq yet = the server hasn't confirmed it
    const bubble = el('div', 'msg' + (mine ? ' mine' : '') + (pending ? ' pending' : '')
      + (refused ? ' failed' : '') + (m.from === prevFrom ? ' cont' : ''));

    if (c.kind === 'group' && !mine && m.from !== prevFrom) {
      const sender = el('div', 'msg-sender', m.from);
      sender.style.color = colorFor(m.from);
      bubble.append(sender);
    }
    bubble.append(el('div', 'msg-text', bodyText(m.body))); // each line picks its own direction (CSS)
    if (refused) bubble.append(el('div', 'msg-error', 'Not sent: ' + refused));

    const meta = el('div', 'msg-meta');
    meta.append(el('span', null, shortTime(time)));
    if (mine) {
      const tick = el('span', 'msg-tick' + (pending ? ' pending' : ''), refused ? '!' : pending ? '🕓' : '✓');
      tick.title = refused ? 'Refused by the server'
        : pending ? 'Waiting for the server (in the outbox)' : 'Stored on the server, seq ' + m.seq;
      meta.append(tick);
    }
    bubble.append(meta);
    box.append(bubble);
    prevFrom = m.from;
  }

  if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;
}

// Grows the text box with its content, up to the CSS max height.
function autosize() {
  const input = $('composer-input');
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  $('send-btn').disabled = input.value.trim() === '';
}

// Marks the WS / SSE buttons (log-in screen and settings) that match the protocol.
function paintProtocolButtons() {
  document.querySelectorAll('[data-protocol]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.protocol === protocol));
  });
  const pill = $('status-pill').querySelector('.proto');
  if (pill) pill.textContent = protocol;
}

// ===========================================================================
// New chat / new group sheets
// ===========================================================================

// People we know about: everyone we've chatted with, group members and anyone
// seen online. Used for the tap-to-pick name chips.
function knownUsers() {
  const names = new Set(online);
  for (const c of convos.values()) {
    if (c.kind === 'dm') names.add(c.id);
    c.members.forEach((m) => names.add(m));
  }
  names.delete(me);
  return [...names].sort();
}

// Shows an error line inside a sheet.
function showSheetError(id, text) {
  $(id).textContent = text;
  $(id).hidden = false;
}

// Fills the "New chat" sheet's name chips; tapping one opens that chat.
function openNewChatSheet() {
  $('new-chat-username').value = '';
  $('new-chat-error').hidden = true;
  const chips = $('new-chat-suggestions');
  chips.replaceChildren();
  for (const name of knownUsers()) {
    const chip = el('button', 'chip', name);
    chip.type = 'button';
    chip.addEventListener('click', () => { closeSheets(); openConvo('u:' + name); });
    chips.append(chip);
  }
  openSheet('new-chat-sheet');
}

// Opens a direct chat with the username typed in the "New chat" sheet.
function onNewChatSubmit(e) {
  e.preventDefault();
  const name = $('new-chat-username').value.trim().toLowerCase();
  if (!USERNAME_RE.test(name)) {
    showSheetError('new-chat-error', 'Usernames are 3 to 20 letters, digits or _.');
    return;
  }
  closeSheets();
  openConvo('u:' + name);
}

// Reads the comma/space separated member list. Out: array of lowercase usernames.
function parseMembers(text) {
  return [...new Set(text.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

// Fills the "New group" sheet's chips; tapping one adds/removes that member.
function openNewGroupSheet() {
  $('new-group-name').value = '';
  $('new-group-members').value = '';
  $('new-group-error').hidden = true;
  $('new-group-submit').disabled = false;
  renderGroupChips();
  openSheet('new-group-sheet');
}

// Draws the member chips, pressed if the name is already in the members box.
function renderGroupChips() {
  const chosen = new Set(parseMembers($('new-group-members').value));
  const chips = $('new-group-suggestions');
  chips.replaceChildren();
  for (const name of knownUsers()) {
    const chip = el('button', 'chip', name);
    chip.type = 'button';
    chip.setAttribute('aria-pressed', String(chosen.has(name)));
    chip.addEventListener('click', () => {
      if (chosen.has(name)) chosen.delete(name);
      else chosen.add(name);
      $('new-group-members').value = [...chosen].join(', ');
      renderGroupChips();
    });
    chips.append(chip);
  }
}

// Checks the "New group" form and sends group_create.
function onNewGroupSubmit(e) {
  e.preventDefault();
  $('new-group-error').hidden = true;
  const name = $('new-group-name').value.trim();
  const members = parseMembers($('new-group-members').value).filter((m) => m !== me);
  if (!name) return showSheetError('new-group-error', 'Give the group a name.');
  if (!members.length) return showSheetError('new-group-error', 'Add at least one other member.');
  const bad = members.find((m) => !USERNAME_RE.test(m));
  if (bad) return showSheetError('new-group-error', `"${bad}" is not a valid username.`);
  createGroup(name, members);
}

// ===========================================================================
// Settings sheet: stats and the Wi-Fi test
// ===========================================================================

let statsTimer = null;

// Opens settings and keeps the ack-time line fresh while it's open.
function openSettings() {
  paintProtocolButtons();
  renderNetResults();
  openSheet('settings-sheet');
  const paint = () => {
    if (!rel) return;
    const s = rel.getStats();
    $('ack-stats').textContent = s.count
      ? `avg ${s.avgMs} ms · min ${s.minMs} · max ${s.maxMs} (n=${s.count})`
      : 'no messages yet';
  };
  paint();
  clearInterval(statsTimer);
  statsTimer = setInterval(() => {
    if ($('settings-sheet').hidden) clearInterval(statsTimer);
    else paint();
  }, 1000);
}

// Runs the Wi-Fi test with the values in the settings sheet.
async function onRunNetTest() {
  const button = $('nt-run');
  const progress = $('nt-progress');
  const count = Math.min(500, Math.max(5, Number($('nt-count').value) || 50));
  const chatCount = $('nt-chat').checked ? 20 : 0;
  if (chatCount && connStatus !== 'online') {
    toast('Connect first, or untick the test messages.');
    return;
  }

  button.disabled = true;
  progress.hidden = false;
  try {
    const r = await runNetTest({
      label: $('nt-label').value,
      distance: $('nt-distance').value,
      count,
      protocol,
      chatCount,
      sendTimedMessage,
      onProgress: (text) => { progress.textContent = text; },
    });
    progress.textContent = `Done: ping avg ${r.ping.avg ?? '-'} ms, loss ${r.ping.lossPct}%`;
    renderNetResults();
  } finally {
    button.disabled = false;
  }
}

// Draws the table of saved Wi-Fi test results.
function renderNetResults() {
  const results = loadResults();
  const table = $('nt-table');
  const body = table.querySelector('tbody');
  body.replaceChildren();
  table.hidden = results.length === 0;
  const fmt = (x) => (x == null ? '-' : String(x));
  for (const r of results) {
    const tr = el('tr');
    for (const cell of [
      r.label, fmt(r.distance), r.protocol,
      fmt(r.ping.avg), fmt(r.ping.p95), fmt(r.ping.jitter), r.ping.lossPct + '%',
      r.chat ? fmt(r.chat.avg) : '-',
    ]) tr.append(el('td', null, cell));
    body.append(tr);
  }
}

// ===========================================================================
// Wiring up the page
// ===========================================================================

function wireEvents() {
  // Log-in screen
  document.querySelectorAll('[data-auth-mode]').forEach((b) => {
    b.addEventListener('click', () => setAuthMode(b.dataset.authMode));
  });
  document.querySelectorAll('[data-protocol]').forEach((b) => {
    b.addEventListener('click', () => switchProtocol(b.dataset.protocol));
  });
  $('auth-form').addEventListener('submit', onAuthSubmit);

  // Conversation list
  $('fab').addEventListener('click', () => { $('fab-menu').hidden = !$('fab-menu').hidden; });
  $('new-chat-btn').addEventListener('click', openNewChatSheet);
  $('new-group-btn').addEventListener('click', openNewGroupSheet);
  $('open-settings').addEventListener('click', openSettings);
  $('status-pill').addEventListener('click', openSettings);

  // Chat screen
  $('back-btn').addEventListener('click', () => history.back());
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); sendCurrent(); });
  $('composer-input').addEventListener('input', autosize);
  $('composer-input').addEventListener('keydown', (e) => {
    // On a computer, Enter sends and Shift+Enter adds a new line.
    // On a phone (touch screen) Enter always adds a new line, because phone
    // keyboards have no Shift+Enter; the ➤ button sends.
    if (isTouchScreen) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendCurrent();
    }
  });

  // Sheets
  $('sheet-backdrop').addEventListener('click', closeSheets);
  document.querySelectorAll('[data-close-sheet]').forEach((b) => b.addEventListener('click', closeSheets));
  $('new-chat-sheet').addEventListener('submit', onNewChatSubmit);
  $('new-group-sheet').addEventListener('submit', onNewGroupSubmit);
  $('new-group-members').addEventListener('input', renderGroupChips);
  $('logout-btn').addEventListener('click', () => logout());

  // Wi-Fi test
  $('nt-run').addEventListener('click', onRunNetTest);
  $('nt-export').addEventListener('click', () => {
    const box = $('nt-export-box');
    box.value = resultsAsCsv();
    box.hidden = false;
    box.select(); // ready for the user to copy
  });
  $('nt-clear').addEventListener('click', () => {
    if (confirm('Delete all saved Wi-Fi test results on this phone?')) {
      clearResults();
      renderNetResults();
      $('nt-export-box').hidden = true;
    }
  });

  // The phone's network came back (e.g. airplane mode turned off): reconnect now.
  // The old connection may look open but be dead, and waiting for it to time
  // out would delay the missed messages. A fresh connection sends "sync" and
  // re-sends the outbox, so the missed messages appear by themselves.
  window.addEventListener('online', () => {
    if (rel && !switching) setTimeout(reconnect, 500);
  });
  window.addEventListener('offline', () => setConnStatus('offline'));

  // The phone's Back button / gesture closes the open chat instead of leaving the app.
  window.addEventListener('popstate', () => {
    if (currentKey) closeConvo();
  });

  // Coming back to the app: the open chat's messages count as read.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && currentKey) {
      markRead(convos.get(currentKey));
      render();
    }
  });
}

// Starts the app: reuse a saved session if there is one, otherwise show log in.
async function boot() {
  wireEvents();
  paintProtocolButtons();
  setAuthMode('login');
  autosize();

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('session')); } catch { /* ignore */ }

  if (saved && saved.me && saved.token) {
    me = saved.me;
    token = saved.token;
    if (await tokenStillValid()) {
      startSession();
      return;
    }
    logout('Your session expired. Please log in again.');
    return;
  }
  showScreen('auth');
}

boot();
