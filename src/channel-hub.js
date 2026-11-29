/**
 * 渠道运行时：Telegram 长轮询 → 四层上下文 → 模型 → 回消息
 *
 * 关键取舍：
 * - 会话按「渠道 + chatId」各自独立（不同 Telegram 用户不能看到彼此的对话），
 *   人设 / 技能 / 记忆（profile + journal）是 bot 级共享——这正是「一个 bot 多个会话」的模型。
 * - 会话与 offset 存在 channels.json（0600），不写 bots.json：
 *   渲染层会整体回存 bots.json，混在一起必然互相覆盖。
 * - 同一个 chat 的回复串行（用户连发两条不会拿到两条错乱回复）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const tg = require('./telegram');
const context = require('./context');
const llm = require('./llm');
const { readJson, writeJson, validBotId } = require('./persistence');
const { createDshHost } = require('./dsh-host');

const VERSION = 1;
const KEEP_MESSAGES = 60;     // 单会话保留的原文条数（更早的进摘要）
const MAX_SESSIONS = 200;     // 单个 bot 最多记多少个会话
const POLL_WAIT = 25;         // 长轮询挂起秒数
const DELIVERY_UNCERTAIN = '有回复的发送结果待核查；请先在 Telegram 确认，系统不会自动重发。';

// A legacy record has no durable pre-send marker, so even retryAt=0 cannot
// prove it was never sent. A crash during sending has the same ambiguity.
function recoverOutbox(rec) {
  let changed = false;
  for (const item of Array.isArray(rec.outbox) ? rec.outbox : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.status !== 'queued' && item.status !== 'unknown') {
      item.status = 'unknown'; item.errorCode = 'DELIVERY_UNCERTAIN';
      delete item.retryAt; changed = true;
    }
  }
  if ((rec.outbox || []).some(item => item && item.status === 'unknown') && rec.lastError !== DELIVERY_UNCERTAIN) {
    rec.lastError = DELIVERY_UNCERTAIN; changed = true;
  }
  return changed;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const finish = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', finish); resolve(); };
  const timer = setTimeout(finish, ms);
  if (signal) { if (signal.aborted) finish(); else signal.addEventListener('abort', finish, { once: true }); }
});

function chatIds(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s,，]+/);
  const ids = list.map((id) => String(id).trim()).filter(Boolean);
  if (ids.length > 100 || ids.some((id) => !/^-?[1-9]\d{0,19}$/.test(id))) throw new Error('Chat ID 只能是数字，多个 ID 用空格或逗号分隔');
  return Array.from(new Set(ids));
}

function chatTitle(msg) {
  const c = (msg && msg.chat) || {};
  if (c.title) return c.title;
  const f = (msg && msg.from) || {};
  const name = [f.first_name, f.last_name].filter(Boolean).join(' ');
  return name || c.username || ('chat ' + (c.id || '?'));
}

function preview(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > (n || 40) ? t.slice(0, n || 40) + '…' : t;
}

function defaultApiSettings(bot, effective) {
  const model = (typeof bot.model === 'string' ? bot.model.trim() : '') ||
    (typeof effective.model === 'string' ? effective.model.trim() : '') || llm.DEFAULT_MODEL;
  return { apiKey: effective.apiKey, baseUrl: effective.baseUrl, model,
    temperature: Number.isFinite(bot.temperature) ? bot.temperature : 0.7 };
}

class ChannelHub extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.dir       userData 目录（channels.json 落这里）
   * @param {object} opts.config    Config 实例（取 Key / Base URL / 摘要模型）
   * @param {object} opts.secrets   Secrets 实例（取渠道 Token）
   * @param {function} opts.getState 返回 { bots: [...] }
   */
  constructor(opts) {
    super();
    const o = opts || {};
    this.dir = o.dir;
    this.config = o.config;
    this.secrets = o.secrets;
    this.getState = o.getState || (() => ({ bots: [] }));
    if (o.getApiSettings !== undefined && typeof o.getApiSettings !== 'function') throw new TypeError('模型配置解析器必须由宿主提供');
    this.getApiSettings = o.getApiSettings || defaultApiSettings;
    // Channels expose only their bound Bot unless their host explicitly
    // supplies a narrower/authorized directory. No implicit global roster.
    this.getContextOptions = typeof o.getContextOptions === 'function' ? o.getContextOptions :
      (bot => ({ directory: { bots: [bot] }, runtime: { platform: process.platform, executionLocation: 'local' } }));
    this.log = o.log || (() => {});
    this.tgApi = o.tgApi || '';   // 空 = 官方地址；测试指向本地假 Telegram
    this.agentRunner = o.agentRunner || null;
    this.chatRunner = o.chatRunner || createDshHost({ rootDir: path.join(this.dir, 'dsh') }).runAgentTools;
    this.file = path.join(this.dir, 'channels.json');
    this.data = this._load();
    this.running = new Map();   // botId -> { stopped, token, info, lastError }
    this.pendingBindings = new Map(); // botId -> 尚在验证的绑定意图
    this.pausedBindings = new Set(); // 凭据删除失败后，本次运行不由 sync 自动恢复
    this.chains = new Map();    // `${botId}:${chatId}` -> Promise（串行队列）
    this.typers = new Map();
    this.turns = new Map();
    this.closed = false;
    this.inflight = new Set();
    this.closeController = new AbortController();
    this.closePromise = null;
  }

  // Keep the real task, including its late persistence, alive until close drains it.
  _track(task) {
    const pending = Promise.resolve(task);
    this.inflight.add(pending);
    pending.then(() => this.inflight.delete(pending), () => this.inflight.delete(pending));
    return pending;
  }

  async _drain() {
    while (this.inflight.size) await Promise.allSettled(Array.from(this.inflight));
  }

  /* ---------------- 持久化 ---------------- */

  _load() {
    const r = readJson(this.file, { version: VERSION, bots: {} }, (d) => d && d.bots && typeof d.bots === 'object' && !Array.isArray(d.bots));
    this.lastError = r.warning;
    this.outboxRecoveryPending = false;
    // Never replay an agent action after a crash: its side effects may already exist.
    Object.values(r.value.bots).forEach((rec) => {
      if (recoverOutbox(rec)) this.outboxRecoveryPending = true;
      Object.values(rec.receipts || {}).forEach((receipt) => {
        if (receipt.status === 'processing') {
          receipt.status = 'interrupted';
          rec.lastError = '上次渠道回复中断，请重发未完成的问题；不会自动重复执行。';
        }
      });
    });
    return r.value;
  }

  _persist() {
    try {
      const payload = { version: VERSION, savedAt: Date.now(), bots: this.data.bots };
      writeJson(this.file, payload);
      return true;
    } catch (e) {
      this.log('persist failed: ' + e.message);
      return false;
    }
  }

  record(botId) {
    if (!validBotId(botId)) throw new Error('机器人 ID 无效');
    if (!this.data.bots[botId]) {
      this.data.bots[botId] = { offset: 0, info: null, chats: {} };
    }
    return this.data.bots[botId];
  }

  access(botId) {
    const rec = this.record(botId);
    return { ok: true, allowedChatIds: Array.isArray(rec.allowedChatIds) ? rec.allowedChatIds.slice() : [] };
  }

  setAccess(botId, values) {
    try {
      const ids = chatIds(values);
      const rec = this.record(botId);
      const before = rec.allowedChatIds;
      rec.allowedChatIds = ids;
      if (!this._persist()) { rec.allowedChatIds = before; throw new Error('访问名单保存失败'); }
      this.turns.forEach((turn) => {
        if (turn.botId === botId && !ids.includes(String(turn.chatId))) turn.controller.abort();
      });
      return { ok: true, allowedChatIds: ids };
    } catch (e) { return { ok: false, message: e.message }; }
  }

  _allowed(botId, chatId) {
    return this.access(botId).allowedChatIds.includes(String(chatId));
  }

  /* ---------------- 状态 ---------------- */

  status(botId) {
    const rec = this.data.bots[botId] || { chats: {}, info: null, offset: 0 };
    const run = this.running.get(botId);
    const chats = Object.keys(rec.chats || {}).map((id) => rec.chats[id]);
    let last = 0;
    chats.forEach((c) => { if (c.updatedAt > last) last = c.updatedAt; });
    return {
      botId,
      running: !!(run && !run.stopped),
      username: (rec.info && rec.info.username) || (run && run.info && run.info.username) || '',
      chats: chats.length,
      messages: chats.reduce((a, c) => a + (c.messages || []).length, 0),
      lastActive: last || 0,
      lastError: (run && run.lastError) || rec.lastError || '',
      offset: rec.offset || 0
    };
  }

  list() {
    const ids = new Set(Object.keys(this.data.bots));
    this.running.forEach((_v, id) => ids.add(id));
    const out = {};
    ids.forEach((id) => { out[id] = this.status(id); });
    return out;
  }

  /** 最近会话，给界面看「谁在跟这个 bot 说话」 */
  chats(botId, limit) {
    const rec = this.data.bots[botId];
    if (!rec) return [];
    return Object.keys(rec.chats)
      .map((id) => rec.chats[id])
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit || 10)
      .map((c) => ({
        chatId: c.chatId,
        title: c.title,
        messages: (c.messages || []).length,
        updatedAt: c.updatedAt,
        last: preview((c.messages || []).slice(-1)[0] && (c.messages || []).slice(-1)[0].text, 60)
      }));
  }

  _emitStatus(botId, extra) {
    this.emit('status', { ...this.status(botId), ...(extra || {}) });
  }

  /* ---------------- 绑定 / 启停 ---------------- */

  /** 校验 Token 后绑定并开始收消息 */
  bind(botId, token, opts = {}) {
    if (this.closed) return Promise.resolve({ ok: false, code: 'CHANNEL_CLOSED', message: '渠道运行时已关闭' });
    return this._track(this._bind(botId, token, opts));
  }

  async _bind(botId, token, opts) {
    if (opts.signal && opts.signal.aborted) return { ok: false, code: 'ABORTED', message: '绑定已取消' };
    if (opts.beforeCommit !== undefined && typeof opts.beforeCommit !== 'function') return {
      ok: false, code: 'SETTINGS_HOST_INVALID', message: '绑定前授权检查必须是同步函数。'
    };
    if (!botId) return { ok: false, message: '缺少机器人 id' };
    if (!validBotId(botId)) return { ok: false, message: '机器人 ID 无效' };
    const t = String(token || '').trim();
    if (!t) return { ok: false, message: 'Token 是空的' };
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(t)) {
      return { ok: false, message: 'Token 格式不对，应该像 123456789:AA....（BotFather 给的整串）' };
    }
    if (!(this.getState().bots || []).some(bot => bot.id === botId)) {
      return { ok: false, code: 'BOT_REMOVED', message: '找不到这个机器人，未保存绑定' };
    }
    this._cancelBinding(botId);
    const operation = { controller: new AbortController() };
    this.pendingBindings.set(botId, operation);
    const stop = () => operation.controller.abort();
    if (opts.signal) opts.signal.addEventListener('abort', stop, { once: true });
    const invalid = () => {
      if (this.closed) return { ok: false, code: 'CHANNEL_CLOSED', message: '渠道运行时已关闭，未保存绑定' };
      if (opts.signal && opts.signal.aborted) return { ok: false, code: 'ABORTED', message: '绑定已取消，未保存凭据' };
      if (this.pendingBindings.get(botId) !== operation) return {
        ok: false, code: 'BIND_SUPERSEDED', message: '绑定请求已失效，未保存凭据或启动渠道'
      };
      if (!(this.getState().bots || []).some(bot => bot.id === botId)) return {
        ok: false, code: 'BOT_REMOVED', message: '机器人已删除，未保存绑定'
      };
      return null;
    };
    try {
      let info;
      try {
        info = await tg.getMe(t, { apiBase: this.tgApi, signal: operation.controller.signal });
      } catch (e) {
        return invalid() || { ok: false, code: e.code, message: e.message };
      }
      const stopped = invalid();
      if (stopped) return stopped;
      // This host-owned check is deliberately after getMe, before even
      // record() creates or changes in-memory state. A role revoked during
      // token verification must leave neither a new identity nor credentials.
      if (opts.beforeCommit) {
        try {
          const authorized = opts.beforeCommit();
          if (authorized && typeof authorized.then === 'function') {
            // Consume a misconfigured async guard's rejection; it still must
            // never grant a delayed authorization or allow this write.
            Promise.resolve(authorized).catch(() => {});
            return { ok: false, code: 'SETTINGS_HOST_INVALID', message: '绑定前授权检查不能异步完成，未保存渠道设置。' };
          }
          if (authorized === false) return { ok: false, code: 'SETTINGS_SCOPE_DENIED', message: '绑定前授权核验未通过，未保存渠道设置。' };
        } catch (error) {
          return { ok: false, code: typeof error?.code === 'string' && /^[A-Z0-9_-]{1,80}$/.test(error.code) ? error.code : 'SETTINGS_SCOPE_DENIED',
            message: '绑定前授权核验未通过，未保存凭据或渠道状态。' };
        }
        const cancelled = invalid();
        if (cancelled) return cancelled;
      }
      const rec = this.record(botId);
      const previousInfo = rec.info;
      rec.info = info;
      // Token 是恢复绑定的依据；先保存渠道状态，避免失败的绑定留下可恢复的新凭据。
      if (!this._persist()) { rec.info = previousInfo; return { ok: false, message: '渠道状态保存失败，请检查数据目录权限' }; }
      if (!this.secrets.set(botId, 'telegram', t)) {
        rec.info = previousInfo;
        this._persist();
        return { ok: false, message: 'Token 保存失败，请检查数据目录权限' };
      }
      this.pausedBindings.delete(botId);
      this.start(botId, t, info);
      return { ok: true, username: info.username, botName: info.firstName, id: info.id };
    } finally {
      if (opts.signal) opts.signal.removeEventListener('abort', stop);
      if (this.pendingBindings.get(botId) === operation) this.pendingBindings.delete(botId);
    }
  }

  _cancelBinding(botId) {
    const operation = this.pendingBindings.get(botId);
    if (!operation) return false;
    this.pendingBindings.delete(botId);
    operation.controller.abort();
    return true;
  }

  unbind(botId) {
    this.stop(botId);
    if (this.secrets.get(botId, 'telegram') && !this.secrets.remove(botId, 'telegram')) {
      this.pausedBindings.add(botId);
      return { ok: false, message: '解绑凭据保存失败，本次运行保持停止；重启后仍可能恢复' };
    }
    this.pausedBindings.delete(botId);
    const rec = this.data.bots[botId];
    if (rec) { rec.info = null; rec.offset = 0; }
    if (!this._persist()) return { ok: false, message: '连接已停止，但解绑状态保存失败' };
    return { ok: true };
  }

  start(botId, token, info) {
    if (this.closed) return false;
    const t = token || this.secrets.get(botId, 'telegram');
    if (!t) return false;
    if (this.running.has(botId)) {
      const cur = this.running.get(botId);
      if (!cur.stopped && cur.token === t) return true;
      this._stopRun(botId);
    }
    const st = { botId, stopped: false, token: t, info: info || (this.data.bots[botId] || {}).info || null, lastError: '', controller: new AbortController() };
    this.running.set(botId, st);
    // 从 secrets.json 恢复的绑定没有内存里的 bot 身份，补一次 getMe（界面要显示 @username）
    if (!st.info) {
      this._track(tg.getMe(t, { ...this._tgOpts(), signal: st.controller.signal }).then((me) => {
        if (st.stopped || this.running.get(botId) !== st) return;
        st.info = me;
        const r = this.record(botId);
        r.info = me;
        this._persist();
        this._emitStatus(botId);
      }).catch(() => {}));
    }
    this._emitStatus(botId);
    this._track(this._loop(botId, st).catch((e) => this.log('loop crash: ' + e.message)));
    return true;
  }

  stop(botId) {
    const canceled = this._cancelBinding(botId);
    return this._stopRun(botId) || canceled;
  }

  _stopRun(botId) {
    const st = this.running.get(botId);
    if (!st) return false;
    st.stopped = true;
    st.controller.abort();
    this.running.delete(botId);
    this._emitStatus(botId, { running: false });
    return true;
  }

  stopAll() {
    new Set([...this.pendingBindings.keys(), ...this.running.keys()]).forEach(id => this.stop(id));
  }

  /** Permanent shutdown; unlike stopAll(), this cannot be resumed by sync(). */
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    // Install the shared Promise before emitting stop statuses (listeners can reenter).
    this.closePromise = Promise.resolve().then(() => this._drain());
    this.stopAll();
    this.turns.forEach(turn => turn.controller.abort());
    this.closeController.abort();
    return this.closePromise;
  }

  /** 以现存 Bot 和真实 Token 恢复绑定；渲染层的 connected 镜像可能尚未回存。 */
  sync(bots) {
    if (this.closed) return [];
    const list = Array.isArray(bots) ? bots : [];
    const alive = new Set(list.filter(bot => bot && bot.id).map(bot => bot.id));
    for (const id of this.pendingBindings.keys()) if (!alive.has(id)) this.stop(id);
    const wanted = new Set();
    list.forEach((b) => {
      if (!b || !b.id) return;
      const token = this.secrets.get(b.id, 'telegram');
      if (token && !this.pausedBindings.has(b.id)) { wanted.add(b.id); this.start(b.id, token); }
    });
    Array.from(this.running.keys()).forEach((id) => {
      if (!wanted.has(id)) this._stopRun(id);
    });
    return Array.from(wanted);
  }

  /* ---------------- 轮询 ---------------- */

  async _loop(botId, st) {
    let backoff = 1500;
    while (!st.stopped) {
      const rec = this.record(botId);
      await this._flushOutbox(botId, st);
      if (st.stopped) break;
      let updates;
      try {
        updates = await tg.getUpdates(st.token, {
          offset: rec.offset,
          timeout: POLL_WAIT,
          apiBase: this.tgApi,
          signal: st.controller.signal
        });
      } catch (e) {
        if (st.stopped || e.code === 'ABORTED') break;
        st.lastError = e.message;
        rec.lastError = e.message;
        this._persist();
        this._emitStatus(botId);
        // Token 失效：继续轮询只会无限报错，直接停下等用户重填
        if (e.status === 401 || e.status === 404) { this._stopRun(botId); break; }
        const wait = e.retryAfter ? Math.max(backoff, e.retryAfter * 1000) : backoff;
        await sleep(wait, st.controller.signal);
        backoff = Math.min(Math.round(backoff * 1.8), 30000);
        continue;
      }
      if (st.stopped) break;
      backoff = 1500;
      const deliveryWarning = (rec.outbox || []).some(item => item && item.status === 'unknown') ? DELIVERY_UNCERTAIN : '';
      if ((st.lastError || '') !== deliveryWarning || (rec.lastError || '') !== deliveryWarning) {
        st.lastError = deliveryWarning;
        rec.lastError = deliveryWarning;
        this._persist();
        this._emitStatus(botId);
      }

      for (let i = 0; i < updates.length; i++) {
        if (st.stopped) break;
        const u = updates[i];
        if (!u || !Number.isSafeInteger(u.update_id) || u.update_id < 0) {
          st.lastError = 'Telegram 返回了无效的消息编号，渠道已停止';
          this._stopRun(botId); break;
        }
        if (u.update_id < (rec.offset || 0)) continue;
        const receiptId = String(u.update_id);
        rec.receipts = rec.receipts || {};
        if (rec.receipts[receiptId]) continue;
        rec.receipts[receiptId] = { status: 'processing', at: Date.now() };
        if (typeof u.update_id === 'number') rec.offset = Math.max(rec.offset || 0, u.update_id + 1);
        if (!this._persist()) { this._stopRun(botId); throw new Error('渠道收件记录未保存，已停止执行'); }
        try {
          await this._handleUpdate(botId, st, u);
          rec.receipts[receiptId].status = 'done';
        } catch (e) {
          rec.receipts[receiptId].status = 'interrupted';
          rec.lastError = e.message;
          this.log('handle failed: ' + e.message);
        }
        const receipts = Object.keys(rec.receipts).sort((a, b) => (rec.receipts[b].at || 0) - (rec.receipts[a].at || 0));
        receipts.slice(256).forEach((id) => delete rec.receipts[id]);
        this._persist();
      }
    }
  }

  /* ---------------- 单条消息 ---------------- */

  async _handleUpdate(botId, st, update) {
    const msg = update.message;
    if (!msg || !msg.chat) return;
    const chatId = msg.chat.id;
    const rec = this.record(botId);
    const key = String(chatId);
    const text = String(msg.text || '').trim();
    if (/^\/(start|help)(?:@\w+)?\b/.test(text)) {
      await this._send(st, chatId, 'Bot Studio 已连接。你的 Chat ID：' + chatId + '\n请在桌面端将此 ID 加入允许列表，再开始聊天。');
      return;
    }
    if (!this._allowed(botId, chatId)) return;

    if (!rec.chats[key]) {
      const ids = Object.keys(rec.chats);
      if (ids.length >= MAX_SESSIONS) {
        // 会话太多：丢掉最久没动静的那个
        const oldest = ids.sort((a, b) => (rec.chats[a].updatedAt || 0) - (rec.chats[b].updatedAt || 0))[0];
        delete rec.chats[oldest];
      }
      rec.chats[key] = {
        chatId,
        title: chatTitle(msg),
        messages: [],
        summary: null,
        updatedAt: Date.now()
      };
    }
    const chat = rec.chats[key];
    chat.title = chatTitle(msg) || chat.title;
    chat.updatedAt = Date.now();

    if (!text) {
      await this._send(st, chatId, '我现在只能读文字消息。');
      return;
    }

    chat.messages.push({ role: 'user', text, ts: Date.now() });
    if (!this._persist()) throw new Error('消息保存失败，未调用模型或执行器');
    this.emit('message', { botId, dir: 'in', chatId, title: chat.title, text, ts: Date.now() });

    const chainKey = botId + ':' + key;
    const prev = this.chains.get(chainKey) || Promise.resolve();
    const next = prev
      .then(() => this._turn(botId, st, chat))
      .finally(() => { if (this.chains.get(chainKey) === next) this.chains.delete(chainKey); });
    this.chains.set(chainKey, next);
    await next;
  }

  _bot(botId) {
    const s = this.getState() || {};
    const list = s.bots || [];
    for (let i = 0; i < list.length; i++) if (list[i] && list[i].id === botId) return list[i];
    return null;
  }

  _tgOpts() {
    return this.tgApi ? { apiBase: this.tgApi } : undefined;
  }

  /** 发消息（失败不抛出，只记状态——发不出去不该把轮询打断） */
  async _send(st, chatId, text) {
    if (st.stopped) return null;
    try {
      return await tg.sendMessage(st.token, chatId, text, { ...this._tgOpts(), signal: st.controller && st.controller.signal });
    } catch (e) {
      st.lastError = e.message;
      this.emit('status', { ...this.status(st.botId), lastError: e.message });
      return null;
    }
  }

  _typing(st, chatId) {
    if (!st.stopped) this._track(tg.sendChatAction(st.token, chatId, 'typing', { ...this._tgOpts(), signal: st.controller && st.controller.signal }).catch(() => {}));
  }

  async _queueReply(botId, st, chatId, text) {
    const rec = this.record(botId);
    const before = Array.isArray(rec.outbox) ? rec.outbox : [];
    if (before.length >= 200) throw new Error('渠道待处理回复已满，请先核查发送记录');
    rec.outbox = before.concat({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), chatId, text, status: 'queued' });
    if (!this._persist()) { rec.outbox = before; this._stopRun(botId); throw new Error('回复未能保存，已停止发送'); }
    await this._flushOutbox(botId, st);
  }

  async _flushOutbox(botId, st) {
    if (st.outboxFlush) {
      await st.outboxFlush;
      if (!st.stopped) await this._flushOutbox(botId, st);
      return;
    }
    const pending = this._drainOutbox(botId, st);
    st.outboxFlush = pending;
    try { await pending; }
    finally { if (st.outboxFlush === pending) st.outboxFlush = null; }
  }

  _unknownDelivery(botId, st, item, persist = true) {
    item.status = 'unknown'; item.errorCode = 'DELIVERY_UNCERTAIN';
    this.record(botId).lastError = st.lastError = DELIVERY_UNCERTAIN;
    if (!persist || !this._persist()) this._stopRun(botId);
    this._emitStatus(botId, { lastError: DELIVERY_UNCERTAIN });
  }

  async _drainOutbox(botId, st) {
    const rec = this.record(botId);
    const recovered = recoverOutbox(rec);
    if (recovered || this.outboxRecoveryPending) {
      if (!this._persist()) { this._stopRun(botId); return; }
      this.outboxRecoveryPending = false;
    }
    while (!st.stopped && rec.outbox && rec.outbox.length) {
      const index = rec.outbox.findIndex(item => item && item.status === 'queued');
      if (index < 0) break; // Unknown deliveries remain queryable, not replayable.
      const item = rec.outbox[index];
      if (!this._allowed(botId, item.chatId)) {
        rec.outbox.splice(index, 1);
        if (!this._persist()) { rec.outbox.splice(index, 0, item); this._stopRun(botId); return; }
        continue;
      }
      item.status = 'sending';
      if (!this._persist()) { item.status = 'queued'; this._stopRun(botId); return; }
      const sent = await this._send(st, item.chatId, item.text);
      if (!sent) { this._unknownDelivery(botId, st, item); continue; }
      rec.outbox.splice(index, 1);
      if (!this._persist()) {
        // The provider acknowledged it, but durable removal failed. Restore
        // evidence in memory; disk still has sending and recovers as unknown.
        rec.outbox.splice(index, 0, item);
        this._unknownDelivery(botId, st, item, false);
        return;
      }
    }
  }

  /** 一轮完整回复：组装上下文 → 模型 → 回消息 → 收尾（摘要 / 截断） */
  async _turn(botId, st, chat) {
    if (st.stopped) return;
    const bot = this._bot(botId);
    const chatId = chat.chatId;

    if (!bot) {
      await this._send(st, chatId, '这个机器人已经被删除了，连接失效。');
      this._stopRun(botId);
      return;
    }
    if (!this._allowed(botId, chatId)) return;
    let eff, api;
    try {
      eff = this.config.effective(bot.agent ? undefined : bot.providerId);
      if (!bot.agent) {
        const resolved = this.getApiSettings(bot, eff);
        if (resolved && typeof resolved.then === 'function') {
          Promise.resolve(resolved).catch(() => {});
          throw new Error('模型配置解析必须同步完成');
        }
        if (!resolved || typeof resolved !== 'object' || typeof resolved.model !== 'string' || !resolved.model.trim()) {
          throw new Error('模型配置未提供有效模型');
        }
        // Capture the host-resolved connection once. Neither a later Bot edit
        // nor a retained resolver object can change this already admitted turn.
        api = Object.freeze({ apiKey: resolved.apiKey, baseUrl: resolved.baseUrl,
          model: resolved.model, temperature: resolved.temperature });
      }
    }
    catch (e) { await this._queueReply(botId, st, chatId, '模型服务配置不可用：' + e.message); return; }
    if (!bot.agent && !api.apiKey) {
      const hint = '桌面端还没填 API Key，我暂时没法回答。填好之后直接再发一次就行。';
      await this._queueReply(botId, st, chatId, hint);
      chat.messages.push({ role: 'bot', text: hint, ts: Date.now() });
      this._persist();
      this.emit('message', { botId, dir: 'out', chatId, title: chat.title, text: hint, ts: Date.now() });
      return;
    }

    const view = {
      id: bot.id, name: bot.name, title: bot.title, model: bot.model, harness: bot.harness, agent: bot.agent,
      executionLocation: bot.executionLocation, nodeHostId: bot.nodeHostId,
      toolsEnabled: bot.toolsEnabled, containerEnabled: bot.containerEnabled,
      originHost: bot.originHost,
      persona: bot.persona,
      skills: bot.skills || [],
      memory: bot.memory || {},
      files: bot.files || [],
      messages: chat.messages,
      summary: chat.summary
    };
    const ctx = context.assemble(view, this.getContextOptions(bot));
    const controller = new AbortController();
    const onStop = () => controller.abort();
    st.controller.signal.addEventListener('abort', onStop, { once: true });
    if (st.controller.signal.aborted) controller.abort();
    const turnKey = botId + ':' + chatId;
    const turn = { botId, chatId, controller };
    this.turns.set(turnKey, turn);

    // 长回复时反复续「正在输入」，别让用户以为卡住了
    const typing = setInterval(() => { this._typing(st, chatId); }, 4500);
    this._typing(st, chatId);

    let reply = '';
    try {
      const out = bot.agent ? await (this.agentRunner
        ? this.agentRunner({ bot, chatId, messages: ctx.messages, signal: controller.signal })
        : Promise.reject(new Error('本机执行器尚未就绪'))) : await this.chatRunner({
        botId, context: { botId }, messages: ctx.messages,
        allowedTools: [], maxSteps: 1, signal: controller.signal,
        callModel: async ({ messages, signal }) => {
          const response = await llm.chatOnce({ ...api,
            messages, maxTokens: 1200, signal });
          return { content: response.text, usage: response.usage };
        },
      }, bot.harness || undefined);
      if (!bot.agent && out.stop !== 'done') throw Object.assign(new Error('本轮渠道对话未完成'), { code: 'CHAT_INCOMPLETE' });
      reply = String(out.text || '').trim();
    } catch (e) {
      reply = '（出错了）' + e.message;
      this.emit('status', { ...this.status(botId), lastError: e.message });
    } finally {
      clearInterval(typing);
      st.controller.signal.removeEventListener('abort', onStop);
      if (this.turns.get(turnKey) === turn) this.turns.delete(turnKey);
    }

    if (st.stopped || controller.signal.aborted || !this._allowed(botId, chatId)) return;

    if (!reply) reply = '我这边没有生成内容，换个说法再试一次？';

    chat.messages.push({ role: 'bot', text: reply, ts: Date.now() });
    chat.lastCtx = ctx.stats;
    this._trim(chat);
    this._persist();

    await this._queueReply(botId, st, chatId, reply);
    this.emit('message', {
      botId, dir: 'out', chatId, title: chat.title, text: reply, ts: Date.now()
    });

    // 会话变长就折叠成摘要（与桌面端同一套口径）
    if (ctx.stats.needsSummary) {
      this._track(this._summarize(bot, chat, ctx).catch(() => {}));
    }
  }

  _trim(chat) {
    const msgs = chat.messages || [];
    if (msgs.length <= KEEP_MESSAGES) return;
    const drop = msgs.length - KEEP_MESSAGES;
    chat.messages = msgs.slice(drop);
    if (chat.summary && typeof chat.summary.upTo === 'number') {
      chat.summary.upTo = Math.max(0, chat.summary.upTo - drop);
    }
  }

  async _summarize(bot, chat, ctx) {
    if (this.closed) return;
    const eff = this.config.effective(bot.providerId);
    if (!eff.apiKey) return;
    const memoryRevision = require('./personal-memory').personalMemoryRevision(bot.memory, bot.id);
    const slice = chat.messages
      .slice(ctx.stats.covered, ctx.stats.splitAt)
      .filter((m) => m.role === 'user' || m.role === 'bot')
      .slice(-40)
      .map((m) => ({ role: m.role, text: m.text }));
    if (!slice.length) return;

    const body = slice.map((m) => (m.role === 'user' ? '用户：' : '机器人：') + m.text).join('\n');
    const out = await llm.chatOnce({
      apiKey: eff.apiKey,
      baseUrl: eff.baseUrl,
      model: eff.profileId ? (eff.model || bot.model) : this.config.view().summaryModel,
      maxTokens: 400,
      signal: this.closeController.signal,
      messages: [
        {
          role: 'system',
          content:
            '你在压缩一段较早的聊天记录，供后续继续对话。只输出摘要正文，不要标题与寒暄。' +
            '保留：对方的目标与偏好、已确认的结论、未完成的事、关键事实与数字。删掉寒暄与重复。' +
            '用第三人称，200 字以内。'
        },
        { role: 'user', content: body }
      ]
    });
    if (this.closed) return;
    const currentBot = this.getState().bots.find(item => item.id === bot.id);
    if (!currentBot || require('./personal-memory').personalMemoryRevision(currentBot.memory, bot.id) !== memoryRevision) return;
    const text = String(out.text || '').trim();
    if (!text) return;
    chat.summary = { text, upTo: ctx.stats.splitAt, ts: Date.now(), memoryRevision };
    this._persist();
    this._emitStatus(bot.id);
  }
}

module.exports = { ChannelHub, KEEP_MESSAGES, VERSION, chatIds };
