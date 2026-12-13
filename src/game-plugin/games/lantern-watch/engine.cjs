'use strict';

// 灯塔守夜 (lantern-watch) — 原创、确定性的合作防守内核。
//
// 无文件、无账号、无模型调用、无隐藏定时器。可信宿主负责持久化、取消、
// 成员校验与回放；本模块只回答四件事：初始状态是什么、哪些动作合法、
// 某个席位看见什么、一个动作之后状态是什么。
//
// 固定规则（见 docs/game-lantern-watch.md）：
//  4 座灯塔。每轮公开其中 3 座为候选塔，并公开每座塔守夜所需的灯数
//  （1–3）。全体 BOT 轮流布防：每人每轮把自己的 2 盏灯分配到塔上
//  （可以两盏同塔、也可以分罩两塔）。布防结束后，本轮守夜人暗选
//  风暴落在哪一座候选塔。风暴落塔上灯数达到该塔所需即为「守住」：
//  守夜人本轮得 1 分，否则每位防守方得 1 分。每轮守夜人轮换，共 4 轮。
//
//  私有信息：每人的布防分配、各塔上的实际灯数（在结算前）、守夜人
//  选定的风暴落点。公开信息：候选塔、每塔所需灯数、各人得分、已结算
//  的上一轮结果。守夜人身份公开，但其选塔意图保密。

const RULES_VERSION = 'lantern-watch/1';
const TOWERS = 4;
const LAMPS_PER_PLAYER = 2;
const CANDIDATE_TOWERS = 3;
// 轮数随人数取「每人至少当一次守夜人」的上限：4 人 4 轮，5–6 人 6 轮。
// 固定轮数会让多出来的席位从不当守夜人，在积分上形成系统性座位偏差。
const MAX_ROUNDS = 6;
// 守夜所需灯数的上限。防守方共有 2×(人数−1) 盏灯要分到 3 座候选塔上，
// 所以需求上限必须随人数增长：否则人多时需求太低，防守方必然守得住，
// 游戏失去张力（实测 4 人与 6 人局守住率会到 100%，守夜人完全没有得分机会）。
// 上限取「防守方总灯数 ÷ 候选塔数」向上取整：这样任何人数下都存在
// 「按灯数预算刚好守不住」的塔，风暴才有落点。
function neededCap(seats) {
  const defenderLamps = (seats - 1) * LAMPS_PER_PLAYER;
  // 防守方把灯均分到 3 座塔上时，每塔约 defenderLamps/3 盏。需求上限必须
  // 严格大于这个均分值，才存在「即使他们全力也守不住」的塔。
  return Math.max(2, Math.ceil(defenderLamps / CANDIDATE_TOWERS) + 1);
}

const TOWER_NAMES = Object.freeze([
  Object.freeze({ id: 'north', label: '北塔', labelEn: 'North Tower' }),
  Object.freeze({ id: 'east', label: '东塔', labelEn: 'East Tower' }),
  Object.freeze({ id: 'south', label: '南塔', labelEn: 'South Tower' }),
  Object.freeze({ id: 'west', label: '西塔', labelEn: 'West Tower' })
]);

const clone = value => structuredClone(value);
function fail(message) {
  throw Object.assign(new Error(message), { code: 'GAME_ILLEGAL_ACTION' });
}
function towerOf(index) {
  const tower = TOWER_NAMES[index];
  if (!tower) fail('未知灯塔');
  return tower;
}

