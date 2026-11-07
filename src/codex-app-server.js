'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn: spawnChild } = require('node:child_process');
const { checkBeforeExecute, normalizeMcpServers, appendMcpArgs } = require('./agents');

const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,240}$/.test(value);
const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const READ_METHODS = new Set(['model/list', 'account/rateLimits/read', 'thread/list', 'thread/read', 'thread/loaded/list', 'thread/turns/list', 'thread/items/list']);
const safeText = (value, max = 240) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const PLAN_TYPES = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'unknown']);
function sanitizeAccount(result) {
  if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'account') || typeof result.requiresOpenaiAuth !== 'boolean') throw failure('CODEX_ACCOUNT_INVALID');
  const account = result?.account;
  if (account != null && !['chatgpt', 'apiKey'].includes(account.type)) throw failure('CODEX_ACCOUNT_INVALID');
  return { account: account == null ? null : { type: account.type,
    ...(account.type === 'chatgpt' && safeText(account.email, 320) && /^[^\s@]+@[^\s@]+$/.test(account.email) ? { email: account.email } : {}),
    ...(account.type === 'chatgpt' && PLAN_TYPES.has(account.planType) ? { planType: account.planType } : {}) },
    requiresOpenaiAuth: result?.requiresOpenaiAuth === true };
}
function officialLoginUrl(value) {
  if (!safeText(value, 16384)) throw failure('CODEX_LOGIN_URL_INVALID');
  let url; try { url = new URL(value); } catch (_) { throw failure('CODEX_LOGIN_URL_INVALID'); }
  if (url.protocol !== 'https:' || !['auth.openai.com', 'chatgpt.com'].includes(url.hostname) || url.username || url.password || url.port) throw failure('CODEX_LOGIN_URL_INVALID');
  return url.href;
}
const APPROVAL_METHODS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
const PLAN_PREFLIGHT = Symbol('plan-preflight');
const TURN_ERROR_CODES = new Set(['contextWindowExceeded', 'sessionBudgetExceeded', 'usageLimitExceeded',
  'rateLimitExceeded', 'flexUnavailable', 'serverOverloaded', 'cyberPolicy', 'misalignmentPolicyViolation',
  'tooManyDenials', 'httpConnectionFailed', 'responseStreamConnectionFailed', 'internalServerError',
  'unauthorized', 'badRequest', 'threadRollbackFailed', 'sandboxError', 'responseStreamDisconnected',
  'responseTooManyFailedAttempts', 'activeTurnNotSteerable', 'other']);
function safeTurnError(error) {
  const info = error?.codexErrorInfo;
  const code = typeof info === 'string' ? info : info && typeof info === 'object' &&
    !Array.isArray(info) && Object.keys(info).length === 1 ? Object.keys(info)[0] : null;
  if (!TURN_ERROR_CODES.has(code)) return null;
  const status = typeof info === 'object' ? info[code]?.httpStatusCode : null;
  // Provider messages/additionalDetails may contain credentials or request data.
  // Preserve only the generated protocol's known enum and numeric HTTP status.
  return { code, ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatusCode: status } : {}) };
}
const sandboxPolicy = cwd => ({ type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false,
  excludeTmpdirEnvVar: true, excludeSlashTmp: true });

