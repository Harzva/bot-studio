'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VALID_MODES = new Set(['auto', 'fixed']);
const planProvider = require('./chatgpt-plan-provider');

function isCodexBot(bot) {
  return bot?.executorBinding?.executorId === 'agent:codex' || bot?.agent?.id === 'codex';
}

function accountFallbackEligible(bot) {
  const b = bot?.executorBinding;
  return !planProvider.isPlanBot(bot) && !!bot?.id && !bot.workspaceBinding &&
    (!bot.executionLocation || bot.executionLocation === 'local') &&
    b?.executorId === 'agent:codex' && b.transport === 'appserver' &&
    b.codexHomeMode === 'default' && !b.codexHomeId && !b.codexHomeIdentity &&
    Number.isSafeInteger(b.generation) && Number.isSafeInteger(b.revision) &&
    planProvider.validModel(b.model) && (!bot.agent?.model || bot.agent.model === b.model) &&
    bot.routingPolicy?.modelMode !== 'auto';
}

// Old Auto policies, clones and fleet repair could all persist true. Only a
// separate owner selection tied to this exact Bot, binding and model is a grant.
function codexAccountGrant(bot, raw = bot?.routingPolicy) {
  const grant = raw?.codexAccountGrant;
  if (raw?.allowAccountFallback !== true || raw.fallbackEnabled === false || raw.modelMode === 'auto' ||
      !accountFallbackEligible(bot) || grant?.schema !== 1 || grant.botId !== bot.id ||
      grant.generation !== bot.executorBinding.generation || grant.revision !== bot.executorBinding.revision ||
      grant.model !== bot.executorBinding.model || !/^[a-f0-9]{12}$/.test(grant.homeId) ||
      !/^\d+:\d+$/.test(grant.homeIdentity) || !/^[a-f0-9]{64}$/.test(grant.accountDigest)) return null;
  return grant;
}

function verifiedFallbackHome(home, model) {
  return home?.source === 'registered' && home.mode === 'bound' && /^[a-f0-9]{12}$/.test(home.homeId) &&
    home.isIsolated === false && home.authKind === 'native-codex' && home.origin !== 'created' &&
    home.available === true && home.hasAuth === true && home.probeStatus === 'ready' &&
    home.accountReadVerified === true && home.authState === 'authenticated' && home.accountType === 'chatgpt' &&
    typeof home.email === 'string' && !!home.email && !home.login &&
    ['available', 'low'].includes(home.quota?.state) && home.quota.ordinaryUsageAllowed !== false &&
    !(typeof home.quota.primaryRemainingPercent === 'number' && home.quota.primaryRemainingPercent <= 0) &&
    Array.isArray(home.models) && home.models.some(m => m.id === model && m.source === 'codex:model/list');
}

function normalizeRoutingPolicy(rawPolicy, bot = null) {
  if (planProvider.isPlanBot(bot)) return Object.freeze({ ...planProvider.fixedRouting(), allowedProviderIds: Object.freeze([]) });
  const raw = rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy)
    ? rawPolicy
    : (bot && bot.routingPolicy && typeof bot.routingPolicy === 'object' && !Array.isArray(bot.routingPolicy) ? bot.routingPolicy : {});
  const botModel = String((bot && (bot.executorBinding?.model || bot.model)) || '').trim().toLowerCase();
  const harnessMode = VALID_MODES.has(raw.harnessMode) ? raw.harnessMode : 'fixed';
  const modelMode = VALID_MODES.has(raw.modelMode)
    ? raw.modelMode
    : (botModel === 'auto' ? 'auto' : 'fixed');
  const fallbackEnabled = raw.fallbackEnabled !== false;
  const grant = codexAccountGrant(bot, raw);
  const allowAccountFallback = !!grant;
  const allowedProviderIds = Array.isArray(raw.allowedProviderIds)
    ? Object.freeze([...new Set(raw.allowedProviderIds.map(v => String(v == null ? '' : v).trim()).filter(Boolean))])
    : Object.freeze([]);
  return Object.freeze({
    schema: 1,
    harnessMode,
    modelMode,
    fallbackEnabled,
    allowAccountFallback,
    ...(grant ? { accountFallbackHomeId: grant.homeId } : {}),
    allowedProviderIds
  });
}

function isDualAuto(bot) {
  const policy = normalizeRoutingPolicy(null, bot);
  return policy.harnessMode === 'auto' && policy.modelMode === 'auto';
}

function isAutoModel(bot) {
  if (!bot || planProvider.isPlanBot(bot)) return false;
  const policy = normalizeRoutingPolicy(null, bot);
  if (policy.modelMode === 'auto') return true;
  const m = String(bot.executorBinding?.model || bot.agent?.model || bot.model || '').trim().toLowerCase();
  return m === 'auto';
}

