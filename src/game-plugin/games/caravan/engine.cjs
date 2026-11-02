'use strict';

// Pure, deterministic rules for "驿路通商 / Caravan Routes".
//
// Kernel contract (identical to every other hosted game):
//   create(botIds, seed, dealer)      -> fresh state
//   actions(state)                    -> legal actions for the current turn
//   apply(state, action)              -> { state, event }
//   observe(state, botId, {reveal})   -> what one Bot may see
//   choose(state, actions)            -> deterministic rules policy
//
// No accounts, files, model calls, timers or randomness outside the recorded
// seed: the generator stream lives in the state, so replaying the same action
// log always rebuilds the same table.

const clone = value => structuredClone(value);
const fail = message => { throw Object.assign(new Error(message), { code: 'GAME_ILLEGAL_ACTION' }); };
const map = require('./map.cjs');

const LIMITS = Object.freeze({
  minSeats: 3,
  maxSeats: 5,
  handStart: 4,
  marketSize: 5,
  contractStart: 2,
  contractCeiling: 6,
  maxTurns: 400,
  // Spare fewer than three wagon units and the final round starts.
  wagonTrigger: 3,
  wagons: Object.freeze({ 3: 20, 4: 17, 5: 15 }),
  seasonRounds: 2,
  networkBonus: 8
});

const CARD_ORDER = Object.freeze([
  ...Array(12).fill('tea'),
  ...Array(12).fill('silk'),
  ...Array(12).fill('porcelain'),
  ...Array(12).fill('jade'),
  ...Array(8).fill('camel')
]);
const DECK_SIZE = CARD_ORDER.length;

function colorOf(card) {
  const color = CARD_ORDER[card];
  if (color === undefined) fail('货票编号无效');
  return color;
}
const cardLabel = (card, lang = 'zh') => map.goodLabel(colorOf(card), lang);
const isCamel = card => colorOf(card) === map.CAMEL;

