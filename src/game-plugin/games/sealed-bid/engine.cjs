'use strict';

// 暗标拍卖会 (sealed-bid) — original, deterministic auction kernel.
//
// No files, accounts, network, timers or model access. The trusted host owns
// persistence, cancellation and replay; this module only answers four
// questions: what is the initial state, which actions are legal, what does a
// given seat see, and what follows from one action.
//
// Pinned rules (see docs/game-sealed-bid.md):
//  8 lots, 6 families, 2–6 seats. Each seat starts with a private purse of
//  18–22 silver, a private favoured family (lots of it count double for that
//  seat) and public spending. Lots are sold by ascending open outcry in a
//  rotating speaking order: raise or withdraw. The last seat holding the top
//  bid pays that amount. Three lots of one family pay a +6 set bonus. Silver
//  left over is worth nothing but breaks ties. Scores are points, not a
//  zero-sum transfer.

const RULES_VERSION = 'sealed-bid/1';
const LOTS = 8;
const MIN_SEATS = 2;
const MAX_SEATS = 6;
const PURSE_MIN = 18;
const PURSE_MAX = 22;
const SET_SIZE = 3;
const SET_BONUS = 6;

const FAMILIES = Object.freeze([
  Object.freeze({ id: 'tea', label: '茶', labelEn: 'Tea' }),
  Object.freeze({ id: 'silk', label: '绸', labelEn: 'Silk' }),
  Object.freeze({ id: 'porcelain', label: '瓷', labelEn: 'Porcelain' }),
  Object.freeze({ id: 'jade', label: '玉', labelEn: 'Jade' }),
  Object.freeze({ id: 'ink', label: '墨', labelEn: 'Ink' }),
  Object.freeze({ id: 'lacquer', label: '漆', labelEn: 'Lacquer' })
]);

const CATALOG = Object.freeze({
  tea: Object.freeze([
    Object.freeze({ name: '明前龙井', nameEn: 'Pre-rain Longjing', base: 6 }),
    Object.freeze({ name: '武夷岩茶', nameEn: 'Wuyi rock tea', base: 5 }),
    Object.freeze({ name: '陈年普洱', nameEn: 'Aged pu-erh', base: 7 }),
    Object.freeze({ name: '白毫银针', nameEn: 'Silver needle', base: 4 })
  ]),
  silk: Object.freeze([
    Object.freeze({ name: '云锦匹料', nameEn: 'Cloud brocade bolt', base: 7 }),
    Object.freeze({ name: '缂丝团扇', nameEn: 'Kesi round fan', base: 6 }),
    Object.freeze({ name: '苏绣屏心', nameEn: 'Suzhou embroidery panel', base: 5 }),
    Object.freeze({ name: '蜀锦枕顶', nameEn: 'Shu brocade pillow end', base: 4 })
  ]),
  porcelain: Object.freeze([
    Object.freeze({ name: '青花梅瓶', nameEn: 'Blue-and-white meiping', base: 8 }),
    Object.freeze({ name: '汝窑天青盏', nameEn: 'Ru ware celadon cup', base: 7 }),
    Object.freeze({ name: '钧窑窑变洗', nameEn: 'Jun ware brush washer', base: 5 }),
    Object.freeze({ name: '粉彩花觚', nameEn: 'Famille-rose gu vase', base: 4 })
  ]),
  jade: Object.freeze([
    Object.freeze({ name: '白玉璧', nameEn: 'White jade bi disc', base: 8 }),
    Object.freeze({ name: '碧玉山子', nameEn: 'Green jade mountain', base: 6 }),
    Object.freeze({ name: '青玉笔架', nameEn: 'Celadon jade brush rest', base: 4 }),
    Object.freeze({ name: '墨玉砚滴', nameEn: 'Dark jade water dropper', base: 5 })
  ]),
  ink: Object.freeze([
    Object.freeze({ name: '徽墨锭', nameEn: 'Huizhou ink stick', base: 4 }),
    Object.freeze({ name: '端石砚', nameEn: 'Duan stone inkstone', base: 7 }),
    Object.freeze({ name: '澄心堂纸', nameEn: 'Chengxin hall paper', base: 5 }),
    Object.freeze({ name: '兔毫笔', nameEn: 'Hare-hair brush', base: 3 })
  ]),
  lacquer: Object.freeze([
    Object.freeze({ name: '剔红香盒', nameEn: 'Carved red lacquer incense box', base: 6 }),
    Object.freeze({ name: '螺钿书匣', nameEn: 'Mother-of-pearl book case', base: 7 }),
    Object.freeze({ name: '描金托盘', nameEn: 'Gilt-painted tray', base: 4 }),
    Object.freeze({ name: '戗金笔筒', nameEn: 'Engraved-gold brush pot', base: 5 })
  ])
});

