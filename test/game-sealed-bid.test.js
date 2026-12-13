'use strict';
// Sealed-Bid Auction: kernel invariants, host seat rules, observation boundary
// and benchmark attribution. Every game here is played by the deterministic
// rules policy through the real facade used by the app.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const e = require('../src/game-plugin/engine.cjs');
const kernel = require('../src/game-plugin/games/sealed-bid/engine.cjs');
const { registry, createRegistry } = require('../src/game-registry');
const { openGameSpaceService } = require('../src/game-space-service');

const GAMES_DIR = path.join(__dirname, '..', 'src', 'game-plugin', 'games');

// Pinned rules, copied from docs/game-sealed-bid.md as literal expectations.
// These must NOT be read back from the kernel: a test that asserts an
// implementation against its own exported constant proves nothing, because a
// wrong constant moves both sides at once. Change a number here on purpose
// and the suite must fail.
const LOTS = 8;
const SET_SIZE = 3;
const SET_BONUS = 6;
const PURSE_MIN = 18;
const PURSE_MAX = 22;

function play(seats, seed, policy = match => e.choose(match)) {
  const ids = Array.from({ length: seats }, (_, i) => 'seat' + i);
  let match = e.start('sealed-bid', ids, seed, seed % seats);
  const log = [];
  // A bound, not a hope: if the rules ever stop advancing, the test must fail
  // with a message instead of hanging until the runner kills it. A timeout and
  // a failure look the same from the outside, so the bound is checked here.
  const limit = 4000;
  while (!match.result) {
    if (log.length >= limit) {
      throw new Error('auction did not terminate within ' + limit + ' actions (seed ' + seed + ')');
    }
    const actionId = policy(match);
    log.push(actionId);
    const applied = e.apply(match, actionId);
    assert.notEqual(applied.state.turn, match.turn, 'an action that does not advance the turn would loop forever');
    match = applied.state;
  }
  return { match, log, ids, seed };
}

test('the kernel publishes exactly the pinned rule numbers', () => {
  // The descriptor, the rules document and the kernel must agree. If the
  // kernel drifts, one of these fails instead of the suite staying green.
  assert.equal(kernel.LOTS, LOTS);
  assert.equal(kernel.SET_SIZE, SET_SIZE);
  assert.equal(kernel.SET_BONUS, SET_BONUS);
  assert.equal(kernel.PURSE_MIN, PURSE_MIN);
  assert.equal(kernel.PURSE_MAX, PURSE_MAX);
  assert.equal(kernel.RULES_VERSION, 'sealed-bid/1');
  const descriptor = JSON.parse(fs.readFileSync(path.join(GAMES_DIR, 'sealed-bid', 'game.json'), 'utf8'));
  assert.equal(descriptor.rulesVersion, kernel.RULES_VERSION);
  assert.deepEqual(descriptor.seats, { min: 2, max: 6 });
  assert.equal(descriptor.benchmark.zeroSum, false, 'this game scores points, it does not transfer them');
  assert.equal(descriptor.benchmark.scoreKind, 'points');
});

test('registry exposes every registered game with its own seat rule', () => {
  const games = registry.list();
  assert.deepEqual(games.map(game => game.id), ['doudizhu','mahjong','sealed-bid','rails','tycoon','caravan','lantern-watch']);
  assert.deepEqual(games.map(game => [game.minSeats, game.maxSeats]), [[3, 3], [4, 4], [2, 6], [2, 4], [2, 4], [3, 5], [3, 6]]);
  assert.deepEqual(games.map(game => game.autoSeats), [3, 4, null, null, null, null, null]);
  assert.equal(registry.bySeats(3).id, 'doudizhu');
  assert.equal(registry.bySeats(4).id, 'mahjong');
  assert.equal(registry.bySeats(5), null, 'seat count alone never decides a game');
  assert.equal(registry.seatsError('sealed-bid', 5), '');
  assert.match(registry.seatsError('sealed-bid', 7), /2–6/);
  assert.match(registry.seatsError('doudizhu', 2), /3 个 BOT/);
  assert.equal(registry.playerPerspective('sealed-bid'), true);
  assert.equal(registry.playerPerspective('mahjong'), false);
  assert.equal(registry.playerPerspective('go'), false);
});

