'use strict';

// 铁道计划（rails）纯规则内核：确定性状态转移，无 UI、模型、网络或文件依赖。
// 内核 API 与既有斗地主/麻将引擎保持同形：start/legalActions/apply/observe/choose，
// result 统一为 {winnerBotIds, scores, reason}，平局时 winnerBotIds 为空数组并给出 drawBotIds。
const M = require('./map-data.cjs');
const policy = require('./policy-baseline.cjs');
const clone = value => structuredClone(value);
function fail(message) { throw Object.assign(new Error(message), { code: 'GAME_ILLEGAL_ACTION' }); }

const LOCO = 'loc';
const COLOR_NAMES = { red: '红', orange: '橙', yellow: '黄', green: '绿', blue: '蓝', purple: '紫', black: '黑', white: '白', gray: '任意' };
const TOTAL_CARDS = M.COLORS.filter(c => c !== 'gray').length * M.CARDS_PER_COLOR + M.LOCOMOTIVE_CARDS;
const cardColor = id => id < TOTAL_CARDS - M.LOCOMOTIVE_CARDS ? M.COLORS[Math.floor(id / M.CARDS_PER_COLOR)] : LOCO;
const cardLabel = id => cardColor(id) === LOCO ? '机车' : COLOR_NAMES[cardColor(id)] + '车皮';
const ticketLabel = id => { const t = M.ticketById[id]; return M.cityName(t.from) + '—' + M.cityName(t.to) + '（' + t.points + '分）'; };
function xorshift(x) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; }
// 种子驱动的生成器状态放在对局状态里（s.rng），弃牌重洗也完全可回放。
function shuffleInPlace(items, s) {
  for (let i = items.length - 1; i > 0; i--) { s.rng = xorshift(s.rng); const j = s.rng % (i + 1); [items[i], items[j]] = [items[j], items[i]]; }
  return items;
}
function freshDeck() { return Array.from({ length: TOTAL_CARDS }, (_, i) => i); }
function handCounts(hand) {
  const counts = {};
  for (const card of hand) { const color = cardColor(card); counts[color] = (counts[color] || 0) + 1; }
  return counts;
}
const colorCount = (hand, color) => hand.reduce((n, card) => n + (cardColor(card) === color ? 1 : 0), 0);

function start(game, botIds, seed, dealer = 0) {
  if (game !== 'rails') fail('内核只处理 rails');
  const size = botIds.length;
  if (size < 2 || size > 4 || new Set(botIds).size !== size || botIds.some(id => typeof id !== 'string' || !id)) fail('铁道计划需要 2 到 4 名玩家');
  const s = { game, botIds: [...botIds], seed, dealer: ((dealer % size) + size) % size, turn: 0, current: ((dealer % size) + size) % size,
    rng: (seed >>> 0) || 1, phase: 'draft', drawsLeft: 0, draftIndex: 0, offer: null, minKeep: M.DRAFT_MIN_KEEP,
    hands: botIds.map(() => []), ticketsHeld: botIds.map(() => []), trains: botIds.map(() => M.TRAINS_PER_PLAYER),
    claimed: botIds.map(() => []), owner: {}, market: [], deck: [], discard: [], ticketDeck: [],
    finalRound: false, trigger: null, result: null };
  s.deck = shuffleInPlace(freshDeck(), s);
  for (let i = 0; i < size; i++) for (let k = 0; k < M.START_HAND; k++) s.hands[i].push(s.deck.shift());
  s.market = s.deck.splice(0, M.MARKET_SIZE);
  s.ticketDeck = shuffleInPlace(M.TICKETS.map(t => t.id), s);
  offerDraft(s);
  return s;
}
function offerDraft(s) { s.offer = s.ticketDeck.splice(0, M.DRAFT_OFFER); s.minKeep = M.DRAFT_MIN_KEEP; s.phase = 'draft'; }

