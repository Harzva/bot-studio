'use strict';

// Per-Bot pinned shortcuts (files, links and registered features). The Bot object
// is the state owner: pinnedShortcuts + pinnedShortcutsRevision. This module
// never reads file contents and never executes a pinned reference inside the
// renderer; opening is delegated to the main-process adapters injected by the
// host. Files enter through the native picker or a host-verified delivery.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validBotId } = require('./persistence');

const MAX_ITEMS = 40;
const MAX_LABEL = 80;
const MAX_TARGET = 4096;
const MAX_ID = 100;
const CONTROL = /[\u0000-\u001f\u007f]/;
const FEATURE_ID = /^[a-z][a-z0-9-]{0,79}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });
const newId = () => 'sc_' + crypto.randomUUID();
const revisionOf = (bot) => (bot && Number.isInteger(bot.pinnedShortcutsRevision) && bot.pinnedShortcutsRevision >= 0 ? bot.pinnedShortcutsRevision : 0);
const fingerprintOf = (bot) => (bot && typeof bot.id === 'string' ? bot.id + '\u0000' + String(bot.createdAt) : '');
const fitLabel = (value) => { const label = String(value || '').trim(); return label.length > MAX_LABEL ? label.slice(0, MAX_LABEL) : label; };
function normalizeLabel(value) {
  if (typeof value !== 'string' || CONTROL.test(value)) throw fail('BOT_SHORTCUTS_INVALID', '快捷方式名称需为 1 到 80 个字符');
  const label = value.trim();
  if (!label || label.length > MAX_LABEL) throw fail('BOT_SHORTCUTS_INVALID', '快捷方式名称需为 1 到 80 个字符');
  return label;
}

const normalizeId = (value) => {
  if (typeof value !== 'string' || !value || value.length > MAX_ID || CONTROL.test(value)) throw fail('BOT_SHORTCUTS_INVALID', '快捷方式标识无效');
  return value;
};

function normalizeUrl(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_TARGET || CONTROL.test(value)) throw fail('BOT_SHORTCUTS_URL_INVALID', '网址无效，仅支持 http/https 链接');
  let parsed;
  try { parsed = new URL(value); } catch (_) { throw fail('BOT_SHORTCUTS_URL_INVALID', '网址无效，仅支持 http/https 链接'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw fail('BOT_SHORTCUTS_URL_INVALID', '网址仅支持 http/https 协议');
  if (parsed.username || parsed.password) throw fail('BOT_SHORTCUTS_URL_INVALID', '网址不能包含用户名或密码');
  if (!parsed.hostname) throw fail('BOT_SHORTCUTS_URL_INVALID', '网址缺少主机名');
  if (parsed.href.length > MAX_TARGET) throw fail('BOT_SHORTCUTS_URL_INVALID', '网址过长');
  return parsed.href;
}

function normalizePath(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_TARGET || CONTROL.test(value)) throw fail('BOT_SHORTCUTS_FILE_INVALID', '文件路径无效');
  if (!path.isAbsolute(value)) throw fail('BOT_SHORTCUTS_FILE_INVALID', '只能添加绝对路径的本地文件');
  return path.resolve(value);
}

function normalizeRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const { id, kind, label, target, createdAt } = record;
  if (typeof id !== 'string' || !id || id.length > MAX_ID || CONTROL.test(id)) return null;
  if (kind !== 'file' && kind !== 'url' && kind !== 'feature') return null;
  if (typeof label !== 'string' || !label || label.length > MAX_LABEL || CONTROL.test(label)) return null;
  if (typeof target !== 'string' || !target || target.length > MAX_TARGET || CONTROL.test(target)) return null;
  if (!Number.isFinite(createdAt)) return null;
  if (kind === 'feature') {
    const { featureScope } = record;
    if (!FEATURE_ID.test(target) || typeof featureScope !== 'string' || !featureScope || featureScope.length > MAX_ID || CONTROL.test(featureScope)) return null;
    return { id, kind, label, target, featureScope, createdAt };
  }
  return { id, kind, label, target, createdAt };
}

