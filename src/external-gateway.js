'use strict';

// Ingress owns identity/routing and durable receipts; existing Bot/Task runtimes
// continue to own model calls and delegation. No platform SDK belongs here.
const crypto = require('crypto');
const path = require('path');
const { readJson, writeJson, validBotId } = require('./persistence');
const { ExternalExecutor } = require('./external-executor');
const { primaryIdentity } = require('./primary-identity');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const terminal = status => ['done', 'failed', 'canceled', 'interrupted'].includes(status);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
function fail(message, code, status = 400) { throw Object.assign(new Error(message), { code, status }); }
function text(value, field, max = 160) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/u.test(value)) fail('字段无效：' + field, 'INVALID_INTEGRATION_REQUEST');
  return value;
}
function exact(value, fields) {
  if (!plain(value) || Object.keys(value).some(key => !fields.includes(key))) fail('接入参数无效或含未允许字段', 'INVALID_INTEGRATION_REQUEST');
}

class ExternalGateway {
  constructor({ runtime, executor, parallel = 2 }) {
    this.runtime = runtime;
    this.file = path.join(runtime.home, 'external', 'gateway.json');
    const loaded = readJson(this.file, { version: 1, bindings: [], requests: {}, jobs: [], sessions: {} },
      value => value && value.version === 1 && Array.isArray(value.bindings) && plain(value.requests) && Array.isArray(value.jobs) && plain(value.sessions));
    this.data = loaded.value; this.warning = loaded.warning; this.closed = false;
    this.executor = executor || new ExternalExecutor({ runtime });
    this.parallel = Math.max(1, Math.min(Number(parallel) || 2, 4));
    this.active = new Map(); this.sessionLocks = new Set();
    let changed = false;
    for (const job of this.data.jobs) if (!terminal(job.status)) {
      job.status = 'interrupted'; job.updatedAt = Date.now();
      job.error = { code: 'RESTART_INTERRUPTED', message: '上次运行已中断；不会自动重复执行。' }; changed = true;
    }
    if (changed && !this.warning) this.persist();
  }
  ready() {
    if (this.closed) fail('外部接入服务已关闭', 'INTEGRATIONS_CLOSED', 503);
    if (this.warning) fail('接入记录需要恢复，未启动任务', 'INTEGRATIONS_STORAGE_UNAVAILABLE', 503);
  }
  persist() { writeJson(this.file, this.data); }
  change(fn) {
    this.ready(); const old = structuredClone(this.data);
    let out;
    try { out = fn(); } catch (error) { this.data = old; throw error; }
    try { this.persist(); return out; }
    catch (_) {
      this.data = old; this.warning = '接入记录保存失败';
      for (const entry of this.active.values()) entry.controller.abort();
      fail('接入记录保存失败，已停止执行；请恢复存储后核对任务状态。', 'INTEGRATIONS_STORAGE_UNAVAILABLE', 503);
    }
  }
  publicBinding(binding) {
    const { tokenHash, ...out } = binding;
    return structuredClone(out);
  }
  bindings() { this.ready(); return this.data.bindings.map(binding => this.publicBinding(binding)); }
  createBinding(input) {
    exact(input, ['id', 'name', 'channel', 'allowedUsers', 'botId', 'allowTextDelegation', 'allowBrowserDelegation']);
    const id = text(input.id, 'id', 80);
    if (!validBotId(id) || !['mcp', 'feishu', 'weixin', 'hub'].includes(input.channel)) fail('入口标识或渠道无效', 'INVALID_INTEGRATION_REQUEST');
    if (this.data.bindings.some(binding => binding.id === id)) fail('入口已经存在，请使用独立标识', 'INTEGRATION_EXISTS', 409);
    if (!Array.isArray(input.allowedUsers) || !input.allowedUsers.length || input.allowedUsers.length > 100) fail('请显式配置允许的用户', 'ALLOWED_USERS_REQUIRED');
    const allowedUsers = [...new Set(input.allowedUsers.map(user => text(user, 'allowedUsers')))];
    if (input.allowTextDelegation !== undefined && typeof input.allowTextDelegation !== 'boolean') fail('文字委派授权必须是布尔值', 'INVALID_INTEGRATION_REQUEST');
    if (input.allowBrowserDelegation !== undefined && typeof input.allowBrowserDelegation !== 'boolean') fail('浏览器委派授权必须是布尔值', 'INVALID_INTEGRATION_REQUEST');
    if (input.botId !== undefined && (!validBotId(input.botId) || !this.runtime.state.bots.some(bot => bot.id === input.botId))) fail('指定机器人不存在', 'BOT_NOT_FOUND', 404);
    const token = 'obi_' + crypto.randomBytes(32).toString('base64url');
    const binding = { id, name: input.name ? text(input.name, 'name', 80) : id, channel: input.channel,
      target: input.botId ? { mode: 'fixed', botId: input.botId } : { mode: 'primary' },
      allowedUsers, allowTextDelegation: input.allowTextDelegation === true, allowBrowserDelegation: input.allowBrowserDelegation === true,
      enabled: true, createdAt: Date.now(), tokenHash: hash(token) };
    this.change(() => this.data.bindings.push(binding));
    return { ok: true, integration: this.publicBinding(binding), token };
  }
  authenticate(token) {
    this.ready();
    if (typeof token !== 'string' || !token.startsWith('obi_')) fail('接入凭据无效', 'UNAUTHORIZED', 401);
    const given = Buffer.from(hash(token), 'hex');
    const binding = this.data.bindings.find(value => value.enabled && /^[a-f0-9]{64}$/.test(value.tokenHash || '') &&
      crypto.timingSafeEqual(given, Buffer.from(value.tokenHash, 'hex')));
    if (!binding) fail('接入凭据无效或已撤销', 'UNAUTHORIZED', 401);
    return binding;
  }
  binding(id) {
    const binding = this.data.bindings.find(value => value.id === id && value.enabled);
    if (!binding) fail('入口已撤销', 'INTEGRATION_REVOKED', 403);
    return binding;
  }
  route(binding) {
    const id = binding.target.mode === 'primary' ? primaryIdentity(this.runtime.state).primaryBotId : binding.target.botId;
    const matches = this.runtime.state.bots.filter(value => value && value.id === id);
    if (!id || !matches.length) fail('请先设置可用的主 Bot 或指定 Bot', 'BOT_NOT_FOUND', 409);
    if (matches.length !== 1) fail('机器人身份重复，请先核对配置', 'BOT_IDENTITY_AMBIGUOUS', 409);
    return matches[0];
  }
  identity(binding) {
    this.ready(); const current = this.binding(binding.id);
    const primary = primaryIdentity(this.runtime.state);
    let bot = null;
    try { const selected = this.route(current); bot = { id: selected.id, name: selected.name, isPrimary: selected.id === primary.primaryBotId }; } catch (_) {}
    return { ok: true, integration: this.publicBinding(current), ...primary, bot };
  }
  revoke(id) {
    this.change(() => {
      const binding = this.binding(id); binding.enabled = false;
      for (const job of this.data.jobs) if (job.bindingId === id && !terminal(job.status)) {
        job.status = 'canceled'; job.updatedAt = Date.now();
        job.error = { code: 'INTEGRATION_REVOKED', message: '入口已撤销，任务已取消。' };
      }
    });
    for (const entry of this.active.values()) if (entry.bindingId === id) entry.controller.abort();
    return { ok: true };
  }
  cancelBindingJobs(ids) {
    if (!this.data.jobs.some(job => ids.has(job.bindingId) && !terminal(job.status))) return;
    this.change(() => {
      for (const job of this.data.jobs) if (ids.has(job.bindingId) && !terminal(job.status)) {
        Object.assign(job, { status: 'canceled', progress: '已取消', updatedAt: Date.now(),
          error: { code: 'PUBLICATION_POLICY_CHANGED', message: '发布工具授权已变化。' } });
      }
    });
    for (const entry of this.active.values()) if (ids.has(entry.bindingId)) entry.controller.abort();
  }
  publicJob(job) {
    return structuredClone(Object.fromEntries(['id', 'clientRequestId', 'botId', 'botName', 'status', 'progress', 'text', 'sources', 'error', 'createdAt', 'updatedAt']
      .filter(key => job[key] !== undefined).map(key => [key, job[key]])));
  }
  submit(binding, input, options = {}) {
    this.ready(); const current = this.binding(binding.id);
    exact(input, ['requestId', 'conversationId', 'userId', 'text']);
    const requestId = text(input.requestId, 'requestId'), conversationId = text(input.conversationId, 'conversationId');
    const userId = text(input.userId, 'userId');
    if (!current.allowedUsers.includes(userId)) fail('该用户未获准使用此入口', 'USER_NOT_ALLOWED', 403);
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 6000 || input.text.includes('\u0000')) fail('消息应为 1–6000 字符的文本', 'INVALID_INTEGRATION_REQUEST');
    const key = hash(JSON.stringify([current.id, userId, requestId]));
    const digest = hash(JSON.stringify([conversationId, input.text]));
    const saved = this.data.requests[key];
    if (saved) {
      const existing = this.data.jobs.find(job => job.id === saved.id);
      if (existing && options.beforeReceipt) options.beforeReceipt(existing);
      if (saved.digest !== digest) fail('相同请求标识已有不同内容，未重复执行', 'REQUEST_CONFLICT', 409);
      if (!existing) fail('该请求已归档，未重新执行', 'REQUEST_ARCHIVED', 410);
      return { ok: true, duplicate: true, request: this.publicJob(existing) };
    }
    if (Object.keys(this.data.requests).length >= 10000) fail('接入回执已达上限，请先归档数据', 'INTEGRATION_RECEIPTS_FULL', 503);
    if (this.data.jobs.filter(job => !terminal(job.status)).length >= 40) fail('任务队列已满', 'INTEGRATION_QUEUE_FULL', 429);
    const bot = this.route(current), now = Date.now();
    // Server adapters may check their own authenticated principal and quotas.
    // Existing receipts/conflicts above never invoke this hook or execute again.
    if (options.beforeEnqueue) options.beforeEnqueue(bot);
    const sessionKey = hash(JSON.stringify([current.id, userId, conversationId, bot.id]));
    const job = { id: 'ext_' + crypto.randomUUID(), clientRequestId: requestId, bindingId: current.id, userId, conversationId, sessionKey,
      botId: bot.id, botName: bot.name, status: 'queued', progress: '排队中', instruction: input.text,
      createdAt: now, updatedAt: now, text: '' };
    this.change(() => {
      this.data.requests[key] = { id: job.id, digest };
      this.data.jobs.push(job);
      if (this.data.jobs.length > 300) this.data.jobs = this.data.jobs.filter(item => !terminal(item.status) || item.id === job.id ||
        this.data.jobs.indexOf(item) >= this.data.jobs.length - 250);
    });
    queueMicrotask(() => this.pump());
    return { ok: true, duplicate: false, request: this.publicJob(job) };
  }
  get(binding, id, options = {}) {
    this.ready(); const current = this.binding(binding.id);
    exact(options, ['userId']);
    const userId = options.userId === undefined ? null : text(options.userId, 'userId');
    if (userId && !current.allowedUsers.includes(userId)) fail('该用户未获准使用此入口', 'USER_NOT_ALLOWED', 403);
    const job = this.data.jobs.find(value => value.id === id && value.bindingId === binding.id && (!userId || value.userId === userId));
    if (!job) fail('没有这个入口的任务', 'REQUEST_NOT_FOUND', 404);
    return { ok: true, request: this.publicJob(job) };
  }
  cancel(binding, id, options = {}) {
    const result = this.get(binding, id, options);
    if (terminal(result.request.status)) return result;
    this.change(() => {
      const job = this.data.jobs.find(value => value.id === id && value.bindingId === binding.id &&
        (options.userId === undefined || value.userId === options.userId));
      Object.assign(job, { status: 'canceled', updatedAt: Date.now(), progress: '已取消' });
    });
    this.active.get(id)?.controller.abort();
    return this.get(binding, id, options);
  }
  conversation(binding, input) {
    this.ready(); const current = this.binding(binding.id);
    exact(input, ['userId', 'conversationId']);
    const userId = text(input.userId, 'userId'), conversationId = text(input.conversationId, 'conversationId');
    if (!current.allowedUsers.includes(userId)) fail('该用户未获准使用此入口', 'USER_NOT_ALLOWED', 403);
    const bot = this.route(current);
    const turns = this.data.jobs.filter(job => job.bindingId === current.id && job.userId === userId &&
      job.conversationId === conversationId && job.botId === bot.id).slice(-30)
      .map(job => ({ ...this.publicJob(job), instruction: job.instruction }));
    return { ok: true, conversationId, bot: { id: bot.id, name: bot.name }, turns };
  }
  sync() {
    for (const [id, entry] of this.active) {
      try { if (this.route(this.binding(entry.bindingId)).id !== entry.botId) entry.controller.abort(); }
      catch (_) { entry.controller.abort(); }
    }
    this.pump();
  }
  pump() {
    if (this.closed || this.warning) return;
    for (const job of this.data.jobs) {
      if (this.active.size >= this.parallel) break;
      if (job.status !== 'queued' || this.sessionLocks.has(job.sessionKey)) continue;
      const controller = new AbortController();
      this.active.set(job.id, { controller, bindingId: job.bindingId, botId: job.botId });
      this.sessionLocks.add(job.sessionKey);
      const promise = this.execute(job.id, controller.signal).catch(() => {}).finally(() => {
        this.active.delete(job.id); this.sessionLocks.delete(job.sessionKey); this.pump();
      });
      this.active.get(job.id).promise = promise;
    }
  }
  async execute(id, signal) {
    const find = () => this.data.jobs.find(job => job.id === id);
    let job = find();
    try {
      const binding = this.binding(job.bindingId);
      if (this.route(binding).id !== job.botId) fail('主 Bot 已变化，请重新交办', 'BOT_ROUTE_CHANGED', 409);
      const allowTextDelegation = binding.allowTextDelegation === true;
      const allowBrowserDelegation = binding.allowBrowserDelegation === true;
      const guard = () => {
        this.ready();
        if (signal.aborted || terminal(find().status)) fail('任务已停止', 'EXTERNAL_CANCELED', 409);
        const current = this.binding(binding.id);
        if (this.route(current).id !== job.botId) fail('主 Bot 已变化，请重新交办', 'BOT_ROUTE_CHANGED', 409);
        if ((allowTextDelegation && current.allowTextDelegation !== true) ||
            (allowBrowserDelegation && current.allowBrowserDelegation !== true)) fail('委派权限已收回', 'DELEGATION_REVOKED', 403);
        return true;
      };
      this.change(() => Object.assign(find(), { status: 'running', progress: '处理中', updatedAt: Date.now() }));
      const history = this.data.sessions[job.sessionKey]?.messages || [];
      const out = await this.executor.execute({ id, botId: job.botId, bindingId: binding.id, signal,
        messages: [...history, { role: 'user', text: job.instruction, ts: job.createdAt }],
        allowTextDelegation, allowBrowserDelegation, guard,
        origin: { bindingId: binding.id, channel: binding.channel, userId: job.userId, conversationId: job.conversationId },
        onProgress: progress => {
          if (signal.aborted || terminal(find().status)) return;
          const label = plain(progress) ? ({ executing: '处理中', delegating: '正在协作', summarizing: '正在汇总',
            'waiting-approval': '等待批准', 'waiting-control': '等待连接或结束接管' }[progress.phase] || '处理中')
            : String(progress || '处理中').slice(0, 120);
          try { this.change(() => Object.assign(find(), { progress: label, updatedAt: Date.now() })); }
          catch (_) { this.active.get(id)?.controller.abort(); }
        } });
      job = find();
      if (signal.aborted || terminal(job.status)) return;
      guard();
      if (typeof out?.text !== 'string' || !out.text.trim()) fail('未生成有效结果', 'EXTERNAL_TURN_INCOMPLETE');
      this.change(() => {
        const answer = out.text.slice(0, 20000);
        Object.assign(find(), { status: 'done', progress: '完成', text: answer, updatedAt: Date.now(),
          ...(out.sources?.length ? { sources: out.sources } : {}) });
        const messages = [...history, { role: 'user', text: job.instruction, ts: job.createdAt }, { role: 'bot', text: answer, ts: Date.now() }];
        let chars = 0;
        const kept = [];
        for (const message of messages.slice(-60).reverse()) {
          if (chars + message.text.length > 32000 && kept.length >= 2) break;
          chars += message.text.length; kept.unshift(message);
        }
        this.data.sessions[job.sessionKey] = { messages: kept, updatedAt: Date.now() };
        const oldest = Object.entries(this.data.sessions).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
        for (const [key] of oldest.slice(0, Math.max(0, oldest.length - 200))) if (!this.sessionLocks.has(key)) delete this.data.sessions[key];
      });
    } catch (error) {
      if (terminal(find().status)) return;
      try {
        this.change(() => Object.assign(find(), { status: signal.aborted ? 'canceled' : 'failed', progress: signal.aborted ? '已取消' : '未完成', updatedAt: Date.now(),
          error: { code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'EXTERNAL_EXECUTION_FAILED',
            message: '本次任务未完成；请检查 Bot 配置与授权，核对原任务后再决定是否重新交办。' } }));
      } catch (_) { this.warning = '接入任务状态保存失败'; }
    } finally {
      // An aborted non-cooperative runner may finish later; its output is never
      // published as success after cancel/revoke/shutdown.
      if (signal.aborted && !terminal(find().status)) {
        try { this.change(() => Object.assign(find(), { status: 'canceled', progress: '已取消', updatedAt: Date.now() })); }
        catch (_) { this.warning = '接入任务状态保存失败'; }
      }
    }
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      let failure;
      try {
        if (!this.warning) this.change(() => {
          for (const job of this.data.jobs) if (!terminal(job.status)) Object.assign(job, { status: 'interrupted', updatedAt: Date.now(), progress: '已中断' });
        });
      } catch (error) { failure = error; }
      this.closed = true;
      for (const entry of this.active.values()) entry.controller.abort();
      // Drain both ingress receipts and executor-owned writes, including on failure.
      const results = await Promise.allSettled([
        ...Array.from(this.active.values(), entry => entry.promise),
        Promise.resolve().then(() => this.executor.close?.())
      ]);
      if (failure) throw failure;
      const rejected = results.find(result => result.status === 'rejected');
      if (rejected) throw rejected.reason;
    })();
    return this.closePromise;
  }
}

module.exports = { ExternalGateway };