const clone = value => structuredClone(value);
function fail(message) {
  throw Object.assign(new Error(message), { code: 'GAME_ILLEGAL_ACTION' });
}
function familyOf(id) {
  const found = FAMILIES.find(family => family.id === id);
  if (!found) fail('未知藏品门类');
  return found;
}

// One shared xorshift stream keeps construction order deterministic for a seed.
function stream(seed) {
  let x = (seed >>> 0) || 0x9e3779b9;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
}
function draw(list, random) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
function pickDistinct(items, count, random) {
  return draw(items, random).slice(0, count);
}

function buildLots(random) {
  // One family appears three times (the only reachable set), one twice, three
  // once: eight lots over five of the six families, so a set bonus is possible
  // but never cheap, and one family is never offered at all.
  const families = draw(FAMILIES.map(family => family.id), random);
  const layout = [families[0], families[0], families[0], families[1], families[1], families[2], families[3], families[4]];
  const counters = Object.create(null);
  const lots = layout.map(familyId => {
    const family = familyOf(familyId);
    const items = CATALOG[familyId];
    const index = counters[familyId] = (counters[familyId] || 0) + 1;
    const item = items[(index - 1) % items.length];
    return {
      family: familyId,
      familyLabel: family.label,
      familyLabelEn: family.labelEn,
      name: item.name,
      nameEn: item.nameEn,
      base: item.base
    };
  });
  // Spread the duplicated families through the running order.
  return draw(lots, random).map((lot, index) => ({ index, ...lot }));
}

function create(botIds, seed, dealer = 0) {
  if (!Array.isArray(botIds) || new Set(botIds).size !== botIds.length) fail('对局人数不正确');
  if (botIds.length < MIN_SEATS || botIds.length > MAX_SEATS) fail('暗标拍卖会需要 2–6 名 BOT');
  const seats = botIds.length;
  const random = stream(seed);
  const lots = buildLots(random);
  const purses = Array.from({ length: seats }, () => PURSE_MIN + Math.floor(random() * (PURSE_MAX - PURSE_MIN + 1)));
  const present = [...new Set(lots.map(lot => lot.family))];
  const favourOrder = draw(present.length >= seats ? present : [...present, ...present], random);
  const favors = Array.from({ length: seats }, (_, seat) => favourOrder[seat % favourOrder.length]);
  const start = Math.abs(Number.isInteger(dealer) ? dealer : 0) % seats;
  const state = {
    game: 'sealed-bid',
    rulesVersion: RULES_VERSION,
    seed,
    dealer: start,
    botIds: [...botIds],
    turn: 0,
    phase: 'auction',
    lotIndex: 0,
    lots,
    purses,
    spent: Array.from({ length: seats }, () => 0),
    favors,
    won: Array.from({ length: seats }, () => []),
    awards: [],
    unsold: [],
    active: [],
    cursor: 0,
    current: start,
    high: null,
    result: null
  };
  openLot(state);
  return state;
}

function openLot(state) {
  const seats = state.botIds.length;
  const first = (state.dealer + state.lotIndex) % seats;
  state.active = Array.from({ length: seats }, (_, offset) => (first + offset) % seats);
  state.cursor = 0;
  state.high = null;
  state.current = state.active[0];
}

function purseOf(state, seat) { return state.purses[seat] - state.spent[seat]; }

function actions(state) {
  if (state.result || state.phase !== 'auction') return [];
  const seat = state.current;
  const purse = purseOf(state, seat);
  const minimum = state.high ? state.high.amount + 1 : 1;
  const list = [];
  for (let amount = minimum; amount <= purse; amount++) {
    list.push({ type: 'bid', amount, label: '出价 ' + amount, labelEn: 'Bid ' + amount });
  }
  list.push({ type: 'pass', label: '放弃', labelEn: 'Pass' });
  return list;
}

