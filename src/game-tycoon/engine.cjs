'use strict';

// 大富翁（tycoon）纯规则内核：种子驱动的骰子与机会牌、确定性状态转移。
// API 与斗地主/麻将/铁道计划同形：start/legalActions/apply/observe/choose，
// result 统一 {winnerBotIds, scores, reason}，并列最高经 drawBotIds 记和局。
const M = require('./map-data.cjs');
const policy = require('./policy-baseline.cjs');
const clone = value => structuredClone(value);
function fail(message) { throw Object.assign(new Error(message), { code: 'GAME_ILLEGAL_ACTION' }); }
function xorshift(x) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }
function shuffleInPlace(items, s) {
  for (let i = items.length - 1; i > 0; i--) { s.rng = xorshift(s.rng); const j = s.rng % (i + 1); [items[i], items[j]] = [items[j], items[i]]; }
  return items;
}
const rentBase = price => Math.ceil(price * M.RENT_RATE);
const upgradeCost = price => Math.ceil(price * M.UPGRADE_COST_RATE);
const groupTiles = groupId => M.PROPERTIES.filter(t => t.group === groupId);
const invested = (tile, level) => tile.price + upgradeCost(tile.price) * (level || 0);
const netWorthOf = (seat, s) => s.cash[seat]
  + s.holdings[seat].reduce((sum, index) => sum + invested(M.tileByIndex[index], s.levels[index]), 0);
