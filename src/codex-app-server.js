'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn: spawnChild } = require('node:child_process');
const { checkBeforeExecute, normalizeMcpServers, appendMcpArgs } = require('./agents');
const { normalizeUsage, normalizeTaskReceiptMetrics } = require('./task-receipt-metrics');

// Same grammar as executor-catalog model validation; passed as a JSON RPC string, never a shell argument.
const modelName = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,240}$/.test(value);
const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const READ_METHODS = new Set(['model/list', 'account/rateLimits/read', 'thread/list', 'thread/read', 'thread/loaded/list', 'thread/turns/list', 'thread/items/list', 'skills/list']);
const safeText = (value, max = 240) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const sameStringList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);
function normalizeExtraSkillRoots(extraRoots) {
  if (extraRoots === undefined || extraRoots === null) return [];
  if (!Array.isArray(extraRoots) || extraRoots.length > 64) throw failure('CODEX_INPUT_INVALID');
  const seen = new Set();
  const normalized = [];
  for (const root of extraRoots) {
    if (typeof root !== 'string' || !root || root.length > 4096 || /[\x00-\x1f\x7f]/.test(root) || !path.isAbsolute(root)) {
      throw failure('CODEX_INPUT_INVALID');
    }
    const resolved = path.resolve(root);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      normalized.push(resolved);
    }
  }
  return normalized;
}
function normalizeTurnSkillInputs(skills) {
  if (skills === undefined || skills === null) return [];
  if (!Array.isArray(skills) || skills.length > 32) throw failure('CODEX_INPUT_INVALID');
  const seen = new Set();
  const normalized = [];
  for (const skill of skills) {
    if (!skill || typeof skill !== 'object' || Array.isArray(skill)) throw failure('CODEX_INPUT_INVALID');
    const name = typeof skill.name === 'string' ? skill.name : '';
    const skillPath = typeof skill.path === 'string' ? skill.path : '';
    if (!name.trim() || name.length > 240 || /[\x00-\x1f\x7f]/.test(name)) throw failure('CODEX_INPUT_INVALID');
    if (!skillPath || skillPath.length > 4096 || /[\x00-\x1f\x7f]/.test(skillPath) || !path.isAbsolute(skillPath)) throw failure('CODEX_INPUT_INVALID');
    const resolvedPath = path.resolve(skillPath);
    const key = `${name}\0${resolvedPath}`;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push({ type: 'skill', name: String(name), path: resolvedPath });
    }
  }
  return normalized;
}
const isRpcUnsupportedError = error => error?.code === 'CODEX_METHOD_UNSUPPORTED' || error?.code === 'CODEX_PARAMS_UNSUPPORTED' || error?.rpcCode === -32601 || error?.rpcCode === -32602;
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
const ISOLATION_PREFLIGHT = Symbol('isolation-preflight');
const ISOLATION_PREFLIGHT_METHODS = new Set(['initialize', 'config/read']);
const ISOLATION_MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const isolationConfigFailure = (cause) => failure('CODEX_ISOLATION_CONFIG_INVALID', {
  message: 'Codex 的生效配置未能确认关闭外部工具。本轮未派发，请核对账号工具配置或更换已登录的 Codex 账号。',
  outcomeUnknown: false,
  ...(cause ? { cause } : {}),
});
const ISOLATED_FEATURES = ['apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'multi_agent', 'multi_agent_v2',
  'skill_mcp_dependency_install', 'shell_snapshot', 'shell_snapshot_v2'];
const configRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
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
    onPermission, onUserInput, onStatus, onAccountNotification, beforeExecute, credentialStore, mcpServers, macComputerSessionIdentity, nativeSettingsSessionIdentity, runtimeAuthorization,
    isolatedWorkspaceOnly = false, isolatedWorkspaceOrigin, timeoutMs = 180000, requestTimeoutMs = 15000, killGraceMs = 350,
    maxLineBytes = 4 * 1024 * 1024, maxOutputBytes = 8 * 1024 * 1024, transport, onMetric,
    [PLAN_PREFLIGHT]: planPreflight = false, [ISOLATION_PREFLIGHT]: isolationPreflight = false } = {}) {
    Object.assign(this, { bin, env, spawn, onPermission, onUserInput, onStatus, onAccountNotification, beforeExecute, timeoutMs, requestTimeoutMs,
      killGraceMs, maxLineBytes, maxOutputBytes });
    // The only additional transport is a stdio proxy to a verified daemon
    // socket. Never accept arbitrary launch arguments through this option.
    let proxySocket = null;
    if (transport !== undefined) {
      if (!transport || typeof transport !== 'object' || transport.backend !== 'proxy' ||
          typeof transport.socketPath !== 'string' || !path.isAbsolute(transport.socketPath) ||
          transport.socketPath.length > 1000 || /[\x00-\x1f\x7f]/.test(transport.socketPath) ||
          Object.keys(transport).some(key => !['backend', 'socketPath'].includes(key))) throw failure('CODEX_INPUT_INVALID');
      proxySocket = transport.socketPath;
    }
    this.transport = proxySocket ? { backend: 'proxy', socketPath: proxySocket } : { backend: 'direct' };
    this.onMetric = typeof onMetric === 'function' ? onMetric : null;
    this.everDispatched = false;
    if (credentialStore !== undefined && credentialStore !== 'file') throw failure('CODEX_CREDENTIAL_STORE_INVALID');
    this.runtimeAuthorization = runtimeAuthorization ? require('./codex-plan-runtime').planRuntime(runtimeAuthorization, runtimeAuthorization.home) : null;
    this.planPreflight = planPreflight;
    this.isolationPreflight = isolationPreflight;
    this.credentialStore = credentialStore;
    if (this.runtimeAuthorization) {
      if (credentialStore !== 'file' || env.CODEX_HOME !== this.runtimeAuthorization.home.path || env.CODEX_SQLITE_HOME !== this.runtimeAuthorization.home.path) throw failure('CHATGPT_RUNTIME_INVALID');
      this.env = { ...env }; delete this.env.ACCESS_TOKEN;
      if (!planPreflight) Object.assign(this.env, this.runtimeAuthorization.env);
    }
    this.launchArgs = proxySocket ? ['app-server', 'proxy', '--sock', proxySocket] : ['app-server'];
    if (credentialStore === 'file') this.launchArgs.push('-c', 'cli_auth_credentials_store="file"');
    if (this.runtimeAuthorization) this.launchArgs.push(...this.runtimeAuthorization.providerArgs);
    const trustedMcp = normalizeMcpServers(mcpServers);
    this.isolatedWorkspaceOnly = isolatedWorkspaceOnly === true;
    this.isolatedWorkspaceOrigin = this.isolatedWorkspaceOnly ? isolatedWorkspaceOrigin : null;
    if (this.isolatedWorkspaceOnly) {
      if (proxySocket || trustedMcp.length > 0 || runtimeAuthorization || onPermission || onUserInput) {
        throw failure('CODEX_ISOLATION_OPTIONS_INVALID', { outcomeUnknown: false });
      }
      // Empty MCP tables merge with Home settings. Override the known Bot Studio
      // server entries explicitly. Discover other enabled entries using a
      // separate config-only process before starting the execution process.
      for (const name of ['openbot', 'openbot_mcp']) {
        this.launchArgs.push('-c', 'mcp_servers.' + name + '={enabled=false,command="/usr/bin/false"}');
      }
      for (const name of ISOLATED_FEATURES) this.launchArgs.push('--disable', name);
      this.launchArgs.push('-c', 'web_search="disabled"', '-c', 'allow_login_shell=false', '-c', 'analytics.enabled=false', '-c', 'notify=[]');
    }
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
    // Optional MCP tools can miss the very first model request on a cold
    // start. Require only this turn's verified local settings bridge. This
    // waits for its normal startup, without approving a single tool call.
    if (nativeSettingsSessionIdentity && !proxySocket && !this.runtimeAuthorization && !this.isolatedWorkspaceOnly &&
        require('./native-settings-tools').needsPersonalCodexCatalog(nativeSettingsSessionIdentity,
          trustedMcp.filter(server => server.name === 'openbot_settings'))) {
      this.requiresSettingsCatalog = true;
      this.launchArgs.push('-c', 'mcp_servers.openbot_settings.required=true');
    }
    this.cwd = fs.realpathSync(path.resolve(cwd));
    if (!fs.statSync(this.cwd).isDirectory()) throw failure('CODEX_CWD_INVALID');
    this.pending = new Map(); this.nextId = 1; this.buffer = ''; this.thread = null;
    this.active = null; this.child = null; this.closed = false; this.closing = false; this.ready = false;
    this.subscribedThreadId = null; this.childClosed = false; this.protocolBroken = false;
    this.terminalError = null; this.closePromise = null; this.attaching = false;
    this.hostRequests = new Set();
    this.appliedExtraSkillRoots = [];
    this.extraSkillRootsStatus = null;
    this._lastExtraRootsAttempt = null;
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
      if (this.isolatedWorkspaceOnly && !this.isolationPreflight) {
        const preflight = new CodexAppServerClient({ bin: this.bin, cwd: this.cwd, env: this.env, spawn: this.spawn,
          credentialStore: this.credentialStore, isolatedWorkspaceOnly: true,
          isolatedWorkspaceOrigin: this.isolatedWorkspaceOrigin, beforeExecute: this.beforeExecute,
          requestTimeoutMs: this.requestTimeoutMs, killGraceMs: this.killGraceMs,
          maxLineBytes: this.maxLineBytes, maxOutputBytes: this.maxOutputBytes, [ISOLATION_PREFLIGHT]: true });
        this.preflightClient = preflight;
        try {
          await preflight.initialize();
          const { names, identity, originTrustMissing } = await preflight._readIsolatedWorkspacePolicy();
          this.isolatedConfigIdentity = identity;
          this.isolatedOriginTrustMayAppear = originTrustMissing;
          for (const name of names) this.launchArgs.push('-c', 'mcp_servers.' + name + '.enabled=false');
        } finally {
          await preflight.close();
          this.preflightClient = null;
        }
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
        title: 'Bot Studio', version: '0.1.0' } });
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
  async _readIsolatedWorkspacePolicy(signal, beforeExecute) {
    let result;
    try {
      result = await this._request('config/read', { includeLayers: false, cwd: this.cwd }, { signal });
    } catch (error) {
      this.guard(signal, beforeExecute);
      throw isolationConfigFailure(error);
    }
    this.guard(signal, beforeExecute);
    const config = result?.config;
    if (!configRecord(config) || !configRecord(config.mcp_servers) || !configRecord(config.features) ||
        ISOLATED_FEATURES.some(name => config.features[name] !== false) || config.web_search !== 'disabled' ||
        config.allow_login_shell !== false || config.analytics?.enabled !== false || config.otel != null ||
        (config.notify != null && (!Array.isArray(config.notify) || config.notify.length !== 0))) {
      throw isolationConfigFailure();
    }
    const entries = Object.entries(config.mcp_servers);
    if (entries.length > 64 || entries.some(([, server]) => !configRecord(server) || typeof server.enabled !== 'boolean')) {
      throw isolationConfigFailure();
    }
    const names = entries.filter(([, server]) => server.enabled).map(([name]) => name);
    if (names.length > 32 || names.some(name => !ISOLATION_MCP_NAME.test(name))) throw isolationConfigFailure();
    // The only permitted change from discovery to execution is disabling the
    // nominated servers. Comparing effective fingerprints also catches a new
    // provider or config entry appearing in between the two processes.
    const mcpServers = Object.fromEntries(entries.map(([name, server]) => [name, { ...server, enabled: false }]));
    const effectiveConfig = { ...config, mcp_servers: mcpServers };
    const { sha } = require('./unified-provenance');
    const identity = sha(effectiveConfig);
    const origin = this.isolatedWorkspaceOrigin;
    const projects = config.projects;
    const originTrust = origin && configRecord(projects) && projects[origin];
    const originTrustMissing = Boolean(origin && configRecord(projects) && !Object.hasOwn(projects, origin));
    let withoutIntroducedTrust;
    if (configRecord(originTrust) && Object.keys(originTrust).length === 1 && originTrust.trust_level === 'trusted') {
      const remainingProjects = Object.fromEntries(Object.entries(projects).filter(([key]) => key !== origin));
      withoutIntroducedTrust = sha({ ...effectiveConfig, projects: remainingProjects });
    }
    return { names, identity, originTrustMissing, withoutIntroducedTrust };
  }
  async _checkIsolatedWorkspacePolicy(signal, beforeExecute) {
    const { names, identity, withoutIntroducedTrust } = await this._readIsolatedWorkspacePolicy(signal, beforeExecute);
    if (names.length > 0) throw isolationConfigFailure();
    if (this.isolatedConfigIdentity === identity) return;
    // Codex records trust for the main Git root after attaching a linked
    // worktree. Allow that one new bookkeeping entry for the approved root
    // once, with every other effective config field unchanged.
    if (!this.thread || !this.isolatedOriginTrustMayAppear || this.isolatedConfigIdentity !== withoutIntroducedTrust) {
      throw isolationConfigFailure();
    }
    this.isolatedConfigIdentity = identity;
    this.isolatedOriginTrustMayAppear = false;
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
  _request(method, params = {}, { timeoutMs = this.requestTimeoutMs, signal, cleanup = false, turnStart = false, onWrite } = {}) {
    if (this.isolationPreflight && !ISOLATION_PREFLIGHT_METHODS.has(method)) {
      return Promise.reject(failure('CODEX_ISOLATION_PREFLIGHT_ONLY', { outcomeUnknown: false }));
    }
    return new Promise((resolve, reject) => {
      try {
        // turn/interrupt revokes this connection's own active turn after the
        // caller's guard has already been aborted. The normal guard would
        // reject it for the very cancellation it is meant to deliver. Cleanup
        // still writes through the transport, which refuses a closed client.
        if (cleanup) {
          if (this.closed || this.closing || this.terminalError) throw this.terminalError || failure('CODEX_CLIENT_CLOSED');
        } else this.guard(signal);
      } catch (error) { reject(error); return; }
      const id = this.nextId++;
      const finish = (error, value) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pending.delete(id);
        if (turnStart && this.turnStartPendingId === id) this.turnStartPendingId = null;
        if (error) reject(error); else resolve(value);
      };
      const abort = () => { const error = failure('ABORTED'); finish(error); this.fail(error); };
      const timer = setTimeout(() => {
        const error = failure('CODEX_REQUEST_TIMEOUT');
        finish(error);
        // A cleanup RPC timeout must not poison a connection that may already
        // have delivered the matching turn terminal.
        if (!cleanup) this.fail(error);
      }, timeoutMs);
      this.pending.set(id, { method, turnStart, resolve: value => finish(null, value), reject: error => finish(error) });
      if (turnStart) this.turnStartPendingId = id;
      signal?.addEventListener('abort', abort, { once: true });
      try { this.write({ id, method, params }); onWrite?.(); } catch (error) { finish(error); }
    });
  }
  _waitFor(promise, timeoutMs) {
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      Promise.resolve(promise).then(() => finish(true), () => finish(false));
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
          // run callbacks. A matching turn terminal is still required to settle
          // an active turn that close is interrupting, so it must reach the
          // abort state machine instead of being discarded.
          if (message.id != null) this.child.stdin.write(JSON.stringify({ id: message.id,
            ...(APPROVAL_METHODS.has(message.method) ? { result: { decision: 'cancel' } }
              : { error: { code: -32601, message: 'Client closing' } }) }) + '\n');
          else if (message.method === 'turn/completed' && this.active && !this.active.terminal) {
            this.notification(message);
          }
          continue;
        }
        if (typeof message.method === 'string') {
          if (message.id != null) this.reverseRequest(message).catch(error => this.fail(error));
          else this.notification(message);
        } else {
          const slot = this.pending.get(message.id);
          if (!slot) continue;
          // The App Server currently surfaces a required catalog startup failure
          // as an internal RPC error. Only identify our own verified bridge at
          // attach, before any prompt. Never surface its raw diagnostic.
          if (this.requiresSettingsCatalog && !this.everDispatched && !slot.turnStart &&
              ['thread/start', 'thread/resume', 'thread/fork'].includes(slot.method) &&
              message.error?.code === -32603 && typeof message.error.message === 'string' &&
              /\brequired MCP servers failed to initialize:\s*openbot_settings\s*:/i.test(message.error.message)) {
            slot.reject(failure('CODEX_SETTINGS_UNAVAILABLE', { rpcCode: -32603, outcomeUnknown: false,
              message: 'Bot Studio 的本机设置工具启动失败，任务未发送。请稍后重试。若仍然失败，请重启 Bot Studio。' }));
            continue;
          }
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
  async setExtraSkillRoots(extraRoots, { signal } = {}) {
    if (this.planPreflight) throw failure('CHATGPT_PREFLIGHT_ONLY');
    const roots = normalizeExtraSkillRoots(extraRoots);
    if (roots.length === 0) return { ok: true, supported: true, extraRoots: [] };
    if (this.isolatedWorkspaceOnly) throw failure('CODEX_ISOLATION_OPTIONS_INVALID', { outcomeUnknown: false });
    await this.initialize();
    this.guard(signal);
    this._lastExtraRootsAttempt = [...roots];
    try {
      await this._request('skills/extraRoots/set', { extraRoots: roots }, { signal });
      this.appliedExtraSkillRoots = [...roots];
      this.extraSkillRootsStatus = { ok: true, supported: true, extraRoots: [...roots] };
      if (this.thread) this.thread.extraSkillRoots = { ...this.extraSkillRootsStatus };
      return { ok: true, supported: true, extraRoots: [...roots] };
    } catch (error) {
      if (isRpcUnsupportedError(error)) {
        this.appliedExtraSkillRoots = [];
        this.extraSkillRootsStatus = { ok: false, supported: false, extraRoots: [], code: error.code };
        if (this.thread) this.thread.extraSkillRoots = { ...this.extraSkillRootsStatus };
        return { ok: false, supported: false, extraRoots: [], code: error.code };
      }
      throw error;
    }
  }
  async listSkills({ cwds, forceReload = false } = {}) {
    if (this.planPreflight) throw failure('CHATGPT_PREFLIGHT_ONLY');
    const normalizedCwds = cwds === undefined || cwds === null ? undefined : normalizeExtraSkillRoots(cwds);
    await this.initialize();
    this.guard();
    try {
      const result = await this._request('skills/list', {
        ...(normalizedCwds?.length ? { cwds: normalizedCwds } : {}),
        forceReload: Boolean(forceReload)
      });
      const entries = Array.isArray(result?.data) ? result.data : [];
      const skills = [];
      const errors = [];
      for (const entry of entries) {
        const entryCwd = typeof entry?.cwd === 'string' ? entry.cwd : null;
        if (Array.isArray(entry?.skills)) {
          for (const skill of entry.skills) {
            if (!skill || typeof skill !== 'object') continue;
            skills.push({
              name: typeof skill.name === 'string' ? skill.name : '',
              description: typeof skill.description === 'string' ? skill.description : '',
              path: typeof skill.path === 'string' ? skill.path : '',
              scope: typeof skill.scope === 'string' ? skill.scope : null,
              enabled: skill.enabled !== false,
              ...(skill.pluginId != null ? { pluginId: skill.pluginId } : {}),
              ...(skill.shortDescription != null ? { shortDescription: skill.shortDescription } : {}),
              ...(skill.interface && typeof skill.interface === 'object' ? { interface: skill.interface } : {}),
              ...(entryCwd ? { cwd: entryCwd } : {})
            });
          }
        }
        if (Array.isArray(entry?.errors)) {
          for (const err of entry.errors) {
            if (err && typeof err === 'object') {
              errors.push({
                path: typeof err.path === 'string' ? err.path : '',
                message: typeof err.message === 'string' ? err.message : ''
              });
            }
          }
        }
      }
      return { ok: true, supported: true, skills, data: entries, errors };
    } catch (error) {
      if (isRpcUnsupportedError(error)) {
        return { ok: false, supported: false, skills: [], data: [], errors: [], code: error.code };
      }
      throw error;
    }
  }
  async attach({ mode = 'start', threadId, model, expectedModelProvider, cwd = this.cwd, extraSkillRoots } = {}) {
    if (this.planPreflight) throw failure('CHATGPT_PREFLIGHT_ONLY');
    if (!['start', 'resume', 'fork'].includes(mode) || (mode !== 'start' && !token(threadId)) || (mode === 'start' && threadId)) throw failure('CODEX_ATTACH_INVALID');
    if (this.active || this.attaching || this.thread) throw failure('CODEX_CLIENT_BUSY');
    if (fs.realpathSync(path.resolve(cwd)) !== this.cwd) throw failure('CODEX_CWD_MISMATCH');
    if (model != null && !modelName(model)) throw failure('CODEX_MODEL_INVALID');
    const normalizedExtraRoots = normalizeExtraSkillRoots(extraSkillRoots);
    if (this.isolatedWorkspaceOnly && (mode === 'fork' || normalizedExtraRoots.length > 0)) {
      throw failure('CODEX_ISOLATION_OPTIONS_INVALID', { outcomeUnknown: false });
    }
    this.attaching = true;
    try {
      await this.initialize(); this.guard();
      if (this.runtimeAuthorization) await this._checkPlanConfiguration();
      if (this.macToolOnly) await this._checkMacToolPolicy();
      if (this.isolatedWorkspaceOnly) await this._checkIsolatedWorkspacePolicy();
      if (normalizedExtraRoots.length > 0 && !sameStringList(normalizedExtraRoots, this.appliedExtraSkillRoots)) {
        await this.setExtraSkillRoots(normalizedExtraRoots);
        this.guard();
      }
      // Both installed schemas were generated and inspected. Metadata-only
      // resume is present in 0.163; 0.149 must omit this newer parameter.
      const parts = this.initialization.version?.split('.').map(Number);
      const excludeTurns = parts && (parts[0] > 0 || parts[1] >= 163);
      // Confirmed in the installed 0.177.1 ThreadStartParams schema. Resume
      // and fork do not accept this flag. All paths still verify the receipt.
      const disableProviderFallback = mode === 'start' && parts &&
        (parts[0] > 0 || parts[1] > 177 || (parts[1] === 177 && parts[2] >= 1));
      const result = await this._request('thread/' + mode, { cwd: this.cwd, sandbox: 'workspace-write',
        approvalPolicy: 'on-request', approvalsReviewer: 'user', ...(model ? { model } : {}),
        ...(disableProviderFallback ? { allowProviderModelFallback: false } : {}),
        ...(this.macToolOnly ? { config: { 'features.multi_agent': false } } : {}),
        ...(mode !== 'start' ? { threadId, ...(excludeTurns ? { excludeTurns: true } : {}) } : {}) });
      const native = result?.thread;
      if (!token(native?.id) || (mode === 'resume' && native.id !== threadId) ||
          (mode === 'fork' && (native.id === threadId || native.forkedFromId !== threadId))) throw failure('CODEX_THREAD_IDENTITY_MISMATCH');
      // This identity came from this connection's successful attach response.
      // Even a later cwd/policy rejection must detach only this subscription.
      this.subscribedThreadId = native.id;
      if (this.runtimeAuthorization && result.modelProvider !== 'openai_chatgpt_plan') throw failure('CHATGPT_PROVIDER_MISMATCH');
      // The native default is an omitted model. Codex accepts literal model
      // IDs such as "auto" and "default", so never exempt a supplied ID.
      // Older App Servers may omit the duplicate fields on the thread.
      if ((model && result.model !== model) ||
          (native.model != null && native.model !== result.model) ||
          (native.modelProvider != null && native.modelProvider !== result.modelProvider) ||
          (expectedModelProvider !== undefined && (!token(expectedModelProvider) || !model ||
           result.modelProvider !== expectedModelProvider))) {
        throw failure('CODEX_MODEL_SOURCE_MISMATCH', { outcomeUnknown: false });
      }
      this.modelPinned = !!this.runtimeAuthorization || !!model;
      if (fs.realpathSync(result.cwd || native.cwd) !== this.cwd ||
          fs.realpathSync(native.cwd) !== this.cwd) throw failure('CODEX_CWD_MISMATCH');
      if (result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user' || result.sandbox?.type !== 'workspaceWrite' ||
          (Object.hasOwn(result.sandbox, 'networkAccess') && result.sandbox.networkAccess !== false)) throw failure('CODEX_POLICY_MISMATCH');
      for (const writable of result.sandbox.writableRoots || []) {
        const root = fs.realpathSync(writable);
        if (root !== this.cwd && !root.startsWith(this.cwd + path.sep)) throw failure('CODEX_POLICY_MISMATCH');
      }
      this.thread = { threadId: native.id, sessionId: native.id, sourceThreadId: mode === 'start' ? null : threadId,
        transport: 'appserver', resumed: mode === 'resume', sessionMode: mode, cwd: this.cwd,
        configuredModel: typeof result.model === 'string' ? result.model : null,
        ...(this.extraSkillRootsStatus ? { extraSkillRoots: { ...this.extraSkillRootsStatus } } : {}) };
      this.reportedReasoningEffort = result.reasoningEffort;
      return { ...this.thread };
    } catch (error) { this.fail(error); await this.close(); throw error; }
    finally { this.attaching = false; }
  }
  async runTurn({ text, skills, extraSkillRoots, signal, onDelta, onNotification, onSession, onDispatch,
    beforeExecute, beforeTurnAdmission, beforeTurnStart, effort, nativeSettingsSessionIdentity } = {}) {
    this.guard(signal, beforeExecute);
    if (!this.ready || !this.thread) throw failure('CODEX_NOT_ATTACHED');
    if (this.active) throw failure('CODEX_CLIENT_BUSY');
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > this.maxOutputBytes || (effort != null && !token(effort))) throw failure('CODEX_INPUT_INVALID');
    const normalizedExtraRoots = normalizeExtraSkillRoots(extraSkillRoots);
    const skillInputs = normalizeTurnSkillInputs(skills);
    if (this.isolatedWorkspaceOnly && (normalizedExtraRoots.length > 0 || skillInputs.length > 0)) {
      throw failure('CODEX_ISOLATION_OPTIONS_INVALID', { outcomeUnknown: false });
    }
    let resolve, reject;
    const completion = new Promise((yes, no) => { resolve = yes; reject = no; });
    // A rejection may occur while onSession/onDispatch is awaiting the host.
    completion.catch(() => {});
    let signalTurnReady, signalAbortTerminal;
    const turnReady = new Promise(resolve => { signalTurnReady = resolve; });
    const abortTerminalReady = new Promise(resolve => { signalAbortTerminal = resolve; });
    let extraRootsApplied = this.extraSkillRootsStatus?.ok === true && this.appliedExtraSkillRoots.length > 0;
    const active = { resolve, reject, signal, onDelta, onNotification: typeof onNotification === 'function' ? onNotification : null,
      beforeExecute, controller: new AbortController(), turnId: null, events: [], text: '',
      bytes: 0, eventBytes: 0, dispatched: false, terminal: false, aborting: false, abortTerminal: null,
      freshThreadTurn: this.thread.sessionMode === 'start' && !this.everDispatched,
      reasoningEffort: effort || this.reportedReasoningEffort,
      pendingAbortTerminals: [], turnReady, abortTerminalReady, signalTurnReady, signalAbortTerminal, itemTexts: new Map(),
      nativeSkillDelivery: { extraRootsApplied, explicitSkillsSent: skillInputs.map(skill => skill.name) } };
    if (nativeSettingsSessionIdentity && !this.isolatedWorkspaceOnly && !this.runtimeAuthorization) {
      active.claudeConsent = require('./native-settings-tools').createCodexClaudeConsent(nativeSettingsSessionIdentity,
        this.trustedMcp.filter(server => server.name === 'openbot_settings'),
        signal ? AbortSignal.any([signal, active.controller.signal]) : active.controller.signal);
    }
    this.active = active;
    const abort = () => { active.aborting = true; (async () => {
      // A cancel can race the turn/start response. Do not poll on a short
      // timer: Electron can be busy long enough to miss the response, which
      // used to skip turn/interrupt and turn a known cancel into unknown.
      const abortGraceMs = Math.max(1000, Number(this.requestTimeoutMs) || 15000);
      await this._waitFor(active.turnReady, abortGraceMs);
      let interruptAttempted = false;
      if (active.turnId && !active.terminal && !active.abortTerminal) {
        interruptAttempted = true;
        // The interrupt ack is separate from the terminal. Waiting for the
        // terminal (not the ack) keeps a slow or missing ack from discarding
        // an already-observed known outcome.
        this.interrupt().catch(() => {});
      }
      if (interruptAttempted) await this._waitFor(active.abortTerminalReady, abortGraceMs);
      const error = failure('ABORTED');
      if (active.abortTerminal) {
        error.outcomeUnknown = false;
        error.nativeTurnStatus = active.abortTerminal;
        error.nativeEvidence = this.evidence(active);
        // A matching native terminal proves the turn settled. Keep this
        // connection and its warm thread usable instead of tearing them down.
        active.terminal = true;
        active.reject(error);
        return;
      }
      this.fail(error); this.close().catch(() => {});
    })().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { this.fail(failure('CODEX_TURN_TIMEOUT')); this.close().catch(() => {}); }, this.timeoutMs);
    try {
      if (normalizedExtraRoots.length > 0) {
        if (sameStringList(normalizedExtraRoots, this.appliedExtraSkillRoots)) {
          extraRootsApplied = true;
        } else if (this.extraSkillRootsStatus?.code === 'CODEX_METHOD_UNSUPPORTED') {
          extraRootsApplied = false;
        } else if (this.extraSkillRootsStatus?.supported === false && sameStringList(normalizedExtraRoots, this._lastExtraRootsAttempt)) {
          extraRootsApplied = false;
        } else {
          const rootsResult = await this.setExtraSkillRoots(normalizedExtraRoots, { signal });
          extraRootsApplied = rootsResult.ok === true;
        }
        this.guard(signal, beforeExecute);
        active.nativeSkillDelivery.extraRootsApplied = Boolean(extraRootsApplied);
      }
      if (onSession) await Promise.race([Promise.resolve().then(() => onSession({ ...this.thread })), completion]);
      this.guard(signal, beforeExecute);
      if (onDispatch) await Promise.race([Promise.resolve().then(() => onDispatch()), completion]);
      this.guard(signal, beforeExecute);
      if (this.isolatedWorkspaceOnly) await this._checkIsolatedWorkspacePolicy(signal, beforeExecute);
      if (beforeTurnAdmission) {
        await Promise.race([Promise.resolve().then(beforeTurnAdmission), completion]);
        this.guard(signal, beforeExecute);
      }
      beforeTurnStart?.();
      active.dispatched = true;
      // Mark before writing: a failed write is still uncertain, never a fresh
      // empty thread that may be deleted.
      this.everDispatched = true;
      const writeStarted = Date.now();
      const input = skillInputs.length > 0
        ? [{ type: 'text', text, text_elements: [] }, ...skillInputs]
        : [{ type: 'text', text, text_elements: [] }];
      const request = this._request('turn/start', { threadId: this.thread.threadId,
        input, cwd: this.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user',
        sandboxPolicy: sandboxPolicy(this.cwd), ...(effort ? { effort } : {}) }, { turnStart: true });
      if (this.onMetric) {
        try { this.onMetric('turnStartWriteMs', Math.max(0, Date.now() - writeStarted)); } catch (_) {}
      }
      const result = await request;
      if (!token(result?.turn?.id)) throw failure('CODEX_TURN_IDENTITY_MISMATCH');
      active.turnId = result.turn.id;
      active.signalTurnReady?.();
      for (const terminal of active.pendingAbortTerminals.splice(0)) {
        if (terminal.turnId === active.turnId) {
          active.abortTerminal = terminal.status;
          active.signalAbortTerminal?.();
          break;
        }
      }
      for (const event of active.events.splice(0)) {
        if (this.terminalError) break;
        this.notification(event);
      }
      return await completion;
    } catch (error) {
      active.signalTurnReady?.();
      if (!active.terminal && active.dispatched) {
        if (error.outcomeUnknown === undefined) error.outcomeUnknown = true;
        if (!error.nativeEvidence) error.nativeEvidence = this.evidence(active);
        this.fail(error); await this.close();
      }
      throw error;
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      active.controller.abort();
      active.signalTurnReady?.();
      active.signalAbortTerminal?.();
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
    const params = message.params || {};
    const active = this.active;
    if (!active || active.terminal) return;
    if (active.aborting) {
      if (message.method === 'turn/completed' && params.threadId === this.thread.threadId &&
          params.turn && token(params.turn.id) &&
          ['completed', 'failed', 'interrupted'].includes(params.turn.status)) {
        // A terminal may arrive before turn/start names this connection's
        // turn. Buffer it by native turn id; an older turn's terminal must
        // never settle the current cancellation once the id is known.
        if (!active.turnId) {
          if (active.pendingAbortTerminals.length < 64) {
            active.pendingAbortTerminals.push({ turnId: params.turn.id, status: params.turn.status });
          }
        } else if (params.turn.id === active.turnId && !active.abortTerminal) {
          active.abortTerminal = params.turn.status;
          active.signalAbortTerminal?.();
        }
      }
      return;
    }
    const turnScoped = [
      'model/rerouted',
      'item/agentMessage/delta',
      'item/started',
      'item/completed',
      'item/fileChange/patchUpdated',
      'turn/diff/updated',
      'turn/completed',
      'turn/started',
      'error',
    ].includes(message.method);
    if (!turnScoped && message.method !== 'thread/tokenUsage/updated') return;
    if (params.threadId !== this.thread.threadId) return; // Other native threads may be broadcast.
    if (!active.turnId) {
      active.eventBytes += Buffer.byteLength(JSON.stringify(message));
      if (active.events.length >= 512 || active.eventBytes > this.maxOutputBytes) throw failure('CODEX_PROTOCOL_LIMIT');
      active.events.push(message); return;
    }
    const msgTurnId = params.turnId || params.turn?.id;
    if (msgTurnId !== active.turnId && !(message.method === 'turn/diff/updated' && !msgTurnId)) return;
    if (message.method === 'item/started' || message.method === 'item/completed')
      active.claudeConsent?.observe(message.method, params.item);
    if (message.method === 'model/rerouted' && this.modelPinned) {
      // The server can change a model after a successful attach. This turn
      // was already dispatched. Do not accept its output, approve a tool, or
      // mark the original subscription as verified. Never replay the prompt.
      this.fail(failure('CODEX_MODEL_SOURCE_MISMATCH', { outcomeUnknown: true }));
      return;
    }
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
      if (active.freshThreadTurn) active.taskUsage = normalizeUsage(params.tokenUsage?.total);
    } else if (message.method === 'model/rerouted') {
      if (modelName(params.toModel)) active.routedModel = params.toModel;
    } else if (message.method === 'error') {
      active.nativeError = safeTurnError(params.error);
    } else if (message.method === 'turn/completed') {
      if (!['completed', 'failed', 'interrupted'].includes(params.turn.status)) throw failure('CODEX_PROTOCOL_INVALID');
      for (const item of params.turn.items || []) {
        if (item?.type === 'agentMessage' && !active.itemTexts.has(item.id)) {
          this.notification({ method: 'item/completed', params: { threadId: params.threadId, turnId: active.turnId, item } });
        }
      }
      if (active.onNotification) {
        try { active.onNotification(message); } catch (_) {}
      }
      active.terminal = true;
      if (params.turn.status === 'completed') {
        // Last usage describes one request. Thread totals describe the task
        // only for the first turn in a thread created by this connection.
        const taskReceiptMetrics = normalizeTaskReceiptMetrics({
          model: active.routedModel || this.thread.configuredModel,
          reasoningEffort: active.reasoningEffort,
          turnDurationMs: params.turn.durationMs,
          usage: active.taskUsage,
          lastUsage: active.taskUsage ? undefined : active.usage,
        });
        active.resolve({ text: active.text, ...this.evidence(active), nativeTurnStatus: 'completed',
          ...(taskReceiptMetrics ? { taskReceiptMetrics } : {}),
          ...(active.nativeSkillDelivery ? { nativeSkillDelivery: active.nativeSkillDelivery } : {}) });
      } else active.reject(failure(params.turn.status === 'interrupted' ? 'ABORTED' : 'CODEX_TURN_FAILED',
        { outcomeUnknown: false, nativeEvidence: this.evidence(active), nativeTurnStatus: params.turn.status,
          ...(params.turn.status === 'failed' && (safeTurnError(params.turn.error) || active.nativeError)
            ? { nativeError: safeTurnError(params.turn.error) || active.nativeError } : {}) }));
      return;
    }
    if (active.onNotification) {
      try { active.onNotification(message); } catch (_) {}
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
    if (kind === 'input' && typeof this.onUserInput === 'function') {
      if (this.closed || this.closing || this.terminalError) return;
      const params = message.params || {}, active = this.active;
      const current = active && !active.terminal && !active.aborting && !active.signal?.aborted &&
        active.turnId && params.threadId === this.thread?.threadId && params.turnId === active.turnId;
      if (!current || !Array.isArray(params.questions) || params.questions.length === 0) {
        this.write({ id: message.id, error: { code: -32601, message: 'Bot Studio did not collect Codex user-input answers on this connection' } });
        if (current && typeof this.onStatus === 'function') {
          try { this.onStatus('Codex 请求填写回答；问题参数无效或当前状态不可交互，未提交回答。'); } catch (_) {}
        }
        return;
      }
      if (this.hostRequests.has(message.id) || this.hostRequests.size >= 32) throw failure('CODEX_PROTOCOL_LIMIT');
      this.hostRequests.add(message.id);
      try {
        let collectedAnswers = null;
        try {
          this.guard(active.signal, active.beforeExecute);
          const response = await this.onUserInput({ ...params, method: message.method }, { signal: active.controller?.signal || active.signal });
          this.guard(active.signal, active.beforeExecute);
          if (this.active === active && !active.terminal && !active.aborting && !active.signal?.aborted &&
              response && typeof response === 'object' && !Array.isArray(response) &&
              response.answers && typeof response.answers === 'object' && !Array.isArray(response.answers)) {
            const entries = Object.entries(response.answers);
            const validAnswers = entries.length > 0 && entries.every(([qId, entry]) =>
              typeof qId === 'string' && qId && !['__proto__', 'constructor', 'prototype', 'toJSON'].includes(qId) &&
              entry && typeof entry === 'object' && !Array.isArray(entry) &&
              Array.isArray(entry.answers) && entry.answers.every(a => typeof a === 'string')
            );
            if (validAnswers) {
              collectedAnswers = Object.fromEntries(entries.map(([qId, entry]) => [qId, { answers: [...entry.answers] }]));
            }
          }
        } catch (_) { collectedAnswers = null; }
        if (!this.closed && !this.closing && !this.terminalError) {
          if (collectedAnswers) this.write({ id: message.id, result: { answers: collectedAnswers } });
          else this.write({ id: message.id, error: { code: -32601, message: 'Bot Studio did not collect Codex user-input answers on this connection' } });
        }
      } finally { this.hostRequests.delete(message.id); }
      return;
    }
    if (kind) {
      if (this.closed || this.closing || this.terminalError) return;
      const params = message.params || {}, active = this.active;
      const current = active && !active.terminal && !active.aborting && !active.signal?.aborted &&
        active.turnId && params.threadId === this.thread?.threadId && params.turnId === active.turnId;
      const confirm = current && kind === 'elicitation' && active.claudeConsent?.claim(params);
      if (confirm) {
        if (this.hostRequests.has(message.id) || this.hostRequests.size >= 32) throw failure('CODEX_PROTOCOL_LIMIT');
        this.hostRequests.add(message.id);
        try {
          let action = 'cancel';
          try {
            this.guard(active.signal, active.beforeExecute);
            const answer = await confirm();
            this.guard(active.signal, active.beforeExecute);
            if (this.active === active && !active.terminal && !active.aborting && !active.controller.signal.aborted &&
                params.turnId === active.turnId && params.threadId === this.thread?.threadId)
              action = answer === 'accept' ? 'accept' : answer === 'decline' ? 'decline' : 'cancel';
          } catch (_) { action = 'cancel'; }
          if (!this.closed && !this.closing && !this.terminalError) {
            this.write({id:message.id,result:action === 'accept' ? {action,content:{}} : {action}});
          }
        } finally { this.hostRequests.delete(message.id); }
        return;
      }
      if (kind === 'elicitation') this.write({ id: message.id, result: { action: current ? 'decline' : 'cancel' } });
      else if (kind === 'permissions') this.write({ id: message.id, result: { permissions: {}, scope: 'turn' } });
      // RequestUserInputResponse has answers only, with no decline/cancel
      // variant. An empty map would pretend that the host collected answers.
      else this.write({ id: message.id, error: { code: -32601, message: 'Bot Studio cannot collect Codex user-input answers on this connection' } });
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
    return this._request('turn/interrupt', { threadId: this.thread.threadId, turnId: active.turnId },
      { timeoutMs: Math.max(1000, this.requestTimeoutMs), cleanup: true,
        onWrite: () => { active.interruptRequested = true; } });
  }
  // A pre-warmed empty thread created by this feature may be deleted only
  // before any turn was dispatched. Resume/bound threads are never eligible;
  // the pool enforces that wider rule, this method enforces the connection one.
  async deleteUndispatchedThread() {
    if (this.closed || this.closing || this.terminalError) throw failure('CODEX_DELETE_NOT_ALLOWED');
    if (this.active || this.everDispatched || !this.thread ||
        this.subscribedThreadId !== this.thread.threadId) throw failure('CODEX_DELETE_NOT_ALLOWED');
    const threadId = this.thread.threadId;
    const result = await this._request('thread/delete', { threadId });
    if (result && typeof result.status === 'string' && !['deleted', 'notFound', 'notLoaded'].includes(result.status)) {
      throw failure('CODEX_RPC_REJECTED');
    }
    this.thread = null;
    this.subscribedThreadId = null;
    return result || { status: 'deleted' };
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
      if (error.outcomeUnknown === undefined) error.outcomeUnknown = this.active.dispatched;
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
      if (!this.terminalError && this.active.dispatched) {
        // A dispatched turn can still be settled by its native interrupted
        // terminal after close interrupts and detaches. Do not reject it here;
        // `_close()` waits for that terminal before unsubscribe and then
        // settles the run with the strongest evidence available.
        this.active.aborting = true;
        this.active.closeRequested = true;
      } else {
        if (error.outcomeUnknown === undefined) error.outcomeUnknown = this.active.dispatched;
        if (!error.nativeEvidence) error.nativeEvidence = this.evidence();
        this.active.reject(error);
      }
    }
    for (const slot of [...this.pending.values()]) {
      // Keep only the active turn/start request alive long enough to learn its
      // native turn id; `_close()` then interrupts that exact turn.
      if (slot.turnStart && this.active?.dispatched && !this.active.turnId && !this.active.terminal) continue;
      slot.reject(error);
    }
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
        if (active?.dispatched && !active.turnId && !active.terminal) {
          await this._waitFor(active.turnReady, Math.min(Math.max(0, Number(this.requestTimeoutMs) || 0), 2000));
        }
        if (active?.dispatched && active.turnId && !active.terminal && !active.interruptRequested) {
          active.interruptRequested = true;
          try {
            await this._closeRequest('turn/interrupt', { threadId: this.subscribedThreadId, turnId: active.turnId });
            this.closeEvidence.interrupt = 'acknowledged';
          } catch (error) { this.closeEvidence.interrupt = error.code; }
        }
        if (active?.closeRequested && active.turnId && !active.terminal && !active.abortTerminal) {
          // The interrupt ack and the turn terminal are separate frames. Wait
          // briefly for the terminal so a known interrupted outcome is not
          // downgraded to unknown by an app quit that races the final frame.
          await this._waitFor(active.abortTerminalReady, 2000);
        }
        const closeError = this._settleClosingTurn(active);
        if (!active?.turnId && this.turnStartPendingId != null) {
          const slot = this.pending.get(this.turnStartPendingId);
          if (slot) slot.reject(closeError || failure('CODEX_CLIENT_CLOSED', { outcomeUnknown: active?.dispatched === true }));
        }
        try {
          const result = await this._closeRequest('thread/unsubscribe', { threadId: this.subscribedThreadId });
          if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(result?.status)) throw failure('CODEX_UNSUBSCRIBE_INVALID');
          this.closeEvidence.unsubscribe = { status: result.status };
        } catch (error) {
          this.closeEvidence.unsubscribe = { status: 'unconfirmed', code: error.code };
        }
      }
      this._settleClosingTurn(this.active);
      // Unsubscribe is connection-scoped. It does NOT promise immediate thread
      // unload or writer-lock release: the server retains an inactivity grace
      // period and may have other subscribers. EOF also removes this connection.
      await this._stop();
      return this.closeEvidence;
    } finally { this.closed = true; }
  }
  _settleClosingTurn(active) {
    if (!active?.closeRequested || active.terminal) return null;
    const interrupted = typeof active.abortTerminal === 'string';
    const error = failure(interrupted ? 'ABORTED' : 'CODEX_CLIENT_CLOSED');
    error.outcomeUnknown = !interrupted;
    if (interrupted) error.nativeTurnStatus = active.abortTerminal;
    error.nativeEvidence = this.evidence(active);
    active.terminal = true;
    active.reject(error);
    return error;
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