function diagnoseRouteError(errOrText) {
  const code = typeof errOrText === 'object' && errOrText ? String(errOrText.code || '') : '';
  const nativeCode = typeof errOrText === 'object' && errOrText && errOrText.nativeError
    ? String(errOrText.nativeError.code || '')
    : '';
  const httpStatus = typeof errOrText === 'object' && errOrText
    ? Number(errOrText.httpStatus || errOrText.status || errOrText.nativeError?.httpStatusCode || 0)
    : 0;
  const text = typeof errOrText === 'string'
    ? errOrText
    : String((errOrText && (errOrText.message || errOrText.error || '')) || '');
  const combined = `${code} ${nativeCode} ${httpStatus || ''} ${text}`;

  if (code === 'ABORTED' || /\bABORTED\b|已取消|执行已取消|已停止/.test(combined)) {
    return Object.freeze({
      category: 'aborted',
      code: code || 'ABORTED',
      badgeZh: '用户已取消',
      badgeEn: 'Canceled',
      reasonZh: '本轮对话已被主动停止',
      reasonEn: 'This turn was stopped by the user',
      recoverablePreEffect: false
    });
  }

  if (
    httpStatus === 401 || httpStatus === 403 ||
    nativeCode === 'unauthorized' ||
    /HTTP\s*40[13]\b|\b401\s+Unauthorized\b|Missing bearer|未登录|登录已失效|授权已失效|授权未被服务接受|Invalid API[-_ ]?key|invalid_api_key|authentication_error|credential rejected/i.test(combined)
  ) {
    return Object.freeze({
      category: 'auth_401',
      code: code || 'AUTH_UNAUTHORIZED',
      badgeZh: '未登录 / 授权失效 (401)',
      badgeEn: 'Signed out / Auth expired (401)',
      reasonZh: '当前执行器账号未登录或登录令牌已过期（并非额度耗尽）',
      reasonEn: 'Account is not signed in or its session token expired (not out of quota)',
      recoverablePreEffect: true
    });
  }

  if (
    httpStatus === 402 || httpStatus === 429 ||
    ['usageLimitExceeded', 'sessionBudgetExceeded', 'rateLimitExceeded', 'insufficient_quota'].includes(nativeCode) ||
    /HTTP\s*429\b|HTTP\s*402\b|额度已用尽|额度不足|余额不足|达到使用限制|触发限流|Too Many Requests|usageLimitExceeded|sessionBudgetExceeded|rateLimitExceeded|insufficient_quota|Insufficient Balance/i.test(combined)
  ) {
    return Object.freeze({
      category: 'quota_429',
      code: code || 'QUOTA_OR_RATE_LIMIT',
      badgeZh: '额度耗尽 / 触发限流 (429)',
      badgeEn: 'Quota exhausted / Rate limited (429)',
      reasonZh: '当前账号或订阅配额已用完，或短时请求触发限流冷却',
      reasonEn: 'Subscription/API quota is exhausted or temporarily rate-limited',
      recoverablePreEffect: true
    });
  }

  if (
    code === 'NO_KEY' ||
    /未配置\s*API\s*Key|尚未配置模型凭据|未配置模型凭据|请先配置此 Bot 使用的 API 连接/i.test(combined)
  ) {
    return Object.freeze({
      category: 'no_api_key',
      code: code || 'NO_KEY',
      badgeZh: '未配置 API Key',
      badgeEn: 'Missing API key',
      reasonZh: '当前模型服务尚未填写有效的 API Key',
      reasonEn: 'No API key is configured for this provider',
      recoverablePreEffect: true
    });
  }

  if (
    code === 'BOT_EXECUTOR_UNAVAILABLE' ||
    code === 'CODEX_RUNTIME_UNAVAILABLE' ||
    /未检测到这个执行器|未检测到执行器程序|未检测到 Codex|执行器已不可用|ENOENT/i.test(combined)
  ) {
    return Object.freeze({
      category: 'binary_missing',
      code: code || 'BOT_EXECUTOR_UNAVAILABLE',
      badgeZh: '执行器程序未安装',
      badgeEn: 'Executor not installed',
      reasonZh: '本机未安装或找不到该异构智能体的命令行/服务程序',
      reasonEn: 'The local CLI/App Server binary for this agent is not installed',
      recoverablePreEffect: true
    });
  }

  if (
    code === 'EXECUTOR_OUTCOME_UNKNOWN' ||
    /上一轮执行结果未知|上次执行结果未知/.test(combined)
  ) {
    return Object.freeze({
      category: 'outcome_unknown',
      code: 'EXECUTOR_OUTCOME_UNKNOWN',
      badgeZh: '上轮异常待解锁',
      badgeEn: 'Prior run unverified',
      reasonZh: '上一轮启动异常留下了待核查状态，阻断了新消息发送',
      reasonEn: 'A prior failed launch left an unverified state blocking new turns',
      recoverablePreEffect: true
    });
  }

  if (
    httpStatus >= 500 ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|socket hang up|fetch failed|网络|超时|HTTP\s*50\d\b|BOT_API_UNAVAILABLE/i.test(combined)
  ) {
    return Object.freeze({
      category: 'network_timeout',
      code: code || 'UPSTREAM_UNAVAILABLE',
      badgeZh: '连接异常 / 服务超时',
      badgeEn: 'Connection / Timeout error',
      reasonZh: '上游网关或模型接口暂时无法连接或响应超时',
      reasonEn: 'Upstream gateway or model endpoint is unreachable or timed out',
      recoverablePreEffect: true
    });
  }

  if (
    ['CODEX_TURN_FAILED', 'CODEX_HOME_REQUIRED', 'CODEX_HOME_UNAVAILABLE', 'CODEX_HOME_CHANGED', 'AGENT_ERROR'].includes(code) ||
    /CODEX_TURN_FAILED|智能体退出|调用失败/.test(combined)
  ) {
    return Object.freeze({
      category: 'executor_failed',
      code: code || 'EXECUTOR_FAILED',
      badgeZh: '执行器运行报错',
      badgeEn: 'Executor failed',
      reasonZh: '当前执行器启动或调用异常，未完成本轮回复',
      reasonEn: 'The current executor failed before completing the reply',
      recoverablePreEffect: true
    });
  }

  return Object.freeze({
    category: 'other_error',
    code: code || 'ERROR',
    badgeZh: '调用异常',
    badgeEn: 'Execution error',
    reasonZh: text ? text.slice(0, 120) : '调用未成功完成',
    reasonEn: text ? text.slice(0, 120) : 'Execution did not succeed',
    recoverablePreEffect: false
  });
}

