'use strict';
// 驿路通商 / Caravan Routes: kernel invariants, host seat rules, observation
// boundary, benchmark attribution and the real DSH action channel. Every game
// here is played by the deterministic rules policy through the same facade the
// app uses; nothing is a hand-written expectation of a finished table.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const e = require('../src/game-plugin/engine.cjs');
const kernel = require('../src/game-plugin/games/caravan/engine.cjs');
const map = require('../src/game-plugin/games/caravan/map.cjs');
const { registry } = require('../src/game-registry');
const { openGameSpaceService } = require('../src/game-space-service');
const { createGameRunner } = require('../src/game-space-runner');

const ROOT = path.join(__dirname, '..');
const DECK = kernel.DECK_SIZE;

function play(seats, seed, dealer = 0) {
  const ids = Array.from({ length: seats }, (_, i) => 'seat' + i);
  let match = e.start('caravan', ids, seed, dealer);
  const log = [];
  const applied = [];
  while (!match.result) {
    const legal = e.legalActions(match);
    assert(legal.length > 0, seats + '/' + seed + ': the turn always offers an action');
    assert.deepEqual(legal.map(action => action.id), legal.map((_, index) => 'a' + index));
    assert(legal.every(action => action.label && typeof action.label === 'string'));
    const actionId = e.choose(match, legal);
    applied.push(legal.find(action => action.id === actionId));
    log.push(actionId);
    match = e.apply(match, actionId).state;
  }
  return { match, log, applied, ids, seed, seats };
}

function stripPrivate(view) {
  const copy = JSON.parse(JSON.stringify(view));
  copy.players.forEach(player => { delete player.hand; delete player.contracts; });
  return copy;
}

test('the registered caravan descriptor declares its own seat rule', () => {
  const game = registry.get('caravan');
  assert.equal(game.name, '驿路通商');
  assert.equal(game.rulesVersion, 'caravan/1');
  assert.deepEqual([game.minSeats, game.maxSeats], [3, 5]);
  assert.equal(game.autoSeats, null, 'seat count alone never picks the caravan game');
  assert.equal(registry.playerPerspective('caravan'), true);
  assert.equal(registry.seatsError('caravan', 3), '');
  assert.equal(registry.seatsError('caravan', 5), '');
  assert.match(registry.seatsError('caravan', 2), /3–5/);
  assert.match(registry.seatsError('caravan', 6), /3–5/);
  assert.equal(registry.bySeats(5), null);
});

test('the board the UI draws is generated from the rules map', () => {
  // Byte-exact: the generator prints changed:false only when the committed
  // renderer copy is still what the current map module renders.
  const out = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'generate-caravan-map.js')],
    { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(out.changed, false, 'renderer board copy is stale; run npm run game:map');
  const board = require('../renderer/openbot-game-caravan-map');
  assert.deepEqual(board.cities.map(city => ({ id: city.id, x: city.x, y: city.y })),
    map.CITIES.map(city => ({ id: city.id, x: city.x, y: city.y })));
  assert.deepEqual(board.routes, map.ROUTES.map(route => ({ id: route.id, from: route.from, to: route.to, length: route.length, color: route.color })));
  assert.equal(board.routes.length, map.ROUTES.length);
  assert.equal(new Set(board.routes.map(route => [route.from, route.to].sort().join('|'))).size, map.ROUTES.length, 'no duplicated corridor');
  assert.equal(fs.existsSync(path.join(ROOT, 'renderer/assets/game/icons/caravan.svg')), true);
});