function deckDraw(s) {
  if (!s.deck.length && s.discard.length) { s.deck = shuffleInPlace(s.discard, s); s.discard = []; }
  return s.deck.length ? s.deck.shift() : null;
}
function fixMarket(s) {
  for (let guard = 0; guard < 10; guard++) {
    const locos = s.market.filter(card => card !== null && cardColor(card) === LOCO).length;
    if (locos < M.MARKET_LOCO_LIMIT) return;
    if (!s.deck.length && !s.discard.length) return;
    for (const card of s.market) if (card !== null) s.discard.push(card);
    s.market = s.market.map(() => deckDraw(s));
  }
}
function canPay(hand, route) {
  const counts = handCounts(hand), locos = counts[LOCO] || 0;
  if (route.color === 'gray') {
    for (const color of M.COLORS) if (color !== 'gray' && (counts[color] || 0) + locos >= route.length) return true;
    return locos >= route.length;
  }
  return (counts[route.color] || 0) + locos >= route.length;
}
function canClaim(s, route) { return s.trains[s.current] >= route.length && canPay(s.hands[s.current], route); }
function takePayment(hand, route) {
  const color = route.color, need = route.length, paid = [];
  let source = color;
  if (color === 'gray') {
    const counts = handCounts(hand);
    source = [...M.COLORS].filter(c => c !== 'gray').sort((a, b) => (counts[b] || 0) - (counts[a] || 0) || M.COLORS.indexOf(a) - M.COLORS.indexOf(b))
      .find(c => (counts[c] || 0) + (counts[LOCO] || 0) >= need);
  }
  for (let i = hand.length - 1; i >= 0 && paid.length < need; i--) if (cardColor(hand[i]) === source) paid.push(hand.splice(i, 1)[0]);
  for (let i = hand.length - 1; i >= 0 && paid.length < need; i--) if (cardColor(hand[i]) === LOCO) paid.push(hand.splice(i, 1)[0]);
  return paid;
}
function combinations(items, min, visit, start = 0, chosen = []) {
  if (chosen.length >= min) visit([...chosen]);
  for (let i = start; i < items.length; i++) combinations(items, min, visit, i + 1, [...chosen, items[i]]);
}
function legalActions(s) {
  if (s.result) return [];
  const actions = [];
  if (s.phase === 'keep' || s.phase === 'draft') {
    combinations(s.offer, s.minKeep, kept => actions.push({ type: 'keep', kept,
      label: '保留任务 ' + kept.map(ticketLabel).join('、') }));
    return actions.map((action, i) => ({ ...action, id: 'a' + i }));
  }
  s.market.forEach((card, index) => { if (card !== null) actions.push({ type: 'draw', from: 'faceup', index, color: cardColor(card), label: '取面上' + cardLabel(card) }); });
  if (s.deck.length || s.discard.length) actions.push({ type: 'draw', from: 'blind', label: '摸 1 张车皮' });
  for (const route of M.ROUTES) if (s.owner[route.id] === undefined && canClaim(s, route)) actions.push({ type: 'claim', routeId: route.id,
    label: '修建 ' + M.cityName(route.from) + '—' + M.cityName(route.to) });
  if (s.ticketDeck.length) actions.push({ type: 'tickets', label: '领取运输任务' });
  if (!actions.length) actions.push({ type: 'pass', label: '无车可调，跳过回合' });
  return actions.map((action, i) => ({ ...action, id: 'a' + i }));
}
function network(claimedRouteIds) {
  const edges = claimedRouteIds.map(id => M.routeById[id]), adj = new Map();
  edges.forEach((edge, index) => {
    for (const city of [edge.from, edge.to]) { if (!adj.has(city)) adj.set(city, []); adj.get(city).push(index); }
  });
  return { edges, adj };
}
function reachable(net, from, to) {
  const seen = new Set([from]), queue = [from];
  while (queue.length) {
    const city = queue.shift();
    if (city === to) return true;
    for (const edgeIndex of net.adj.get(city) || []) for (const next of [net.edges[edgeIndex].from, net.edges[edgeIndex].to])
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  return false;
}
function longestTrail(net) {
  let best = 0;
  const walk = (city, used) => {
    best = Math.max(best, used);
    for (const edgeIndex of net.adj.get(city) || []) {
      if (walk.used.has(edgeIndex)) continue;
      const edge = net.edges[edgeIndex];
      walk.used.add(edgeIndex);
      walk(edge.from === city ? edge.to : edge.from, used + 1);
      walk.used.delete(edgeIndex);
    }
  };
  walk.used = new Set();
  for (const city of net.adj.keys()) walk(city, 0);
  return best;
}
function endTurn(s, seat) {
  if (!s.finalRound && s.trains[seat] <= 2) { s.finalRound = true; s.trigger = seat; }
  const next = (seat + 1) % s.botIds.length;
  if (s.finalRound && next === s.trigger) { settle(s); return; }
  s.current = next; s.phase = 'draw'; s.drawsLeft = 2;
}
function settle(s) {
  const scores = {};
  s.botIds.forEach((botId, seat) => {
    let score = 0;
    for (const routeId of s.claimed[seat]) score += M.ROUTE_SCORE[M.routeById[routeId].length] || 0;
    const net = network(s.claimed[seat]);
    for (const ticketId of s.ticketsHeld[seat]) {
      const ticket = M.ticketById[ticketId];
      score += reachable(net, ticket.from, ticket.to) ? ticket.points : -ticket.points;
    }
    if (s.claimed[seat].length) score += M.LONGEST_PATH_BONUS;
    scores[botId] = score;
  });
  const top = Math.max(...Object.values(scores)), leaders = s.botIds.filter(id => scores[id] === top);
  s.phase = 'finished'; s.offer = null;
  s.result = { winnerBotIds: leaders.length === 1 ? [leaders[0]] : [], scores, reason: 'rails-final',
    ...(leaders.length > 1 ? { drawBotIds: [...leaders] } : {}) };
}
function claimRoute(s, seat, routeId) {
  const route = M.routeById[routeId];
  if (!route || s.owner[routeId] !== undefined) fail('线路不存在或已被修建');
  if (s.trains[seat] < route.length || !canPay(s.hands[seat], route)) fail('车皮不足以修建该线路');
  s.discard.push(...takePayment(s.hands[seat], route));
  s.trains[seat] -= route.length;
  s.owner[routeId] = seat;
  s.claimed[seat].push(routeId);
}
function apply(s, actionId) {
  const action = legalActions(s).find(item => item.id === actionId);
  if (!action) fail('动作已失效或不合法');
  const n = clone(s), seat = n.current;
  n.turn++;
  if (action.type === 'draw') {
    if (action.from === 'blind') { const card = deckDraw(n); if (card !== null) n.hands[seat].push(card); }
    else {
      const card = n.market[action.index];
      n.market[action.index] = deckDraw(n);
      n.hands[seat].push(card);
      fixMarket(n);
      if (cardColor(card) === LOCO) n.drawsLeft = 1;
    }
    n.drawsLeft--;
    if (n.drawsLeft <= 0) endTurn(n, seat);
  } else if (action.type === 'claim') { claimRoute(n, seat, action.routeId); endTurn(n, seat); }
  else if (action.type === 'tickets') {
    n.offer = n.ticketDeck.splice(0, M.TICKET_OFFER);
    n.minKeep = M.TICKET_MIN_KEEP;
    n.phase = 'keep';
  } else if (action.type === 'keep') {
    const kept = action.kept.filter(id => n.offer.includes(id));
    if (kept.length < n.minKeep) fail('至少要保留任务');
    n.ticketsHeld[seat].push(...kept);
    n.ticketDeck.push(...n.offer.filter(id => !kept.includes(id)));
    n.offer = null;
    if (n.phase === 'draft') {
      if (n.draftIndex + 1 < n.botIds.length) { n.draftIndex++; n.current = (n.current + 1) % n.botIds.length; offerDraft(n); }
      else { n.phase = 'draw'; n.current = n.dealer; n.drawsLeft = 2; }
    } else endTurn(n, seat);
  } else if (action.type === 'pass') endTurn(n, seat);
  else fail('未知动作类型');
  return { state: n, event: { turn: n.turn, botId: s.botIds[seat], type: action.type, label: action.label, actionId } };
}
function observe(s, botId, { reveal = false } = {}) {
  return { game: 'rails', turn: s.turn, phase: s.phase, currentBotId: s.botIds[s.current],
    players: s.botIds.map((id, seat) => ({ botId: id, trains: s.trains[seat], routes: s.claimed[seat].length,
      ...(reveal || id === botId ? { hand: handCounts(s.hands[seat]),
        tickets: s.ticketsHeld[seat].map(ticketLabel) } : {}) })),
    market: s.market.map(card => card === null ? null : cardLabel(card)),
    deckCount: s.deck.length, discardCount: s.discard.length, ticketDeckCount: s.ticketDeck.length,
    routes: M.ROUTES.map(route => ({ id: route.id, from: M.cityName(route.from), to: M.cityName(route.to),
      color: route.color, length: route.length, claimedBy: s.owner[route.id] === undefined ? null : s.botIds[s.owner[route.id]] })),
    ...(s.offer && (reveal || botId === s.botIds[s.current]) ? { offer: s.offer.map(ticketLabel), minKeep: s.minKeep } : {}),
    result: clone(s.result) };
}
function choose(s) {
  const actions = legalActions(s);
  const api = { canClaim: route => canClaim(s, route), network: seat => network(s.claimed[seat]),
    hand: s.hands[s.current], tickets: s.ticketsHeld[s.current].map(id => M.ticketById[id]),
    trains: s.trains[s.current], handCounts: handCounts(s.hands[s.current]), marketCards: s.market.filter(Boolean).map(cardColor),
    ticketDeckCount: s.ticketDeck.length, COLOR_NAMES, M, LOCO, cardColor };
  return policy.pick(s, actions, api);
}
module.exports = { start, legalActions, apply, observe, choose, cardColor, cardLabel, ticketLabel,
  handCounts, canPay, longestTrail, reachable, network, COLOR_NAMES };
