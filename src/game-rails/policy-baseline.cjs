'use strict';

// 规则基准策略（不调用模型）。只依赖引擎传入的只读投影 api，
// 不接触种子、对手手牌或任务牌堆，保证基准 BOT 与模型 BOT 的信息面一致。
const M = require('./map-data.cjs');

function shortestPath(from, to) {
  // 全图最短路径（按火车节数），用于评估任务价值。
  const dist = new Map([[from, 0]]), queue = [from];
  while (queue.length) {
    const city = queue.shift();
    for (const route of M.ROUTES) {
      if (route.from !== city && route.to !== city) continue;
      const next = route.from === city ? route.to : route.from, cost = dist.get(city) + route.length;
      if (cost < (dist.get(next) ?? Infinity)) { dist.set(next, cost); queue.push(next); }
    }
  }
  return dist.get(to) ?? Infinity;
}
function edgesAlong(from, to) {
  // 途中最短路径经过的无向线路集合，从终点回溯。
  const dist = new Map([[from, 0]]), prev = new Map(), queue = [from];
  const order = [...M.ROUTES].sort((a, b) => a.length - b.length || a.id.localeCompare(b.id));
  while (queue.length) {
    const city = queue.shift();
    for (const route of order) {
      if (route.from !== city && route.to !== city) continue;
      const next = route.from === city ? route.to : route.from, cost = dist.get(city) + route.length;
      if (cost < (dist.get(next) ?? Infinity)) { dist.set(next, cost); prev.set(next, { via: route, at: city }); queue.push(next); }
    }
  }
  const edges = [];
  let cursor = to;
  while (prev.has(cursor)) { const step = prev.get(cursor); edges.push(step.via); cursor = step.at; }
  return edges;
}
function reachableIn(net, from, to) {
  const seen = new Set([from]), queue = [from];
  while (queue.length) {
    const city = queue.shift();
    if (city === to) return true;
    for (const index of net.adj.get(city) || []) for (const next of [net.edges[index].from, net.edges[index].to])
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  return false;
}
function ticketValue(ticket) {
  // 完成收益减去预计投入：纯亏的任务接近 0 或为负。
  return ticket.points * 1.4 - shortestPath(ticket.from, ticket.to);
}
function pick(s, actions, api) {
  const keepActions = actions.filter(action => action.type === 'keep');
  if (keepActions.length) {
    // 保留总价值最高的一组；草拟阶段必须保留至少两张。
    let best = keepActions[0], bestScore = -Infinity;
    for (const action of keepActions) {
      const score = action.kept.reduce((sum, id) => sum + ticketValue(api.M.ticketById[id]), 0);
      if (score > bestScore) { bestScore = score; best = action; }
    }
    return best.id;
  }
  const net = api.network(s.current);
  const neededColors = new Set(), neededRoutes = new Set();
  for (const ticket of api.tickets) {
    if (reachableIn(net, ticket.from, ticket.to)) continue;
    for (const edge of edgesAlong(ticket.from, ticket.to)) { neededRoutes.add(edge.id); neededColors.add(edge.color); }
  }
  const claimTargets = actions.filter(action => action.type === 'claim' && neededRoutes.has(action.routeId));
  if (claimTargets.length) {
    claimTargets.sort((a, b) => api.M.routeById[a.routeId].length - api.M.routeById[b.routeId].length || a.routeId.localeCompare(b.routeId));
    return claimTargets[0].id;
  }
  const ticketAction = actions.find(action => action.type === 'tickets');
  if (ticketAction && api.tickets.length < 3 && api.ticketDeckCount > 4 && s.turn < 40) return ticketAction.id;
  const draws = actions.filter(action => action.type === 'draw');
  if (draws.length) {
    const faceup = draws.filter(action => action.from === 'faceup' && action.color !== api.LOCO);
    const match = faceup.find(action => neededColors.has(action.color));
    if (match) return match.id;
    return (draws.find(action => action.from === 'blind') || draws[0]).id;
  }
  const claims = actions.filter(action => action.type === 'claim');
  if (claims.length) {
    claims.sort((a, b) => (api.M.ROUTE_SCORE[api.M.routeById[b.routeId].length] || 0) - (api.M.ROUTE_SCORE[api.M.routeById[a.routeId].length] || 0));
    return claims[0].id;
  }
  return (actions.find(action => action.type === 'pass') || actions[0]).id;
}
module.exports = { pick, ticketValue, shortestPath, edgesAlong };