const alive = s => s.botIds.filter((_, seat) => !s.bankrupt[seat]);
const nextAlive = (s, seat) => {
  let next = (seat + 1) % s.botIds.length;
  while (s.bankrupt[next] && next !== seat) next = (next + 1) % s.botIds.length;
  return next;
};
function start(game, botIds, seed, dealer = 0) {
  if (game !== 'tycoon') fail('内核只处理 tycoon');
  const size = botIds.length;
  if (size < 2 || size > 4 || new Set(botIds).size !== size || botIds.some(id => typeof id !== 'string' || !id)) fail('大富翁需要 2 到 4 名玩家');
  const s = { game, botIds: [...botIds], seed, dealer: ((dealer % size) + size) % size, turn: 0, round: 1,
    rng: (seed >>> 0) || 1, current: ((dealer % size) + size) % size, phase: 'roll',
    cash: botIds.map(() => M.START_CASH), positions: botIds.map(() => 0),
    bankrupt: botIds.map(() => false), holdings: botIds.map(() => []), levels: {},
    owners: {}, eventDeck: [], lastRoll: null, lastEvent: null, result: null };
  s.eventDeck = shuffleInPlace(M.EVENTS.map(e => e.id), s);
  return s;
}
function groupComplete(seat, groupId, s) { return groupTiles(groupId).every(t => s.owners[t.index] === seat); }
function rentFor(tile, ownerSeat, s) {
  let rent = rentBase(tile.price) * (1 + (s.levels[tile.index] || 0));
  if (groupComplete(ownerSeat, tile.group, s)) rent *= M.GROUP_MULT;
  return rent;
}
// 先降级（半价回收升级投入，级低者先）再半价卖地，价格低者先，完全确定。
function raiseCash(seat, need, s) {
  let cash = s.cash[seat];
  while (cash < need) {
    const leveled = s.holdings[seat].filter(index => (s.levels[index] || 0) > 0)
      .sort((a, b) => s.levels[a] - s.levels[b] || a - b)[0];
    if (leveled !== undefined) {
      s.levels[leveled]--; cash += Math.ceil(upgradeCost(M.tileByIndex[leveled].price) / 2);
      continue;
    }
    const property = s.holdings[seat].slice().sort((a, b) => M.tileByIndex[a].price - M.tileByIndex[b].price || a - b)[0];
    if (property === undefined) break;
    s.holdings[seat] = s.holdings[seat].filter(index => index !== property);
    delete s.owners[property]; delete s.levels[property];
    cash += Math.ceil(M.tileByIndex[property].price / 2);
  }
  s.cash[seat] = cash;
}
// 返还 null 表示无法支付并已破产清算（现金归零、资产半价清偿债权人）。
function pay(seat, amount, creditor, s) {
  if (amount <= 0) return true;
  raiseCash(seat, amount, s);
  if (s.cash[seat] < amount) {
    if (creditor !== null && creditor !== undefined) s.cash[creditor] += s.cash[seat];
    s.cash[seat] = 0;
    s.bankrupt[seat] = true;
    return false;
  }
  s.cash[seat] -= amount;
  if (creditor !== null && creditor !== undefined) s.cash[creditor] += amount;
  return true;
}
function drawEvent(s) {
  if (!s.eventDeck.length) s.eventDeck = shuffleInPlace(M.EVENTS.map(e => e.id), s);
  const id = s.eventDeck.shift();
  s.eventDeck.push(id);            // 抽走后压底：牌序循环且完全可回放
  return M.EVENTS.find(e => e.id === id);
}
function landOn(seat, s) {
  const tile = M.tileByIndex[s.positions[seat]];
  if (tile.kind === 'prop') {
    const owner = s.owners[tile.index];
    if (owner === undefined) {
      if (s.cash[seat] >= tile.price) { s.phase = 'buy'; return; }
      return;                       // 现金不足只放弃，不强制负债购入
    }
    if (owner === seat) {
      if ((s.levels[tile.index] || 0) < M.UPGRADE_MAX && s.cash[seat] >= upgradeCost(tile.price)) s.phase = 'build';
      return;
    }
    pay(seat, rentFor(tile, owner, s), owner, s);
  } else if (tile.kind === 'bonus') s.cash[seat] += tile.amount;
  else if (tile.kind === 'fee') pay(seat, tile.amount, null, s);
  else if (tile.kind === 'tax') pay(seat, Math.max(tile.min, Math.ceil(s.cash[seat] * tile.rate / 100)), null, s);
  else if (tile.kind === 'event') {
    const event = drawEvent(s);
    s.lastEvent = { seat, id: event.id, text: event.text };
    if (event.moveTo !== undefined) { s.positions[seat] = event.moveTo; s.cash[seat] += M.SALARY; }
    if (event.cash > 0) s.cash[seat] += event.cash;
    else if (event.cash < 0) pay(seat, -event.cash, null, s);
    if (event.perRival) for (const rival of alive(s)) if (rival !== seat) pay(seat, event.perRival, rival, s);
  }
}
function endTurn(s, seat) {
  const next = nextAlive(s, seat);
  if (next === seat) { settle(s, 'bankrupt'); return; }   // 只剩自己
  if (next <= seat) s.round++;                            // 座次回绕进入下一轮
  if (s.round > M.ROUNDS) { settle(s, 'final-round'); return; }
  s.current = next;
  s.phase = 'roll';
  s.lastRoll = null;
}
function settle(s, reason) {
  const scores = {};
  s.botIds.forEach((botId, seat) => { scores[botId] = s.bankrupt[seat] ? 0 : netWorthOf(seat, s); });
  const top = Math.max(...Object.values(scores)), leaders = s.botIds.filter(id => scores[id] === top);
  s.phase = 'finished';
  s.result = { winnerBotIds: leaders.length === 1 ? [leaders[0]] : [], scores, reason: 'tycoon-' + reason,
    ...(leaders.length > 1 ? { drawBotIds: [...leaders] } : {}) };
}
function legalActions(s) {
  if (s.result) return [];
  const actions = [];
  if (s.phase === 'roll') actions.push({ type: 'roll', label: '摇骰子' });
  else if (s.phase === 'buy') {
    const tile = M.tileByIndex[s.positions[s.current]];
    actions.push({ type: 'buy', tile: tile.index, label: '买下 ' + tile.name + '（' + tile.price + ' 元）' });
    actions.push({ type: 'pass', label: '放弃 ' + tile.name });
  } else if (s.phase === 'build') {
    const tile = M.tileByIndex[s.positions[s.current]];
    actions.push({ type: 'upgrade', tile: tile.index, label: '升级 ' + tile.name + ' 至 ' + ((s.levels[tile.index] || 0) + 1) + ' 级（' + upgradeCost(tile.price) + ' 元）' });
    actions.push({ type: 'pass', label: '结束回合' });
  }
  return actions.map((action, i) => ({ ...action, id: 'a' + i }));
}
function apply(s, actionId) {
  const action = legalActions(s).find(item => item.id === actionId);
  if (!action) fail('动作已失效或不合法');
  const n = clone(s), seat = n.current;
  n.turn++;
  if (action.type === 'roll') {
    n.rng = xorshift(n.rng); const dieA = n.rng % M.DICE_SIDES + 1;
    n.rng = xorshift(n.rng); const dieB = n.rng % M.DICE_SIDES + 1;
    n.lastRoll = { seat, dice: [dieA, dieB] };
    const passedStart = n.positions[seat] + dieA + dieB >= M.TILES.length;
    n.positions[seat] = (n.positions[seat] + dieA + dieB) % M.TILES.length;
    if (passedStart) n.cash[seat] += M.SALARY;
    landOn(seat, n);
    if (n.phase !== 'buy' && n.phase !== 'build') endTurn(n, seat);
  } else if (action.type === 'buy') {
    const tile = M.tileByIndex[action.tile];
    if (n.owners[tile.index] !== undefined || n.positions[seat] !== tile.index) fail('地块不可购买');
    if (pay(seat, tile.price, null, n)) {
      n.owners[tile.index] = seat;
      n.levels[tile.index] = 0;
      n.holdings[seat].push(tile.index);
    }
    endTurn(n, seat);                 // 购入或放弃后回合结束
  } else if (action.type === 'upgrade') {
    const tile = M.tileByIndex[action.tile];
    if (n.owners[tile.index] !== seat || (n.levels[tile.index] || 0) >= M.UPGRADE_MAX) fail('不可升级');
    n.levels[tile.index] = (n.levels[tile.index] || 0) + 1;
    n.cash[seat] -= upgradeCost(tile.price);
    endTurn(n, seat);
  } else if (action.type === 'pass') endTurn(n, seat);
  if (n.result) n.phase = 'finished';
  return { state: n, event: { turn: n.turn, botId: s.botIds[seat], type: action.type, label: action.label, actionId } };
}
function observe(s, botId, { reveal = false } = {}) {
  return { game: 'tycoon', turn: s.turn, round: s.round, phase: s.phase, currentBotId: s.botIds[s.current],
    players: s.botIds.map((id, seat) => ({ botId: id, cash: s.cash[seat], position: s.positions[seat],
      bankrupt: s.bankrupt[seat], properties: s.holdings[seat].slice().sort((a, b) => a - b),
      netWorth: s.bankrupt[seat] ? 0 : netWorthOf(seat, s) })),
    tiles: M.TILES.map(tile => ({ index: tile.index, name: tile.name, kind: tile.kind,
      group: tile.group || null, price: tile.price || null,
      owner: s.owners[tile.index] === undefined ? null : s.botIds[s.owners[tile.index]],
      level: s.levels[tile.index] || 0 })),
    lastRoll: s.lastRoll ? { botId: s.botIds[s.lastRoll.seat], dice: s.lastRoll.dice } : null,
    lastEvent: s.lastEvent ? { botId: s.botIds[s.lastEvent.seat], text: s.lastEvent.text } : null,
    eventDeckCount: s.eventDeck.length,
    result: clone(s.result) };
}
function choose(s) {
  const actions = legalActions(s);
  const api = { M, rentBase, upgradeCost, groupComplete: groupId => groupComplete(s.current, groupId, s),
    cash: s.cash[s.current], position: s.positions[s.current], levels: s.levels, owners: s.owners,
    holdings: s.holdings[s.current], round: s.round };
  return policy.pick(s, actions, api);
}
module.exports = { start, legalActions, apply, observe, choose, rentBase, upgradeCost, netWorthOf, groupTiles };
