'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createGuestRoomStore } = require('../src/guest-room-store');

const hour = 3600000;
const key = () => randomBytes(32).toString('base64url');
const deny = (status, code) => ({ status, code });
const privateRoom = deny(404, 'room_unavailable');
const privateInvite = deny(404, 'room_invite_unavailable');
const permissionDenied = deny(403, 'room_permission_denied');
const badCursor = deny(400, 'room_invalid_cursor');
const changedOperation = deny(409, 'room_operation_conflict');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-room-store-'));
  const database = path.join(root, 'platform-account.sqlite');
  let timestamp = 1_900_000_000_000;
  let db, store;
  function open() {
    db?.close();
    db = new DatabaseSync(database, { enableForeignKeyConstraints: true });
    db.exec('CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY) STRICT;');
    store = createGuestRoomStore(db, { now: () => timestamp });
  }
  open();
  t.after(() => { db?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function account() {
    const accountId = randomUUID();
    db.prepare('INSERT INTO accounts VALUES (?)').run(accountId);
    return { accountId };
  }
  function room(owner, kind = 'chat') {
    const request = { operationId: randomUUID(), kind, title: '合成房间 <b>', displayName: '房主' };
    const response = store.create(owner, request);
    return { roomId: response.room.id, request, response };
  }
  function invite(owner, roomId, overrides = {}) {
    const request = { roomId, operationId: randomUUID(), inviteId: randomUUID(), token: key(), role: 'member', hours: 1, ...overrides };
    const response = store.invite(owner, request);
    const redeem = { roomId, inviteId: request.inviteId, token: request.token,
      sessionToken: key(), operationId: randomUUID(), displayName: '游客' };
    return { request, response, redeem, guest: { guestToken: redeem.sessionToken } };
  }
  function send(actor, roomId, text) {
    const request = { roomId, operationId: randomUUID(), text };
    return { request, response: store.send(actor, request) };
  }
  return { get store() { return store; }, get db() { return db; }, account, room, invite, send, reopen: open,
    advance: ms => { timestamp += ms; } };
}

test('rooms share immutable invite and member permissions across chat and game', t => {
  const f = fixture(t);
  const owner = f.account(), outsider = f.account();
  const chat = f.room(owner), game = f.room(owner, 'game');
  assert.equal(chat.response.room.kind, 'chat');
  assert.equal(game.response.room.kind, 'game');
  assert.equal(chat.response.member.role, 'owner');
  assert.equal(chat.response.room.title, '合成房间 <b>');
  assert.deepEqual(f.store.create(owner, chat.request), chat.response);
  assert.throws(() => f.store.create(owner, { ...chat.request, title: 'changed' }), changedOperation);

  for (const roomId of [chat.roomId, game.roomId]) {
    const spectator = f.invite(owner, roomId, { role: 'spectator' });
    const joined = f.store.redeem(spectator.redeem);
    assert.deepEqual(joined.member.permissions, { read: true, send: false, manage: false, bindAgent: false });
    assert.equal(f.store.details(spectator.guest, { roomId }).members.length, 2);
    assert.throws(() => f.send(spectator.guest, roomId, 'Spectator attempts to send'), permissionDenied);
    assert.throws(() => f.store.authorize(spectator.guest, { roomId, permission: 'bindAgent' }), permissionDenied);
    assert.throws(() => f.store.invite(spectator.guest, { ...spectator.request, inviteId: randomUUID() }), permissionDenied);
    assert.throws(() => f.store.details(outsider, { roomId }), privateRoom);
    assert.throws(() => f.store.details({ ...owner, ...spectator.guest }, { roomId }), privateRoom);
    const privateMember = f.invite(owner, roomId);
    f.store.redeem(privateMember.redeem);
    assert.throws(() => f.store.authorize(privateMember.guest, { roomId, permission: 'bindAgent' }), permissionDenied);
    const eligible = f.invite(owner, roomId, { allowAgent: true });
    const member = f.store.redeem(eligible.redeem);
    assert.deepEqual(f.store.authorize(eligible.guest, { roomId, permission: 'bindAgent' }), { room: member.room, member: member.member });
  }
  assert.throws(() => f.invite(owner, chat.roomId, { role: 'spectator', allowAgent: true }), { status: 400 });
});

test('lost acknowledgments and cursors survive restart without exposing proofs or prior room messages', t => {
  const f = fixture(t);
  const owner = f.account(), room = f.room(owner), other = f.room(owner);
  const { roomId } = room;
  f.send(owner, roomId, '成员入场前的对话');
  const invite = f.invite(owner, roomId, { allowAgent: true });
  const joined = f.store.redeem(invite.redeem);
  assert.equal(joined.member.joinedSeq, 2);
  const empty = f.store.events(invite.guest, { roomId });
  assert.equal(empty.events.length, 0);
  const posted = f.send(invite.guest, roomId, '同一条消息');
  const later = f.send(owner, roomId, '第二条');
  const fresh = f.invite(owner, roomId, { role: 'spectator' });
  f.store.redeem({ ...fresh.redeem, displayName: '后来的旁观者' });
  const firstPage = f.store.events(invite.guest, { roomId, cursor: empty.cursor, limit: 1 });
  assert.deepEqual(firstPage.events, [posted.response.event]);
  assert.equal(firstPage.hasMore, true);
  f.reopen();

  assert.deepEqual(f.store.invite(owner, invite.request), invite.response);
  assert.deepEqual(f.store.redeem(invite.redeem), joined);
  assert.deepEqual(f.store.send(invite.guest, posted.request), posted.response);
  assert.throws(() => f.store.send(invite.guest, { ...posted.request, text: 'changed' }), changedOperation);
  assert.throws(() => f.store.redeem({ ...invite.redeem, displayName: 'changed' }), changedOperation);
  assert.throws(() => f.store.redeem({ ...invite.redeem, sessionToken: key() }), privateInvite);
  assert.throws(() => f.store.redeem({ ...invite.redeem, roomId: other.roomId }), privateInvite);
  const secondPage = f.store.events(invite.guest, { roomId, cursor: firstPage.cursor, limit: 1 });
  assert.deepEqual(secondPage.events, [later.response.event]);
  assert.equal(secondPage.hasMore, false);
  assert.deepEqual(f.store.events(invite.guest, { roomId, cursor: secondPage.cursor }).events, []);
  assert.deepEqual(f.store.events(fresh.guest, { roomId }).events, []);
  assert.throws(() => f.store.events(fresh.guest, { roomId, cursor: firstPage.cursor }), badCursor);
  assert.throws(() => f.store.events(owner, { roomId: other.roomId, cursor: firstPage.cursor }), badCursor);
  assert.throws(() => f.store.events(invite.guest, { roomId: other.roomId }), privateRoom);
  assert.throws(() => f.store.events(invite.guest, { roomId, cursor: firstPage.cursor.replace(/^2\./, '1.') }), badCursor);
  const persisted = JSON.stringify([
    f.db.prepare('SELECT * FROM guest_room_invites').all(),
    f.db.prepare('SELECT * FROM guest_room_redemptions').all(),
    f.db.prepare('SELECT * FROM guest_room_operations').all()
  ]);
  for (const proof of [invite.request.token, invite.redeem.sessionToken, fresh.request.token, fresh.redeem.sessionToken]) {
    assert.equal(persisted.includes(proof), false);
  }
});

test('revoking an invitation denies unused redemption, and member revocation fences new and replayed work', t => {
  const f = fixture(t);
  const owner = f.account();
  const { roomId } = f.room(owner);
  const unused = f.invite(owner, roomId);
  assert.deepEqual(f.store.details(owner, { roomId }).invites, [{ ...unused.response.invite, used: false }]);
  const revokeInvite = { roomId, inviteId: unused.request.inviteId, operationId: randomUUID() };
  assert.deepEqual(f.store.revokeInvite(owner, revokeInvite), { ok: true });
  assert.deepEqual(f.store.revokeInvite(owner, revokeInvite), { ok: true });
  assert.throws(() => f.store.redeem(unused.redeem), privateInvite);

  const invite = f.invite(owner, roomId, { allowAgent: true });
  const joined = f.store.redeem(invite.redeem);
  assert.deepEqual(f.store.details(owner, { roomId }).invites, [{ ...invite.response.invite, used: true }]);
  assert.equal(Object.hasOwn(f.store.details(invite.guest, { roomId }), 'invites'), false);
  const { request } = f.send(invite.guest, roomId, '第一段授权期内的话');
  const before = f.store.events(invite.guest, { roomId });
  f.store.revokeInvite(owner, { ...revokeInvite, inviteId: invite.request.inviteId, operationId: randomUUID() });
  assert.deepEqual(f.store.redeem(invite.redeem), joined);
  assert.equal(f.store.details(invite.guest, { roomId }).member.id, joined.member.id);
  const revokeMember = { roomId, memberId: joined.member.id, operationId: randomUUID() };
  assert.deepEqual(f.store.revokeMember(owner, revokeMember), { ok: true });
  const live = f.store.details(owner, { roomId });
  assert.deepEqual(live.invites, []);
  assert.equal(live.room.aclVersion, joined.room.aclVersion + 1);
  assert.equal(live.members.length, 1);
  f.reopen();
  assert.deepEqual(f.store.revokeMember(owner, revokeMember), { ok: true });
  assert.throws(() => f.store.redeem(invite.redeem), privateInvite);
  assert.throws(() => f.store.send(invite.guest, request), privateRoom);
  assert.throws(() => f.store.events(invite.guest, { roomId, cursor: before.cursor }), privateRoom);
  assert.throws(() => f.store.authorize(invite.guest, { roomId, permission: 'bindAgent' }), privateRoom);

  const next = f.invite(owner, roomId);
  const rejoined = f.store.redeem(next.redeem);
  assert.notEqual(rejoined.member.id, joined.member.id);
  assert.equal(rejoined.member.joinedSeq, 2);
  assert.deepEqual(f.store.events(next.guest, { roomId }).events, []);
  assert.throws(() => f.store.events(next.guest, { roomId, cursor: before.cursor }), badCursor);
  assert.equal(f.store.events(owner, { roomId }).events.length, 1);
});

test('one guest session proof can only be redeemed once and deadlines are enforced at the exact boundary', t => {
  const f = fixture(t);
  const owner = f.account();
  const { roomId } = f.room(owner);
  const soon = f.invite(owner, roomId);
  const joined = f.invite(owner, roomId);
  const another = f.invite(owner, roomId);
  f.advance(hour - 1);
  const first = f.store.redeem(joined.redeem);
  assert.equal(first.sessionExpiresAt - joined.response.invite.createdAt, 169 * hour - 1);
  assert.throws(() => f.store.redeem({ ...another.redeem, sessionToken: joined.redeem.sessionToken }), privateInvite);
  f.advance(1);
  assert.throws(() => f.store.redeem(soon.redeem), privateInvite);
  assert.deepEqual(f.store.redeem(joined.redeem), first);
  f.advance(168 * hour - 2);
  assert.equal(f.store.details(joined.guest, { roomId }).member.role, 'member');
  f.advance(1);
  assert.throws(() => f.store.details(joined.guest, { roomId }), privateRoom);
  assert.throws(() => f.store.redeem(joined.redeem), privateInvite);
  assert.equal(f.store.details(owner, { roomId }).members.length, 1);
});
