/**
 * 数据持久化：机器人数据 + 每个 bot 的虚拟空间目录
 *
 *   <userData>/bots.json                  机器人 / 共享空间 / 界面状态
 *   <userData>/spaces/<botId>/files/      该 bot 的私有文件（真实落盘）
 *
 * 写盘用 tmp + rename，避免写到一半崩溃把数据写坏。
 */
'use strict';

const { normalizeRoleLabels } = require('./bot-role-labels');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson, validBotId } = require('./persistence');
const { normalize: normalizeBoardCanvas } = require('./board-layout');
const botScope = require('./bot-scope');
const { SIDEBAR_VIEWS, normalizeSidebarPreferences } = require('./sidebar-preferences');
const { normalizePersonalMemory, preparePersonalMemoryForSave, acknowledgePersonalMemoryCommit } = require('./personal-memory');

const { pruneMarketInstalled } = require('./market-installed');
const VERSION = 3;

function safeName(name) {
  const s = String(name || 'file').replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_').trim();
  return (!s || s === '.' || s === '..' ? 'file' : s).slice(0, 120);
}

class Store {
  constructor(dir, { onRemovedBots } = {}) {
    if (onRemovedBots !== undefined && typeof onRemovedBots !== 'function') {
      throw new TypeError('onRemovedBots must be a synchronous function.');
    }
    this.dir = dir;
    this.file = path.join(dir, 'bots.json');
    this.spacesDir = path.join(dir, 'spaces');
    this.onRemovedBots = onRemovedBots;
  }

  _readCurrentDocument() {
    // A backup may predate a revision or deletion. It is recovery evidence,
    // never authority for live memory or an automatic rewrite of bots.json.
    try {
      let text;
      try { text = fs.readFileSync(this.file, 'utf8'); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try { fs.lstatSync(this.file + '.bak'); }
        catch (backupError) { if (backupError.code === 'ENOENT') return null; throw backupError; }
        throw new Error('The primary document is missing while a backup exists.');
      }
      const value = JSON.parse(text);
      if (!value || !Array.isArray(value.bots)) throw new Error('Invalid primary document.');
      for (const bot of value.bots) {
        if (bot?.memory?._personal) normalizePersonalMemory(bot.memory, bot.id);
      }
      this.lastError = ''; this.lastErrorCode = '';
      return value;
    } catch (_) {
      this.lastError = 'bots.json 无法安全核验；记忆读写已暂停。请由拥有者检查主文件与备份，原文件均保留。';
      this.lastErrorCode = 'MEMORY_RECOVERY_REQUIRED';
      throw Object.assign(new Error(this.lastError), { code: this.lastErrorCode });
    }
  }

  assertMemoryAvailable() { this._readCurrentDocument(); return true; }

  load() {
    const value = this._readCurrentDocument();
    if (!value) return null;
    value.bots = value.bots.map(bot => ({ ...bot, supervisionEnabled: bot.supervisionEnabled === true,
      ...(bot.memory?._personal ? { memory: normalizePersonalMemory(bot.memory, bot.id) } : {}) }));
    value.marketInstalled = pruneMarketInstalled(value.marketInstalled, value.bots);
    const defaults = normalizeSidebarPreferences();
    const sidebarPrefs = {};
    if (Object.hasOwn(value, 'sidebarViews')) {
      try {
        sidebarPrefs.sidebarViews = normalizeSidebarPreferences({ sidebarViews: value.sidebarViews }, { partial: true }).sidebarViews;
      } catch (_) {
        if (Array.isArray(value.sidebarViews)) {
          const filtered = SIDEBAR_VIEWS.filter(view => value.sidebarViews.includes(view));
          sidebarPrefs.sidebarViews = filtered.length ? filtered : (value.sidebarViews.includes('files') ? ['bots'] : [...defaults.sidebarViews]);
        } else {
          sidebarPrefs.sidebarViews = [...defaults.sidebarViews];
        }
      }
    }
    for (const key of ['sidebarSwitchStyle', 'sidebarNavigationMode', 'workspacePerspectiveExperiment']) {
      if (Object.hasOwn(value, key)) {
        try {
          sidebarPrefs[key] = normalizeSidebarPreferences({ [key]: value[key] }, { partial: true })[key];
        } catch (_) {
          sidebarPrefs[key] = defaults[key];
        }
      }
    }
    return { ...defaults, ...value, ...sidebarPrefs };
  }