test('full games for 3–5 seats conserve cards, wagons and corridors, and replay exactly', () => {
  let finals = 0, doubles = 0;
  for (let seats = 3; seats <= 5; seats++) {
    const wagonTotal = kernel.LIMITS.wagons[seats] * seats;
    for (let seed = 1; seed <= 24; seed++) {
      const { match, log, applied, ids } = play(seats, seed, seed % seats);
      const label = seats + ' seats / seed ' + seed;
      assert(match.result, label + ': terminates');
      assert(match.turn <= kernel.LIMITS.maxTurns, label + ': inside the turn limit');
      assert(kernel.LIMITS.wagons[seats] > 0, label + ': wagons declared per seat count');

      // Cards: 56 goods vouchers are always somewhere on the table.
      const held = match.hands.reduce((sum, hand) => sum + hand.length, 0);
      assert.equal(held + match.deck.length + match.discard.length + match.market.length, DECK, label + ': card conservation');
      assert.equal(new Set(match.hands.flat().concat(match.deck, match.discard, match.market)).size, DECK, label + ': no voucher duplicated');

      // Corridors: claimed at most once, and wagons spent equal their length.
      const claimedIds = Object.keys(match.owner);
      assert.equal(claimedIds.length, new Set(claimedIds).size, label + ': one owner per corridor');
      const spent = claimedIds.reduce((sum, routeId) => sum + map.ROUTE_BY_ID.get(routeId).length, 0);
      assert.equal(spent, wagonTotal - match.wagons.reduce((a, b) => a + b, 0), label + ': wagon conservation');
      assert.equal(Object.keys(match.award).length, claimedIds.length, label + ': one award per corridor');

      // Every claim paid exactly the corridor length from the acting hand.
      applied.forEach((action, index) => {
        if (action.type !== 'claim') return;
        const route = map.ROUTE_BY_ID.get(action.routeId);
        assert.equal(action.cards.length, route.length, label + ': payment size');
        assert.equal(new Set(action.cards).size, action.cards.length, label + ': no card spent twice');
        if (route.color !== map.ANY) {
          assert(action.cards.every(card => kernel.colorOf(card) === route.color || kernel.colorOf(card) === map.CAMEL), label + ': payment colour');
        }
        assert(action.points === action.base || action.points === action.base * 2, label + ': season premium is exactly the double');
        if (action.points > action.base) doubles++;
        void index;
      });
      if (match.result.reason === 'final-round-complete') finals++;

      // Scoring follows the pinned formula and the winner is the top score.
      for (const row of match.result.details) {
        const expected = row.contracts.reduce((sum, contract) => sum + (contract.done ? contract.value : -Math.ceil(contract.value / 2)), 0);
        assert.equal(row.contractScore, expected, label + ': contract score');
        assert.equal(row.score, row.routePoints + row.contractScore + row.networkBonus, label + ': total');
        assert.equal(match.result.scores[row.botId], row.score);
        assert.equal(row.claimed, Object.values(match.owner).filter(seat => match.botIds[seat] === row.botId).length);
      }
      const best = Math.max(...match.result.details.map(row => row.score));
      assert.deepEqual(match.result.winnerBotIds,
        match.result.details.filter(row => row.score === best).map(row => row.botId), label + ': winners are the top scores');
      assert.deepEqual(Object.keys(match.result.scores).sort(), [...ids].sort());

      // Replay from the seed and the exact action log reproduces the table.
      let replay = e.start('caravan', ids, seed, seed % seats);
      for (const actionId of log) replay = e.apply(replay, actionId).state;
      assert.deepEqual(replay, match, label + ': exact replay');
    }
  }
  assert(finals > 0, 'the final-round trigger is actually reached');
  assert(doubles > 0, 'the seasonal doubling is actually awarded');
});

