'use strict';

// Owner CLI bridge: lets the local `openbot` command dispatch real text tasks
// to available desktop Bots over loopback with a private token file. Same
// execution policy as the published external service — text-only facade, no
// tools, no native CLI/ACP agents — but the desktop owner needs no
// publication/grant ceremony. Tasks run through the Bot's saved executor
// binding (dsh by default) and its configured provider API.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { timingSafeEqual } = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');

const BODY_LIMIT = 64 * 1024;
const TEXT_LIMIT = 20000;
const MAX_JOBS = 200;
const ACTIVE = new Set(['queued', 'running']);
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unknown']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const WORKBENCH_INPUT = ['requestId', 'botId', 'workbenchRevision', 'panelId', 'actionId', 'arguments'];

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077)) fail('PRIVATE_STATE_REQUIRED', '桥目录必须仅当前用户可访问。');
}

function loadJournal(file) {
  if (!fs.existsSync(file)) return [];
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 1024 * 1024) fail('PRIVATE_STATE_REQUIRED', '任务日志权限不安全，请删除后重试。');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const jobs = [];
  for (const line of lines.slice(-MAX_JOBS)) {
    try { const value = JSON.parse(line); if (plain(value) && typeof value.id === 'string') jobs.push(value); } catch (_) {}
  }
  return jobs;
}

class CliBridge {
  constructor(options = {}) {
    const home = options.home;
    if (!path.isAbsolute(home) || typeof options.getState !== 'function' || !options.config) fail('INVALID_HOST', 'CLI 桥需要可信宿主。');
    if (options.availabilityForBot && typeof options.availabilityForBot !== 'function') fail('INVALID_HOST', '可用性检查需要函数。');
    this.home = path.join(home, 'cli-bridge');
    this.getState = options.getState; this.config = options.config;
    this.availabilityForBot = options.availabilityForBot || (() => '');
    this.observeExecution = options.observeExecution || ((_options, execute) => execute());
    this.assertOpen = options.assertOpen || (() => {});
    this.beforeMutation = options.beforeMutation || (() => {});
    this.loadExecutor = options.loadExecutor || (() => require('./external-executor').ExternalExecutor);
    this.appVersion = options.appVersion || (() => 'unknown');
    // Optional bridge into the published bot-service token system: a function
    // returning [{grantId, botId, scopes, tokenHash}]. Grant tokens are then
    // accepted with exactly their recorded scopes and Bot visibility.
    if (options.grantAuthorizations !== undefined && typeof options.grantAuthorizations !== 'function') fail('INVALID_HOST', 'grantAuthorizations 需要函数。');
    if (options.benchmarkAction !== undefined && typeof options.benchmarkAction !== 'function') fail('INVALID_HOST', 'benchmarkAction 需要函数。');
    this.nativeAdapter = options.nativeAdapter || null;
    this.publicationAdmin = options.publicationAdmin;
    this.benchmarkAction = options.benchmarkAction || null;
    this.workbench = options.workbench || null;
    this.knowledge = options.knowledge;
    this.grantAuthorizations = options.grantAuthorizations || (() => []);
    this.maxConcurrent = Number.isInteger(options.maxConcurrent) && options.maxConcurrent > 0 ? Math.min(options.maxConcurrent, 8) : 2;
    this.tokenFile = path.join(this.home, 'token');
    this.endpointFile = path.join(this.home, 'endpoint.json');
    this.journalFile = path.join(this.home, 'jobs.jsonl');
    this.jobs = new Map();
    this.server = null; this.executor = null; this.closing = false;
    for (const job of loadJournal(this.journalFile)) {
      // A task that was still running when the app stopped has an unknown
      // outcome: report it honestly and never re-run it automatically.
      if (ACTIVE.has(job.status)) this.jobs.set(job.id, { ...job, status: 'unknown', errorCode: 'CLI_RESTART_UNKNOWN', updatedAt: Date.now() });
      else this.jobs.set(job.id, job);
    }
  }

  ready() {
    if (this.closing) fail('SERVICE_CLOSED', 'CLI 桥已关闭。');
    this.assertOpen();
  }