test('a malformed game descriptor fails closed instead of disappearing', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-game-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const gameId of ['doudizhu','mahjong','sealed-bid','rails','tycoon','caravan','lantern-watch']) fs.cpSync(path.join(GAMES_DIR, gameId), path.join(dir, gameId), { recursive: true });
  assert.equal(createRegistry({ dir }).get('sealed-bid').id, 'sealed-bid');
  const file = path.join(dir, 'sealed-bid', 'game.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...doc, seats: { min: 6, max: 2 } }));
  assert.throws(() => createRegistry({ dir }).list(), { code: 'GAME_REGISTRY_INVALID' });
  fs.writeFileSync(file, JSON.stringify({ ...doc, icon: '../../etc/passwd' }));
  assert.throws(() => createRegistry({ dir }).list(), { code: 'GAME_REGISTRY_INVALID' });
  fs.writeFileSync(file, JSON.stringify({ ...doc, engine: 'not-there.cjs' }));
  assert.throws(() => createRegistry({ dir }).list(), { code: 'GAME_REGISTRY_INVALID' });
  fs.rmSync(file);
  assert.throws(() => createRegistry({ dir }).list(), { code: 'GAME_REGISTRY_INVALID' });
});

test('full games for 2–6 seats conserve lots and silver and replay exactly', () => {
  let setLots = 0;
  for (let seats = 2; seats <= 6; seats++) {
    for (let seed = 1; seed <= 40; seed++) {
      const { match, log } = play(seats, seed);
      const label = seats + ' seats / seed ' + seed;
      assert(match.result, label + ': game terminates');
      assert.equal(match.phase, 'finished', label);

      // Lots: sold once each, everything else explicitly unsold.
      const sold = match.won.flat();
      assert.equal(sold.length + match.unsold.length, LOTS, label + ': lot conservation');
      assert.equal(new Set(sold.map(lot => lot.index)).size, sold.length, label + ': no lot sold twice');
      assert.equal(match.awards.length, sold.length, label + ': every sale recorded');

      // Silver: never overspent, and the total paid equals the total spent.
      match.botIds.forEach((id, seat) => {
        assert(match.spent[seat] <= match.purses[seat], label + ': ' + id + ' stayed inside its purse');
        assert(match.purses[seat] >= PURSE_MIN && match.purses[seat] <= PURSE_MAX, label + ': purse band');
      });
      assert.equal(match.spent.reduce((a, b) => a + b, 0), match.awards.reduce((a, b) => a + b.price, 0), label + ': coin conservation');

      // Scoring matches the pinned formula and the declared winner set.
      for (const row of match.result.breakdown) {
        const value = row.lots.reduce((sum, lot) => sum + lot.base * (lot.family === row.favor ? 2 : 1), 0);
        const families = new Set(row.lots.map(lot => lot.family));
        let bonus = 0;
        for (const family of families) if (row.lots.filter(lot => lot.family === family).length >= SET_SIZE) bonus += SET_BONUS;
        assert.equal(row.value, value, label + ': lot value');
        assert.equal(row.bonus, bonus, label + ': set bonus');
        assert.equal(row.score, value + bonus, label + ': score = value + bonus');
        assert.equal(match.result.scores[row.botId], row.score);
        if (bonus > 0) setLots++;
      }
      const best = Math.max(...match.result.breakdown.map(row => row.score));
      assert.deepEqual(match.result.winnerBotIds, match.result.breakdown.filter(row => row.score === best && best > 0).map(row => row.botId), label + ': winners are the top scores');

      // Replay from the seed and the exact action log reproduces the state.
      let replay = e.start('sealed-bid', match.botIds, seed, seed % seats);
      for (const actionId of log) replay = e.apply(replay, actionId).state;
      assert.deepEqual(replay, match, label + ': exact replay');
    }
  }
  assert(setLots > 0, 'the reported games actually exercise the family set bonus at least once');
});

test('the offered lots always contain one triple, one pair and three singles', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const match = e.start('sealed-bid', ['a', 'b', 'c'], seed);
    const counts = {};
    for (const lot of match.lots) counts[lot.family] = (counts[lot.family] || 0) + 1;
    assert.equal(match.lots.length, LOTS);
    assert.equal(new Set(match.lots.map(lot => lot.index)).size, LOTS);
    assert.equal(match.lots.every(lot => lot.base >= 3 && lot.base <= 8 && lot.name && lot.nameEn), true);
    const shape = Object.values(counts).sort().join(',');
    assert.equal(shape, '1,1,1,2,3', 'seed ' + seed + ' lot shape ' + shape);
  }
});

