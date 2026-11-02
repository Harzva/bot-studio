'use strict';

// Authoritative board geometry and costs for the caravan game.
//
// Pure data plus deterministic derivations. No accounts, files, timers or I/O.
// The renderer does not get its own idea of the board: scripts/generate-caravan-map.js
// emits renderer/openbot-game-caravan-map.js from this module, and a test keeps
// both in lockstep, so a redrawn map can never silently disagree with the rules.
//
// Everything here is original: the names are generic Silk-Road style places, the
// network is hand authored, and no existing map or artwork is reproduced.

const VIEW = Object.freeze({ width: 1000, height: 620 });

const GOODS = Object.freeze([
  { id: 'tea', zh: '茶', en: 'Tea', color: '#b3703c' },
  { id: 'silk', zh: '丝', en: 'Silk', color: '#b1507a' },
  { id: 'porcelain', zh: '瓷', en: 'Porcelain', color: '#3f7fa6' },
  { id: 'jade', zh: '玉', en: 'Jade', color: '#4f8b64' }
]);
// 'gray' corridors accept any single uniform goods colour.
const ANY = 'gray';
const COLORS = Object.freeze([...GOODS.map(good => good.id), ANY]);
const CAMEL = 'camel';

const CITIES = Object.freeze([
  { id: 'yumeng', zh: '玉门', en: 'Yumen', x: 70, y: 150 },
  { id: 'dunhuang', zh: '敦煌', en: 'Dunhuang', x: 175, y: 235 },
  { id: 'liangzhou', zh: '凉州', en: 'Liangzhou', x: 300, y: 120 },
  { id: 'lanzhou', zh: '兰州', en: 'Lanzhou', x: 420, y: 215 },
  { id: 'tianshui', zh: '天水', en: 'Tianshui', x: 545, y: 120 },
  { id: 'changan', zh: '长安', en: "Chang'an", x: 665, y: 205 },
  { id: 'luoyang', zh: '洛阳', en: 'Luoyang', x: 800, y: 140 },
  { id: 'kaifeng', zh: '开封', en: 'Kaifeng', x: 935, y: 225 },
  { id: 'hanzhong', zh: '汉中', en: 'Hanzhong', x: 600, y: 305 },
  { id: 'chengdu', zh: '成都', en: 'Chengdu', x: 475, y: 395 },
  { id: 'dali', zh: '大理', en: 'Dali', x: 395, y: 520 },
  { id: 'kunming', zh: '昆明', en: 'Kunming', x: 545, y: 565 },
  { id: 'guilin', zh: '桂林', en: 'Guilin', x: 760, y: 470 },
  { id: 'guangzhou', zh: '广州', en: 'Guangzhou', x: 895, y: 555 },
  { id: 'quanzhou', zh: '泉州', en: 'Quanzhou', x: 935, y: 410 },
  { id: 'yangzhou', zh: '扬州', en: 'Yangzhou', x: 830, y: 330 }
]);

// Each corridor is unique between two cities, so ownership is unambiguous when
// the board draws it. Length is how many goods cards the claim costs and how
// many wagons it consumes.
const ROUTES = Object.freeze([
  { id: 'r01', from: 'yumeng', to: 'dunhuang', length: 2, color: 'silk' },
  { id: 'r02', from: 'yumeng', to: 'liangzhou', length: 3, color: 'tea' },
  { id: 'r03', from: 'dunhuang', to: 'liangzhou', length: 2, color: 'jade' },
  { id: 'r04', from: 'dunhuang', to: 'lanzhou', length: 3, color: ANY },
  { id: 'r05', from: 'liangzhou', to: 'lanzhou', length: 2, color: 'porcelain' },
  { id: 'r06', from: 'liangzhou', to: 'changan', length: 3, color: ANY },
  { id: 'r07', from: 'lanzhou', to: 'tianshui', length: 2, color: 'tea' },
  { id: 'r08', from: 'lanzhou', to: 'hanzhong', length: 3, color: 'silk' },
  { id: 'r09', from: 'tianshui', to: 'changan', length: 2, color: 'jade' },
  { id: 'r10', from: 'tianshui', to: 'hanzhong', length: 2, color: 'porcelain' },
  { id: 'r11', from: 'changan', to: 'luoyang', length: 2, color: 'tea' },
  { id: 'r12', from: 'changan', to: 'hanzhong', length: 2, color: 'silk' },
  { id: 'r13', from: 'changan', to: 'yangzhou', length: 3, color: ANY },
  { id: 'r14', from: 'luoyang', to: 'kaifeng', length: 1, color: 'porcelain' },
  { id: 'r15', from: 'luoyang', to: 'yangzhou', length: 2, color: 'jade' },
  { id: 'r16', from: 'kaifeng', to: 'yangzhou', length: 2, color: 'tea' },
  { id: 'r17', from: 'kaifeng', to: 'quanzhou', length: 3, color: 'silk' },
  { id: 'r18', from: 'hanzhong', to: 'chengdu', length: 2, color: 'jade' },
  { id: 'r19', from: 'hanzhong', to: 'guilin', length: 3, color: ANY },
  { id: 'r20', from: 'chengdu', to: 'dali', length: 2, color: 'porcelain' },
  { id: 'r21', from: 'chengdu', to: 'kunming', length: 3, color: 'tea' },
  { id: 'r22', from: 'dali', to: 'kunming', length: 2, color: 'silk' },
  { id: 'r23', from: 'kunming', to: 'guilin', length: 3, color: 'jade' },
  { id: 'r24', from: 'guilin', to: 'guangzhou', length: 2, color: 'tea' },
  { id: 'r25', from: 'guilin', to: 'quanzhou', length: 3, color: ANY },
  { id: 'r26', from: 'guangzhou', to: 'quanzhou', length: 2, color: 'porcelain' },
  { id: 'r27', from: 'quanzhou', to: 'yangzhou', length: 3, color: 'silk' },
  { id: 'r28', from: 'yangzhou', to: 'guangzhou', length: 3, color: 'porcelain' }
]);