  availabilityOf(bot) {
    try { return this.availabilityForBot(bot) || ''; }
    catch (_) { return 'MODEL_UNCONFIGURED'; }
  }

  bots(principal = { kind: 'owner' }) {
    return (this.getState().bots || []).map(bot => ({ id: bot.id, name: bot.name || bot.id,
      harness: bot.harness || '', model: bot.model || '', providerId: bot.providerId || '',
      agentId: bot.agent?.id || null, nativeModel: bot.agent?.model || '', executionLocation: bot.executionLocation || 'local',
      textAvailable: !this.availabilityOf(bot), workspaceAvailable: principal.kind === 'owner' && this.nativeAdapter?.available(bot) === true,
      available: !this.availabilityOf(bot) || principal.kind === 'owner' && this.nativeAdapter?.available(bot) === true,
      reason: this.availabilityOf(bot) || null,
      workspacePolicy: principal.kind === 'owner' ? 'owner-only; existing directory; saved native model; preflight required' : 'text-only; native workspace unavailable',
      workspaceSessionMode: principal.kind === 'owner' && bot.agent?.id ? (bot.workspaceBinding ? 'existing-workspace-lane' : 'oneshot') : null }));
  }

  resolveBot(reference) {
    if (typeof reference !== 'string' || !reference.trim()) fail('INVALID_ARGUMENT', '请用 -b 指定 Bot 名称或 ID。');
    const wanted = reference.trim();
    const bots = this.bots();
    const byId = bots.find(bot => bot.id === wanted);
    if (byId) return byId;
    const byName = bots.filter(bot => bot.name === wanted);
    if (byName.length === 1) return byName[0];
    const loose = bots.filter(bot => bot.name.toLowerCase() === wanted.toLowerCase());
    if (loose.length === 1) return loose[0];
    fail('BOT_NOT_FOUND', `没有找到 Bot “${wanted}”。用 openbot bots 查看可用列表。`);
  }

  requireBot(reference) {
    const entry = this.resolveBot(reference);
    const live = this.getState().bots?.find(bot => bot.id === entry.id);
    if (!live) fail('BOT_NOT_FOUND', 'Bot 已不存在，请重新选择。');
    const reason = this.availabilityOf(live);
    if (reason) fail(reason, `该 Bot 当前不能经 CLI 执行（${reason}）。`);
    return live;
  }