function finishLot(state, winnerSeat) {
  const lot = state.lots[state.lotIndex];
  if (winnerSeat === null) {
    state.unsold.push(state.lotIndex);
  } else {
    const price = state.high.amount;
    state.spent[winnerSeat] += price;
    state.won[winnerSeat].push({ index: lot.index, name: lot.name, nameEn: lot.nameEn, family: lot.family, base: lot.base, price });
    state.awards.push({ index: lot.index, botId: state.botIds[winnerSeat], seat: winnerSeat, price });
  }
  if (state.lotIndex + 1 >= LOTS) {
    settle(state);
    return;
  }
  state.lotIndex += 1;
  openLot(state);
}

function place(state) {
  for (let guard = 0; guard < 64; guard++) {
    if (state.phase !== 'auction') return;
    if (!state.active.length) { finishLot(state, null); continue; }
    if (state.active.length === 1) {
      if (state.high && state.high.seat === state.active[0]) { finishLot(state, state.active[0]); continue; }
      state.current = state.active[0];
      return;
    }
    state.cursor %= state.active.length;
    const seat = state.active[state.cursor];
    if (state.high && state.high.seat === seat) {
      state.cursor = (state.cursor + 1) % state.active.length;
      continue;
    }
    state.current = seat;
    return;
  }
  throw new Error('拍卖轮转未能收敛');
}

function apply(state, action) {
  if (state.result) fail('本局已结束');
  const legal = actions(state), chosen = legal.find(item => item.type === action?.type && (item.type !== 'bid' || item.amount === action.amount));
  if (!chosen) fail('动作已失效或不合法');
  // A bid must strictly beat the standing high bid. Enforcing it here as well
  // as in actions() keeps the auction from stalling if the offered action
  // list is ever changed: a non-raising bid would otherwise let a seat hold
  // the floor forever without any player being able to progress the lot.
  if (chosen.type === 'bid') {
    const standing = state.high ? state.high.amount : 0;
    if (!(chosen.amount > standing)) fail('出价必须高于当前最高价');
  }
  const next = clone(state);
  const seat = next.current;
  next.turn += 1;
  if (chosen.type === 'bid') {
    next.high = { seat, amount: chosen.amount };
    next.cursor = (next.cursor + 1) % Math.max(1, next.active.length);
  } else {
    next.active = next.active.filter(item => item !== seat);
    next.cursor = next.active.length ? next.cursor % next.active.length : 0;
  }
  place(next);
  return {
    state: next,
    event: { turn: next.turn, botId: state.botIds[seat], type: chosen.type, label: chosen.label }
  };
}

function setCount(state, seat, family) {
  return state.won[seat].filter(lot => lot.family === family).length;
}

function settle(state) {
  const seats = state.botIds.length;
  const breakdown = state.botIds.map((botId, seat) => {
    const favor = state.favors[seat];
    const value = state.won[seat].reduce((sum, lot) => sum + lot.base * (lot.family === favor ? 2 : 1), 0);
    const families = new Set(state.won[seat].map(lot => lot.family));
    let bonus = 0;
    for (const family of families) if (setCount(state, seat, family) >= SET_SIZE) bonus += SET_BONUS;
    return {
      botId,
      seat,
      favor,
      favorLabel: familyOf(favor).label,
      favorLabelEn: familyOf(favor).labelEn,
      value,
      bonus,
      score: value + bonus,
      spent: state.spent[seat],
      purse: state.purses[seat],
      lots: clone(state.won[seat])
    };
  });
  const best = Math.max(...breakdown.map(row => row.score));
  state.phase = 'finished';
  state.current = -1;
  state.high = null;
  state.active = [];
  state.result = {
    rulesVersion: RULES_VERSION,
    winnerBotIds: best > 0 ? breakdown.filter(row => row.score === best).map(row => row.botId) : [],
    scores: Object.fromEntries(breakdown.map(row => [row.botId, row.score])),
    reason: best > 0 ? 'lots-sold' : 'no-sale',
    breakdown,
    unsold: [...state.unsold],
    awards: clone(state.awards),
    seats
  };
}