function readCustomProvidersSafe(userDataDir) {
  if (!userDataDir || typeof userDataDir !== 'string') return [];
  try {
    const file = path.join(userDataDir, 'openbot-custom-providers-v1.json');
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed?.providers) ? parsed.providers : [];
  } catch (_) {
    return [];
  }
}

function isLocalTrustedGatewayUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch (_) {
    return false;
  }
}

function discoverSmartApiRoutes({ bot, config, userDataDir } = {}) {
  if (planProvider.isPlanBot(bot)) return [];
  const routes = [];
  const seen = new Set();
  const pushRoute = (route) => {
    if (!route || !route.baseUrl || !route.model) return;
    const key = `${route.baseUrl}|${route.model}|${route.apiKey || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    routes.push(Object.freeze(route));
  };

  // 1. Check Omini / Magpie smart router in openbot-custom-providers-v1.json or config profiles
  const customProviders = readCustomProvidersSafe(userDataDir);
  for (const cp of customProviders) {
    if (!cp || typeof cp.baseUrl !== 'string' || !isLocalTrustedGatewayUrl(cp.baseUrl)) continue;
    const models = Array.isArray(cp.models) ? cp.models : [];
    const hasOminiAuto = models.some(m => m && m.id === 'group/omini-auto');
    const hasSmartSplit = models.some(m => m && m.id === 'group/smart-split');
    const smartModel = hasOminiAuto ? 'group/omini-auto' : (hasSmartSplit ? 'group/smart-split' : '');
    if (smartModel) {
      pushRoute({
        id: 'omini-gateway',
        tier: 'omini',
        harness: 'dsh',
        providerId: cp.id || 'magpie',
        providerLabel: 'Omini 智能路由 (Magpie)',
        baseUrl: cp.baseUrl.replace(/\/+$/, ''),
        apiKey: String(cp.apiKey || 'magpie'),
        model: smartModel,
        guaranteedBackstop: false
      });
    }
  }

  // 2. Check named profiles in config.json
  const profiles = [];
  if (config && typeof config.view === 'function') {
    try {
      const view = config.view();
      for (const p of (view.profiles || [])) {
        if (!p || !p.id) continue;
        try {
          const eff = config.effective(p.id);
          if (eff && eff.apiKey && eff.baseUrl) {
            profiles.push({
              id: p.id,
              name: p.name || p.id,
              baseUrl: eff.baseUrl.replace(/\/+$/, ''),
              apiKey: eff.apiKey,
              model: eff.model || p.model || ''
            });
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  // Also check if any Magpie profile in config.json provides Omini routing
  for (const p of profiles) {
    if (isLocalTrustedGatewayUrl(p.baseUrl) && /^magpie/i.test(p.id)) {
      pushRoute({
        id: `omini-profile:${p.id}`,
        tier: 'omini',
        harness: 'dsh',
        providerId: p.id,
        providerLabel: 'Omini 智能路由',
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        model: 'group/omini-auto',
        guaranteedBackstop: false
      });
    }
  }

  // 3. Official DeepSeek DSH Guaranteed Backstop (100% Core Reliable Fallback!)
  for (const p of profiles) {
    const isDeepSeek = /api\.deepseek\.com/i.test(p.baseUrl) || p.id === 'deepseek';
    if (!isDeepSeek) continue;
    const model = (p.model && p.model !== 'auto' && p.model !== 'custom') ? p.model : 'deepseek-flash';
    pushRoute({
      id: `dsh-core:${p.id}`,
      tier: 'dsh-core',
      harness: 'dsh',
      providerId: p.id,
      providerLabel: `DSH · ${p.name || 'DeepSeek'}`,
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      model,
      guaranteedBackstop: true
    });
  }

  // 4. Named API profiles before default effective so named profiles retain providerId
  for (const p of profiles) {
    const model = (p.model && p.model !== 'auto' && p.model !== 'custom') ? p.model : '';
    if (!model) continue;
    pushRoute({
      id: `api-profile:${p.id}`,
      tier: 'api-secondary',
      harness: 'dsh',
      providerId: p.id,
      providerLabel: `DSH · ${p.name}`,
      baseUrl: p.baseUrl,
      apiKey: p.apiKey,
      model,
      guaranteedBackstop: false
    });
  }

  // 5. Default effective config if not already added
  if (config && typeof config.effective === 'function') {
    try {
      const eff = config.effective(bot?.providerId);
      if (eff && eff.apiKey && eff.baseUrl) {
        const isDeepSeek = /api\.deepseek\.com/i.test(eff.baseUrl);
        const rawModel = (eff.model && eff.model !== 'auto' && eff.model !== 'custom') ? eff.model : '';
        const model = rawModel || (isDeepSeek ? 'deepseek-flash' : '');
        if (model) {
          pushRoute({
            id: `dsh-effective:${eff.profileId || 'default'}`,
            tier: isDeepSeek ? 'dsh-core' : 'api-secondary',
            harness: 'dsh',
            providerId: eff.profileId || '',
            providerLabel: isDeepSeek ? 'DSH · DeepSeek' : `DSH · ${eff.profileId || '默认模型连接'}`,
            baseUrl: eff.baseUrl.replace(/\/+$/, ''),
            apiKey: eff.apiKey,
            model,
            guaranteedBackstop: isDeepSeek
          });
        }
      }
    } catch (_) {}
  }

  // Order: If DSH guaranteed backstop is requested explicitly, caller can filter;
  // for Auto model routing: Omini first -> DSH DeepSeek Core -> Secondary API profiles.
  const tierRank = { omini: 1, 'dsh-core': 2, 'api-secondary': 3 };
  routes.sort((a, b) => (tierRank[a.tier] || 9) - (tierRank[b.tier] || 9));
  const policy = normalizeRoutingPolicy(null, bot);
  if (policy.allowedProviderIds.length > 0) {
    const allowed = new Set(policy.allowedProviderIds);
    return routes.filter(r => r.providerId && allowed.has(r.providerId));
  }
  return routes;
}

const TOOL_INTENT_RE = /(修改|编辑|写入|创建|删除|运行|测试|执行|安装|构建|编译|提交|修复|重构|部署|排查|执行命令|脚本|\b(?:run|edit|write|create|delete|test|build|fix|install|commit|git|shell|bash|refactor|deploy|exec|npm|node|pytest|cargo)\b)/i;

function classifyTurnCapabilityNeed({ bot, taskText, computerUse } = {}) {
  if (computerUse === true || (typeof computerUse === 'string' && computerUse.trim())) {
    return 'tool-execution';
  }
  const hasExecutionCapability = Boolean(bot?.workspaceBinding) || Boolean(bot?.agent?.id) || bot?.toolsEnabled === true;
  if (!hasExecutionCapability) return 'chat-only';
  const text = String(taskText || '').trim();
  if (!text) return 'chat-only';
  return TOOL_INTENT_RE.test(text) ? 'tool-execution' : 'chat-only';
}

function evaluateChatFailoverDecision({
  bot,
  error,
  diag,
  aborted = false,
  streamedText = '',
  executorStatus,
  steering = false,
  computerUse = false,
  taskText = ''
} = {}) {
  const resolvedDiag = diag || diagnoseRouteError(error);
  const policy = normalizeRoutingPolicy(null, bot);
  const capabilityNeed = classifyTurnCapabilityNeed({ bot, taskText, computerUse });

  let reason = 'eligible';
  if (aborted) reason = 'aborted';
  else if (steering) reason = 'steering';
  else if (computerUse) reason = 'computer-use';
  else if (streamedText) reason = 'already-streamed';
  else if (error?.code === 'AGENT_CLEANUP_FAILED') reason = 'cleanup-failed';
  else if (policy.fallbackEnabled === false) reason = 'fallback-disabled';
  else if (executorStatus !== undefined && executorStatus !== 'idle') reason = 'executor-not-idle';
  else if (!resolvedDiag.recoverablePreEffect) reason = 'not-recoverable-pre-effect';
  else if (isCodexBot(bot)) reason = 'codex-provider-pinned';

  return Object.freeze({
    eligible: reason === 'eligible',
    reason,
    diag: resolvedDiag,
    policy,
    capabilityNeed
  });
}

function buildRouteFallbackReceipt({
  fromExecutor,
  diag,
  route,
  capabilityStatus,
  completionStatus,
  degradedTextOnly = false,
  at = Date.now()
} = {}) {
  const receipt = {
    schema: 1,
    fromExecutor: fromExecutor || 'unknown',
    reasonCode: diag?.category || 'other_error',
    reasonBadge: diag?.badgeZh || '调用异常',
    toHarness: 'dsh',
    toProvider: route?.providerLabel || '',
    toProviderId: route?.providerId || '',
    toModel: route?.model || '',
    tier: route?.tier || 'dsh-core',
    at
  };
  if (degradedTextOnly) {
    receipt.degradedTextOnly = true;
    receipt.capabilityStatus = capabilityStatus || 'advisory-unexecuted';
    receipt.completionStatus = completionStatus || 'unexecuted';
  } else if (capabilityStatus) {
    receipt.capabilityStatus = capabilityStatus;
    if (completionStatus) receipt.completionStatus = completionStatus;
  }
  return receipt;
}

async function runSmartRouteFailoverLoop({
  candidates,
  skipEndpoint = null,
  signal,
  primaryError = null,
  throwOnAbort = true,
  attemptRoute
} = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length || typeof attemptRoute !== 'function') throw primaryError;
  let lastErr = primaryError;
  for (const route of list) {
    if (!route) continue;
    if (skipEndpoint && route.baseUrl === skipEndpoint.baseUrl && route.model === skipEndpoint.model) {
      continue;
    }
    if (signal?.aborted) {
      if (throwOnAbort) throw Object.assign(new Error('执行已取消'), { code: 'ABORTED' });
      break;
    }
    try {
      const result = await attemptRoute(route);
      if (result !== undefined && result !== null) {
        return { result, route };
      }
    } catch (err) {
      if (err?.code === 'ABORTED' || err?.code === 'SETTINGS_CHANGED') throw err;
      lastErr = err;
    }
  }
  throw lastErr || primaryError;
}

function pickHealthyCodexHomes(homes, { excludePaths = [], excludeHomeIds = [], allowDefaultIfHealthy = true } = {}) {
  const excludedPathSet = new Set((excludePaths || []).filter(Boolean));
  const excludedIdSet = new Set((excludeHomeIds || []).filter(Boolean));
  const list = Array.isArray(homes) ? homes : [];

  const candidates = list.filter((item) => {
    if (!item || item.available === false) return false;
    if (!allowDefaultIfHealthy && item.mode === 'default') return false;
    if (item.path && excludedPathSet.has(item.path)) return false;
    if (item.homeId && excludedIdSet.has(item.homeId)) return false;
    if (['unauthenticated', 'expired', 'missing'].includes(item.authState)) return false;
    const qState = item.quota?.state;
    if (['unauthenticated', 'expired', 'exhausted'].includes(qState)) return false;
    if (typeof item.quota?.primaryRemainingPercent === 'number' && item.quota.primaryRemainingPercent <= 0) return false;
    if (item.authState === 'authenticated') return true;
    return item.hasAuth === true && item.probeStatus === 'pending';
  });

  const planWeight = { promax: 5, pro: 4, team: 4, enterprise: 4, business: 4, plus: 3, prolite: 3, go: 2, free: 1 };
  candidates.sort((a, b) => {
    const aAuth = a.authState === 'authenticated' ? 1 : 0;
    const bAuth = b.authState === 'authenticated' ? 1 : 0;
    if (aAuth !== bAuth) return bAuth - aAuth;

    const aAvail = a.quota?.state === 'available' ? 2 : (a.quota?.state === 'low' ? 1 : 0);
    const bAvail = b.quota?.state === 'available' ? 2 : (b.quota?.state === 'low' ? 1 : 0);
    if (aAvail !== bAvail) return bAvail - aAvail;

    const aRem = typeof a.quota?.primaryRemainingPercent === 'number' ? a.quota.primaryRemainingPercent : -1;
    const bRem = typeof b.quota?.primaryRemainingPercent === 'number' ? b.quota.primaryRemainingPercent : -1;
    // Prefer accounts with healthy headroom (>=20%) first, then plan tier, then remaining %
    const aHealthy = aRem >= 20 ? 1 : 0;
    const bHealthy = bRem >= 20 ? 1 : 0;
    if (aHealthy !== bHealthy) return bHealthy - aHealthy;

    const aPlan = planWeight[String(a.planType || '').toLowerCase()] || 0;
    const bPlan = planWeight[String(b.planType || '').toLowerCase()] || 0;
    if (aPlan !== bPlan) return bPlan - aPlan;

    if (aRem !== bRem) return bRem - aRem;
    const aReg = a.source === 'registered' ? 1 : 0;
    const bReg = b.source === 'registered' ? 1 : 0;
    return bReg - aReg;
  });

  return candidates;
}

function buildRouteSuggestions({ bot, error, codexHomes = [], apiRoutes = [] } = {}) {
  const diagnosis = diagnoseRouteError(error);
  const suggestions = [];
  const executorId = bot?.executorBinding?.executorId || (bot?.agent?.id ? 'agent:' + bot.agent.id : (bot?.harness || 'dsh'));
  const dshCore = apiRoutes.find(r => r.tier === 'dsh-core') || apiRoutes[0] || null;
  const ominiRoute = apiRoutes.find(r => r.tier === 'omini') || null;
  const currentHomeId = bot?.executorBinding?.codexHomeId || null;
  const healthyHomes = pickHealthyCodexHomes(codexHomes, {
    excludeHomeIds: currentHomeId ? [currentHomeId] : [],
    allowDefaultIfHealthy: Boolean(currentHomeId)
  });
  const bestCodexHome = healthyHomes[0] || null;

  if (!isDualAuto(bot)) {
    suggestions.push({
      id: 'enable_dual_auto',
      kind: 'dual-auto',
      recommended: true,
      labelZh: '⚡ 开启双 Auto 智能路由并重试（推荐）',
      labelEn: '⚡ Enable Dual-Auto smart routing & retry',
      detailZh: ominiRoute
        ? `Harness 与模型均自动择优（Omini ${ominiRoute.model} + DSH 保底）`
        : 'Harness 与模型均自动择优，DSH 核心保底必达'
    });
  }

  if (executorId === 'agent:codex' && bestCodexHome) {
    const tag = bestCodexHome.shortTag || bestCodexHome.label || bestCodexHome.alias || '可用账号';
    const quota = bestCodexHome.shortQuotaText ? ` · ${bestCodexHome.shortQuotaText}` : '';
    suggestions.push({
      id: 'switch_healthy_codex_home',
      kind: 'codex-home',
      homeKey: bestCodexHome.key,
      homeId: bestCodexHome.homeId || null,
      homePath: bestCodexHome.path || null,
      homeLabel: tag,
      labelZh: `🔄 切换至已登录 Codex (${tag}${quota}) 并重试`,
      labelEn: `🔄 Switch to signed-in Codex (${tag}) & retry`,
      detailZh: `保留 Codex 执行器，绑定健康账号 ${tag}`
    });
  }

  if (dshCore && executorId !== 'dsh') {
    suggestions.push({
      id: 'switch_dsh_core',
      kind: 'dsh-backstop',
      providerId: dshCore.providerId,
      model: dshCore.model,
      labelZh: `⚡ 切换至 DSH 核心通道 (${dshCore.model}) 并重试`,
      labelEn: `⚡ Switch to DSH core (${dshCore.model}) & retry`,
      detailZh: 'DSH 核心执行器 + 已验证模型连接，稳定顺畅'
    });
  }

  suggestions.push({
    id: 'clone_role_dsh',
    kind: 'clone-role',
    targetExecutorId: 'dsh',
    targetModel: 'auto',
    labelZh: '🧬 复制此角色（换 DSH / Auto 身体）',
    labelEn: '🧬 Clone role onto DSH / Auto body',
    detailZh: '完整保留角色人设、技能与快捷方式，生成独立 DSH 分身'
  });

  return {
    diagnosis,
    suggestions
  };
}

function computeBlueprintDigest({ persona = '', skills = [] } = {}) {
  const normSkills = Array.isArray(skills)
    ? skills.map(s => (typeof s === 'string' ? s : String(s?.name || s?.id || ''))).filter(Boolean)
    : [];
  const payload = JSON.stringify({
    persona: String(persona || '').trim(),
    skills: normSkills
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function normalizeBlueprintSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sourceKind = ['market', 'clone'].includes(raw.sourceKind) ? raw.sourceKind : '';
  const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId.trim().slice(0, 140) : '';
  if (!sourceKind || !sourceId) return null;
  const sourceName = typeof raw.sourceName === 'string' ? raw.sourceName.trim().slice(0, 80) : '';
  const persona = typeof raw.persona === 'string' ? raw.persona.slice(0, 8000) : '';
  const skills = Array.isArray(raw.skills)
    ? raw.skills.slice(0, 50).map(s => (typeof s === 'string' ? s.slice(0, 120) : String(s?.name || '').slice(0, 120))).filter(Boolean)
    : [];
  const digest = typeof raw.digest === 'string' && /^[a-f0-9]{8,64}$/i.test(raw.digest)
    ? raw.digest.toLowerCase()
    : computeBlueprintDigest({ persona, skills });
  const dismissedDigest = typeof raw.dismissedDigest === 'string' && /^[a-f0-9]{8,64}$/i.test(raw.dismissedDigest)
    ? raw.dismissedDigest.toLowerCase()
    : undefined;
  return {
    sourceKind,
    sourceId,
    sourceName,
    persona,
    skills,
    digest,
    ...(dismissedDigest ? { dismissedDigest } : {})
  };
}

function buildRoleCloneDraft(sourceBot, {
  name,
  persona,
  color,
  executorId = 'dsh',
  model = 'auto',
  harnessMode,
  modelMode
} = {}) {
  if (!sourceBot || typeof sourceBot !== 'object') {
    throw Object.assign(new Error('缺少要复制的原角色 Bot'), { code: 'CLONE_SOURCE_REQUIRED' });
  }
  const suffixMap = {
    auto: 'Auto',
    dsh: 'DSH',
    pi: 'Pi',
    legacy: 'Classic',
    'agent:codex': 'Codex',
    'agent:claude': 'Claude',
    'agent:kimi': 'Kimi',
    'agent:gemini': 'Gemini',
    'agent:qwen': 'Qwen',
    'agent:opencode': 'OpenCode',
    'agent:agy': 'Agy',
    'agent:grok': 'Grok'
  };
  const resolvedHarnessMode = harnessMode || (executorId === 'auto' ? 'auto' : 'fixed');
  const effectiveExecutorId = executorId === 'auto' ? 'dsh' : executorId;
  const resolvedModelMode = modelMode || ((!model || model === 'auto') ? 'auto' : 'fixed');
  const badge = resolvedHarnessMode === 'auto' && resolvedModelMode === 'auto'
    ? 'Auto'
    : (suffixMap[executorId] || String(executorId).replace(/^agent:/, ''));
  const rawBaseName = String(sourceBot.name || 'Bot').replace(/\s*[·\-]\s*(DSH|Codex|Auto|Claude|Kimi|Gemini|OpenCode|Pi|Agy|Grok)$/i, '').trim();
  const finalName = (typeof name === 'string' && name.trim()
    ? name.trim()
    : `${rawBaseName} · ${badge}`).slice(0, 40);
  const chosenPersona = typeof persona === 'string' ? persona : String(sourceBot.persona || '');
  const chosenColor = typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color)
    ? color
    : (/^#[a-f0-9]{6}$/i.test(sourceBot.color || '') ? sourceBot.color : '#5b8cff');

  const clonedSkills = Array.isArray(sourceBot.skills) ? structuredClone(sourceBot.skills) : [];
  const sourcePersona = String(sourceBot.persona || '').slice(0, 8000);
  const blueprintSkills = clonedSkills.map(s => (typeof s === 'string' ? s : String(s?.name || s?.id || ''))).filter(Boolean);

  return {
    name: finalName,
    executorId: effectiveExecutorId,
    model: effectiveExecutorId === 'dsh' || effectiveExecutorId === 'pi' || effectiveExecutorId === 'legacy'
      ? (model || 'auto')
      : (model === 'auto' ? '' : (model || '')),
    persona: chosenPersona.slice(0, 8000),
    color: chosenColor,
    temperature: Number.isFinite(sourceBot.temperature) ? sourceBot.temperature : 0.7,
    skills: clonedSkills,
    pinnedShortcuts: Array.isArray(sourceBot.pinnedShortcuts) ? structuredClone(sourceBot.pinnedShortcuts) : [],
    tags: Array.isArray(sourceBot.tags) ? structuredClone(sourceBot.tags) : [],
    roleLabelOverrides: sourceBot.roleLabelOverrides && typeof sourceBot.roleLabelOverrides === 'object'
      ? structuredClone(sourceBot.roleLabelOverrides)
      : {},
    routingPolicy: {
      schema: 1,
      harnessMode: resolvedHarnessMode,
      modelMode: resolvedModelMode,
      fallbackEnabled: true,
      allowAccountFallback: false,
      allowedProviderIds: []
    },
    clonedFrom: {
      botId: sourceBot.id,
      botName: sourceBot.name || '',
      at: Date.now()
    },
    blueprintSource: {
      sourceKind: 'clone',
      sourceId: sourceBot.id,
      sourceName: String(sourceBot.name || ''),
      persona: sourcePersona,
      skills: blueprintSkills,
      digest: computeBlueprintDigest({ persona: sourcePersona, skills: blueprintSkills })
    }
  };
}

function classifyBotsByHarness(bots, primaryBotId = '') {
  const buckets = [
    { id: 'grp-harness-auto', name: 'Auto 全智能路由', botIds: [] },
    { id: 'grp-harness-dsh', name: 'DSH 核心角色 (主力)', botIds: [] },
    { id: 'grp-harness-codex', name: 'Codex 智能体', botIds: [] },
    { id: 'grp-harness-native', name: '异构智能体 (CLI / ACP)', botIds: [] },
    { id: 'grp-harness-remote', name: '云节点与外部连接', botIds: [] }
  ];
  const byId = Object.fromEntries(buckets.map(b => [b.id, b]));

  for (const bot of (Array.isArray(bots) ? bots : [])) {
    if (!bot || !bot.id) continue;
    const execId = bot.executorBinding?.executorId || (bot.agent?.id ? 'agent:' + bot.agent.id : (bot.harness || 'dsh'));
    if (bot.executionLocation === 'node' || bot.executionLocation === 'remote' || /^agui:/.test(execId)) {
      byId['grp-harness-remote'].botIds.push(bot.id);
    } else if (isDualAuto(bot) || bot.routingPolicy?.harnessMode === 'auto') {
      byId['grp-harness-auto'].botIds.push(bot.id);
    } else if (execId === 'dsh') {
      byId['grp-harness-dsh'].botIds.push(bot.id);
    } else if (execId === 'agent:codex') {
      byId['grp-harness-codex'].botIds.push(bot.id);
    } else {
      byId['grp-harness-native'].botIds.push(bot.id);
    }
  }
  // Keep primaryBot first inside its bucket
  for (const bucket of buckets) {
    if (primaryBotId && bucket.botIds.includes(primaryBotId)) {
      bucket.botIds = [primaryBotId, ...bucket.botIds.filter(id => id !== primaryBotId)];
    }
  }
  return buckets.filter(b => b.botIds.length > 0);
}

function classifyBotsByRole(bots, primaryBotId = '') {
  const buckets = [
    { id: 'grp-role-brain', name: '主脑与全局监督', botIds: [] },
    { id: 'grp-role-eng', name: '研发·工程与运维', botIds: [] },
    { id: 'grp-role-media', name: '自媒体·内容与设计', botIds: [] },
    { id: 'grp-role-biz', name: '业务·客服与垂直职能', botIds: [] },
    { id: 'grp-role-agents', name: '通用异构智能体代表', botIds: [] },
    { id: 'grp-role-general', name: '日常对话与通用角色', botIds: [] }
  ];
  const byId = Object.fromEntries(buckets.map(b => [b.id, b]));
  const genericAgentNames = /^(codex|claude(\s*code)?|gemini(\s*cli)?|kimi(\s*code)?|qwen(\s*code)?|grok(\s*build)?|antigravity(\s*cli)?|agy|pi(\s*cli)?|opencode|cursor(\s*agent)?|goose|copilot|amp|aider|codebuddy|workbuddy|cline)(\s*bot)?$/i;

  for (const bot of (Array.isArray(bots) ? bots : [])) {
    if (!bot || !bot.id) continue;
    const name = String(bot.name || '').trim();
    const text = `${name} ${bot.title || ''} ${bot.section || ''} ${bot.persona || ''} ${(bot.tags || []).join(' ')}`;
    const execId = bot.executorBinding?.executorId || (bot.agent?.id ? 'agent:' + bot.agent.id : (bot.harness || 'dsh'));

    if (bot.id === primaryBotId || bot.id === 'supervisor' || /主脑|brain|harvis|jarvis|总控|监督|统筹/i.test(name)) {
      byId['grp-role-brain'].botIds.push(bot.id);
    } else if (execId.startsWith('agent:') && !String(bot.persona || '').trim() && genericAgentNames.test(name)) {
      byId['grp-role-agents'].botIds.push(bot.id);
    } else if (/自媒体|小红书|抖音|公众号|youtube|视频|播客|文案|创作|写作|编辑|设计|审美|品牌|美工|插画|音乐/i.test(text)) {
      byId['grp-role-media'].botIds.push(bot.id);
    } else if (/研发|开发|代码|编程|工程|运维|架构|测试|验收|算法|rsi|benchmark|debug|git|deploy|服务器|终端|数据库/i.test(text)) {
      byId['grp-role-eng'].botIds.push(bot.id);
    } else if (/客服|销售|婚礼|电商|微信|飞书|crm|运营|财务|法务|人事|招聘|采购|助理|秘书|顾问|研究|调研|scout/i.test(text)) {
      byId['grp-role-biz'].botIds.push(bot.id);
    } else if (execId.startsWith('agent:') && !String(bot.persona || '').trim()) {
      byId['grp-role-agents'].botIds.push(bot.id);
    } else {
      byId['grp-role-general'].botIds.push(bot.id);
    }
  }

  return buckets.filter(b => b.botIds.length > 0);
}

module.exports = {
  isCodexBot, accountFallbackEligible, codexAccountGrant, verifiedFallbackHome,
  normalizeRoutingPolicy,
  isDualAuto,
  isAutoModel,
  diagnoseRouteError,
  readCustomProvidersSafe,
  discoverSmartApiRoutes,
  classifyTurnCapabilityNeed,
  evaluateChatFailoverDecision,
  buildRouteFallbackReceipt,
  runSmartRouteFailoverLoop,
  pickHealthyCodexHomes,
  buildRouteSuggestions,
  computeBlueprintDigest,
  normalizeBlueprintSource,
  buildRoleCloneDraft,
  classifyBotsByHarness,
  classifyBotsByRole
};
