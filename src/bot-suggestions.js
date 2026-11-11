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

const { validBotId } = require('./persistence');

const SUGGESTION_CATALOG_VERSION = 1;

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
    bodyZh: (ev) => '绑定检查失败（binding_invalid），凭据可能已过期；请重新授权后再复检。' + zhEvidence(ev),
    bodyEn: (ev) => 'Binding check failed (binding_invalid) and the credential is likely expired; re-authorize, then re-check. ' + enEvidence(ev),
  },
  rebind_model: {
    titleZh: '重新绑定模型',
    titleEn: 'Rebind the model',
    bodyZh: (ev) => '模型层不健康且近 24 小时采样已足够，建议改绑或重绑当前模型。' + zhEvidence(ev),
    bodyEn: (ev) => 'The model layer is unhealthy with enough 24h samples; consider rebinding it. ' + enEvidence(ev),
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
    bodyZh: (ev) => '执行器结果未知：请到「切换执行器」完成一次执行并记录核对结果，确认无实际故障后再观察。' + zhEvidence(ev),
    bodyEn: (ev) => 'Executor outcome unknown: run once via "switch executor" and record the verification result before treating this as benign. ' + enEvidence(ev),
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
};

function buildSuggestion(botId, intentId, severity, evidence, templateKey, ackRank) {
  const template = TEMPLATES[templateKey];
  return {
    intentId,
    severity,
    evidence: evidence.slice(),
    titleZh: template.titleZh,
    titleEn: template.titleEn,
    bodyZh: template.bodyZh(evidence),
    bodyEn: template.bodyEn(evidence),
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
  const binding = asObject(layers.binding);
  const harness = asObject(layers.harness);
  const model = asObject(layers.model);
  const modelHistory = asObject(history.model);
  const hasModelHistory = Boolean(history.model) && !Array.isArray(history.model);
  const incidents = asArray(history.incidents);

  const candidates = [];

  // 1) Binding layer failure carrying binding_invalid: the credential
  // itself is rejected, so refreshing it is the only credible fix.
  if (FAILING_STATUSES.has(str(binding.status)) && str(binding.detailCode) === 'binding_invalid') {
    candidates.push(buildSuggestion(botId, 'credential_refresh', 'critical', [
      fact('health.layers.binding.status', str(binding.status)),
      fact('health.layers.binding.detailCode', str(binding.detailCode)),
    ], 'credential_refresh'));
  }

  // 2) Unhealthy model layer backed by enough 24h samples: rebind instead
  // of retrying a doomed identity.
  const samples24h = hasModelHistory ? num(modelHistory.samples24h) : null;
  if (UNHEALTHY_STATUSES.has(str(model.status)) && samples24h !== null && samples24h >= 3) {
    candidates.push(buildSuggestion(botId, 'rebind_model', 'critical', [
      fact('health.layers.model.status', str(model.status)),
      fact('history.model.samples24h', samples24h),
    ], 'rebind_model'));
  }

  // 3) Provider cooldown in force, or at least two 429-class incidents
  // inside 24h: the retry schedule is hot and needs a longer backoff.
  const restUntil = num(health.restUntil);
  const coolingDown = restUntil !== null && restUntil > now;
  const incidents429 = recentIncidentCount(incidents, now, (entry) =>
    str(entry.errorClass).includes('429'));
  if (coolingDown || incidents429 >= 2) {
    const evidence = [];
    if (coolingDown) evidence.push(fact('health.restUntil', restUntil));
    if (incidents429) evidence.push(fact('history.incidents(24h,errorClass~429)', incidents429));
    candidates.push(buildSuggestion(botId, 'retry_backoff_tuning', 'warn', evidence, 'retry_backoff_tuning'));
  }

  // 4) Executor outcome unknown: no automated fix applies (harness_upgrade
  // stays unused in v0); ask the human to switch executor, run once, and
  // record the verification result. More specific than rules 5/6/10 below.
  if ((UNHEALTHY_STATUSES.has(str(harness.status)) || str(harness.status) === 'unverified') &&
      str(harness.detailCode) === 'executor_outcome_unknown') {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'warn', [
      fact('health.layers.harness.status', str(harness.status)),
      fact('health.layers.harness.detailCode', str(harness.detailCode)),
    ], 'ack_executor', 0));
  }

  // 5) Stale receipt: probe_tier_down does not apply; acknowledge and
  // re-run detection before judging anything else.
  if (health.stale === true) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'info', [
      fact('health.stale', true),
    ], 'ack_stale', 1));
  }

  // 6) Tokens consumed but zero metered runs: the metering pipeline is
  // silent, so context_trim does not apply; acknowledge with the note.
  const totalTokens = num(usage.totalTokens);
  const meteredRuns = num(usage.meteredRuns);
  if (totalTokens !== null && totalTokens > 0 && meteredRuns === 0) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'info', [
      fact('usage.totalTokens', totalTokens),
      fact('usage.meteredRuns', meteredRuns),
    ], 'ack_unmetered', 2));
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
    ], 'archive_idle'));
  }

  // 8) Only a fully healthy model echoing a challenger persona with zero
  // user messages is a persona-injection suspicion; a quiet bot with a
  // persona label is not.
  const interactionStyle = hasPersonality ? str(personality.interactionStyle) : '';
  const userMessages = num(usage.userMessages);
  const availability24h = hasModelHistory ? num(modelHistory.availability24h) : null;
  if (hasPersonality && interactionStyle === 'challenger' &&
      botReplies !== null && botReplies > 0 &&
      availability24h === 1 && userMessages === 0) {
    candidates.push(buildSuggestion(botId, 'persona_alignment', 'info', [
      fact('personality.interactionStyle', interactionStyle),
      fact('usage.botReplies', botReplies),
      fact('usage.userMessages', userMessages),
      fact('history.model.availability24h', availability24h),
    ], 'persona_alignment'));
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
    ], 'partner_pairing'));
  }

  // 10) Nothing actionable surfaced: emit the generic acknowledge_only.
  // It coexists with the specific acknowledge_only variants above; the
  // dedupe pass right after keeps only the most specific one.
  const hasActionable = candidates.some((candidate) => candidate.intentId !== 'acknowledge_only');
  if (!hasActionable) {
    candidates.push(buildSuggestion(botId, 'acknowledge_only', 'info', [], 'ack_none', 3));
  }

  // Acknowledge_only dedupe: rules 4/5/6/10 may all fire together; keep
  // exactly one — the lowest ackRank — so the output carries at most one.
  let pool = candidates;
  const acks = pool.filter((candidate) => candidate.intentId === 'acknowledge_only');
  if (acks.length > 1) {
    const keeper = acks.reduce((best, next) => (next.ackRank < best.ackRank ? next : best));
    pool = pool.filter((candidate) => candidate.intentId !== 'acknowledge_only' || candidate === keeper);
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

  // c) Cooldown gate: options.cooldowns (Map or plain object) maps
  // botId:intentId to the last time that suggestion was shown; anything
  // raised again inside 48h is suppressed.
  const opts = asObject(options);
  const cooldowns = opts.cooldowns;
  if (cooldowns && (cooldowns instanceof Map || typeof cooldowns === 'object')) {
    const kept = [];
    for (const candidate of pool) {
      const key = botId + ':' + candidate.intentId;
      const lastAt = cooldowns instanceof Map ? num(cooldowns.get(key)) : num(cooldowns[key]);
      if (lastAt !== null && now - lastAt < COOLDOWN_WINDOW_MS) {
        suppressed.push({ ...candidate, reason: 'cooldown' });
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
  };
}

module.exports = {
  SUGGESTION_CATALOG_VERSION,
  INTENTS,
  evaluateBot,
};
