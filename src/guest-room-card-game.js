'use strict';

const { randomInt, randomUUID } = require('node:crypto');
const { isRoomId } = require('./guest-room-store');
const engine = require('./game-plugin/engine.cjs');

const RULES = 'doudizhu';
const RULES_VERSION = 1;
const SEAT_COUNT = 3;
const CLAIM_MS = 90_000;

function throwError(status, code) {
  throw Object.assign(new Error(code), { status, code });
}

function dealPrivateCards(memberIds) {
  // The engine supplies the starting seat/bid state. Its seeded layout
  // assigns every physical card once. Permute the identities with the OS RNG
  // so observing one hand cannot narrow the deck to a 32-bit shuffle seed.
  const state = engine.start(RULES, memberIds, 1);
  const identities = Array.from({ length: 54 }, (_, index) => index);
  for (let index = identities.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    [identities[index], identities[other]] = [identities[other], identities[index]];
  }
  state.hands = state.hands.map(hand => hand.map(card => identities[card]).sort((left, right) => left - right));
  state.bottom = state.bottom.map(card => identities[card]);
  delete state.seed;
  return state;
}

function createGuestRoomCardGame(db, { rooms, bots, dealSeed, fail = throwError } = {}) {
  const invalid = () => fail(400, 'invalid_game_input');
  const stale = () => fail(409, 'game_state_changed');
  const denied = () => fail(403, 'game_seat_denied');
  const unavailable = () => fail(404, 'game_unavailable');
  // Claims belong to the running authority. A restart does not restore an
  // outstanding model invocation or accept the previous process's answer.
  const incarnation = randomUUID();

  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_room_game_runtime (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), incarnation TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_games (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES guest_rooms(id),
      rules_version INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('lobby','active','finished','canceled')),
      revision INTEGER NOT NULL DEFAULT 1, state TEXT,
      created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER,
      UNIQUE(room_id, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_room_games_room ON guest_room_games(room_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS guest_room_games_live ON guest_room_games(room_id) WHERE status IN ('lobby','active');
    CREATE TABLE IF NOT EXISTS guest_room_game_seats (
      room_id TEXT NOT NULL, game_id TEXT NOT NULL, seat_index INTEGER NOT NULL CHECK (seat_index BETWEEN 0 AND 2),
      member_id TEXT NOT NULL, controller_epoch INTEGER NOT NULL DEFAULT 1,
      binding_id TEXT, binding_epoch INTEGER,
      CHECK ((binding_id IS NULL) = (binding_epoch IS NULL)),
      PRIMARY KEY(game_id, seat_index), UNIQUE(game_id, member_id),
      FOREIGN KEY(room_id, game_id) REFERENCES guest_room_games(room_id, id),
      FOREIGN KEY(room_id, member_id) REFERENCES guest_room_members(room_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_game_claims (
      game_id TEXT PRIMARY KEY REFERENCES guest_room_games(id), id TEXT NOT NULL,
      incarnation TEXT NOT NULL, expires_at INTEGER NOT NULL,
      seat_index INTEGER NOT NULL, turn INTEGER NOT NULL, controller_epoch INTEGER NOT NULL,
      member_epoch INTEGER NOT NULL, acl_version INTEGER NOT NULL,
      binding_id TEXT NOT NULL, binding_epoch INTEGER NOT NULL, account_id TEXT NOT NULL, device_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_game_claim_attempts (
      game_id TEXT NOT NULL REFERENCES guest_room_games(id), account_id TEXT NOT NULL, device_id TEXT NOT NULL,
      operation_id TEXT NOT NULL, lease_id TEXT NOT NULL,
      PRIMARY KEY(game_id, account_id, device_id, operation_id)
    ) STRICT;
  `);
  db.prepare(`INSERT INTO guest_room_game_runtime(singleton, incarnation) VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET incarnation = excluded.incarnation`).run(incarnation);
  const readIncarnation = db.prepare('SELECT incarnation FROM guest_room_game_runtime WHERE singleton = 1');

  const latest = db.prepare('SELECT * FROM guest_room_games WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1');
  const find = db.prepare('SELECT * FROM guest_room_games WHERE room_id = ? AND id = ?');
  const insert = db.prepare(`
    INSERT INTO guest_room_games (id, room_id, rules_version, status, created_at) VALUES (?, ?, ?, 'lobby', ?)
  `);
  const findOpen = db.prepare(`SELECT id FROM guest_room_games WHERE room_id = ? AND status IN ('lobby','active')`);
  const roomGameCount = db.prepare('SELECT count(*) AS count FROM guest_room_games WHERE room_id = ?');
  const readSeats = db.prepare('SELECT * FROM guest_room_game_seats WHERE game_id = ? ORDER BY seat_index');
  const ownSeat = db.prepare('SELECT * FROM guest_room_game_seats WHERE game_id = ? AND member_id = ?');
  const deleteSeat = db.prepare('DELETE FROM guest_room_game_seats WHERE game_id = ? AND member_id = ?');
  const insertSeat = db.prepare(`
    INSERT INTO guest_room_game_seats (room_id, game_id, seat_index, member_id) VALUES (?, ?, ?, ?)
  `);
  const bump = db.prepare('UPDATE guest_room_games SET revision = revision + 1 WHERE id = ?');
  const activate = db.prepare(`
    UPDATE guest_room_games SET status = 'active', started_at = ?, state = ?, revision = revision + 1 WHERE id = ?
  `);
  const setBoard = db.prepare(`
    UPDATE guest_room_games SET state = ?, status = ?, ended_at = ?, revision = revision + 1 WHERE id = ?
  `);
  const cancelBoard = db.prepare(`
    UPDATE guest_room_games SET status = 'canceled', ended_at = ?, revision = revision + 1 WHERE id = ?
  `);
  const setController = db.prepare(`
    UPDATE guest_room_game_seats SET controller_epoch = controller_epoch + 1, binding_id = ?, binding_epoch = ?
    WHERE game_id = ? AND member_id = ?
  `);
  const readClaim = db.prepare('SELECT * FROM guest_room_game_claims WHERE game_id = ?');
  const readClaimAttempt = db.prepare(`SELECT lease_id FROM guest_room_game_claim_attempts
    WHERE game_id = ? AND account_id = ? AND device_id = ? AND operation_id = ?`);
  const saveClaimAttempt = db.prepare(`INSERT INTO guest_room_game_claim_attempts
    (game_id, account_id, device_id, operation_id, lease_id) VALUES (?, ?, ?, ?, ?)`);
  const deleteClaim = db.prepare('DELETE FROM guest_room_game_claims WHERE game_id = ?');
  const deleteSeatClaim = db.prepare('DELETE FROM guest_room_game_claims WHERE game_id = ? AND seat_index = ?');
  const insertClaim = db.prepare(`
    INSERT INTO guest_room_game_claims
      (game_id, id, incarnation, expires_at, seat_index, turn, controller_epoch,
       member_epoch, acl_version, binding_id, binding_epoch, account_id, device_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function fields(input, allowed) {
    if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
        Object.keys(input).some(key => !allowed.includes(key)) || !isRoomId(input.roomId)) invalid();
  }

  function id(value) {
    if (!isRoomId(value)) invalid();
    return value;
  }

  function positive(value) {
    if (!Number.isSafeInteger(value) || value < 1) invalid();
  }

  function moveInput(input, allowed) {
    fields(input, allowed);
    id(input.gameId);
    id(input.operationId);
    positive(input.controllerEpoch);
    if (!Number.isSafeInteger(input.turn) || input.turn < 0 || typeof input.actionId !== 'string' ||
        !/^a(?:0|[1-9][0-9]{0,5})$/.test(input.actionId)) invalid();
  }

  function gameRoom(ctx) {
    if (ctx.room.kind !== 'game') unavailable();
  }

  function load(ctx, gameId) {
    gameRoom(ctx);
    const game = gameId ? find.get(ctx.room.id, gameId) : latest.get(ctx.room.id);
    if (!game || game.rules_version !== RULES_VERSION) unavailable();
    return game;
  }

  function stateOf(game) {
    return game.state ? JSON.parse(game.state) : null;
  }

  function controller(seat) {
    return seat.binding_id ? 'agent' : 'human';
  }

  function boundAgent(ctx, seat) {
    if (!seat?.binding_id) return null;
    const binding = bots?.gameBinding(ctx, seat.member_id);
    return binding?.id === seat.binding_id && binding.epoch === seat.binding_epoch ? binding : null;
  }

  function privateActions(state) {
    return engine.legalActions(state).map(({ id, type, label }) => ({ id, type, label }));
  }

  function present(ctx, game, member, { agent = false } = {}) {
    const rows = readSeats.all(game.id);
    const state = stateOf(game);
    const own = rows.find(seat => seat.member_id === member.id);
    const currentMember = state?.botIds[state.current];
    const actions = game.status === 'active' && own && currentMember === member.id &&
      (controller(own) === 'human' || agent) ? privateActions(state) : [];

    return { id: game.id, rules: RULES, rulesVersion: game.rules_version,
      status: game.status, revision: game.revision, createdAt: game.created_at,
      startedAt: game.started_at, endedAt: game.ended_at,
      seats: Array.from({ length: SEAT_COUNT }, (_, index) => {
        const row = rows.find(seat => seat.seat_index === index);
        if (!row) return { index };
        const current = ctx.member(row.member_id);
        return { index, memberId: row.member_id, displayName: current?.displayName ?? null,
          active: !!current, controller: controller(row) };
      }),
      mySeat: own ? { index: own.seat_index, controller: controller(own), controllerEpoch: own.controller_epoch,
        agentAvailable: !!bots?.gameBinding(ctx, member.id) } : null,
      observation: state ? engine.observe(state, own ? member.id : null, { reveal: false }) : null,
      actions,
    };
  }

  function command(ctx, game, member, operationId, intent, work) {
    const key = 'card-game:' + game.id + ':' + member.id;
    return ctx.operation(key, operationId, intent, work);
  }

  function ownPlayingSeat(game, member) {
    const seat = ownSeat.get(game.id, member.id);
    if (!seat) denied();
    return seat;
  }

  function expectedTurn(game, seat, input) {
    const state = stateOf(game);
    if (game.status !== 'active' || state.turn !== input.turn ||
        state.botIds[state.current] !== seat.member_id || seat.controller_epoch !== input.controllerEpoch) stale();
    return state;
  }

  function play(ctx, game, state, member, actionId, agent) {
    let next;
    try {
      next = engine.apply(state, actionId);
    } catch (error) {
      if (error.code !== 'GAME_ILLEGAL_ACTION') throw error;
      fail(409, 'game_illegal_action');
    }
    const ended = !!next.state.result;
    setBoard.run(JSON.stringify(next.state), ended ? 'finished' : 'active', ended ? ctx.timestamp : null, game.id);
    deleteClaim.run(game.id);
    return { event: ctx.publish(member.id, { type: 'game-move', gameId: game.id, turn: next.event.turn,
      memberId: member.id, controller: agent ? 'agent' : 'human', action: next.event.type, label: next.event.label }) };
  }

  function deviceActor(actor) {
    if (!actor || actor.guestToken !== undefined || !isRoomId(actor.accountId) || !isRoomId(actor.deviceId)) denied();
  }

  function ensureIncarnation() {
    if (readIncarnation.get().incarnation !== incarnation) stale();
  }

  function validClaim(claim, ctx, state, seat, member, binding) {
    return !!claim && claim.incarnation === incarnation && claim.expires_at > ctx.timestamp &&
      claim.acl_version === ctx.room.aclVersion && claim.seat_index === seat.seat_index &&
      claim.turn === state.turn && claim.controller_epoch === seat.controller_epoch &&
      claim.member_epoch === member.epoch && claim.binding_id === binding.id && claim.binding_epoch === binding.epoch &&
      claim.account_id === binding.accountId && claim.device_id === binding.deviceId;
  }

  function claimView(ctx, game, member, binding, claim) {
    return { job: { leaseId: claim.id, turn: claim.turn, controllerEpoch: claim.controller_epoch,
      deviceBotId: binding.deviceBotId, game: present(ctx, game, member, { agent: true }), expiresAt: claim.expires_at } };
  }

  function create(actor, input) {
    fields(input, ['roomId', 'operationId']);
    return rooms.withExtension(input.roomId, true, ctx => {
      gameRoom(ctx);
      const owner = ctx.authorize(actor, 'manage');
      const gameId = ctx.operation('card-game:create:' + owner.id, input.operationId, [RULES], () => {
        if (findOpen.get(ctx.room.id)) stale();
        if (roomGameCount.get(ctx.room.id).count >= 100) fail(429, 'game_room_quota');
        const created = randomUUID();
        insert.run(created, ctx.room.id, RULES_VERSION, ctx.timestamp);
        return created;
      });
      return { game: present(ctx, load(ctx, gameId), owner) };
    });
  }

  function seat(actor, input) {
    fields(input, ['roomId', 'gameId', 'seatIndex', 'operationId']);
    id(input.gameId);
    const { seatIndex } = input;
    if (seatIndex !== null && (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= SEAT_COUNT)) invalid();
    return rooms.withExtension(input.roomId, true, ctx => {
      const member = ctx.authorize(actor, 'send');
      const game = load(ctx, input.gameId);
      command(ctx, game, member, input.operationId, ['seat', seatIndex], () => {
        if (game.status !== 'lobby') stale();
        const rows = readSeats.all(game.id);
        const occupied = rows.find(row => row.seat_index === seatIndex);
        if (occupied && occupied.member_id !== member.id) fail(409, 'game_seat_occupied');
        if (occupied?.member_id === member.id) return true;
        const removed = deleteSeat.run(game.id, member.id);
        if (seatIndex !== null) insertSeat.run(ctx.room.id, game.id, seatIndex, member.id);
        if (removed.changes || seatIndex !== null) bump.run(game.id);
        return true;
      });
      return { game: present(ctx, load(ctx, game.id), member) };
    });
  }

  function start(actor, input) {
    fields(input, ['roomId', 'gameId', 'operationId']);
    id(input.gameId);
    return rooms.withExtension(input.roomId, true, ctx => {
      const owner = ctx.authorize(actor, 'manage');
      const game = load(ctx, input.gameId);
      command(ctx, game, owner, input.operationId, ['start'], () => {
        if (game.status !== 'lobby') stale();
        const seats = readSeats.all(game.id);
        if (seats.length !== SEAT_COUNT || seats.some(row => !ctx.member(row.member_id))) fail(409, 'game_seats_incomplete');
        const memberIds = seats.map(row => row.member_id);
        const state = dealSeed ? engine.start(RULES, memberIds, dealSeed()) : dealPrivateCards(memberIds);
        activate.run(ctx.timestamp, JSON.stringify(state), game.id);
        return true;
      });
      return { game: present(ctx, load(ctx, game.id), owner) };
    });
  }

  function cancel(actor, input) {
    fields(input, ['roomId', 'gameId', 'operationId']);
    id(input.gameId);
    return rooms.withExtension(input.roomId, true, ctx => {
      const owner = ctx.authorize(actor, 'manage');
      const game = load(ctx, input.gameId);
      command(ctx, game, owner, input.operationId, ['cancel'], () => {
        if (!['lobby', 'active'].includes(game.status)) stale();
        deleteClaim.run(game.id);
        cancelBoard.run(ctx.timestamp, game.id);
        return true;
      });
      return { game: present(ctx, load(ctx, game.id), owner) };
    });
  }

  function view(actor, input) {
    fields(input, ['roomId', 'gameId']);
    if (input.gameId !== undefined) id(input.gameId);
    return rooms.withExtension(input.roomId, false, ctx => {
      const member = ctx.authorize(actor, 'read');
      gameRoom(ctx);
      const row = input.gameId ? load(ctx, input.gameId) : latest.get(ctx.room.id);
      return { game: row?.rules_version === RULES_VERSION ? present(ctx, row, member) : null };
    });
  }

  function control(actor, input) {
    fields(input, ['roomId', 'gameId', 'expectedEpoch', 'mode', 'operationId']);
    id(input.gameId);
    positive(input.expectedEpoch);
    if (input.mode !== 'human' && input.mode !== 'agent') invalid();
    return rooms.withExtension(input.roomId, true, ctx => {
      const member = ctx.authorize(actor, input.mode === 'agent' ? 'bindAgent' : 'send');
      const game = load(ctx, input.gameId);
      const seat = ownPlayingSeat(game, member);
      command(ctx, game, member, input.operationId, ['control', input.mode, input.expectedEpoch], () => {
        if (game.status !== 'active' || seat.controller_epoch !== input.expectedEpoch) stale();
        const binding = input.mode === 'agent' ? bots?.gameBinding(ctx, member.id) : null;
        if (input.mode === 'agent' && !binding) fail(409, 'game_agent_unavailable');
        if ((binding?.id ?? null) === seat.binding_id && (binding?.epoch ?? null) === seat.binding_epoch) return true;
        deleteSeatClaim.run(game.id, seat.seat_index);
        setController.run(binding?.id ?? null, binding?.epoch ?? null, game.id, member.id);
        bump.run(game.id);
        return true;
      });
      return { game: present(ctx, load(ctx, game.id), member) };
    });
  }

  function move(actor, input) {
    moveInput(input, ['roomId', 'gameId', 'turn', 'controllerEpoch', 'actionId', 'operationId']);
    return rooms.withExtension(input.roomId, true, ctx => {
      const member = ctx.authorize(actor, 'send');
      const game = load(ctx, input.gameId);
      const seat = ownPlayingSeat(game, member);
      return command(ctx, game, member, input.operationId, ['move', input.turn, input.controllerEpoch, input.actionId], () => {
        const state = expectedTurn(game, seat, input);
        if (seat.binding_id) denied();
        return play(ctx, game, state, member, input.actionId, false);
      });
    });
  }

  function claim(actor, input) {
    fields(input, ['roomId', 'gameId', 'operationId']);
    if (input.gameId !== undefined) id(input.gameId);
    id(input.operationId);
    deviceActor(actor);
    return rooms.withExtension(input.roomId, true, ctx => {
      ensureIncarnation();
      if (ctx.room.kind !== 'game') return { job: null };
      const game = input.gameId ? find.get(ctx.room.id, input.gameId) : latest.get(ctx.room.id);
      if (game?.status !== 'active' || game.rules_version !== RULES_VERSION) return { job: null };
      const state = stateOf(game);
      const seat = ownSeat.get(game.id, state.botIds[state.current]);
      const member = seat && ctx.member(seat.member_id);
      const binding = member && boundAgent(ctx, seat);
      if (!binding || !bots.ownsGameBinding(actor, binding)) return { job: null };

      const existing = readClaim.get(game.id);
      const attempt = readClaimAttempt.get(game.id, actor.accountId, actor.deviceId, input.operationId);
      const live = validClaim(existing, ctx, state, seat, member, binding);
      if (attempt) return live && existing.id === attempt.lease_id ? claimView(ctx, game, member, binding, existing) : { job: null };
      if (live) return { job: null };
      deleteClaim.run(game.id);
      const leaseId = randomUUID();
      insertClaim.run(game.id, leaseId, incarnation, ctx.timestamp + CLAIM_MS, seat.seat_index,
        state.turn, seat.controller_epoch, member.epoch, ctx.room.aclVersion,
        binding.id, binding.epoch, actor.accountId, actor.deviceId);
      saveClaimAttempt.run(game.id, actor.accountId, actor.deviceId, input.operationId, leaseId);
      return claimView(ctx, game, member, binding, readClaim.get(game.id));
    });
  }

  function complete(actor, input) {
    moveInput(input, ['roomId', 'gameId', 'turn', 'controllerEpoch', 'leaseId', 'actionId', 'operationId']);
    id(input.leaseId);
    deviceActor(actor);
    return rooms.withExtension(input.roomId, true, ctx => {
      ensureIncarnation();
      const game = load(ctx, input.gameId);
      const belongs = readSeats.all(game.id).some(seat => {
        const binding = bots?.gameBinding(ctx, seat.member_id);
        return binding && bots.ownsGameBinding(actor, binding);
      });
      if (!belongs) denied();

      const key = 'card-game:' + game.id + ':device:' + actor.accountId + ':' + actor.deviceId;
      const intent = [input.leaseId, input.turn, input.controllerEpoch, input.actionId];
      return ctx.operation(key, input.operationId, intent, () => {
        const lease = readClaim.get(game.id);
        const seat = lease && readSeats.all(game.id).find(row => row.seat_index === lease.seat_index);
        const member = seat && ctx.member(seat.member_id);
        const binding = member && boundAgent(ctx, seat);
        if (!binding || !bots.ownsGameBinding(actor, binding) || lease.id !== input.leaseId) stale();
        const state = expectedTurn(game, seat, input);
        if (!validClaim(lease, ctx, state, seat, member, binding)) stale();
        return play(ctx, game, state, member, input.actionId, true);
      });
    });
  }

  function replay(actor, input) {
    fields(input, ['roomId', 'gameId']);
    id(input.gameId);
    return rooms.withExtension(input.roomId, false, ctx => {
      const member = ctx.authorize(actor, 'read');
      const game = load(ctx, input.gameId);
      return { gameId: game.id, rules: RULES, rulesVersion: game.rules_version,
        events: ctx.gameHistory(game.id, member.joinedSeq), result: stateOf(game)?.result ?? null };
    });
  }

  return { create, seat, start, cancel, view, control, move, claim, complete, replay };
}

module.exports = { createGuestRoomCardGame };