  journal(job) {
    try {
      fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.journalFile, JSON.stringify({ id: job.id, botId: job.botId, botName: job.botName,
        status: job.status, createdAt: job.createdAt, updatedAt: job.updatedAt, errorCode: job.errorCode || null }) + '\n', { mode: 0o600 });
    } catch (_) { this.journalError = true; }
  }

  snapshot(job) {
    const { controller, ...view } = job;
    return view;
  }

  async dispatch({ bot, text, workspace }, principal = { kind: 'owner' }) {
    this.ready();
    this.requireScope(principal, 'bot:invoke');
    // Visibility first: a grant principal must not learn anything about bots
    // outside its publication, including why they are unavailable.
    const entry = this.resolveBot(bot);
    this.requireOwnBot(principal, entry.id);
    if (workspace !== undefined) {
      if (principal.kind !== 'owner') fail('CLI_SCOPE_DENIED', '工程派单只允许本机 owner。');
      if (!this.nativeAdapter) fail('CLI_NATIVE_UNAVAILABLE', '原生工程入口尚未接线。');
      this.beforeMutation();
      return this.nativeAdapter.submit({ botId: entry.id, text, workspace }, principal);
    }
    const live = this.requireBot(bot);
    if (typeof text !== 'string' || !text.trim()) fail('INVALID_ARGUMENT', '任务内容不能为空。');
    if (text.length > TEXT_LIMIT) fail('INVALID_ARGUMENT', `任务内容最长 ${TEXT_LIMIT} 字符。`);
    this.beforeMutation();
    const running = [...this.jobs.values()].filter(job => ACTIVE.has(job.status)).length;
    if (running >= this.maxConcurrent) fail('CLI_BUSY', `已有 ${running} 个 CLI 任务在执行，请等待完成后再派发。`);
    const id = 'clitask_' + crypto.randomUUID();
    const job = { id, botId: live.id, botName: live.name || live.id, status: 'running', createdAt: Date.now(), updatedAt: Date.now(),
      authKind: principal.kind, grantId: principal.grantId || null,
      controller: new AbortController() };
    this.jobs.set(id, job);
    const finish = (status, extra = {}) => {
      if (TERMINAL.has(job.status)) return;
      job.status = status; job.updatedAt = Date.now(); Object.assign(job, extra);
      this.journal(job);
    };
    const guard = () => {
      this.ready();
      const current = this.getState().bots?.find(bot2 => bot2.id === live.id);
      if (!current) fail('BOT_NOT_FOUND', 'Bot 已在执行期间被删除。');
      const reason = this.availabilityOf(current);
      if (reason) fail(reason, 'Bot 的执行配置已改变。');
    };
    const execute = () => this.executor.execute({ id, botId: live.id, messages: [{ role: 'user', text }],
      signal: job.controller.signal, origin: { channel: 'cli' }, guard });
    setImmediate(() => {
      Promise.resolve().then(() => this.observeExecution({ botId: live.id, id, signal: job.controller.signal }, execute))
        .then(result => finish('completed', { result: { text: String(result.text || ''), usage: result.usage || null } }))
        .catch(error => finish(job.controller.signal.aborted ? 'canceled' : 'failed',
          { errorCode: error.code || 'CLI_EXECUTION_ERROR', errorMessage: String(error.message || error).slice(0, 300) }));
    });
    return this.snapshot(job);
  }

  task(id, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:read');
    if (this.nativeAdapter?.owns(id)) return this.nativeAdapter.get(id, principal);
    const job = this.jobs.get(id);
    if (!job) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
    this.requireOwnBot(principal, job.botId);
    return this.snapshot(job);
  }

  tasks({ bot, status, limit } = {}, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:read');
    let list = [...this.jobs.values(), ...(principal.kind === 'owner' && this.nativeAdapter ? this.nativeAdapter.list(principal) : [])]
      .sort((a, b) => b.createdAt - a.createdAt);
    if (principal.kind === 'grant') list = list.filter(job => job.botId === principal.botId);
    if (bot) { const entry = this.resolveBot(bot); list = list.filter(job => job.botId === entry.id); }
    if (status) { if (!TERMINAL.has(status) && !ACTIVE.has(status)) fail('INVALID_ARGUMENT', 'status 过滤无效。'); list = list.filter(job => job.status === status); }
    const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_JOBS) : 20;
    return list.slice(0, bounded).map(job => this.snapshot(job));
  }

  cancel(id, principal = { kind: 'owner' }) {
    this.requireScope(principal, 'bot:cancel');
    if (this.nativeAdapter?.owns(id)) {
      this.ready(); this.beforeMutation();
      return this.nativeAdapter.cancel(id, principal);
    }
    const job = this.jobs.get(id);
    if (!job) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
    this.requireOwnBot(principal, job.botId);
    if (TERMINAL.has(job.status)) return this.snapshot(job);
    job.controller.abort();
    return this.snapshot(job);
  }

  status(principal = { kind: 'owner' }) {
    const visible = [...this.jobs.values()].filter(job => principal.kind === 'owner' || job.botId === principal.botId);
    if (principal.kind === 'owner' && this.nativeAdapter) visible.push(...this.nativeAdapter.list(principal));
    const active = visible.filter(job => ACTIVE.has(job.taskBoardStatus || job.status));
    return { ok: true, running: Boolean(this.server), port: this.server?.address()?.port || null,
      appVersion: this.appVersion(), maxConcurrent: this.maxConcurrent,
      authKind: principal.kind, active: active.length, total: principal.kind === 'owner' ? visible.length : active.length,
      journalError: Boolean(this.journalError),
      tasks: [...active].map(job => this.snapshot(job)) };
  }

  async ensureToken() {
    privateDirectory(this.home);
    if (fs.existsSync(this.tokenFile)) {
      const stat = fs.lstatSync(this.tokenFile);
      if (!stat.isFile() || (stat.mode & 0o077)) fail('PRIVATE_STATE_REQUIRED', 'CLI token 权限不安全，请删除 token 文件后重试。');
      const token = fs.readFileSync(this.tokenFile, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{40,}$/.test(token)) fail('PRIVATE_STATE_REQUIRED', 'CLI token 内容无效，请删除后重试。');
      return token;
    }
    const token = 'obcli_' + crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(this.tokenFile, token + '\n', { flag: 'wx', mode: 0o600 });
    return token;
  }

  ensureExecutor() {
    if (this.executor) return this.executor;
    const owner = this;
    const runtimeHome = path.join(this.home, 'runtime');
    privateDirectory(runtimeHome);
    const runtime = { home: runtimeHome, config: this.config, name: 'OpenBot CLI bridge',
      // Text-only facade: CLI tasks never expose tools, other Bot identities,
      // desktop memory, attachments or workspace agents.
      get state() { const s = owner.getState(); return { version: s.version, primaryBotId: null,
        bots: (s.bots || []).filter(bot => !owner.availabilityOf(bot)).map(bot => ({ ...bot, toolsEnabled: false })), shared: { files: [], skills: [] } }; },
      store: { save() { fail('EXTERNAL_WRITE_DENIED', 'CLI 桥不允许写入桌面配置。'); } },
      contextOptions(bot) { return { directory: { bots: [bot], primaryBotId: null, hosts: [] },
        runtime: { platform: process.platform, executionLocation: 'local', connection: 'desktop', displayName: 'OpenBot CLI bridge' } }; } };
    const Executor = this.loadExecutor();
    const executor = new Executor({ runtime });
    const execute = executor.execute.bind(executor);
    executor.execute = options => this.observeExecution(options, () => execute({ ...options,
      allowTextDelegation: false, allowBrowserDelegation: false,
      guard: () => { owner.ready(); owner.requireBot(options.botId); options.guard?.(); } }));
    this.executor = executor;
    return executor;
  }

  authorize(req) {
    const header = req.headers.authorization || '';
    const match = /^Bearer (.+)$/.exec(header);
    if (!match) return null;
    const digest = crypto.createHash('sha256').update(match[1]).digest();
    if (this.token && timingSafeEqual(crypto.createHash('sha256').update(this.token).digest(), digest)) {
      return { kind: 'owner' };
    }
    for (const grant of this.grantAuthorizations()) {
      const expected = Buffer.from(grant.tokenHash, 'hex');
      if (expected.length === digest.length && timingSafeEqual(expected, digest)) {
        return { kind: 'grant', grantId: grant.grantId, botId: grant.botId, scopes: grant.scopes || [] };
      }
    }
    return null;
  }

  requireScope(principal, scope) {
    if (principal.kind === 'owner') return;
    if (!principal.scopes.includes(scope)) fail('CLI_SCOPE_DENIED', `该调用凭据缺少 ${scope} 权限。`);
  }

  requireOwnBot(principal, botId) {
    if (principal.kind === 'owner') return;
    if (principal.botId !== botId) fail('CLI_SCOPE_DENIED', '该调用凭据只能访问其发布对应的 Bot。');
  }

  respond(res, code, body) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  async readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) fail('INVALID_ARGUMENT', '请求体过大。');
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (_) { return fail('INVALID_ARGUMENT', '请求体不是有效 JSON。'); }
  }

  async start() {
    if (this.server) return this.status();
    this.ready();
    this.token = await this.ensureToken();
    this.ensureExecutor();
    const owner = this;
    const server = http.createServer((req, res) => {
      Promise.resolve().then(() => owner.route(req, res)).catch(error => {
        if (!res.headersSent) owner.respond(res, error.code === 'INVALID_ARGUMENT' || error.code === 'CLI_BUSY' ? 400 : 409,
          { ok: false, code: error.code || 'CLI_BRIDGE_ERROR', message: String(error.message || error) });
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.server = server;
    writeJson(this.endpointFile, { version: 1, port: server.address().port, pid: process.pid, startedAt: Date.now() });
    fs.chmodSync(this.endpointFile, 0o644);
    return this.status();
  }

  async route(req, res) {
    const principal = this.authorize(req);
    if (!principal) return this.respond(res, 401, { ok: false, code: 'UNAUTHENTICATED', message: 'CLI token 缺失或不匹配。' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = `${req.method} ${url.pathname}`;
    if (url.pathname.startsWith('/v1/workbench/')) {
      return this.routeWorkbench(req, res, principal, url, route);
    }
    if (url.pathname.startsWith('/v1/knowledge/')) {
      if (principal.kind !== 'owner') {
        return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '仅本机有权调用方可以查询知识库。' });
      }
      if (typeof this.knowledge !== 'function') {
        return this.respond(res, 404, { ok: false, code: 'KNOWLEDGE_UNAVAILABLE', message: '知识入口不可用。' });
      }
      this.ready();
      if (route === 'GET /v1/knowledge/search' && [...url.searchParams.keys()].join(',') === 'q') {
        return this.respond(res, 200, { ok: true, ...await this.knowledge({ query: url.searchParams.get('q') }) });
      }
      const page = /^GET \/v1\/knowledge\/pages\/([\w.:-]{1,128})$/.exec(route);
      if (page && !url.search) return this.respond(res, 200, { ok: true, ...await this.knowledge({ id: page[1] }) });
      fail('INVALID_ARGUMENT', '知识查询参数无效。');
    }
    this.requireScope(principal, 'bot:read');
    if (route === 'POST /v1/publication-admin') {
      if (principal.kind !== 'owner' || typeof this.publicationAdmin !== 'function') {
        return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '仅本机 owner 可以管理发布。' });
      }
      const input = await this.readBody(req);
      if (!plain(input) || Object.keys(input).some(key => !['action', 'args'].includes(key)) ||
          !['status', 'setWebPolicy', 'grant', 'revoke', 'setAutoStart'].includes(input.action)) {
        fail('INVALID_ARGUMENT', '无效的发布管理操作。');
      }
      if (input.action === 'setAutoStart' && (!plain(input.args) || Object.keys(input.args).length !== 1 ||
          !(input.args.publicationId === null || validBotId(input.args.publicationId)))) {
        fail('INVALID_ARGUMENT', '自动启动设置必须是 {publicationId:<发布ID>} 或 {publicationId:null}。');
      }
      return this.respond(res, 200, await this.publicationAdmin(input.action, input.args));
    }
    if (route === 'GET /v1/bots') {
      const bots = principal.kind === 'grant' ? this.bots(principal).filter(bot => bot.id === principal.botId) : this.bots(principal);
      return this.respond(res, 200, { ok: true, bots });
    }
    if (/^GET \/v1\/bots\/[^/]+$/.test(route)) {
      const reference = decodeURIComponent(url.pathname.split('/')[3]);
      const entry = this.resolveBot(reference);
      if (principal.kind === 'grant' && entry.id !== principal.botId) fail('CLI_SCOPE_DENIED', '该调用凭据只能访问其发布对应的 Bot。');
      return this.respond(res, 200, { ok: true, bot: this.bots(principal).find(bot => bot.id === entry.id) });
    }
    if (route === 'GET /v1/status') return this.respond(res, 200, this.status(principal));
    if (route === 'GET /v1/tasks') {
      const query = Object.fromEntries(url.searchParams);
      return this.respond(res, 200, { ok: true, tasks: this.tasks({ bot: query.bot, status: query.status, limit: query.limit === undefined ? undefined : Number(query.limit) }, principal) });
    }
    if (/^GET \/v1\/tasks\/[^/]+$/.test(route)) {
      return this.respond(res, 200, { ok: true, task: this.task(decodeURIComponent(url.pathname.split('/')[3]), principal) });
    }
    if (route === 'POST /v1/tasks') {
      const body = await this.readBody(req);
      if (!plain(body)) fail('INVALID_ARGUMENT', '请求体必须是对象。');
      if (Object.keys(body).some(key => !['bot', 'text', 'workspace'].includes(key))) fail('INVALID_ARGUMENT', '请求含无效字段。');
      return this.respond(res, 200, { ok: true, task: await this.dispatch(body, principal) });
    }
    if (/^POST \/v1\/tasks\/[^/]+\/cancel$/.test(route)) {
      return this.respond(res, 200, { ok: true, task: this.cancel(decodeURIComponent(url.pathname.split('/')[3]), principal) });
    }
    if (route === 'POST /v1/benchmark') {
      // Benchmark controls can dispatch native owner tasks and inspect all
      // rounds. A published single-Bot grant must never enter this surface.
      if (principal.kind !== 'owner') fail('SCOPE_DENIED', '能力基准仅允许本机拥有者操作。');
      const body = await this.readBody(req);
      if (!plain(body) || Object.keys(body).some(key => !['action', 'solverBotId', 'capability', 'difficulty', 'seed', 'roundId', 'artifact'].includes(key))) fail('INVALID_ARGUMENT', '请求含无效字段。');
      if (typeof this.benchmarkAction !== 'function') fail('INVALID_ARGUMENT', '宿主未接入 BenchmarkBot。');
      const result = await this.benchmarkAction(body);
      return this.respond(res, 200, result);
    }
    fail('INVALID_ROUTE', '无效 CLI 桥操作。');
  }

  async routeWorkbench(req, res, principal, url, route) {
    if (principal.kind !== 'owner') {
      return this.respond(res, 403, { ok: false, code: 'CLI_SCOPE_DENIED', message: '工作台仅允许本机 owner 访问。' });
    }
    try {
      this.ready();
      if (!this.workbench) fail('DSH_WORKBENCH_UNAVAILABLE', '宿主未接入工作台。');
      if (url.search) fail('INVALID_ARGUMENT', '工作台路由不接收查询参数。');
      if (route === 'GET /v1/workbench/providers' && typeof this.workbench.providers === 'function') {
        return this.respond(res, 200, { ok: true, providers: await this.workbench.providers() });
      }
      const view = /^GET \/v1\/workbench\/bots\/([A-Za-z0-9_-]+)$/.exec(route);
      if (view) return this.respond(res, 200, { ok: true, workbench: await this.workbench.list(view[1]) });
      const status = /^GET \/v1\/workbench\/actions\/([a-fA-F0-9-]+)$/.exec(route);
      if (status) return this.respond(res, 200, { ok: true, receipt: await this.workbench.status(status[1]) });
      if (route === 'POST /v1/workbench/actions') {
        const input = await this.readBody(req);
        if (!plain(input) || Object.keys(input).length !== WORKBENCH_INPUT.length ||
            WORKBENCH_INPUT.some(key => !Object.hasOwn(input, key))) {
          fail('INVALID_ARGUMENT', '工作台请求字段无效。');
        }
        this.ready();
        this.beforeMutation();
        const receipt = await this.workbench.invoke(input);
        return this.respond(res, receipt.status === 'accepted' ? 202 : 200, { ok: true, receipt });
      }
      fail('INVALID_ROUTE', '无效工作台路由。');
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
        ? error.code : 'DSH_WORKBENCH_FAILED';
      return this.respond(res, code === 'INVALID_ARGUMENT' ? 400 : 409,
        { ok: false, code, message: `工作台请求失败（${code}）。` });
    }
  }

  isBusy() {
    return this.status().active > 0 || this.workbench?.isBusy?.() === true;
  }

  async close() {
    this.closing = true;
    const server = this.server;
    this.server = null;
    const workbenchClose = Promise.resolve().then(() => this.workbench?.close?.());
    // Retain the workbench outcome while the existing CLI jobs drain.
    workbenchClose.catch(() => {});
    await new Promise(resolve => server ? server.close(resolve) : resolve());
    for (const job of this.jobs.values()) if (ACTIVE.has(job.status)) job.controller.abort();
    await this.executor?.close();
    try { fs.rmSync(this.endpointFile, { force: true }); } catch (_) {}
    await workbenchClose;
  }
}

module.exports = { CliBridge };