test('observations keep purses, favoured families and silver private during play', () => {
  const seats = 5, ids = ['a', 'b', 'c', 'd', 'e'];
  let match = e.start('sealed-bid', ids, 4242, 1);
  for (let i = 0; i < 6; i++) match = e.apply(match, e.choose(match)).state;
  const view = e.observe(match, 'c');
  const self = view.players.find(player => player.botId === 'c');
  assert.equal(self.remaining, match.purses[2] - match.spent[2]);
  assert.equal(self.favor, match.favors[2]);
  for (const other of view.players.filter(player => player.botId !== 'c')) {
    assert.equal(Object.hasOwn(other, 'remaining'), false, 'others do not expose silver left');
    assert.equal(Object.hasOwn(other, 'purse'), false, 'others do not expose their purse');
    assert.equal(Object.hasOwn(other, 'favor'), false, 'others do not expose their favoured family');
    assert.equal(typeof other.spent, 'number', 'spending is public');
  }
  assert.equal(Object.hasOwn(view, 'seed'), false);
  assert.equal(Object.hasOwn(view, 'purses'), false);
  assert.equal(Object.hasOwn(view, 'favors'), false);
  assert.equal(view.result, null);
  assert(!JSON.stringify(view).includes('seed'), 'no seed leaks through the projection');
  // A spectator without a seat sees no private fields at all.
  const spectator = e.observe(match, null);
  assert.equal(spectator.players.every(player => player.remaining === undefined && player.favor === undefined), true);
  // The finished projection reveals every purse so results are explainable.
  const finished = play(4, 9).match;
  const audit = e.observe(finished, 'seat1');
  assert.equal(audit.players.every(player => typeof player.purse === 'number' && typeof player.favor === 'string'), true);
});

test('a bid that does not beat the standing high bid is refused', () => {
  // The auction only progresses if a bid strictly raises the price. If the
  // action list ever offers a non-raising bid, the host must reject it
  // instead of letting one seat hold the floor forever.
  const match = e.start('sealed-bid', ['a', 'b'], 31);
  const first = e.apply(match, e.legalActions(match).find(action => action.type === 'bid').id).state;
  const standing = first.high.amount;
  const before = structuredClone(first);
  assert.throws(() => kernel.apply(first, { type: 'bid', amount: standing }), { code: 'GAME_ILLEGAL_ACTION' });
  assert.throws(() => kernel.apply(first, { type: 'bid', amount: 0 }), { code: 'GAME_ILLEGAL_ACTION' });
  assert.deepEqual(first, before, 'a refused bid does not touch the table');
  assert.equal(kernel.apply(first, { type: 'bid', amount: standing + 1 }).state.high.amount, standing + 1);
});

test('illegal or stale actions are rejected without mutating the table', () => {
  const match = e.start('sealed-bid', ['a', 'b', 'c'], 77);
  const before = structuredClone(match);
  assert.throws(() => e.apply(match, 'a999'), { code: 'GAME_ILLEGAL_ACTION' });
  assert.throws(() => e.apply(match, 'missing'), { code: 'GAME_ILLEGAL_ACTION' });
  assert.deepEqual(match, before);
  const legal = e.legalActions(match);
  assert.deepEqual(legal.map(action => action.id), legal.map((_, index) => 'a' + index));
  assert(legal.some(action => action.type === 'pass'));
  assert(legal.filter(action => action.type === 'bid').every(action => action.amount >= 1 && action.amount <= match.purses[match.current]));
  assert(legal.every(action => typeof action.label === 'string' && action.label.length > 0));
});

test('the set bonus and the no-sale settlement are scored from the table, not invented', () => {
  const match = e.start('sealed-bid', ['a', 'b'], 5150);
  const family = match.lots.find(lot => match.lots.filter(item => item.family === lot.family).length === SET_SIZE).family;
  match.won[0] = match.lots.filter(lot => lot.family === family).map(lot => ({ index: lot.index, name: lot.name, nameEn: lot.nameEn, family, base: lot.base, price: 1 }));
  match.spent[0] = match.won[0].length;
  kernel.settle(match);
  const row = match.result.breakdown[0];
  assert.equal(row.bonus, SET_BONUS);
  assert.equal(row.value, match.won[0].reduce((sum, lot) => sum + lot.base * (lot.family === row.favor ? 2 : 1), 0));
  assert.equal(row.score, row.value + SET_BONUS);
  assert.equal(match.result.reason, 'lots-sold');

  const empty = e.start('sealed-bid', ['a', 'b'], 5151);
  kernel.settle(empty);
  assert.deepEqual(empty.result.winnerBotIds, []);
  assert.equal(empty.result.reason, 'no-sale');
  assert.deepEqual(empty.result.scores, { a: 0, b: 0 });
});

