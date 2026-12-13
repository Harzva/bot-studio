'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { emptyAcpReply } = require('./agent-error-remediation');
const { executorFileIdentity, assertExecutorExecutable } = require('./executor-file-identity');
const { AcpClient, runAgent, findBin, agentLaunch, normalizeMcpServers, assertMcpSupport, checkBeforeExecute: beforeExecute,
  kimiNativeResumeUnverified, claudeNativeResumeUnverified, cliNativeResumeUnverified,
  isSupportedCliNativeResumeAgent, isValidCliNativeSessionId,
  createProcessOwner, hasOwnedProcesses, stopOwnedProcesses, markNativePreEffectTerminal } = require('./agents');

const resumeErrorFor = (specId) => {
  if (specId === 'claude') return claudeNativeResumeUnverified();
  if (specId === 'kimi') return kimiNativeResumeUnverified();
  return cliNativeResumeUnverified(specId);
};

const stopped = () => new Error('已停止');
const openCodeSessionUnavailable = () => Object.assign(new Error('无法用原 OpenCode 版本续接此会话。请恢复原执行器，或明确新建会话。'), { code: 'OPENCODE_SESSION_RUNTIME_UNAVAILABLE' });
const antigravityResumeUnavailable = () => Object.assign(new Error('未能恢复选定的 Antigravity 原会话，未发送提示词。'), { code: 'AGY_RESUME_UNAVAILABLE' });
const authenticationRequired = error => error?.code === 'ACP_AUTH_REQUIRED' || error?.rpcCode === -32000 && /auth(?:entication|orization)?\s*(?:is\s+)?required|not\s+(?:logged|signed)\s+in|unauthenticated|未登录|需要登录/i.test(error.message || '');
const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
};

/**
 * Persistent conversation ownership for ACP; CLI is deliberately one-shot.
 * The file contains identifiers and provider/cwd metadata, never prompts, output,
 * credentials or environment variables. ACP session/load may replay history; its
 * replay is suppressed here, so callers receive only this turn's new text.
 */
class AgentRuntime {
  constructor(opts = {}) {
    this.dir = opts.dir;
    this.file = this.dir ? path.join(this.dir, 'agent-sessions.json') : null;
    this.Client = opts.AcpClient || AcpClient;
    this.runAgent = opts.runAgent || runAgent;
    this.claudeRepair = opts.claudeRepair || null;
    this.clientOptions = opts.clientOptions || {};
    this.sessions = new Map();
    this.queues = new Map();
    this.operations = new Set();
    this.processOwners = new Map();
    this.cleanupFailures = new Map();
    this.drains = new Map();
    this.invalidations = new Map();
    this.recoveryFailures = new Map();
    this.saved = Object.create(null);
    this.closed = false;
    this.loadWarning = '';
    if (this.file) {
      try {
        const stat = fs.statSync(this.file);
        if (stat.size > 1024 * 1024) throw new Error('会话索引超过上限');
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (!data || data.version !== 1 || !data.sessions || typeof data.sessions !== 'object') throw new Error('会话索引格式无效');
        for (const [key, value] of Object.entries(data.sessions)) {
          if (value && typeof value.sessionId === 'string' && typeof value.provider === 'string' && typeof value.cwd === 'string') {
            this.saved[key] = { sessionId: value.sessionId, provider: value.provider, cwd: value.cwd,
              ...(value.nativeResume === true ? { nativeResume: true } : {}),
              ...(Object.hasOwn(value, 'openCodeExecutable') ? { openCodeExecutable: value.openCodeExecutable } : {}) };
          }
        }
      } catch (e) { if (e.code !== 'ENOENT') this.loadWarning = '会话索引无法读取，使用新会话：' + e.message; }
    }
  }

