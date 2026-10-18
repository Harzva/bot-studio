/**
 * 渠道运行时：连接器收到消息 → 四层上下文 → 模型 → 回消息
 *
 * 关键取舍：
 * - 传输归连接器（`src/connectors/`：Telegram 长轮询、群机器人 webhook），
 *   调度归本文件。hub 只认连接器契约，不认平台，所以加一个「能收」的渠道
 *   不需要再复制一遍轮询。
 * - 会话按「渠道 + chatId」各自独立（不同 Telegram 用户不能看到彼此的对话），
 *   人设 / 技能 / 记忆（profile + journal）是 bot 级共享——这正是「一个 bot 多个会话」的模型。
 * - 会话与 offset 存在 channels.json（0600），不写 bots.json：
 *   渲染层会整体回存 bots.json，混在一起必然互相覆盖。
 * - 同一个 chat 的回复串行（用户连发两条不会拿到两条错乱回复）。
 * - 收件回执（防重放）留在本文件：它保护的是「Agent 副作用不重放」，
 *   是调度层的策略，不该塞进传输层。
 */
'use strict';

const path = require('path');
const { EventEmitter } = require('events');

const context = require('./context');
const llm = require('./llm');
const connectors = require('./connectors');
const taskPush = require('./task-push');
const pushRoute = require('./push-route');
const pushOutbox = require('./push-outbox');
const primary = require('./primary');
const { readJson, writeJson, validBotId } = require('./persistence');