// Deterministic xorshift. `rng` is part of every stored state.
function nextRandom(state) {
  let x = (state.rng >>> 0) || 1;
  x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
  state.rng = x >>> 0;
  return state.rng / 0x100000000;
}
function shuffled(state, items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextRandom(state) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const seasonIndexFor = round => Math.floor(round / LIMITS.seasonRounds);
const hotColorFor = (order, round) => order[seasonIndexFor(round) % order.length];

function create(botIds, seed = 1, dealer = 0) {
  const ids = Array.isArray(botIds) ? [...botIds] : [];
  if (ids.length < LIMITS.minSeats || ids.length > LIMITS.maxSeats) fail('驿路通商需要 3–5 个 BOT');
  if (new Set(ids).size !== ids.length) fail('同一 BOT 不能占两个座位');
  if (!Number.isSafeInteger(seed)) fail('对局种子无效');
  const seats = ids.length;
  const state = {
    game: 'caravan',
    botIds: ids,
    seed,
    dealer: ((dealer % seats) + seats) % seats,
    turn: 0,
    current: ((dealer % seats) + seats) % seats,
    round: 0,
    phase: 'turn',
    rng: (seed >>> 0) || 1,
    deck: [],
    discard: [],
    market: [],
    hands: ids.map(() => []),
    wagons: ids.map(() => LIMITS.wagons[seats]),
    routePoints: ids.map(() => 0),
    owner: {},
    award: {},
    contracts: ids.map(() => []),
    contractDeck: [],
    seasonOrder: [],
    seasonIndex: 0,
    hot: '',
    final: null,
    lastClaim: null,
    result: null
  };
  state.seasonOrder = shuffled(state, map.GOODS.map(good => good.id));
  state.hot = hotColorFor(state.seasonOrder, 0);
  state.deck = shuffled(state, Array.from({ length: DECK_SIZE }, (_, i) => i));
  state.contractDeck = shuffled(state, map.CONTRACTS.map(contract => contract.id));
  for (let i = 0; i < LIMITS.contractStart; i++) {
    for (let seat = 0; seat < seats; seat++) {
      const next = state.contractDeck.shift();
      if (next !== undefined) state.contracts[seat].push(next);
    }
  }
  for (let i = 0; i < LIMITS.handStart; i++) {
    for (let seat = 0; seat < seats; seat++) {
      const next = drawCard(state);
      if (next !== undefined) state.hands[seat].push(next);
    }
  }
  refillMarket(state);
  state.hands.forEach(sortHand);
  return state;
}

function sortHand(hand) {
  hand.sort((a, b) => {
    const ca = colorOf(a), cb = colorOf(b);
    if (ca === cb) return a - b;
    if (ca === map.CAMEL) return 1;
    if (cb === map.CAMEL) return -1;
    return ca.localeCompare(cb, 'en');
  });
  return hand;
}

function reshuffle(state) {
  if (!state.discard.length) return false;
  state.deck = shuffled(state, state.discard);
  state.discard = [];
  return true;
}

function drawCard(state) {
  if (!state.deck.length) reshuffle(state);
  return state.deck.pop();
}

function refillMarket(state) {
  while (state.market.length < LIMITS.marketSize) {
    const card = drawCard(state);
    if (card === undefined) break;
    state.market.push(card);
  }
}

function ownRoutes(state, seat) {
  return map.ROUTES.filter(route => state.owner[route.id] === seat).map(route => route.id);
}

function reachable(state, seat) {
  const edges = new Map();
  for (const id of ownRoutes(state, seat)) {
    const route = map.ROUTE_BY_ID.get(id);
    if (!edges.has(route.from)) edges.set(route.from, []);
    if (!edges.has(route.to)) edges.set(route.to, []);
    edges.get(route.from).push(route.to);
    edges.get(route.to).push(route.from);
  }
  return (from, to) => {
    if (from === to) return true;
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length) {
      const node = queue.shift();
      for (const next of edges.get(node) || []) {
        if (next === to) return true;
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return false;
  };
}

const contractOf = id => map.CONTRACTS.find(contract => contract.id === id) || null;
const contractDone = (state, seat, id) => {
  const contract = contractOf(id);
  return contract ? reachable(state, seat)(contract.from, contract.to) : false;
};

// Longest continuous caravan over owned corridors. Corridors are never walked
// twice; the expansion cap keeps the worst case bounded and deterministic.
function longestNetwork(state, seat) {
  const entries = ownRoutes(state, seat).map(id => ({ route: map.ROUTE_BY_ID.get(id), used: false }));
  let best = 0, steps = 0;
  const walk = (city, total) => {
    if (total > best) best = total;
    if (++steps > 20000) return;
    for (const entry of entries) {
      if (entry.used) continue;
      const next = entry.route.from === city ? entry.route.to : entry.route.to === city ? entry.route.from : null;
      if (next === null) continue;
      entry.used = true;
      walk(next, total + entry.route.length);
      entry.used = false;
    }
  };
  for (const city of new Set(entries.flatMap(entry => [entry.route.from, entry.route.to]))) walk(city, 0);
  return best;
}

// Line scoring: base value by length, doubled while the season favours that
// goods family. Gray corridors accept any colour but never pay the premium.
function routePrice(state, route) {
  const base = map.ROUTE_POINTS[route.length] || 0;
  const premium = route.color !== map.ANY && route.color === state.hot ? 2 : 1;
  return base * premium;
}

// Pinned rule: for each colour we offer only the payment that spends the
// fewest camels, so the legal set tracks the hand rather than combinations of
// equivalent cards. Cards themselves are chosen by ascending id.
function paymentsFor(state, seat, route) {
  const hand = state.hands[seat];
  const camels = hand.filter(isCamel);
  const colors = route.color === map.ANY ? map.GOODS.map(good => good.id) : [route.color];
  const options = [];
  for (const color of colors) {
    const naturals = hand.filter(card => !isCamel(card) && colorOf(card) === color);
    const need = route.length - naturals.length;
    if (need > camels.length) continue;
    const used = naturals.slice(0, route.length).concat(camels.slice(0, Math.max(0, need)));
    if (used.length !== route.length) continue;
    options.push({ color, cards: [...used].sort((a, b) => a - b) });
  }
  return options;
}

function rawActions(state) {
  if (state.result) return [];
  const seat = state.current;
  const actions = [];
  const drawable = state.deck.length + state.discard.length;
  if (drawable > 0) {
    actions.push({ type: 'draw', count: Math.min(2, drawable), label: '摸 ' + Math.min(2, drawable) + ' 张货票' });
  }
  state.market.forEach((card, index) => {
    actions.push({
      type: 'take',
      marketIndex: index,
      card,
      camel: isCamel(card),
      label: isCamel(card)
        ? '取第 ' + (index + 1) + ' 张 驼票（占满本回合）'
        : '取第 ' + (index + 1) + ' 张 ' + cardLabel(card) + '，再摸一张'
    });
  });
  for (const route of map.ROUTES) {
    if (state.owner[route.id] !== undefined) continue;
    if (state.wagons[seat] < route.length) continue;
    for (const payment of paymentsFor(state, seat, route)) {
      const base = map.ROUTE_POINTS[route.length] || 0;
      const points = routePrice(state, route);
      actions.push({
        type: 'claim',
        routeId: route.id,
        cards: payment.cards,
        color: payment.color,
        points,
        base,
        label: '占 ' + map.cityLabel(route.from) + '–' + map.cityLabel(route.to)
          + '（' + payment.cards.map(card => cardLabel(card)).join(' ') + '）'
          + ' +' + points + (points > base ? ' 行情翻倍' : '')
      });
    }
  }
  if (state.contractDeck.length && state.contracts[seat].length < LIMITS.contractCeiling) {
    actions.push({ type: 'contract', label: '再接一张密契（未达成要扣分）' });
  }
  return actions;
}

function actions(state) {
  return rawActions(state).map((action, index) => ({ ...action, id: 'a' + index }));
}

function settle(state, reason) {
  const details = state.botIds.map((botId, seat) => {
    const contractRows = state.contracts[seat].map(id => {
      const contract = contractOf(id);
      return { id, from: contract.from, to: contract.to, value: contract.value, done: contractDone(state, seat, id) };
    });
    const network = longestNetwork(state, seat);
    return {
      botId,
      routePoints: state.routePoints[seat],
      claimed: ownRoutes(state, seat).length,
      spent: LIMITS.wagons[state.botIds.length] - state.wagons[seat],
      wagons: state.wagons[seat],
      contracts: contractRows,
      completed: contractRows.filter(row => row.done).length,
      // Pinned: a failed contract costs half its promise (rounded up), which
      // keeps taking one attractive while still making neglect expensive.
      contractScore: contractRows.reduce((sum, row) => sum + (row.done ? row.value : -Math.ceil(row.value / 2)), 0),
      network,
      networkBonus: 0,
      score: 0
    };
  });
  const bestNetwork = Math.max(...details.map(row => row.network));
  details.forEach(row => {
    row.networkBonus = bestNetwork > 0 && row.network === bestNetwork ? LIMITS.networkBonus : 0;
    row.score = row.routePoints + row.contractScore + row.networkBonus;
  });
  const best = Math.max(...details.map(row => row.score));
  // Deterministic tie-break: completed contracts, claimed corridors, wagons
  // spent (more committed first), then seat order. Any remaining tie is
  // reported as a shared win instead of silently resolving to seat 0.
  const leaders = details.filter(row => row.score === best)
    .sort((a, b) => b.completed - a.completed || b.claimed - a.claimed || b.spent - a.spent
      || details.indexOf(a) - details.indexOf(b));
  state.phase = 'finished';
  state.result = {
    winnerBotIds: leaders.map(row => row.botId),
    scores: Object.fromEntries(details.map(row => [row.botId, row.score])),
    reason,
    details,
    draw: leaders.length > 1
  };
  return state;
}

function advance(state) {
  const seats = state.botIds.length;
  if (state.final !== null) {
    state.final -= 1;
    if (state.final <= 0) { settle(state, 'final-round-complete'); return; }
  }
  state.current = (state.current + 1) % seats;
  if (state.current === state.dealer) state.round += 1;
  state.seasonIndex = seasonIndexFor(state.round);
  state.hot = hotColorFor(state.seasonOrder, state.round);
}

function apply(state, action) {
  const legal = actions(state);
  const chosen = legal.find(item => item.id === (action && action.id));
  if (!chosen) fail('动作已失效或不合法');
  const next = clone(state);
  const seat = next.current;
  next.turn += 1;
  if (chosen.type === 'draw') {
    for (let i = 0; i < 2; i++) {
      const card = drawCard(next);
      if (card === undefined) break;
      next.hands[seat].push(card);
    }
    sortHand(next.hands[seat]);
  } else if (chosen.type === 'take') {
    const card = next.market.splice(chosen.marketIndex, 1)[0];
    if (card === undefined) fail('这张市集货票已被取走');
    next.hands[seat].push(card);
    if (!isCamel(card)) {
      const extra = drawCard(next);
      if (extra !== undefined) next.hands[seat].push(extra);
    }
    refillMarket(next);
    sortHand(next.hands[seat]);
  } else if (chosen.type === 'claim') {
    const route = map.ROUTE_BY_ID.get(chosen.routeId);
    for (const card of chosen.cards) {
      const index = next.hands[seat].indexOf(card);
      if (index < 0) fail('货票不属于当前 BOT');
      next.hands[seat].splice(index, 1);
      next.discard.push(card);
    }
    sortHand(next.hands[seat]);
    next.owner[chosen.routeId] = seat;
    const points = routePrice(next, chosen);
    next.award[chosen.routeId] = points;
    next.routePoints[seat] += points;
    next.wagons[seat] -= route.length;
    next.lastClaim = { seat, routeId: chosen.routeId, cards: chosen.cards.map(card => cardLabel(card)), points };
    if (next.wagons[seat] < LIMITS.wagonTrigger && next.final === null) next.final = next.botIds.length - 1;
  } else if (chosen.type === 'contract') {
    const id = next.contractDeck.shift();
    if (id === undefined) fail('密契已发完');
    next.contracts[seat].push(id);
  } else fail('未知动作');

  if (next.turn >= LIMITS.maxTurns) settle(next, 'turn-limit');
  else {
    advance(next);
    // Nobody may be left unable to act: corridors stay claimed and supply only
    // shrinks, so an empty legal set is a real end, not a skipped turn.
    if (!next.result && actions(next).length === 0) settle(next, 'supply-exhausted');
  }
  return { state: next, event: { turn: next.turn, botId: state.botIds[seat], type: chosen.type, label: chosen.label, actionId: chosen.id } };
}

function observe(state, botId, { reveal = false } = {}) {
  const self = state.botIds.indexOf(botId);
  const visible = seat => reveal || seat === self;
  return {
    game: 'caravan',
    turn: state.turn,
    phase: state.phase,
    currentBotId: state.botIds[state.current],
    round: state.round,
    season: { index: state.seasonIndex, hot: state.hot, order: [...state.seasonOrder], roundsPerSeason: LIMITS.seasonRounds },
    supply: { deck: state.deck.length, discard: state.discard.length,
      market: state.market.map(card => cardLabel(card)), contractDeck: state.contractDeck.length },
    finalTurns: state.final,
    wagonStart: LIMITS.wagons[state.botIds.length],
    routes: map.ROUTES.map(route => ({
      id: route.id, from: route.from, to: route.to, length: route.length, color: route.color,
      ownerBotId: state.owner[route.id] === undefined ? null : state.botIds[state.owner[route.id]],
      points: state.award[route.id] || 0
    })),
    players: state.botIds.map((id, seat) => ({
      botId: id,
      count: state.hands[seat].length,
      wagons: state.wagons[seat],
      routePoints: state.routePoints[seat],
      contractCount: state.contracts[seat].length,
      claimed: ownRoutes(state, seat).length,
      ...(visible(seat) ? {
        hand: state.hands[seat].map(card => cardLabel(card)),
        contracts: state.contracts[seat].map(entry => {
          const contract = contractOf(entry);
          return { id: entry, from: contract.from, to: contract.to, value: contract.value, done: contractDone(state, seat, entry) };
        })
      } : {})
    })),
    lastClaim: state.lastClaim ? {
      botId: state.botIds[state.lastClaim.seat], routeId: state.lastClaim.routeId,
      cards: [...state.lastClaim.cards], points: state.lastClaim.points
    } : null,
    result: clone(state.result)
  };
}

// The corridors still needed by the player's unfinished secret contracts.
// Blocked corridors are skipped, so the policy re-plans around a rival.
function planNeeds(state, seat) {
  const planned = new Set();
  const need = new Map();
  for (const id of state.contracts[seat]) {
    if (contractDone(state, seat, id)) continue;
    const contract = contractOf(id);
    for (const routeId of map.shortestPathRoutes(contract.from, contract.to)) {
      if (state.owner[routeId] !== undefined) continue;
      planned.add(routeId);
      const route = map.ROUTE_BY_ID.get(routeId);
      if (route.color !== map.ANY) need.set(route.color, (need.get(route.color) || 0) + route.length);
    }
  }
  return { planned, need };
}

function choose(state, legal) {
  const list = legal && legal.length ? legal : actions(state);
  if (!list.length) return null;
  const seat = state.current;
  const { planned, need } = planNeeds(state, seat);
  const reachNow = reachable(state, seat);
  const claims = list.filter(action => action.type === 'claim');
  if (claims.length) {
    let best = null, bestScore = -Infinity;
    for (const action of claims) {
      const route = map.ROUTE_BY_ID.get(action.routeId);
      let score = action.points * 8 + route.length * 2 - action.cards.filter(isCamel).length * 5;
      if (planned.has(route.id)) score += 25;
      const probe = { ...state, owner: { ...state.owner, [route.id]: seat } };
      const reachAfter = reachable(probe, seat);
      for (const id of state.contracts[seat]) {
        if (contractDone(state, seat, id)) continue;
        const contract = contractOf(id);
        const before = reachNow(contract.from, contract.to);
        if (!before && reachAfter(contract.from, contract.to)) score += 45;
      }
      if (score > bestScore) { bestScore = score; best = action; }
    }
    if (best) return best.id;
  }
  const market = list.filter(action => action.type === 'take');
  if (market.length) {
    // Stock up on whatever the plan still lacks; camels are last resort
    // because spending one also costs the whole turn.
    const counts = new Map();
    state.hands[seat].forEach(card => counts.set(colorOf(card), (counts.get(colorOf(card)) || 0) + 1));
    const shortfall = color => Math.max(0, (need.get(color) || 0) - (counts.get(color) || 0));
    const ranked = market.map(action => ({ action,
      value: isCamel(action.card) ? 0.5 : 1 + shortfall(colorOf(action.card)) * 2 }))
      .sort((a, b) => b.value - a.value || a.action.marketIndex - b.action.marketIndex);
    return ranked[0].action.id;
  }
  const draw = list.find(action => action.type === 'draw');
  if (draw) return draw.id;
  const contract = list.find(action => action.type === 'contract');
  if (contract) return contract.id;
  return list[0].id;
}

module.exports = { create, actions, apply, observe, choose, LIMITS, DECK_SIZE, CARD_ORDER,
  cardLabel, colorOf, isCamel, routePrice, longestNetwork, contractDone, ownRoutes, settle, sortHand };