  save(state) {
    if (!state || !Array.isArray(state.bots)) {
      return { ok: false, message: '数据结构不对' };
    }
    let payload;
    let writeAttempted = false;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const disk = this._readCurrentDocument();
      const previous = new Map((disk?.bots || []).map(bot => [bot.id, bot]));
      const preparedBots = state.bots.map(bot => {
        if (!bot) return bot;
        const memory = preparePersonalMemoryForSave(bot.memory, previous.get(bot.id)?.memory, bot.id);
        return { ...bot, ...(memory !== undefined ? { memory } : {}) };
      });
      payload = {
        version: VERSION,
        savedAt: Date.now(),
        agentWorkspaceRevision: Number.isSafeInteger(state.agentWorkspaceRevision) && state.agentWorkspaceRevision >= 0 ? state.agentWorkspaceRevision : 0,
        ownerSettingsRevision: Number.isSafeInteger(state.ownerSettingsRevision) && state.ownerSettingsRevision >= 0 ? state.ownerSettingsRevision : 0,
        settingsPreferencesRevision: Number.isSafeInteger(state.settingsPreferencesRevision) && state.settingsPreferencesRevision >= 0 ? state.settingsPreferencesRevision : 0,
        marketInstalled: pruneMarketInstalled(state.marketInstalled, state.bots),
        bots: preparedBots.map(bot => bot ? { ...bot, ...(Object.hasOwn(bot,'tags') ? {tags:botScope.normalizeTags(bot.tags)} : {}), ...(Object.hasOwn(bot,'roleLabelOverrides') ? {roleLabelOverrides:normalizeRoleLabels(bot.roleLabelOverrides)} : {}) } : bot),
        activeId: state.activeId || null,
        primaryBotId: state.bots.some(b => b.id === state.primaryBotId) ? state.primaryBotId : (state.bots[0] && state.bots[0].id) || null,
        botMode: botScope.mode(state),
        activeSpaceId: validBotId(state.activeSpaceId) ? state.activeSpaceId : '',
        orgMinimal: botScope.mode(state) === 'jarvis',
        orgPreviousActiveId: state.bots.some(bot => bot.id === state.orgPreviousActiveId) ? state.orgPreviousActiveId : null,
        hiddenBotIds: botScope.normalizeHiddenBotIds(state),
        showProgress: state.showProgress !== false,
        showBotInteractions: state.showBotInteractions !== false,
        showToolDetails: state.showToolDetails === true,
        developerMode: state.developerMode === true,
        chatHistorySide: state.chatHistorySide === 'right' ? 'right' : 'left',
        companionMode: ['quiet','natural','lively'].includes(state.companionMode) ? state.companionMode : 'natural',
        configOpen: state.configOpen !== false,
        view: ['chat','space','board'].includes(state.view) ? state.view : 'chat',
        boardLayout: state.boardLayout === 'stack' ? 'stack' : 'grid',
        botRoleLabels: normalizeRoleLabels(state.botRoleLabels),
        ...normalizeSidebarPreferences(state),
        boardDrafts: Object.fromEntries(state.bots.filter(b => b && state.boardDrafts && Object.hasOwn(state.boardDrafts,b.id) && typeof state.boardDrafts[b.id] === 'string').map(b => [b.id,state.boardDrafts[b.id]])),
        boardCanvas: normalizeBoardCanvas(state.boardCanvas,state.bots.filter(Boolean).map(b=>b.id)),
        shared: state.shared || { files: [], skills: [] }
      };
      if (state.bots.some((b) => !b || !validBotId(b.id))) throw new Error('机器人 ID 无效');
      const nextIds = new Set(state.bots.map((b) => b.id));
      if (nextIds.size !== state.bots.length) throw new Error('机器人 ID 重复');
      if (this.onRemovedBots) {
        const removed = (disk?.bots || []).filter(bot => !nextIds.has(bot.id));
        if (removed.length) {
          const result = this.onRemovedBots(removed);
          if (typeof result?.then === 'function') {
            Promise.resolve(result).catch(() => {});
            throw new TypeError('onRemovedBots must complete before saving.');
          }
        }
      }
      writeAttempted = true;
      writeJson(this.file, payload);
      state.bots.forEach((bot, index) => { if (Object.hasOwn(payload.bots[index], 'memory')) { acknowledgePersonalMemoryCommit(payload.bots[index].memory); bot.memory = payload.bots[index].memory; } });
      return { ok: true, path: this.file };
    } catch (e) {
      // Only an exact readback of this attempted payload proves commit.
      if (writeAttempted && payload) {
        try {
          if (JSON.stringify(JSON.parse(fs.readFileSync(this.file, 'utf8'))) === JSON.stringify(payload)) {
            state.bots.forEach((bot, index) => { if (Object.hasOwn(payload.bots[index], 'memory')) { acknowledgePersonalMemoryCommit(payload.bots[index].memory); bot.memory = payload.bots[index].memory; } });
            return { ok: true, path: this.file, warning: '数据已保存；后续文件检查未完成，请核对数据目录。' };
          }
        } catch (_) {}
      }
      return { ok: false, ...(e.code ? { code: e.code } : {}), message: e.message };
    }
  }

  spaceRoot(botId) {
    if (!validBotId(botId)) throw new Error('机器人 ID 无效');
    const target = path.join(this.spacesDir, botId);
    this._assertInside(target);
    return target;
  }

  _assertInside(target) {
    const base = path.resolve(this.spacesDir);
    const rejectLink = (p) => {
      let stat;
      try { stat = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      if (stat.isSymbolicLink()) throw new Error('空间内不允许符号链接');
    };
    rejectLink(base);
    let next = path.resolve(target);
    while (next !== base) {
      if (!next.startsWith(base + path.sep)) throw new Error('路径超出机器人空间');
      rejectLink(next);
      next = path.dirname(next);
    }
  }

  spaceDir(botId) {
    return path.join(this.spaceRoot(botId), 'files');
  }

  /**
   * 执行层的工作目录：派单出去的任务在这里干活（可以写文件、跑脚本）。
   * 和 files/ 分开，避免执行层的中间产物把「用户文件」列表弄脏。
   */
  workDir(botId) {
    return path.join(this.spaceRoot(botId), 'work');
  }

  ensureWork(botId) {
    const dir = this.workDir(botId);
    this._assertInside(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  ensureSpace(botId) {
    const dir = this.spaceDir(botId);
    this._assertInside(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  writeFile(botId, name, content) {
    const dir = this.ensureSpace(botId);
    const target = path.join(dir, safeName(name));
    const text = String(content == null ? '' : content);
    let tmp;
    let fd;
    try {
      this._assertInside(target);
      tmp = path.join(dir, '.openbot-' + crypto.randomBytes(12).toString('hex') + '.tmp');
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this._assertInside(target);
      fs.renameSync(tmp, target);
      return { ok: true, path: target, bytes: Buffer.byteLength(text) };
    } catch (e) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
      return { ok: false, message: e.message };
    }
  }

  readFile(botId, name, options) {
    try {
      const target = path.join(this.spaceDir(botId), safeName(name));
      this._assertInside(target);
      return fs.readFileSync(target, 'utf8');
    } catch (e) {
      if (options && options.strict) throw e;
      return '';
    }
  }
}

module.exports = { Store, safeName, VERSION };
