'use strict';

// Trusted desktop owner control plane. The network service gets only the fixed
// ExternalGateway binding belonging to each caller, never desktop IPC or state.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { ExternalGateway } = require('./external-gateway');
const { ExternalExecutor } = require('./external-executor');
const { hasWorkspaceBinding } = require('./agent-workspace-binding');
const { WEB_TOOL_NAMES, createPublicationWebTools } = require('./publication-web-tools');
const { attachOpenAIChatCompat } = require('./openai-chat-compat');
const ORIGIN = 'https://desktop.openbot.invalid';
const SCOPES = ['bot:read', 'bot:invoke', 'bot:cancel'];
const DIRECT_SCOPES = WEB_TOOL_NAMES.map(name => 'tool:' + name);
const ACTIVE = new Set(['queued', 'running']);
const LAST_USED_FLUSH_MS = 60_000;
const MAX_REVOKED_GRANTS = 50;
const VALID_EXPIRY_DAYS = new Set([7, 30, 90]);
const MAX_DAILY_REQUEST_LIMIT = 100_000;
const localDateKey = (now = Date.now()) => {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const isGrantExpired = (grant, now = Date.now()) => Boolean(grant && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt <= now);
const isOptionalTimestamp = value => value === undefined || value === null || (Number.isSafeInteger(value) && value >= 0);
const isOptionalDailyLimit = value => value === undefined || value === null || (Number.isInteger(value) && value >= 1 && value <= MAX_DAILY_REQUEST_LIMIT);
const isOptionalKeySuffix = value => value === undefined || value === null || (typeof value === 'string' && value.length > 0 && value.length <= 8 && !/[\u0000-\u001f]/.test(value));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
function exact(value, keys) {
  if (!plain(value) || Object.keys(value).some(key => !keys.includes(key))) fail('INVALID_ARGUMENT', '服务设置含无效字段。');
}
function readAutoStartFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== 0o600 || stat.size > 4096) throw Error('auto-start state');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!plain(data) || Object.keys(data).length !== 2 || data.version !== 1 ||
      !(data.publicationId === null || validBotId(data.publicationId))) throw Error('auto-start state');
  return data.publicationId;
}
function webNames(names) {
  if (!Array.isArray(names) || names.length > WEB_TOOL_NAMES.length || new Set(names).size !== names.length ||
      names.some(name => !WEB_TOOL_NAMES.includes(name))) fail('INVALID_ARGUMENT', '请选择受支持的公开网页工具。');
  return WEB_TOOL_NAMES.filter(name => names.includes(name));
}
function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077)) fail('PRIVATE_STATE_REQUIRED', '服务目录必须仅当前用户可访问。');
}
function privateJson(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 1024 * 1024) throw Error('private state');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function validate(data) {
  exact(data, ['version', 'port', 'publications', 'agUiEnabled', 'openAIChatEnabled']);
  if (data.version !== 1 || !Number.isInteger(data.port) || data.port < 1024 || data.port > 65535 ||
      !Array.isArray(data.publications) || data.publications.length > 100 ||
      data.agUiEnabled !== undefined && typeof data.agUiEnabled !== 'boolean' ||
      data.openAIChatEnabled !== undefined && typeof data.openAIChatEnabled !== 'boolean') throw Error('schema');
  const ids = new Set(), bots = new Set(), grants = new Set();
  for (const p of data.publications) {
    exact(p, ['id', 'botId', 'name', 'grants', 'webPolicy', 'revokedGrants', 'agentPolicy']);
    if (!validBotId(p.id) || ids.has(p.id) || !validBotId(p.botId) || bots.has(p.botId) ||
        typeof p.name !== 'string' || !p.name.trim() || p.name.length > 120 || !Array.isArray(p.grants) || p.grants.length > 100) throw Error('publication');
    ids.add(p.id); bots.add(p.botId);
    if (p.agentPolicy !== undefined) {
      p.agentPolicy = normalizeAgentPolicy(p.agentPolicy);
    }
    if (p.webPolicy !== undefined) {
      exact(p.webPolicy, ['revision', 'modelTools', 'directTools', 'profileId']);
      webNames(p.webPolicy.modelTools); webNames(p.webPolicy.directTools);
      if (!Number.isSafeInteger(p.webPolicy.revision) || p.webPolicy.revision < 1 ||
          (p.webPolicy.profileId !== null && !validBotId(p.webPolicy.profileId)) ||
          ((p.webPolicy.modelTools.length || p.webPolicy.directTools.length) && !p.webPolicy.profileId)) throw Error('web policy');
      if (p.agentPolicy && (p.webPolicy.modelTools.length || p.webPolicy.directTools.length)) {
        throw Object.assign(new Error('约束共享策略不可同时启用网页工具'), { code: 'CONSTRAINED_WEB_TOOLS_FORBIDDEN' });
      }
    }
    for (const g of p.grants) {
      exact(g, ['id', 'name', 'scopes', 'requestsPerMinute', 'tokenHash', 'createdAt', 'lastUsedAt', 'keySuffix', 'expiresAt', 'dailyRequestLimit']);
      if (!validBotId(g.id) || grants.has(g.id) || typeof g.name !== 'string' || !g.name.trim() || g.name.length > 80 ||
          !Array.isArray(g.scopes) || !g.scopes.length || new Set(g.scopes).size !== g.scopes.length ||
          g.scopes.some(s => !SCOPES.includes(s) && !DIRECT_SCOPES.includes(s)) ||
          (g.scopes.some(s => DIRECT_SCOPES.includes(s)) && g.scopes.some(s => SCOPES.includes(s))) ||
          !Number.isInteger(g.requestsPerMinute) || g.requestsPerMinute < 10 || g.requestsPerMinute > 600 ||
          !/^[a-f0-9]{64}$/.test(g.tokenHash) ||
          !isOptionalTimestamp(g.createdAt) || !isOptionalTimestamp(g.lastUsedAt) || !isOptionalTimestamp(g.expiresAt) ||
          !isOptionalDailyLimit(g.dailyRequestLimit) ||
          !isOptionalKeySuffix(g.keySuffix)) throw Error('grant');
      grants.add(g.id);
    }
    if (p.revokedGrants !== undefined) {
      if (!Array.isArray(p.revokedGrants) || p.revokedGrants.length > MAX_REVOKED_GRANTS) throw Error('revokedGrants');
      for (const r of p.revokedGrants) {
        exact(r, ['id', 'name', 'keySuffix', 'createdAt', 'revokedAt', 'reason']);
        if (!validBotId(r.id) || typeof r.name !== 'string' || !r.name.trim() || r.name.length > 80 ||
            !isOptionalKeySuffix(r.keySuffix) || !isOptionalTimestamp(r.createdAt) ||
            !Number.isSafeInteger(r.revokedAt) || r.revokedAt < 0 || !['revoked', 'expired'].includes(r.reason)) throw Error('revokedGrant');
      }
    }
  }
  if (grants.size > 1000) throw Error('capacity');
  return data;
}

const {
  normalizeAgentPolicy,
  detectSandboxBackends,
  resolveSandboxBackend,
  normalizeBillingBaseUrl,
  ConstrainedCodexRunner,
} = require('./constrained-codex-runner');