// 一个共享的 xorshift 流保证给定种子的构造顺序完全确定。
function stream(seed) {
  let x = (seed >>> 0) || 0x9e3779b9;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
}
function shuffled(items, random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// 两盏灯放到四座塔上的全部分配（灯无序）。这就是布防动作空间，共 10 种。
function lampPlans() {
  const plans = [];
  for (let a = 0; a < TOWERS; a++) {
    for (let b = a; b < TOWERS; b++) {
      const counts = [0, 0, 0, 0];
      counts[a] += 1;
      counts[b] += 1;
      plans.push(counts);
    }
  }
  return plans;
}
const PLANS = Object.freeze(lampPlans());

function describePlan(counts) {
  const parts = [];
  for (let i = 0; i < TOWERS; i++) {
    if (!counts[i]) continue;
    parts.push(counts[i] > 1 ? counts[i] + ' 盏罩' + towerOf(i).label : '1 盏罩' + towerOf(i).label);
  }
  return parts.join('，');
}

function create(botIds, seed, dealer = 0) {
  if (!Array.isArray(botIds) || new Set(botIds).size !== botIds.length) fail('对局人数不正确');
  if (botIds.length < 3 || botIds.length > 6) fail('灯塔守夜需要 3–6 名 BOT');
  const seats = botIds.length;
  const random = stream(seed);
  const state = {
    game: 'lantern-watch',
    rulesVersion: RULES_VERSION,
    seed,
    dealer: Math.abs(Number.isInteger(dealer) ? dealer : 0) % seats,
    botIds: [...botIds],
    seats,
    turn: 0,
    phase: 'deploy',
    round: 1,
    // 总轮数：每人至少当一次守夜人（座位公平），最多 6 轮。
    rounds: Math.min(MAX_ROUNDS, seats),
    // 本轮守夜人：公开身份，其选塔意图保密。
    watchman: Math.abs(Number.isInteger(dealer) ? dealer : 0) % seats,
    // 布防顺序：从守夜人下一位开始轮转，轮到守夜人时他只选风暴落点。
    order: [],
    cursor: 0,
    candidates: [],
    needed: new Array(TOWERS).fill(0),
    deployments: [],
    stormTower: null,
    lastRound: null,
    scores: Object.fromEntries(botIds.map(id => [id, 0])),
    result: null
  };
  prepareRound(state, random);
  return state;
}

// 为新一轮挑选候选塔与每塔所需灯数，并清空布防与落点。
// 塔一律用 0..3 下标表示；candidates 与 needed 都以下标为准，
// 避免「id 数组配下标数组」两套坐标系混用。
function prepareRound(state, random) {
  const order = shuffled(TOWER_NAMES.map((_, index) => index), random);
  state.candidates = order.slice(0, CANDIDATE_TOWERS);
  // 所需灯数在 1–上限之间。灯越少越容易守住，守夜人越难得分。
  const cap = neededCap(state.seats);
  state.needed = new Array(TOWERS).fill(0);
  for (const index of order) state.needed[index] = 1 + Math.floor(random() * cap);
  state.deployments = state.botIds.map(() => null);
  state.stormTower = null;
  // 布防顺序：从守夜人本人开始，逐位轮转，最后由守夜人选落点。
  // 守夜人与其他人布防机会完全相同（各 2 盏灯），只多一个选塔动作。
  //
  // 起点必须随轮次轮换：如果每轮都从守夜人开始，席位 0 永远第一个布防
  // （能参照别人的选择）、席位 n−1 永远最后（信息劣势），而守夜人永远是
  // 第一个布防的那个——两者叠加会让某些席位系统性占便宜。轮换起点后，
  // 每个席位在整局里都轮到过每个位置。
  state.order = [];
  const start = (state.watchman + state.round - 1) % state.seats;
  for (let i = 0; i < state.seats; i++) state.order.push((start + i) % state.seats);
  state.cursor = 0;
  state.phase = 'deploy';
  // current 是宿主契约字段：runner 用 botIds[current] 取当前该行动的 BOT。
  // 布防阶段指向待布防的席位，选落点阶段指向守夜人。
  state.current = state.order[0];
}

// 本轮还未行动的玩家（按行动顺序）。
function pendingSeats(state) {
  const pending = [];
  for (let i = state.cursor; i < state.order.length; i++) pending.push(state.order[i]);
  return pending;
}

// 当前该行动的玩家。
function actorOf(state) {
  const pending = pendingSeats(state);
  return pending.length ? pending[0] : null;
}

// 合法动作：按当前阶段给出。布防阶段给 10 种灯位分配；
// 选落点阶段给 3 座候选塔。动作 id 在整个对局内唯一。
function actions(state) {
  if (state.result) return [];
  if (state.phase === 'deploy') {
    const seat = actorOf(state);
    if (seat === null) return [];
    return PLANS.map((counts, index) => ({
      id: 'd' + index,
      type: 'deploy',
      seat,
      plan: [...counts],
      label: describePlan(counts),
      labelEn: describePlan(counts)
    }));
  }
  if (state.phase === 'storm') {
    return state.candidates.map(index => ({
      id: 's' + index,
      type: 'storm',
      seat: state.watchman,
      tower: index,
      label: '风暴落在' + towerOf(index).label,
      labelEn: 'Storm on ' + towerOf(index).labelEn
    }));
  }
  return [];
}

// 塔上的灯数是否达到所需。
function towerHeld(state, towerIndex) {
  const needed = state.needed[towerIndex] || 1;
  let lamps = 0;
  for (const plan of state.deployments) {
    if (plan) lamps += plan[towerIndex] || 0;
  }
  return lamps >= needed;
}

function lampCounts(state) {
  const counts = new Array(TOWERS).fill(0);
  for (const plan of state.deployments) {
    if (!plan) continue;
    for (let i = 0; i < TOWERS; i++) counts[i] += plan[i] || 0;
  }
  return counts;
}

function settleRound(state) {
  const stormTower = state.stormTower;
  const held = towerHeld(state, stormTower);
  // candidates 存的是塔下标，filter 的回调参数是元素本身，不是数组位置。
  const heldTowers = state.candidates.filter(towerIndex => towerHeld(state, towerIndex));
  const scores = { ...state.scores };
  if (held) {
    // 守住：每位防守方（含守夜人）都得 1 分——守夜人也是防守方。
    for (const id of state.botIds) scores[id] = (scores[id] || 0) + 1;
  } else {
    // 失守：只有守夜人得 1 分。
    scores[state.botIds[state.watchman]] = (scores[state.botIds[state.watchman]] || 0) + 1;
  }
  state.scores = scores;
  state.lastRound = {
    round: state.round,
    watchmanBotId: state.botIds[state.watchman],
    stormTower,
    stormTowerLabel: towerOf(stormTower).label,
    stormTowerLabelEn: towerOf(stormTower).labelEn,
    held,
    heldTowers: heldTowers.map(index => towerOf(index).id),
    needed: state.needed[stormTower] || 1,
    lampsOnStorm: lampCounts(state)[stormTower] || 0
  };
  return held;
}

function finish(state) {
  const entries = Object.entries(state.scores);
  const best = Math.max(...entries.map(([, score]) => score));
  const winnerBotIds = entries.filter(([, score]) => score === best).map(([id]) => id);
  state.result = {
    rulesVersion: RULES_VERSION,
    winnerBotIds,
    scores: { ...state.scores },
    reason: best > 0 ? 'rounds-complete' : 'no-score',
    rounds: state.rounds,
    breakdown: entries.map(([botId, score]) => ({ botId, score }))
  };
}

// 统一的应用入口：按动作类型分派到布防或选落点。
// actionId 可以传动作 id，也可以传动作对象本身——宿主门面传的是对象，
// 而回放与测试按 id 复现，两种都要支持。
function apply(state, action) {
  if (state.result) fail('本局已结束');
  const legal = actions(state);
  const actionId = typeof action === 'string' ? action : action && action.id;
  const chosen = legal.find(item => item.id === actionId);
  if (!chosen) fail('动作已失效或不合法');
  const next = clone(state);
  next.turn += 1;
  if (chosen.type === 'deploy') {
    next.deployments[chosen.seat] = [...chosen.plan];
    next.cursor += 1;
    if (!pendingSeats(next).length) {
      next.phase = 'storm';
      next.current = next.watchman;
    } else {
      next.current = pendingSeats(next)[0];
    }
    return {
      state: next,
      event: { turn: next.turn, botId: next.botIds[chosen.seat], type: 'deploy', label: chosen.label, actionId: chosen.id }
    };
  }
  // 守夜人选定风暴落点，本轮立即结算。
  next.stormTower = chosen.tower;
  const held = settleRound(next);
  if (next.round >= next.rounds) {
    next.phase = 'finished';
    // 对局结束：没有下一个行动者，current 指向刚结算的守夜人，
    // 保持字段始终是一个合法的席位下标。
    next.current = state.watchman;
    finish(next);
  } else {
    next.round += 1;
    next.watchman = (next.watchman + 1) % next.seats;
    prepareRound(next, stream((next.seed + next.round * 2654435761) >>> 0));
  }
  return {
    state: next,
    event: {
      turn: next.turn,
      botId: next.botIds[state.watchman],
      type: 'storm',
      label: held ? '风暴被挡住' : '风暴击中' + towerOf(chosen.tower).label,
      actionId: chosen.id
    }
  };
}

// 守夜人基准策略。
//
// 守夜人不知道灯在哪，但知道每座候选塔的需求，也知道防守方一共只有
// 2×(人数−1) 盏灯。按防守方的合理分配（优先补需求最高的塔），可以算出
// 哪一座塔「即使他们全力也守不住」——那正是风暴该落的地方。
//
// 这个推理只依赖公开信息，与第几轮无关：早先用「看上一轮结算推断防守方
// 罩了哪」的做法，会让第一轮当守夜人的席位没有历史可用，轮次之间产生
// 系统性偏差（实测某席位失守 261 次、另一席位只有 111 次）。现在两种情形
// 用同一条推理，轮次之间的偏差被消除。
function choose(state) {
  const legal = actions(state);
  if (!legal.length) fail('没有可选动作');
  if (state.phase === 'storm') {
    // 防守方总灯数：每人 2 盏，扣掉守夜人自己。
    const defenders = state.seats - 1;
    let budget = defenders * LAMPS_PER_PLAYER;
    // 按需求从高到低模拟防守方的分配：先给需求最高的塔补够，再补下一座。
    const ranked = legal
      .map(item => ({ item, needed: state.needed[item.tower] || 1 }))
      .sort((a, b) => b.needed - a.needed || a.item.tower - b.item.tower);
    let uncovered = null;
    for (const entry of ranked) {
      if (budget >= entry.needed) budget -= entry.needed;
      else { uncovered = entry.item; break; }
    }
    // 全部候选都守得住时，风暴落在需求最高的那座——总得有一座挨打。
    return (uncovered || ranked[0].item).id;
  }
  const ranked = state.candidates
    .slice()
    .sort((a, b) => (state.needed[b] || 1) - (state.needed[a] || 1) || a - b);
  const primary = ranked[0];
  const secondary = ranked[1] !== undefined ? ranked[1] : primary;
  const split = legal.find(item => item.plan[primary] === 1 && item.plan[secondary] === 1);
  if (split) return split.id;
  const both = legal.find(item => item.plan[primary] === 2);
  if (both) return both.id;
  const one = legal.find(item => item.plan[primary] === 1);
  return (one || legal[0]).id;
}

function observe(state, botId, options = {}) {
  const reveal = Boolean(options.reveal) || Boolean(state.result);
  const self = state.botIds.indexOf(botId);
  const player = state.botIds.map((id, seat) => {
    const row = {
      botId: id,
      score: state.scores[id] || 0,
      isWatchman: seat === state.watchman,
      deployed: state.deployments[seat] !== null,
      // 布防分配是私有的：只有本人看得见自己的。
      lamps: null
    };
    if (reveal || seat === self) {
      const plan = state.deployments[seat];
      row.lamps = plan
        ? plan.map((count, index) => (count ? { tower: index, count } : null)).filter(Boolean)
        : null;
    }
    return row;
  });
  const counts = lampCounts(state);
  return {
    game: state.game,
    rulesVersion: RULES_VERSION,
    turn: state.turn,
    phase: state.phase,
    round: state.round,
    rounds: state.rounds,
    currentBotId: (() => {
      const seat = actorOf(state);
      return seat === null ? null : state.botIds[seat];
    })(),
    watchmanBotId: state.botIds[state.watchman],
    candidates: state.candidates.map(index => ({
      tower: index,
      id: TOWER_NAMES[index].id,
      label: towerOf(index).label,
      labelEn: towerOf(index).labelEn,
      needed: state.needed[index] || 1
    })),
    towers: TOWER_NAMES.map((tower, index) => ({
      index,
      id: tower.id,
      label: tower.label,
      labelEn: tower.labelEn,
      isCandidate: state.candidates.includes(index)
    })),
    lampsAvailable: LAMPS_PER_PLAYER,
    // 各塔实际灯数在结算前是私有的（会泄露他人布防），结算后公开。
    lampCounts: reveal ? counts : null,
    heldTowers: state.lastRound ? state.lastRound.heldTowers : null,
    lastRound: state.lastRound ? clone(state.lastRound) : null,
    players: player,
    result: clone(state.result)
  };
}

module.exports = {
  RULES_VERSION,
  TOWERS,
  MAX_ROUNDS,
  LAMPS_PER_PLAYER,
  CANDIDATE_TOWERS,
  neededCap,
  TOWER_NAMES,
  PLANS,
  create,
  actions,
  apply,
  choose,
  observe
};