// One client owns one process and at most one attached thread / active turn.
// Native thread IDs and turn IDs never derive from model output. No automatic
// replay, fresh fallback or retry is permitted after uncertain dispatch.
class CodexAppServerClient {
  constructor({ bin = 'codex', cwd = process.cwd(), env = process.env, spawn = spawnChild,
    onPermission, onStatus, onAccountNotification, beforeExecute, credentialStore, mcpServers, macComputerSessionIdentity, runtimeAuthorization, timeoutMs = 180000, requestTimeoutMs = 15000, killGraceMs = 350,
    maxLineBytes = 4 * 1024 * 1024, maxOutputBytes = 8 * 1024 * 1024, [PLAN_PREFLIGHT]: planPreflight = false } = {}) {
    Object.assign(this, { bin, env, spawn, onPermission, onStatus, onAccountNotification, beforeExecute, timeoutMs, requestTimeoutMs,
      killGraceMs, maxLineBytes, maxOutputBytes });
    if (credentialStore !== undefined && credentialStore !== 'file') throw failure('CODEX_CREDENTIAL_STORE_INVALID');
    this.runtimeAuthorization = runtimeAuthorization ? require('./codex-plan-runtime').planRuntime(runtimeAuthorization, runtimeAuthorization.home) : null;
    this.planPreflight = planPreflight;
    if (this.runtimeAuthorization) {
      if (credentialStore !== 'file' || env.CODEX_HOME !== this.runtimeAuthorization.home.path || env.CODEX_SQLITE_HOME !== this.runtimeAuthorization.home.path) throw failure('CHATGPT_RUNTIME_INVALID');
      this.env = { ...env }; delete this.env.ACCESS_TOKEN;
      if (!planPreflight) Object.assign(this.env, this.runtimeAuthorization.env);
    }
    this.launchArgs = ['app-server'];
    if (credentialStore === 'file') this.launchArgs.push('-c', 'cli_auth_credentials_store="file"');
    if (this.runtimeAuthorization) this.launchArgs.push(...this.runtimeAuthorization.providerArgs);
    const trustedMcp = normalizeMcpServers(mcpServers);
    this.trustedMcp = trustedMcp;
    this.macComputerSessionIdentity = macComputerSessionIdentity;
    this.macToolOnly = trustedMcp.some(s => s.name === 'openbot_computer');
    if (this.macToolOnly) {
      require('./mac-computer-tools').macComputerSessionIdentity(macComputerSessionIdentity, trustedMcp.filter(s => s.name === 'openbot_computer'));
      this.launchArgs.push('-c', 'features.multi_agent=false');
    }
    if (this.runtimeAuthorization) {
      const secret = JSON.stringify(this.runtimeAuthorization.env.ACCESS_TOKEN).slice(1, -1);
      if (trustedMcp.some(server => server.env.some(entry => entry.name.toUpperCase() === 'ACCESS_TOKEN')) ||
          trustedMcp.length && JSON.stringify(trustedMcp).includes(secret)) throw failure('CHATGPT_MCP_CREDENTIAL_FORWARDING');
    }
    appendMcpArgs(this.launchArgs, { id: 'codex' }, trustedMcp, macComputerSessionIdentity);
    this.cwd = fs.realpathSync(path.resolve(cwd));
    if (!fs.statSync(this.cwd).isDirectory()) throw failure('CODEX_CWD_INVALID');
    this.pending = new Map(); this.nextId = 1; this.buffer = ''; this.thread = null;
    this.active = null; this.child = null; this.closed = false; this.closing = false; this.ready = false;
    this.subscribedThreadId = null; this.childClosed = false; this.protocolBroken = false;
    this.terminalError = null; this.closePromise = null; this.attaching = false;
    this.hostRequests = new Set();
  }
  guard(signal, beforeExecute) {
    if (this.closed || this.closing || this.terminalError) throw this.terminalError || failure('CODEX_CLIENT_CLOSED');
    if (signal?.aborted) throw failure('ABORTED');
    this.runtimeAuthorization?.guard();
    if (this.trustedMcp.some(s => s.name === 'openbot_computer')) require('./mac-computer-tools').macComputerSessionIdentity(this.macComputerSessionIdentity, this.trustedMcp.filter(s => s.name === 'openbot_computer'));
    checkBeforeExecute({ signal, beforeExecute: this.beforeExecute });
    if (beforeExecute) checkBeforeExecute({ signal, beforeExecute });
  }
  async initialize() {
    if (this.ready) return this.initialization;
    if (this.initializing) return this.initializing;
    this.initializing = this._initialize();
    return this.initializing;
  }
  async _initialize() {
    this.guard();
    try {
      let expectedConfiguration;
      if (this.runtimeAuthorization && !this.planPreflight) {
        const preflight = new CodexAppServerClient({ bin: this.bin, cwd: this.cwd, env: this.env, spawn: this.spawn,
          runtimeAuthorization: this.runtimeAuthorization, credentialStore: 'file', mcpServers: this.trustedMcp, macComputerSessionIdentity: this.macComputerSessionIdentity,
          beforeExecute: this.beforeExecute, requestTimeoutMs: this.requestTimeoutMs, killGraceMs: this.killGraceMs,
          maxLineBytes: this.maxLineBytes, maxOutputBytes: this.maxOutputBytes, [PLAN_PREFLIGHT]: true });
        this.preflightClient = preflight;
        try { await preflight.initialize(); expectedConfiguration = preflight.configIdentity; }
        finally { await preflight.close(); this.preflightClient = null; }
        this.guard();
      }
      this.child = this.spawn(this.bin, [...this.launchArgs], { cwd: this.cwd, env: this.env,
        detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      this.processClosed = new Promise(resolve => this.child.once('close', () => { this.childClosed = true; resolve(); }));
      this.child.on('error', () => this.fail(failure('CODEX_PROCESS_FAILED')));
      this.child.once('close', () => { if (!this.closing) this.fail(failure('CODEX_PROCESS_EXITED')); });
      // An exited leader may leave descendants holding its pipes open.
      this.child.once('exit', () => { if (!this.closing) this.fail(failure('CODEX_PROCESS_EXITED')); });
      this.child.stdin.on('error', () => this.fail(failure('CODEX_INPUT_FAILED')));
      this.child.stdout.on('error', () => this.fail(failure('CODEX_OUTPUT_FAILED')));
      this.child.stderr.on('error', () => this.fail(failure('CODEX_OUTPUT_FAILED')));
      this.child.stderr.on('data', () => {}); // Never retain credential-bearing stderr.
      this.child.stdout.setEncoding('utf8');
      this.child.stdout.on('data', chunk => this.consume(chunk));
      const result = await this._request('initialize', { clientInfo: this.runtimeAuthorization?.clientInfo || { name: 'openbot_native_session',
        title: 'OpenBot', version: '0.1.0' } });
      // Version is informational. Each operation validates its own response;
      // a version number alone does not prove native resume support.
      // The server uses initialize.clientInfo.name as its product prefix (for
      // example OpenBot/0.163.0-alpha.11.2). Parse only the first product/version,
      // never a secondary OS or compatibility token later in the user agent.
      const version = typeof result?.userAgent === 'string' && result.userAgent.match(/^[A-Za-z][A-Za-z0-9._-]*(?: [A-Za-z][A-Za-z0-9._-]*)?[\/ ]+(\d+)\.(\d+)\.(\d+)(?=[-+\s]|$)/);
      if (typeof result?.userAgent !== 'string' || !result.userAgent.length) throw failure('CODEX_INITIALIZE_INVALID');
      this.write({ method: 'initialized', params: {} });
      this.initialization = { version: version ? version.slice(1, 4).join('.') : null, transport: 'appserver' };
      if (this.runtimeAuthorization) await this._checkPlanConfiguration(expectedConfiguration);
      if (this.macToolOnly) await this._checkMacToolPolicy();
      this.ready = true;
      return this.initialization;
    } catch (error) { this.fail(error); await this.close(); throw error; }
  }
  async _checkMacToolPolicy() {
    this.guard();
    const result = await this._request('config/read', { includeLayers: false, cwd: this.cwd });
    this.guard();
    if (result?.config?.features?.multi_agent !== false) throw failure('CODEX_MAC_MULTI_AGENT_ENABLED');
  }
  async _checkPlanConfiguration(expected = this.configIdentity) {
    this.guard();
    const result = await this._request('config/read', { includeLayers: false, cwd: this.cwd });
    this.guard();
    const { identity } = require('./chatgpt-plan-config').assertPlanConfig(result, {
      mcpServers: this.trustedMcp, home: this.runtimeAuthorization.home, cwd: this.cwd });
    if (expected && expected !== identity) throw failure('CHATGPT_CONFIG_CHANGED');
    this.configIdentity = identity;
  }
  write(message) {
    if (!this.child || this.closed || this.closing || this.terminalError) throw this.terminalError || failure('CODEX_CLIENT_CLOSED');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request(method, params = {}, options = {}) {
    if (!READ_METHODS.has(method)) return Promise.reject(failure('CODEX_READ_ONLY_METHOD_REQUIRED'));
    if (!this.ready) return Promise.reject(failure('CODEX_NOT_INITIALIZED'));
    return this._request(method, params, options);
  }
  async readAccount() {
    if (this.runtimeAuthorization) throw failure('CHATGPT_NATIVE_LOGIN_DISABLED');
    await this.initialize(); this.guard();
    return sanitizeAccount(await this._request('account/read', { refreshToken: false }));
  }
  async login({ type } = {}) {
    if (this.runtimeAuthorization) throw failure('CHATGPT_NATIVE_LOGIN_DISABLED');
    if (!['chatgpt', 'chatgptDeviceCode'].includes(type)) throw failure('CODEX_LOGIN_TYPE_INVALID');
    await this.initialize(); this.guard();
    const result = await this._request('account/login/start', { type });
    if (result?.type !== type || !token(result.loginId)) throw failure('CODEX_LOGIN_INVALID');
    if (type === 'chatgpt') return { type, loginId: result.loginId, authUrl: officialLoginUrl(result.authUrl) };
    if (!safeText(result.userCode, 64) || !/^[A-Za-z0-9-]{4,64}$/.test(result.userCode)) throw failure('CODEX_LOGIN_INVALID');
    return { type, loginId: result.loginId, verificationUrl: officialLoginUrl(result.verificationUrl), userCode: result.userCode };
  }
  async cancelLogin(loginId) {
    if (this.runtimeAuthorization) throw failure('CHATGPT_NATIVE_LOGIN_DISABLED');
    if (!token(loginId)) throw failure('CODEX_LOGIN_INVALID');
    await this.initialize(); this.guard();
    const result = await this._request('account/login/cancel', { loginId });
    if (!['canceled', 'notFound'].includes(result?.status)) throw failure('CODEX_LOGIN_CANCEL_INVALID');
    return { status: result.status };
  }
  _request(method, params = {}, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      try { this.guard(signal); } catch (error) { reject(error); return; }
      const id = this.nextId++;
      const finish = (error, value) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pending.delete(id);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => { const error = failure('ABORTED'); finish(error); this.fail(error); };
      const timer = setTimeout(() => { const error = failure('CODEX_REQUEST_TIMEOUT'); finish(error); this.fail(error); }, timeoutMs);
      this.pending.set(id, { resolve: value => finish(null, value), reject: error => finish(error) });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.write({ id, method, params }); } catch (error) { finish(error); }
    });
  }
  consume(chunk) {
    if (this.closed || this.terminalError && !this.closing) return;
    try {
      this.buffer += chunk;
      let newline;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
        if (Buffer.byteLength(line) > this.maxLineBytes) throw failure('CODEX_PROTOCOL_LIMIT');
        if (!line.trim()) continue;
        let message; try { message = JSON.parse(line); } catch (_) { throw failure('CODEX_PROTOCOL_INVALID'); }
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw failure('CODEX_PROTOCOL_INVALID');
        if (this.closing && typeof message.method === 'string') {
          // Closing revokes host approvals. Only reject reverse requests; never
          // run callbacks or deliver additional turn events after revocation.
          if (message.id != null) this.child.stdin.write(JSON.stringify({ id: message.id,
            ...(APPROVAL_METHODS.has(message.method) ? { result: { decision: 'cancel' } }
              : { error: { code: -32601, message: 'Client closing' } }) }) + '\n');
          continue;
        }
        if (typeof message.method === 'string') {
          if (message.id != null) this.reverseRequest(message).catch(error => this.fail(error));
          else this.notification(message);
        } else {
          const slot = this.pending.get(message.id);
          if (!slot) continue;
          if (message.error) slot.reject(failure(typeof message.error.message === 'string' && /already has an active writer/.test(message.error.message) ? 'CODEX_THREAD_BUSY'
            : message.error.code === -32601 ? 'CODEX_METHOD_UNSUPPORTED'
            : message.error.code === -32602 ? 'CODEX_PARAMS_UNSUPPORTED' : 'CODEX_RPC_REJECTED',
          { rpcCode: Number.isInteger(message.error.code) ? message.error.code : null }));
          else if (Object.hasOwn(message, 'result')) slot.resolve(message.result);
          else throw failure('CODEX_PROTOCOL_INVALID');
        }
      }
      if (Buffer.byteLength(this.buffer) > this.maxLineBytes) throw failure('CODEX_PROTOCOL_LIMIT');
    } catch (error) { this.protocolBroken = true; this.fail(error); }
  }
  async attach({ mode = 'start', threadId, model, cwd = this.cwd } = {}) {
    if (this.planPreflight) throw failure('CHATGPT_PREFLIGHT_ONLY');
    if (!['start', 'resume', 'fork'].includes(mode) || (mode !== 'start' && !token(threadId)) || (mode === 'start' && threadId)) throw failure('CODEX_ATTACH_INVALID');
    if (this.active || this.attaching || this.thread) throw failure('CODEX_CLIENT_BUSY');
    if (fs.realpathSync(path.resolve(cwd)) !== this.cwd) throw failure('CODEX_CWD_MISMATCH');
    if (model != null && !token(model)) throw failure('CODEX_MODEL_INVALID');
    this.attaching = true;
    try {
      await this.initialize(); this.guard();
      if (this.runtimeAuthorization) await this._checkPlanConfiguration();
      if (this.macToolOnly) await this._checkMacToolPolicy();
      // Both installed schemas were generated and inspected. Metadata-only
      // resume is present in 0.163; 0.149 must omit this newer parameter.
      const parts = this.initialization.version?.split('.').map(Number);
      const excludeTurns = parts && (parts[0] > 0 || parts[1] >= 163);
      const result = await this._request('thread/' + mode, { cwd: this.cwd, sandbox: 'workspace-write',
        approvalPolicy: 'on-request', approvalsReviewer: 'user', ...(model ? { model } : {}),
        ...(this.macToolOnly ? { config: { 'features.multi_agent': false } } : {}),
        ...(mode !== 'start' ? { threadId, ...(excludeTurns ? { excludeTurns: true } : {}) } : {}) });
      const native = result?.thread;
      if (!token(native?.id) || (mode === 'resume' && native.id !== threadId) ||
          (mode === 'fork' && (native.id === threadId || native.forkedFromId !== threadId))) throw failure('CODEX_THREAD_IDENTITY_MISMATCH');
      // This identity came from this connection's successful attach response.
      // Even a later cwd/policy rejection must detach only this subscription.
      this.subscribedThreadId = native.id;
      if (this.runtimeAuthorization && result.modelProvider !== 'openai_chatgpt_plan') throw failure('CHATGPT_PROVIDER_MISMATCH');
      if (fs.realpathSync(result.cwd || native.cwd) !== this.cwd ||
          fs.realpathSync(native.cwd) !== this.cwd) throw failure('CODEX_CWD_MISMATCH');
      if (result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user' || result.sandbox?.type !== 'workspaceWrite' || result.sandbox.networkAccess === true) throw failure('CODEX_POLICY_MISMATCH');
      for (const writable of result.sandbox.writableRoots || []) {
        const root = fs.realpathSync(writable);
        if (root !== this.cwd && !root.startsWith(this.cwd + path.sep)) throw failure('CODEX_POLICY_MISMATCH');
      }
      this.thread = { threadId: native.id, sessionId: native.id, sourceThreadId: mode === 'start' ? null : threadId,
        transport: 'appserver', resumed: mode === 'resume', sessionMode: mode, cwd: this.cwd,
        configuredModel: typeof result.model === 'string' ? result.model : null };
      return { ...this.thread };
    } catch (error) { this.fail(error); await this.close(); throw error; }
    finally { this.attaching = false; }
  }
  async runTurn({ text, signal, onDelta, onSession, onDispatch, beforeExecute, effort } = {}) {
    this.guard(signal, beforeExecute);
    if (!this.ready || !this.thread) throw failure('CODEX_NOT_ATTACHED');
    if (this.active) throw failure('CODEX_CLIENT_BUSY');
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > this.maxOutputBytes || (effort != null && !token(effort))) throw failure('CODEX_INPUT_INVALID');
    let resolve, reject;
    const completion = new Promise((yes, no) => { resolve = yes; reject = no; });
    // A rejection may occur while onSession/onDispatch is awaiting the host.
    completion.catch(() => {});
    const active = { resolve, reject, signal, onDelta, beforeExecute, controller: new AbortController(), turnId: null, events: [], text: '',
      bytes: 0, eventBytes: 0, dispatched: false, terminal: false, aborting: false, itemTexts: new Map() };
    this.active = active;
    const abort = () => { active.aborting = true; this.interrupt().finally(() => {
      this.fail(failure('ABORTED')); this.close().catch(() => {});
    }).catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { this.fail(failure('CODEX_TURN_TIMEOUT')); this.close().catch(() => {}); }, this.timeoutMs);
    try {
      if (onSession) await Promise.race([Promise.resolve().then(() => onSession({ ...this.thread })), completion]);
      this.guard(signal, beforeExecute);
      if (onDispatch) await Promise.race([Promise.resolve().then(() => onDispatch()), completion]);
      this.guard(signal, beforeExecute);
      active.dispatched = true;
      const result = await this._request('turn/start', { threadId: this.thread.threadId,
        input: [{ type: 'text', text, text_elements: [] }], cwd: this.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user',
        sandboxPolicy: sandboxPolicy(this.cwd), ...(effort ? { effort } : {}) });
      if (!token(result?.turn?.id)) throw failure('CODEX_TURN_IDENTITY_MISMATCH');
      active.turnId = result.turn.id;
      for (const event of active.events.splice(0)) this.notification(event);
      return await completion;
    } catch (error) {
      if (!active.terminal && active.dispatched) {
        error.outcomeUnknown = true;
        error.nativeEvidence = this.evidence(active);
        this.fail(error); await this.close();
      }
      throw error;
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      active.controller.abort();
      if (this.active === active) this.active = null;
    }
  }
  evidence(active = this.active) {
    return { ...this.thread, turnId: active?.turnId || null, sessionEvidence: 'codex-app-server',
      ...(active?.usage ? { usage: active.usage } : {}) };
  }
  notification(message) {
    if (['account/updated', 'account/login/completed'].includes(message.method)) {
      const params = message.params || {};
      let event;
      if (message.method === 'account/login/completed' && token(params.loginId) && typeof params.success === 'boolean') {
        event = { method: message.method, loginId: params.loginId, success: params.success,
          ...(params.success ? {} : { error: 'CODEX_LOGIN_FAILED' }) };
      } else if (message.method === 'account/updated') {
        event = { method: message.method,
          authMode: ['chatgpt', 'apikey', 'chatgptAuthTokens'].includes(params.authMode) ? params.authMode : null,
          ...(PLAN_TYPES.has(params.planType) ? { planType: params.planType } : {}) };
      }
      if (event && this.onAccountNotification && !this.closed && !this.closing) {
        try { this.onAccountNotification(event); } catch (_) {} // Host observers cannot corrupt transport.
      }
      return;
    }
    const active = this.active;
    if (!active || active.terminal || active.aborting) return;
    const params = message.params || {};
    const turnScoped = ['item/agentMessage/delta', 'item/completed', 'turn/completed', 'turn/started', 'error'].includes(message.method);
    if (!turnScoped && message.method !== 'thread/tokenUsage/updated') return;
    if (params.threadId !== this.thread.threadId) return; // Other native threads may be broadcast.
    if (!active.turnId) {
      active.eventBytes += Buffer.byteLength(JSON.stringify(message));
      if (active.events.length >= 512 || active.eventBytes > this.maxOutputBytes) throw failure('CODEX_PROTOCOL_LIMIT');
      active.events.push(message); return;
    }
    if ((params.turnId || params.turn?.id) !== active.turnId) return;
    if (message.method === 'item/agentMessage/delta') {
      if (typeof params.delta !== 'string' || !token(params.itemId)) throw failure('CODEX_PROTOCOL_INVALID');
      active.bytes += Buffer.byteLength(params.delta);
      if (active.bytes > this.maxOutputBytes) throw failure('CODEX_OUTPUT_LIMIT');
      active.itemTexts.set(params.itemId, (active.itemTexts.get(params.itemId) || '') + params.delta);
      active.text += params.delta;
      if (active.onDelta) active.onDelta(params.delta);
    } else if (message.method === 'item/completed' && params.item?.type === 'agentMessage') {
      if (typeof params.item.text !== 'string' || !token(params.item.id)) throw failure('CODEX_PROTOCOL_INVALID');
      if (!active.itemTexts.has(params.item.id)) {
        active.bytes += Buffer.byteLength(params.item.text);
        if (active.bytes > this.maxOutputBytes) throw failure('CODEX_OUTPUT_LIMIT');
        active.itemTexts.set(params.item.id, params.item.text); active.text += params.item.text;
        if (active.onDelta) active.onDelta(params.item.text);
      }
    } else if (message.method === 'thread/tokenUsage/updated') {
      const usage = params.tokenUsage?.last;
      if (usage && typeof usage === 'object') active.usage = Object.fromEntries(Object.entries(usage).filter(([key, value]) => /Tokens$/.test(key) && Number.isSafeInteger(value) && value >= 0));
    } else if (message.method === 'error') {
      active.nativeError = safeTurnError(params.error);
    } else if (message.method === 'turn/completed') {
      if (!['completed', 'failed', 'interrupted'].includes(params.turn.status)) throw failure('CODEX_PROTOCOL_INVALID');
      for (const item of params.turn.items || []) {
        if (item?.type === 'agentMessage' && !active.itemTexts.has(item.id)) {
          this.notification({ method: 'item/completed', params: { threadId: params.threadId, turnId: active.turnId, item } });
        }
      }
      active.terminal = true;
      if (params.turn.status === 'completed') active.resolve({ text: active.text, ...this.evidence(active), nativeTurnStatus: 'completed' });
      else active.reject(failure(params.turn.status === 'interrupted' ? 'ABORTED' : 'CODEX_TURN_FAILED',
        { outcomeUnknown: false, nativeEvidence: this.evidence(active), nativeTurnStatus: params.turn.status,
          ...(params.turn.status === 'failed' && (safeTurnError(params.turn.error) || active.nativeError)
            ? { nativeError: safeTurnError(params.turn.error) || active.nativeError } : {}) }));
    }
    // Retryable error notifications alone are not a terminal receipt.
  }
  async reverseRequest(message) {
    // The installed app-server schema distinguishes these interactions from a
    // one-command approval. The existing host dialog cannot collect forms or
    // grant a permission profile. Answer with the protocol's non-grant shape;
    // never reinterpret its Allow Once button as either of those capabilities.
    const kind = message.method === 'mcpServer/elicitation/request' ? 'elicitation'
      : message.method === 'item/permissions/requestApproval' ? 'permissions'
      : message.method === 'item/tool/requestUserInput' ? 'input' : null;
    if (kind) {
      if (this.closed || this.closing || this.terminalError) return;
      const params = message.params || {}, active = this.active;
      const current = active && !active.terminal && !active.aborting && !active.signal?.aborted &&
        active.turnId && params.threadId === this.thread?.threadId && params.turnId === active.turnId;
      if (kind === 'elicitation') this.write({ id: message.id, result: { action: current ? 'decline' : 'cancel' } });
      else if (kind === 'permissions') this.write({ id: message.id, result: { permissions: {}, scope: 'turn' } });
      // RequestUserInputResponse has answers only, with no decline/cancel
      // variant. An empty map would pretend that the host collected answers.
      else this.write({ id: message.id, error: { code: -32601, message: 'OpenBot cannot collect Codex user-input answers on this connection' } });
      if (current && typeof this.onStatus === 'function') {
        try { this.onStatus(kind === 'input' ? 'Codex 请求填写回答；当前连接尚未支持，未提交回答。'
          : kind === 'permissions' ? 'Codex 请求额外权限；当前连接尚未支持，未授予权限。'
            : 'Codex 请求 MCP 交互授权或表单；当前连接尚未支持，已拒绝。'); } catch (_) {}
      }
      return;
    }
    if (!APPROVAL_METHODS.has(message.method)) {
      this.write({ id: message.id, error: { code: -32601, message: 'Unsupported host request' } }); return;
    }
    if (this.hostRequests.has(message.id) || this.hostRequests.size >= 32) throw failure('CODEX_PROTOCOL_LIMIT');
    this.hostRequests.add(message.id);
    try {
      const active = this.active, params = message.params || {};
      let decision = 'decline';
      if (active && !active.terminal && !active.aborting && active.turnId && token(params.itemId) && params.threadId === this.thread.threadId && params.turnId === active.turnId) {
        try {
          this.guard(active.signal, active.beforeExecute);
          if (typeof this.onPermission === 'function') {
            const selected = await this.onPermission({ ...params, method: message.method }, { signal: active.controller.signal });
            this.guard(active.signal, active.beforeExecute);
            if (this.active === active && !active.terminal && !active.aborting) {
              // Only a one-operation approval is supported; never persist rules.
              const value = typeof selected === 'string' ? selected : selected?.decision;
              if (value === 'accept') decision = 'accept';
              else if (value === 'cancel') decision = 'cancel';
            }
          }
        } catch (_) { decision = 'decline'; }
      }
      if (!this.closed && !this.closing && !this.terminalError) this.write({ id: message.id, result: { decision } });
    } finally { this.hostRequests.delete(message.id); }
  }
  interrupt() {
    const active = this.active;
    if (!active?.turnId || !active.dispatched || active.terminal || this.closed || this.terminalError) return Promise.resolve();
    active.interruptRequested = true;
    return this._request('turn/interrupt', { threadId: this.thread.threadId, turnId: active.turnId }, { timeoutMs: 1000 });
  }
  fail(error) {
    if (this.closing) {
      for (const slot of [...this.pending.values()]) slot.reject(error);
      return;
    }
    if (this.terminalError) return;
    this.terminalError = error;
    if (this.active && !this.active.terminal) {
      this.active.controller.abort();
      error.outcomeUnknown = this.active.dispatched;
      error.nativeEvidence = this.evidence();
      this.active.reject(error);
    }
    for (const slot of [...this.pending.values()]) slot.reject(error);
    this.close().catch(() => {});
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const error = this.terminalError || failure('CODEX_CLIENT_CLOSED');
    if (this.active && !this.active.terminal) {
      this.active.controller.abort();
      error.outcomeUnknown = this.active.dispatched; error.nativeEvidence = this.evidence(); this.active.reject(error);
    }
    for (const slot of [...this.pending.values()]) slot.reject(error);
    this.closeEvidence = { processId: this.child?.pid || null, subscribedThreadId: this.subscribedThreadId,
      unsubscribe: { status: 'not-attempted' }, signals: [] };
    this.closePromise = this._close(); return this.closePromise;
  }
  _closeRequest(method, params) {
    // Cleanup has authority to stop/detach after the user's run guard has been
    // revoked. It cannot submit prompts or address another connection.
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const finish = (error, result) => {
        clearTimeout(timer); this.pending.delete(id);
        if (error) reject(error); else resolve(result);
      };
      const timer = setTimeout(() => finish(failure('CODEX_CLOSE_REQUEST_TIMEOUT')), 1000);
      this.pending.set(id, { resolve: result => finish(null, result), reject: error => finish(error) });
      try { this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); }
      catch (_) { finish(failure('CODEX_INPUT_FAILED')); }
    });
  }
  async _close() {
    try {
      await this.preflightClient?.close();
      if (this.ready && this.subscribedThreadId && !this.protocolBroken && !this.childClosed && this.child?.stdin.writable) {
        const active = this.active;
        if (active?.dispatched && active.turnId && !active.terminal && !active.interruptRequested) {
          active.interruptRequested = true;
          try {
            await this._closeRequest('turn/interrupt', { threadId: this.subscribedThreadId, turnId: active.turnId });
            this.closeEvidence.interrupt = 'acknowledged';
          } catch (error) { this.closeEvidence.interrupt = error.code; }
        }
        try {
          const result = await this._closeRequest('thread/unsubscribe', { threadId: this.subscribedThreadId });
          if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(result?.status)) throw failure('CODEX_UNSUBSCRIBE_INVALID');
          this.closeEvidence.unsubscribe = { status: result.status };
        } catch (error) {
          this.closeEvidence.unsubscribe = { status: 'unconfirmed', code: error.code };
        }
      }
      // Unsubscribe is connection-scoped. It does NOT promise immediate thread
      // unload or writer-lock release: the server retains an inactivity grace
      // period and may have other subscribers. EOF also removes this connection.
      await this._stop();
      return this.closeEvidence;
    } finally { this.closed = true; }
  }
  async _stop() {
    const child = this.child;
    if (!child) return;
    const groupRunning = () => {
      if (process.platform === 'win32' || !child.pid) return child.exitCode == null && child.signalCode == null;
      try { process.kill(-child.pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
    };
    const kill = signal => {
      this.closeEvidence.signals.push(signal);
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
      catch (_) { try { child.kill(signal); } catch (_) {} }
    };
    const wait = async ms => {
      const until = Date.now() + ms;
      while ((!this.childClosed || groupRunning()) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
      return this.childClosed && !groupRunning();
    };
    try { child.stdin.end(); } catch (_) {}
    // Let the stdio EOF/forwarding connection finish its normal disconnect
    // before applying signals to this owned process group only.
    if (await wait(500)) { this.closeEvidence.processExit = 'eof'; return; }
    kill('SIGTERM');
    const grace = Number.isFinite(this.killGraceMs) ? Math.max(0, Math.min(this.killGraceMs, 1000)) : 350;
    if (!await wait(grace)) { kill('SIGKILL'); if (!await wait(2000)) throw failure('CODEX_PROCESS_CLEANUP_FAILED'); }
    this.closeEvidence.processExit = 'signaled';
  }
}

module.exports = { CodexAppServerClient, sanitizeAccount, officialLoginUrl };