function publicLot(lot) {
  if (!lot) return null;
  return {
    index: lot.index,
    total: LOTS,
    family: lot.family,
    familyLabel: lot.familyLabel,
    familyLabelEn: lot.familyLabelEn,
    name: lot.name,
    nameEn: lot.nameEn,
    base: lot.base
  };
}

function observe(state, botId, options = {}) {
  const reveal = Boolean(options.reveal) || Boolean(state.result);
  const seatOf = id => state.botIds.indexOf(id);
  const self = seatOf(botId);
  const players = state.botIds.map((id, seat) => {
    const own = reveal || seat === self;
    const row = {
      botId: id,
      spent: state.spent[seat],
      passed: !state.active.includes(seat) && state.phase === 'auction',
      highBid: state.high && state.high.seat === seat ? state.high.amount : null,
      lotCount: state.won[seat].length,
      lots: state.won[seat].map(lot => ({ name: lot.name, nameEn: lot.nameEn, family: lot.family, price: lot.price }))
    };
    if (own) {
      row.purse = state.purses[seat];
      row.remaining = purseOf(state, seat);
      row.favor = state.favors[seat];
      row.favorLabel = familyOf(state.favors[seat]).label;
      row.favorLabelEn = familyOf(state.favors[seat]).labelEn;
      row.value = state.won[seat].reduce((sum, lot) => sum + lot.base * (lot.family === state.favors[seat] ? 2 : 1), 0);
    }
    return row;
  });
  return {
    game: state.game,
    rulesVersion: RULES_VERSION,
    turn: state.turn,
    phase: state.phase,
    currentBotId: state.current >= 0 ? state.botIds[state.current] : null,
    lot: publicLot(state.lots[state.lotIndex]),
    high: state.high ? { botId: state.botIds[state.high.seat], amount: state.high.amount } : null,
    activeBotIds: state.active.map(seat => state.botIds[seat]),
    minimumBid: state.phase === 'auction' ? (state.high ? state.high.amount + 1 : 1) : null,
    purseBand: { min: PURSE_MIN, max: PURSE_MAX },
    lotsTotal: LOTS,
    setBonus: { size: SET_SIZE, points: SET_BONUS },
    awards: clone(state.awards),
    unsold: [...state.unsold],
    players,
    result: clone(state.result)
  };
}

// Deterministic rules baseline: value the lot for this seat (favoured family
// doubles, a third same-family lot adds the set bonus), never bid above that
// or above the purse, otherwise withdraw.
function bidCeiling(state, seat) {
  const lot = state.lots[state.lotIndex];
  if (!lot) return 0;
  const doubled = lot.family === state.favors[seat];
  let ceiling = lot.base * (doubled ? 2 : 1);
  if (setCount(state, seat, lot.family) === SET_SIZE - 1) ceiling += SET_BONUS;
  return ceiling;
}

function choose(state, legal) {
  if (!legal.length) fail('没有可选动作');
  const seat = state.current;
  const purse = purseOf(state, seat);
  const ceiling = Math.min(bidCeiling(state, seat), purse);
  const bids = legal.filter(action => action.type === 'bid').sort((a, b) => b.amount - a.amount);
  const affordable = bids.find(action => action.amount <= ceiling);
  const pass = legal.find(action => action.type === 'pass');
  // Keep one silver back for a later lot only when the ceiling is exactly the
  // whole purse and lower lots are still unsold; the baseline is intentionally
  // simple and fully reproducible.
  const reserve = state.lotIndex + 1 < LOTS ? 1 : 0;
  const pick = affordable && affordable.amount <= purse - reserve ? affordable : null;
  return (pick || pass || legal[legal.length - 1]).id;
}

module.exports = {
  RULES_VERSION,
  LOTS,
  MIN_SEATS,
  MAX_SEATS,
  PURSE_MIN,
  PURSE_MAX,
  SET_SIZE,
  SET_BONUS,
  FAMILIES,
  CATALOG,
  create,
  actions,
  apply,
  observe,
  choose,
  // Settlement is exposed so the host and tests can score a constructed table
  // without replaying 40 moves; it stays pure and deterministic.
  settle,
  familyOf
};