const readItems = (bot) => (bot && Array.isArray(bot.pinnedShortcuts) ? bot.pinnedShortcuts : []).map(normalizeRecord).filter(Boolean);
const keyOf = (kind, target) => kind + '\u0000' + (kind === 'file' ? path.resolve(target) : target);

function createBotShortcuts(options = {}) {
  const { getState, commitState, pickFiles, openFile, openUrl, assertAllowed } = options || {};
  if ([getState, commitState, pickFiles, openFile, openUrl, assertAllowed].some((fn) => typeof fn !== 'function')) {
    throw fail('HOST_REQUIRED', '快捷方式需要宿主状态、原生文件选择与打开适配器');
  }
  const statFile = typeof options.statFile === 'function' ? options.statFile : (target) => fs.promises.stat(target);
  const listFeatures = typeof options.listFeatures === 'function' ? options.listFeatures : () => [];
  const getFeatureScope = typeof options.getFeatureScope === 'function' ? options.getFeatureScope : () => 'personal';
  const queues = new Map();
  const stateOf = () => {
    const state = getState();
    if (!state || !Array.isArray(state.bots)) throw fail('BOT_SHORTCUTS_INVALID', '无法读取 Bot 目录');
    return state;
  };
  const botOf = (state, botId) => {
    const bot = state.bots.find((item) => item && item.id === botId);
    if (!bot) throw fail('BOT_SHORTCUTS_NOT_FOUND', '找不到这个 Bot');
    return bot;
  };
  const allowed = async (botId) => {
    const result = assertAllowed(botId);
    const value = result && typeof result.then === 'function' ? await result : result;
    if (value === false) throw fail('BOT_SHORTCUTS_FORBIDDEN', '没有权限访问这个 Bot 的快捷方式');
  };
  const scopeOf = (botId) => {
    const scope = getFeatureScope(botId);
    return typeof scope === 'string' && scope.length > 0 && scope.length <= MAX_ID && !CONTROL.test(scope) ? scope : null;
  };
  const visibleInScope = (item, scope) => item.kind !== 'feature' || item.featureScope === scope;
  const publicItems = (items, botId) => items.filter(item => visibleInScope(item, scopeOf(botId))).map(item => ({ ...item }));
  const featureCatalog = async (botId, scope) => {
    if (!scope) return [];
    const result = await listFeatures(botId);
    await allowed(botId);
    if (scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
    const features = new Map();
    if (Array.isArray(result)) for (const item of result.slice(0, MAX_ITEMS)) {
      if (!item || typeof item.id !== 'string' || !FEATURE_ID.test(item.id) || features.has(item.id)) continue;
      try { features.set(item.id, { id: item.id, label: normalizeLabel(item.label) }); } catch (_) {}
    }
    return [...features.values()];
  };
  const requireFeature = async (botId, scope, featureId) => {
    const feature = (await featureCatalog(botId, scope)).find(item => item.id === featureId);
    if (!feature) throw fail('BOT_SHORTCUTS_FEATURE_UNAVAILABLE', '此 Bot 当前无法使用这个功能');
    return feature;
  };
  const mutationTarget = (input) => {
    if (!input || typeof input !== 'object') throw fail('BOT_SHORTCUTS_INVALID', '快捷方式参数不完整');
    const { botId, expectedRevision } = input;
    if (!validBotId(botId)) throw fail('BOT_SHORTCUTS_INVALID', 'Bot 标识无效');
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw fail('BOT_SHORTCUTS_INVALID', '请先读取快捷方式版本');
    return { botId, expectedRevision };
  };
  const mutate = (botId, operation) => {
    const previous = queues.get(botId) || Promise.resolve();
    const work = previous.catch(() => {}).then(operation);
    const tail = work.catch(() => {});
    queues.set(botId, tail);
    tail.then(() => { if (queues.get(botId) === tail) queues.delete(botId); });
    return work;
  };
  const commit = (botId, expectedRevision, fingerprint, build) => {
    const state = stateOf();
    const bot = state.bots.find((item) => item && item.id === botId);
    if (!bot) {
      throw fingerprint
        ? fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已不存在或已被重建，未保存快捷方式')
        : fail('BOT_SHORTCUTS_NOT_FOUND', '找不到这个 Bot');
    }
    if (fingerprint && fingerprintOf(bot) !== fingerprint) throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已不存在或已被重建，未保存快捷方式');
    if (revisionOf(bot) !== expectedRevision) throw fail('STALE_REVISION', '快捷方式版本已变化，请重新读取后再试');
    const nextItems = build(readItems(bot), bot);
    if (nextItems.length > MAX_ITEMS) throw fail('BOT_SHORTCUTS_LIMIT', '每个 Bot 最多 40 个快捷方式');
    const nextBot = { ...bot, pinnedShortcuts: nextItems, pinnedShortcutsRevision: expectedRevision + 1 };
    const next = { ...state, bots: state.bots.map((item) => (item === bot ? nextBot : item)) };
    let result;
    try { result = commitState(next); } catch (_) { throw fail('BOT_SHORTCUTS_SAVE_FAILED', '快捷方式未保存，请重试'); }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw fail('HOST_REQUIRED', '宿主存储必须同步完成');
    }
    if (!result || result.ok !== true) {
      const code = result && typeof result.code === 'string' && result.code ? result.code : 'BOT_SHORTCUTS_SAVE_FAILED';
      const message = result && typeof result.message === 'string' && result.message ? result.message : '快捷方式未保存，请重试';
      throw fail(code, message);
    }
    return { ok: true, botId, revision: expectedRevision + 1, items: publicItems(nextItems, botId) };
  };
  const prepare = async (botId, expectedRevision) => {
    await allowed(botId);
    const bot = botOf(stateOf(), botId);
    if (revisionOf(bot) !== expectedRevision) throw fail('STALE_REVISION', '快捷方式版本已变化，请重新读取后再试');
    return fingerprintOf(bot);
  };
  const runAdapter = async (fn, arg, message) => {
    try {
      const result = await fn(arg);
      if (result === false || (result && result.ok === false)) throw fail(result.code || 'BOT_SHORTCUTS_OPEN_FAILED', result.message || message);
    } catch (error) {
      if (error && error.code) throw error;
      throw fail('BOT_SHORTCUTS_OPEN_FAILED', message);
    }
  };

  return {
    async list(input = {}) {
      if (!input || typeof input !== 'object' || !validBotId(input.botId)) throw fail('BOT_SHORTCUTS_INVALID', 'Bot 标识无效');
      const botId = input.botId;
      const scope = scopeOf(botId);
      await allowed(botId);
      const fingerprint = fingerprintOf(botOf(stateOf(), botId));
      const features = await featureCatalog(botId, scope);
      const bot = botOf(stateOf(), botId);
      if (fingerprintOf(bot) !== fingerprint) throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已被重建');
      if (scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
      return { ok: true, botId, revision: revisionOf(bot), items: publicItems(readItems(bot), botId), features };
    },
    async addFiles(input = {}) {
      const { botId, expectedRevision } = mutationTarget(input);
      if (input.path !== undefined || input.paths !== undefined || input.filePath !== undefined) throw fail('BOT_SHORTCUTS_INVALID', '文件只能通过原生选择器添加');
      await allowed(botId);
      let bot = botOf(stateOf(), botId);
      if (revisionOf(bot) !== expectedRevision) throw fail('STALE_REVISION', '快捷方式版本已变化，请重新读取后再试');
      const fingerprint = fingerprintOf(bot);
      let picked;
      try { picked = await pickFiles(); } catch (_) { throw fail('BOT_SHORTCUTS_PICK_FAILED', '无法打开文件选择器'); }
      await allowed(botId);
      try { bot = botOf(stateOf(), botId); } catch (_) { throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已不存在或已被重建，未添加文件'); }
      if (fingerprintOf(bot) !== fingerprint) throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已不存在或已被重建，未添加文件');
      if (picked === null || picked === undefined || (Array.isArray(picked) && picked.length === 0)) {
        return { ok: true, botId, revision: revisionOf(bot), items: publicItems(readItems(bot), botId), canceled: true };
      }
      if (revisionOf(bot) !== expectedRevision) throw fail('STALE_REVISION', '快捷方式版本已变化，请重新读取后再试');
      if (!Array.isArray(picked)) throw fail('BOT_SHORTCUTS_FILE_INVALID', '文件选择结果无效');
      const files = picked.map(normalizePath);
      for (const file of files) {
        let stat;
        try { stat = await statFile(file); } catch (error) {
          if (error && error.code === 'ENOENT') throw fail('BOT_SHORTCUTS_FILE_MISSING', '文件不存在或无法读取：' + path.basename(file));
          throw fail('BOT_SHORTCUTS_FILE_INVALID', '无法读取文件：' + path.basename(file));
        }
        if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) throw fail('BOT_SHORTCUTS_FILE_INVALID', '只能添加普通文件：' + path.basename(file));
      }
      await allowed(botId);
      return mutate(botId, async () => {
        await allowed(botId);
        return commit(botId, expectedRevision, fingerprint, (current) => {
          const seen = new Set(current.map((item) => keyOf(item.kind, item.target)));
          const additions = files.map((file) => {
            const key = keyOf('file', file);
            if (seen.has(key)) throw fail('BOT_SHORTCUTS_DUPLICATE', '该文件已在快捷方式中：' + path.basename(file));
            seen.add(key);
            return { id: newId(), kind: 'file', label: fitLabel(path.basename(file)) || '文件', target: file, createdAt: Date.now() };
          });
          if (current.length + additions.length > MAX_ITEMS) throw fail('BOT_SHORTCUTS_LIMIT', '每个 Bot 最多 40 个快捷方式');
          return [...current, ...additions];
        });
      });
    },
    async addUrl(input = {}) {
      const { botId, expectedRevision } = mutationTarget(input);
      const url = normalizeUrl(input.url);
      const label = input.label === undefined || input.label === null ? fitLabel(new URL(url).hostname || url) || '网页' : normalizeLabel(input.label);
      const fingerprint = await prepare(botId, expectedRevision);
      return mutate(botId, async () => {
        await allowed(botId);
        return commit(botId, expectedRevision, fingerprint, (current) => {
          if (current.some((item) => item.kind === 'url' && item.target === url)) throw fail('BOT_SHORTCUTS_DUPLICATE', '该网址已在快捷方式中');
          if (current.length >= MAX_ITEMS) throw fail('BOT_SHORTCUTS_LIMIT', '每个 Bot 最多 40 个快捷方式');
          return [...current, { id: newId(), kind: 'url', label, target: url, createdAt: Date.now() }];
        });
      });
    },
    async addFeature(input = {}) {
      const { botId, expectedRevision } = mutationTarget(input);
      const { featureId, featureScope } = input;
      if (typeof featureId !== 'string' || !FEATURE_ID.test(featureId) ||
          Object.keys(input).some(key => !['botId', 'expectedRevision', 'featureId', 'featureScope', 'label'].includes(key))) {
        throw fail('BOT_SHORTCUTS_INVALID', '只能固定宿主注册的功能');
      }
      const scope = scopeOf(botId);
      if (featureScope !== undefined && featureScope !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
      const label = input.label == null ? null : normalizeLabel(input.label);
      const fingerprint = await prepare(botId, expectedRevision);
      return mutate(botId, async () => {
        await allowed(botId);
        if (scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
        const feature = await requireFeature(botId, scope, featureId);
        return commit(botId, expectedRevision, fingerprint, (current) => {
          if (scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
          if (current.some(item => item.kind === 'feature' && item.target === featureId && item.featureScope === scope)) {
            throw fail('BOT_SHORTCUTS_DUPLICATE', '这个功能已固定');
          }
          return [...current, { id: newId(), kind: 'feature', label: label || feature.label,
            target: featureId, featureScope: scope, createdAt: Date.now() }];
        });
      });
    },
    async pinDelivery(input, resolve) {
      const { botId, expectedRevision } = mutationTarget(input);
      const fingerprint = await prepare(botId, expectedRevision);
      return mutate(botId, async () => {
        await allowed(botId);
        // Resolve against current host state in the commit lane. A renderer
        // cannot submit a path and the caller revalidates the saved receipt.
        const file = normalizePath(resolve());
        return commit(botId, expectedRevision, fingerprint, current => {
          if (current.some(item => item.kind === 'file' && item.target === file)) return current;
          return [...current, { id:newId(), kind:'file', label:fitLabel(path.basename(file)) || '文件', target:file, createdAt:Date.now() }];
        });
      });
    },
    async rename(input = {}) {
      const { botId, expectedRevision } = mutationTarget(input);
      const id = normalizeId(input.id);
      const label = normalizeLabel(input.label);
      const scope = scopeOf(botId);
      const fingerprint = await prepare(botId, expectedRevision);
      return mutate(botId, async () => {
        await allowed(botId);
        return commit(botId, expectedRevision, fingerprint, (current) => {
          const index = current.findIndex(item => item.id === id && visibleInScope(item, scope));
          if (index < 0) throw fail('BOT_SHORTCUTS_NOT_FOUND', '找不到这个快捷方式');
          if (current[index].kind === 'feature' && scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
          const next = current.slice();
          next[index] = { ...next[index], label };
          return next;
        });
      });
    },
    async move(input = {}) {
      const { botId, expectedRevision } = mutationTarget(input);
      const id = normalizeId(input.id);
      const direction = input.direction;
      if (direction !== -1 && direction !== 1) throw fail('BOT_SHORTCUTS_INVALID', '移动方向无效');
      const scope = scopeOf(botId);
      const fingerprint = await prepare(botId, expectedRevision);
      return mutate(botId, async () => {
        await allowed(botId);
        return commit(botId, expectedRevision, fingerprint, current => {
          if (scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
          const visible = current.flatMap((item, index) => visibleInScope(item, scope) ? [index] : []);
          const index = visible.findIndex(position => current[position].id === id);
          if (index < 0) throw fail('BOT_SHORTCUTS_NOT_FOUND', '找不到这个快捷方式');
          const from = visible[index], to = visible[index + direction];
          if (to === undefined) throw fail('BOT_SHORTCUTS_INVALID', '快捷方式已在列表边缘');
          const next = current.slice();
          [next[from], next[to]] = [next[to], next[from]];
          return next;
        });
      });
    },
    async remove(input = {}) {
      const { botId, expectedRevision } = mutationTarget(input);
      const id = normalizeId(input.id);
      const scope = scopeOf(botId);
      const fingerprint = await prepare(botId, expectedRevision);
      return mutate(botId, async () => {
        await allowed(botId);
        return commit(botId, expectedRevision, fingerprint, (current) => {
          const item = current.find(row => row.id === id && visibleInScope(row, scope));
          if (!item) throw fail('BOT_SHORTCUTS_NOT_FOUND', '找不到这个快捷方式');
          if (item.kind === 'feature' && scopeOf(botId) !== scope) throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间已切换');
          return current.filter((item) => item.id !== id);
        });
      });
    },
    async open(input = {}) {
      if (!input || typeof input !== 'object' || !validBotId(input.botId)) throw fail('BOT_SHORTCUTS_INVALID', 'Bot 标识无效');
      const botId = input.botId;
      const id = normalizeId(input.id);
      const scope = scopeOf(botId);
      await allowed(botId);
      const bot = botOf(stateOf(), botId);
      const fingerprint = fingerprintOf(bot);
      const record = readItems(bot).find(item => item.id === id && visibleInScope(item, scope));
      if (!record) throw fail('BOT_SHORTCUTS_NOT_FOUND', '找不到这个快捷方式');
      const revalidate = async () => {
        await allowed(botId);
        const current = botOf(stateOf(), botId);
        const latest = readItems(current).find(item => item.id === id);
        if (fingerprintOf(current) !== fingerprint || !latest || latest.kind !== record.kind || latest.target !== record.target ||
            (latest.kind === 'feature' && (scopeOf(botId) !== scope || latest.featureScope !== scope)))
          throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标或快捷方式已变化，未打开');
      };
      if (record.kind === 'feature') {
        await requireFeature(botId, scope, record.target);
        await revalidate();
        const current = botOf(stateOf(), botId);
        if (scopeOf(botId) !== scope || fingerprintOf(current) !== fingerprint ||
            !readItems(current).some(item => item.id === id && item.kind === 'feature' && item.target === record.target && item.featureScope === scope)) {
          throw fail('BOT_SHORTCUTS_SCOPE_CHANGED', '工作空间或快捷方式已变化，未打开');
        }
        return { ok: true, botId, id, kind: 'feature', featureId: record.target,
          revision: revisionOf(current), items: publicItems(readItems(current), botId) };
      }
      if (record.kind === 'url') {
        await revalidate();
        await runAdapter(openUrl, normalizeUrl(record.target), '无法打开这个网址');
      } else {
        const file = normalizePath(record.target);
        let stat;
        try { stat = await statFile(file); } catch (error) {
          if (error && error.code === 'ENOENT') throw fail('BOT_SHORTCUTS_FILE_MISSING', '文件不存在或已被移动：' + record.label);
          throw fail('BOT_SHORTCUTS_FILE_INVALID', '无法读取文件状态：' + record.label);
        }
        if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) throw fail('BOT_SHORTCUTS_FILE_INVALID', '目标不是普通文件：' + record.label);
        // The main-process adapter decides how to open regular files; HTML
        // files are routed to the default browser there, never executed here.
        await revalidate();
        await runAdapter(openFile, file, '无法打开这个文件');
      }
      await allowed(botId);
      let after;
      try { after = botOf(stateOf(), botId); } catch (_) { throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已不存在，无法确认打开结果'); }
      if (fingerprintOf(after) !== fingerprint) throw fail('BOT_SHORTCUTS_BOT_CHANGED', '目标 Bot 已被重建，无法确认打开结果');
      return { ok: true, botId, id, kind: record.kind, target: record.target, opened: true, revision: revisionOf(after), items: publicItems(readItems(after), botId) };
    },
  };
}

// Renderer snapshots may carry stale or injected pinned fields. Normal saves
// always preserve the host's current pinned fields for existing Bots and
// strip injected entries from Bots the host has not seen yet.
function protectPinnedShortcuts(incoming, current) {
  if (!incoming || typeof incoming !== 'object' || !Array.isArray(incoming.bots)) return incoming;
  const currentBots = current && Array.isArray(current.bots) ? current.bots : [];
  const byId = new Map();
  for (const bot of currentBots) {
    if (bot && typeof bot.id === 'string') byId.set(bot.id, bot);
  }
  const bots = incoming.bots.map((bot) => {
    if (!bot || typeof bot !== 'object') return bot;
    const copy = { ...bot };
    const source = byId.get(bot.id);
    if (source) {
      copy.pinnedShortcuts = Array.isArray(source.pinnedShortcuts)
        ? source.pinnedShortcuts.filter((item) => item && typeof item === 'object').map((item) => ({ ...item }))
        : [];
      copy.pinnedShortcutsRevision = revisionOf(source);
    } else {
      copy.pinnedShortcuts = [];
      copy.pinnedShortcutsRevision = 0;
    }
    return copy;
  });
  return { ...incoming, bots };
}

module.exports = { createBotShortcuts, protectPinnedShortcuts };
