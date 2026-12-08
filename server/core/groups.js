// groups.js (Justin): the group-chat helpers the hub uses.
//
// The hub owns the connections and does the sending. This file answers the
// group questions for it, so the hub only has to call one function per case:
//
//   group_create arrives  -> handleGroupCreate(env, sendToUser)
//   chat with a groupId   -> groupRecipients(groupId, from)   (who gets it)
//   a phone (re)connects  -> sendUserGroups(username, sendTo) (before the sync messages)
//
// Every member of a group, including the sender, gets each group message.
// The sender's OTHER devices need it too, and the sender's own phone just
// drops it because it already shows that id (reliability.js dedup).
//
// Group data itself (names, members) is stored by Ramy's db.js; nothing here
// is kept in memory, so groups survive a server restart.

const crypto = require('crypto');
const db = require('../store/db');

const MAX_NAME = 40;     // longest group name we accept
const MAX_MEMBERS = 50;  // more than enough for a class demo

// An error the hub can turn straight into an "error" envelope.
// "code" is one of the codes in AGENTS.md (BAD_FORMAT, NOT_MEMBER, ...).
class GroupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GroupError';
    this.code = code;
  }
}

// Builds a message sent by the server itself, in the AGENTS.md envelope format.
// In: type, body. Out: envelope with a fresh id and the current time.
function serverEnvelope(type, body) {
  return {
    v: 1,
    id: crypto.randomUUID(),
    type,
    from: null,
    to: null,
    groupId: null,
    body,
    ts: Date.now(),
  };
}

// Checks a group_create body and turns it into a clean name + member list.
// In: creator username (from the token), body { name, members: [usernames] }.
// Out: { name, members } with the creator added and repeats removed.
// Throws GroupError('BAD_FORMAT') if the body is wrong.
function cleanGroupRequest(creator, body) {
  if (!body || typeof body !== 'object') {
    throw new GroupError('BAD_FORMAT', 'group_create body must be { name, members }');
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name === '' || name.length > MAX_NAME) {
    throw new GroupError('BAD_FORMAT', 'Group name must be 1 to ' + MAX_NAME + ' characters');
  }
  if (!Array.isArray(body.members) || body.members.some((m) => typeof m !== 'string')) {
    throw new GroupError('BAD_FORMAT', 'members must be a list of usernames');
  }

  // Lowercase like db.js does, put the creator in, and drop repeats/blanks.
  const all = [creator, ...body.members].map((m) => m.trim().toLowerCase()).filter(Boolean);
  const members = [...new Set(all)];

  if (members.length < 2) {
    throw new GroupError('BAD_FORMAT', 'A group needs at least one other member');
  }
  if (members.length > MAX_MEMBERS) {
    throw new GroupError('BAD_FORMAT', 'A group can have at most ' + MAX_MEMBERS + ' members');
  }
  return { name, members };
}

// Creates a group and tells every member about it with a group_info message.
// In:  env        the group_create envelope (env.from already set from the token)
//      sendToUser the hub's sendToUser(username, envelope)
// Out: the group_info body { groupId, name, members }.
// Throws GroupError: BAD_FORMAT (bad body) or UNKNOWN_USER (a member isn't registered).
// Offline members are not lost: they get the group on their next sync (sendUserGroups).
function handleGroupCreate(env, sendToUser) {
  const { name, members } = cleanGroupRequest(env.from, env.body);

  let groupId;
  try {
    groupId = db.createGroup(name, members);
  } catch (err) {
    if (err.code === 'UNKNOWN_USER') throw new GroupError('UNKNOWN_USER', err.message);
    throw err; // a real database problem: let the hub log it
  }

  const info = { groupId, name, members: db.getGroupMembers(groupId) };
  for (const member of info.members) {
    sendToUser(member, serverEnvelope('group_info', info));
  }
  return info;
}

// Tells whether a user is in a group.
// In: groupId, username. Out: true or false (false if the group doesn't exist).
function isMember(groupId, username) {
  return db.getGroupMembers(groupId).includes(String(username).toLowerCase());
}

// Who should receive a group chat message.
// In: groupId, the sender's username.
// Out: array of every member's username (the sender included, for their other devices).
// Throws GroupError('NOT_MEMBER') if the sender isn't in the group, or the group
// doesn't exist, so nobody can post into a group they were never added to.
function groupRecipients(groupId, from) {
  const members = db.getGroupMembers(groupId);
  if (!members.includes(String(from).toLowerCase())) {
    throw new GroupError('NOT_MEMBER', 'You are not a member of this group');
  }
  return members;
}

// Sends a group_info for every group a user belongs to. The hub calls this when
// a phone sends "sync", BEFORE the missed chat messages, so a phone that was
// offline when a group was made learns its name and members first.
// In: username, sendTo(envelope) that sends to that one connection.
// Out: how many group_info messages were sent.
function sendUserGroups(username, sendTo) {
  const groups = db.getUserGroups(username);
  for (const info of groups) {
    sendTo(serverEnvelope('group_info', info));
  }
  return groups.length;
}

module.exports = {
  GroupError,
  cleanGroupRequest,
  handleGroupCreate,
  isMember,
  groupRecipients,
  sendUserGroups,
};
