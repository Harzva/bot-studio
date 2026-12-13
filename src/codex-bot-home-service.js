'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { CodexAppServerClient } = require('./codex-app-server');
const { codexAppServerBinary } = require('./codex-app-server-runtime');
const { homeServerEnv } = require('./codex-home-servers');
const { filesystemIdentity, sameDevInoIdentity } = require('./fs-identity');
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

// Display hint only. Leave auth, quota, execution and login eligibility to
// their existing authorities. Never expose provider names, URLs or options.
// Only recognise a plain, unambiguous top-level choice and an explicit
// opt-out in its own table. Unknown TOML layouts keep normal account UI.
function usesIndependentProvider(raw) {
  if (raw.length > 1024*1024 || /"""|'{3}/.test(raw)) return false;
  let selected = '', table = '', matches = 0, own = false;
  for (const text of raw.split(/\r?\n/)) {
    const line = text.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      table = line.match(/^\[\s*model_providers\s*\.\s*([a-zA-Z0-9_-]+)\s*\]\s*(?:#.*)?$/)?.[1] || '-';
      if (table === selected && ++matches > 1) return false;
      continue;
    }
    if (!table) {
      if (/^profile\s*=/.test(line)) return false;
      if (!/^model_provider\s*=/.test(line)) continue;
      const value = line.match(/^model_provider\s*=\s*(["'])([a-zA-Z0-9_-]{1,100})\1\s*(?:#.*)?$/)?.[2];
      if (selected || !value || ['openai','openai_chatgpt_plan'].includes(value)) return false;
      selected = value;
    } else if (selected && table === selected && /^requires_openai_auth\s*=/.test(line)) {
      if (own || !/^requires_openai_auth\s*=\s*false\s*(?:#.*)?$/.test(line)) return false;
      own = true;
    }
  }
  return own && matches === 1;
}

function readDisplayConfig(homePath) {
  try {
    const raw = fs.readFileSync(path.join(homePath, 'config.toml'), 'utf8');
    const match = raw.match(/^\s*model\s*=\s*"([^"\r\n]+)"/m);
    return { configuredModel: match ? match[1] : null, independent: usesIndependentProvider(raw) };
  } catch (_) {
    return { configuredModel: null, independent: false };
  }
}

function hasAuthFile(homePath) {
  try {
    return fs.existsSync(path.join(homePath, 'auth.json'));
  } catch (_) {
    return false;
  }
}

function authFileStamp(homePath) {
  try {
    const stat = fs.statSync(path.join(homePath, 'auth.json'), { bigint: true });
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
  } catch (_) {
    return null;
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
    this.supersededProbes = new WeakSet();
    this.creationHome = null;
    this.inflightProbes = new Map();
    this.linkLocks = new Map();
    this.scanCache = null;
    this.activeLogin = null;
  }

  async _withLinkLock(targetKey, fn) {
    const prev = this.linkLocks.get(targetKey) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = prev.catch(() => {}).then(() => gate);
    this.linkLocks.set(targetKey, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.linkLocks.get(targetKey) === tail) {
        this.linkLocks.delete(targetKey);
      }
    }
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
      case 'link-auth':
        return this.linkExistingAuth(request);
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
    if (entry.homeIdentity && (entry.homeIdentity !== filesystemIdentity(this._homeStat(realPath)) ||
        entry.authStamp !== authFileStamp(realPath))) return null;
    return entry;
  }

  _homeStat(realPath) {
    try { return fs.statSync(realPath, { bigint: true }); }
    catch (_) { return null; }
  }

  _isProbeFresh(realPath) {
    const entry = this._cachedProbe(realPath);
    return Boolean(entry && !this.supersededProbes.has(entry) && this.now() - entry.observedAtMs <= this.probeTtlMs);
  }

  _decorateEntry({ key, mode, homeId, alias, label, shortTag, path: targetPath, rawPath, source, available, hasAuth, hasConfig, configuredModel, origin = null, authKind = null, isIsolated = false }) {
    const hint = hasConfig ? readDisplayConfig(targetPath) : null;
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
    const subscriptionQuota = available !== false && authState === 'authenticated' && cached?.subscriptionQuota
      ? { ...cached.subscriptionQuota, freshUntil: Date.parse(cached.subscriptionQuota.observedAt) + this.probeTtlMs }
      : null;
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
      origin: origin || null,
      authKind: authKind || null,
      isIsolated: Boolean(isIsolated),
      available: available !== false,
      hasAuth: Boolean(hasAuth),
      hasConfig: Boolean(hasConfig),
      configuredModel: hint?.configuredModel || configuredModel || null,
      externalModelProvider: available !== false && !isIsolated && authKind !== 'chatgpt-plan' && hint?.independent === true,
      probeStatus: cached ? 'ready' : 'pending',
      probedAt: cached?.observedAt || null,
      authState,
      accountReadVerified: cached?.accountReadVerified === true && cached.hasAuthDisk === hasAuth,
      accountType: cached?.accountType || null,
      email: cached?.email || null,
      planType: cached?.planType || null,
      planLabel: planLabel || null,
      quota,
      subscriptionQuota,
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
    const manager = typeof this.multiCodexHomes === 'function' ? this.multiCodexHomes() : this.multiCodexHomes;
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
      origin: null,
      authKind: null,
      isIsolated: this._isIsolatedPlanPath(defaultRaw, manager) || this._isIsolatedPlanPath(defaultResolved, manager),
      available: Boolean(defaultReal),
      hasAuth: defaultReal ? hasAuthFile(defaultReal) : false,
      hasConfig: defaultReal ? fs.existsSync(path.join(defaultReal, 'config.toml')) : false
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
      let authKind = row.authKind || null;
      let isIsolated = Boolean(
        row.origin === 'created' ||
        authKind === 'chatgpt-plan' ||
        this._isIsolatedPlanPath(rp, manager) ||
        this._isIsolatedPlanPath(row.path, manager)
      );
      if (!isIsolated && typeof manager?.describeHome === 'function') {
        try {
          const described = await manager.describeHome(row.id, row);
          if (described?.authKind && !authKind) authKind = described.authKind;
          if (described && (described.authKind === 'chatgpt-plan' || described.origin === 'created' || described.loginPending === true)) {
            isIsolated = true;
          }
        } catch (_) {
          isIsolated = true;
        }
      }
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
        origin: row.origin || null,
        authKind,
        isIsolated,
        available: row.available !== false,
        hasAuth: row.hasAuth === true || hasAuthFile(rp),
        hasConfig: row.hasConfig === true || fs.existsSync(path.join(rp, 'config.toml')),
        configuredModel: scanMatch?.model || null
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
        origin: row.origin || null,
        authKind: row.authKind || null,
        isIsolated: Boolean(
          row.origin === 'created' ||
          row.authKind === 'chatgpt-plan' ||
          this._isIsolatedPlanPath(rp, manager) ||
          this._isIsolatedPlanPath(row.path, manager)
        ),
        available: true,
        hasAuth: row.hasAuth === true || hasAuthFile(rp),
        hasConfig: fs.existsSync(path.join(rp, 'config.toml'))
      }));
    }

    // Only a native Home verified by the host can become the initial choice.
    // A scan, an isolated subscription, or a file on disk is not a login.
    const candidates = entries.filter(home =>
      home.available && !home.isIsolated && home.origin !== 'created' &&
      home.authKind !== 'chatgpt-plan' && home.authState === 'authenticated' &&
      home.accountReadVerified && home.accountType === 'chatgpt' && !home.login &&
      (home.mode === 'default' || (home.source === 'registered' && validId(home.homeId))) &&
      home.quota.state !== 'exhausted' && home.quota.ordinaryUsageAllowed !== false &&
      !(typeof home.quota.primaryRemainingPercent === 'number' && home.quota.primaryRemainingPercent <= 0) &&
      home.subscriptionQuota?.restricted !== true && this._isProbeFresh(home.path) &&
      !this.inflightProbes.has(home.path));
    const selected = candidates.find(home => home.mode === 'default') ||
      (candidates.length === 1 ? candidates[0] : null);
    this.creationHome = null;
    if (selected) {
      const record = this._cachedProbe(selected.path);
      if (record) {
        selected.creationDefaultUntil = record.observedAtMs + this.probeTtlMs;
        this.creationHome = { key: selected.key, path: selected.path, record };
      }
    }
    return entries;
  }

  // Do not start a network request or enumerate Homes from the executor picker.
  creationDefaultKey() {
    const home = this.creationHome;
    if (!home || this.inflightProbes.has(home.path) || this.activeLogin?.path === home.path ||
        (home.key === 'default' && this.defaultRealPath() !== home.path) ||
        this.now() >= home.record.observedAtMs + this.probeTtlMs ||
        this._cachedProbe(home.path) !== home.record) return null;
    return home.key;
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
    const homeIdentity = filesystemIdentity(this._homeStat(resolved));
    if (!force && this._isProbeFresh(resolved)) {
      return this.probeCache.get(resolved);
    }
    if (this.inflightProbes.has(resolved)) return this.inflightProbes.get(resolved);

    // Display metadata may survive a failed refresh. Never reuse it for
    // automatic selection until another successful account read.
    const previous = this.probeCache.get(resolved);
    if (previous) this.supersededProbes.add(previous);
    if (this.creationHome?.path === resolved) this.creationHome = null;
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
      let quotaObservedAt = null;
      let rateLimitsError = null;
      let accountReadError = null;
      let accountAuthStamp = null;
      let observedAuthStamp = null;
      let initialized = false;
      let accountReadCompleted = false;
      let transportFailed = false;
      let discoveredModels = [];
      try {
        await client.initialize();
        initialized = true;
        accountAuthStamp = authFileStamp(resolved);
        try {
          accountResult = await client.readAccount();
          accountReadCompleted = true;
        } catch (err) {
          accountReadError = err;
        }
        try {
          rateLimitsResult = await client.request('account/rateLimits/read', {});
          observedAuthStamp = authFileStamp(resolved);
          if (observedAuthStamp === accountAuthStamp) quotaObservedAt = new Date(this.now()).toISOString();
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
        transportFailed = true;
      } finally {
        await client.close().catch(() => {});
      }

      const observedAtMs = this.now();
      const observedAt = new Date(observedAtMs).toISOString();
      const authStamp = authFileStamp(resolved);
      const authChanged = accountAuthStamp !== authStamp;
      const account = accountResult?.account || null;
      const limitObj = rateLimitsResult?.rateLimits || rateLimitsResult?.rateLimitsByLimitId?.codex || null;
      const planType = account?.planType || limitObj?.planType || null;
      const planLabel = formatPlanLabel(planType);
      const normalized = rateLimitsResult && quotaObservedAt && observedAuthStamp === authStamp
        ? normalizeCodexQuota(rateLimitsResult, { observedAt: quotaObservedAt, scopeKey: resolved })
        : null;
      const quotaSummary = normalized ? summarizeQuota(normalized, { now: observedAtMs }) : { state: 'unknown' };
      const primaryBucket = normalized?.buckets?.find(b => b.limitId === 'codex' && b.id.endsWith(':primary')) || normalized?.buckets?.[0] || null;
      const secondaryBucket = normalized?.buckets?.find(b => b.limitId === 'codex' && b.id.endsWith(':secondary')) || normalized?.buckets?.[1] || null;
      const creditsObj = limitObj?.credits || null;
      const creditsBalance = creditsObj?.balance != null && Number.isFinite(Number(creditsObj.balance)) ? Number(creditsObj.balance) : null;

      const isAuthError = err => Boolean(err && (
        err.rpcCode === -32603 ||
        err.httpStatusCode === 401 ||
        /\b401\b|token_revoked|unauthorized|unauthenticated/i.test(String(err.message || ''))
      ));
      const probeFailed = transportFailed || !initialized ||
        (!accountReadCompleted && !isAuthError(accountReadError) && !isAuthError(rateLimitsError));

      let authState;
      if (probeFailed || authChanged) {
        authState = hasAuthDisk ? 'unknown' : 'unauthenticated';
      } else if (!account && !rateLimitsResult) {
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
        homeIdentity,
        authStamp,
        hasAuthDisk,
        authState,
        accountReadVerified: accountReadCompleted && !probeFailed && !authChanged,
        accountType: account?.type || null,
        email: account?.email || null,
        planType,
        planLabel,
        models: discoveredModels,
        subscriptionQuota: normalized?.status === 'known' ? {
          observedAt: normalized.observedAt,
          buckets: normalized.buckets.filter(bucket => bucket.limitId === 'codex'),
          restricted: normalized.restrictions.some(restriction => restriction.limitId === 'codex')
        } : null,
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
      if (!probeFailed && !authChanged) {
        this.probeCache.set(resolved, record);
      }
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

  async readQuota({ homeId, mode, identity, force = false } = {}) {
    const useDefault = mode === 'default' && !homeId;
    if (!useDefault && (mode !== 'bound' || !validId(homeId))) {
      throw fail('CODEX_HOME_INVALID', '请选择有效的 Codex 账号。');
    }
    const select = homes => homes.find(home => useDefault ? home.mode === 'default' : home.homeId === homeId);
    const before = select(await this._collectHomes());
    const stat = before?.available ? this._homeStat(before.path) : null;
    if (!stat?.isDirectory() || (identity && !sameDevInoIdentity(identity, stat))) {
      return { ok: true, account: { authState: 'missing' } };
    }
    const checked = await this._probePath(before.path, { force: force === true });
    const home = select(await this._collectHomes());
    if (!home?.available || home.path !== before.path ||
        filesystemIdentity(this._homeStat(home.path)) !== filesystemIdentity(stat)) {
      return { ok: true, account: { authState: 'missing' } };
    }
    const quota = home.subscriptionQuota;
    return { ok: true, account: {
      mode: home.mode,
      label: home.label,
      planLabel: home.planLabel,
      authState: home.authState,
      subscriptionQuota: quota && checked?.subscriptionQuota?.observedAt !== quota.observedAt
        ? { ...quota, freshUntil: 0 }
        : quota
    } };
  }

  async probeAndList({ path: targetPath, homeId, mode, force = true } = {}) {
    const current = await this._collectHomes({ refresh: false });
    let checked = null, checkedPath;
    if (homeId || mode === 'default' || targetPath) {
      const resolvedTarget = targetPath
        ? realDirOrNull(targetPath)
        : mode === 'default'
          ? current.find(h => h.mode === 'default')?.path
          : current.find(h => h.homeId === homeId)?.path;
      if (resolvedTarget) {
        checkedPath = resolvedTarget;
        checked = await this._probePath(resolvedTarget, { force });
      }
    } else {
      await this._probeMany(current.filter(h => h.available && (h.hasAuth || h.mode === 'default')).map(h => h.path), { force });
    }
    const homes = await this._collectHomes({ refresh: false });
    // A failed refresh can leave an older successful result in the display
    // cache. A routing decision requires evidence from this particular read.
    const accountReadVerified = checked?.accountReadVerified === true && this._cachedProbe(checkedPath) === checked;
    return { ok: true, homes, timestamp: this.now(), accountReadVerified };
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

  _isPathInside(rootDir, candidatePath) {
    if (!rootDir || !candidatePath) return false;
    const normRoot = realDirOrNull(rootDir) || path.resolve(String(rootDir));
    const normCandidate = realDirOrNull(candidatePath) || path.resolve(String(candidatePath));
    const rel = path.relative(normRoot, normCandidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  _isIsolatedPlanPath(candidatePath, manager) {
    if (!candidatePath) return false;
    const raw = path.resolve(String(candidatePath));
    const real = realDirOrNull(raw) || raw;
    const isolatedRe = /(?:^|[\\/])(?:\.chatgpt-plan|chatgpt-plan-homes)(?:[\\/]|$)/i;
    if (isolatedRe.test(raw) || isolatedRe.test(real)) return true;
    const managedRoot = manager?.bridge?.managedRoot;
    if (managedRoot && (this._isPathInside(managedRoot, raw) || this._isPathInside(managedRoot, real))) {
      return true;
    }
    const planDir = manager?.planHost?.directory;
    if (planDir && (this._isPathInside(planDir, raw) || this._isPathInside(planDir, real))) {
      return true;
    }
    return false;
  }

  async _isIsolatedHomeRecord({ rawPath, realPath, homeId, manager } = {}) {
    if (this._isIsolatedPlanPath(rawPath, manager) || this._isIsolatedPlanPath(realPath, manager)) {
      return true;
    }
    const registered = await this._safeRegisteredHomes();
    const normReal = realPath || (rawPath ? realDirOrNull(rawPath) : null);
    for (const row of registered) {
      if (!row) continue;
      const rowReal = row.path ? (realDirOrNull(row.path) || path.resolve(row.path)) : null;
      const matched = (homeId && row.id === homeId) || (normReal && rowReal && rowReal === normReal);
      if (!matched) continue;
      if (row.origin === 'created' || row.authKind === 'chatgpt-plan') return true;
      if (row.path && this._isIsolatedPlanPath(row.path, manager)) return true;
      if (typeof manager?.describeHome === 'function') {
        try {
          const described = await manager.describeHome(row.id, row);
          if (described && (described.authKind === 'chatgpt-plan' || described.origin === 'created' || described.loginPending === true)) {
            return true;
          }
        } catch (_) {
          return true;
        }
      }
    }
    return false;
  }

  async _assertNotIsolatedPlanTarget(opts) {
    if (await this._isIsolatedHomeRecord(opts)) {
      throw fail('CODEX_AUTH_LINK_ISOLATED_TARGET', '托管隔离的 ChatGPT Plan 目录禁止复用本地 auth.json');
    }
  }

  async linkAuthFromHome(opts = {}) {
    return this.linkExistingAuth(opts);
  }

  async linkExistingAuth({ mode, homeId, path: targetPath, sourceHomeId, sourcePath, pick = false } = {}) {
    const manager = typeof this.multiCodexHomes === 'function' ? this.multiCodexHomes() : this.multiCodexHomes;
    let resolvedTarget = null;

    if (targetPath !== undefined && targetPath !== null) {
      if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath.trim())) {
        throw fail('CODEX_HOME_INVALID', '目标 Codex Home 路径必须是有效的绝对路径');
      }
      const rawTarget = path.resolve(targetPath.trim());
      await this._assertNotIsolatedPlanTarget({ rawPath: rawTarget, realPath: realDirOrNull(rawTarget), homeId, manager });
      resolvedTarget = realDirOrNull(rawTarget);
      if (!resolvedTarget) {
        throw fail('CODEX_HOME_INVALID', '选择的 Codex Home 目录不存在或不可用');
      }
      await this._assertNotIsolatedPlanTarget({ rawPath: rawTarget, realPath: resolvedTarget, homeId, manager });
    } else if (mode === 'default') {
      const rawDefault = path.resolve(this.defaultRawPath());
      await this._assertNotIsolatedPlanTarget({ rawPath: rawDefault, realPath: realDirOrNull(rawDefault), homeId: null, manager });
      let existingStat = null;
      try { existingStat = fs.lstatSync(rawDefault); } catch (err) {
        if (!err || err.code !== 'ENOENT') throw fail('CODEX_HOME_INVALID', '默认 Codex Home 目录不可访问');
      }
      if (existingStat) {
        if (existingStat.isSymbolicLink() && !realDirOrNull(rawDefault)) {
          throw fail('CODEX_HOME_INVALID', '默认 Codex Home 软链接指向无效目录');
        }
        if (!existingStat.isSymbolicLink() && !existingStat.isDirectory()) {
          throw fail('CODEX_HOME_INVALID', '默认 Codex Home 路径不是目录');
        }
      } else {
        fs.mkdirSync(rawDefault, { recursive: true, mode: 0o700 });
      }
      resolvedTarget = realDirOrNull(rawDefault);
      if (!resolvedTarget) {
        throw fail('CODEX_HOME_INVALID', '默认 Codex Home 目录创建失败');
      }
      await this._assertNotIsolatedPlanTarget({ rawPath: rawDefault, realPath: resolvedTarget, homeId: null, manager });
    } else if (homeId) {
      let current = await this._collectHomes({ refresh: false });
      let matched = current.find(h => h.homeId === homeId);
      if (!matched) {
        current = await this._collectHomes({ refresh: true });
        matched = current.find(h => h.homeId === homeId);
      }
      if (!matched?.path) {
        throw fail('CODEX_HOME_INVALID', '找不到指定的 Codex Home');
      }
      const rawMatched = path.resolve(matched.path);
      await this._assertNotIsolatedPlanTarget({ rawPath: rawMatched, realPath: realDirOrNull(rawMatched), homeId, manager });
      resolvedTarget = realDirOrNull(rawMatched);
      if (!resolvedTarget) {
        throw fail('CODEX_HOME_INVALID', '指定的 Codex Home 目录不存在或不可用');
      }
      await this._assertNotIsolatedPlanTarget({ rawPath: rawMatched, realPath: resolvedTarget, homeId, manager });
    } else {
      throw fail('CODEX_HOME_INVALID', '请指定要关联登录凭据的目标 Codex Home');
    }

    return this._withLinkLock(resolvedTarget, async () => {
      const targetAuth = path.join(resolvedTarget, 'auth.json');

      const resolveAuthFromCandidate = candidate => {
        if (typeof candidate !== 'string' || !candidate.trim() || !path.isAbsolute(candidate.trim())) return null;
        const absCandidate = path.resolve(candidate.trim());
        let candidateAuth = null;
        let candidateDir = realDirOrNull(absCandidate);
        if (candidateDir) {
          if (candidateDir === resolvedTarget) {
            throw fail('CODEX_AUTH_SELF_LINK', '不能将 Codex Home 的 auth.json 关联到自身');
          }
          candidateAuth = path.join(candidateDir, 'auth.json');
        } else if (path.basename(absCandidate) === 'auth.json') {
          candidateAuth = absCandidate;
          candidateDir = realDirOrNull(path.dirname(absCandidate));
          if (candidateDir && candidateDir === resolvedTarget) {
            throw fail('CODEX_AUTH_SELF_LINK', '不能将 Codex Home 的 auth.json 关联到自身');
          }
        } else {
          return null;
        }
        if (!candidateAuth || !fs.existsSync(candidateAuth)) return null;
        let resolvedSourceAuth = null;
        try {
          resolvedSourceAuth = fs.realpathSync(candidateAuth);
          if (!fs.statSync(resolvedSourceAuth).isFile()) return null;
        } catch (_) {
          return null;
        }
        if (resolvedSourceAuth === targetAuth || path.dirname(resolvedSourceAuth) === resolvedTarget) {
          throw fail('CODEX_AUTH_SELF_LINK', '源 auth.json 不能指向目标目录自身');
        }
        return { realSrcDir: candidateDir, resolvedSourceAuth };
      };

      const isHealthySource = h => Boolean(
        h &&
        h.authState === 'authenticated' &&
        h.quota?.state !== 'exhausted' &&
        !(typeof h.quota?.primaryRemainingPercent === 'number' && h.quota.primaryRemainingPercent <= 0)
      );

      let resolvedSource = null;
      if (sourcePath !== undefined && sourcePath !== null && String(sourcePath).trim()) {
        resolvedSource = resolveAuthFromCandidate(String(sourcePath));
        if (!resolvedSource) {
          throw fail('CODEX_AUTH_SOURCE_MISSING', '指定的源目录中未找到有效的 auth.json');
        }
      } else if (sourceHomeId !== undefined && sourceHomeId !== null && String(sourceHomeId).trim()) {
        let current = await this._collectHomes({ refresh: false });
        let matched = current.find(h => h.homeId === sourceHomeId);
        if (!matched) {
          current = await this._collectHomes({ refresh: true });
          matched = current.find(h => h.homeId === sourceHomeId);
        }
        resolvedSource = matched?.path ? resolveAuthFromCandidate(matched.path) : null;
        if (!resolvedSource) {
          throw fail('CODEX_AUTH_SOURCE_MISSING', '指定的源 Codex Home 中未找到有效的 auth.json');
        }
      } else {
        let candidates = await this._collectHomes({ refresh: true });
        const eligible = [];
        for (const h of candidates) {
          if (!h || !h.path || h.isIsolated) continue;
          const rp = realDirOrNull(h.path);
          if (!rp || rp === resolvedTarget || !hasAuthFile(rp)) continue;
          if (await this._isIsolatedHomeRecord({ rawPath: h.path, realPath: rp, homeId: h.homeId, manager })) continue;
          eligible.push({ ...h, realPath: rp });
        }
        const hasCachedAuth = eligible.some(isHealthySource);
        if (!hasCachedAuth) {
          const unprobed = eligible.filter(h => h.authState === 'unknown').map(h => h.realPath);
          if (unprobed.length) {
            await this._probeMany(unprobed, { force: false }).catch(() => {});
            candidates = await this._collectHomes({ refresh: false });
            eligible.length = 0;
            for (const h of candidates) {
              if (!h || !h.path || h.isIsolated) continue;
              const rp = realDirOrNull(h.path);
              if (!rp || rp === resolvedTarget || !hasAuthFile(rp)) continue;
              if (await this._isIsolatedHomeRecord({ rawPath: h.path, realPath: rp, homeId: h.homeId, manager })) continue;
              eligible.push({ ...h, realPath: rp });
            }
          }
        }
        const healthy = eligible.filter(isHealthySource);
        healthy.sort((a, b) => {
          const aRem = typeof a.quota?.primaryRemainingPercent === 'number' ? a.quota.primaryRemainingPercent : -1;
          const bRem = typeof b.quota?.primaryRemainingPercent === 'number' ? b.quota.primaryRemainingPercent : -1;
          if (bRem !== aRem) return bRem - aRem;
          return (b.source === 'registered' ? 1 : 0) - (a.source === 'registered' ? 1 : 0);
        });
        for (const candidate of healthy) {
          const found = resolveAuthFromCandidate(candidate.realPath);
          if (found) {
            resolvedSource = found;
            break;
          }
        }
        if (!resolvedSource && pick === true && typeof this.pickDirectory === 'function') {
          const chosen = await this.pickDirectory();
          if (!chosen) return { ok: true, canceled: true };
          resolvedSource = resolveAuthFromCandidate(chosen);
        }
        if (!resolvedSource) {
          throw fail('CODEX_AUTH_SOURCE_MISSING', '未找到可用的已登录 Codex auth.json，请先登录或选择其他已登录目录');
        }
      }

      const { resolvedSourceAuth } = resolvedSource;
      let backupPath = null;
      let existingAuthStat = null;
      try { existingAuthStat = fs.lstatSync(targetAuth); } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (existingAuthStat) {
        if (existingAuthStat.isSymbolicLink()) {
          fs.unlinkSync(targetAuth);
        } else if (existingAuthStat.isFile()) {
          const bak = path.join(resolvedTarget, 'auth.json.bak');
          try {
            fs.lstatSync(bak);
            fs.unlinkSync(bak);
          } catch (err) {
            if (!err || err.code !== 'ENOENT') throw err;
          }
          fs.renameSync(targetAuth, bak);
          fs.chmodSync(bak, 0o600);
          backupPath = bak;
        } else {
          throw fail('CODEX_HOME_INVALID', '目标 auth.json 路径不是有效文件');
        }
      }

      let symlinked = false;
      try {
        fs.symlinkSync(resolvedSourceAuth, targetAuth);
        symlinked = true;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EXDEV')) {
          const tmpFile = path.join(resolvedTarget, `.auth.json.tmp.${process.pid}.${Date.now()}`);
          try {
            fs.writeFileSync(tmpFile, fs.readFileSync(resolvedSourceAuth), { mode: 0o600 });
            fs.chmodSync(tmpFile, 0o600);
            fs.renameSync(tmpFile, targetAuth);
            symlinked = false;
          } catch (copyErr) {
            try { fs.unlinkSync(tmpFile); } catch (_) {}
            if (backupPath && !fs.existsSync(targetAuth)) {
              try { fs.renameSync(backupPath, targetAuth); } catch (_) {}
            }
            throw copyErr;
          }
        } else {
          if (backupPath && !fs.existsSync(targetAuth)) {
            try { fs.renameSync(backupPath, targetAuth); } catch (_) {}
          }
          throw err;
        }
      }

      this.probeCache.delete(resolvedTarget);
      if (this.inflightProbes.has(resolvedTarget)) {
        await this.inflightProbes.get(resolvedTarget).catch(() => {});
      }
      const probe = await this._probePath(resolvedTarget, { force: true }).catch(() => null);
      if (this.activeLogin && this.activeLogin.path === resolvedTarget && probe?.authState === 'authenticated') {
        await this._disposeActiveLogin(this.activeLogin);
      }
      this.scanCache = null;
      const list = await this.listHomes({ refresh: false, probe: false });
      try { this.onChanged(); } catch (_) {}
      return {
        ...list,
        ok: true,
        linkedFrom: resolvedSourceAuth,
        targetPath: resolvedTarget,
        symlinked,
        authState: probe?.authState || (hasAuthFile(resolvedTarget) ? 'unknown' : 'unauthenticated')
      };
    });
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
    const configuredModel = dirExists ? readDisplayConfig(resolvedTarget).configuredModel : null;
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
