'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createGuestRoomStore } = require('../src/guest-room-store');
const { createGuestRoomBotStore } = require('../src/guest-room-bots');
const { createPlatformAccountServer } = require('../src/platform-account-server');

const identity = () => ({ operationId: randomUUID() });
const proof = () => randomBytes(32).toString('base64url');
const unavailable = { status: 404, code: 'room_bot_unavailable' };
const pairingUnavailable = { status: 404, code: 'room_bot_pairing_unavailable' };
const stale = { status: 409, code: 'room_bot_lease_stale' };
const conflict = { status: 409, code: 'room_operation_conflict' };
const forbidden = { status: 403, code: 'room_permission_denied' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-room-bots-'));
  const database = path.join(dir, 'platform-account.sqlite');
  let timestamp = 1_900_000_000_000;
  let db, rooms, bots;
  function open() {
    db?.close();
    db = new DatabaseSync(database, { enableForeignKeyConstraints: true });
    db.exec(`CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), revoked_at INTEGER) STRICT;`);
    const now = () => timestamp;
    rooms = createGuestRoomStore(db, { now });
    bots = createGuestRoomBotStore(db, { rooms, now });
  }
  open();
  t.after(() => { db?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function device(accountId = randomUUID()) {
    const deviceId = randomUUID();
    db.prepare('INSERT OR IGNORE INTO accounts VALUES (?)').run(accountId);
    db.prepare('INSERT INTO devices (id,owner) VALUES (?,?)').run(deviceId, accountId);
    return { deviceId, accountId };
  }
  function join(owner, roomId, displayName, allowAgent = true) {
    const input = { roomId, ...identity(), inviteId: randomUUID(), token: proof(), role: 'member', allowAgent, hours: 1 };
    rooms.invite(owner, input);
    const guestToken = proof();
    const joined = rooms.redeem({ roomId, inviteId: input.inviteId, token: input.token,
      sessionToken: guestToken, displayName, ...identity() });
    return { actor: { guestToken }, ...joined };
  }
  function pair(guest, roomId) {
    const input = { roomId, pairingId: randomUUID(), token: proof(), ...identity() };
    const result = bots.pair(guest, input);
    return { input, result };
  }
  function redeem(paired, actor, localId, displayName) {
    const input = { ...paired.input, deviceBotId: localId, displayName, ...identity() };
    const result = bots.redeemPair(actor, input);
    return { input, result, binding: result.binding };
  }
  return { get rooms() { return rooms; }, get bots() { return bots; }, get db() { return db; }, device, join, pair, redeem,
    open, advance: ms => { timestamp += ms; } };
}

function setup(t) {
  const f = fixture(t);
  const owner = f.device(), peer = f.device();
  const { room, member } = f.rooms.create(owner, { title: '双人协作', kind: 'chat', displayName: '甲', ...identity() });
  const roomId = room.id;
  f.rooms.send(owner, { roomId, text: '[甲在游客加入前的文字]', ...identity() });
  const guest = f.join(owner, roomId, '乙');
  const first = f.bots.bind(owner, { roomId, deviceBotId: 'owner_local', displayName: '甲的 Bot', ...identity() });
  const paired = f.pair(guest.actor, roomId);
  const second = f.redeem(paired, peer, 'peer_local', '乙的 Bot');
  return { f, owner, peer, roomId, ownerMember: member, guest, ownerBot: first.binding, peerBot: second.binding, paired, redeemed: second };
}

function request(f, actor, roomId, bindingId, prompt) {
  const input = { roomId, bindingId, prompt, ...identity() };
  return { input, result: f.bots.request(actor, input) };
}

function claim(f, actor, roomId, bindingId) {
  const input = { roomId, bindingId, ...identity() };
  return { input, result: f.bots.claim(actor, input) };
}

function reply(f, actor, roomId, { job }, text) {
  const input = { roomId, jobId: job.id, leaseId: job.leaseId, text, ...identity() };
  return { input, result: f.bots.complete(actor, input) };
}

test('two room members use distinct Bot devices and get only their permitted room context', t => {
  const { f, owner, peer, roomId, ownerMember, guest, ownerBot, peerBot, paired, redeemed } = setup(t);
  assert.deepEqual(f.rooms.listOwned(owner, {}).rooms.map(room => room.id), [roomId]);
  assert.deepEqual(f.rooms.listOwned(peer, {}).rooms, []);
  assert.throws(() => f.rooms.listOwned(guest.actor, {}), { status: 404 });
  assert.deepEqual(f.bots.list(guest.actor, { roomId }).bindings.map(b => b.id).sort(), [ownerBot.id, peerBot.id].sort());
  assert.deepEqual(f.bots.redeemPair(peer, redeemed.input), redeemed.result);
  assert.throws(() => f.bots.redeemPair(owner, { ...redeemed.input, ...identity() }), pairingUnavailable);
  assert.deepEqual(f.bots.deviceBindings(peer, {}).bindings, [
    { roomId, roomTitle: '双人协作', deviceBotId: 'peer_local', ...peerBot }
  ]);

  const otherPeerDevice = f.device(peer.accountId);
  assert.deepEqual(f.bots.deviceBindings(otherPeerDevice, {}).bindings, []);
  const third = f.rooms.send(owner, { roomId, text: '共同问题背景', ...identity() });
  const asked = request(f, guest.actor, roomId, ownerBot.id, '请甲的 Bot 回答');
  assert.equal(asked.result.event.actor.id, guest.member.id);
  assert.deepEqual(asked.result.event.promptFor, ownerBot);
  assert.deepEqual(f.bots.request(guest.actor, asked.input), asked.result);
  assert.throws(() => f.bots.request(guest.actor, { ...asked.input, prompt: '改过' }), conflict);
  assert.throws(() => claim(f, peer, roomId, ownerBot.id), unavailable);
  const firstClaim = claim(f, owner, roomId, ownerBot.id);
  assert.equal(firstClaim.result.job.deviceBotId, 'owner_local');
  assert.deepEqual(firstClaim.result.job.context, [{ speaker: '甲', text: third.event.text }]);
  assert.deepEqual(f.bots.claim(owner, firstClaim.input), firstClaim.result);
  assert.deepEqual(claim(f, owner, roomId, ownerBot.id).result, { job: null });
  const answered = reply(f, owner, roomId, firstClaim.result, '甲的 Bot 的答复');
  assert.deepEqual(answered.result.event.actor, { id: ownerBot.id, memberId: ownerMember.id, displayName: ownerBot.displayName, type: 'bot' });
  assert.equal(answered.result.event.replyToSeq, asked.result.event.seq);

  request(f, owner, roomId, peerBot.id, '请乙的 Bot 回答');
  assert.throws(() => claim(f, otherPeerDevice, roomId, peerBot.id), unavailable);
  const other = claim(f, peer, roomId, peerBot.id).result;
  assert.equal(other.job.deviceBotId, 'peer_local');
  assert.deepEqual(other.job.context.map(entry => entry.speaker), ['甲', '乙', '甲的 Bot']);
  assert.throws(() => reply(f, owner, roomId, other, 'wrong device'), unavailable);
  const otherAnswer = reply(f, peer, roomId, other, '乙的 Bot 的答复');
  assert.equal(otherAnswer.result.event.actor.memberId, guest.member.id);
  const visible = f.rooms.events(guest.actor, { roomId }).events;
  assert.equal(visible.length, 5);
  const serialized = JSON.stringify(visible);
  for (const privateValue of ['owner_local', 'peer_local', owner.accountId, peer.deviceId, paired.input.token, '游客加入前']) {
    assert.equal(serialized.includes(privateValue), false);
  }
  assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM guest_room_bot_pairings').all()).includes(paired.input.token), false);
});

test('expired, revoked and previous-generation leases cannot inject a second Bot reply', t => {
  const { f, owner, peer, guest, peerBot, roomId } = setup(t);
  request(f, owner, roomId, peerBot.id, '开始任务');
  const expired = claim(f, peer, roomId, peerBot.id);
  f.advance(90_000);
  assert.throws(() => reply(f, peer, roomId, expired.result, '过期结果'), stale);
  assert.throws(() => f.bots.claim(peer, expired.input), stale);

  const beforeRestart = claim(f, peer, roomId, peerBot.id);
  assert.notEqual(beforeRestart.result.job.leaseId, expired.result.job.leaseId);
  f.open();
  assert.throws(() => reply(f, peer, roomId, beforeRestart.result, '以前进程的结果'), stale);
  assert.throws(() => f.bots.claim(peer, beforeRestart.input), stale);
  const afterRestart = claim(f, peer, roomId, peerBot.id);
  const submitted = reply(f, peer, roomId, afterRestart.result, '唯一会出现的答复');
  assert.deepEqual(f.bots.complete(peer, submitted.input), submitted.result);
  assert.throws(() => f.bots.complete(peer, { ...submitted.input, text: 'different' }), conflict);
  assert.throws(() => f.bots.complete(peer, { ...submitted.input, ...identity() }), stale);
  f.open();
  assert.deepEqual(f.bots.complete(peer, submitted.input), submitted.result);

  request(f, guest.actor, roomId, peerBot.id, '下一轮');
  const pending = claim(f, peer, roomId, peerBot.id);
  f.rooms.revokeMember(owner, { roomId, memberId: guest.member.id, ...identity() });
  assert.throws(() => reply(f, peer, roomId, pending.result, '不允许的结果'), unavailable);
  assert.throws(() => f.bots.request(guest.actor, { roomId, bindingId: peerBot.id, prompt: '发不出去', ...identity() }), { status: 404 });
  assert.deepEqual(f.bots.deviceBindings(peer, {}).bindings, []);
  assert.equal(f.rooms.events(owner, { roomId }).events.filter(event => event.actor.type === 'bot').length, 1);
});

test('pairing codes and room-Bot jobs are tied to their member, room and audience', t => {
  const { f, owner, peer, guest, peerBot, roomId } = setup(t);
  const pair = f.pair(guest.actor, roomId);
  const otherRoom = f.rooms.create(owner, { title: '另一个房间', kind: 'game', displayName: '甲', ...identity() }).room.id;
  assert.throws(() => f.bots.redeemPair(peer, {
    ...pair.input, roomId: otherRoom, deviceBotId: 'peer_local', displayName: '乙的 Bot', ...identity()
  }), pairingUnavailable);

  request(f, owner, roomId, peerBot.id, '授权旧阅览者的答复');
  const prior = claim(f, peer, roomId, peerBot.id);
  const newGuest = f.join(owner, roomId, '丙', false);
  assert.throws(() => f.pair(newGuest.actor, roomId), forbidden);
  assert.throws(() => f.redeem(pair, peer, 'peer_local', '乙的 Bot'), pairingUnavailable);
  assert.throws(() => reply(f, peer, roomId, prior.result, '不应发给新阅览者'), stale);
  assert.deepEqual(claim(f, peer, roomId, peerBot.id).result, { job: null });

  const nowPair = f.pair(guest.actor, roomId);
  const competingPair = f.pair(guest.actor, roomId);
  f.redeem(nowPair, peer, 'new_peer_local', '乙的新 Bot');
  assert.throws(() => f.redeem(competingPair, peer, 'different', '甲'), pairingUnavailable);
  request(f, owner, roomId, peerBot.id, '绑定变更后的请求');
  const current = claim(f, peer, roomId, peerBot.id);
  assert.equal(current.result.job.deviceBotId, 'new_peer_local');
  assert.deepEqual(f.bots.revoke(peer, { roomId, bindingId: peerBot.id, ...identity() }), { ok: true });
  assert.throws(() => reply(f, peer, roomId, current.result, '解绑后的结果'), unavailable);
  const timeBound = f.pair(guest.actor, roomId);
  f.advance(600_000);
  assert.throws(() => f.redeem(timeBound, peer, 'peer_local', '乙的 Bot'), pairingUnavailable);
  assert.equal(f.rooms.events(owner, { roomId }).events.filter(event => event.actor.type === 'bot').length, 0);
});

test('the account authority connects browser guest requests to two separately authenticated Bot devices', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-room-bots-http-'));
  let server;
  t.after(async () => {
    await server?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  server = await createPlatformAccountServer({ directory, guestRooms: true });
  function device(name) {
    const db = new DatabaseSync(path.join(directory, 'platform-account.sqlite'));
    const accountId = randomUUID(), deviceId = randomUUID(), key = proof();
    try {
      db.prepare('INSERT INTO accounts (id,display_name,login) VALUES (?,?,?)').run(accountId, name, name);
      db.prepare('INSERT INTO devices (id,owner,name,created_at) VALUES (?,?,?,?)').run(deviceId, accountId, name, Date.now());
      db.prepare('INSERT INTO sessions (digest,device_id,expires_at) VALUES (?,?,?)')
        .run(createHash('sha256').update(key).digest('hex'), deviceId, Date.now() + 60_000);
      return { Authorization: 'Bearer ' + key };
    } finally { db.close(); }
  }
  const firstDevice = device('first'), secondDevice = device('second');
  async function post(route, headers, body, expected = 200) {
    const response = await fetch(server.url + '/v1/rooms/' + route, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return { result, headers: response.headers };
  }
  const { result: { room } } = await post('create', firstDevice,
    { kind: 'chat', title: '匿名房间', displayName: '甲', ...identity() });
  const roomId = room.id;
  const inviteId = randomUUID(), inviteProof = proof();
  await post('invite', firstDevice, {
    roomId, inviteId, token: inviteProof, role: 'member', allowAgent: true, hours: 1, ...identity()
  });
  const browser = { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' };
  const { headers, result: { member: guest } } = await post('redeem', browser,
    { roomId, inviteId, token: inviteProof, sessionToken: proof(), displayName: '乙', ...identity() });
  const cookie = headers.get('set-cookie').split(';')[0];
  const guestScope = { ...browser, Cookie: cookie };
  const pair = { roomId, pairingId: randomUUID(), token: proof(), ...identity() };
  await post('bots/pair', guestScope, pair);
  const { result: { binding: b } } = await post('bots/redeem', secondDevice,
    { ...pair, deviceBotId: 'peer_bot', displayName: '乙 Bot', ...identity() });
  const { result: { binding: a } } = await post('bots/bind', firstDevice,
    { roomId, deviceBotId: 'owner_bot', displayName: '甲 Bot', ...identity() });
  const { result: botList } = await post('bots/list', guestScope, { roomId });
  assert.deepEqual(botList.bindings.map(entry => entry.id).sort(), [a.id, b.id].sort());

  const { result: { event: askedA } } = await post('bots/request', guestScope,
    { roomId, bindingId: a.id, prompt: '请甲 Bot 过目。', ...identity() });
  const { result: { job: jobA } } = await post('bots/claim', firstDevice,
    { roomId, bindingId: a.id, ...identity() });
  const { result: { event: replyA } } = await post('bots/complete', firstDevice,
    { roomId, jobId: jobA.id, leaseId: jobA.leaseId, text: '甲 Bot 回复。', ...identity() });
  assert.equal(replyA.replyToSeq, askedA.seq);
  await post('bots/request', firstDevice,
    { roomId, bindingId: b.id, prompt: '请乙 Bot 复查。', ...identity() });
  await post('bots/claim', firstDevice, { roomId, bindingId: b.id, ...identity() }, 404);
  const { result: { job: jobB } } = await post('bots/claim', secondDevice,
    { roomId, bindingId: b.id, ...identity() });
  assert.equal(jobB.deviceBotId, 'peer_bot');
  assert.equal(jobB.context.at(-1).text, '甲 Bot 回复。');
  await post('bots/complete', secondDevice,
    { roomId, jobId: jobB.id, leaseId: jobB.leaseId, text: '乙 Bot 回复。', ...identity() });
  const { result: refreshed } = await post('events', guestScope, { roomId });
  assert.deepEqual(refreshed.events.map(event => [event.actor.type, event.actor.displayName]), [
    ['human', '乙'], ['bot', '甲 Bot'], ['human', '甲'], ['bot', '乙 Bot'],
  ]);
  await post('revoke/member', firstDevice, { roomId, memberId: guest.id, ...identity() });
  await post('events', guestScope, { roomId, cursor: refreshed.cursor }, 404);
  assert.deepEqual((await post('bots/device', secondDevice, {})).result, { bindings: [] });
});
