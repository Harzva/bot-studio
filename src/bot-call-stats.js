'use strict';

const path = require('node:path');
const { writeJson, validBotId } = require('./persistence');
const { readPrivateJson, directory, regular, unchanged } = require('./bot-dashboard-host');
const FILE_NAME = 'bot-call-stats.json';
const LIMITS = Object.freeze({ bots: 2048, spaces: 500, bytes: 2 * 1024 * 1024 });
const SOURCES = ['chat', 'task', 'space'];
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
const keys = (value, expected) => plain(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const integer = value => Number.isSafeInteger(value) && value >= 0;
const clone = value => JSON.parse(JSON.stringify(value));

function counters(value) {
  if (!keys(value, ['total', ...SOURCES]) || Object.values(value).some(n => !integer(n)) ||
      !Number.isSafeInteger(value.chat + value.task + value.space) || value.total !== value.chat + value.task + value.space) throw new Error('invalid counters');
  return { total: value.total, chat: value.chat, task: value.task, space: value.space };
}
function normalize(input) {
  if (!keys(input, ['schema', 'since', 'bots', 'spaces', 'incomplete']) || input.schema !== 1 || !integer(input.since) ||
      typeof input.incomplete !== 'boolean' || !plain(input.bots) || !plain(input.spaces) ||
      Object.keys(input.bots).length > LIMITS.bots || Object.keys(input.spaces).length > LIMITS.spaces) throw new Error('invalid call statistics');
  const result = { schema: 1, since: input.since, bots: {}, spaces: {}, incomplete: input.incomplete };
  for (const [id, value] of Object.entries(input.bots)) {
    if (!validBotId(id)) throw new Error('invalid Bot identity');
    result.bots[id] = counters(value);
  }
  const totals = new Map();
  for (const [spaceId, values] of Object.entries(input.spaces)) {
    if (!validBotId(spaceId) || !plain(values) || Object.keys(values).length > LIMITS.bots) throw new Error('invalid space');
    result.spaces[spaceId] = {};
    for (const [botId, value] of Object.entries(values)) {
      if (!validBotId(botId) || !Object.hasOwn(result.bots, botId)) throw new Error('invalid space Bot');
      const row = counters(value);
      if (row.total !== row.space || row.chat !== 0 || row.task !== 0) throw new Error('invalid scoped counters');
      result.spaces[spaceId][botId] = row;
      const total = (totals.get(botId) || 0) + row.total;
      if (!Number.isSafeInteger(total) || total > result.bots[botId].space) throw new Error('space counters exceed Bot counters');
      totals.set(botId, total);
    }
  }
  return result;
}
const emptyCounters = () => ({ total: 0, chat: 0, task: 0, space: 0 });

class BotCallStats {
  constructor({ dir, persist = writeJson, now = Date.now } = {}) {
    this.dir = dir;
    this.file = typeof dir === 'string' && path.isAbsolute(dir) ? path.join(dir, FILE_NAME) : null;
    this.persist = persist; this.now = now; this.warning = ''; this.incomplete = false;
  }
  _read() {
    if (!this.file) throw new Error('invalid storage directory');
    const root = directory(this.dir, false), main = root ? regular(this.file) : null, backup = root ? regular(this.file + '.bak') : null;
    if (!main) {
      if (backup) throw new Error('main statistics missing with a backup');
      if (!unchanged(root, directory(this.dir, false)) || root && (regular(this.file) || regular(this.file + '.bak'))) throw new Error('statistics changed while reading');
      return { document: null, root, main, backup };
    }
    const document = normalize(readPrivateJson(this.file, LIMITS.bytes));
    if (!unchanged(root, directory(this.dir, false)) || !unchanged(main, regular(this.file)) || !unchanged(backup, regular(this.file + '.bak'))) throw new Error('statistics changed while reading');
    return { document, root, main, backup };
  }
  snapshot() {
    try {
      const { document } = this._read();
      const status = this.warning || document && document.incomplete ? 'unavailable' : document ? 'recorded' : 'not-started';
      return { status, since: document ? document.since : null, bots: document ? clone(document.bots) : {},
        spaces: document ? clone(document.spaces) : {}, warning: this.warning || (document && document.incomplete ? '调用记录曾保存失败，统计覆盖不完整。' : '') };
    } catch (_) {
      return { status: 'unavailable', since: null, bots: {}, spaces: {}, warning: '调用统计暂不可安全读取；没有恢复旧备份或将未知历史当作零。' };
    }
  }
  record(botId, source, options = {}) {
    try {
      if (!validBotId(botId) || !SOURCES.includes(source) || !plain(options) ||
          Object.keys(options).some(key => key !== 'spaceId') ||
          (source === 'space' ? !validBotId(options.spaceId) : options.spaceId !== undefined) ||
          typeof this.persist !== 'function' || typeof this.now !== 'function') throw new Error('invalid call');
      const saved = this._read(), at = this.now();
      if (!integer(at)) throw new Error('invalid timestamp');
      const next = saved.document ? clone(saved.document) : { schema: 1, since: at, bots: {}, spaces: {}, incomplete: false };
      next.incomplete = next.incomplete || this.incomplete;
      if (!Object.hasOwn(next.bots, botId)) next.bots[botId] = emptyCounters();
      next.bots[botId].total++; next.bots[botId][source]++;
      if (source === 'space') {
        if (!Object.hasOwn(next.spaces, options.spaceId)) next.spaces[options.spaceId] = {};
        if (!Object.hasOwn(next.spaces[options.spaceId], botId)) next.spaces[options.spaceId][botId] = emptyCounters();
        next.spaces[options.spaceId][botId].total++; next.spaces[options.spaceId][botId].space++;
      }
      const normalized = normalize(next);
      // Match the real atomic writer's pretty JSON envelope, not a smaller
      // compact representation which might pass and then be unreadable.
      if (Buffer.byteLength(JSON.stringify(normalized, null, 2) + '\n') > LIMITS.bytes) throw new Error('statistics limit');
      if (!unchanged(saved.root, directory(this.dir, false)) || !unchanged(saved.main, saved.root ? regular(this.file) : null) ||
          !unchanged(saved.backup, saved.root ? regular(this.file + '.bak') : null)) throw new Error('statistics changed before writing');
      this.persist(this.file, normalized);
      // A writer that returned without persisting is not counted as success.
      const confirmed = this._read().document;
      if (!confirmed || JSON.stringify(confirmed) !== JSON.stringify(normalized)) throw new Error('unconfirmed statistics write');
      return true;
    } catch (_) {
      this.incomplete = true;
      this.warning = '本次调用统计未确认保存，真实工作继续；次数暂显示未知，不自动重试调用。';
      return false;
    }
  }
}

module.exports = { BotCallStats, FILE_NAME, LIMITS, normalizeCallStats: normalize };
