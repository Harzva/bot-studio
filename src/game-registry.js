'use strict';

// Thin game registration layer for the OpenBot host.
//
// A game describes itself in src/game-plugin/games/<gameId>/game.json. This
// module is the single place that answers "which games exist", "how many seats
// does this one take", "what may an observer see" and "which icon/label does
// the platform use". Nothing else in the host should branch on a game name.
//
// It deliberately reads a fixed allowlist of directories (no directory scan, no
// caller-supplied paths) and validates every field before the value is used. A
// malformed descriptor fails loudly instead of silently disappearing.

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 'openbot.game/1';
const GAME_IDS = Object.freeze(['doudizhu', 'mahjong', 'sealed-bid', 'rails', 'tycoon', 'caravan', 'lantern-watch']);
const ICON = /^assets\/game\/icons\/[a-z0-9-]+\.svg$/;
const RULES_VERSION = /^[a-z0-9-]+\/[0-9]+$/;
const TEAMS = Object.freeze(['free-for-all', 'two-sides']);
const MODES = Object.freeze(['private', 'public']);
const SCORE_KIND = Object.freeze(['units', 'points']);

const fail = (gameId, reason) => {
  throw Object.assign(new Error('游戏注册表：' + gameId + '：' + reason), { code: 'GAME_REGISTRY_INVALID', gameId });
};
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 80) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max;
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

function read(gameId, dir) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, gameId, 'game.json'), 'utf8'));
  } catch (error) {
    fail(gameId, error.code === 'ENOENT' ? '缺少 game.json' : '无法读取或解析 game.json');
  }
  if (!plain(raw) || raw.schema !== SCHEMA) fail(gameId, 'schema 不受支持');
  if (raw.gameId !== gameId) fail(gameId, 'gameId 与目录不一致');
  if (!text(raw.name) || !text(raw.nameEn)) fail(gameId, '缺少名称');
  if (!text(raw.summary, 200) || !text(raw.summaryEn, 240)) fail(gameId, '缺少规则摘要');
  if (!ICON.test(String(raw.icon)) || raw.icon !== 'assets/game/icons/' + gameId + '.svg') fail(gameId, '图标路径不在允许范围');
  if (!RULES_VERSION.test(String(raw.rulesVersion)) || !String(raw.rulesVersion).startsWith(gameId + '/')) fail(gameId, '规则版本格式不正确');
  if (!plain(raw.seats) || !int(raw.seats.min, 2, 8) || !int(raw.seats.max, 2, 8) || raw.seats.min > raw.seats.max) fail(gameId, '人数范围不正确');
  if (!TEAMS.includes(raw.teams)) fail(gameId, '阵营类型未知');
  if (!plain(raw.observation) || !MODES.includes(raw.observation.mode) || typeof raw.observation.playerPerspective !== 'boolean') fail(gameId, '观察方式不正确');
  if (!Array.isArray(raw.observation.public) || raw.observation.public.some(item => !text(item, 40))) fail(gameId, '公开字段不正确');
  if (!plain(raw.registration) || !(raw.registration.autoSeats === null || int(raw.registration.autoSeats, 2, 8))) fail(gameId, '默认人数声明不正确');
  if (!text(raw.engine) || !text(raw.entry?.view)) fail(gameId, '缺少引擎或界面入口');
  if (raw.engine !== 'builtin') {
    const engineFile = path.join(dir, gameId, raw.engine);
    if (!/^[a-z0-9-]+\.cjs$/.test(raw.engine) || !fs.existsSync(engineFile)) fail(gameId, '规则内核文件缺失');
  }
  if (!plain(raw.benchmark) || !SCORE_KIND.includes(raw.benchmark.scoreKind) || typeof raw.benchmark.zeroSum !== 'boolean') fail(gameId, '榜单记分声明不正确');
  return Object.freeze({
    id: gameId,
    name: raw.name,
    nameEn: raw.nameEn,
    summary: raw.summary,
    summaryEn: raw.summaryEn,
    icon: raw.icon,
    rulesVersion: raw.rulesVersion,
    rulesDoc: text(raw.rulesDoc) ? raw.rulesDoc : '',
    minSeats: raw.seats.min,
    maxSeats: raw.seats.max,
    teams: raw.teams,
    observation: Object.freeze({ mode: raw.observation.mode, playerPerspective: raw.observation.playerPerspective, public: Object.freeze([...raw.observation.public]) }),
    autoSeats: raw.registration.autoSeats,
    engine: raw.engine,
    entry: raw.entry.view,
    benchmark: Object.freeze({ scoreKind: raw.benchmark.scoreKind, zeroSum: raw.benchmark.zeroSum })
  });
}

function load(dir) {
  const games = GAME_IDS.map(gameId => read(gameId, dir));
  const byId = new Map(games.map(game => [game.id, game]));
  const autoBySeats = new Map();
  for (const game of games) {
    if (game.autoSeats === null) continue;
    if (autoBySeats.has(game.autoSeats)) fail(game.id, '同一人数被两款游戏声明为默认');
    autoBySeats.set(game.autoSeats, game);
  }
  return { games, byId, autoBySeats };
}

function createRegistry({ dir = path.join(__dirname, 'game-plugin', 'games') } = {}) {
  let loaded = null;
  const ensure = () => loaded || (loaded = load(dir));
  const api = {
    list() { return ensure().games; },
    get(gameId) { return typeof gameId === 'string' ? ensure().byId.get(gameId) || null : null; },
    ids() { return ensure().games.map(game => game.id); },
    // A hall may omit gameId only when exactly one registered game declares
    // that seat count as its default. Seat count alone is never a platform
    // rule; it is a declared per-game hint used for backward compatibility.
    bySeats(seats) { return Number.isSafeInteger(seats) ? ensure().autoBySeats.get(seats) || null : null; },
    seatsError(gameId, seats) {
      const game = api.get(gameId) || fail(String(gameId), '未注册的游戏');
      if (!Number.isSafeInteger(seats)) return '牌局人数不正确';
      if (seats < game.minSeats || seats > game.maxSeats) {
        return game.name + '需要 ' + (game.minSeats === game.maxSeats ? game.minSeats : game.minSeats + '–' + game.maxSeats) + ' 个 BOT';
      }
      return '';
    },
    canSeat(gameId, seats) { return api.seatsError(gameId, seats) === ''; },
    // Spectator views may only expose a participant's private projection when
    // the game itself declares that it has one.
    playerPerspective(gameId) {
      const game = api.get(gameId);
      return Boolean(game && game.observation.playerPerspective);
    },
    benchmarkGames() {
      return ensure().games.map(game => ({ id: game.id, name: game.name, nameEn: game.nameEn, icon: game.icon, rulesVersion: game.rulesVersion }));
    }
  };
  return Object.freeze(api);
}

module.exports = { createRegistry, GAME_IDS, SCHEMA, registry: createRegistry() };
