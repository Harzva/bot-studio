'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { CodexAppServerClient } = require('./codex-app-server');
const { codexAppServerBinary } = require('./codex-app-server-runtime');
const { homeServerEnv } = require('./codex-home-servers');
const { normalizeCodexQuota, summarizeQuota } = require('./agent-workspace/quota.cjs');

const fail = (code, message) => Object.assign(new Error(message), { code });
const validId = id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id);
const VALID_REASONING_EFFORTS = Object.freeze(['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const DEFAULT_CODEX_MODELS = Object.freeze([
  'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna',
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5',
  'gpt-5.4', 'gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'o3', 'o4-mini'
]);

function normalizeCodexModelList(rawItems) {
  const rows = Array.isArray(rawItems)
    ? rawItems
    : (rawItems && Array.isArray(rawItems.data) ? rawItems.data : []);
  const seen = new Set();
  const models = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object' || item.hidden === true) continue;
    const rawId = typeof item.model === 'string' && item.model.trim()
      ? item.model.trim()
      : (typeof item.id === 'string' ? item.id.trim() : '');
    if (!rawId || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const name = typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : rawId;
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const reasoningEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? [...new Set(item.supportedReasoningEfforts
        .map(entry => entry && typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort.trim() : '')
        .filter(Boolean))]
      : [];
    const defaultReasoningEffort = typeof item.defaultReasoningEffort === 'string' && item.defaultReasoningEffort.trim()
      ? item.defaultReasoningEffort.trim()
      : null;
    models.push({
      id: rawId,
      name,
      description,
      isDefault: item.isDefault === true,
      reasoningEfforts,
      defaultReasoningEffort,
      source: 'codex:model/list'
    });
  }
  return models;
}
const PLAN_LABELS = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  promax: 'Pro Max',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  edu_plus: 'Edu Plus',
  edu_pro: 'Edu Pro'
};

function formatPlanLabel(planType) {
  if (!planType || typeof planType !== 'string') return '';
  return PLAN_LABELS[planType] || (planType.charAt(0).toUpperCase() + planType.slice(1).replace(/_/g, ' '));
}

function readConfiguredModel(homePath) {
  try {
    const raw = fs.readFileSync(path.join(homePath, 'config.toml'), 'utf8');
    const match = raw.match(/^\s*model\s*=\s*"([^"\r\n]+)"/m);
    return match ? match[1] : null;
  } catch (_) {
    return null;
  }
}

function hasAuthFile(homePath) {
  try {
    return fs.existsSync(path.join(homePath, 'auth.json'));
  } catch (_) {
    return false;
  }
}

function realDirOrNull(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  try {
    const resolved = fs.realpathSync(path.resolve(targetPath));
    const stat = fs.statSync(resolved);
    return stat.isDirectory() ? resolved : null;
  } catch (_) {
    return null;
  }
}

function deriveShortTagFromPath(targetPath) {
  const base = path.basename(targetPath || '').trim() || 'custom';
  const managedMatch = base.match(/^(.+)-[a-f0-9]{8}$/i);
  if (managedMatch) {
    const prefix = managedMatch[1];
    if (prefix === 'account') return '@' + base.slice(0, 12).toLowerCase();
    return '@' + prefix.toLowerCase();
  }
  return '@' + base.slice(0, 18).toLowerCase();
}

function buildValidAlias(seedPath, usedAliases = new Set(), preferred = '') {
  const rawBase = (preferred ? String(preferred).replace(/^@+/, '') : deriveShortTagFromPath(seedPath).slice(1))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  let slug = rawBase;
  if (!slug || !/^[a-z]/.test(slug)) slug = 'h-' + (slug || 'home');
  slug = slug.slice(0, 26).replace(/-+$/g, '');
  if (slug.length < 2) slug = (slug + 'home').slice(0, 6);
  let candidate = '@' + slug;
  let counter = 2;
  while (usedAliases.has(candidate) && counter < 100) {
    const suffix = '-' + counter++;
    candidate = '@' + slug.slice(0, 32 - suffix.length).replace(/-+$/g, '') + suffix;
  }
  if (usedAliases.has(candidate)) {
    candidate = '@' + slug.slice(0, 25).replace(/-+$/g, '') + '-' + crypto.createHash('sha1').update(seedPath).digest('hex').slice(0, 6);
  }
  return candidate;
}