const ROUTE_POINTS = Object.freeze({ 1: 1, 2: 2, 3: 4 });

const CITY_BY_ID = Object.freeze(new Map(CITIES.map(city => [city.id, city])));
const ROUTE_BY_ID = Object.freeze(new Map(ROUTES.map(route => [route.id, route])));

function cityLabel(id, lang = 'zh') {
  const city = CITY_BY_ID.get(id);
  return city ? (lang === 'en' ? city.en : city.zh) : String(id);
}
function goodLabel(id, lang = 'zh') {
  if (id === CAMEL) return lang === 'en' ? 'Camel' : '驼票';
  if (id === ANY) return lang === 'en' ? 'Any goods' : '通用线路';
  const good = GOODS.find(item => item.id === id);
  return good ? (lang === 'en' ? good.en : good.zh) : String(id);
}

// Shortest hop-free cost between two cities ignoring who owns anything: this is
// what a contract promises, so both sides see the same difficulty.
function shortestUnits(from, to) {
  const edges = new Map();
  const push = (a, b, cost) => {
    if (!edges.has(a)) edges.set(a, []);
    edges.get(a).push([b, cost]);
  };
  for (const route of ROUTES) {
    push(route.from, route.to, route.length);
    push(route.to, route.from, route.length);
  }
  const best = new Map([[from, 0]]);
  const queue = [[from, 0]];
  while (queue.length) {
    queue.sort((a, b) => a[1] - b[1]);
    const [node, cost] = queue.shift();
    if (cost > (best.get(node) ?? Infinity)) continue;
    for (const [next, step] of edges.get(node) || []) {
      const total = cost + step;
      if (total < (best.get(next) ?? Infinity)) {
        best.set(next, total);
        queue.push([next, total]);
      }
    }
  }
  return best.has(to) ? best.get(to) : null;
}

// The corridors that make up the cheapest route between two cities. Ties are
// broken lexicographically so the same contract always plans the same way.
const shortestRoutes = new Map();
function shortestPathRoutes(from, to) {
  const key = from + '|' + to;
  if (shortestRoutes.has(key)) return shortestRoutes.get(key);
  const edges = new Map();
  const push = (city, entry) => {
    if (!edges.has(city)) edges.set(city, []);
    edges.get(city).push(entry);
  };
  for (const route of ROUTES) {
    push(route.from, { route, next: route.to });
    push(route.to, { route, next: route.from });
  }
  const best = new Map([[from, { cost: 0, path: [] }]]);
  const queue = [[from, 0, []]];
  while (queue.length) {
    queue.sort((a, b) => a[1] - b[1] || a[2].join(',').localeCompare(b[2].join(','), 'en'));
    const [node, cost, trail] = queue.shift();
    const recorded = best.get(node);
    if (recorded && cost > recorded.cost) continue;
    for (const entry of edges.get(node) || []) {
      if (trail.includes(entry.route.id)) continue;
      const total = cost + entry.route.length;
      const next = best.get(entry.next);
      const candidate = [...trail, entry.route.id];
      if (!next || total < next.cost
        || (total === next.cost && candidate.join(',').localeCompare(next.path.join(','), 'en') < 0)) {
        best.set(entry.next, { cost: total, path: candidate });
        queue.push([entry.next, total, candidate]);
      }
    }
  }
  const result = Object.freeze([...(best.get(to) || { path: [] }).path]);
  shortestRoutes.set(key, result);
  return result;
}

const CONTRACT_VALUE = Object.freeze({ 5: 6, 6: 8, 7: 9, 8: 11, 9: 12 });

// Every contract is derived from the map itself, so changing a corridor changes
// what it is worth without anyone hand-maintaining a second table.
function contractPool() {
  const pool = [];
  for (let i = 0; i < CITIES.length; i++) {
    for (let j = i + 1; j < CITIES.length; j++) {
      const from = CITIES[i].id, to = CITIES[j].id;
      const units = shortestUnits(from, to);
      const value = units === null ? null : CONTRACT_VALUE[units] || null;
      if (!value) continue;
      pool.push({ id: from + '|' + to, from, to, units, value });
    }
  }
  return Object.freeze(pool.sort((a, b) => a.id.localeCompare(b.id, 'en')));
}

const CONTRACTS = contractPool();

module.exports = {
  VIEW, GOODS, ANY, CAMEL, COLORS, CITIES, ROUTES, ROUTE_POINTS,
  CITY_BY_ID, ROUTE_BY_ID, CONTRACTS, cityLabel, goodLabel, shortestUnits, shortestPathRoutes
};