test('legal actions stay inside the rules: supply, wagons, ownership and contract ceiling', () => {
  const { match } = play(4, 8, 1);
  const fresh = e.start('caravan', ['a', 'b', 'c', 'd', 'e'], 9, 0);
  for (const action of e.legalActions(fresh)) {
    if (action.type === 'draw') assert(fresh.deck.length + fresh.discard.length > 0);
    if (action.type === 'take') assert(action.card !== undefined && action.marketIndex >= 0);
    if (action.type === 'claim') {
      const route = map.ROUTE_BY_ID.get(action.routeId);
      assert.equal(fresh.owner[route.id], undefined);
      assert(fresh.wagons[fresh.current] >= route.length);
      assert.equal(action.cards.length, route.length);
    }
  }
  // A contract can only be drawn while the contract deck still holds one.
  const drained = e.start('caravan', ['a', 'b', 'c'], 12, 0);
  drained.contractDeck = [];
  assert.equal(kernel.actions(drained).some(action => action.type === 'contract'), false);
  assert(kernel.actions(e.start('caravan', ['a', 'b', 'c'], 12, 0)).some(action => action.type === 'contract'),
    'taking a risk is a legal turn while contracts remain');
  assert(kernel.actions(match).length === 0, 'a finished table offers nothing');
  assert.throws(() => kernel.apply(match, 'a0'), { code: 'GAME_ILLEGAL_ACTION' });
  assert.throws(() => kernel.apply(e.start('caravan', ['a', 'b', 'c'], 1), 'missing'), { code: 'GAME_ILLEGAL_ACTION' });
  assert.throws(() => kernel.create(['a', 'b'], 1), { code: 'GAME_ILLEGAL_ACTION' });
  assert.throws(() => kernel.create(['a', 'b', 'c', 'd', 'e', 'f'], 1), { code: 'GAME_ILLEGAL_ACTION' });
  assert.throws(() => kernel.create(['a', 'a', 'b'], 1), { code: 'GAME_ILLEGAL_ACTION' });
});

test('observations hide hands, contracts and the seed, and stay identical otherwise', () => {
  const ids = ['a', 'b', 'c', 'd'];
  let match = e.start('caravan', ids, 3131, 2);
  for (let i = 0; i < 11; i++) match = e.apply(match, e.choose(match)).state;
  const views = ids.map(id => e.observe(match, id));
  const base = stripPrivate(views[0]);
  views.forEach((view, index) => {
    assert.deepEqual(stripPrivate(view), base, 'every seat sees the same public table');
    assert(!('seed' in view), 'the round seed is never published');
    const own = view.players[index];
    assert(Array.isArray(own.hand) && own.hand.length === match.hands[index].length);
    assert.equal(own.contracts.length, match.contracts[index].length);
    assert.equal(view.currentBotId, match.botIds[match.current]);
    assert.equal(view.routes.length, map.ROUTES.length);
    view.players.forEach((player, seat) => {
      if (seat === index) return;
      assert.equal(player.hand, undefined, 'other hands stay private');
      assert.equal(player.contracts, undefined, 'other contracts stay private');
    });
  });
  // A finished table may reveal everything, which is the only reveal path.
  const finished = play(3, 17).match;
  const opened = e.observe(finished, 'a', { reveal: true });
  assert(opened.players.every(player => Array.isArray(player.hand)));
  assert(opened.players.every(player => player.contracts.every(contract => typeof contract.done === 'boolean')));
  assert.deepEqual(opened.result, finished.result);
});