function formatResetCountdown(isoTime, now = Date.now()) {
  if (!isoTime) return '';
  const ts = Date.parse(isoTime);
  if (!Number.isFinite(ts) || ts <= now) return '';
  const mins = Math.max(1, Math.round((ts - now) / 60000));
  if (mins < 60) return `${mins}m后重置`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h后重置`;
  const days = Math.round(hours / 24);
  return `${days}d后重置`;
}

function formatWindowLabel(mins) {
  if (!Number.isFinite(mins) || mins <= 0) return '';
  if (mins <= 360) return `${Math.round(mins / 60)}h`;
  return `${Math.round(mins / 1440)}d`;
}

function buildQuotaSummary({ authState, planLabel, quota }) {
  if (authState === 'unauthenticated') {
    return { shortQuotaText: '未登录', summaryText: '未登录 (401) · 请切换已登录 Home 或导入目录' };
  }
  if (authState === 'expired') {
    return { shortQuotaText: '登录已失效', summaryText: '登录已失效 (401) · 请重新登录或切换其他 Home' };
  }
  const parts = [];
  if (planLabel) parts.push(planLabel);
  if (typeof quota?.primaryRemainingPercent === 'number') {
    const pct = Math.round(quota.primaryRemainingPercent);
    const win = formatWindowLabel(quota.primaryWindowMins);
    parts.push(`剩余 ${pct}%${win ? ` (${win})` : ''}`);
  } else if (authState === 'authenticated') {
    parts.push('已登录');
  } else {
    return { shortQuotaText: '待检测', summaryText: '点击刷新获取账号与额度' };
  }
  if (quota?.creditsHasCredits && !quota?.creditsUnlimited && Number.isFinite(quota?.creditsBalance) && quota.creditsBalance > 0) {
    parts.push(`Credits ${quota.creditsBalance >= 100 ? Math.round(quota.creditsBalance) : quota.creditsBalance.toFixed(1)}`);
  }
  const shortQuotaText = [
    planLabel || null,
    typeof quota?.primaryRemainingPercent === 'number'
      ? `剩余 ${Math.round(quota.primaryRemainingPercent)}%`
      : authState === 'authenticated' ? '已登录' : '待检测'
  ].filter(Boolean).join(' · ');
  return { shortQuotaText, summaryText: parts.join(' · ') };
}

class CodexBotHomeService {
  constructor({
    multiCodexHomes,
    executorService,
    codexHomeRuntime,
    userHome = os.homedir(),
    env = process.env,
    resolveBinary = () => codexAppServerBinary(env, { home: userHome }),
    Client = CodexAppServerClient,
    pickDirectory,
    openExternal = async () => {},
    onChanged = () => {},
    now = () => Date.now(),
    probeTtlMs = 90000,
    scanTtlMs = 30000,
    probeConcurrency = 3
  } = {}) {
    Object.assign(this, {
      multiCodexHomes,
      executorService,
      codexHomeRuntime,
      userHome,
      env,
      resolveBinary,
      Client,
      pickDirectory,
      openExternal,
      onChanged,
      now,
      probeTtlMs,
      scanTtlMs,
      probeConcurrency
    });
    this.probeCache = new Map();
    this.inflightProbes = new Map();
    this.scanCache = null;
    this.activeLogin = null;
  }

  defaultRawPath() {
    return this.env.CODEX_HOME || path.join(this.userHome, '.codex');
  }

  defaultRealPath() {
    return realDirOrNull(this.defaultRawPath()) || path.resolve(this.defaultRawPath());
  }

  async action(request = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw fail('CODEX_BOT_HOME_INVALID_INPUT', '无效的 Codex Home 请求');
    }
    const kind = String(request.action || 'list');
    switch (kind) {
      case 'list':
        return this.listHomes(request);
      case 'probe':
        return this.probeAndList(request);
      case 'ensure-registered':
        return this.ensureRegistered(request);
      case 'pick-import':
        return this.pickAndImport(request);
      case 'select-for-bot':
        return this.selectBotHome(request);
      case 'set-tuning':
        return this.setTuningForBot(request);
      case 'list-models':
        return this.listModels(request);
      case 'login':
        return this.startLogin(request);
      case 'cancel-login':
        return this.cancelLogin(request);
      default:
        throw fail('CODEX_BOT_HOME_UNSUPPORTED_ACTION', `不支持的 Codex Home 操作: ${kind}`);
    }
  }

  async _safeRegisteredHomes() {
    const manager = typeof this.multiCodexHomes === 'function' ? this.multiCodexHomes() : this.multiCodexHomes;
    if (!manager?.bridge) return [];
    try {
      const { homes } = await manager.bridge.list();
      return Array.isArray(homes) ? homes : [];
    } catch (_) {
      return [];
    }
  }

  async _safeScannedHomes(refresh = false) {
    const manager = typeof this.multiCodexHomes === 'function' ? this.multiCodexHomes() : this.multiCodexHomes;
    if (!manager?.bridge) return [];
    if (!refresh && this.scanCache && this.now() - this.scanCache.at < this.scanTtlMs) {
      return this.scanCache.items;
    }
    try {
      const items = await manager.bridge.scan();
      this.scanCache = { at: this.now(), items: Array.isArray(items) ? items : [] };
      return this.scanCache.items;
    } catch (_) {
      return this.scanCache?.items || [];
    }
  }

  _cachedProbe(realPath) {
    const entry = this.probeCache.get(realPath);
    if (!entry) return null;
    if (this.now() - entry.observedAtMs > this.probeTtlMs * 4) return null;
    return entry;
  }

  _isProbeFresh(realPath) {
    const entry = this.probeCache.get(realPath);
    return Boolean(entry && this.now() - entry.observedAtMs <= this.probeTtlMs);
  }

  _decorateEntry({ key, mode, homeId, alias, label, shortTag, path: targetPath, rawPath, source, available, hasAuth, hasConfig, configuredModel }) {
    const cached = this._cachedProbe(targetPath);
    let authState = cached?.authState || (hasAuth ? 'unknown' : 'unauthenticated');
    if (cached && cached.hasAuthDisk !== undefined && cached.hasAuthDisk !== hasAuth) {
      authState = hasAuth ? 'unknown' : 'unauthenticated';
    }
    const planLabel = cached?.planLabel || formatPlanLabel(cached?.planType);
    const quota = cached?.quota || {
      state: authState === 'unauthenticated' ? 'unauthenticated' : authState === 'expired' ? 'expired' : 'unknown',
      primaryUsedPercent: null,
      primaryRemainingPercent: null,
      primaryWindowMins: null,
      primaryResetAt: null,
      secondaryUsedPercent: null,
      secondaryRemainingPercent: null,
      secondaryWindowMins: null,
      secondaryResetAt: null,
      creditsBalance: null,
      creditsHasCredits: false,
      creditsUnlimited: false,
      ordinaryUsageAllowed: null
    };
    const { shortQuotaText, summaryText } = buildQuotaSummary({ authState, planLabel, quota });
    const activeLogin = this.activeLogin && this.activeLogin.path === targetPath ? this.activeLogin : null;
    return {
      key,
      mode,
      homeId: homeId || null,
      alias: alias || null,
      label,
      shortTag,
      path: targetPath,
      rawPath: rawPath || targetPath,
      source,
      available: available !== false,
      hasAuth: Boolean(hasAuth),
      hasConfig: Boolean(hasConfig),
      configuredModel: configuredModel || null,
      probeStatus: cached ? 'ready' : 'pending',
      probedAt: cached?.observedAt || null,
      authState,
      accountType: cached?.accountType || null,
      email: cached?.email || null,
      planType: cached?.planType || null,
      planLabel: planLabel || null,
      quota,
      shortQuotaText,
      summaryText,
      resetText: formatResetCountdown(quota.primaryResetAt, this.now()),
      models: Array.isArray(cached?.models) ? cached.models : [],
      login: activeLogin ? {
        status: activeLogin.status,
        type: activeLogin.type,
        loginId: activeLogin.loginId || null,
        authUrl: activeLogin.authUrl || null,
        verificationUrl: activeLogin.verificationUrl || null,
        userCode: activeLogin.userCode || null,
        error: activeLogin.error || null
      } : null
    };
  }

  async _collectHomes({ refresh = false } = {}) {
    const defaultRaw = this.defaultRawPath();
    const defaultReal = realDirOrNull(defaultRaw);
    const defaultResolved = defaultReal || path.resolve(defaultRaw);
    const [registered, scanned] = await Promise.all([
      this._safeRegisteredHomes(),
      this._safeScannedHomes(refresh)
    ]);

    const entries = [];
    const seenPaths = new Set();

    entries.push(this._decorateEntry({
      key: 'default',
      mode: 'default',
      homeId: null,
      alias: null,
      label: '默认 Home (~/.codex)',
      shortTag: '.codex',
      path: defaultResolved,
      rawPath: defaultRaw,
      source: 'default',
      available: Boolean(defaultReal),
      hasAuth: defaultReal ? hasAuthFile(defaultReal) : false,
      hasConfig: defaultReal ? fs.existsSync(path.join(defaultReal, 'config.toml')) : false,
      configuredModel: defaultReal ? readConfiguredModel(defaultReal) : null
    }));
    seenPaths.add(defaultResolved);

    const scannedByPath = new Map();
    for (const row of scanned) {
      const rp = realDirOrNull(row.path) || row.path;
      scannedByPath.set(rp, row);
    }

    for (const row of registered) {
      const rp = realDirOrNull(row.path) || row.path;
      const scanMatch = scannedByPath.get(rp);
      seenPaths.add(rp);
      const shortTag = row.alias || deriveShortTagFromPath(rp);
      entries.push(this._decorateEntry({
        key: `id:${row.id}`,
        mode: 'bound',
        homeId: row.id,
        alias: row.alias,
        label: row.label || row.alias.replace(/^@/, ''),
        shortTag,
        path: rp,
        rawPath: row.path,
        source: 'registered',
        available: row.available !== false,
        hasAuth: row.hasAuth === true || hasAuthFile(rp),
        hasConfig: row.hasConfig === true || fs.existsSync(path.join(rp, 'config.toml')),
        configuredModel: readConfiguredModel(rp) || scanMatch?.model || null
      }));
    }

    for (const row of scanned) {
      const rp = realDirOrNull(row.path) || row.path;
      if (seenPaths.has(rp)) continue;
      seenPaths.add(rp);
      const shortTag = deriveShortTagFromPath(rp);
      const friendly = shortTag.replace(/^@/, '');
      entries.push(this._decorateEntry({
        key: `path:${rp}`,
        mode: 'bound',
        homeId: null,
        alias: shortTag,
        label: row.label || friendly,
        shortTag,
        path: rp,
        rawPath: row.path,
        source: 'scanned',
        available: true,
        hasAuth: row.hasAuth === true || hasAuthFile(rp),
        hasConfig: fs.existsSync(path.join(rp, 'config.toml')),
        configuredModel: readConfiguredModel(rp)
      }));
    }

    return entries;
  }

  async _probePath(targetPath, { force = false } = {}) {
    const resolved = realDirOrNull(targetPath);
    if (!resolved) {
      return {
        observedAtMs: this.now(),
        observedAt: new Date(this.now()).toISOString(),
        hasAuthDisk: false,
        authState: 'unauthenticated',
        accountType: null,
        email: null,
        planType: null,
        planLabel: '',
        models: [],
        quota: {
          state: 'unauthenticated',
          primaryUsedPercent: null,
          primaryRemainingPercent: null,
          primaryWindowMins: null,
          primaryResetAt: null,
          secondaryUsedPercent: null,
          secondaryRemainingPercent: null,
          secondaryWindowMins: null,
          secondaryResetAt: null,
          creditsBalance: null,
          creditsHasCredits: false,
          creditsUnlimited: false,
          ordinaryUsageAllowed: null
        }
      };
    }
    if (!force && this._isProbeFresh(resolved)) return this.probeCache.get(resolved);
    if (this.inflightProbes.has(resolved)) return this.inflightProbes.get(resolved);

    const run = (async () => {
      const hasAuthDisk = hasAuthFile(resolved);
      const binary = this.resolveBinary();
      if (!binary) {
        return {
          observedAtMs: this.now(),
          observedAt: new Date(this.now()).toISOString(),
          hasAuthDisk,
          authState: hasAuthDisk ? 'unknown' : 'unauthenticated',
          accountType: null,
          email: null,
          planType: null,
          planLabel: '',
          models: [],
          quota: { state: hasAuthDisk ? 'unknown' : 'unauthenticated' }
        };
      }

      const client = new this.Client({
        bin: binary,
        cwd: resolved,
        env: homeServerEnv(this.env, resolved),
        requestTimeoutMs: 6500,
        killGraceMs: 250
      });

      let accountResult = null;
      let rateLimitsResult = null;
      let rateLimitsError = null;
      let discoveredModels = [];
      try {
        await client.initialize();
        accountResult = await client.readAccount().catch(() => null);
        try {
          rateLimitsResult = await client.request('account/rateLimits/read', {});
        } catch (err) {
          rateLimitsError = err;
        }
        try {
          let cursor = null;
          const seenCursors = new Set();
          const collected = [];
          for (let page = 0; page < 10; page++) {
            const resp = await client.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
            if (resp && Array.isArray(resp.data)) collected.push(...resp.data);
            if (!resp || resp.nextCursor == null || typeof resp.nextCursor !== 'string' || !resp.nextCursor || seenCursors.has(resp.nextCursor)) break;
            cursor = resp.nextCursor;
            seenCursors.add(cursor);
          }
          discoveredModels = normalizeCodexModelList(collected);
        } catch (_) {
          discoveredModels = [];
        }
      } catch (_) {
        // Leave partial results as fallback
      } finally {
        await client.close().catch(() => {});
      }

      const observedAtMs = this.now();
      const observedAt = new Date(observedAtMs).toISOString();
      const account = accountResult?.account || null;
      const limitObj = rateLimitsResult?.rateLimits || rateLimitsResult?.rateLimitsByLimitId?.codex || null;
      const planType = account?.planType || limitObj?.planType || null;
      const planLabel = formatPlanLabel(planType);
      const normalized = rateLimitsResult ? normalizeCodexQuota(rateLimitsResult, { observedAt, scopeKey: resolved }) : null;
      const quotaSummary = normalized ? summarizeQuota(normalized, { now: observedAtMs }) : { state: 'unknown' };
      const primaryBucket = normalized?.buckets?.find(b => b.limitId === 'codex' && b.id.endsWith(':primary')) || normalized?.buckets?.[0] || null;
      const secondaryBucket = normalized?.buckets?.find(b => b.limitId === 'codex' && b.id.endsWith(':secondary')) || normalized?.buckets?.[1] || null;
      const creditsObj = limitObj?.credits || null;
      const creditsBalance = creditsObj?.balance != null && Number.isFinite(Number(creditsObj.balance)) ? Number(creditsObj.balance) : null;

      let authState;
      if (!account && !rateLimitsResult) {
        authState = hasAuthDisk ? 'expired' : 'unauthenticated';
      } else if (account && !rateLimitsResult && rateLimitsError?.rpcCode === -32603 && !hasAuthDisk) {
        authState = 'expired';
      } else if (account) {
        authState = 'authenticated';
      } else {
        authState = hasAuthDisk ? 'expired' : 'unauthenticated';
      }

      const quotaState = authState === 'unauthenticated'
        ? 'unauthenticated'
        : authState === 'expired'
          ? 'expired'
          : quotaSummary.state || (primaryBucket ? (primaryBucket.remainingPercent <= 0 ? 'exhausted' : primaryBucket.remainingPercent <= 15 ? 'low' : 'available') : 'unknown');

      const record = {
        observedAtMs,
        observedAt,
        hasAuthDisk,
        authState,
        accountType: account?.type || null,
        email: account?.email || null,
        planType,
        planLabel,
        models: discoveredModels,
        quota: {
          state: quotaState,
          primaryUsedPercent: primaryBucket ? primaryBucket.usedPercent : null,
          primaryRemainingPercent: primaryBucket ? primaryBucket.remainingPercent : null,
          primaryWindowMins: primaryBucket ? primaryBucket.windowMinutes : null,
          primaryResetAt: primaryBucket ? primaryBucket.resetAt : null,
          secondaryUsedPercent: secondaryBucket ? secondaryBucket.usedPercent : null,
          secondaryRemainingPercent: secondaryBucket ? secondaryBucket.remainingPercent : null,
          secondaryWindowMins: secondaryBucket ? secondaryBucket.windowMinutes : null,
          secondaryResetAt: secondaryBucket ? secondaryBucket.resetAt : null,
          creditsBalance,
          creditsHasCredits: creditsObj?.hasCredits === true,
          creditsUnlimited: creditsObj?.unlimited === true,
          ordinaryUsageAllowed: typeof rateLimitsResult?.ordinaryUsageAllowed === 'boolean' ? rateLimitsResult.ordinaryUsageAllowed : null
        }
      };
      this.probeCache.set(resolved, record);
      return record;
    })().finally(() => {
      this.inflightProbes.delete(resolved);
    });

    this.inflightProbes.set(resolved, run);
    return run;
  }

  async _probeMany(paths, { force = false } = {}) {
    const queue = [...new Set(paths.filter(Boolean))];
    let probedCount = 0;
    const workers = Array.from({ length: Math.min(this.probeConcurrency, Math.max(1, queue.length)) }, async () => {
      while (queue.length) {
        const target = queue.shift();
        if (!target) continue;
        if (force || !this._isProbeFresh(target)) {
          await this._probePath(target, { force });
          probedCount += 1;
        }
      }
    });
    await Promise.all(workers);
    return probedCount;
  }

  async listHomes({ refresh = false, probe = false, forceProbe = false } = {}) {
    const initial = await this._collectHomes({ refresh });
    let probedCount = 0;
    if (probe || forceProbe) {
      const targets = initial
        .filter(item => item.available && (item.hasAuth || item.mode === 'default'))
        .map(item => item.path);
      probedCount = await this._probeMany(targets, { force: forceProbe });
    }
    const homes = probedCount > 0 ? await this._collectHomes({ refresh: false }) : initial;
    return { ok: true, homes, probedCount, timestamp: this.now() };
  }

  async probeAndList({ path: targetPath, homeId, mode, force = true } = {}) {
    const current = await this._collectHomes({ refresh: false });
    if (homeId || mode === 'default' || targetPath) {
      const resolvedTarget = targetPath
        ? realDirOrNull(targetPath)
        : mode === 'default'
          ? current.find(h => h.mode === 'default')?.path
          : current.find(h => h.homeId === homeId)?.path;
      if (resolvedTarget) await this._probePath(resolvedTarget, { force });
    } else {
      await this._probeMany(current.filter(h => h.available && (h.hasAuth || h.mode === 'default')).map(h => h.path), { force });
    }
    const homes = await this._collectHomes({ refresh: false });
    return { ok: true, homes, timestamp: this.now() };
  }

  async ensureRegistered({ path: inputPath, label, alias } = {}) {
    if (typeof inputPath !== 'string' || !inputPath.trim() || !path.isAbsolute(inputPath)) {
      throw fail('CODEX_HOME_INVALID', '请选择有效的本地绝对路径目录');
    }
    const realTarget = realDirOrNull(inputPath);
    if (!realTarget) {
      throw fail('CODEX_HOME_INVALID', '选择的目录不存在或不是有效的文件夹');
    }
    if (realTarget === this.defaultRealPath()) {
      return { ok: true, mode: 'default', homeId: null, alias: null, label: '默认 Home (~/.codex)', path: realTarget };
    }
    const manager = typeof this.multiCodexHomes === 'function' ? this.multiCodexHomes() : this.multiCodexHomes;
    if (!manager?.bridge) throw fail('CODEX_HOME_UNAVAILABLE', 'Codex Home 管理器当前不可用');

    const { homes: existingHomes } = await manager.bridge.list();
    const matched = existingHomes.find(row => (realDirOrNull(row.path) || row.path) === realTarget);
    if (matched) {
      return {
        ok: true,
        mode: 'bound',
        homeId: matched.id,
        alias: matched.alias,
        label: matched.label,
        path: matched.path,
        alreadyRegistered: true
      };
    }

    const usedAliases = new Set(existingHomes.map(row => String(row.alias || '').toLowerCase()));
    const finalAlias = buildValidAlias(realTarget, usedAliases, alias);
    const finalLabel = (typeof label === 'string' && label.trim() ? label.trim() : path.basename(realTarget)).slice(0, 80);
    const preview = await manager.bridge.plan({
      kind: 'import',
      path: realTarget,
      alias: finalAlias,
      label: finalLabel
    });
    const applied = await manager.bridge.apply(preview.id);
    this.scanCache = null;
    try { this.onChanged(); } catch (_) {}
    return {
      ok: true,
      mode: 'bound',
      homeId: applied.homeId,
      alias: finalAlias,
      label: finalLabel,
      path: preview.path,
      alreadyRegistered: false
    };
  }

  async pickAndImport({ botId, expectedRevision, model, bind = false } = {}) {
    if (typeof this.pickDirectory !== 'function') {
      throw fail('CODEX_PICK_UNAVAILABLE', '当前窗口无法打开目录选择器');
    }
    const chosen = await this.pickDirectory();
    if (!chosen) return { ok: true, canceled: true };
    const registered = await this.ensureRegistered({ path: chosen });
    await this._probePath(registered.path, { force: true }).catch(() => {});
    if (bind && botId) {
      return this.selectBotHome({
        botId,
        expectedRevision,
        mode: registered.mode,
        homeId: registered.homeId || undefined,
        path: registered.path,
        model
      });
    }
    const list = await this.listHomes({ refresh: false, probe: false });
    const home = list.homes.find(h => (registered.mode === 'default' && h.mode === 'default') || (registered.homeId && h.homeId === registered.homeId) || h.path === registered.path) || null;
    return { ok: true, canceled: false, home, ...list };
  }

  async selectBotHome({ botId, expectedRevision, mode, homeId, path: targetPath, label, alias, model, reasoningEffort } = {}) {
    if (!botId || typeof botId !== 'string') throw fail('EXECUTOR_INVALID_INPUT', '缺少 Bot 标识');
    const executor = typeof this.executorService === 'function' ? this.executorService() : this.executorService;
    if (!executor) throw fail('EXECUTOR_HOST_REQUIRED', '执行器服务未就绪');
    const current = executor.inspect(botId);
    const revision = Number.isSafeInteger(expectedRevision) ? expectedRevision : current?.binding?.revision;

    let resolvedHome = null;
    const isDefault = mode === 'default' || homeId === '';
    if (!isDefault) {
      if (homeId && validId(homeId)) {
        resolvedHome = { mode: 'bound', homeId };
      } else if (targetPath) {
        resolvedHome = await this.ensureRegistered({ path: targetPath, label, alias });
      } else {
        throw fail('CODEX_HOME_REQUIRED', '请选择要切换的 Codex Home 账号或目录');
      }
    }

    const request = {
      botId,
      executorId: 'agent:codex',
      transport: 'appserver',
      expectedRevision: revision,
      requestId: crypto.randomUUID(),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(isDefault || resolvedHome?.mode === 'default'
        ? { codexHomeMode: 'default' }
        : { codexHomeId: resolvedHome.homeId })
    };

    const switched = await executor.switch(request);
    const nextHomeId = isDefault || resolvedHome?.mode === 'default' ? null : resolvedHome.homeId;
    const homeRt = typeof this.codexHomeRuntime === 'function' ? this.codexHomeRuntime() : this.codexHomeRuntime;
    await homeRt?.resetBotForHomeSwitch?.(botId, nextHomeId).catch(() => {});

    const selectedPath = resolvedHome?.path || (isDefault ? this.defaultRealPath() : null);
    if (selectedPath) await this._probePath(selectedPath, { force: true }).catch(() => {});
    const list = await this.listHomes({ refresh: false, probe: false });
    const home = list.homes.find(h => (nextHomeId ? h.homeId === nextHomeId : h.mode === 'default')) || null;
    try { this.onChanged(); } catch (_) {}
    return { ok: true, switched, home, homes: list.homes, timestamp: this.now() };
  }

  async setTuningForBot({ botId, expectedRevision, model, reasoningEffort } = {}) {
    if (!botId || typeof botId !== 'string') throw fail('EXECUTOR_INVALID_INPUT', '缺少 Bot 标识');
    if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || !VALID_REASONING_EFFORTS.includes(reasoningEffort))) {
      throw fail('EXECUTOR_REQUEST_INVALID', '推理深度无效');
    }
    if (model !== undefined && typeof model !== 'string') {
      throw fail('EXECUTOR_REQUEST_INVALID', '模型 ID 无效');
    }
    const executor = typeof this.executorService === 'function' ? this.executorService() : this.executorService;
    if (!executor) throw fail('EXECUTOR_HOST_REQUIRED', '执行器服务未就绪');
    const current = executor.inspect(botId);
    const binding = current?.binding;
    if (!binding || binding.executorId !== 'agent:codex') {
      throw fail('EXECUTOR_FIXED_BINDING', '只有 Codex 执行器支持此调整入口');
    }
    const revision = Number.isSafeInteger(expectedRevision) ? expectedRevision : binding.revision;
    const request = {
      botId,
      executorId: 'agent:codex',
      transport: binding.transport || 'appserver',
      expectedRevision: revision,
      requestId: crypto.randomUUID(),
      ...(model !== undefined ? { model: model.trim() } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(binding.codexHomeId
        ? { codexHomeId: binding.codexHomeId }
        : binding.codexHomeMode === 'default'
          ? { codexHomeMode: 'default' }
          : {})
    };
    const switched = await executor.switch(request);
    try { this.onChanged(); } catch (_) {}
    return { ok: true, switched, timestamp: this.now() };
  }

  async _resolveTargetPath({ mode, homeId, path: targetPath, createDefaultIfMissing = false } = {}) {
    if (targetPath) return realDirOrNull(targetPath);
    if (mode === 'default') {
      const rawDefault = this.defaultRawPath();
      if (createDefaultIfMissing && !realDirOrNull(rawDefault)) {
        fs.mkdirSync(path.resolve(rawDefault), { recursive: true, mode: 0o700 });
      }
      return realDirOrNull(rawDefault) || realDirOrNull(this.defaultRealPath());
    }
    if (homeId) {
      const current = await this._collectHomes({ refresh: false });
      const matched = current.find(h => h.homeId === homeId);
      return matched?.path ? realDirOrNull(matched.path) : null;
    }
    return null;
  }

  async _disposeActiveLogin(targetState = this.activeLogin) {
    if (!targetState) return;
    if (this.activeLogin === targetState) this.activeLogin = null;
    const client = targetState.client;
    const loginId = targetState.loginId;
    targetState.client = null;
    if (client) {
      if (loginId && typeof client.cancelLogin === 'function') {
        await client.cancelLogin(loginId).catch(() => {});
      }
      if (typeof client.close === 'function') {
        await client.close().catch(() => {});
      }
    }
  }

  _handleLoginNotification(loginState, event) {
    if (this.activeLogin !== loginState || !event || event.method !== 'account/login/completed') return;
    if (loginState.loginId && event.loginId && event.loginId !== loginState.loginId) return;
    loginState.status = event.success ? 'completed' : 'failed';
    loginState.error = event.success ? null : (event.error || 'CODEX_LOGIN_FAILED');
    const client = loginState.client;
    loginState.client = null;
    if (client && typeof client.close === 'function') {
      client.close().catch(() => {});
    }
    this._probePath(loginState.path, { force: true })
      .catch(() => {})
      .finally(() => {
        if (this.activeLogin === loginState && loginState.status === 'completed') {
          this.activeLogin = null;
        }
        try { this.onChanged(); } catch (_) {}
      });
  }

  async startLogin({ mode, homeId, path: targetPath, type = 'chatgpt' } = {}) {
    if (!['chatgpt', 'chatgptDeviceCode'].includes(type)) {
      throw fail('CODEX_LOGIN_TYPE_INVALID', '不支持的 Codex 登录方式');
    }
    const resolvedTarget = await this._resolveTargetPath({
      mode,
      homeId,
      path: targetPath,
      createDefaultIfMissing: mode === 'default'
    });
    if (!resolvedTarget) {
      throw fail('CODEX_HOME_INVALID', '选择的 Codex Home 目录不存在或不可用');
    }
    const binary = this.resolveBinary();
    if (!binary) {
      throw fail('CODEX_RUNTIME_UNAVAILABLE', '未检测到 Codex CLI 或 App Server，无法发起登录');
    }

    await this._disposeActiveLogin();
    const loginState = {
      path: resolvedTarget,
      type,
      status: 'starting',
      loginId: null,
      authUrl: null,
      verificationUrl: null,
      userCode: null,
      error: null,
      client: null,
      startedAt: this.now()
    };
    this.activeLogin = loginState;

    const client = new this.Client({
      bin: binary,
      cwd: resolvedTarget,
      env: homeServerEnv(this.env, resolvedTarget),
      onAccountNotification: event => this._handleLoginNotification(loginState, event)
    });
    loginState.client = client;

    try {
      const result = await client.login({ type });
      loginState.loginId = result.loginId || null;
      loginState.authUrl = result.authUrl || null;
      loginState.verificationUrl = result.verificationUrl || null;
      loginState.userCode = result.userCode || null;
      if (loginState.status === 'starting') loginState.status = 'pending';
      await this.openExternal(result.authUrl || result.verificationUrl);
    } catch (err) {
      await this._disposeActiveLogin(loginState);
      throw err && err.code ? err : fail('CODEX_LOGIN_BROWSER_FAILED', (err && err.message) || '发起 Codex 登录失败');
    }

    if (loginState.status === 'completed') {
      await this._probePath(resolvedTarget, { force: true }).catch(() => {});
      if (this.activeLogin === loginState) this.activeLogin = null;
    }
    try { this.onChanged(); } catch (_) {}

    const list = await this.listHomes({ refresh: false, probe: false });
    return {
      ok: true,
      login: {
        status: loginState.status,
        type: loginState.type,
        loginId: loginState.loginId,
        authUrl: loginState.authUrl,
        verificationUrl: loginState.verificationUrl,
        userCode: loginState.userCode,
        path: resolvedTarget
      },
      ...list
    };
  }

  async cancelLogin() {
    await this._disposeActiveLogin();
    try { this.onChanged(); } catch (_) {}
    const list = await this.listHomes({ refresh: false, probe: false });
    return { ok: true, status: 'canceled', ...list };
  }

  async listModels({ homeId, mode, path: targetPath, force = true } = {}) {
    let resolvedTarget = targetPath ? realDirOrNull(targetPath) : null;
    if (!resolvedTarget && mode === 'default') {
      resolvedTarget = realDirOrNull(this.defaultRealPath()) || this.defaultRealPath();
    }
    if (!resolvedTarget && (homeId || !targetPath)) {
      const current = await this._collectHomes({ refresh: false });
      const matched = homeId
        ? current.find(h => h.homeId === homeId)
        : current.find(h => h.mode === 'default');
      if (matched?.path) resolvedTarget = realDirOrNull(matched.path) || matched.path;
    }
    if (!resolvedTarget) {
      resolvedTarget = realDirOrNull(this.defaultRealPath()) || this.defaultRealPath();
    }
    const dirExists = Boolean(realDirOrNull(resolvedTarget));
    const binary = this.resolveBinary();
    const configuredModel = dirExists ? readConfiguredModel(resolvedTarget) : null;
    const probe = dirExists ? await this._probePath(resolvedTarget, { force }) : null;
    const rawModels = Array.isArray(probe?.models) ? probe.models : [];
    const models = rawModels.slice();
    if (configuredModel && !models.some(m => m.id === configuredModel)) {
      models.unshift({
        id: configuredModel,
        name: configuredModel,
        description: '',
        isDefault: models.length === 0,
        reasoningEfforts: [],
        defaultReasoningEffort: null,
        source: 'codex:config.toml'
      });
    }
    const defaultItem = models.find(m => m.isDefault) || null;
    const defaultModel = defaultItem?.id || configuredModel || null;
    const authState = probe?.authState || (dirExists ? 'unknown' : 'unauthenticated');
    let modelStatus = 'empty';
    if (!binary) {
      modelStatus = 'binary-missing';
    } else if (!dirExists) {
      modelStatus = 'home-missing';
    } else if (rawModels.length > 0) {
      modelStatus = 'ready';
    } else if (configuredModel) {
      modelStatus = 'config-only';
    } else if (authState === 'unauthenticated' || authState === 'expired') {
      modelStatus = authState;
    }
    return {
      ok: true,
      models,
      liveCount: rawModels.length,
      configuredModel,
      defaultModel,
      modelStatus,
      authState,
      path: resolvedTarget,
      timestamp: this.now()
    };
  }
}

module.exports = {
  CodexBotHomeService,
  VALID_REASONING_EFFORTS,
  DEFAULT_CODEX_MODELS,
  normalizeCodexModelList,
  buildValidAlias,
  deriveShortTagFromPath,
  buildQuotaSummary,
  formatPlanLabel
};