  persist() {
    if (!this.file) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, sessions: this.saved }, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.file);
    } finally { try { fs.unlinkSync(temporary); } catch (e) {} }
  }

  status(sessionKey) {
    const state = this.sessions.get(sessionKey);
    const saved = this.saved[sessionKey];
    return { sessionId: (state && state.sessionId) || (saved && saved.sessionId) || null,
      provider: (state && state.provider) || (saved && saved.provider) || null,
      cwd: (state && state.cwd) || (saved && saved.cwd) || null,
      active: !!(state && !state.client.closed),
      authentication: state?.authentication || 'unknown',
      cleanupPending: this.cleanupFailures.has(sessionKey) || this.drains.has(sessionKey),
      recoveryBlocked: !!this._recoveryFailure(sessionKey),
      ...(typeof state?.client.snapshot === 'function' ? { adapterState: state.client.snapshot() } : {}),
      queued: [...this.operations].filter((op) => op.key === sessionKey).length };
  }

  _recoveryFailure(sessionKey) {
    const failure = this.recoveryFailures.get(sessionKey);
    if (!failure) return null;
    const sessionId = this.saved[sessionKey]?.sessionId || this.sessions.get(sessionKey)?.sessionId || null;
    if (sessionId !== failure.previousSessionId) { this.recoveryFailures.delete(sessionKey); return null; }
    return failure;
  }

  _recoveryFailureError(sessionKey, failure) {
    return Object.assign(new Error('上下文恢复尚未写入会话索引；旧会话已禁止复用，请先完成失效或显式重置。'), {
      code: 'CONTEXT_RECOVERY_PERSIST_FAILED', sessionKey, previousSessionId: failure.previousSessionId,
      persistence: 'failed',
    });
  }

  openCodeSessionExecutable(sessionKey) {
    const prior = this.saved[sessionKey];
    if (!prior) return { existing: false, executable: null };
    const identity = prior.openCodeExecutable;
    if (!Object.hasOwn(prior, 'openCodeExecutable')) return { existing: true, executable: null };
    try {
      if (!identity || typeof identity.path !== 'string' || !path.isAbsolute(identity.path)) throw new Error('Invalid identity');
      assertExecutorExecutable(identity);
      return { existing: true, executable: identity.path };
    } catch (_) { throw openCodeSessionUnavailable(); }
  }

  sessionKeys() {
    return new Set([...this.sessions.keys(), ...Object.keys(this.saved), ...this.processOwners.keys(),
      ...this.cleanupFailures.keys(), ...this.drains.keys(), ...Array.from(this.operations, operation => operation.key)]);
  }

  run(opts = {}) { return this._run(opts, false); }
  // Keep queued one-shot ACP tasks one-shot while retaining their process owner.
  runOnce(opts = {}) { return this._run(opts, true); }
  // Explicit host actions share the same queue, guards, ownership and cleanup.
  initialize(opts = {}) { return this._run(opts, false, 'initialize'); }
  authenticate(opts = {}) { return this._run({ ...opts, authMethodId: opts.authMethodId }, false, 'authenticate'); }
  configure(opts = {}) {
    try { opts = { ...opts, configuration: structuredClone(opts.configuration) }; }
    catch (_) { return Promise.reject(new Error('ACP 配置参数无效')); }
    return this._run(opts, false, 'configure');
  }

  _run(opts, oneShot, action = 'prompt') {
    if (this.closed) return Promise.reject(new Error('智能体运行时已关闭'));
    if (typeof opts.sessionKey !== 'string' || !opts.sessionKey) return Promise.reject(new Error('没有指定 sessionKey'));
    if (opts.nativeResume !== undefined || opts.verifyNativeResume !== undefined) {
      const { sessionId, cwd } = opts.nativeResume || {};
      const guard = opts.beforeExecute, verify = opts.verifyNativeResume;
      const transport = opts.transport === 'acp' ? 'acp' : opts.transport === 'cli' ? 'cli' : (opts.spec?.defaultTransport || (opts.spec?.cli ? 'cli' : 'acp'));
      const specId = opts.spec?.id;
      const cliResume = transport === 'cli' && isSupportedCliNativeResumeAgent(specId);
      const kimiAcpResume = specId === 'kimi' && transport === 'acp';
      if (oneShot || action !== 'prompt' || (!cliResume && !kimiAcpResume)) {
        return Promise.reject(resumeErrorFor(specId));
      }
      if (kimiAcpResume && (opts.spec.adapter?.capabilities.sessions === 'oneshot' ||
          typeof verify !== 'function' || typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(sessionId) ||
          typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0'))) {
        return Promise.reject(kimiNativeResumeUnverified());
      }
      if (cliResume && (typeof verify !== 'function' || !isValidCliNativeSessionId(specId, sessionId) ||
          typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0'))) {
        return Promise.reject(resumeErrorFor(specId));
      }
      const nativeResume = Object.freeze({ sessionId, cwd });
      opts = { ...opts, nativeResume, beforeExecute: () => {
        beforeExecute({ beforeExecute: guard });
        beforeExecute({ beforeExecute: () => verify(nativeResume) });
      } };
    }
    const recoveryFailure = this._recoveryFailure(opts.sessionKey);
    if (recoveryFailure) return Promise.reject(this._recoveryFailureError(opts.sessionKey, recoveryFailure));
    if (this.cleanupFailures.has(opts.sessionKey)) return Promise.reject(this.cleanupFailures.get(opts.sessionKey));
    if (this.drains.has(opts.sessionKey)) return Promise.reject(Object.assign(new Error('智能体进程仍在清理'), { code: 'AGENT_RUNTIME_DRAINING' }));
    // Capture the trusted host's bridge lease before enqueueing. Later mutation
    // of the caller's object must not change the configuration of a queued turn.
    try { if (opts.mcpServers !== undefined) opts = { ...opts, mcpServers: normalizeMcpServers(opts.mcpServers) }; }
    catch (error) { return Promise.reject(error); }
    let owner = this.processOwners.get(opts.sessionKey);
    if (!owner) { owner = createProcessOwner(); this.processOwners.set(opts.sessionKey, owner); }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', abort, { once: true });
    }
    const operation = { key: opts.sessionKey, controller, started: false };
    this.operations.add(operation);
    const previous = this.queues.get(opts.sessionKey) || Promise.resolve();
    const work = previous.catch(() => {}).then(() => {
      if (controller.signal.aborted || this.closed) throw stopped();
      const blocked = this._recoveryFailure(opts.sessionKey);
      if (blocked) throw this._recoveryFailureError(opts.sessionKey, blocked);
      if (this.cleanupFailures.has(opts.sessionKey)) throw this.cleanupFailures.get(opts.sessionKey);
      operation.started = true;
      return this.execute({ ...opts, processOwner: owner, signal: controller.signal }, oneShot, action);
    }).catch(error => {
      if (error?.code === 'AGENT_CLEANUP_FAILED') this.cleanupFailures.set(opts.sessionKey, error);
      throw error;
    });
    const tail = work.catch(() => {});
    this.queues.set(opts.sessionKey, tail);
    const settled = work.finally(() => {
      this.operations.delete(operation);
      if (opts.signal) opts.signal.removeEventListener('abort', abort);
      if (this.queues.get(opts.sessionKey) === tail) this.queues.delete(opts.sessionKey);
      if (!this.cleanupFailures.has(opts.sessionKey) && !this.sessions.has(opts.sessionKey) &&
          ![...this.operations].some(op => op.key === opts.sessionKey) && !hasOwnedProcesses(owner)) this.processOwners.delete(opts.sessionKey);
    });
    operation.promise = settled;
    // An aborted queued request must finish promptly even while the preceding
    // turn is waiting on an agent. It is still retained in the internal queue.
    const cancelled = new Promise((resolve, reject) => {
      const listener = () => { if (!operation.started) reject(stopped()); };
      operation.abortListener = listener;
      controller.signal.addEventListener('abort', listener, { once: true });
      if (controller.signal.aborted) listener();
    });
    return Promise.race([settled, cancelled]).finally(() => controller.signal.removeEventListener('abort', operation.abortListener));
  }

  async execute(opts, oneShot = false, action = 'prompt') {
    // Resolve only at the head of the queue, within the existing execution lease.
    const routed = this.claudeRepair && action === 'prompt' && opts.spec?.id === 'claude' &&
      (!opts.spaceId || opts.spaceId === 'personal');
    const unavailable = () => Object.assign(new Error('此轮 Claude 协作连接不可用。'), {code:'CLAUDE_PEER_SCOPE'});
    if (opts.claudeTextOnly && (!routed || !oneShot)) throw unavailable();
    if (!routed) return this.executePrepared(opts, oneShot, action);
    beforeExecute(opts);
    const route = await this.claudeRepair.begin(opts);
    if (opts.claudeTextOnly && !route) throw unavailable();
    if (!route) return this.executePrepared(opts, oneShot, action);
    let isolated;
    try {
      const prepared = { ...opts, model: route.model, env: route.env, beforeExecute: route.guard };
      if (opts.claudeTextOnly) {
        isolated = require('./claude-peer').isolateClaudeTurn(prepared);
        Object.assign(prepared, isolated.options);
      }
      const result = await this.executePrepared(prepared, oneShot, action, route.context);
      if (!route.evidence().completed) {
        throw Object.assign(new Error('未能确认 Claude 使用选定的连接。请核对本轮结果。'),
          { code:'CLAUDE_ROUTE_UNVERIFIED', outcomeUnknown:true });
      }
      return result;
    } finally {
      route.close();
      isolated?.close();
    }
  }

  async executePrepared(opts, oneShot, action, claudeContext) {
    // run() calls execute only when this session's existing queue reaches the
    // operation. A capability check performed before enqueueing is insufficient.
    beforeExecute(opts);
    const { sessionKey, spec, signal, nativeResume } = opts;
    opts.assertAntigravityAvailable?.();
    if (!spec) throw new Error('没有指定智能体');
    if (action === 'prompt' && (typeof opts.prompt !== 'string' || !opts.prompt.trim())) throw new Error('提示词是空的');
    if (opts.transport != null && !['cli', 'acp'].includes(opts.transport)) throw Object.assign(new Error('不支持的智能体协议'), { code: 'AGENT_TRANSPORT_UNSUPPORTED' });
    const transport = opts.transport === 'acp' ? 'acp' : opts.transport === 'cli' ? 'cli' : (spec.defaultTransport || (spec.cli ? 'cli' : 'acp'));
    const antigravityResume = opts.antigravityResume;
    if (antigravityResume && (spec.id !== 'agy' || transport !== 'acp' || oneShot ||
        spec.adapter || typeof antigravityResume.sessionId !== 'string' ||
        !path.isAbsolute(antigravityResume.geminiDir) || antigravityResume.appData !== 'antigravity')) {
      throw antigravityResumeUnavailable();
    }
    if (action !== 'prompt' && transport !== 'acp') throw Object.assign(new Error('这个执行方式不提供 ACP 会话配置'), { code: 'ACP_CONFIGURATION_UNSUPPORTED' });
    if (action !== 'prompt' && spec.adapter?.capabilities.sessions === 'oneshot') {
      throw Object.assign(new Error('此适配器只允许单次任务，不能保留初始化会话'), { code: 'ACP_CONFIGURATION_UNSUPPORTED' });
    }
    const mcpServers = normalizeMcpServers(opts.mcpServers);
    assertMcpSupport(spec, transport, mcpServers);
    const cwd = fs.realpathSync(path.resolve(opts.cwd || process.cwd()));
    if (!fs.statSync(cwd).isDirectory()) throw new Error('工作目录无效');
    if (nativeResume) {
      if (spec.id === 'claude') {
        if (transport !== 'cli' || nativeResume.cwd !== cwd) throw claudeNativeResumeUnverified();
      } else if (isSupportedCliNativeResumeAgent(spec.id)) {
        let resumeCwd = '';
        try { resumeCwd = fs.realpathSync(path.resolve(nativeResume.cwd)); } catch {}
        if (transport !== 'cli' || !resumeCwd || resumeCwd !== cwd) throw cliNativeResumeUnverified(spec.id);
      } else if (transport !== 'acp' || nativeResume.cwd !== cwd) {
        throw kimiNativeResumeUnverified();
      }
    }
    const launch = agentLaunch(spec, opts);
    const bin = launch?.path || opts.bin || findBin(spec.bin, opts.pathEnv || process.env.PATH) || spec.bin;
    // Include all spec fields and the actual executable, so changing a preset,
    // arguments, transport or directory cannot attach to an unrelated session.
    // Tool configuration changes create a fresh conversation. Only its digest
    // enters the session index; bridge tokens and server configuration stay in
    // memory. Keep the old digest for ordinary turns with no injected tools.
    let executableIdentity = null;
    try { const stat = fs.statSync(bin); executableIdentity = [fs.realpathSync(bin), stat.dev, stat.ino, stat.size, stat.mtimeMs]; } catch (_) {}
    const runEnv = launch?.env || opts.env || this.clientOptions?.env || process.env;
    if (launch) executableIdentity = launch.identityPaths.map(file => {
      const identity = executorFileIdentity(file);
      return [identity.path, identity.dev, identity.ino, identity.size, identity.mtimeMs];
    });
    const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'QWEN_HOME', 'KIMI_HOME', 'CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_CONFIG_DIR'];
    if (spec.id === 'kimi') keys.push('KIMI_CODE_HOME');
    if (spec.id === 'opencode' && runEnv.OPENCODE_DISABLE_AUTOUPDATE === '1' && runEnv.OPENCODE_DB) keys.push('OPENCODE_DB', 'XDG_DATA_HOME');
    const credentialContext = Object.fromEntries(keys.filter(key => typeof runEnv[key] === 'string').map(key => [key, runEnv[key]]));
    const observationIdentity = opts.appObservationSessionIdentity
      ? require('./app-observation-tools').appObservationSessionIdentity(opts.appObservationSessionIdentity, mcpServers.filter(s => s.name === 'app_observation')) : null;
    const settingsIdentity = opts.nativeSettingsSessionIdentity
      ? require('./native-settings-tools').nativeSettingsSessionIdentity(opts.nativeSettingsSessionIdentity, mcpServers.filter(s => s.name === 'openbot_settings')) : null;
    const phoneIdentity = opts.androidPhoneSessionIdentity
      ? require('./android-device-tools').androidPhoneSessionIdentity(opts.androidPhoneSessionIdentity, mcpServers.filter(s => s.name === 'android_phone')) : null;
    const computerIdentity = opts.macComputerSessionIdentity
      ? require('./mac-computer-tools').macComputerSessionIdentity(opts.macComputerSessionIdentity, mcpServers.filter(s => s.name === 'openbot_computer')) : null;
    if (mcpServers.some(s => s.name === 'openbot_computer') && !computerIdentity) throw Object.assign(new Error('Mac 工具缺少本轮宿主会话授权'), { code: 'MAC_COMPUTER_AUTHORITY_REQUIRED' });
    const hasOpenbotMcp = mcpServers.some(s => s.name === 'openbot_mcp');
    const { stableOpenBotMcpIdentity } = require('./delegation-guard');
    const stableServers = mcpServers.map(s => s.name === 'app_observation' && observationIdentity ? observationIdentity : s.name === 'openbot_settings' && settingsIdentity ? settingsIdentity : s.name === 'android_phone' && phoneIdentity ? phoneIdentity : s.name === 'openbot_computer' && computerIdentity ? computerIdentity : s.name === 'openbot_mcp' ? stableOpenBotMcpIdentity(s, opts.openbotMcpSessionIdentity) : s);
    const mcpTransportKey = crypto.createHash('sha256').update(JSON.stringify(mcpServers)).digest('hex');
    const provider = crypto.createHash('sha256').update(JSON.stringify(stable({ spec, bin, transport, cwd, executableIdentity, credentialContext,
      ...(claudeContext ? { claudeContext } : {}),
      ...(antigravityResume ? { antigravityResume } : {}),
      ...(transport === 'acp' && typeof opts.onPermission === 'function' ? { hostTools: 'acp-host-tools-v1' } : {}),
      ...(mcpServers.length ? { mcpServers: stableServers } : {}) }))).digest('hex');
    const status = (message) => { if (typeof opts.onStatus === 'function') opts.onStatus(message); };
    if (this.loadWarning) {
      status(nativeResume ? '会话索引无法读取，重新核对原 Kimi 会话' : this.loadWarning);
      this.loadWarning = '';
    }
    let state = this.sessions.get(sessionKey);
    const saved = this.saved[sessionKey];
    if (nativeResume) {
      const expectedResumeCwd = isSupportedCliNativeResumeAgent(spec.id) && spec.id !== 'claude'
        ? (() => { try { return fs.realpathSync(path.resolve(nativeResume.cwd)); } catch { return ''; } })()
        : nativeResume.cwd;
      if ((saved && (saved.provider !== provider || saved.cwd !== cwd || saved.sessionId !== nativeResume.sessionId)) ||
          (state && (state.provider !== provider || state.cwd !== cwd ||
            (state.sessionId && (!state.nativeResume || state.sessionId !== nativeResume.sessionId)))) ||
          expectedResumeCwd !== cwd) {
        throw resumeErrorFor(spec.id);
      }
    } else if (saved?.nativeResume || state?.nativeResume) {
      throw resumeErrorFor(spec.id);
    }
    const pinOpenCode = spec.id === 'opencode' && transport === 'acp' && !oneShot && spec.adapter?.capabilities.sessions !== 'oneshot';
    if (pinOpenCode && saved && Object.hasOwn(saved, 'openCodeExecutable') &&
        this.openCodeSessionExecutable(sessionKey).executable !== fs.realpathSync(bin)) throw openCodeSessionUnavailable();
    if ((state && state.provider !== provider) || (saved && saved.provider !== provider)) {
      if (pinOpenCode && saved) throw openCodeSessionUnavailable();
      if (state) await state.client.close();
      state = null;
      this.sessions.delete(sessionKey);
      delete this.saved[sessionKey];
      this.persist();
      status('智能体配置或工作目录已变更，创建独立会话');
    }
    // A new settings or observation lease requires a new client connection. Preserve the
    // saved ACP session and reload it with the new bridge; never reuse a client
    // holding a dead socket or old credential. Stable identity never grants tools.
    if (state && (observationIdentity || settingsIdentity || phoneIdentity || computerIdentity || hasOpenbotMcp) && state.mcpTransportKey !== mcpTransportKey) {
      await state.client.close(); this.sessions.delete(sessionKey); state = null;
    }
    if (signal.aborted) throw stopped();
    if (action === 'prompt' && (oneShot || transport === 'cli' || spec.adapter?.capabilities.sessions === 'oneshot')) {
      if (state) { await state.client.close(); this.sessions.delete(sessionKey); }
      if (this.saved[sessionKey]) { delete this.saved[sessionKey]; this.persist(); }
      beforeExecute(opts);
      if (!(isSupportedCliNativeResumeAgent(spec.id) && nativeResume) && typeof opts.onSession === 'function') {
        await opts.onSession({ sessionId: null, provider, cwd, transport, resumed: false, sessionMode: 'oneshot' });
      }
      beforeExecute(opts);
      if (typeof opts.onDispatch === 'function') await opts.onDispatch();
      beforeExecute(opts);
      try {
        const result = await this.runAgent({ ...opts, cwd, bin, ...(launch?.product === 'codex' ? { env: runEnv,
          expectedLaunchIdentity: opts.expectedLaunchIdentity || launch.identity } : {}) });
        if (result.sessionId && typeof opts.onSession === 'function') await opts.onSession(result);
        return result;
      } catch (error) {
        if (error.nativeEvidence?.sessionId && typeof opts.onSession === 'function') await opts.onSession(error.nativeEvidence);
        throw error;
      }
    }
    if (!spec.acp) throw new Error(spec.name + ' 没有配置 ACP 方式');
    if (action === 'configure' && (!state || state.client.closed || !state.sessionId ||
        opts.configuration?.sessionId !== state.sessionId || opts.expectedProvider !== provider)) {
      throw Object.assign(new Error('会话已变化，请重新初始化并选择配置'), { code: 'ACP_STALE_SESSION' });
    }
    let sessionMode = 'new';
    let resumed = false;
    let text = '';
    let outputBytes = 0;
    let deliver = false;
    const maxOutputBytes = opts.maxOutputBytes || 8 * 1024 * 1024;
    const onUpdate = (update) => {
      if (!deliver || signal.aborted) return;
      if (update.text) {
        outputBytes += Buffer.byteLength(update.text);
        if (outputBytes > maxOutputBytes) throw new Error('智能体输出超过上限');
        text += update.text;
        if (typeof opts.onDelta === 'function') opts.onDelta(update.text);
      }
      if (update.status) status(update.status);
    };
    const onNotification = (msg) => {
      if (!deliver || signal.aborted) return;
      if (typeof opts.onNotification === 'function') opts.onNotification(msg);
    };
    const onPermission = typeof opts.onPermission === 'function'
      ? async (params, operation) => {
        beforeExecute(opts);
        const choice = await opts.onPermission(params, { signal: operation?.signal ? AbortSignal.any([signal, operation.signal]) : signal });
        beforeExecute(opts);
        return choice;
      } : undefined;
    if (state && state.client.closed) { await state.client.close(); this.sessions.delete(sessionKey); state = null; }
    if (!state) {
      const baseEnv = launch ? launch.env : (opts.env || this.clientOptions?.env || process.env);
      const clientEnv = spec.id === 'codex' ? baseEnv : (() => {
        if (!Object.prototype.hasOwnProperty.call(baseEnv, 'CODEX_THREAD_ID') && baseEnv.CODEX_THREAD_ID === undefined) return baseEnv;
        const copy = { ...baseEnv };
        delete copy.CODEX_THREAD_ID;
        return copy;
      })();
      const client = new this.Client({ ...this.clientOptions, ...opts, bin: launch?.command || bin, cwd,
        args: launch ? [...launch.args, ...launch.acpArgs] : [
          ...(spec.acp.args || []),
          ...(antigravityResume ? ['--gemini-dir', antigravityResume.geminiDir, '--app-data-dir', antigravityResume.appData] : [])
        ],
        ...(antigravityResume ? { strictLoadSessionIdentity: 'antigravity' } : {}),
        env: launch ? launch.env : clientEnv, onUpdate, onNotification, onPermission, mcpServers });
      state = { client, provider, cwd, sessionId: null, mcpTransportKey, authentication: 'unknown' };
      this.sessions.set(sessionKey, state);
    } else {
      state.client.onUpdate = onUpdate;
      state.client.onNotification = onNotification;
      state.client.onPermission = onPermission;
      resumed = true;
      sessionMode = 'reused';
    }
    const client = state.client;
    client.onState = snapshot => {
      if (deliver && !signal.aborted && typeof opts.onProtocolEvidence === 'function') {
        opts.onProtocolEvidence({ sessionId: state.sessionId, transport, adapterState: snapshot });
      }
    };
    const onAbort = () => { client.cancel(state.sessionId); client.close(stopped()).catch(() => {}); };
    signal.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = opts.timeoutMs || 180000;
    const timer = setTimeout(() => client.close(new Error('智能体超时')).catch(() => {}), timeoutMs);
    try {
      if (typeof client.setHostContext === 'function') await client.setHostContext({ ...opts, cwd, signal });
      if (signal.aborted) throw stopped();
      if (!client.started) {
        beforeExecute(opts);
        await client.start();
        beforeExecute(opts);
        state.initialization = await client.initialize(timeoutMs);
        if (signal.aborted) throw stopped();
        beforeExecute(opts);
      }
      if (action === 'authenticate') {
        // Native Buddy authentication may sign out an existing login first.
        // Only an explicit user action after an observed auth-required response
        // may invoke it; never authenticate opportunistically during discovery.
        if (state.authentication !== 'required') throw Object.assign(new Error('当前会话没有报告需要登录，请先检查连接'), { code: 'ACP_AUTH_NOT_REQUIRED' });
        await client.authenticate(opts.authMethodId, timeoutMs);
        beforeExecute(opts);
        state.authentication = 'authenticated';
        state.sessionId = null;
        delete this.saved[sessionKey];
        this.persist();
      }
      if (!state.sessionId) {
        const init = state.initialization || { agentCapabilities: client.capabilities };
        const prior = this.saved[sessionKey];
        if (nativeResume) {
          if (init.agentCapabilities?.loadSession !== true || typeof client.loadExactSession !== 'function') throw kimiNativeResumeUnverified();
          beforeExecute(opts);
          const proof = await client.loadExactSession(nativeResume.sessionId, cwd, timeoutMs);
          beforeExecute(opts);
          if (proof?.sessionId !== nativeResume.sessionId || proof?.cwd !== cwd ||
              proof?.sessionEvidence !== 'kimi-acp-session-load') throw kimiNativeResumeUnverified();
          state.sessionId = proof.sessionId;
          state.nativeResume = true;
          resumed = true;
          sessionMode = 'loaded';
          status('Kimi 原生会话已核对');
        } else {
          const loadId = antigravityResume?.sessionId || (prior?.provider === provider ? prior.sessionId : null);
          if (loadId && init.agentCapabilities?.loadSession === true) {
            status('正在恢复 ACP 历史会话');
            beforeExecute(opts);
            try {
              state.sessionId = await client.loadSession(loadId, cwd, timeoutMs);
              if (pinOpenCode && state.sessionId !== loadId) throw openCodeSessionUnavailable();
              if (antigravityResume && state.sessionId !== loadId) throw antigravityResumeUnavailable();
              resumed = true;
              sessionMode = 'loaded';
              status('ACP 历史会话已恢复');
            } catch (e) {
              if (signal.aborted || client.closed) throw e;
              if (authenticationRequired(e)) throw e;
              if (antigravityResume) throw antigravityResumeUnavailable();
              if (pinOpenCode) throw openCodeSessionUnavailable();
              delete this.saved[sessionKey];
              this.persist();
              status('ACP 会话恢复失败，创建新会话：' + e.message);
            }
          } else if (antigravityResume) throw antigravityResumeUnavailable();
          else if (prior) {
            if (pinOpenCode) throw openCodeSessionUnavailable();
            status('智能体未声明 loadSession 支持，创建新会话');
          }
        }
        if (!nativeResume && !state.sessionId) {
          beforeExecute(opts);
          state.sessionId = await client.newSession(cwd, timeoutMs);
          status('ACP 新会话已创建');
        }
        if (signal.aborted) throw stopped();
        this.saved[sessionKey] = { sessionId: state.sessionId, provider, cwd,
          ...(nativeResume ? { nativeResume: true } : {}),
          ...(pinOpenCode ? { openCodeExecutable: executorFileIdentity(bin) } : {}) };
        try { this.persist(); } catch (error) {
          if (prior) this.saved[sessionKey] = prior;
          else delete this.saved[sessionKey];
          throw error;
        }
      } else {
        if (antigravityResume && state.sessionId !== antigravityResume.sessionId) throw antigravityResumeUnavailable();
        status('继续使用 ACP 当前会话');
      }
      if (signal.aborted) throw stopped();
      beforeExecute(opts);
      if (action === 'configure') {
        const adapterState = await client.configureSession(opts.configuration, timeoutMs);
        if (signal.aborted) throw stopped();
        beforeExecute(opts);
        return { transport, sessionId: state.sessionId, provider, adapterState };
      }
      if ((opts.model || action === 'prompt') && typeof client.configureModel === 'function') {
        await client.configureModel(state.sessionId, opts.model, timeoutMs);
        if (signal.aborted) throw stopped();
        beforeExecute(opts);
      }
      if (action === 'prompt' && opts.executionMode) {
        if (typeof client.configureMode === 'function') await client.configureMode(state.sessionId, opts.executionMode, timeoutMs);
        if (signal.aborted) throw stopped();
        beforeExecute(opts);
      }
      if (action === 'prompt' && opts.reasoningEffort) {
        if (typeof client.configureEffort === 'function') await client.configureEffort(state.sessionId, opts.reasoningEffort, timeoutMs);
        if (signal.aborted) throw stopped();
        beforeExecute(opts);
      }
      if (action === 'initialize' || action === 'authenticate') return { transport, sessionId: state.sessionId, provider,
        adapterState: typeof client.snapshot === 'function' ? client.snapshot() : null };
      const nativeProof = nativeResume ? { sessionEvidence: 'kimi-acp-session-load' } : {};
      if (typeof opts.onSession === 'function') await opts.onSession({ sessionId: state.sessionId, provider, cwd, transport,
        resumed, sessionMode, ...nativeProof, ...(typeof client.snapshot === 'function' ? { adapterState: client.snapshot() } : {}) });
      beforeExecute(opts);
      deliver = true;
      // A prompt is submitted exactly once. Errors never trigger an automatic
      // retry because an agent may already have executed effects for this turn.
      opts.assertAntigravityAvailable?.();
      if (typeof opts.onDispatch === 'function') await opts.onDispatch();
      beforeExecute(opts);
      opts.assertAntigravityAvailable?.();
      client.executorSignal = opts.executorSignal || opts.signal || null;
      const result = await client.prompt(state.sessionId, opts.prompt, timeoutMs);
      if (signal.aborted || (result && result.stopReason === 'cancelled')) throw stopped();
      if (!text.trim()) throw emptyAcpReply(spec.id);
      return { text, model: spec.name + ' · ACP', transport, sessionId: state.sessionId, resumed, sessionMode,
        ...(nativeResume ? { cwd, ...nativeProof } : {}),
        ...(typeof client.snapshot === 'function' ? { adapterState: client.snapshot() } : {}) };
    } catch (e) {
      if (!deliver && !signal.aborted && e?.code === 'AGENT_MODEL_INVALID') {
        markNativePreEffectTerminal(e, opts.executorSignal || opts.signal);
      }
      if (!signal.aborted && !client.closed && authenticationRequired(e)) {
        state.authentication = 'required';
        if (!deliver && (action === 'initialize' || action === 'authenticate')) return { transport, sessionId: null, provider,
          authentication: 'required', adapterState: client.snapshot() };
        e.code = 'ACP_AUTH_REQUIRED';
        throw e;
      }
      await client.close(e);
      if (this.sessions.get(sessionKey) === state) this.sessions.delete(sessionKey);
      throw e;
    } finally {
      deliver = false;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (typeof client.clearHostContext === 'function') await client.clearHostContext();
      client.onUpdate = () => {};
      client.onPermission = undefined;
      client.onState = undefined;
    }
  }

  reset(sessionKey) { return this._drain(sessionKey, true); }
  drainSession(sessionKey) { return this._drain(sessionKey, false); }

  invalidateSession(sessionKey, { reason = 'CONTEXT_WINDOW_EXCEEDED', runId = null } = {}) {
    if (this.closed) return Promise.reject(new Error('智能体运行时已关闭'));
    if (typeof sessionKey !== 'string' || !sessionKey) return Promise.reject(new Error('没有指定 sessionKey'));
    const previous = this.invalidations.get(sessionKey) || Promise.resolve();
    const work = previous.catch(() => {}).then(() => this._invalidateSession(sessionKey, { reason, runId }));
    const tail = work.catch(() => {}).finally(() => { if (this.invalidations.get(sessionKey) === tail) this.invalidations.delete(sessionKey); });
    this.invalidations.set(sessionKey, tail);
    return work;
  }

  async _invalidateSession(sessionKey, { reason, runId }) {
    if (this.drains.has(sessionKey)) await this.drains.get(sessionKey).promise.catch(() => {});
    if ([...this.operations].some(operation => operation.key === sessionKey)) {
      throw Object.assign(new Error('该会话仍有活动轮次，尚未失效原生接续'), { code: 'CONTEXT_RECOVERY_BUSY' });
    }
    const saved = this.saved[sessionKey], state = this.sessions.get(sessionKey);
    const previousSessionId = saved?.sessionId || state?.sessionId || null;
    if (!saved && !state) return { ok: true, alreadyDetached: true, sessionKey, reason, runId, previousSessionId: null, persistence: 'not-needed' };
    if (saved) {
      delete this.saved[sessionKey];
      try { this.persist(); }
      catch (error) {
        this.saved[sessionKey] = saved;
        this.recoveryFailures.set(sessionKey, { previousSessionId, reason, runId, failedAt: new Date().toISOString() });
        throw Object.assign(new Error('上下文恢复未能写入会话索引；未声称已切换新会话'), {
          code: 'CONTEXT_RECOVERY_PERSIST_FAILED', cause: error, sessionKey, previousSessionId });
      }
    }
    this.recoveryFailures.delete(sessionKey);
    if (state) {
      try { await state.client.close(); } catch (_) {}
      this.sessions.delete(sessionKey);
    }
    return { ok: true, alreadyDetached: false, sessionKey, reason, runId, previousSessionId,
      persistence: this.file ? 'confirmed' : 'not-needed' };
  }

  _drain(sessionKey, forget) {
    const current = this.drains.get(sessionKey);
    if (current) {
      // An explicit reset arriving during a physical drain must still forget
      // the receipt, and cannot report success if the drain is unconfirmed.
      return forget && !current.forget ? current.promise.then(() => this._drain(sessionKey, true)) : current.promise;
    }
    const work = (async () => {
      const operations = [...this.operations].filter(op => op.key === sessionKey);
      operations.forEach(op => op.controller.abort());
      const state = this.sessions.get(sessionKey), owner = this.processOwners.get(sessionKey);
      const [clientResult, ownerResult, operationsResult] = await Promise.allSettled([
        state ? state.client.close() : Promise.resolve(),
        owner ? stopOwnedProcesses(owner) : Promise.resolve({ observed: false }),
        Promise.allSettled(operations.map(op => op.promise))
      ]);
      const failed = [clientResult, ownerResult].find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      // An operation may have been awaiting a host callback when draining began.
      // Recheck after it settles so a late owned spawn cannot escape the barrier.
      if (owner && hasOwnedProcesses(owner)) await stopOwnedProcesses(owner);
      const operationFailure = operationsResult.value.find(result => result.status === 'rejected' && result.reason?.code === 'AGENT_CLEANUP_FAILED');
      const unresolved = operationFailure?.reason || this.cleanupFailures.get(sessionKey);
      // An untracked/custom runner's rejection supplies no physical exit proof.
      if (unresolved?.code === 'AGENT_CLEANUP_FAILED' && !state && !ownerResult.value.observed) throw unresolved;
      if (forget) {
        const saved = this.saved[sessionKey];
        delete this.saved[sessionKey];
        try { this.persist(); }
        catch (error) { if (saved) this.saved[sessionKey] = saved; throw error; }
        this.recoveryFailures.delete(sessionKey);
      }
      this.sessions.delete(sessionKey);
      this.processOwners.delete(sessionKey);
      this.cleanupFailures.delete(sessionKey);
    })().catch(error => {
      this.cleanupFailures.set(sessionKey, error);
      throw error;
    }).finally(() => this.drains.delete(sessionKey));
    this.drains.set(sessionKey, { promise: work, forget });
    return work;
  }

  async closeAll() {
    this.closed = true;
    const settled = await Promise.allSettled([...this.sessionKeys()].map(key => this._drain(key, false)));
    const cleanup = settled.find(result => result.status === 'rejected');
    if (cleanup) throw cleanup.reason;
  }
}

module.exports = { AgentRuntime };
