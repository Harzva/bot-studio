'use strict';

// One-click suggestion engine v0: a pure rule engine over the health
// center's layer summary (src/bot-health-center.js) and the health-history
// aggregates (src/bot-health-history.js). No model calls in v0; model-based
// ranking lands in a later version. Every emitted intentId must come from
// the closed versioned catalog below — producing anything outside it is a
// bug. Five catalog intents (harness_upgrade, context_trim, cost_anomaly,
// probe_tier_down, quota_upgrade) have no producer yet and stay reserved
// for future rules. Evidence strings are rendered verbatim from caller
// input; the engine invents no facts.

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');

const SUGGESTION_CATALOG_VERSION = 1;
const SUGGESTION_RULES_VERSION = 2;

// Order is part of the contract: the budget gate sorts by severity first,
// then by this catalog order, so entries must never be reordered without
// bumping SUGGESTION_CATALOG_VERSION.
const INTENTS = Object.freeze([
  'rebind_model',
  'retry_backoff_tuning',
  'credential_refresh',
  'harness_upgrade',
  'context_trim',
  'cost_anomaly',
  'archive_idle',
  'probe_tier_down',
  'partner_pairing',
  'persona_alignment',
  'quota_upgrade',
  'acknowledge_only',
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const FRESHNESS_WINDOW_MS = 7 * DAY_MS;
const COOLDOWN_WINDOW_MS = 48 * 60 * 60 * 1000;
const IDLE_ARCHIVE_WINDOW_MS = 30 * DAY_MS;
const MAX_SUGGESTIONS = 3;

const SEVERITY_ORDER = Object.freeze({ critical: 0, warn: 1, info: 2 });
// Layer status vocabulary mirrors bot-health-center.js layerOf(); 'fail' is
// the check-row status the health center also emits.
const FAILING_STATUSES = new Set(['unhealthy', 'degraded', 'fail']);
const UNHEALTHY_STATUSES = new Set(['unhealthy', 'fail']);

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function str(value) {
  return typeof value === 'string' ? value : '';
}

// Missing, null, boolean and non-numeric garbage all read as "no data";
// unlike Number(null) === 0, null must not masquerade as a real zero.
function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function fact(key, value) {
  return key + '=' + String(value);
}

function zhEvidence(evidence) {
  return evidence.length ? '依据：' + evidence.join('；') + '。' : '';
}

function enEvidence(evidence) {
  return evidence.length ? 'Evidence: ' + evidence.join('; ') + '.' : '';
}

// All copy lives here as bilingual templates; bodies embed the evidence
// facts so every suggestion carries its own proof back to the caller.
const TEMPLATES = {
  credential_refresh: {
    titleZh: '刷新凭据',
    titleEn: 'Refresh credentials',
    bodyZh: (ev) => '模型认证被拒绝；请到该供应商的凭据设置核查，保存后再检测。' + zhEvidence(ev),
    bodyEn: (ev) => 'Model authentication was rejected. Review this provider credential, save, then recheck. ' + enEvidence(ev),
  },
  binding_invalid: {
    titleZh: '核对执行器绑定', titleEn: 'Review executor binding',
    bodyZh: (ev) => 'Bot 绑定检查失败；请核对绑定、节点或 Home。此回执没有证明凭据过期。' + zhEvidence(ev),
    bodyEn: (ev) => 'Bot binding failed. Review the binding, node or Home; this receipt does not establish an expired credential. ' + enEvidence(ev),
  },
  config_missing: {
    titleZh: '补齐模型配置', titleEn: 'Complete model configuration',
    bodyZh: (ev) => '模型配置缺失或无效，请核对当前供应商、模型、地址与凭据设置。' + zhEvidence(ev),
    bodyEn: (ev) => 'Model configuration is missing or invalid. Review this provider, model, endpoint and credential setup. ' + enEvidence(ev),
  },
  protocol_unverified: {
    titleZh: '核对执行能力', titleEn: 'Review execution capability',
    bodyZh: (ev) => '目标执行器或节点的协议与执行能力尚未验证，请在原处理入口核对。' + zhEvidence(ev),
    bodyEn: (ev) => 'Protocol and execution capability of the target executor or node are unverified. Review in its original entry point. ' + enEvidence(ev),
  },
  provider_failure: {
    titleZh: '核对模型服务', titleEn: 'Review model service',
    bodyZh: (ev) => '模型服务暂时失败，请保留原错误类别并在退避后核查服务。' + zhEvidence(ev),
    bodyEn: (ev) => 'The model service failed temporarily. Preserve the error classification and review the service after backoff. ' + enEvidence(ev),
  },
  rebind_model: {
    titleZh: '重新绑定模型',
    titleEn: 'Rebind the model',
    bodyZh: (ev) => '模型层不健康且近 24 小时有多条当前身份事件，请核对当前模型配置。事件数不是请求成功率。' + zhEvidence(ev),
    bodyEn: (ev) => 'The model layer is unhealthy with several current-identity events in 24h. Review its model configuration; event counts are not request success rates. ' + enEvidence(ev),
  },
  retry_backoff_tuning: {
    titleZh: '调整重试退避',
    titleEn: 'Tune retry backoff',
    bodyZh: (ev) => '检测到冷却中或 24 小时内多次 429 类失败，建议拉长重试退避间隔。' + zhEvidence(ev),
    bodyEn: (ev) => 'A provider cooldown is active or 429-class failures recurred within 24h; lengthen the retry backoff. ' + enEvidence(ev),
  },
  ack_executor: {
    titleZh: '核对执行器结果',
    titleEn: 'Acknowledge executor outcome',
    bodyZh: (ev) => '执行器结果未知：请在原执行记录中核对原请求并记录核对结果；不要重新执行该业务。' + zhEvidence(ev),
    bodyEn: (ev) => 'Executor outcome is unknown. Inspect the original request in its execution record and record the verified outcome; do not rerun the business task. ' + enEvidence(ev),
  },
  ack_stale: {
    titleZh: '重新检测健康状态',
    titleEn: 'Re-run health checks',
    bodyZh: (ev) => '健康回执已过期，本条只作确认；请重新运行健康检测后再判断是否需要处理。' + zhEvidence(ev),
    bodyEn: (ev) => 'The health receipt is stale; acknowledge this and re-run health checks before acting. ' + enEvidence(ev),
  },
  ack_unmetered: {
    titleZh: '说明未上报的 Token 用量',
    titleEn: 'Acknowledge unmetered token usage',
    bodyZh: (ev) => '产生了 Token 消耗但计量上报为 0，上下文裁剪建议暂不适用；请先确认上报链路。' + zhEvidence(ev),
    bodyEn: (ev) => 'Tokens were consumed but metered runs report 0, so context trimming does not apply yet; confirm the metering pipeline first. ' + enEvidence(ev),
  },
  archive_idle: {
    titleZh: '归档闲置伙伴',
    titleEn: 'Archive the idle bot',
    bodyZh: (ev) => '超过 30 天没有活动且没有任何回复，可考虑归档该伙伴。' + zhEvidence(ev),
    bodyEn: (ev) => 'No activity for over 30 days and zero bot replies; consider archiving this bot. ' + enEvidence(ev),
  },
  persona_alignment: {
    titleZh: '核对性格注入强度',
    titleEn: 'Review persona injection strength',
    bodyZh: (ev) => '反驳型未收到用户消息，确认注入是否过强。' + zhEvidence(ev),
    bodyEn: (ev) => 'The challenger style produced replies without any user message; check whether the injection is too strong. ' + enEvidence(ev),
  },
  partner_pairing: {
    titleZh: '故障期间谨慎派单',
    titleEn: 'Pause delegations during partner outage',
    bodyZh: (ev) => '常搭档存在进行中故障，期间谨慎派单，避免把任务路由到不稳定搭档。' + zhEvidence(ev),
    bodyEn: (ev) => 'A frequent partner has an ongoing incident; delegate cautiously until it recovers. ' + enEvidence(ev),
  },
  ack_none: {
    titleZh: '未发现需要处理的问题',
    titleEn: 'Nothing to handle',
    bodyZh: (ev) => '本轮检查未发现需要处理的问题。' + zhEvidence(ev),
    bodyEn: (ev) => 'No actionable problem was found in this pass. ' + enEvidence(ev),
  },
  ack_incomplete: {
    titleZh: '核对当前证据', titleEn: 'Review current evidence',
    bodyZh: (ev) => '当前层级仍有异常或未验证项，现有证据不足以给出具体修复建议；请查看层级原因与原处理记录。' + zhEvidence(ev),
    bodyEn: (ev) => 'Some layers have issues or remain unverified. Evidence is insufficient for a specific fix; inspect the layer reason and original record. ' + enEvidence(ev),
  },
};

const HANDLERS = Object.freeze({
  binding_invalid: { kind: 'settings', target: 'executor-binding', owner: 'executorService' },
  auth_failed: { kind: 'settings', target: 'provider-credentials', owner: 'config' },
  config_missing: { kind: 'settings', target: 'model-settings', owner: 'config' },
  model_unhealthy: { kind: 'settings', target: 'model-settings', owner: 'config' },
  http_429: { kind: 'settings', target: 'probe-backoff', owner: 'bot-health-scheduler' },
  provider_failure: { kind: 'settings', target: 'model-settings', owner: 'config' },
  protocol_unverified: { kind: 'settings', target: 'executor-binding', owner: 'executorService' },
  unknown_outcome: { kind: 'owner_run', target: 'original-run', owner: 'executorService' },
  stale_receipt: { kind: 'health_check', target: 'health-check', owner: 'bot-health-center' },
  metering: { kind: 'settings', target: 'bot-statistics', owner: 'usage-accounting' },
  archive_idle: { kind: 'settings', target: 'bot-settings', owner: 'bot-state' },
  persona_alignment: { kind: 'settings', target: 'bot-personality', owner: 'bot-state' },
  partner_pairing: { kind: 'settings', target: 'bot-statistics', owner: 'bot-state' },
  none: { kind: 'none', target: '', owner: '' },
});

function opaque(value, max = 160) {
  return typeof value === 'string' && !value.includes('://') && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/.test(value) ? value.slice(0, max) : '';
}

// Classification uses structured evidence only; never infer authentication
// failure from a generic binding error or parse a sensitive provider body.
function classifyHealthError(input) {
  const row = asObject(input);
  const status = num(row.httpStatus);
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    if (status === 401 || status === 403) return 'auth_failed';
    if (status === 429) return 'http_429';
    if (status >= 500) return 'http_5xx';
    return 'http_' + status;
  }
  const code = str(row.errorClass) || str(row.detailCode);
  if (['auth_failed', 'http_401', 'http_403', 'login_required'].includes(code)) return 'auth_failed';
  if (code === 'http_429') return code;
  if (['no_provider', 'no_model', 'no_key', 'no_base_url', 'provider_invalid', 'invalid_url', 'config_missing'].includes(code)) return 'config_missing';
  if (['executor_outcome_unknown', 'unknown_outcome'].includes(code)) return 'unknown_outcome';
  if (['remote_unprobed', 'native_unprobed', 'native_login_unverified', 'protocol_unverified', 'external_unsupported'].includes(code)) return 'protocol_unverified';
  return /^[a-z0-9_]{1,40}$/.test(code) ? code : '';
}

function bindTarget(candidate, health, bot) {
  const execution = asObject(health.execution);
  const binding = asObject(bot.executorBinding);
  const identityKey = opaque(health.identityKey, 80);
  const target = {
    identityKey,
    bindingRevision: opaque(String(health.bindingRevision ?? binding.revision ?? '')),
    bindingIdentityKey: opaque(health.bindingIdentityKey || asObject(health.layerIdentityKeys).binding, 80),
    runId: opaque(execution.runId || health.runId),
    requestId: opaque(execution.requestId || health.requestId),
    routeKey: opaque(execution.routeKey || health.routeKey),
  };
  const reason = candidate.reasonClass;
  const handler = HANDLERS[reason] || HANDLERS.none;
  const evidenceRef = {
    checkedAt: Number.isFinite(health.checkedAt) && health.checkedAt > 0 ? health.checkedAt : null,
    observedAt: Number.isFinite(health.observedAt) && health.observedAt > 0 ? health.observedAt : null,
    receiptId: opaque(health.receiptId),
  };
  const revision = crypto.createHash('sha256').update(JSON.stringify([
    bot.id, candidate.intentId, reason, target, evidenceRef, candidate.evidence, handler,
  ])).digest('hex').slice(0, 24);
  return { ...candidate, botId: bot.id, revision, target, owner: handler.owner,
    handler: { ...handler }, evidenceRef, state: 'pending', requiresOwnerReceipt: handler.kind !== 'none',
    cooldownKey: bot.id + ':' + candidate.intentId + ':' + revision,
  };
}

function buildSuggestion(botId, intentId, severity, evidence, templateKey, ackRank, reasonClass = '') {
  const template = TEMPLATES[templateKey];
  return {
    intentId,
    severity,
    evidence: evidence.slice(),
    titleZh: template.titleZh,
    titleEn: template.titleEn,
    bodyZh: template.bodyZh(evidence),
    bodyEn: template.bodyEn(evidence),
    reasonClass,
    // v0 keeps the dedupe key deliberately stable: botId + intentId +
    // intentId, with evidence excluded from the key.
    dedupeKey: botId + ':' + intentId + ':' + intentId,
    // Internal only; stripped before returning. Lower rank means a more
    // specific acknowledge_only when several rules emit that intent.
    ackRank: typeof ackRank === 'number' ? ackRank : Number.MAX_SAFE_INTEGER,
  };
}

function publicSuggestion(candidate) {
  const clone = { ...candidate };
  delete clone.ackRank;
  return clone;
}

function recentIncidentCount(incidents, now, predicate) {
  let count = 0;
  for (const incident of incidents) {
    const entry = asObject(incident);
    if (!entry) continue;
    const startedAt = num(entry.startedAt);
    if (startedAt === null || startedAt < now - DAY_MS) continue;
    if (!predicate(entry)) continue;
    count += 1;
  }
  return count;
}

function evaluateBot(input, options) {
  const source = asObject(input);
  const bot = asObject(source.bot);
  if (!validBotId(bot.id)) {
    return {
      suggestions: [],
      suppressed: [],
      catalogVersion: SUGGESTION_CATALOG_VERSION,
      reason: 'invalid_bot',
    };
  }
  const botId = bot.id;
  const nowValue = num(source.now);
  const now = nowValue !== null ? nowValue : Date.now();

  const health = asObject(source.health);
  const usage = asObject(source.usage);
  const history = asObject(source.history);
  const personality = asObject(source.personality);
  const hasPersonality = Boolean(source.personality) && Object.keys(personality).length > 0 &&
    !Array.isArray(source.personality);
  const layers = asObject(health.layers);
  const binding = asObject(layers.bot || layers.binding);
  const harness = asObject(layers.harness);
  const model = asObject(layers.model);
  const modelHistory = asObject(history.model);
  const hasModelHistory = Boolean(history.model) && !Array.isArray(history.model);
  const currentIdentityKey = opaque(health.identityKey, 80);
  const incidents = asArray(history.incidents).filter((entry) => currentIdentityKey &&
    entry && entry.modelIdentityKey === currentIdentityKey);

  // Provider authentication and rate advice require MODEL-stage evidence.
  // A binding/remote-owner HTTP error must not be repurposed as an API-key
  // diagnosis for the model service.
  const currentFailures = asArray(health.checks).filter((row) => row &&
    ['config', 'hello', 'tools', 'model'].includes(row.id) && ['fail', 'unverified'].includes(row.status));
  if (FAILING_STATUSES.has(model.status) || model.status === 'unverified') currentFailures.push(model);
  const errorClasses = new Set(currentFailures.map(classifyHealthError));
  const detailEvidence = currentFailures.flatMap((row) => {
    const facts = [];
    const code = classifyHealthError(row);
    if (code) facts.push(fact('errorClass', code));
    const http = num(row.httpStatus);
    if (Number.isInteger(http) && http >= 100 && http <= 599) facts.push(fact('httpStatus', http));
    if (opaque(row.phase)) facts.push(fact('phase', opaque(row.phase)));
    if (opaque(row.receiptId)) facts.push(fact('receiptId', opaque(row.receiptId)));
    return facts;
  });

  const candidates = [];

  // A failed binding has no authority to diagnose model credentials.
  if (FAILING_STATUSES.has(str(binding.status)) && str(binding.detailCode) === 'binding_invalid') {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'critical', [
      fact('health.layers.binding.status', str(binding.status)),
      fact('health.layers.binding.detailCode', str(binding.detailCode)),
    ], 'binding_invalid', -2, 'binding_invalid'));
  }
  if (errorClasses.has('auth_failed')) {
    candidates.push(buildSuggestion(botId, 'credential_refresh', 'critical', detailEvidence,
      'credential_refresh', undefined, 'auth_failed'));
  }
  if (errorClasses.has('config_missing')) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'critical', detailEvidence,
      'config_missing', -1, 'config_missing'));
  }
  if (errorClasses.has('protocol_unverified') ||
      ((FAILING_STATUSES.has(harness.status) || harness.status === 'unverified') && classifyHealthError(harness) === 'protocol_unverified')) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'warn', detailEvidence,
      'protocol_unverified', 0, 'protocol_unverified'));
  }
  if (errorClasses.has('http_5xx')) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'warn', detailEvidence,
      'provider_failure', 0, 'provider_failure'));
  }

  // 2) Unhealthy model layer backed by enough 24h samples: rebind instead
  // of retrying a doomed identity.
  const samples24h = hasModelHistory ? num(modelHistory.samples24h) : null;
  const classifiedModelFailure = ['auth_failed', 'config_missing', 'http_429', 'http_5xx', 'protocol_unverified'].some((code) => errorClasses.has(code));
  // Current identity must match the historical denominator. A caller with
  // legacy or unscoped history cannot ground model-rebinding advice.
  const matchingHistory = Boolean(currentIdentityKey) && modelHistory.identityKey === currentIdentityKey &&
    modelHistory.identityScope === 'selected_identity';
  if (!classifiedModelFailure && matchingHistory && UNHEALTHY_STATUSES.has(str(model.status)) && samples24h !== null && samples24h >= 3) {
    candidates.push(buildSuggestion(botId, 'rebind_model', 'critical', [
      fact('health.layers.model.status', str(model.status)),
      fact('history.model.samples24h', samples24h),
    ], 'rebind_model', undefined, 'model_unhealthy'));
  }

  // 3) Provider cooldown in force, or at least two 429-class incidents
  // inside 24h: the retry schedule is hot and needs a longer backoff.
  const restUntil = num(health.restUntil);
  const coolingDown = Boolean(currentIdentityKey) && restUntil !== null && restUntil > now;
  const incidents429 = recentIncidentCount(incidents, now, (entry) =>
    classifyHealthError(entry) === 'http_429');
  if (coolingDown || incidents429 >= 2 || errorClasses.has('http_429')) {
    const evidence = [];
    if (coolingDown) evidence.push(fact('health.restUntil', restUntil));
    if (incidents429) evidence.push(fact('history.incidents(24h,errorClass~429)', incidents429));
    if (errorClasses.has('http_429')) evidence.push(...detailEvidence);
    candidates.push(buildSuggestion(botId, 'retry_backoff_tuning', 'warn', evidence, 'retry_backoff_tuning', undefined, 'http_429'));
  }

  // 4) Executor outcome unknown: no automated fix applies (harness_upgrade
  // stays unused in v0); ask the human to switch executor, run once, and
  // record the verification result. More specific than rules 5/6/10 below.
  if (asObject(health.execution).unknownOutcome === true ||
      ((UNHEALTHY_STATUSES.has(str(harness.status)) || str(harness.status) === 'unverified') &&
      str(harness.detailCode) === 'executor_outcome_unknown')) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'warn', [
      fact('health.layers.harness.status', str(harness.status)),
      fact('health.layers.harness.detailCode', str(harness.detailCode)),
    ], 'ack_executor', -3, 'unknown_outcome'));
  }

  // 5) Stale receipt: probe_tier_down does not apply; acknowledge and
  // re-run detection before judging anything else.
  if (health.stale === true) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'info', [
      fact('health.stale', true),
    ], 'ack_stale', 1, 'stale_receipt'));
  }

  // 6) Tokens consumed but zero metered runs: the metering pipeline is
  // silent, so context_trim does not apply; acknowledge with the note.
  const totalTokens = num(usage.totalTokens);
  const meteredRuns = num(usage.meteredRuns);
  if (totalTokens !== null && totalTokens > 0 && meteredRuns === 0) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'info', [
      fact('usage.totalTokens', totalTokens),
      fact('usage.meteredRuns', meteredRuns),
    ], 'ack_unmetered', 2, 'metering'));
  }

  // 7) Strictly more than 30 days without activity and zero replies ever.
  const lastActiveAt = num(usage.lastActiveAt);
  const botReplies = num(usage.botReplies);
  const idleMs = lastActiveAt !== null ? now - lastActiveAt : null;
  if (idleMs !== null && idleMs > IDLE_ARCHIVE_WINDOW_MS && botReplies === 0) {
    candidates.push(buildSuggestion(botId, 'archive_idle', 'info', [
      fact('usage.lastActiveAt', lastActiveAt),
      fact('usage.botReplies', botReplies),
      fact('idleDays', Math.floor(idleMs / DAY_MS)),
    ], 'archive_idle', undefined, 'archive_idle'));
  }

  // 8) Only a fully healthy model echoing a challenger persona with zero
  // user messages is a persona-injection suspicion; a quiet bot with a
  // persona label is not.
  const interactionStyle = hasPersonality ? str(personality.interactionStyle) : '';
  const userMessages = num(usage.userMessages);
  const availability24h = hasModelHistory ? num(modelHistory.availability24h) : null;
  if (hasPersonality && interactionStyle === 'challenger' &&
      botReplies !== null && botReplies > 0 &&
      matchingHistory && availability24h === 1 && userMessages === 0) {
    candidates.push(buildSuggestion(botId, 'persona_alignment', 'info', [
      fact('personality.interactionStyle', interactionStyle),
      fact('usage.botReplies', botReplies),
      fact('usage.userMessages', userMessages),
      fact('history.model.availability24h', availability24h),
    ], 'persona_alignment', undefined, 'persona_alignment'));
  }

  // 9) A frequent partner with an ongoing (endedAt === null) incident
  // started inside the last 24h: delegate cautiously until it recovers.
  const partnerCount = num(usage.partnerCount);
  const partnerIncidents = Array.isArray(history.partnerIncidents) ? history.partnerIncidents : [];
  const ongoingIncidents = recentIncidentCount(partnerIncidents, now, (entry) =>
    entry.endedAt === null || entry.endedAt === undefined);
  if (partnerCount !== null && partnerCount > 0 && ongoingIncidents > 0) {
    candidates.push(buildSuggestion(botId, 'partner_pairing', 'warn', [
      fact('usage.partnerCount', partnerCount),
      fact('history.incidents(24h,ongoing)', ongoingIncidents),
    ], 'partner_pairing', undefined, 'partner_pairing'));
  }

  // 10) Nothing actionable surfaced: emit the generic acknowledge_only.
  // It coexists with the specific acknowledge_only variants above; the
  // dedupe pass right after keeps only the most specific one.
  const hasActionable = candidates.some((candidate) => candidate.intentId !== 'acknowledge_only');
  if (!hasActionable) {
    const complete = !health.stale && [binding, harness, model].every((item) => item.status === 'healthy');
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'info', [], complete ? 'ack_none' : 'ack_incomplete', 3));
  }

  // Acknowledge_only dedupe: rules 4/5/6/10 may all fire together; keep
  // exactly one — the lowest ackRank — so the output carries at most one.
  let pool = candidates.map((candidate) => bindTarget(candidate, health, bot));
  const acks = pool.filter((candidate) => candidate.intentId === 'acknowledge_only');
  if (acks.length > 1) {
    const specific = acks.filter((candidate) => ['binding_invalid', 'config_missing', 'protocol_unverified',
      'provider_failure', 'unknown_outcome'].includes(candidate.reasonClass));
    const keepers = specific.length ? specific : [acks.reduce((best, next) => (next.ackRank < best.ackRank ? next : best))];
    pool = pool.filter((candidate) => candidate.intentId !== 'acknowledge_only' || keepers.includes(candidate));
  }

  const suppressed = [];

  // a) Freshness gate: a receipt older than 7 days cannot ground advice.
  // archive_idle relies on usage counters, not the receipt, so it passes.
  const checkedAt = num(health.checkedAt);
  if (checkedAt !== null && now - checkedAt > FRESHNESS_WINDOW_MS) {
    const kept = [];
    for (const candidate of pool) {
      if (candidate.intentId === 'archive_idle') kept.push(candidate);
      else suppressed.push({ ...candidate, reason: 'stale_receipt' });
    }
    pool = kept;
  }

  // b) Severity gate: a critical finding shadows every info-level note;
  // warn stays visible alongside it.
  const hasCritical = pool.some((candidate) => candidate.severity === 'critical');
  if (hasCritical) {
    const kept = [];
    for (const candidate of pool) {
      if (candidate.severity === 'info') suppressed.push({ ...candidate, reason: 'shadowed_by_critical' });
      else kept.push(candidate);
    }
    pool = kept;
  }

  // c) Cooldown gate: a persisted mute is scoped to the exact finding revision,
  // not just the Bot/intent. A replaced identity cannot inherit an old mute.
  const opts = asObject(options);
  const cooldowns = opts.cooldowns;
  if (cooldowns && (cooldowns instanceof Map || typeof cooldowns === 'object')) {
    const kept = [];
    for (const candidate of pool) {
      const key = candidate.cooldownKey;
      const lastAt = cooldowns instanceof Map ? num(cooldowns.get(key)) : num(cooldowns[key]);
      if (lastAt !== null && lastAt <= now && now - lastAt < COOLDOWN_WINDOW_MS) {
        suppressed.push({ ...candidate, reason: 'cooldown', state: 'snoozed', mutedUntil: lastAt + COOLDOWN_WINDOW_MS });
      } else {
        kept.push(candidate);
      }
    }
    pool = kept;
  }

  // d) Budget gate: at most three suggestions, severity first
  // (critical > warn > info), catalog order as the stable tie-break.
  const catalogOrder = new Map(INTENTS.map((id, index) => [id, index]));
  pool.sort((a, b) => {
    const bySeverity = (SEVERITY_ORDER[a.severity] ?? 99) - (SEVERITY_ORDER[b.severity] ?? 99);
    if (bySeverity !== 0) return bySeverity;
    return (catalogOrder.get(a.intentId) ?? 99) - (catalogOrder.get(b.intentId) ?? 99);
  });
  const suggestions = pool.slice(0, MAX_SUGGESTIONS);
  for (const candidate of pool.slice(MAX_SUGGESTIONS)) {
    suppressed.push({ ...candidate, reason: 'budget' });
  }

  return {
    suggestions: suggestions.map(publicSuggestion),
    suppressed: suppressed.map(publicSuggestion),
    catalogVersion: SUGGESTION_CATALOG_VERSION,
    rulesVersion: SUGGESTION_RULES_VERSION,
  };
}

module.exports = {
  SUGGESTION_CATALOG_VERSION,
  SUGGESTION_RULES_VERSION,
  INTENTS,
  evaluateBot,
  classifyHealthError,
  HANDLERS,
};