class BotServiceManager {
  constructor({ home, getState, config, bindingForBot, isPhoneBot = () => false, webFetch, constrainedRunner = null, findCodexBin = null, desktopEnv = null, observeExecution = (_options, execute) => execute(), assertOpen = () => {}, beforeMutation = () => {}, loadModule = () => import('@openbot/bot-service') }) {
    if (!path.isAbsolute(home) || typeof getState !== 'function') fail('INVALID_HOST', '服务需要可信宿主。');
    if (bindingForBot !== undefined && typeof bindingForBot !== 'function') fail('INVALID_HOST', '执行器绑定检查需要可信宿主。');
    this.home = path.join(home, 'bot-service'); this.getState = getState; this.config = config;
    this.bindingForBot = bindingForBot;
    this.isPhoneBot = typeof isPhoneBot === 'function' ? isPhoneBot : () => false;
    this.webFetch = webFetch;
    this.webActive = new Set();
    this.observeExecution = observeExecution;
    this.assertOpen = assertOpen; this.beforeMutation = beforeMutation; this.loadModule = loadModule;
    this.file = path.join(this.home, 'settings.json'); this.configFile = path.join(this.home, 'service.json');
    this.autoStartFile = path.join(this.home, 'auto-start.json');
    this.dailyUsageFile = path.join(this.home, 'daily-usage.json');
    this.data = { version: 1, port: 4818, publications: [] };
    this.queue = Promise.resolve(); this.pending = 0; this.closed = false; this.error = ''; this.storageError = false;
    this.autoStartRestoreAttempted = false;
    this.gateway = null; this.server = null; this.service = null; this.lastRecent = []; this.lastMetrics = null;
    this.lastUsedMap = new Map(); this.lastUsedFlushAt = 0; this.expiringGrants = new Set();
    this.activeConstrained = new Map();
    this.inFlightControllers = new Map();
    this.constrainedRunner = constrainedRunner || new ConstrainedCodexRunner({
      env: desktopEnv || process.env,
      ...(typeof findCodexBin === 'function' ? { resolveLaunch: () => { const bin = findCodexBin(); return bin ? { command: bin } : null; } } : {}),
    });
    this.dailyUsage = this.loadDailyUsage();
    try {
      if (fs.existsSync(this.home)) privateDirectory(this.home);
      if (fs.existsSync(this.file)) this.data = validate(privateJson(this.file));
    } catch (_) { this.storageError = true; this.error = '服务配置无法安全读取，请恢复私有配置后重启；未开放任何入口。'; }
  }
  loadDailyUsage(now = Date.now()) {
    const today = localDateKey(now);
    try {
      if (!fs.existsSync(this.dailyUsageFile)) return { version: 1, day: today, counts: {} };
      const parsed = privateJson(this.dailyUsageFile);
      if (!plain(parsed) || parsed.version !== 1 || parsed.day !== today || !plain(parsed.counts)) {
        return { version: 1, day: today, counts: {} };
      }
      const counts = {};
      for (const [k, v] of Object.entries(parsed.counts)) {
        if (validBotId(k) && Number.isSafeInteger(v) && v >= 0) counts[k] = v;
      }
      return { version: 1, day: today, counts };
    } catch (_) {
      return { version: 1, day: today, counts: {} };
    }
  }
  saveDailyUsage() {
    if (this.closed || this.storageError) return;
    try {
      privateDirectory(this.home);
      writeJson(this.dailyUsageFile, this.dailyUsage);
    } catch (_) {
      // Non-fatal: never block requests or mark settings storage unavailable.
    }
  }
  syncDailyDay(now = Date.now()) {
    const today = localDateKey(now);
    if (!this.dailyUsage || this.dailyUsage.day !== today) {
      this.dailyUsage = { version: 1, day: today, counts: {} };
      this.saveDailyUsage();
    }
  }
  getTodayRequests(grantId, now = Date.now()) {
    if (!grantId) return 0;
    this.syncDailyDay(now);
    return Number(this.dailyUsage.counts[grantId]) || 0;
  }
  isDailyQuotaExceeded(grantId, now = Date.now()) {
    if (!grantId) return false;
    for (const pub of this.data.publications) {
      const grant = pub.grants.find(row => row.id === grantId);
      if (grant) {
        return Number.isInteger(grant.dailyRequestLimit) && this.getTodayRequests(grantId, now) >= grant.dailyRequestLimit;
      }
    }
    return false;
  }
  consumeDailyQuota(grant, now = Date.now()) {
    if (!grant) return;
    this.syncDailyDay(now);
    const used = Number(this.dailyUsage.counts[grant.id]) || 0;
    if (Number.isInteger(grant.dailyRequestLimit) && used >= grant.dailyRequestLimit) {
      const error = new Error('该调用凭据已达到今日请求上限，请明日再试或调整配额。');
      error.code = 'RATE_LIMITED';
      error.status = 429;
      error.quotaCode = 'DAILY_QUOTA_EXCEEDED';
      throw error;
    }
    this.dailyUsage.counts[grant.id] = used + 1;
    this.saveDailyUsage();
  }
  ready() {
    this.assertOpen();
    if (this.closed) fail('SERVICE_CLOSED', '服务管理器已关闭。');
    if (this.storageError) fail('STATE_UNAVAILABLE', this.error);
  }
  serialized(fn) {
    this.pending++;
    const next = this.queue.then(() => { this.ready(); this.beforeMutation(); return fn(); }).finally(() => { this.pending--; });
    this.queue = next.catch(() => {}); return next;
  }
  readAutoStart() {
    try { return { publicationId: readAutoStartFile(this.autoStartFile), error: null }; }
    catch (error) { return { publicationId: null, error: error.code === 'ENOENT' ? null : 'AUTO_START_UNAVAILABLE' }; }
  }
  writeAutoStart(publicationId) {
    privateDirectory(this.home);
    const tmp = this.autoStartFile + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ version: 1, publicationId }, null, 2) + '\n');
      fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, this.autoStartFile);
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      try { fs.unlinkSync(tmp); } catch (_) {}
      fail('STATE_WRITE_FAILED', '自动启动偏好保存失败，请检查私有服务目录后重试。');
    }
  }
  constrainedCodexEligibility(bot) {
    if (!bot) return { eligible: false, reason: 'BOT_NOT_FOUND' };
    if (bot.executionLocation === 'node') return { eligible: false, reason: 'REMOTE_BOT_UNSUPPORTED' };
    if (bot.agent?.id === 'codex') return { eligible: true, reason: '' };
    return { eligible: false, reason: 'CLI_ACP_UNSUPPORTED' };
  }
  availableBillingProfiles() {
    const viewProfiles = typeof this.config?.view === 'function' ? this.config.view()?.profiles : null;
    const rawProfiles = typeof this.config?._profiles === 'function' ? this.config._profiles() : [];
    const list = Array.isArray(viewProfiles) ? viewProfiles : rawProfiles;
    return list.map(profile => {
      const baseUrl = normalizeBillingBaseUrl(profile?.baseUrl);
      const keyPresent = Boolean(profile?.hasKey ?? profile?.keyPresent ?? profile?.apiKey);
      return {
        id: profile.id,
        name: profile.name || profile.id,
        model: profile.model || '',
        baseUrl,
        keyPresent,
        ready: Boolean(keyPresent && baseUrl),
      };
    });
  }
  resolveBillingProfile(profileId) {
    if (typeof profileId !== 'string' || !profileId.trim()) {
      fail('CONSTRAINED_BILLING_KEY_REQUIRED', '必须为约束共享版 Codex Bot 指定明确 API 计费配置。');
    }
    let eff = null;
    let rawProfile = null;
    try {
      rawProfile = typeof this.config?._profile === 'function' ? this.config._profile(profileId) : null;
      eff = typeof this.config?.effective === 'function' ? this.config.effective(profileId) : null;
    } catch (_) {
      fail('CONSTRAINED_BILLING_KEY_REQUIRED', '所选计费 API 配置已不存在，请重新绑定后再发布或启动。');
    }
    const baseUrl = normalizeBillingBaseUrl(eff?.baseUrl || rawProfile?.baseUrl);
    const apiKey = typeof eff?.apiKey === 'string' && eff.apiKey.trim()
      ? eff.apiKey.trim()
      : (typeof rawProfile?.apiKey === 'string' ? rawProfile.apiKey.trim() : '');
    if (!eff || eff.source !== 'profile' || !apiKey || !baseUrl) {
      fail('CONSTRAINED_BILLING_KEY_REQUIRED', '所选计费 API 配置缺少有效的 API Key 或 Base URL，拒绝共享。');
    }
    return {
      profileId,
      name: rawProfile?.name || profileId,
      apiKey,
      baseUrl,
      model: (typeof eff.model === 'string' && eff.model.trim()) ? eff.model.trim() : (rawProfile?.model || ''),
    };
  }
  validateConstrainedPublication(bot, rawPolicy, backends = null) {
    const elig = this.constrainedCodexEligibility(bot);
    if (!elig.eligible) {
      if (elig.reason === 'REMOTE_BOT_UNSUPPORTED') {
        fail('REMOTE_BOT_UNSUPPORTED', '云端节点 Bot 不能发布为本地约束共享服务。');
      }
      fail('CONSTRAINED_CODEX_ONLY', '约束共享模式仅支持本机 Codex 智能体 Bot。');
    }
    const policy = normalizeAgentPolicy(rawPolicy);
    this.resolveBillingProfile(policy.billingProfileId);
    const backend = resolveSandboxBackend(policy.sandboxBackend, {
      backends: backends || this.constrainedRunner.detectBackends(),
    });
    if (backend.id === 'seatbelt') {
      this.constrainedRunner.resolveCodexCommand(null, 'seatbelt');
    }
    return policy;
  }
  publicationAvailability(pub, backends = null) {
    const bot = this.getState().bots?.find(b => b.id === pub.botId);
    if (!bot) return false;
    if (pub.agentPolicy) {
      try {
        this.validateConstrainedPublication(bot, pub.agentPolicy, backends);
        return true;
      } catch (_) {
        return false;
      }
    }
    return !this.availability(bot);
  }
  publicationSandboxStatus(pub, backends = null) {
    if (!pub.agentPolicy) return { resolvedSandboxBackend: '', sandboxError: '' };
    try {
      const resolved = resolveSandboxBackend(pub.agentPolicy.sandboxBackend, {
        backends: backends || this.constrainedRunner.detectBackends(),
      });
      return { resolvedSandboxBackend: resolved.id, sandboxError: '' };
    } catch (error) {
      return { resolvedSandboxBackend: '', sandboxError: error?.message || '沙箱不可用' };
    }
  }
  abortConstrained(predicate) {
    for (const [key, entry] of this.inFlightControllers.entries()) {
      if (predicate(entry)) {
        entry.controller.abort();
        this.inFlightControllers.delete(key);
      }
    }
  }
  activeConstrainedCount(publicationId) {
    let count = 0;
    for (const entry of this.inFlightControllers.values()) {
      if (entry.publicationId === publicationId) count++;
    }
    return count;
  }
  async executeConstrainedPublication(publication, grant, options) {
    const policy = normalizeAgentPolicy(publication.agentPolicy);
    if (this.activeConstrainedCount(publication.id) >= policy.maxConcurrent) {
      fail('RATE_LIMITED', '约束共享 Codex 并发请求已达上限，请稍后再试。');
    }
    const bot = this.requirePublicationBot(options.botId, publication);
    const billingProfile = this.resolveBillingProfile(policy.billingProfileId);
    const web = this.webPolicy(publication);
    if (web.modelTools.length || web.directTools.length) {
      fail('CONSTRAINED_WEB_TOOLS_FORBIDDEN', '约束共享版 Codex Bot 已禁用网页工具策略。');
    }
    const controller = new AbortController();
    const key = options.id || crypto.randomUUID();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const entry = { publicationId: publication.id, grantId: grant.id, controller };
    this.inFlightControllers.set(key, entry);
    try {
      const strippedBot = {
        id: bot.id,
        name: bot.name,
        model: bot.model,
        persona: typeof bot.persona === 'string' ? bot.persona : '',
        toolsEnabled: false,
      };
      return await this.constrainedRunner.execute({
        bot: strippedBot,
        policy,
        billingProfile,
        messages: options.messages,
        signal,
      });
    } finally {
      this.inFlightControllers.delete(key);
    }
  }
  availability(bot) {
    if (this.isPhoneBot(bot)) return 'PHONE_BOT_OWNER_ONLY';
    if (bot.agent?.id || hasWorkspaceBinding(bot) || bot.executionLocation === 'agent') return 'CLI_ACP_UNSUPPORTED';
    if (bot.executionLocation === 'node') return 'REMOTE_BOT_UNSUPPORTED';
    if (!['', 'legacy', 'pi', 'dsh'].includes(bot.harness || '')) return 'HARNESS_UNSUPPORTED';
    // Published text sessions keep their own authority and journal. Check only
    // routing consistency; never acquire a personal chat lease or copy memory.
    if (this.bindingForBot) {
      try {
        const binding = this.bindingForBot(bot), saved = bot.executorBinding;
        if (binding && typeof binding.then === 'function') { Promise.resolve(binding).catch(() => {}); return 'EXECUTOR_BINDING_CHANGED'; }
        if (!binding || !['legacy', 'pi', 'dsh'].includes(binding.executorId) || !binding.model ||
          saved !== undefined && (!saved || saved.schema !== 1 || saved.executorId !== binding.executorId ||
            saved.model !== binding.model || saved.transport !== null)) return 'EXECUTOR_BINDING_CHANGED';
      } catch (_) { return 'EXECUTOR_BINDING_CHANGED'; }
    }
    try {
      const api = this.config.effective(bot.providerId);
      if (!api.apiKey || !(bot.model || api.model) || !api.baseUrl) return 'MODEL_UNCONFIGURED';
    } catch (_) { return 'MODEL_UNCONFIGURED'; }
    return '';
  }
  bots() {
    return (this.getState().bots || []).map(bot => {
      const reason = this.availability(bot);
      const elig = this.constrainedCodexEligibility(bot);
      return {
        id: bot.id,
        name: bot.name,
        available: !reason,
        reason,
        agentId: bot.agent?.id || '',
        constrainedShareSupported: elig.eligible,
      };
    });
  }
  requirePublicationBot(id, publication = null) {
    const bot = this.getState().bots?.find(item => item.id === id);
    if (!bot) fail('BOT_NOT_FOUND', '发布对象不存在，请重新选择。');
    if (publication?.agentPolicy) {
      this.validateConstrainedPublication(bot, publication.agentPolicy);
      return bot;
    }
    return this.requireBot(id);
  }
  requireBot(id) {
    const bot = this.getState().bots?.find(bot => bot.id === id);
    if (!bot) fail('BOT_NOT_FOUND', '发布对象不存在，请重新选择。');
    const reason = this.availability(bot);
    if (reason) fail(reason, '请选择已配置模型连接的本机 API Bot；当前对象尚不能发布文字服务。');
    return bot;
  }
  webKey(profileId) {
    let api, url;
    try { if (profileId) { api = this.config.effective(profileId); url = new URL(api.baseUrl); } } catch (_) {}
    // The selected credential must belong to the fixed web tool provider.
    if (!api || api.source !== 'profile' || !api.apiKey || url?.origin !== 'https://api.deepseek.com' ||
        url.username || url.password || url.search || url.hash || !['/', '/v1', '/v1/', '/anthropic', '/anthropic/'].includes(url.pathname)) {
      fail('PUBLISHED_WEB_NOT_CONFIGURED', '请选择已配置密钥的 DeepSeek 官方模型连接。');
    }
    return api.apiKey;
  }
  webPolicy(p) {
    return p.webPolicy || { revision: 0, modelTools: [], directTools: [], profileId: null };
  }
  modelWebEligible(bot) {
    const driver = this.bindingForBot ? this.bindingForBot(bot)?.executorId : bot.harness;
    return driver === bot.harness && ['legacy', 'pi'].includes(driver);
  }
  setWebPolicy(input) { return this.serialized(async () => {
    exact(input, ['publicationId', 'expectedRevision', 'modelTools', 'directTools', 'profileId']);
    const p = this.publication(input.publicationId), old = this.webPolicy(p);
    if (input.expectedRevision !== old.revision) fail('PUBLICATION_POLICY_CHANGED', '发布授权已变化，请刷新后重试。');
    const modelTools = webNames(input.modelTools), directTools = webNames(input.directTools);
    const enabled = modelTools.length || directTools.length;
    if (p.agentPolicy && enabled) {
      fail('CONSTRAINED_WEB_TOOLS_FORBIDDEN', '约束共享版 Codex Bot 已禁用网页检索工具策略。');
    }
    if (modelTools.length && !this.modelWebEligible(this.requireBot(p.botId))) {
      fail('PUBLICATION_EXECUTOR_UNSUPPORTED', '当前发布工具仅支持已保存的 Pi 或 legacy 执行器。');
    }
    const profileId = enabled ? input.profileId : null;
    if (enabled) {
      if (!validBotId(profileId)) fail('INVALID_ARGUMENT', '请选择 DeepSeek 官方模型连接。');
      this.webKey(profileId);
    }
    // Revoking a direct tool removes it from existing credentials. A later
    // publication regrant does not silently reactivate old bearer authority.
    const removedDirect = old.directTools.filter(name => !directTools.includes(name));
    const reduced = p.grants.filter(g => g.scopes.some(scope => removedDirect.includes(scope.slice(5))));
    if (old.profileId === profileId && JSON.stringify(old.modelTools) === JSON.stringify(modelTools) &&
        JSON.stringify(old.directTools) === JSON.stringify(directTools)) return this.status();
    if (old.revision === Number.MAX_SAFE_INTEGER) fail('STATE_UNAVAILABLE', '发布授权版本已达上限。');
    const next = structuredClone(this.data);
    const target = next.publications.find(row => row.id === p.id);
    target.webPolicy = { revision: old.revision + 1, modelTools, directTools, profileId };
    target.grants = target.grants.map(g => ({ ...g, scopes: g.scopes.filter(scope => !removedDirect.includes(scope.slice(5))) }))
      .filter(g => g.scopes.length);
    this.commit(next);
    this.abortWeb(entry => entry.publicationId === p.id);
    // All queued and active jobs belong to this private gateway. Keep their
    // original handles, and never re-run them when the policy is restored.
    this.gateway?.cancelBindingJobs(new Set(p.grants.map(g => g.id)));
    for (const g of reduced) if (!target.grants.some(row => row.id === g.id) &&
        this.gateway?.data.bindings.some(row => row.id === g.id && row.enabled)) this.gateway.revoke(g.id);
    if (reduced.length) await this.refresh();
    return this.status();
  }); }
  abortWeb(predicate) {
    for (const entry of this.webActive) if (predicate(entry)) entry.controller.abort();
  }
  unlinkCredentialFile(id) {
    try { fs.unlinkSync(this.credentialFile(id)); }
    catch (error) { if (error?.code !== 'ENOENT') console.warn('移除调用凭据文件失败:', error?.message || error); }
  }
  recordGrantUsed(grantId, now = Date.now()) {
    if (!grantId || this.closed || this.storageError) return;
    this.lastUsedMap.set(grantId, now);
    if (this.pending || (now - this.lastUsedFlushAt) < LAST_USED_FLUSH_MS) return;
    this.lastUsedFlushAt = now;
    try {
      const next = structuredClone(this.data);
      let changed = false;
      for (const p of next.publications) {
        for (const g of p.grants) {
          const mem = this.lastUsedMap.get(g.id);
          if (mem !== undefined && mem !== g.lastUsedAt) {
            g.lastUsedAt = mem;
            changed = true;
          }
        }
      }
      if (!changed) return;
      validate(next);
      privateDirectory(this.home);
      writeJson(this.file, next);
      this.data = next;
    } catch (_) {
      // Non-fatal: never interrupt active requests or mark storageError.
    }
  }
  async archiveGrantRevocation(grantId, reason = 'revoked') {
    const p = this.data.publications.find(row => row.grants.some(g => g.id === grantId));
    if (!p) {
      if (reason === 'revoked') fail('GRANT_NOT_FOUND', '调用凭据不存在或已经撤销。');
      return this.status();
    }
    const grant = p.grants.find(g => g.id === grantId);
    const gateway = await this.ensureGateway(); this.beforeMutation();
    if (gateway.data.bindings.some(b => b.id === grantId && b.enabled)) gateway.revoke(grantId);
    this.abortWeb(entry => entry.grantId === grantId);
    this.abortConstrained(entry => entry.grantId === grantId);
    const next = structuredClone(this.data);
    const targetPub = next.publications.find(pub => pub.id === p.id);
    targetPub.grants = targetPub.grants.filter(g => g.id !== grantId);
    const tombstone = {
      id: grant.id,
      name: grant.name,
      keySuffix: grant.keySuffix ?? null,
      createdAt: grant.createdAt ?? null,
      revokedAt: Date.now(),
      reason
    };
    targetPub.revokedGrants = [tombstone, ...(Array.isArray(targetPub.revokedGrants) ? targetPub.revokedGrants : [])].slice(0, MAX_REVOKED_GRANTS);
    this.commit(next);
    this.unlinkCredentialFile(grantId);
    this.lastUsedMap.delete(grantId);
    if (this.dailyUsage?.counts && Object.hasOwn(this.dailyUsage.counts, grantId)) {
      delete this.dailyUsage.counts[grantId];
      this.saveDailyUsage();
    }
    await this.refresh();
    return this.status();
  }
  scheduleExpiredGrantCleanup(grantId) {
    if (!grantId || this.closed || this.storageError || this.expiringGrants.has(grantId)) return;
    this.expiringGrants.add(grantId);
    queueMicrotask(() => {
      this.serialized(() => this.archiveGrantRevocation(grantId, 'expired'))
        .catch(() => {})
        .finally(() => { this.expiringGrants.delete(grantId); });
    });
  }
  webAccess({ publicationId, grantId, botId, revision, mode, name }, { consumeQuota = false, recordUse = false } = {}) {
    this.ready();
    const now = Date.now();
    const p = this.data.publications.find(row => row.id === publicationId && row.botId === botId);
    const grant = p?.grants.find(row => row.id === grantId);
    if (!grant) fail('FORBIDDEN', '发布或凭据已撤销。');
    if (isGrantExpired(grant, now)) {
      this.scheduleExpiredGrantCleanup(grant.id);
      fail('FORBIDDEN', '调用凭据已过期。');
    }
    try {
      if (!this.gateway || this.gateway.binding(grantId).target.botId !== botId) throw Error();
    } catch (_) { fail('FORBIDDEN', '发布或凭据已撤销。'); }
    const policy = this.webPolicy(p);
    if (revision !== policy.revision) fail('PUBLICATION_POLICY_CHANGED', '发布工具授权已变化。');
    if (mode === 'model' && grant.scopes.includes('bot:invoke') && (!name || policy.modelTools.includes(name))) {
      this.recordGrantUsed(grant.id, now);
      return policy;
    }
    if (mode === 'direct' && policy.directTools.includes(name) && grant.scopes.includes('tool:' + name)) {
      if (consumeQuota) this.consumeDailyQuota(grant, now);
      if (recordUse) this.recordGrantUsed(grant.id, now);
      return policy;
    }
    fail('FORBIDDEN', '调用方没有该网页工具的权限。');
  }
  async invokeWeb(access, args, { signal } = {}) {
    const policy = this.webAccess(access);
    if (this.webActive.size >= 16 || [...this.webActive].filter(row => row.grantId === access.grantId).length >= 4) {
      fail('RATE_LIMITED', '网页工具当前繁忙。');
    }
    if (access.mode === 'direct') {
      this.webAccess(access, { consumeQuota: true, recordUse: true });
    }
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const entry = { publicationId: access.publicationId, grantId: access.grantId, controller };
    this.webActive.add(entry);
    try {
      combined.throwIfAborted();
      const tool = createPublicationWebTools({ getApiKey: () => this.webKey(policy.profileId), fetchImpl: this.webFetch });
      const result = await tool.invoke(access.name, args, { signal: combined });
      this.webAccess(access);
      combined.throwIfAborted();
      return result;
    } finally { this.webActive.delete(entry); }
  }
  publication(id) {
    const p = this.data.publications.find(p => p.id === id);
    if (!p) fail('PUBLICATION_NOT_FOUND', '服务发布记录不存在。');
    return p;
  }
  // Read-only view for sibling local channels (owner CLI bridge): which
  // grant tokens exist, their scopes and the single Bot each grant may see.
  // Hashes only — raw tokens live in the credentials directory, never here.
  grantAuthorizations() {
    const now = Date.now();
    const phoneBotIds = new Set((this.getState().bots || []).filter(bot => this.isPhoneBot(bot)).map(bot => bot.id));
    return this.data.publications.filter(p => !phoneBotIds.has(p.botId)).flatMap(p => p.grants.filter(g => !isGrantExpired(g, now)).map(g => ({
      grantId: g.id, botId: p.botId, scopes: g.scopes, tokenHash: g.tokenHash })));
  }
  commit(next) {
    this.beforeMutation();
    validate(next); privateDirectory(this.home);
    try { writeJson(this.file, next); this.data = next; }
    catch (_) { fail('STATE_WRITE_FAILED', '服务配置保存失败，请检查目录后重试。'); }
  }
  async ensureGateway() {
    if (this.gateway) return this.gateway;
    privateDirectory(this.home); const runtimeHome = path.join(this.home, 'runtime'); privateDirectory(runtimeHome);
    const owner = this;
    const runtime = { home: runtimeHome, config: this.config, name: 'Bot Studio desktop service',
      // Text-only facade: even publishing the primary Bot cannot expose tools,
      // other Bot identities, desktop memory, attachments or workspace agents.
      get state() {
        const s = owner.getState();
        const constrainedBotIds = new Set(owner.data.publications.filter(pub => pub.agentPolicy).map(pub => pub.botId));
        const exposedBots = (s.bots || [])
          .filter(b => !owner.availability(b) || (constrainedBotIds.has(b.id) && owner.constrainedCodexEligibility(b).eligible))
          .map(b => constrainedBotIds.has(b.id)
            ? { id: b.id, name: b.name, model: b.model, persona: typeof b.persona === 'string' ? b.persona : '', toolsEnabled: false }
            : { ...b, toolsEnabled: false });
        return { version: s.version, primaryBotId: null, bots: exposedBots, shared: { files: [], skills: [] } };
      },
      store: { save() { fail('EXTERNAL_WRITE_DENIED', '外部服务不允许写入桌面配置。'); } },
      contextOptions(bot) { return { directory: { bots: [bot], primaryBotId: null, hosts: [] },
        runtime: { platform: process.platform, executionLocation: 'local', connection: 'desktop', displayName: 'Bot Studio desktop service' } }; }
    };
    const executor = new ExternalExecutor({ runtime });
    const execute = executor.execute.bind(executor);
    executor.execute = options => this.observeExecution(options, () => {
      if (options.origin?.channel === 'feishu') {
        return execute({ ...options, allowTextDelegation: false, allowBrowserDelegation: false });
      }
      const p = owner.data.publications.find(row => row.botId === options.botId && row.grants.some(g => g.id === options.bindingId));
      if (!p) fail('FORBIDDEN', '发布或凭据已撤销。');
      const grant = p.grants.find(g => g.id === options.bindingId);
      if (isGrantExpired(grant)) {
        owner.scheduleExpiredGrantCleanup(grant.id);
        fail('FORBIDDEN', '调用凭据已过期。');
      }
      if (p.agentPolicy) {
        const constrainedGuard = () => {
          options.guard?.();
          const currentPub = owner.data.publications.find(row => row.id === p.id);
          if (!currentPub || !currentPub.grants.some(g => g.id === options.bindingId)) fail('FORBIDDEN', '发布或凭据已撤销。');
        };
        constrainedGuard();
        owner.recordGrantUsed(options.bindingId);
        return owner.executeConstrainedPublication(p, grant, options);
      }
      const policy = owner.webPolicy(p);
      const access = { publicationId: p.id, grantId: options.bindingId, botId: p.botId, revision: policy.revision, mode: 'model' };
      const guard = () => {
        options.guard?.(); owner.webAccess(access);
        const bot = owner.requireBot(options.botId);
        if (policy.modelTools.length && !owner.modelWebEligible(bot)) {
          fail('PUBLICATION_EXECUTOR_UNSUPPORTED', '当前发布执行器不支持此工具授权。');
        }
      };
      guard();
      owner.recordGrantUsed(options.bindingId);
      return execute({ ...options, allowTextDelegation: false, allowBrowserDelegation: false, guard,
        ...(policy.modelTools.length ? { publicationWeb: { names: policy.modelTools,
          invoke: (name, args, context) => owner.invokeWeb({ ...access, name }, args, context) } } : {}) });
    });
    this.gateway = new ExternalGateway({ runtime, executor });
    this.gateway.ready(); return this.gateway;
  }
  sync() { this.gateway?.sync(); }
  status() {
    const bots = this.bots(), url = this.server?.url || '';
    const jobs = this.gateway?.data.jobs || this.lastRecent;
    const autoStart = this.readAutoStart();
    const sandboxBackends = this.constrainedRunner.detectBackends();
    return { ok: true, running: Boolean(this.server), port: this.data.port, url, error: this.error, agUiEnabled: this.data.agUiEnabled === true,
      openAIChatEnabled: this.data.openAIChatEnabled === true,
      autoStart: { publicationId: autoStart.publicationId, ...(autoStart.error ? { error: autoStart.error } : {}) },
      sandboxBackends,
      billingProfiles: this.availableBillingProfiles(),
      bots, metrics: this.service?.metrics() || this.lastMetrics || { requests: 0, failures: 0, inFlight: 0, lastAccessAt: null },
      publications: this.data.publications.map(p => ({ id: p.id, botId: p.botId,
        name: bots.find(b => b.id === p.botId)?.name || p.name, available: this.publicationAvailability(p, sandboxBackends),
        shareMode: p.agentPolicy ? 'constrained' : 'standard',
        agentPolicy: p.agentPolicy ? { ...p.agentPolicy } : null,
        ...this.publicationSandboxStatus(p, sandboxBackends),
        apiUrl: url ? url + '/v1/bots/' + p.id : '', mcpUrl: url ? url + '/mcp/' + p.id : '',
        agUiUrl: url && this.data.agUiEnabled === true ? url + '/v1/bots/' + p.id + '/ag-ui/observe' : '',
        openAIBaseUrl: url && this.data.openAIChatEnabled === true ? url + '/v1' : '',
        webPolicy: { ...this.webPolicy(p), modelTools: [...this.webPolicy(p).modelTools], directTools: [...this.webPolicy(p).directTools] },
        grants: p.grants.map(({ tokenHash, ...g }) => ({
          ...g,
          createdAt: g.createdAt ?? null,
          lastUsedAt: this.lastUsedMap.get(g.id) ?? g.lastUsedAt ?? null,
          keySuffix: g.keySuffix ?? null,
          expiresAt: g.expiresAt ?? null,
          dailyRequestLimit: g.dailyRequestLimit ?? null,
          todayRequests: this.getTodayRequests(g.id)
        })),
        revokedGrants: (p.revokedGrants || []).map(r => ({
          id: r.id,
          name: r.name,
          keySuffix: r.keySuffix ?? null,
          createdAt: r.createdAt ?? null,
          revokedAt: r.revokedAt,
          reason: r.reason
        })),
        recent: jobs.filter(j => j.botId === p.botId).slice(-10).reverse().map(j => ({ id: j.id, status: j.status, createdAt: j.createdAt, updatedAt: j.updatedAt })) })) };
  }
  configure(input) { return this.serialized(() => {
    exact(input, ['port', 'agUiEnabled', 'openAIChatEnabled']);
    if (!Object.keys(input).length
      || (Object.hasOwn(input, 'agUiEnabled') && typeof input.agUiEnabled !== 'boolean')
      || (Object.hasOwn(input, 'openAIChatEnabled') && typeof input.openAIChatEnabled !== 'boolean')) {
      fail('INVALID_ARGUMENT', '服务设置无效。');
    }
    if (this.server) fail('STOP_REQUIRED', '请先停止服务，再修改服务设置。');
    const autoStart = this.readAutoStart();
    if (autoStart.publicationId) {
      if (Object.hasOwn(input, 'port') && input.port !== this.data.port) fail('AUTO_START_SCOPE_DENIED', '自动启动发布锁定端口 4818；请先清除自动启动偏好。');
      if (input.agUiEnabled === true) fail('AUTO_START_SCOPE_DENIED', '自动启动发布不启用 AG-UI；请先清除自动启动偏好。');
    }
    const next = { ...this.data };
    if (Object.hasOwn(input, 'port')) next.port = input.port;
    if (Object.hasOwn(input, 'agUiEnabled')) { if (input.agUiEnabled) next.agUiEnabled = true; else delete next.agUiEnabled; }
    if (Object.hasOwn(input, 'openAIChatEnabled')) { if (input.openAIChatEnabled) next.openAIChatEnabled = true; else delete next.openAIChatEnabled; }
    this.commit(next); return this.status();
  }); }
  publish(input) { return this.serialized(async () => {
    exact(input, ['botId', 'agentPolicy']);
    const hasPolicy = Object.hasOwn(input, 'agentPolicy') && input.agentPolicy !== undefined;
    let bot;
    let agentPolicy = null;
    if (hasPolicy) {
      bot = this.getState().bots?.find(item => item.id === input.botId);
      if (!bot) fail('BOT_NOT_FOUND', '发布对象不存在，请重新选择。');
      agentPolicy = this.validateConstrainedPublication(bot, input.agentPolicy);
    } else {
      bot = this.requireBot(input.botId);
    }
    const autoStart = this.readAutoStart();
    if (autoStart.error) fail('AUTO_START_UNAVAILABLE', '自动启动偏好无法安全读取，请先清除或修复后再创建发布。');
    if (autoStart.publicationId && (this.data.publications.length !== 1 ||
        this.data.publications[0].id !== autoStart.publicationId || this.data.publications[0].botId !== bot.id)) {
      fail('AUTO_START_SCOPE_DENIED', '自动启动发布要求唯一发布；请先清除自动启动偏好。');
    }
    const existing = this.data.publications.find(p => p.botId === bot.id);
    if (!existing) {
      this.commit({ ...this.data, publications: [...this.data.publications,
        { id: 'pub_' + crypto.randomUUID(), botId: bot.id, name: String(bot.name || bot.id).slice(0, 120), grants: [],
          ...(agentPolicy ? { agentPolicy } : {}) }] });
      await this.refresh();
    } else if (Boolean(existing.agentPolicy) !== Boolean(agentPolicy)) {
      fail('PUBLICATION_MODE_CONFLICT', '该 Bot 已按另一种模式发布，请先移除原发布后再切换共享模式。');
    }
    return this.status();
  }); }
  setAgentPolicy(input) { return this.serialized(async () => {
    exact(input, ['publicationId', 'agentPolicy']);
    const p = this.publication(input.publicationId);
    const bot = this.getState().bots?.find(item => item.id === p.botId);
    if (!bot) fail('BOT_NOT_FOUND', '发布对象不存在，请重新选择。');
    const web = this.webPolicy(p);
    if (web.modelTools.length || web.directTools.length) {
      fail('CONSTRAINED_WEB_TOOLS_FORBIDDEN', '约束共享策略不可与网页工具授权并存。');
    }
    const policy = this.validateConstrainedPublication(bot, input.agentPolicy);
    if (JSON.stringify(p.agentPolicy || null) === JSON.stringify(policy)) return this.status();
    const next = structuredClone(this.data);
    next.publications.find(row => row.id === p.id).agentPolicy = policy;
    this.commit(next);
    this.abortConstrained(entry => entry.publicationId === p.id);
    this.gateway?.cancelBindingJobs(new Set(p.grants.map(g => g.id)));
    await this.refresh();
    return this.status();
  }); }
  credentialFile(id) { return path.join(this.home, 'credentials', id + '.token'); }
  async writeServiceConfig() {
    this.beforeMutation();
    privateDirectory(this.home);
    const now = Date.now();
    writeJson(this.configFile, { version: 1,
      listen: { host: '127.0.0.1', port: this.data.port, allowedHosts: ['127.0.0.1', 'localhost'], allowedOrigins: [] },
      stateDir: './state', agUi: { enabled: this.data.agUiEnabled === true }, publications: this.data.publications.map(p => ({ id: p.id, botId: p.botId,
        name: p.name, tenantId: 'desktop', backend: { type: 'openbot', url: ORIGIN } })),
      grants: this.data.publications.flatMap(p => p.grants.filter(g => !isGrantExpired(g, now)).map(g => ({ id: g.id, publicationId: p.id,
        tokenHash: g.tokenHash, scopes: g.scopes, requestsPerMinute: g.requestsPerMinute,
        upstream: { bindingId: g.id, userId: g.id, tokenFile: this.credentialFile(g.id) } }))) });
  }
  async refresh() {
    if (!this.server) return;
    if (!this.data.publications.length) return this.stopInternal();
    try { await this.writeServiceConfig(); await this.service.reload(); this.error = ''; }
    catch (_) { await this.stopInternal(); this.error = '服务配置更新未成功，入口已停止，请重试启动。'; fail('SERVICE_RELOAD_FAILED', this.error); }
  }
  grant(input) { return this.serialized(async () => {
    exact(input, ['publicationId', 'name', 'readOnly', 'requestsPerMinute', 'directTools', 'expiresInDays', 'expiresAt', 'dailyRequestLimit']);
    const p = this.publication(input.publicationId); this.requirePublicationBot(p.botId, p);
    const direct = input.directTools === undefined ? null : webNames(input.directTools);
    if (p.agentPolicy && direct && direct.length) {
      fail('CONSTRAINED_WEB_TOOLS_FORBIDDEN', '约束共享版 Codex Bot 不支持直调网页工具凭据。');
    }
    if (direct && (!direct.length || input.readOnly !== undefined || direct.some(name => !this.webPolicy(p).directTools.includes(name)))) {
      fail('INVALID_ARGUMENT', '直调凭据必须单独创建，且只可选择此发布已开放的工具。');
    }
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80 ||
        (!direct && typeof input.readOnly !== 'boolean') || !Number.isInteger(input.requestsPerMinute) || input.requestsPerMinute < 10 || input.requestsPerMinute > 600) {
      fail('INVALID_ARGUMENT', '请输入调用者名称、权限及每分钟 10–600 次的配额。');
    }
    if (!isOptionalDailyLimit(input.dailyRequestLimit)) {
      fail('INVALID_ARGUMENT', '每日请求上限必须是 1–100000 的整数或留空。');
    }
    const dailyRequestLimit = Number.isInteger(input.dailyRequestLimit) ? input.dailyRequestLimit : null;
    const hasDays = input.expiresInDays !== undefined && input.expiresInDays !== null;
    const hasExpiresAt = input.expiresAt !== undefined && input.expiresAt !== null;
    if (hasDays && hasExpiresAt) fail('INVALID_ARGUMENT', '有效期参数不能同时指定天数与截止时间。');
    if (hasDays && !VALID_EXPIRY_DAYS.has(input.expiresInDays)) fail('INVALID_ARGUMENT', '有效期仅支持 7、30、90 天或永不过期。');
    if (hasExpiresAt && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0)) fail('INVALID_ARGUMENT', '有效期截止时间无效。');
    const now = Date.now();
    const expiresAt = hasExpiresAt ? input.expiresAt : (hasDays ? now + input.expiresInDays * 86_400_000 : null);
    const gateway = await this.ensureGateway(), id = 'caller_' + crypto.randomUUID();
    const binding = gateway.createBinding({ id, name: input.name.trim(), channel: 'mcp', botId: p.botId,
      allowedUsers: [id], allowTextDelegation: false, allowBrowserDelegation: false });
    const token = 'obs_' + crypto.randomBytes(32).toString('base64url');
    let committed = false;
    try {
      privateDirectory(path.join(this.home, 'credentials'));
      fs.writeFileSync(this.credentialFile(id), binding.token, { flag: 'wx', mode: 0o600 });
      const next = structuredClone(this.data);
      next.publications.find(pub => pub.id === p.id).grants.push({ id, name: input.name.trim(),
        scopes: direct ? direct.map(name => 'tool:' + name) : input.readOnly ? ['bot:read'] : [...SCOPES], requestsPerMinute: input.requestsPerMinute,
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
        createdAt: now, lastUsedAt: null, keySuffix: token.slice(-4), expiresAt,
        ...(dailyRequestLimit !== null ? { dailyRequestLimit } : {}) });
      this.commit(next); committed = true; await this.refresh();
      return { ok: true, token, grantId: id, status: this.status() };
    } catch (error) {
      // A failed reload closes the old gateway. Reopen its durable authority
      // before revoking, and attempt the settings rollback independently.
      let cleanupError;
      try { const active = await this.ensureGateway();
        if (active.data.bindings.some(b => b.id === id && b.enabled)) active.revoke(id);
      } catch (e) { cleanupError = e; }
      try { if (committed) { const next = structuredClone(this.data);
        next.publications.find(pub => pub.id === p.id).grants = p.grants; this.commit(next); }
      } catch (e) { cleanupError = e; }
      this.unlinkCredentialFile(id);
      if (cleanupError) { await this.stopInternal(); this.storageError = true;
        this.error = '凭据创建回滚未完成，服务已停止，请恢复私有配置后重启。'; }
      throw error;
    }
  }); }
  revoke(input) { return this.serialized(async () => {
    exact(input, ['grantId']);
    return this.archiveGrantRevocation(input.grantId, 'revoked');
  }); }
  remove(input) { return this.serialized(async () => {
    exact(input, ['publicationId']); const p = this.publication(input.publicationId), gateway = await this.ensureGateway(); this.beforeMutation();
    const autoStart = this.readAutoStart();
    if (autoStart.publicationId === p.id) this.writeAutoStart(null);
    for (const g of p.grants) if (gateway.data.bindings.some(b => b.id === g.id && b.enabled)) gateway.revoke(g.id);
    this.commit({ ...this.data, publications: this.data.publications.filter(pub => pub.id !== p.id) });
    for (const g of p.grants) {
      this.unlinkCredentialFile(g.id);
      this.lastUsedMap.delete(g.id);
      if (this.dailyUsage?.counts && Object.hasOwn(this.dailyUsage.counts, g.id)) delete this.dailyUsage.counts[g.id];
    }
    this.saveDailyUsage();
    this.abortWeb(entry => entry.publicationId === p.id);
    this.abortConstrained(entry => entry.publicationId === p.id);
    await this.refresh(); return this.status();
  }); }
  validateAutoStartPublication(p) {
    const bot = this.requirePublicationBot(p.botId, p), policy = this.webPolicy(p);
    if (p.agentPolicy && (policy.modelTools.length || policy.directTools.length)) {
      fail('CONSTRAINED_WEB_TOOLS_FORBIDDEN', '约束共享策略不可与网页工具授权并存。');
    }
    if (policy.modelTools.length && !this.modelWebEligible(bot)) fail('PUBLICATION_EXECUTOR_UNSUPPORTED', '当前发布执行器不支持此工具授权。');
    if (policy.modelTools.length || policy.directTools.length) this.webKey(policy.profileId);
  }
  setAutoStart(input) { return this.serialized(async () => {
    exact(input, ['publicationId']);
    if (input.publicationId !== null && !validBotId(input.publicationId)) fail('INVALID_ARGUMENT', '自动启动发布 ID 无效。');
    if (input.publicationId === null) { this.writeAutoStart(null); return this.status(); }
    if (this.data.port !== 4818 || this.data.agUiEnabled === true) {
      fail('AUTO_START_SCOPE_DENIED', '自动启动仅支持 4818 端口且不启用 AG-UI。');
    }
    if (this.data.publications.length !== 1 || this.data.publications[0].id !== input.publicationId) {
      fail('AUTO_START_SCOPE_DENIED', '自动启动仅支持唯一且匹配的发布。');
    }
    const p = this.data.publications[0]; this.validateAutoStartPublication(p);
    if (!this.server) fail('STOP_REQUIRED', '请先启动服务，再设置自动启动偏好。');
    this.writeAutoStart(p.id); return this.status();
  }); }
  async startInternal(assertCurrent = () => {}) {
    if (this.server) return this.status();
    if (!this.data.publications.length) fail('PUBLICATION_REQUIRED', '请先选择一个 Bot 创建发布。');
    let service, server;
    try {
      const gateway = await this.ensureGateway(); this.beforeMutation();
      this.ready(); const mod = await this.loadModule(); this.ready(); this.beforeMutation(); await this.writeServiceConfig(); this.ready(); this.beforeMutation();
      const validated = await mod.loadConfig(this.configFile); this.ready(); this.beforeMutation();
      service = await mod.createService(validated, { isWebToolAllowed: (ctx, name) => {
        try {
          const p = this.publication(ctx.publication.id);
          this.webAccess({ publicationId: p.id, grantId: ctx.grant.id, botId: p.botId,
            revision: this.webPolicy(p).revision, mode: 'direct', name });
          return true;
        } catch (_) { return false; }
      }, invokeWebTool: async (ctx, name, args) => {
        try {
          ctx.assertAuthorized();
          const p = this.publication(ctx.publication.id);
          const access = { publicationId: p.id, grantId: ctx.grant.id, botId: p.botId,
            revision: this.webPolicy(p).revision, mode: 'direct', name };
          const result = await this.invokeWeb(access, args);
          return { response: { ok: true, ...result }, assertCurrent: () => {
            try { ctx.assertAuthorized(); this.webAccess(access); }
            catch (_) { throw new mod.ServiceError(403, 'FORBIDDEN', 'The web tool authorization changed.'); }
          } };
        } catch (error) {
          const code = error.quotaCode || error.code || 'PUBLISHED_WEB_UNAVAILABLE';
          const status = code === 'FORBIDDEN' || code === 'PUBLICATION_NOT_FOUND' || code === 'PUBLICATION_POLICY_CHANGED' ? 403
            : (code === 'RATE_LIMITED' || code === 'DAILY_QUOTA_EXCEEDED') ? 429 : /INVALID_ARG|INVALID_URL/.test(code) ? 400
              : code === 'PUBLISHED_WEB_NOT_CONFIGURED' ? 503 : 502;
          throw new mod.ServiceError(status, status === 403 ? 'FORBIDDEN' : /^[A-Z_]{1,80}$/.test(code) ? code : 'PUBLISHED_WEB_UNAVAILABLE',
            status === 403 ? 'This credential does not allow the web tool.' : status === 429 ? 'This credential reached its daily request limit.' : 'The web tool did not complete.');
        }
      }, openbotRequest: async (ctx, route, method, body) => {
        this.ready(); ctx.assertAuthorized();
        const pub = this.data.publications.find(row => row.id === ctx.publication.id);
        this.requirePublicationBot(ctx.publication.botId, pub);
        const grant = pub?.grants.find(row => row.id === ctx.grant.id);
        if (!grant) throw Object.assign(new Error('发布或凭据已撤销。'), { code: 'FORBIDDEN', status: 403 });
        if (isGrantExpired(grant)) {
          this.scheduleExpiredGrantCleanup(grant.id);
          throw Object.assign(new Error('调用凭据已过期。'), { code: 'FORBIDDEN', status: 403 });
        }
        const binding = gateway.authenticate(ctx.grant.upstream.token);
        this.recordGrantUsed(grant.id);
        if (route === 'identity' && method === 'GET') return gateway.identity(binding);
        if (route === 'requests' && method === 'POST') return gateway.submit(binding, body, { beforeEnqueue: () => {
          this.consumeDailyQuota(grant);
          if (pub?.agentPolicy) {
            const inQueueOrRunning = (gateway.data.jobs || []).filter(j => j.botId === pub.botId && (j.status === 'queued' || j.status === 'running')).length;
            if (Math.max(this.activeConstrainedCount(pub.id), inQueueOrRunning) >= pub.agentPolicy.maxConcurrent) {
              throw Object.assign(new Error('约束共享 Codex 并发请求已达上限，请稍后再试。'), { code: 'RATE_LIMITED', status: 429 });
            }
          }
        } });
        const match = /^requests\/([^/]+)(\/cancel)?$/.exec(route);
        if (match && match[2] && method === 'POST') return gateway.cancel(binding, decodeURIComponent(match[1]), { userId: ctx.grant.upstream.userId });
        if (match && !match[2] && method === 'GET') return gateway.get(binding, decodeURIComponent(match[1]), { userId: ctx.grant.upstream.userId });
        fail('INVALID_ROUTE', '无效服务操作。');
      } });
      this.ready(); this.beforeMutation(); assertCurrent();
      server = await mod.createBotServer({ service });
      attachOpenAIChatCompat(server, {
        service,
        getOpenAIChatConfig: () => ({ enabled: this.data.openAIChatEnabled === true }),
        isDailyQuotaExceeded: grantId => this.isDailyQuotaExceeded(grantId),
      });
      this.ready(); this.beforeMutation(); assertCurrent();
      this.server = server; this.service = service; this.error = '';
      return this.status();
    } catch (error) {
      await server?.close();
      await service?.close();
      if (this.gateway) { await this.gateway.close(); this.gateway = null; }
      this.error = error.code === 'EADDRINUSE' ? '监听端口已被占用，请修改端口后重试。' : '服务启动失败，请核对 Bot 配置与私有服务目录后重试。';
      fail(error.code || 'SERVICE_START_FAILED', this.error);
    }
  }
  start() { return this.serialized(() => this.startInternal()); }
  restoreAutoStart() { return this.serialized(async () => {
    if (this.autoStartRestoreAttempted) return this.status();
    this.autoStartRestoreAttempted = true;
    const autoStart = this.readAutoStart();
    if (!autoStart.publicationId || this.server) return this.status();
    if (this.data.port !== 4818 || this.data.agUiEnabled === true ||
        this.data.publications.length !== 1 || this.data.publications[0].id !== autoStart.publicationId) return this.status();
    const p = this.data.publications[0], guard = () => this.validateAutoStartPublication(p);
    guard();
    await this.startInternal(guard);
    return this.status();
  }); }
  async stopInternal() {
    const server = this.server, service = this.service, gateway = this.gateway;
    this.abortWeb(() => true);
    this.abortConstrained(() => true);
    try {
      await server?.close();
    } finally {
      try { await this.constrainedRunner?.stopAll?.(); } catch (_) {}
      try {
        if (!server) await service?.close();
      } finally {
        try {
          await gateway?.close();
        } finally {
          this.lastMetrics = service?.metrics() || this.lastMetrics;
          this.lastRecent = gateway?.data.jobs || this.lastRecent;
          this.server = null;
          this.service = null;
          this.gateway = null;
        }
      }
    }
  }
  stop() { return this.serialized(async () => {
    const autoStart = this.readAutoStart();
    if (autoStart.publicationId || autoStart.error) {
      try { this.writeAutoStart(null); }
      catch (error) { await this.stopInternal(); throw error; }
    }
    await this.stopInternal(); this.error = ''; return this.status();
  }); }
  isBusy() { return Boolean(this.pending || this.server || this.gateway?.data.jobs.some(j => ACTIVE.has(j.status))); }
  async close() { this.closed = true; await this.queue; await this.stopInternal(); }
}
module.exports = { BotServiceManager };