const VERSION = 1;
const KEEP_MESSAGES = 60;     // 单会话保留的原文条数（更早的进摘要）
const MAX_SESSIONS = 200;     // 单个 bot 最多记多少个会话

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
    this.log = o.log || (() => {});
    this.tgApi = o.tgApi || '';   // 空 = 官方地址；测试指向本地假 Telegram
    this.agentRunner = o.agentRunner || null;
    // 记账钩子：渠道回复也是模型调用，账不能只记桌面聊天那一半。
    // 没传就什么都不做（自托管节点可以不接账本）。
    this.onUsage = typeof o.onUsage === 'function' ? o.onUsage : null;
    this.fetchImpl = o.fetchImpl || null;   // 只给测试注入；生产走全局 fetch
    this.file = path.join(this.dir, 'channels.json');
    this.data = this._load();
    this.running = new Map();   // botId -> { stopped, token, info, lastError }
    this.chains = new Map();    // `${botId}:${chatId}` -> Promise（串行队列）
    this.typers = new Map();
    this.turns = new Map();
  }

  /* ---------------- 持久化 ---------------- */

  _load() {
    const r = readJson(this.file, { version: VERSION, bots: {} }, (d) => d && d.bots && typeof d.bots === 'object' && !Array.isArray(d.bots));
    this.lastError = r.warning;
    // Never replay an agent action after a crash: its side effects may already exist.
    Object.values(r.value.bots).forEach((rec) => {
      Object.values(rec.receipts || {}).forEach((receipt) => {
        if (receipt.status === 'processing') {
          receipt.status = 'interrupted';
          rec.lastError = '上次渠道回复中断，请重发未完成的问题；不会自动重复执行。';
        }
      });
      // 重投队列要能跨重启：数组坏了就当空，别让一条脏数据把整份渠道状态读崩
      if (!Array.isArray(rec.pushOutbox)) rec.pushOutbox = [];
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
      offset: rec.offset || 0,
      // 这个渠道是从别的机器人手里接过来的（那个机器人被删了）——界面要说得清
      adoptedFrom: rec.adoptedFrom || null,
      webhook: this.webhookStatus(botId),
      // 派单会推到哪儿 + 有没有积压。界面直接显示，不让用户猜。
      push: this.pushStatus(botId),
      telegramPush: this.telegramPushSettings(botId)
    };
  }

  /**
   * 群机器人的对外状态：只给平台名与「主机 + 路径」，query 里的 key 一个字都不回。
   * 地址丢了（secrets.json 被清）要如实说，不能装作还绑着。
   */
  webhookStatus(botId) {
    const rec = this.data.bots[botId];
    const hook = rec && rec.webhook;
    if (!hook) return null;
    const item = connectors.get(hook.platform) || {};
    const url = this.secrets.get(botId, 'webhook');
    return {
      platform: hook.platform,
      label: item.label || hook.platform,
      name: hook.name || item.label || hook.platform,
      // 只能发：界面要能说清「它收不到消息」
      inbound: false,
      target: url ? require('./connectors/webhook').publicUrl(url) : '',
      missing: !url,
      addedAt: hook.addedAt || 0,
      lastSentAt: hook.lastSentAt || 0,
      lastError: hook.lastError || '',
      // 派单推送：默认开（绑群的动机通常就是「想被通知」），可以关掉只留手动发送
      pushTasks: hook.pushTasks !== false,
      pushCount: hook.pushCount || 0,
      lastPushAt: hook.lastPushAt || 0,
      lastPushError: hook.lastPushError || ''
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
        // 这个会话是从别的机器人手里接过来的（那个机器人被删了）
        adoptedFrom: c.adoptedFrom || '',
        last: preview((c.messages || []).slice(-1)[0] && (c.messages || []).slice(-1)[0].text, 60)
      }));
  }

  _emitStatus(botId, extra) {
    this.emit('status', { ...this.status(botId), ...(extra || {}) });
  }

  /* ---------------- 绑定 / 启停 ---------------- */

  /** 校验 Token 后绑定并开始收消息（走 Telegram 连接器的 probe，只查身份不发消息） */
  async bind(botId, token, opts = {}) {
    if (opts.signal && opts.signal.aborted) return { ok: false, code: 'ABORTED', message: '绑定已取消' };
    if (!botId) return { ok: false, message: '缺少机器人 id' };
    const t = String(token || '').trim();
    if (!t) return { ok: false, message: 'Token 是空的' };
    const checked = connectors.validate('telegram', { token: t });
    if (!checked.ok) return { ok: false, code: 'E_TG_TOKEN', message: checked.errors.token };
    const conn = connectors.create('telegram', { token: t }, this._connOpts());
    const probe = await conn.probe();
    if (!probe.ok) return { ok: false, code: probe.code, message: probe.message };
    if (opts.signal && opts.signal.aborted) return { ok: false, code: 'ABORTED', message: '绑定已取消，未保存凭据' };
    if (!this.secrets.set(botId, 'telegram', t)) return { ok: false, message: 'Token 保存失败，请检查数据目录权限' };
    const rec = this.record(botId);
    rec.info = { id: probe.id, username: probe.username || '', firstName: probe.name || '' };
    if (!this._persist()) return { ok: false, message: '渠道状态保存失败，请检查数据目录权限' };
    this.start(botId, t, rec.info);
    return { ok: true, username: rec.info.username, botName: rec.info.firstName, id: rec.info.id };
  }

  unbind(botId) {
    this.stop(botId);
    if (this.secrets.get(botId, 'telegram') && !this.secrets.remove(botId, 'telegram')) return { ok: false, message: '解绑凭据保存失败，渠道已停止' };
    const rec = this.data.bots[botId];
    if (rec) { rec.info = null; rec.offset = 0; }
    if (!this._persist()) return { ok: false, message: '连接已停止，但解绑状态保存失败' };
    return { ok: true };
  }

  /**
   * 渠道接管（主 bot 作为「兜底接收者」）。
   *
   * 场景：一个绑着 Telegram 的机器人被删了，但那个 Token 还在。如果只停轮询，
   * 用户在对面的会话里发消息就永远没人回，而界面上什么都不会说。所以把绑定
   * 交给主 bot：Token、允许名单、会话与 offset 一起过去，接管写在 adoptedFrom 里。
   *
   * 三条边界（都是「宁可失败也不猜」）：
   *   - 目标已经绑了自己的 Token：不覆盖（两个 bot 抢一个 Token 会互相吃 update）
   *   - 源没有 Token：没什么可接管，如实报
   *   - 落盘失败：把内存与凭据改回去，不留半截状态
   */
  adopt(fromId, toId) {
    if (!validBotId(fromId) || !validBotId(toId)) return { ok: false, code: 'E_BOT_ID', message: '机器人 ID 无效' };
    if (fromId === toId) return { ok: false, code: 'E_SAME', message: '不能把渠道接管给它自己' };
    const token = this.secrets.get(fromId, 'telegram');
    if (!token) return { ok: false, code: 'E_NO_TOKEN', message: '这个机器人没有可接管的 Telegram 凭据' };
    if (this.secrets.get(toId, 'telegram')) {
      return { ok: false, code: 'E_TARGET_BOUND', message: '接管方已经绑了自己的 Telegram，不能同时接两个' };
    }
    this.stop(fromId);
    if (!this.secrets.set(toId, 'telegram', token)) {
      return { ok: false, code: 'E_CREDENTIAL', message: '凭据迁移失败，渠道没有接管' };
    }
    const src = this.data.bots[fromId] || {};
    const dst = this.record(toId);
    const beforeDst = JSON.stringify(dst);
    const beforeSrc = this.data.bots[fromId];
    const at = Date.now();
    dst.offset = Math.max(dst.offset || 0, src.offset || 0);
    dst.info = dst.info || src.info || null;
    // 允许名单取并集：原来那几个人还能说话，接管方原来允许的人也不该被踢掉
    const allowed = new Set([].concat(dst.allowedChatIds || [], src.allowedChatIds || []).map(String));
    dst.allowedChatIds = Array.from(allowed);
    // 会话合并，接管方自己的优先（同名 chatId 以现在这个 bot 的历史为准）
    dst.chats = Object.assign({}, src.chats || {}, dst.chats || {});
    dst.adoptedFrom = { botId: fromId, at };
    delete this.data.bots[fromId];
    if (!this._persist()) {
      try { Object.assign(dst, JSON.parse(beforeDst)); } catch (_) {}
      if (beforeSrc) this.data.bots[fromId] = beforeSrc;
      this.secrets.remove(toId, 'telegram');
      return { ok: false, code: 'E_PERSIST', message: '渠道接管状态保存失败，已回退' };
    }
    this.secrets.remove(fromId, 'telegram');
    this._emitStatus(toId);
    return {
      ok: true,
      from: fromId,
      to: toId,
      chats: Object.keys(dst.chats || {}).length,
      allowedChatIds: dst.allowedChatIds,
      message: '已把这个机器人的 Telegram 交给接管方，之前的会话还能继续'
    };
  }

  /**
   * 机器人被删除后彻底释放渠道：停轮询、清 channels.json 记录、清凭据。
   * 不接受「留着 Token 但没人用」——那是看不见的凭据泄漏。
   */
  releaseBot(botId) {
    if (!validBotId(botId)) return { ok: false, code: 'E_BOT_ID', message: '机器人 ID 无效' };
    this.stop(botId);
    const released = [];
    ['telegram', 'webhook'].forEach((type) => {
      if (!this.secrets.get(botId, type)) return;
      if (this.secrets.remove(botId, type)) released.push(type);
    });
    const had = !!this.data.bots[botId];
    if (had) delete this.data.bots[botId];
    if (had && !this._persist()) {
      return { ok: false, code: 'E_PERSIST', message: '渠道记录未能保存；凭据已清理：' + (released.join('、') || '无') };
    }
    return {
      ok: true,
      released,
      message: released.length ? '已释放渠道凭据：' + released.join('、') : '这个机器人没有绑过渠道'
    };
  }

  /**
   * 删除机器人后的渠道清算（A1 第三条语义的执行面）。
   * 接管优先；接管不成（对方已绑自己的 Token）就退化成释放 —— 绝不留下
   * 「没人用但还躺在 secrets.json 里」的凭据。
   */
  settleOrphans(orphans) {
    const list = Array.isArray(orphans) ? orphans : [];
    return list.map((o) => {
      let action = o.action;
      let r = action === 'adopt' ? this.adopt(o.botId, o.to) : this.releaseBot(o.botId);
      let degraded = '';
      if (action === 'adopt' && !r.ok) {
        degraded = r.message || '原因未知';
        action = 'release';
        r = this.releaseBot(o.botId);
      }
      return {
        botId: o.botId,
        name: o.name || '',
        action,
        to: action === 'adopt' ? (o.to || null) : null,
        ok: r.ok !== false,
        degraded,
        message: degraded
          ? '接管失败（' + degraded + '），已改按释放处理：' + (r.message || '')
          : (r.message || '')
      };
    });
  }

  /* ---------------- 群机器人（只能发） ----------------
   * 与 Telegram 的区别不是「实现细节」，是能力：群机器人 webhook 没有收消息的通道。
   * 所以这里没有轮询、没有会话、没有 start()——只做「往这个群发一条」。
   */

  /**
   * @param {string} botId
   * @param {{platform:string,url:string,name?:string}} req
   */
  bindWebhook(botId, req) {
    const r = req || {};
    if (!validBotId(botId)) return { ok: false, message: '机器人 ID 无效' };
    const platform = String(r.platform || '').trim();
    const item = connectors.get(platform);
    if (!item) return { ok: false, message: '不认识的群机器人平台：' + (platform || '（空）') };
    if (!item.implemented || !item.viaContract) {
      return { ok: false, code: 'E_CONNECTOR_NOT_IMPLEMENTED', message: (item.label || platform) + ' 还没接通，暂时只能存配置，发不出消息' };
    }
    const url = String(r.url || '').trim();
    const checked = connectors.validate(platform, { url });
    if (!checked.ok) {
      const errs = checked.errors || {};
      return { ok: false, code: 'E_WEBHOOK_INVALID', message: errs.url || errs.platform || 'Webhook 地址不可用' };
    }
    const prevUrl = this.secrets.get(botId, 'webhook');
    if (!this.secrets.set(botId, 'webhook', url)) return { ok: false, message: 'Webhook 地址保存失败，请检查数据目录权限' };
    const rec = this.record(botId);
    const prev = rec.webhook || null;
    rec.webhook = {
      platform,
      name: String(r.name || '').trim().slice(0, 60) || item.label,
      addedAt: Date.now(),
      lastSentAt: (prev && prev.lastSentAt) || 0,
      lastError: '',
      // 换群重新绑定时保留「推不推派单」的选择与计数，别把用户关掉的开关悄悄打开
      pushTasks: prev && prev.pushTasks !== undefined ? prev.pushTasks !== false : true,
      pushCount: (prev && prev.pushCount) || 0,
      lastPushAt: (prev && prev.lastPushAt) || 0,
      lastPushError: ''
    };
    if (!this._persist()) {
      rec.webhook = prev;
      if (prevUrl) this.secrets.set(botId, 'webhook', prevUrl); else this.secrets.remove(botId, 'webhook');
      return { ok: false, message: '渠道状态保存失败，请检查数据目录权限' };
    }
    this._emitStatus(botId);
    return { ok: true, ...this.webhookStatus(botId) };
  }

  /** 往已绑定的群发一条消息。只能发，发完就结束，不产生会话。 */
  async sendOut(botId, text) {
    const rec = this.data.bots[botId];
    const hook = rec && rec.webhook;
    if (!hook) return { ok: false, message: '这个机器人还没绑定群机器人' };
    const url = this.secrets.get(botId, 'webhook');
    if (!url) return { ok: false, code: 'E_WEBHOOK_MISSING', message: 'Webhook 地址已丢失，请重新绑定' };
    const body = String(text == null ? '' : text);
    if (!body.trim()) return { ok: false, message: '消息是空的，没有发送' };
    let conn;
    try {
      conn = connectors.create(hook.platform, { url }, this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
    } catch (e) {
      return { ok: false, code: e.code || 'E_CONNECTOR', message: e.message };
    }
    let result;
    try {
      result = await conn.send({ text: body });
    } catch (e) {
      result = { ok: false, code: e.code || 'E_SEND', message: e.message || '发送失败' };
    }
    if (result && result.ok) {
      hook.lastSentAt = Date.now();
      hook.lastError = '';
    } else {
      hook.lastError = (result && result.message) || '发送失败';
    }
    this._persist();
    this._emitStatus(botId);
    if (result && result.ok) {
      return { ok: true, parts: result.parts || 1, target: require('./connectors/webhook').publicUrl(url) };
    }
    return {
      ok: false,
      code: (result && result.code) || 'E_SEND',
      message: hook.lastError,
      sentParts: result && result.sentParts
    };
  }

  /* ---------------- 派单推送（派单结束 → 一个通知出口） ----------------
   * 为什么放在 hub 里而不是 main：判断「该不该推」需要同时看到渠道状态（绑没绑、开关）
   * 与任务状态（成没成、推没推过）。放一起才能用一个纯函数把手动发送与自动推送区分开。
   *
   * 出口可以是群机器人（只能发），也可以是 Telegram（有会话概念）。选哪个由
   * `push-route` 决定：一条派单只推一处，群优先。推失败进 `push-outbox` 重投，
   * 不偷偷换到另一个出口 —— 换地方会让人以为主出口已经收到了。
   */

  /** 开/关群机器人出口的派单推送。没绑定就明确说「先绑群」，不当成功。 */
  setWebhookPush(botId, enabled) {
    const rec = this.data.bots[botId];
    if (!rec || !rec.webhook) return { ok: false, message: '先绑定群机器人，再打开派单推送' };
    const prev = rec.webhook.pushTasks;
    rec.webhook.pushTasks = !!enabled;
    if (!this._persist()) {
      rec.webhook.pushTasks = prev;
      return { ok: false, message: '设置保存失败，请检查数据目录权限' };
    }
    this._emitStatus(botId);
    return { ok: true, pushTasks: rec.webhook.pushTasks, route: this.pushStatus(botId) };
  }

  /** Telegram 出口的设置视图（界面要能说清「推到哪个会话」）。 */
  telegramPushSettings(botId) {
    const rec = this.data.bots[botId] || {};
    const cfg = (rec.notify && rec.notify.telegram) || {};
    const chats = Object.keys(rec.chats || {}).map((id) => ({
      chatId: rec.chats[id].chatId,
      title: rec.chats[id].title || String(rec.chats[id].chatId),
      updatedAt: rec.chats[id].updatedAt || 0
    })).sort((a, b) => b.updatedAt - a.updatedAt);
    const preferred = String(cfg.chatId || '').trim();
    const bound = !!this.secrets.get(botId, 'telegram');
    return {
      bound,
      pushTasks: cfg.pushTasks !== false && !!preferred && bound,
      enabled: cfg.pushTasks !== false,
      chatId: preferred || pushRoute.pickTelegramTarget(chats, ''),
      chosen: preferred,
      auto: !preferred,
      chats: chats.slice(0, 20),
      // 有没有可推的对象：bot 不能找没跟它说过话的人，只能在这些会话里选
      available: chats.length > 0 && bound
    };
  }

  /**
   * 配置 Telegram 出口。
   * @param {{enabled?:boolean, chatId?:string}} req
   *   chatId 传空字符串 = 跟随「最近活跃会话」；不传 = 不改目标。
   */
  setTelegramPush(botId, req) {
    if (!validBotId(botId)) return { ok: false, message: '机器人 ID 无效' };
    if (!this.secrets.get(botId, 'telegram')) return { ok: false, message: '先连接 Telegram，再打开这个出口' };
    const rec = this.record(botId);
    const r = req || {};
    const view = this.telegramPushSettings(botId);
    const before = JSON.stringify(rec.notify || null);
    const undo = () => { rec.notify = before === 'null' ? undefined : JSON.parse(before); };

    const patch = Object.assign({}, (rec.notify && rec.notify.telegram) || {});
    if (r.chatId !== undefined && r.chatId !== null) {
      const want = String(r.chatId).trim();
      if (want && !pushRoute.CHAT_ID_RE.test(want)) return { ok: false, message: 'Chat ID 只能是数字（群是负数）' };
      // 只允许已经跟这个 bot 说过话的会话：凭空写一个 id 出去只会 400
      if (want && !view.chats.some((c) => String(c.chatId) === want)) {
        return { ok: false, message: '这个会话还没跟机器人说过话，不知道能不能发；先在 Telegram 里发一句' };
      }
      if (want && !this._allowed(botId, want)) {
        return { ok: false, message: '这个 Chat ID 不在允许名单里，不能往外推结论' };
      }
      patch.chatId = want;
    }
    if (r.enabled !== undefined) {
      const target = String(patch.chatId == null ? '' : patch.chatId).trim();
      if (r.enabled && !(target || view.chats.length)) {
        return { ok: false, message: '还没有任何 Telegram 会话可用；先在 Telegram 里给机器人发一句话' };
      }
      patch.pushTasks = !!r.enabled;
    }
    rec.notify = Object.assign({}, rec.notify || {}, { telegram: patch });
    if (!this._persist()) {
      undo();
      return { ok: false, message: '设置保存失败，请检查数据目录权限' };
    }
    this._emitStatus(botId);
    return { ok: true, ...this.telegramPushSettings(botId), route: this.pushStatus(botId) };
  }

  /** 现在这条派单会往哪儿推。界面直接显示它，不让用户猜。 */
  pushStatus(botId) {
    const rec = this.data.bots[botId] || {};
    const route = this.pushRouteOf(botId);
    const hook = rec.webhook || {};
    const tg = (rec.notify && rec.notify.telegram) || {};
    return {
      channel: route.channel,
      target: route.channel === 'telegram' ? route.target : (route.target ? require('./connectors/webhook').publicUrl(route.target) : ''),
      label: route.label,
      text: pushRoute.describe(route),
      reason: route.reason,
      blocked: route.blocked || '',
      candidates: route.candidates,
      pending: pushOutbox.pending(rec.pushOutbox),
      lastError: (route.channel === 'webhook' ? hook.lastPushError : tg.lastPushError) || '',
      lastAt: (route.channel === 'webhook' ? hook.lastPushAt : tg.lastPushAt) || 0,
      // 两个出口各自的历史，界面要能分别显示
      webhook: { enabled: hook.pushTasks !== false, count: hook.pushCount || 0, lastError: hook.lastPushError || '' },
      telegram: { enabled: tg.pushTasks !== false, count: tg.pushCount || 0, lastError: tg.lastPushError || '' }
    };
  }

  /**
   * 往外投一条：按出口走对应的连接器。
   * Telegram 不要求渠道正在轮询（发消息只需要 Token + chatId），所以推送不依赖「在线」——
   * 这也正是「人不在电脑前」时最需要的那条路。
   */
  async _deliver(channel, botId, target, text) {
    if (channel === 'webhook') return this.sendOut(botId, text);
    if (channel === 'telegram') return this.sendToTelegram(botId, target, text);
    return { ok: false, code: 'E_NO_ROUTE', message: '没有可用的通知出口' };
  }

  /** 主动往一个 Telegram 会话发一条（不经过轮询循环）。 */
  async sendToTelegram(botId, chatId, text) {
    const t = String(chatId == null ? '' : chatId).trim();
    if (!pushRoute.CHAT_ID_RE.test(t)) return { ok: false, code: 'E_CONNECTOR_TARGET', message: 'Chat ID 不可用' };
    const token = this.secrets.get(botId, 'telegram');
    if (!token) return { ok: false, code: 'E_TG_TOKEN', message: 'Telegram Token 已丢失，请重新连接' };
    const body = String(text == null ? '' : text);
    if (!body.trim()) return { ok: false, message: '消息是空的，没有发送' };
    // 正在轮询就复用那条连接（少建一个对象，也少一次 keep-alive 握手）
    const st = this.running.get(botId);
    let conn = st && !st.stopped && st.conn ? st.conn : null;
    try {
      if (!conn) conn = connectors.create('telegram', { token }, this._connOpts());
      const result = await conn.send({ text: body, to: t });
      if (result && result.ok) return { ok: true, parts: result.parts || 1, target: t };
      return { ok: false, code: (result && result.code) || 'E_SEND', message: (result && result.message) || '发送失败', sentParts: result && result.sentParts };
    } catch (e) {
      return { ok: false, code: e.code || 'E_SEND', message: e.message || '发送失败' };
    }
  }

  /**
   * 派单结束自动推一条。
   * @returns {Promise<{ok:boolean, skipped?:string, channel?:string, queued?:boolean, message?:string, text?:string}>}
   *   skipped 表示「本来就不该推」（没配出口 / 关了 / 已推过 / 没结束），不是失败；
   *   queued=true 表示这次没发出去，已进重投队列（不算成功，但也不是终局）。
   */
  async pushTaskResult(botId, task, opts) {
    return this.pushResults(botId, [task], opts);
  }

  /**
   * 一批派单结束，合成一条推出去（单件时逐字等同 `pushTaskResult` 的老格式）。
   *
   * 什么时候攒批由调用方决定（`src/task-push.js` 的 shouldFlush：同 bot 还有排队/在跑的就先攒着）。
   * 这一层只管三件事：
   * 1. **一条消息只开一次口**：整批共用一个出口（群或 Telegram），不按件分头推；
   * 2. **记账按「消息」算**：`pushCount` 是发出去几条消息，不是几件活 —— 界面写「已推 N 条」，
   *    数的是消息，否则一条摘要会被算成 10 条；
   * 3. **失败整批进重投队列**：摘要是一条消息，拆开重投会变成几条碎片，人反而看不懂。
   */
  async pushResults(botId, tasks, opts) {
    const rec = this.data.bots[botId] || this.record(botId);
    const route = this.pushRouteOf(botId);
    const list = (Array.isArray(tasks) ? tasks : [tasks]).filter(Boolean);
    if (!list.length) return { ok: false, skipped: 'status', message: taskPush.skipText('status'), taskIds: [] };

    // 一件一件过判重：这一批里可能有的已经推过（重试过的那件），不能重复计入
    const ready = list.filter((t) => taskPush.decide(t, route).push);
    if (!ready.length) {
      const d = taskPush.decide(list[0], route);
      return { ok: false, skipped: d.reason, message: taskPush.skipText(d.reason), taskIds: [] };
    }

    const o = opts || {};
    // 单件的老调用方式是 `{file}`（一个文件名），批量是 `{files}`（taskId → 文件名）。两种都认。
    const files = Object.assign({}, o.files || {});
    if (o.file && ready.length === 1 && ready[0].id) files[ready[0].id] = o.file;
    const text = taskPush.formatDigest(ready, { botName: o.botName, files });
    const result = await this._deliver(route.channel, botId, route.target, text);
    const at = Date.now();
    this._markPush(botId, route.channel, result.ok, result.message);

    // 首次失败就进重投队列：网络抖一下不该让这条结论永远消失。
    // 入队后立刻按「第 1 次失败」结算 —— 首投已经用掉了第 1 次机会，退避从 5 秒起算，
    // 不会出现「刚失败下一拍又撞一次」的连撞。
    let queued = false;
    if (!result.ok) {
      const ids = ready.map((t) => (t && t.id) || '').filter(Boolean);
      const out = pushOutbox.add(rec.pushOutbox, {
        botId,
        // 单件沿用 taskId（重投成功才能把印记补回那件任务上）；多件用合成键，一条摘要只排一次
        taskId: ready.length === 1 ? (ready[0].id || '') : ('batch:' + ids.join(',')),
        channel: route.channel,
        // 群 webhook 地址里带 key，属凭据：不落 channels.json，重投时从 secrets 重新取
        target: route.channel === 'telegram' ? route.target : '',
        text
      }, at);
      if (!out.duplicate) {
        rec.pushOutbox = out.queue;
        const key = ready.length === 1 ? (ready[0].id || '') : ('batch:' + ids.join(','));
        const entry = rec.pushOutbox.find((x) => x.botId === botId && x.taskId === key && x.channel === route.channel);
        if (entry) rec.pushOutbox = pushOutbox.settle(rec.pushOutbox, entry.id, result, at).queue;
        queued = true;
        if (out.dropped.length) this.log('push outbox full, dropped ' + out.dropped.length);
      }
    }
    this._persist();
    this._emitStatus(botId);
    return {
      ...result,
      channel: route.channel,
      target: route.target,
      queued,
      text,
      count: ready.length,
      taskIds: ready.map((t) => (t && t.id) || '')
    };
  }

  /** 内部：解析出口（`pushStatus` 也要用，抽出来免得两处口径不一致）。 */
  pushRouteOf(botId) {
    const rec = this.data.bots[botId] || {};
    return pushRoute.resolve({
      webhook: rec.webhook || null,
      webhookUrl: rec.webhook ? this.secrets.get(botId, 'webhook') : '',
      telegram: (rec.notify && rec.notify.telegram) || null,
      telegramToken: !!this.secrets.get(botId, 'telegram'),
      allowedChatIds: Array.isArray(rec.allowedChatIds) ? rec.allowedChatIds : []
    });
  }

  /** 记一笔推送结果到对应出口的历史里（群与 Telegram 各记各的）。 */
  _markPush(botId, channel, ok, error) {
    const rec = this.data.bots[botId];
    if (!rec) return;
    const at = Date.now();
    if (channel === 'webhook' && rec.webhook) {
      rec.webhook.pushCount = (rec.webhook.pushCount || 0) + (ok ? 1 : 0);
      rec.webhook.lastPushAt = ok ? at : (rec.webhook.lastPushAt || 0);
      rec.webhook.lastPushError = ok ? '' : (error || '推送失败');
    } else if (channel === 'telegram') {
      rec.notify = rec.notify || {};
      rec.notify.telegram = Object.assign({ pushTasks: true, chatId: '' }, rec.notify.telegram || {});
      rec.notify.telegram.pushCount = (rec.notify.telegram.pushCount || 0) + (ok ? 1 : 0);
      rec.notify.telegram.lastPushAt = ok ? at : (rec.notify.telegram.lastPushAt || 0);
      rec.notify.telegram.lastPushError = ok ? '' : (error || '推送失败');
    }
  }

  /**
   * 重投一次（主进程定时器与渠道恢复时都调它）。
   *
   * 「先取一条、发一条、再落盘」而不是「一次刷完」：一条卡住不该拖住后面的；
   * 每条投递完立刻落盘，关掉 App 也不会把 attempts 丢掉导致无限重试。
   * @returns {Promise<{tried:number, sent:number, dead:number}>}
   */
  async retryPushes(now) {
    const at = now || Date.now();
    let tried = 0;
    let sent = 0;
    let dead = 0;
    const ids = Object.keys(this.data.bots);
    for (const botId of ids) {
      const rec = this.data.bots[botId];
      if (!rec || !Array.isArray(rec.pushOutbox) || !rec.pushOutbox.length) continue;
      let guard = 0;
      let touched = false;
      for (;;) {
        if (guard >= pushOutbox.LIMITS.items) break;
        const item = pushOutbox.next(rec.pushOutbox, at);
        if (!item) break;
        guard += 1;
        tried += 1;
        // 目标在投递时才解析：群地址/Telegram 目标可能已经换过，重投要发到「现在」的地方，
        // 但出口本身不能换（群失败改成推 Telegram，会让人以为群已经收到了）。
        const route = this.pushRouteOf(botId);
        let result;
        if (!route.channel || route.channel !== item.channel) {
          result = { ok: false, abandon: true, message: '通知出口已经改了（现在：' + (route.text || '没有出口') + '），这条不再投递' };
        } else {
          try {
            result = await this._deliver(route.channel, botId, route.target, item.text);
          } catch (e) {
            result = { ok: false, message: '重投时出错：' + e.message };
          }
        }
        const settled = pushOutbox.settle(rec.pushOutbox, item.id, result, at);
        rec.pushOutbox = settled.queue;
        touched = true;
        if (result.ok) {
          sent += 1;
          this._markPush(botId, item.channel, true, '');
        } else if (settled.dead) {
          dead += 1;
          this._markPush(botId, item.channel, false, result.message || '推送失败');
        }
        this._persist();
        this.emit('push', {
          botId,
          taskId: item.taskId,
          channel: item.channel,
          ok: !!result.ok,
          dead: !!settled.dead,
          attempts: (settled.entry && settled.entry.attempts) || 0,
          pending: pushOutbox.pending(rec.pushOutbox),
          message: result.ok ? '' : (result.message || '推送失败'),
          retried: true,
          at
        });
        // 失败就别在这次里对着同一个出口连撞
        if (!result.ok) break;
      }
      if (touched) this._emitStatus(botId);
    }
    return { tried, sent, dead };
  }

  /** 解绑群机器人：先把状态摘掉，再清凭据；两步都不成功就如实说 */
  unbindWebhook(botId) {
    const rec = this.data.bots[botId];
    if (!rec || !rec.webhook) return { ok: false, message: '这个机器人没有绑定群机器人' };
    const prev = rec.webhook;
    rec.webhook = null;
    const cleared = this.secrets.get(botId, 'webhook') ? this.secrets.remove(botId, 'webhook') : true;
    if (!this._persist()) {
      rec.webhook = prev;
      return { ok: false, message: '解绑状态保存失败，绑定仍在' };
    }
    this._emitStatus(botId);
    if (!cleared) return { ok: true, message: '已解绑，但地址可能还留在凭据文件里，请检查数据目录权限' };
    return { ok: true };
  }

  start(botId, token, info) {
    const t = token || this.secrets.get(botId, 'telegram');
    if (!t) return false;
    if (this.running.has(botId)) {
      const cur = this.running.get(botId);
      if (!cur.stopped && cur.token === t) return true;
      this.stop(botId);
    }
    const st = {
      botId,
      stopped: false,
      token: t,
      info: info || (this.data.bots[botId] || {}).info || null,
      lastError: '',
      conn: null,
      // 只用于掐断在跑的模型/执行器轮次；轮询的取消由连接器自己的 controller 负责
      controller: new AbortController()
    };
    this.running.set(botId, st);
    try {
      st.conn = connectors.create('telegram', { token: t }, this._connOpts());
    } catch (e) {
      this.log('connector create failed: ' + e.message);
      this.running.delete(botId);
      return false;
    }
    // 从 secrets.json 恢复的绑定没有内存里的 bot 身份，补一次 probe（界面要显示 @username）
    if (!st.info) {
      st.conn.probe().then((me) => {
        if (st.stopped || this.running.get(botId) !== st || !me.ok) return;
        st.info = { id: me.id, username: me.username || '', firstName: me.name || '' };
        const r = this.record(botId);
        r.info = st.info;
        this._persist();
        this._emitStatus(botId);
      }).catch(() => {});
    }
    const started = st.conn.start({
      getOffset: () => (this.data.bots[botId] || {}).offset || 0,
      onMessage: (update) => this._onUpdate(botId, st, update),
      // 每次轮询前重试待发队列：网络恢复后没发出去的回复不用等用户再说一句
      onTick: () => this._flushOutbox(botId, st),
      onError: (err) => this._onChannelError(botId, st, err),
      onRecover: () => this._onChannelRecover(botId, st)
    });
    if (!started.ok) {
      this.log('connector start failed: ' + started.message);
      st.lastError = started.message || '渠道启动失败';
      const r = this.data.bots[botId];
      if (r) { r.lastError = st.lastError; this._persist(); }
      this.running.delete(botId);
      this._emitStatus(botId, { lastError: st.lastError });
      return false;
    }
    this._emitStatus(botId);
    return true;
  }

  stop(botId) {
    const st = this.running.get(botId);
    if (!st) return false;
    st.stopped = true;
    if (st.controller) st.controller.abort();
    if (st.conn) { const done = st.conn.stop(); if (done && done.catch) done.catch(() => {}); }
    this.running.delete(botId);
    this._emitStatus(botId, { running: false });
    return true;
  }

  stopAll() {
    Array.from(this.running.keys()).forEach((id) => this.stop(id));
  }

  /**
   * 按当前数据状态对齐：有 Token 的开，其余停。
   *
   * 判据是**凭据**而不是 `bots.json` 里那个 `channels.telegram.connected` 镜像：
   * 镜像由渲染层回存，App 被杀 / 回存失败时它就是过期的，而「重启后渠道悄悄不再收消息」
   * 是最难发现的一类故障（人以为机器人在值班，其实它没在听）。Token 只在绑定成功时写入、
   * 解绑时删除，所以「有 Token」就是「这个机器人接过渠道」的唯一可信信号。
   */
  sync(bots) {
    const list = Array.isArray(bots) ? bots : [];
    const wanted = new Set();
    list.forEach((b) => {
      if (!b || !b.id) return;
      const token = this.secrets.get(b.id, 'telegram');
      if (token) { wanted.add(b.id); this.start(b.id, token); }
    });
    Array.from(this.running.keys()).forEach((id) => {
      if (!wanted.has(id)) this.stop(id);
    });
    return Array.from(wanted);
  }

  /* ---------------- 收件回执（防重放） ----------------
   * 轮询本身在连接器里，这里只做「先记账再执行」：
   * 先写 receipt + 推进 offset 并落盘，然后才调模型/执行器。
   * 崩溃后重启：offset 已经推进 → 不会重复消费；receipt 还是 processing → 标 interrupted，
   * 不重放可能已经产生副作用的动作。
   */

  async _onUpdate(botId, st, u) {
    if (st.stopped) return;
    const rec = this.record(botId);
    if (u.update_id < (rec.offset || 0)) return;
    const receiptId = String(u.update_id);
    rec.receipts = rec.receipts || {};
    if (rec.receipts[receiptId]) return;
    rec.receipts[receiptId] = { status: 'processing', at: Date.now() };
    rec.offset = Math.max(rec.offset || 0, u.update_id + 1);
    if (!this._persist()) { this.stop(botId); throw new Error('渠道收件记录未保存，已停止执行'); }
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

  /** 轮询出错：致命错误（Token 失效）直接停，其余记状态等连接器退避重试 */
  _onChannelError(botId, st, err) {
    if (st.stopped) return;
    const message = (err && err.message) || '渠道出错';
    st.lastError = message;
    const rec = this.data.bots[botId];
    if (rec) { rec.lastError = message; this._persist(); }
    this._emitStatus(botId, { lastError: message });
    if (err && err.fatal) this.stop(botId);
  }

  /** 出错后第一次成功轮询：把状态清掉，别让界面长期挂着一句旧的错 */
  _onChannelRecover(botId, st) {
    if (st.stopped) return;
    const rec = this.data.bots[botId];
    const dirty = st.lastError || (rec && rec.lastError);
    st.lastError = '';
    if (rec) rec.lastError = '';
    if (dirty) { this._persist(); this._emitStatus(botId, { lastError: '' }); }
    // 网络刚恢复，是重投的最佳时机（比等定时器更快，也不依赖用户再说话）
    if (rec && Array.isArray(rec.pushOutbox) && rec.pushOutbox.length) {
      this.retryPushes().catch((e) => this.log('retryPushes failed: ' + e.message));
    }
  }

  /* ---------------- 单条消息 ---------------- */

  async _handleUpdate(botId, st, update, opts) {
    const msg = update.message;
    if (!msg || !msg.chat) return;
    const chatId = msg.chat.id;

    // 渠道还在跑，但它的主人已经不在了（被删除 / 从别的设备同步过来时缺失）：
    // 交给主 bot 接手，而不是把用户的消息悄悄丢掉或只回一句「连接失效」。
    // 允许名单不会被兜底绕过 —— 主 bot 没被授权接收这个会话时明确说清。
    if (!this._bot(botId)) {
      const home = primary.receiver(this.getState(), botId);
      if (!home.botId) {
        await this._send(st, chatId, '这个机器人已经被删除了，连接失效。');
        this.stop(botId);
        return;
      }
      const o = opts || {};
      if (!o.adoptedFrom && !this._allowed(home.botId, chatId)) {
        await this._send(st, chatId, '这个渠道原来的机器人已被删除；主 bot 还没被授权接收这里的消息，请在桌面端把这个会话加进允许名单。');
        return;
      }
      this.log('渠道消息的主人已不存在，交给主 bot：' + home.botId + '（来自 ' + botId + '）');
      return this._handleUpdate(home.botId, st, update, { adoptedFrom: o.adoptedFrom || botId });
    }

    const rec = this.record(botId);
    const key = String(chatId);
    const text = String(msg.text || '').trim();
    if (/^\/(start|help)(?:@\w+)?\b/.test(text)) {
      await this._send(st, chatId, 'OpenBot 已连接。你的 Chat ID：' + chatId + '\n请在桌面端将此 ID 加入允许列表，再开始聊天。');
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
        updatedAt: Date.now(),
        // 这个会话是从别的机器人手里接过来的，记账留痕
        ...(opts && opts.adoptedFrom ? { adoptedFrom: opts.adoptedFrom } : {})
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

  /** 连接器选项：apiBase 只在测试里指向本地假 Telegram，日志接到 hub 的 log */
  _connOpts() {
    const o = { log: (m) => this.log(m) };
    if (this.tgApi) o.apiBase = this.tgApi;
    return o;
  }

  /** 发消息（失败不抛出，只记状态——发不出去不该把轮询打断） */
  async _send(st, chatId, text) {
    if (st.stopped || !st.conn) return null;
    let result;
    try {
      result = await st.conn.send({ text, to: chatId });
    } catch (e) {
      result = { ok: false, message: e.message || '发送失败' };
    }
    if (result && result.ok) return result;
    st.lastError = (result && result.message) || '发送失败';
    this.emit('status', { ...this.status(st.botId), lastError: st.lastError });
    return null;
  }

  _typing(st, chatId) {
    if (st.stopped || !st.conn) return;
    try {
      const p = st.conn.typing(chatId);
      if (p && p.catch) p.catch(() => {});
    } catch (_) { /* 状态类请求失败不打断主流程 */ }
  }

  async _queueReply(botId, st, chatId, text) {
    const rec = this.record(botId);
    const before = Array.isArray(rec.outbox) ? rec.outbox : [];
    if (before.length >= 200) throw new Error('渠道待发送队列已满，请先恢复网络连接');
    rec.outbox = before.concat({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), chatId, text, retryAt: 0 });
    if (!this._persist()) { rec.outbox = before; this.stop(botId); throw new Error('回复未能保存，已停止发送'); }
    await this._flushOutbox(botId, st);
  }

  async _flushOutbox(botId, st) {
    const rec = this.record(botId);
    while (!st.stopped && rec.outbox && rec.outbox.length) {
      const item = rec.outbox[0];
      if (item.retryAt > Date.now()) break;
      if (!this._allowed(botId, item.chatId)) { rec.outbox.shift(); this._persist(); continue; }
      const sent = await this._send(st, item.chatId, item.text);
      if (!sent) { item.retryAt = Date.now() + 3000; this._persist(); break; }
      rec.outbox.shift();
      this._persist();
    }
  }

  /** 一轮完整回复：组装上下文 → 模型 → 回消息 → 收尾（摘要 / 截断） */
  async _turn(botId, st, chat) {
    if (st.stopped) return;
    const bot = this._bot(botId);
    const chatId = chat.chatId;

    if (!bot) {
      await this._send(st, chatId, '这个机器人已经被删除了，连接失效。');
      this.stop(botId);
      return;
    }
    if (!this._allowed(botId, chatId)) return;
    let eff;
    try { eff = this.config.effective(bot.agent ? undefined : bot.providerId); }
    catch (e) { await this._queueReply(botId, st, chatId, '模型服务配置不可用：' + e.message); return; }
    if (!bot.agent && !eff.apiKey) {
      const hint = '桌面端还没填 API Key，我暂时没法回答。填好之后直接再发一次就行。';
      await this._queueReply(botId, st, chatId, hint);
      chat.messages.push({ role: 'bot', text: hint, ts: Date.now() });
      this._persist();
      this.emit('message', { botId, dir: 'out', chatId, title: chat.title, text: hint, ts: Date.now() });
      return;
    }

    const view = {
      persona: bot.persona,
      skills: bot.skills || [],
      memory: bot.memory || {},
      files: bot.files || [],
      messages: chat.messages,
      summary: chat.summary
    };
    const ctx = context.assemble(view);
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
        : Promise.reject(new Error('本机执行器尚未就绪'))) : await llm.chatOnce({
        apiKey: eff.apiKey,
        baseUrl: eff.baseUrl,
        model: bot.model,
        temperature: typeof bot.temperature === 'number' ? bot.temperature : 0.7,
        messages: ctx.messages,
        maxTokens: 1200,
        signal: controller.signal
      });
      reply = String(out.text || '').trim();
      if (this.onUsage) {
        try {
          this.onUsage({ botId, kind: 'channel', model: out.model || bot.model, usage: out.usage || null });
        } catch (_) {}
      }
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
      this._summarize(bot, chat, ctx).catch(() => {});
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
    const eff = this.config.effective(bot.providerId);
    if (!eff.apiKey) return;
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
    const text = String(out.text || '').trim();
    if (this.onUsage) {
      try { this.onUsage({ botId: bot.id, kind: 'summary', model: out.model || bot.model, usage: out.usage || null }); }
      catch (_) {}
    }
    if (!text) return;
    chat.summary = { text, upTo: ctx.stats.splitAt, ts: Date.now() };
    this._persist();
    this._emitStatus(bot.id);
  }
}

module.exports = { ChannelHub, KEEP_MESSAGES, VERSION, chatIds };
