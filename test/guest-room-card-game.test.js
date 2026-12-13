'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createGuestRoomStore } = require('../src/guest-room-store');
const { createGuestRoomBotStore } = require('../src/guest-room-bots');
const { createGuestRoomCardGame } = require('../src/guest-room-card-game');

const token = () => randomBytes(32).toString('base64url');
const stateChanged = { status: 409, code: 'game_state_changed' };
const denied = { status: 403, code: 'game_seat_denied' };

function fixture(t, { deterministic = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-card-room-'));
  const file = path.join(dir, 'authority.sqlite');
  let time = 1_900_000_000_000;
  let db, rooms, bots, games;

  function open() {
    db?.close();
    db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
    db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), revoked_at INTEGER) STRICT;
    `);
    rooms = createGuestRoomStore(db, { now: () => time });
    bots = createGuestRoomBotStore(db, { rooms, now: () => time });
    games = createGuestRoomCardGame(db, { rooms, bots, ...(deterministic ? { dealSeed: () => 11933 } : {}) });
  }
  open();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function account() {
    const accountId = randomUUID(), deviceId = randomUUID();
    db.prepare('INSERT INTO accounts VALUES (?)').run(accountId);
    db.prepare('INSERT INTO devices VALUES (?, ?, NULL)').run(deviceId, accountId);
    return { accountId, deviceId };
  }

  function guest(owner, roomId, displayName, role = 'member') {
    const invite = { roomId, operationId: randomUUID(), inviteId: randomUUID(),
      token: token(), role, allowAgent: role === 'member', hours: 1 };
    rooms.invite(owner, invite);
    const guestToken = token();
    const { member } = rooms.redeem({ roomId, inviteId: invite.inviteId, token: invite.token,
      operationId: randomUUID(), sessionToken: guestToken, displayName });
    return { actor: { guestToken }, member };
  }

  function createRoom(owner, kind = 'game') {
    return rooms.create(owner, { operationId: randomUUID(), kind, title: '合成牌桌', displayName: '房主' });
  }

  function lobby(owner = account()) {
    const { room, member } = createRoom(owner);
    const roomId = room.id;
    const visitor = guest(owner, roomId, '来访玩家');
    const peer = guest(owner, roomId, '真人牌友');
    const observer = guest(owner, roomId, '观战者', 'spectator');
    const create = { roomId, operationId: randomUUID() };
    const { game } = games.create(owner, create);
    return { roomId, gameId: game.id, owner, players: [{ actor: owner, member }, visitor, peer], observer, create };
  }

  function sit(location, player, seatIndex) {
    const { roomId, gameId } = location;
    return games.seat(player.actor, { roomId, gameId, operationId: randomUUID(), seatIndex });
  }

  function start(location) {
    const { roomId, gameId, owner, players } = location;
    players.forEach((player, seatIndex) => sit(location, player, seatIndex));
    const start = { roomId, gameId, operationId: randomUUID() };
    assert.equal(games.start(owner, start).game.status, 'active');
    return start;
  }

  function enable(location, player, mode = 'agent') {
    const { roomId, gameId } = location;
    const current = games.view(player.actor, { roomId, gameId });
    return games.control(player.actor, { roomId, gameId, mode,
      expectedEpoch: current.game.mySeat.controllerEpoch, operationId: randomUUID() }).game;
  }

  function pair(location, player, device, deviceBotId, displayName) {
    const { roomId } = location;
    if (player.actor.accountId) {
      return bots.bind(device, { roomId, operationId: randomUUID(), deviceBotId, displayName }).binding;
    }
    const pairingId = randomUUID(), proof = token();
    bots.pair(player.actor, { roomId, operationId: randomUUID(), pairingId, token: proof });
    return bots.redeemPair(device, { roomId, operationId: randomUUID(), pairingId, token: proof, deviceBotId, displayName }).binding;
  }

  return { get db() { return db; }, get rooms() { return rooms; }, get games() { return games; },
    account, guest, createRoom, lobby, sit, start, enable, pair, open, advance: ms => { time += ms; } };
}

function noPrivate(value) {
  for (const key of ['seed', 'hands', 'hand', 'actionId', 'bindingId', 'deviceId', 'leaseId']) {
    assert(!JSON.stringify(value).includes('"' + key + '"'), 'public payload contains ' + key);
  }
}

function humanCommand(location, game, actionId = game.actions[0]?.id) {
  return { roomId: location.roomId, gameId: location.gameId, turn: game.observation.turn,
    controllerEpoch: game.mySeat.controllerEpoch, actionId, operationId: randomUUID() };
}

function agentCommand(location, job, actionId = job.game.actions[0]?.id) {
  return { roomId: location.roomId, gameId: location.gameId, operationId: randomUUID(), turn: job.turn,
    controllerEpoch: job.controllerEpoch, leaseId: job.leaseId, actionId };
}

async function modelFixture(t, name) {
  let calls = 0;
  const key = token();
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { playerId, observation, actions } = JSON.parse(raw);
    assert.equal(observation.currentBotId, playerId);
    assert.deepEqual(observation.players.filter(player => 'hand' in player).map(player => player.botId), [playerId]);
    assert.equal('seed' in observation, false);
    assert(actions.every(action => typeof action.id === 'string' && typeof action.label === 'string'));
    const chosen = chooseTurn(actions);
    calls += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ name, actionId: chosen.id }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return {
    get calls() { return calls; },
    async choose(playerId, job) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/turn', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(3000),
        body: JSON.stringify({ playerId, observation: job.game.observation, actions: job.game.actions }),
      });
      const result = await response.json();
      assert.equal(result.name, name);
      return result.actionId;
    }
  };
}

function chooseTurn(actions) {
  return actions.find(action => action.type === 'pass') ?? actions[0];
}

test('the table shares room ACLs, allows only eligible seats and exposes private information to exactly that seat', t => {
  const f = fixture(t);
  const location = f.lobby();
  const { roomId, gameId, owner, players, observer } = location;
  const other = f.account();
  assert.equal(f.games.create(owner, location.create).game.id, gameId);
  assert.throws(() => f.games.create(owner, { roomId, operationId: randomUUID() }), stateChanged);
  assert.throws(() => f.games.view(other, { roomId, gameId }), { status: 404, code: 'room_unavailable' });
  const chat = f.createRoom(owner, 'chat');
  assert.throws(() => f.games.create(owner, { roomId: chat.room.id, operationId: randomUUID() }), { status: 404, code: 'game_unavailable' });
  assert.throws(() => f.games.start(owner, { roomId, gameId, operationId: randomUUID() }), { status: 409, code: 'game_seats_incomplete' });
  assert.throws(() => f.sit(location, observer, 2), { status: 403, code: 'room_permission_denied' });
  f.sit(location, players[0], 1);
  assert.throws(() => f.sit(location, players[1], 1), { status: 409, code: 'game_seat_occupied' });
  f.sit(location, players[0], null);
  f.start(location);

  const game = f.games.view(owner, { roomId, gameId }).game;
  assert.deepEqual(game.seats.map(seat => seat.memberId), players.map(player => player.member.id));
  assert.equal(game.mySeat.index, 0);
  assert.equal(game.observation.players[0].hand.length, 17);
  assert.deepEqual(game.observation.players.slice(1).map(player => Object.hasOwn(player, 'hand')), [false, false]);
  assert(game.actions.length > 0);
  const guestBoard = f.games.view(players[1].actor, { roomId, gameId }).game;
  assert.deepEqual(guestBoard.observation.players.filter(player => 'hand' in player).map(player => player.botId), [players[1].member.id]);
  assert.deepEqual(guestBoard.actions, []);
  const spectatorBoard = f.games.view(observer.actor, { roomId, gameId }).game;
  assert.equal(spectatorBoard.mySeat, null);
  assert.deepEqual(spectatorBoard.actions, []);
  noPrivate(spectatorBoard);
  assert.throws(() => f.games.view(observer.actor, { roomId, gameId, memberId: players[1].member.id }), { status: 400 });
  assert.throws(() => f.games.move(players[1].actor, humanCommand(location, guestBoard, 'a0')), stateChanged);
  assert.throws(() => f.games.move(owner, humanCommand(location, game, 'a999999')), { status: 409, code: 'game_illegal_action' });
  const command = humanCommand(location, game);
  const first = f.games.move(owner, command);
  assert.deepEqual(f.games.move(owner, command), first);
  assert.throws(() => f.games.move(owner, { ...command, actionId: 'a1' }), { status: 409, code: 'room_operation_conflict' });
  assert.deepEqual(f.rooms.events(observer.actor, { roomId }).events, [first.event]);
  noPrivate(first.event);
});

test('a complete match plays with two independently bound model endpoints and a human across reconnect', async t => {
  const f = fixture(t);
  const location = f.lobby();
  const { roomId, gameId, owner, players, observer } = location;
  const [host, visitor] = players;
  const visitorDevice = f.account();
  const hostModel = await modelFixture(t, '房主自有模型');
  const visitorModel = await modelFixture(t, '来访者自有模型');
  f.pair(location, host, owner, 'home-bot', '主人的机器人');
  f.pair(location, visitor, visitorDevice, 'visitor-bot', '来访者的机器人');
  const start = f.start(location);
  f.enable(location, host);
  f.enable(location, visitor);

  const claim = { roomId, operationId: randomUUID() };
  assert.deepEqual(f.games.claim(visitorDevice, claim), { job: null });
  const firstHostJob = f.games.claim(owner, claim).job;
  assert.equal(firstHostJob.deviceBotId, 'home-bot');
  assert.deepEqual(f.games.claim(owner, claim).job, firstHostJob);
  const firstCommand = agentCommand(location, firstHostJob, await hostModel.choose(host.member.id, firstHostJob));
  const first = f.games.complete(owner, firstCommand);
  assert.deepEqual(f.games.complete(owner, firstCommand), first);
  assert.deepEqual(f.games.claim(owner, claim), { job: null });
  const observerPage = f.rooms.events(observer.actor, { roomId });
  assert.deepEqual(observerPage.events, [first.event]);

  const lateObserver = f.guest(owner, roomId, '晚到观众', 'spectator');
  const receipts = [first.event];
  for (let step = 0; step < 170; step++) {
    const publicBoard = f.games.view(observer.actor, { roomId, gameId }).game;
    if (publicBoard.status === 'finished') break;
    noPrivate(publicBoard);
    const index = players.findIndex(player => player.member.id === publicBoard.observation.currentBotId);
    if (index === 2) {
      const game = f.games.view(players[index].actor, { roomId, gameId }).game;
      receipts.push(f.games.move(players[index].actor, humanCommand(location, game, chooseTurn(game.actions).id)).event);
      continue;
    }
    const device = index === 0 ? owner : visitorDevice;
    const model = index === 0 ? hostModel : visitorModel;
    const job = f.games.claim(device, { roomId, gameId, operationId: randomUUID() }).job;
    assert.equal(job.deviceBotId, index === 0 ? 'home-bot' : 'visitor-bot');
    const command = agentCommand(location, job, await model.choose(players[index].member.id, job));
    receipts.push(f.games.complete(device, command).event);
    if (step === 3) f.open();
  }

  const finished = f.games.view(observer.actor, { roomId, gameId }).game;
  assert.equal(finished.status, 'finished');
  assert(finished.observation.result.winnerBotIds.length > 0);
  assert(hostModel.calls > 1);
  assert(visitorModel.calls > 1);
  assert(receipts.some(receipt => receipt.controller === 'human'));
  assert(receipts.some(receipt => receipt.controller === 'agent'));
  assert.equal(f.games.start(owner, start).game.status, 'finished');
  f.open();

  const replay = f.games.replay(observer.actor, { roomId, gameId });
  assert.deepEqual(replay.events, receipts);
  assert.deepEqual(replay.result, finished.observation.result);
  noPrivate(replay);
  assert.deepEqual(f.games.replay(lateObserver.actor, { roomId, gameId }).events, receipts.slice(1));
  const resumed = f.rooms.events(observer.actor, { roomId, cursor: observerPage.cursor, limit: 100 });
  assert.deepEqual(resumed.events, receipts.slice(1, 101));
});

test('the production shuffle leaves a complete private deck and resumes the exact hands and public replay', t => {
  const f = fixture(t, { deterministic: false });
  const location = f.lobby();
  const { roomId, gameId, owner, players, observer } = location;
  assert.deepEqual(f.games.claim(owner, { roomId, operationId: randomUUID() }), { job: null });
  f.start(location);
  const persisted = JSON.parse(f.db.prepare('SELECT state FROM guest_room_games WHERE id = ?').get(gameId).state);
  assert.deepEqual(persisted.hands.map(hand => hand.length), [17, 17, 17]);
  assert.equal(persisted.bottom.length, 3);
  const physical = [...persisted.hands.flat(), ...persisted.bottom].sort((a, b) => a - b);
  assert.deepEqual(physical, Array.from({ length: 54 }, (_, i) => i));
  assert.equal(Object.hasOwn(persisted, 'seed'), false);
  const before = f.games.view(owner, { roomId, gameId }).game;
  const replayed = f.games.move(owner, humanCommand(location, before, 'a0')).event;
  const views = () => players.map(player => f.games.view(player.actor, { roomId, gameId }));
  const privateViews = views();
  f.open();
  assert.deepEqual(views(), privateViews);
  const publicReplay = f.games.replay(observer.actor, { roomId, gameId });
  assert.deepEqual(publicReplay.events, [replayed]);
  noPrivate(publicReplay);
});

test('take-back, claim expiry, authority restart and membership revocation each fence a late model answer', t => {
  const f = fixture(t);
  const location = f.lobby();
  const { roomId, gameId, owner, players } = location;
  const [host, visitor] = players;
  const visitorDevice = f.account();
  f.pair(location, host, owner, 'home-bot', '主人的机器人');
  f.pair(location, visitor, visitorDevice, 'guest-bot', '来访者的机器人');
  f.start(location);

  f.enable(location, host);
  const current = () => f.games.view(owner, { roomId, gameId }).game;
  const request = () => ({ roomId, gameId, operationId: randomUUID() });
  const hostClaim = request();
  const job = f.games.claim(owner, hostClaim).job;
  assert.throws(() => f.games.move(owner, humanCommand(location, current(), 'a0')), denied);
  const human = f.enable(location, host, 'human');
  assert.equal(human.mySeat.controllerEpoch, job.controllerEpoch + 1);
  assert.throws(() => f.games.complete(owner, agentCommand(location, job)), stateChanged);
  assert.deepEqual(f.games.claim(owner, hostClaim), { job: null });
  assert.equal(f.games.replay(owner, { roomId, gameId }).events.length, 0);

  f.games.move(owner, humanCommand(location, human, 'a0'));
  f.enable(location, visitor);
  const expireRequest = request();
  const expiring = f.games.claim(visitorDevice, expireRequest).job;
  f.advance(90_000);
  assert.throws(() => f.games.complete(visitorDevice, agentCommand(location, expiring)), stateChanged);
  assert.deepEqual(f.games.claim(visitorDevice, expireRequest), { job: null });
  const restartRequest = request();
  const beforeRestart = f.games.claim(visitorDevice, restartRequest).job;
  f.open();
  assert.throws(() => f.games.complete(visitorDevice, agentCommand(location, beforeRestart)), stateChanged);
  assert.deepEqual(f.games.claim(visitorDevice, restartRequest), { job: null });
  const beforeRevoke = f.games.claim(visitorDevice, request()).job;
  f.rooms.revokeMember(owner, { roomId, memberId: visitor.member.id, operationId: randomUUID() });
  assert.deepEqual(f.games.claim(visitorDevice, request()), { job: null });
  assert.throws(() => f.games.complete(visitorDevice, agentCommand(location, beforeRevoke)), denied);
  assert.throws(() => f.games.view(visitor.actor, { roomId, gameId }), { status: 404, code: 'room_unavailable' });
  assert.deepEqual(current().seats.map(seat => seat.active), [true, false, true]);
  assert.equal(f.games.replay(owner, { roomId, gameId }).events.length, 1);
  const cancel = f.games.cancel(owner, request());
  assert.equal(cancel.game.status, 'canceled');
  assert.notEqual(f.games.create(owner, { roomId, operationId: randomUUID() }).game.id, gameId);
});
