'use strict';

// Rule-engine tests for src/bot-suggestions.js: closed catalog contract,
// every rule's positive path and its near boundaries, the four gates
// (freshness, severity, cooldown, budget) with their suppressed reasons,
// acknowledge_only dedupe across rules 4/5/6/10, invalid botId fail-closed,
// garbage-field tolerance, and bilingual template rendering with evidence
// facts embedded in the body copy.

const assert = require('node:assert/strict');
const {
  SUGGESTION_CATALOG_VERSION,
  INTENTS,
  evaluateBot,
} = require('../src/bot-suggestions');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOW = 3600000 * 600000; // fixed epoch, far from real time

function defaultHealth() {
  return {
    overall: 'healthy',
    identityKey: 'fixture-current-identity',
    stale: false,
    checkedAt: NOW,
    layers: {
      binding: { status: 'healthy', detailCode: 'not_checked' },
      harness: { status: 'healthy' },
      model: { status: 'healthy', detailCode: 'not_checked' },
    },
  };
}

function defaultUsage() {
  return {
    botReplies: 10,
    userMessages: 10,
    totalTokens: 0,
    meteredRuns: 10,
    partnerCount: 0,
    lastActiveAt: NOW,
  };
}

function defaultHistory() {
  return {
    model: { identityKey: 'fixture-current-identity', identityScope: 'selected_identity', samples24h: 10, availability24h: 1, availability72h: 1, latencyP95Ms24h: 120, lastStatus: 'ok' },
    incidents: [],
  };
}

// Sections passed explicitly (even as null) win; undefined sections fall
// back to the healthy, non-firing defaults above.
function makeInput({ bot, health, usage, history, personality, now } = {}) {
  const input = {
    bot: bot === undefined ? { id: 'bot-test', name: '测试伙伴' } : bot,
    health: health === undefined ? defaultHealth() : health,
    usage: usage === undefined ? defaultUsage() : usage,
    history: history === undefined ? defaultHistory() : history,
    now: now === undefined ? NOW : now,
  };
  if (personality !== undefined) input.personality = personality;
  return input;
}

function intentsOf(result) {
  return result.suggestions.map((suggestion) => suggestion.intentId);
}