function fixture(t, decide) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-sb-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = {
    bots: ['a', 'b', 'c', 'd', 'e', 'f', 'outsider'].map(id => ({ id, name: id })),
    spaces: [{ id: 'space_a', name: 'Auction night', memberBotIds: ['a', 'b', 'c', 'd', 'e', 'f'] }],
    instances: []
  };
  const organization = { state: () => structuredClone(source), createSpace: input => { source.spaces.push({ id: 'space_new', ...input }); return organization.state(); } };
  const options = { home, organization, decide: decide || (async ({ match }) => ({ actionId: e.choose(match), evidence: { fixture: true } })), delayMs: 0 };
  const service = openGameSpaceService(options);
  t.after(() => service.close());
  const cmd = input => service.command({ expectedRevision: service.state().revision, ...input });
  return { home, source, service, options, cmd };
}

test('the host seats a sealed-bid table from the registry, not from the seat count', async t => {
  const f = fixture(t);
  await assert.rejects(f.cmd({ type: 'create-hall', name: 'Bad', spaceId: 'space_a', botIds: ['a'], gameId: 'sealed-bid' }), { code: 'GAME_BAD_SEATS' });
  await assert.rejects(f.cmd({ type: 'create-hall', name: 'Bad', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e', 'f', 'outsider'], gameId: 'sealed-bid' }), { code: 'GAME_BAD_SEATS' });
  await assert.rejects(f.cmd({ type: 'create-hall', name: 'Bad', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e'], gameId: 'go' }), { code: 'GAME_BAD_GAME' });
  await assert.rejects(f.cmd({ type: 'create-hall', name: 'Bad', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e'] }), { code: 'GAME_BAD_SEATS' });
  await assert.rejects(f.cmd({ type: 'create-hall', name: 'Bad', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e'], gameId: 'mahjong' }), { code: 'GAME_BAD_SEATS' });

  const two = await f.cmd({ type: 'create-hall', name: 'Two', spaceId: 'space_a', botIds: ['a', 'b'], gameId: 'sealed-bid' });
  assert.equal(two.halls.at(-1).game, 'sealed-bid');
  assert.deepEqual(two.halls.at(-1).botIds, ['a', 'b']);
  assert.equal(two.halls.at(-1).rulesVersion, 'sealed-bid/1');
  assert.deepEqual(two.games.map(game => game.id), ['doudizhu', 'mahjong', 'sealed-bid', 'rails', 'tycoon', 'caravan', 'lantern-watch']);
  assert.equal(two.games.find(game => game.id === 'sealed-bid').maxSeats, 6);
  // Backwards compatibility: an omitted gameId still resolves through the
  // per-game default declared in the descriptor.
  const legacy = await f.cmd({ type: 'create-hall', name: 'Three', spaceId: 'space_a', botIds: ['a', 'b', 'c'] });
  assert.equal(legacy.halls.at(-1).game, 'doudizhu');
});

test('a five-seat auction runs through the host, keeps halls isolated and supports a player view', async t => {
  const f = fixture(t), three = await f.cmd({ type: 'create-hall', name: 'Poker', spaceId: 'space_a', botIds: ['a', 'b', 'c'] });
  const pokerId = three.halls.at(-1).id;
  const auction = await f.cmd({ type: 'create-hall', name: 'Auction', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd', 'e'], gameId: 'sealed-bid' });
  const hallId = auction.halls.at(-1).id;

  const view = { perspective: 'player', viewBotIds: { [hallId]: 'd' } };
  const shown = f.service.state(view).halls.find(hall => hall.id === hallId);
  assert.equal(shown.viewBotId, 'd');
  const owner = shown.table.players.find(player => player.botId === 'd');
  assert.equal(typeof owner.remaining, 'number');
  assert.equal(typeof owner.favorLabel, 'string');
  assert(shown.table.players.filter(player => player.botId !== 'd').every(player => player.remaining === undefined && player.favor === undefined));
  assert.throws(() => f.service.state({ perspective: 'player', viewBotIds: { [hallId]: 'outsider' } }), { code: 'GAME_BAD_VIEW' });
  // Mahjong declares no player perspective, so the same request must not be honoured.
  const mahjong = await f.cmd({ type: 'create-hall', name: 'Tiles', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd'], gameId: 'mahjong' });
  const mahjongId = mahjong.halls.at(-1).id;
  assert.equal(f.service.state({ perspective: 'player', viewBotIds: { [mahjongId]: 'a' } }).halls.find(hall => hall.id === mahjongId).viewBotId, null);
  assert.throws(() => f.service.replay({ hallId: mahjongId, roundId: 'x', turn: 0, viewBotId: 'a' }), { code: 'GAME_BAD_REPLAY' });

  // Play the auction to the end while the poker table stays untouched.
  let steps = 0;
  while (!f.service.state().halls.find(hall => hall.id === hallId).result && steps < 1200) {
    await f.service.command({ expectedRevision: f.service.state().revision, type: 'step', hallId });
    steps++;
  }
  const done = f.service.state(view).halls.find(hall => hall.id === hallId);
  assert(done.result, 'auction finished');
  assert.equal(done.result.reason, 'lots-sold');
  assert.equal(done.table.phase, 'finished');
  assert.equal(done.table.players.every(player => typeof player.purse === 'number'), true, 'final table explains every purse');
  const poker = f.service.state().halls.find(hall => hall.id === pokerId);
  assert.equal(poker.turn, 0, 'the other hall never advanced');
  assert.equal(poker.game, 'doudizhu');

  // Replay of the auction is exact and honours the same projection boundary.
  const replay = f.service.replay({ hallId, roundId: done.matchId, turn: Math.min(5, done.turn), viewBotId: 'b' });
  if (Math.min(5, done.turn) === done.turn) assert.deepEqual(replay.result, done.result);
  else assert.equal(replay.result, null, 'a mid-auction replay exposes no settlement');
  const replayOwner = replay.table.players.find(player => player.botId === 'b');
  assert.equal(typeof replayOwner.remaining, 'number');
  assert(replay.table.players.filter(player => player.botId !== 'b').every(player => player.remaining === undefined));
  const full = f.service.replay({ hallId, roundId: done.matchId, turn: done.turn });
  assert.deepEqual(full.result, done.result);

  // Local benchmark attributes the round to its actual rule version.
  const standings = f.service.benchmark({ source: 'local', game: 'sealed-bid', dimension: 'users', communication: 'table-talk' });
  assert.equal(standings.matches, 1);
  assert.equal(standings.participations, 5);
  assert.equal(standings.rows[0].played >= 1, true);
  assert.equal(f.service.benchmark({ source: 'local', game: 'all', dimension: 'users', communication: 'table-talk' }).matches, 1);
});

test('model decisions for the auction still pass host validation and pause on bad input', async t => {
  let seen = null;
  const f = fixture(t, async ({ match }) => {
    seen = e.observe(match, match.botIds[match.current]);
    return { actionId: e.legalActions(match).find(action => action.type === 'pass').id, evidence: { fixture: true } };
  });
  const created = await f.cmd({ type: 'create-hall', name: 'Model auction', spaceId: 'space_a', botIds: ['a', 'b', 'c', 'd'], gameId: 'sealed-bid', controller: 'model' });
  const hallId = created.halls.at(-1).id;
  const after = await f.cmd({ type: 'step', hallId });
  assert.equal(after.halls.find(hall => hall.id === hallId).turn, 1);
  assert.equal(seen.game, 'sealed-bid');
  assert.equal(seen.players.filter(player => player.botId === seen.currentBotId).length, 1);
  assert.equal(seen.players.find(player => player.botId === seen.currentBotId).remaining >= 0, true);

  const bad = fixture(t, async () => ({ actionId: 'a999' }));
  const badHall = (await bad.cmd({ type: 'create-hall', name: 'Bad auction', spaceId: 'space_a', botIds: ['a', 'b'], gameId: 'sealed-bid', controller: 'model' })).halls.at(-1).id;
  const paused = await bad.cmd({ type: 'step', hallId: badHall });
  const state = paused.halls.find(hall => hall.id === badHall);
  assert.equal(state.turn, 0, 'no fabricated move');
  assert.equal(state.status, 'paused');
  assert(state.error);
});