test('the host seats a caravan table from the registry and keeps halls isolated', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-cv-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const source = { bots: ids.map(id => ({ id, name: id })),
    spaces: [{ id: 'space_a', name: 'Caravan', memberBotIds: ids }], instances: [] };
  const organization = { state: () => structuredClone(source), createSpace: input => { source.spaces.push({ id: 'space_new', ...input }); return organization.state(); } };
  const calls = [];
  const service = openGameSpaceService({ home, organization,
    decide: async ({ match, hall }) => { calls.push(hall.id); return { actionId: e.choose(match), evidence: { engine: 'dsh', pluginCalls: 1 } }; },
    delayMs: 0 });
  t.after(() => service.close());
  const cmd = input => service.command({ expectedRevision: service.state().revision, ...input });

  await assert.rejects(cmd({ type: 'create-hall', name: 'Too few', spaceId: 'space_a', botIds: ['a', 'b'], gameId: 'caravan' }), { code: 'GAME_BAD_SEATS' });
  await assert.rejects(cmd({ type: 'create-hall', name: 'Too many', spaceId: 'space_a', botIds: ids, gameId: 'caravan' }), { code: 'GAME_BAD_SEATS' });
  await assert.rejects(cmd({ type: 'create-hall', name: 'Unknown', spaceId: 'space_a', botIds: ['a', 'b', 'c'], gameId: 'go' }), { code: 'GAME_BAD_GAME' });
  await assert.rejects(cmd({ type: 'create-hall', name: 'No game', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e', 'f'] }), { code: 'GAME_BAD_SEATS' }, 'seat count alone still does not decide');

  const five = await cmd({ type: 'create-hall', name: 'Five caravans', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e'], gameId: 'caravan' });
  const hall = five.halls.at(-1);
  assert.equal(hall.game, 'caravan');
  assert.equal(hall.rulesVersion, 'caravan/1');
  assert.deepEqual(hall.botIds, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(hall.table.routes.length, map.ROUTES.length);
  assert(hall.table.players.every(player => !player.hand), 'no hand is published without a perspective');

  const three = await cmd({ type: 'create-hall', name: 'Three caravans', spaceId: 'space_a', botIds: ['a', 'b', 'c'], gameId: 'caravan' });
  const other = three.halls.at(-1);

  // Mid-round: a player perspective reveals exactly one caravan, live and in
  // replay. (A finished round reveals everything, which is the only reveal.)
  for (let i = 0; i < 5; i++) await cmd({ type: 'step', hallId: other.id, perspective: 'player', viewBotIds: { [other.id]: 'c' } });
  const shown = service.state({ perspective: 'player', viewBotIds: { [other.id]: 'c' } }).halls.find(item => item.id === other.id);
  assert.equal(shown.viewBotId, 'c');
  assert(shown.table.players.find(player => player.botId === 'c').hand);
  assert(shown.table.players.filter(player => player.botId !== 'c').every(player => !player.hand));
  assert(shown.table.players.filter(player => player.botId !== 'c').every(player => player.contracts === undefined));
  const viewReplay = service.replay({ hallId: other.id, roundId: shown.matchId, turn: 2, viewBotId: 'c' });
  assert(viewReplay.table.players.find(player => player.botId === 'c').hand);
  assert(viewReplay.table.players.filter(player => player.botId !== 'c').every(player => !player.hand));
  assert.throws(() => service.state({ perspective: 'player', viewBotIds: { [other.id]: 'outsider' } }), { code: 'GAME_BAD_VIEW' });
  assert.throws(() => service.replay({ hallId: other.id, roundId: shown.matchId, turn: 1, viewBotId: 'outsider' }), { code: 'GAME_BAD_VIEW' });

  while (!service.state().halls.find(item => item.id === other.id).result) await cmd({ type: 'step', hallId: other.id });
  const doneOther = service.state().halls.find(item => item.id === other.id);
  assert(doneOther.result.winnerBotIds.length >= 1);
  assert.equal(service.state().halls.find(item => item.id === hall.id).turn, 0, 'halls stay independent');

  while (!service.state().halls.find(item => item.id === hall.id).result) await cmd({ type: 'step', hallId: hall.id });
  const done = service.state().halls.find(item => item.id === hall.id);
  const replay = service.replay({ hallId: hall.id, roundId: done.matchId, turn: done.turn });
  assert.deepEqual(replay.result, done.result);
  const mid = service.replay({ hallId: hall.id, roundId: done.matchId, turn: Math.floor(done.turn / 2) });
  assert.equal(mid.turn, Math.floor(done.turn / 2));
  assert(mid.table.players.every(player => !player.hand), 'mid-round replay also hides hands by default');
  const finished = service.replay({ hallId: hall.id, roundId: done.matchId, turn: done.turn });
  assert(finished.table.players.every(player => Array.isArray(player.hand)), 'the finished table is the reveal point');

  // Local ranking records the round, but a rules-BOT hall never claims a model.
  const local = service.benchmark({ source: 'local', game: 'caravan', dimension: 'models', communication: 'table-talk' });
  assert.equal(local.matches, 2);
  assert.equal(local.rows.length, 0, 'rules-BOT rounds are not model results');
  assert.equal(local.excluded, local.participations);
  assert.equal(service.benchmark({ source: 'local', dimension: 'harnesses', communication: 'table-talk' }).rows[0].id, 'dsh');
  assert(calls.length > 0);
});

test('the real DSH plugin executes one caravan action and sees only its own hand', { timeout: 90000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-cv-dsh-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const match = e.start('caravan', ['a', 'b', 'c'], 2026, 1);
  let provider = 0;
  const decide = createGameRunner({ home, callModel: () => { provider++; throw new Error('must not call'); } });
  const result = await decide({ hall: { id: 'hall_a', spaceId: 'space_a', controller: 'rules' }, match,
    signal: new AbortController().signal, guard: () => { } });
  assert.equal(result.evidence.pluginCalls, 1);
  assert.equal(result.evidence.engine, 'dsh');
  assert.equal(provider, 0);
  assert(e.legalActions(match).some(action => action.id === result.actionId));

  let seen = null;
  const modelRunner = createGameRunner({ home, callModel: async input => {
    seen = gameObservation(input.messages);
    return { gameModel: 'owned-fixture-model', tool_calls: [{ id: 'owned-model', type: 'function',
      function: { name: 'game_play', arguments: JSON.stringify({ actionId: seen.legalActions[0].id }) } }] };
  } });
  const modelResult = await modelRunner({ hall: { id: 'hall_a', spaceId: 'space_a', controller: 'model' }, match: e.start('caravan', ['a', 'b', 'c', 'd'], 77, 0),
    signal: new AbortController().signal, guard: () => { } });
  assert(seen, 'the model request carried the observation');
  const own = seen.observation.currentBotId;
  assert(seen.observation.players.find(player => player.botId === own).hand);
  assert(seen.observation.players.filter(player => player.botId !== own).every(player => !player.hand));
  assert.equal(JSON.stringify(seen.observation).includes('"seed"'), false, 'the seed never reaches the model');
  assert.equal(seen.observation.players.filter(player => player.botId !== own).every(player => player.contracts === undefined), true);
  assert.equal(modelResult.evidence.modelId, 'owned-fixture-model');
  assert.equal(modelResult.evidence.pluginCalls, 1);
});

test('the caravan table joins the benchmark pools as its own game', () => {
  const b = require('../src/game-benchmark');
  assert(b.GAMES.some(game => game.id === 'caravan'));
  const records = b.demoRecords().filter(record => record.game === 'caravan');
  assert(records.length > 0);
  assert(records.every(record => record.source === 'demo' && record.participants.length === 4));
  assert(records.every(record => record.rulesVersion === 'caravan/1'));
  const standings = b.standings(b.demoRecords(), { source: 'demo', game: 'caravan', dimension: 'users', communication: 'table-talk' });
  assert.equal(standings.isSimulation, true);
  assert(standings.rows.every(row => row.wins + row.losses + row.draws === row.played));
  assert.deepEqual(b.standings(b.demoRecords(), { source: 'local', game: 'caravan' }).rows, [],
    'simulated and local pools never mix');
});

// The host can append additional instructions; select the unique user-supplied game observation.
function gameObservation(messages) {
  const matches = messages.filter(message => message.role === 'user' && typeof message.content === 'string').flatMap(message => {
    try { const value = JSON.parse(message.content); return value && value.observation && Array.isArray(value.legalActions) ? [value] : []; } catch { return []; }
  });
  assert.equal(matches.length, 1, 'exactly one game observation is supplied');
  return matches[0];
}