async function run() {
  const results = [];
  async function check(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  }

  await check('catalog is a frozen 12-intent list including acknowledge_only, versioned at 1', () => {
    assert.equal(SUGGESTION_CATALOG_VERSION, 1);
    assert.equal(INTENTS.length, 12);
    assert.ok(INTENTS.includes('acknowledge_only'));
    assert.equal(new Set(INTENTS).size, 12, 'no duplicate intents');
    assert.ok(Object.isFrozen(INTENTS));
    const result = evaluateBot(makeInput({}));
    assert.equal(result.catalogVersion, 1);
  });

  await check('binding_invalid targets binding owner and never diagnoses expired credentials', () => {
    const health = defaultHealth();
    health.layers.binding = { status: 'unhealthy', detailCode: 'binding_invalid' };
    const result = evaluateBot(makeInput({ health }));
    assert.deepEqual(intentsOf(result), ['acknowledge_only']);
    const suggestion = result.suggestions[0];
    assert.equal(suggestion.severity, 'critical');
    assert.ok(suggestion.evidence.includes('health.layers.binding.status=unhealthy'));
    assert.ok(suggestion.evidence.includes('health.layers.binding.detailCode=binding_invalid'));
    assert.equal(suggestion.reasonClass, 'binding_invalid');
    assert.equal(suggestion.handler.target, 'executor-binding');
    assert.equal(suggestion.owner, 'executorService');
    assert.equal(suggestion.dedupeKey, 'bot-test:acknowledge_only:acknowledge_only');
  });

  await check('rule 1: healthy binding or a different detailCode stays silent', () => {
    const healthy = defaultHealth();
    healthy.layers.binding = { status: 'healthy', detailCode: 'binding_invalid' };
    assert.ok(!intentsOf(evaluateBot(makeInput({ health: healthy }))).includes('credential_refresh'));
    const other = defaultHealth();
    other.layers.binding = { status: 'unhealthy', detailCode: 'binding_expired' };
    const result = evaluateBot(makeInput({ health: other }));
    assert.ok(!intentsOf(result).includes('credential_refresh'));
    assert.equal(result.suggestions.length, 1);
    assert.equal(result.suggestions[0].intentId, 'acknowledge_only');
  });

  await check('rule 2: unhealthy model with samples24h>=3 yields critical rebind_model', () => {
    const health = defaultHealth();
    health.layers.model = { status: 'unhealthy', detailCode: 'model_unsupported' };
    const history = defaultHistory();
    history.model = { ...history.model, samples24h: 3, availability24h: 0.4, availability72h: 0.6, latencyP95Ms24h: 900, lastStatus: 'down' };
    const result = evaluateBot(makeInput({ health, history }));
    assert.deepEqual(intentsOf(result), ['rebind_model']);
    assert.equal(result.suggestions[0].severity, 'critical');
    assert.ok(result.suggestions[0].evidence.includes('history.model.samples24h=3'));
  });

  await check('rule 2: 2 samples is below the bar and degraded is not unhealthy', () => {
    const health = defaultHealth();
    health.layers.model = { status: 'unhealthy', detailCode: 'model_unsupported' };
    const sparse = defaultHistory();
    sparse.model = { ...sparse.model, samples24h: 2, availability24h: 0.5, availability72h: 0.5, latencyP95Ms24h: 100, lastStatus: 'down' };
    assert.ok(!intentsOf(evaluateBot(makeInput({ health, history: sparse }))).includes('rebind_model'));
    const degraded = defaultHealth();
    degraded.layers.model = { status: 'degraded', detailCode: 'model_unsupported' };
    const rich = defaultHistory();
    rich.model = { ...rich.model, samples24h: 50, availability24h: 0.8, availability72h: 0.8, latencyP95Ms24h: 100, lastStatus: 'ok' };
    assert.ok(!intentsOf(evaluateBot(makeInput({ health: degraded, history: rich }))).includes('rebind_model'));
  });

  await check('rule 3: restUntil in the future yields warn retry_backoff_tuning', () => {
    const health = defaultHealth();
    health.restUntil = NOW + 1000;
    const result = evaluateBot(makeInput({ health }));
    assert.deepEqual(intentsOf(result), ['retry_backoff_tuning']);
    assert.equal(result.suggestions[0].severity, 'warn');
    assert.ok(result.suggestions[0].evidence.includes('health.restUntil=' + String(NOW + 1000)));
  });

  await check('rule 3 boundary: restUntil equal to now is not a cooldown', () => {
    const health = defaultHealth();
    health.restUntil = NOW;
    const result = evaluateBot(makeInput({ health }));
    assert.ok(!intentsOf(result).includes('retry_backoff_tuning'));
    assert.deepEqual(intentsOf(result), ['acknowledge_only']);
  });

  await check('rule 3: two 429-class incidents within 24h fire, one does not, and 25h-old does not count', () => {
    const two = defaultHistory();
    two.incidents = [
      { modelIdentityKey: 'fixture-current-identity', startedAt: NOW - 2 * HOUR_MS, endedAt: NOW - HOUR_MS, peakStatus: 'down', errorClass: 'http_429' },
      { modelIdentityKey: 'fixture-current-identity', startedAt: NOW - 3 * HOUR_MS, endedAt: NOW - 2 * HOUR_MS, peakStatus: 'degraded', errorClass: 'http_429' },
    ];
    const fired = evaluateBot(makeInput({ history: two }));
    assert.deepEqual(intentsOf(fired), ['retry_backoff_tuning']);
    assert.ok(fired.suggestions[0].evidence.includes('history.incidents(24h,errorClass~429)=2'));

    const one = defaultHistory();
    one.incidents = [
      { modelIdentityKey: 'fixture-current-identity', startedAt: NOW - 2 * HOUR_MS, endedAt: NOW - HOUR_MS, peakStatus: 'down', errorClass: 'http_429' },
    ];
    assert.ok(!intentsOf(evaluateBot(makeInput({ history: one }))).includes('retry_backoff_tuning'));

    const stalePair = defaultHistory();
    stalePair.incidents = [
      { modelIdentityKey: 'fixture-current-identity', startedAt: NOW - 25 * HOUR_MS, endedAt: NOW - 24 * HOUR_MS, peakStatus: 'down', errorClass: 'http_429' },
      { modelIdentityKey: 'fixture-current-identity', startedAt: NOW - 2 * HOUR_MS, endedAt: NOW - HOUR_MS, peakStatus: 'down', errorClass: 'http_429' },
    ];
    assert.ok(!intentsOf(evaluateBot(makeInput({ history: stalePair }))).includes('retry_backoff_tuning'));
  });

  await check('rule 4: unknown executor outcome maps to warn acknowledge_only with the executor hint', () => {
    const unverified = defaultHealth();
    unverified.layers.harness = { status: 'unverified', detailCode: 'executor_outcome_unknown' };
    const a = evaluateBot(makeInput({ health: unverified }));
    assert.deepEqual(intentsOf(a), ['acknowledge_only']);
    assert.equal(a.suggestions[0].severity, 'warn');
    assert.ok(a.suggestions[0].bodyZh.includes('原执行记录'));
    assert.ok(a.suggestions[0].bodyZh.includes('记录核对结果'));

    const unhealthy = defaultHealth();
    unhealthy.layers.harness = { status: 'unhealthy', detailCode: 'executor_outcome_unknown' };
    assert.deepEqual(intentsOf(evaluateBot(makeInput({ health: unhealthy }))), ['acknowledge_only']);

    const healthyCode = defaultHealth();
    healthyCode.layers.harness = { status: 'healthy', detailCode: 'executor_outcome_unknown' };
    assert.ok(!intentsOf(evaluateBot(makeInput({ health: healthyCode }))).some((id) => id !== 'acknowledge_only'));

    const otherCode = defaultHealth();
    otherCode.layers.harness = { status: 'unverified', detailCode: 'not_checked' };
    assert.deepEqual(intentsOf(evaluateBot(makeInput({ health: otherCode }))), ['acknowledge_only']);
    assert.ok(!evaluateBot(makeInput({ health: otherCode })).suggestions[0].bodyZh.includes('原执行记录'));
  });

  await check('rule 5: stale receipt maps to info acknowledge_only asking for a re-check', () => {
    const health = defaultHealth();
    health.stale = true;
    const result = evaluateBot(makeInput({ health }));
    assert.deepEqual(intentsOf(result), ['acknowledge_only']);
    assert.equal(result.suggestions[0].severity, 'info');
    assert.ok(result.suggestions[0].bodyZh.includes('重新运行健康检测'));
    assert.ok(result.suggestions[0].evidence.includes('health.stale=true'));
  });

  await check('rule 6: tokens with zero metered runs maps to info acknowledge_only, metering note', () => {
    const usage = { ...defaultUsage(), totalTokens: 5000, meteredRuns: 0 };
    const result = evaluateBot(makeInput({ usage }));
    assert.deepEqual(intentsOf(result), ['acknowledge_only']);
    assert.equal(result.suggestions[0].severity, 'info');
    assert.ok(result.suggestions[0].bodyZh.includes('上报'));
    assert.ok(result.suggestions[0].evidence.includes('usage.totalTokens=5000'));
    assert.ok(result.suggestions[0].evidence.includes('usage.meteredRuns=0'));

    const metered = evaluateBot(makeInput({ usage: { ...defaultUsage(), totalTokens: 5000, meteredRuns: 1 } }));
    assert.ok(!metered.suggestions[0].bodyZh.includes('上报链路'));
    const zeroTokens = evaluateBot(makeInput({ usage: { ...defaultUsage(), totalTokens: 0, meteredRuns: 0 } }));
    assert.ok(!zeroTokens.suggestions[0].bodyZh.includes('上报链路'));
  });

  await check('rule 7: archive_idle fires only after strictly more than 30 idle days with zero replies', () => {
    const usage = { ...defaultUsage(), botReplies: 0, lastActiveAt: NOW - 30 * DAY_MS - 1 };
    const fired = evaluateBot(makeInput({ usage }));
    assert.deepEqual(intentsOf(fired), ['archive_idle']);
    assert.equal(fired.suggestions[0].severity, 'info');
    assert.ok(fired.suggestions[0].evidence.includes('idleDays=30'));

    const exact = evaluateBot(makeInput({ usage: { ...defaultUsage(), botReplies: 0, lastActiveAt: NOW - 30 * DAY_MS } }));
    assert.ok(!intentsOf(exact).includes('archive_idle'));

    const chatty = evaluateBot(makeInput({ usage: { ...defaultUsage(), botReplies: 3, lastActiveAt: NOW - 40 * DAY_MS } }));
    assert.ok(!intentsOf(chatty).includes('archive_idle'));
  });

  await check('rule 8: persona_alignment fires only for the fully healthy challenger echo', () => {
    const usage = { ...defaultUsage(), botReplies: 5, userMessages: 0 };
    const fired = evaluateBot(makeInput({ usage, personality: { mbti: 'ENTP', interactionStyle: 'challenger' } }));
    assert.deepEqual(intentsOf(fired), ['persona_alignment']);
    assert.equal(fired.suggestions[0].severity, 'info');
    assert.ok(fired.suggestions[0].bodyZh.includes('反驳型'));
    assert.ok(fired.suggestions[0].bodyZh.includes('确认注入是否过强'));
    assert.ok(fired.suggestions[0].evidence.includes('usage.userMessages=0'));

    const availability = defaultHistory();
    availability.model = { ...availability.model, samples24h: 10, availability24h: 0.99, availability72h: 1, latencyP95Ms24h: 100, lastStatus: 'ok' };
    const notPerfect = evaluateBot(makeInput({ usage, history: availability, personality: { mbti: 'ENTP', interactionStyle: 'challenger' } }));
    assert.ok(!intentsOf(notPerfect).includes('persona_alignment'));

    const withUser = evaluateBot(makeInput({
      usage: { ...defaultUsage(), botReplies: 5, userMessages: 1 },
      personality: { mbti: 'ENTP', interactionStyle: 'challenger' },
    }));
    assert.ok(!intentsOf(withUser).includes('persona_alignment'));

    const supporter = evaluateBot(makeInput({
      usage,
      personality: { mbti: 'ISFJ', interactionStyle: 'supporter' },
    }));
    assert.ok(!intentsOf(supporter).includes('persona_alignment'));

    const quiet = evaluateBot(makeInput({
      usage: { ...defaultUsage(), botReplies: 0 },
      personality: { mbti: 'ENTP', interactionStyle: 'challenger' },
    }));
    assert.ok(!intentsOf(quiet).includes('persona_alignment'));
  });

  await check('rule 9: ongoing incident within 24h with partners warns partner_pairing', () => {
    const usage = { ...defaultUsage(), partnerCount: 2 };
    const history = defaultHistory();
    history.partnerIncidents = [
      { startedAt: NOW - HOUR_MS, endedAt: null, peakStatus: 'down', errorClass: 'boom' },
    ];
    const fired = evaluateBot(makeInput({ usage, history }));
    assert.deepEqual(intentsOf(fired), ['partner_pairing']);
    assert.equal(fired.suggestions[0].severity, 'warn');
    assert.ok(fired.suggestions[0].bodyZh.includes('谨慎派单'));

    const old = defaultHistory();
    old.partnerIncidents = [{ startedAt: NOW - 25 * HOUR_MS, endedAt: null, peakStatus: 'down', errorClass: 'boom' }];
    assert.ok(!intentsOf(evaluateBot(makeInput({ usage, history: old }))).includes('partner_pairing'));

    const ended = defaultHistory();
    ended.partnerIncidents = [{ startedAt: NOW - HOUR_MS, endedAt: NOW - 30 * 60000, peakStatus: 'down', errorClass: 'boom' }];
    assert.ok(!intentsOf(evaluateBot(makeInput({ usage, history: ended }))).includes('partner_pairing'));

    const solo = evaluateBot(makeInput({ usage: { ...defaultUsage(), partnerCount: 0 }, history }));
    assert.ok(!intentsOf(solo).includes('partner_pairing'));
  });

  await check('rule 10: a clean bill yields a single generic acknowledge_only', () => {
    const result = evaluateBot(makeInput({}));
    assert.deepEqual(intentsOf(result), ['acknowledge_only']);
    const suggestion = result.suggestions[0];
    assert.equal(suggestion.severity, 'info');
    assert.deepEqual(suggestion.evidence, []);
    assert.ok(suggestion.bodyZh.includes('未发现需要处理的问题'));
    assert.equal(suggestion.titleEn, 'Nothing to handle');
  });

  await check('acknowledge_only dedupe keeps one: rules 5/6/10 together keep the stale re-check', () => {
    const health = defaultHealth();
    health.stale = true;
    const usage = { ...defaultUsage(), totalTokens: 100, meteredRuns: 0 };
    const result = evaluateBot(makeInput({ health, usage }));
    assert.equal(result.suggestions.length, 1);
    const kept = result.suggestions[0];
    assert.equal(kept.intentId, 'acknowledge_only');
    assert.equal(kept.severity, 'info');
    assert.ok(kept.bodyZh.includes('重新运行健康检测'));
    assert.ok(!kept.bodyZh.includes('未发现需要处理的问题'));
    assert.ok(!('ackRank' in kept));
  });

  await check('acknowledge_only dedupe keeps one: rule 4 beats rule 5 and rule 10', () => {
    const health = defaultHealth();
    health.stale = true;
    health.layers.harness = { status: 'unverified', detailCode: 'executor_outcome_unknown' };
    const result = evaluateBot(makeInput({ health }));
    assert.equal(result.suggestions.length, 1);
    const kept = result.suggestions[0];
    assert.equal(kept.severity, 'warn');
    assert.ok(kept.bodyZh.includes('原执行记录'));
    assert.ok(!('ackRank' in kept));
    assert.equal(result.suppressed.length, 0);
  });

  await check('freshness gate: receipt older than 7 days suppresses all but archive_idle as stale_receipt', () => {
    const health = defaultHealth();
    health.checkedAt = NOW - 8 * DAY_MS;
    health.layers.binding = { status: 'unhealthy', detailCode: 'binding_invalid' };
    const usage = { ...defaultUsage(), partnerCount: 2, botReplies: 0, lastActiveAt: NOW - 40 * DAY_MS };
    const history = defaultHistory();
    history.partnerIncidents = [{ startedAt: NOW - HOUR_MS, endedAt: null, peakStatus: 'down', errorClass: 'boom' }];
    const result = evaluateBot(makeInput({ health, usage, history }));
    assert.deepEqual(intentsOf(result), ['archive_idle']);
    assert.equal(result.suppressed.length, 2);
    for (const entry of result.suppressed) {
      assert.equal(entry.reason, 'stale_receipt');
      assert.ok(entry.intentId === 'acknowledge_only' || entry.intentId === 'partner_pairing');
    }

    // Exactly 7 days is still fresh; without a critical present the warn and
    // info candidates both survive untouched.
    const boundary = defaultHealth();
    boundary.checkedAt = NOW - 7 * DAY_MS;
    const atBoundary = evaluateBot(makeInput({ health: boundary, usage, history }));
    assert.deepEqual(intentsOf(atBoundary), ['partner_pairing', 'archive_idle']);
    assert.equal(atBoundary.suppressed.length, 0);
  });

  await check('severity gate: a critical shadows info-level notes but keeps warn', () => {
    const health = defaultHealth();
    health.layers.binding = { status: 'unhealthy', detailCode: 'binding_invalid' };
    const usage = { ...defaultUsage(), partnerCount: 2, botReplies: 0, lastActiveAt: NOW - 40 * DAY_MS };
    const history = defaultHistory();
    history.partnerIncidents = [{ startedAt: NOW - HOUR_MS, endedAt: null, peakStatus: 'down', errorClass: 'boom' }];
    const result = evaluateBot(makeInput({ health, usage, history }));
    assert.deepEqual(intentsOf(result), ['acknowledge_only', 'partner_pairing']);
    assert.equal(result.suppressed.length, 1);
    assert.equal(result.suppressed[0].intentId, 'archive_idle');
    assert.equal(result.suppressed[0].reason, 'shadowed_by_critical');
    assert.ok(!('ackRank' in result.suppressed[0]));
  });

  await check('cooldown gate: 48h window suppresses as cooldown and honors the exact boundary', () => {
    const health = defaultHealth();
    health.layers.binding = { status: 'unhealthy', detailCode: 'binding_invalid' };
    const input = makeInput({ health });
    const finding = evaluateBot(input).suggestions[0];
    const cooldownKey = finding.cooldownKey;

    const recent = evaluateBot(input, { cooldowns: new Map([[cooldownKey, NOW - HOUR_MS]]) });
    assert.deepEqual(recent.suggestions, []);
    assert.equal(recent.suppressed.length, 1);
    assert.equal(recent.suppressed[0].reason, 'cooldown');
    assert.equal(recent.suppressed[0].intentId, 'acknowledge_only');
    assert.equal(recent.suppressed[0].state, 'snoozed');
    assert.equal(recent.suppressed[0].mutedUntil, NOW + 47 * HOUR_MS);

    const asObject = evaluateBot(input, { cooldowns: { [cooldownKey]: NOW - HOUR_MS } });
    assert.equal(asObject.suppressed.length, 1);
    assert.equal(asObject.suppressed[0].reason, 'cooldown');

    const exact = evaluateBot(input, { cooldowns: new Map([[cooldownKey, NOW - 48 * HOUR_MS]]) });
    assert.deepEqual(intentsOf(exact), ['acknowledge_only']);

    const otherIntent = evaluateBot(input, { cooldowns: new Map([['bot-test:rebind_model', NOW]]) });
    assert.deepEqual(intentsOf(otherIntent), ['acknowledge_only']);
  });

  await check('budget gate: keeps top 3 by severity then catalog order, rest suppressed as budget', () => {
    const health = defaultHealth();
    health.stale = true;
    health.restUntil = NOW + 1000;
    const usage = { ...defaultUsage(), partnerCount: 2, botReplies: 0, lastActiveAt: NOW - 40 * DAY_MS };
    const history = defaultHistory();
    history.partnerIncidents = [{ startedAt: NOW - HOUR_MS, endedAt: null, peakStatus: 'down', errorClass: 'boom' }];
    const result = evaluateBot(makeInput({ health, usage, history }));
    assert.deepEqual(intentsOf(result), ['retry_backoff_tuning', 'partner_pairing', 'archive_idle']);
    assert.equal(result.suppressed.length, 1);
    assert.equal(result.suppressed[0].intentId, 'acknowledge_only');
    assert.equal(result.suppressed[0].reason, 'budget');
  });

  await check('invalid bot id fails closed with invalid_bot', () => {
    const bad = evaluateBot(makeInput({ bot: { id: 'no way', name: 'x' } }));
    assert.deepEqual(bad, {
      suggestions: [],
      suppressed: [],
      catalogVersion: 1,
      reason: 'invalid_bot',
    });
    const missing = evaluateBot(makeInput({ bot: null }));
    assert.equal(missing.reason, 'invalid_bot');
    const noBot = evaluateBot({});
    assert.equal(noBot.reason, 'invalid_bot');
  });

  await check('missing or malformed fields never throw', () => {
    assert.doesNotThrow(() => evaluateBot(null));
    assert.equal(evaluateBot(undefined).reason, 'invalid_bot');
    const garbage = evaluateBot(makeInput({
      health: 'bad',
      usage: 'nope',
      history: { model: 'x', incidents: 42 },
      personality: [1, 2],
      now: 'later',
    }));
    assert.equal(garbage.catalogVersion, 1);
    assert.deepEqual(intentsOf(garbage), ['acknowledge_only']);
    const weirdBot = evaluateBot(makeInput({ bot: { id: 'constructor' } }));
    assert.equal(weirdBot.reason, 'invalid_bot');
  });

  await check('copy is templated bilingually and bodies embed the evidence facts', () => {
    const health = defaultHealth();
    health.layers.binding = { status: 'unhealthy', detailCode: 'binding_invalid' };
    const result = evaluateBot(makeInput({ health }));
    const suggestion = result.suggestions[0];
    assert.ok(/[一-龥]/.test(suggestion.titleZh));
    assert.equal(typeof suggestion.titleEn, 'string');
    assert.ok(suggestion.titleEn.length > 0);
    assert.ok(suggestion.bodyZh.includes('health.layers.binding.detailCode=binding_invalid'));
    assert.ok(suggestion.bodyZh.includes('依据：'));
    assert.ok(suggestion.bodyEn.includes('Evidence:'));
    assert.ok(suggestion.bodyEn.includes('health.layers.binding.status=unhealthy'));
    for (const entry of result.suggestions.concat(result.suppressed)) {
      assert.ok(INTENTS.includes(entry.intentId), 'catalog-closed intent: ' + entry.intentId);
      for (const field of ['titleZh', 'titleEn', 'bodyZh', 'bodyEn', 'dedupeKey', 'severity', 'evidence']) {
        assert.ok(field in entry, 'missing field ' + field);
      }
    }
  });

  await check('HC09 structured HTTP classes select precise owner routes without copying raw errors', () => {
    for (const [httpStatus, reasonClass, intentId, target] of [
      [401, 'auth_failed', 'credential_refresh', 'provider-credentials'],
      [403, 'auth_failed', 'credential_refresh', 'provider-credentials'],
      [429, 'http_429', 'retry_backoff_tuning', 'probe-backoff'],
      [503, 'provider_failure', 'acknowledge_only', 'model-settings'],
    ]) {
      const health = defaultHealth();
      health.identityKey = 'current-identity';
      health.layers.model = { status: 'unhealthy', detailCode: 'api_error', httpStatus };
      health.checks = [{ id: 'hello', status: 'fail', detailCode: 'api_error', httpStatus, phase: 'hello', receiptId: 'receipt-1', error: 'sk-secret-provider-body' }];
      const result = evaluateBot(makeInput({ health }));
      const finding = result.suggestions.find((row) => row.reasonClass === reasonClass);
      assert(finding, 'missing ' + reasonClass);
      assert.equal(finding.intentId, intentId);
      assert.equal(finding.handler.target, target);
      assert(finding.evidence.includes('httpStatus=' + httpStatus));
      assert(finding.evidence.includes('phase=hello'));
      assert(finding.evidence.includes('receiptId=receipt-1'));
      assert(!JSON.stringify(result).includes('sk-secret-provider-body'));
      assert(!intentsOf(result).includes('rebind_model'), 'specific HTTP failure must not produce generic rebinding advice');
    }
  });

  await check('HC08 revision and mute scope bind exact identity, binding revision and original run', () => {
    const health = defaultHealth();
    health.identityKey = 'identity-1'; health.bindingRevision = 1;
    health.layers.harness = { status: 'unverified', detailCode: 'executor_outcome_unknown' };
    health.execution = { unknownOutcome: true, runId: 'original-run', requestId: 'original-request', routeKey: 'local-owner' };
    const input = makeInput({ health });
    const finding = evaluateBot(input).suggestions[0];
    assert.equal(finding.handler.kind, 'owner_run');
    assert.equal(finding.handler.target, 'original-run');
    assert.equal(finding.target.runId, 'original-run');
    assert.equal(finding.target.requestId, 'original-request');
    assert.equal(finding.target.bindingRevision, '1');
    assert.equal(finding.state, 'pending');
    assert.equal(finding.requiresOwnerReceipt, true);
    assert(!finding.bodyEn.includes('run once'));
    const muted = evaluateBot(input, { cooldowns: { [finding.cooldownKey]: NOW - HOUR_MS } });
    assert.equal(muted.suppressed[0].state, 'snoozed');
    assert.equal(muted.suppressed[0].reason, 'cooldown');
    assert.equal(muted.suggestions.length, 0);
    const oldLegacy = evaluateBot(input, { cooldowns: { 'bot-test:acknowledge_only': NOW - HOUR_MS } });
    assert.equal(oldLegacy.suggestions.length, 1, 'identity-free legacy mute is not a current-target action');
    health.identityKey = 'identity-2';
    const changed = evaluateBot(input, { cooldowns: { [finding.cooldownKey]: NOW - HOUR_MS } });
    assert.equal(changed.suggestions.length, 1);
    assert.notEqual(changed.suggestions[0].revision, finding.revision);
    health.identityKey = 'identity-1'; health.bindingRevision = 2;
    assert.notEqual(evaluateBot(input).suggestions[0].revision, finding.revision);
    health.bindingRevision = 1; health.checkedAt = NOW + 1;
    assert.notEqual(evaluateBot(input).suggestions[0].revision, finding.revision, 'a new observation cannot inherit a prior processed receipt');
  });

  await check('HC07 old identity history cannot ground current rebinding, persona or 429 advice', () => {
    const health = defaultHealth(); health.identityKey = 'new-identity';
    health.layers.model = { status: 'unhealthy' };
    const history = defaultHistory();
    history.model.identityKey = 'old-identity';
    history.incidents = [1, 2].map((i) => ({ startedAt: NOW - i * HOUR_MS, endedAt: null, modelIdentityKey: 'old-identity', errorClass: 'http_429' }));
    const result = evaluateBot(makeInput({ health, history, usage: { ...defaultUsage(), userMessages: 0 }, personality: { interactionStyle: 'challenger' } }));
    assert(!intentsOf(result).includes('rebind_model'));
    assert(!intentsOf(result).includes('retry_backoff_tuning'));
    assert(!intentsOf(result).includes('persona_alignment'));
  });

  await check('HC09 current bot binding layer and missing config are distinct from authentication', () => {
    const health = defaultHealth();
    health.layers.bot = { status: 'unhealthy', detailCode: 'binding_invalid' };
    health.layers.model = { status: 'unhealthy', detailCode: 'no_model' };
    const result = evaluateBot(makeInput({ health }));
    assert(!intentsOf(result).includes('credential_refresh'));
    assert(result.suggestions.some((row) => row.reasonClass === 'binding_invalid'));
    assert(result.suggestions.some((row) => row.reasonClass === 'config_missing'));
    assert(result.suggestions.every((row) => row.state === 'pending'));
    health.layers.model = { status: 'healthy' };
    health.layers.bot.httpStatus = 401;
    health.checks = [{ id: 'binding', status: 'fail', detailCode: 'binding_invalid', httpStatus: 401 }];
    assert(!intentsOf(evaluateBot(makeInput({ health }))).includes('credential_refresh'), 'a binding owner HTTP response is not model authentication evidence');
  });

  await check('H1 review: missing current identity never admits old model samples or incidents', () => {
    for (const identityKey of ['', undefined]) {
      const health = defaultHealth(); health.identityKey = identityKey;
      health.layers.model = { status: 'unhealthy' };
      const history = defaultHistory();
      history.model = { identityKey: 'old-identity', identityScope: 'selected_identity', samples24h: 8, availability24h: 1 };
      history.incidents = [1, 2].map((i) => ({ modelIdentityKey: 'old-identity', source: 'manual', startedAt: NOW - i * HOUR_MS, errorClass: 'http_429' }));
      const result = evaluateBot(makeInput({ health, history, usage: { ...defaultUsage(), userMessages: 0 }, personality: { interactionStyle: 'challenger' } }));
      assert(!intentsOf(result).includes('rebind_model'));
      assert(!intentsOf(result).includes('retry_backoff_tuning'));
      assert(!intentsOf(result).includes('persona_alignment'));
    }
  });

  await check('H1 review: an exact identity with an unscoped or mixed denominator is insufficient', () => {
    for (const identityScope of [undefined, 'all_identities', 'unidentified']) {
      const health = defaultHealth(); health.identityKey = 'current-identity';
      health.layers.model = { status: 'unhealthy' };
      const history = defaultHistory();
      history.model = { identityKey: 'current-identity', identityScope, samples24h: 8, availability24h: 1 };
      const result = evaluateBot(makeInput({ health, history }));
      assert(!intentsOf(result).includes('rebind_model'));
    }
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((results) => {
    for (const line of results) console.log(line);
    if (results.some((line) => line.startsWith('FAIL'))) process.exitCode = 1;
  });
}
