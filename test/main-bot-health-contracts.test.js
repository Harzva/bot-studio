'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { layerIdentityKey } = require('../src/bot-health-views');
const { registerBotsTasksIpc } = require('../src/main-domains/ipc-bots-tasks');
const { createSmartRouteDomain } = require('../src/main-domains/smart-route');
const smartRouteSource = fs.readFileSync(require.resolve('../src/main-domains/smart-route'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function section(start, end, sourceText = source) {
  const at = sourceText.indexOf(start), until = sourceText.indexOf(end, at + start.length);
  assert(at >= 0 && until > at, 'actual main contract must exist');
  return sourceText.slice(at, until);
}
test('health probe cancellation uses Bot ownership, preserving in-flight requests across unrelated state saves', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const c = { crypto, AbortController, currentState: { bots: [{ id: 'owned' }] },
    macComputerTurnAuthorities: new Map(), streams: new Map(), toolRuns: new Map(), healthChecks: new Map(),
    profileWriteBlocked: false, executionClosing: false,
    checkBotHealth: async (_botId, options) => { c.signal = options.signal; await pending; return { ok: true }; } };
  vm.runInNewContext(section('function cancelInvalidToolRuns(', 'function cancelDeletedBotTasks(') +
    section('async function managedBotHealthProbe(', '// One read model shared'), c);
  const probe = c.managedBotHealthProbe('owned');
  assert.equal(c.healthChecks.size, 1);
  c.cancelInvalidToolRuns(); assert.equal(c.signal.aborted, false, 'ordinary state save must not cancel a live Bot probe');
  const legacy = new AbortController(); c.healthChecks.set('owned', legacy);
  c.currentState.bots = []; c.cancelInvalidToolRuns();
  assert.equal(c.signal.aborted, true); assert.equal(legacy.signal.aborted, true);
  release(); await probe; assert.equal(c.healthChecks.size, 1); c.healthChecks.clear();
});
test('only a local native unprobed harness may inspect the local executor catalogue', async () => {
  let calls = 0;
  const c = { botHealthWiring: () => c.wiring, executorCatalog: { list: async () => { calls++; return { executors: [{ id: 'agent:codex', available: true }] }; } } };
  vm.runInNewContext(section('async function probeBotHarness(', '// History records'), c);
  for (const code of ['remote_unprobed', 'external_unsupported', 'pending_approval']) {
    c.wiring = { ok: false, status: 'unverified', detailCode: code };
    assert.equal((await c.probeBotHarness({ agent: { id: 'codex' } })).detailCode, code);
  }
  assert.equal(calls, 0);
  c.wiring = { ok: false, status: 'unverified', detailCode: 'native_unprobed' };
  assert.equal((await c.probeBotHarness({ agent: { id: 'codex' } })).detailCode, 'native_login_unverified');
  assert.equal(calls, 1);
});
function fixture({ failWrite = false } = {}) {
  const bot = { id: 'owned_bot', providerId: 'owned_provider', executorBinding: { revision: 4 } };
  const row = { id: bot.id, identityKey: 'owned-model', bindingRevision: '4',
    layerIdentityKeys: { binding: 'owned-binding', harness: 'owned-harness' }, execution: { status: 'unknown', runId: 'owned-run' } };
  const finding = { botId: bot.id, intentId: 'acknowledge_only', revision: 'a'.repeat(24),
    target: { identityKey: row.identityKey, bindingRevision: '4', bindingIdentityKey: 'owned-binding', runId: 'owned-run' },
    evidenceRef: { checkedAt: 10 }, handler: { owner: 'executorService', kind: 'owner_run', target: 'original-run' },
    cooldownKey: bot.id + ':acknowledge_only:' + 'a'.repeat(24) };
  const calls = { writes: [], model: 0, resolves: 0, scope: [] };
  const c = { Map, Date, Object, Number, String, crypto, path, layerIdentityKey, profileWriteBlocked: false, executionClosing: false,
    currentState: { bots: [bot] }, botSuggestionCooldowns: new Map(), botSuggestionActions: new Map(),
    app: { getPath: () => '/owned-fixture' }, validBotId: id => id === bot.id,
    botSuggestions: { INTENTS: ['acknowledge_only'] }, buildBotHealthRows: async () => [row],
    evaluateBotHealthSuggestions: () => ({ suggestions: c.findings, suppressed: [] }),
    findings: [finding], botHealthDescribe: () => ({ identity: {} }),
    botHealthCenter: { inspect: () => c.modelReceipt, check: () => { calls.model++; throw Error('forbidden probe'); } },
    botHealthHistory: {
      summary: (_bot, _layer, scope) => { calls.scope.push(scope); return {}; },
      trend: (_bot, _layer, scope) => { calls.scope.push(scope); return {}; },
      incidents: (_bot, _layer, scope) => { calls.scope.push(scope); return []; },
    },
    executorService: { inspect: () => ({ state: c.ownerState }), resolveUnknown: () => { calls.resolves++; throw Error('forbidden resolution'); } },
    writeJson: (file, value) => { if (failWrite) throw Error('owned disk failure'); calls.writes.push({ file, value }); },
    handle: (name, fn) => { c.handlers[name] = fn; }, handlers: {}, ownerState: { status: 'unknown', runId: 'owned-run' },
  };
  vm.runInNewContext(section('function persistHealthSuggestionAction(', 'const executionTarget ='), c);
  registerBotsTasksIpc({ ctx: c, handle: c.handle });
  const action = (kind, extra = {}) => c.actOnBotHealthSuggestion({ botId: bot.id, intentId: finding.intentId,
    revision: finding.revision, identityKey: row.identityKey, actionId: 'owned-' + kind, kind, ...extra });
  return { c, bot, row, finding, calls, action };
}

test('main history passes exact independent layer identities, source and time to every projection', async () => {
  const x = fixture();
  const result = await x.c.handlers['bot-health:history']({}, { botId: x.bot.id, identityKey: x.row.identityKey, source: 'traffic', from: 10, to: 20 });
  assert.equal(result.ok, true);
  assert.equal(x.calls.scope.length, 9);
  assert.deepEqual(x.calls.scope.map(x => x.modelIdentityKey), ['owned-binding','owned-binding','owned-binding','owned-harness','owned-harness','owned-harness','owned-model','owned-model','owned-model']);
  for (const scope of x.calls.scope) { assert.equal(scope.source, 'traffic'); assert.equal(scope.from, 10); assert.equal(scope.to, 20); }
});
test('main history rejects a replaced target and never turns an explicit missing layer identity into a wildcard', async () => {
  const x = fixture();
  assert.equal((await x.c.handlers['bot-health:history']({}, { botId: x.bot.id, identityKey: 'old-model' })).ok, false);
  assert.equal(x.calls.scope.length, 0);
  x.row.layerIdentityKeys.binding = '';
  await x.c.handlers['bot-health:history']({}, { botId: x.bot.id });
  assert.equal(x.calls.scope[0].modelIdentityKey, '');
  assert.equal(Object.hasOwn(x.calls.scope[0], 'modelIdentityKey'), true);
});
test('acknowledgement and mute commit before success, remain unresolved, and a failed save changes neither map', async () => {
  const x = fixture();
  assert.equal((await x.action('acknowledge')).state, 'acknowledged');
  const muted = await x.action('snooze');
  assert.equal(muted.state, 'snoozed'); assert.equal(muted.resolved, false);
  assert.equal(x.c.botSuggestionCooldowns.has(x.finding.cooldownKey), true);
  const failed = fixture({ failWrite: true });
  assert.equal((await failed.action('snooze')).ok, false);
  assert.equal(failed.c.botSuggestionCooldowns.size, 0); assert.equal(failed.c.botSuggestionActions.size, 0);
});
test('changed revision, changed binding and lost write authority reject actions without persistence or execution', async () => {
  for (const change of [x => { x.finding.revision = 'b'.repeat(24); }, x => { x.row.bindingRevision = '5'; }, x => { x.c.profileWriteBlocked = true; }]) {
    const x = fixture(); change(x);
    const result = await x.action('snooze', { revision: 'a'.repeat(24) });
    assert.equal(result.ok, false); assert.equal(x.calls.writes.length, 0);
    assert.equal(x.calls.model, 0); assert.equal(x.calls.resolves, 0);
  }
});
test('unknown action only navigates its original owner record and verify issues no request or resolution', async () => {
  const x = fixture();
  const opened = await x.action('open_handler');
  assert.equal(opened.navigation.runId, 'owned-run'); assert.equal(opened.navigation.botId, x.bot.id);
  assert.equal(opened.resolved, false);
  const verified = await x.action('verify');
  assert.equal(verified.state, 'pending_verify'); assert.equal(verified.resolved, false);
  assert.equal(x.calls.model, 0); assert.equal(x.calls.resolves, 0);
  x.row.execution.runId = 'foreign-run';
  assert.equal((await x.action('open_handler')).ok, false);
});
test('unrelated healthy model observations never resolve configuration actions', async () => {
  const x = fixture();
  x.finding.handler = { owner: 'config', kind: 'settings', target: 'model-settings' };
  await x.action('open_handler'); x.c.findings = [];
  x.c.modelReceipt = { identityKey: x.row.identityKey, status: 'healthy', checkedAt: 10 };
  assert.equal((await x.action('verify')).state, 'pending_verify', 'old evidence cannot repair itself');
  x.c.modelReceipt.checkedAt = 20;
  const result = await x.action('verify');
  assert.equal(result.state, 'pending_verify'); assert.equal(result.ownerReceipt, undefined);
  x.row.identityKey = 'replacement-model';
  assert.equal((await x.action('verify')).ok, false);
  assert.equal(x.calls.model, 0); assert.equal(x.calls.resolves, 0);
});
test('remote health description never reads or probes local model configuration', () => {
  let localReads = 0;
  const c = { botHealthBinding: () => ({ ok: true }), config: { effective: () => { localReads++; throw Error('wrong execution end'); } } };
  vm.runInNewContext(section('function botHealthDescribe(', 'async function probeBotHarness('), c);
  const out = c.botHealthDescribe({ executionLocation: 'node', providerId: 'local', harness: 'dsh' });
  assert.equal(out.identity, null); assert.equal(out.detailCode, 'remote_unprobed'); assert.equal(localReads, 0);
});

test('inspectIdentityHealth matches trailing-slash and stripped baseUrl receipts across repair-fleet routing', async (t) => {
  const os = require('node:os');
  const { BotHealthCenter, isQuotaOrSubscriptionFailure } = require('../src/bot-health-center');
  const smartRouteEngine = require('../src/smart-route-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-slash-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const botHealthCenter = new BotHealthCenter(dir);

  // 1. Record a 401 receipt under a trailing-slash baseUrl (like config.effective() / botHealthDescribe)
  const slashIdentity = { providerId: 'broken_slash_p', baseUrl: 'http://127.0.0.1:4100/v1/', model: 'm-401', apiKey: 'key-401' };
  await botHealthCenter.check({ id: 'bot_slash_401', toolsEnabled: false }, {
    identity: slashIdentity,
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }); }
  });

  // 2. Record a 429 receipt under a stripped baseUrl
  const coolingIdentity = { providerId: 'cooling_p', baseUrl: 'http://127.0.0.1:4200/v1', model: 'm-429', apiKey: 'key-429' };
  await botHealthCenter.check({ id: 'bot_cool', toolsEnabled: false }, {
    identity: coolingIdentity,
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Rate limit'), { code: 'API_ERROR', status: 429 }); }
  });

  const apiRoutes = [
    { providerId: 'broken_slash_p', baseUrl: 'http://127.0.0.1:4100/v1', model: 'm-401', apiKey: 'key-401' },
    { providerId: 'cooling_p', baseUrl: 'http://127.0.0.1:4200/v1', model: 'm-429', apiKey: 'key-429' },
    { providerId: 'healthy_p', baseUrl: 'http://127.0.0.1:4300/v1', model: 'healthy-model', apiKey: 'key-ok' }
  ];
  const ctx = {
    Set, Map, Date, Number, String, Array, Boolean,
    botHealthCenter,
    isQuotaOrSubscriptionFailure,
    smartRouteEngine,
    currentState: { bots: [] },
    botHealthDescribe: () => null,
    config: { effective: () => null, view: () => ({ profiles: [] }) },
    apiRoutes
  };
  const code = section('const normBaseUrl =', 'const repairedItems = [];', smartRouteSource) +
    '\n({ inspectIdentityHealth, routeBrokenOrCooling, healthyApiRouteFor, brokenCredentials, coolingCredentials });';
  const helpers = vm.runInNewContext(code, { ...ctx, mainCtx: ctx });

  // Stripped route matches trailing-slash 401 receipt
  assert.deepEqual({ ...helpers.inspectIdentityHealth(apiRoutes[0]) }, { broken: true, cooling: false });
  assert.equal(helpers.routeBrokenOrCooling(apiRoutes[0]).broken, true);
  assert.equal(helpers.brokenCredentials.has('http://127.0.0.1:4100/v1|key-401'), true);

  // Trailing-slash identity matches stripped 429 cooling receipt
  assert.deepEqual({ ...helpers.inspectIdentityHealth({ ...coolingIdentity, baseUrl: 'http://127.0.0.1:4200/v1/' }) }, { broken: false, cooling: true });
  assert.equal(helpers.coolingCredentials.has('http://127.0.0.1:4200/v1|key-429'), true);

  // Empty baseUrl does not invent '/'
  assert.deepEqual({ ...helpers.inspectIdentityHealth({ providerId: 'x', baseUrl: '', model: 'm', apiKey: 'k' }) }, { broken: false, cooling: false });

  // healthyApiRouteFor skips broken_slash_p and cooling_p (prefers healthy_p)
  const picked = helpers.healthyApiRouteFor({ id: 'bot_missing', routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true } }, null);
  assert.equal(picked?.providerId, 'healthy_p');
});

test('healthyApiRouteFor returns null when only 401 and 429 routes exist', async (t) => {
  const os = require('node:os');
  const { BotHealthCenter, isQuotaOrSubscriptionFailure } = require('../src/bot-health-center');
  const smartRouteEngine = require('../src/smart-route-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-only-401-429-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const botHealthCenter = new BotHealthCenter(dir);

  await botHealthCenter.check({ id: 'b401', toolsEnabled: false }, {
    identity: { providerId: 'broken_slash_p', baseUrl: 'http://127.0.0.1:4101/v1/', model: 'm-401', apiKey: 'key-401' },
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }); }
  });
  await botHealthCenter.check({ id: 'b429', toolsEnabled: false }, {
    identity: { providerId: 'cooling_slash_p', baseUrl: 'http://127.0.0.1:4201/v1/', model: 'm-429', apiKey: 'key-429' },
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Too Many Requests: insufficient_quota'), { code: 'API_ERROR', status: 429 }); }
  });

  const apiRoutes = [
    { providerId: 'broken_slash_p', baseUrl: 'http://127.0.0.1:4101/v1', model: 'm-401', apiKey: 'key-401' },
    { providerId: 'cooling_slash_p', baseUrl: 'http://127.0.0.1:4201/v1', model: 'm-429', apiKey: 'key-429' }
  ];
  const ctx = {
    Set, Map, Date, Number, String, Array, Boolean,
    botHealthCenter,
    isQuotaOrSubscriptionFailure,
    smartRouteEngine,
    currentState: { bots: [] },
    botHealthDescribe: () => null,
    config: { effective: () => null, view: () => ({ profiles: [] }) },
    apiRoutes
  };
  const code = section('const normBaseUrl =', 'const repairedItems = [];', smartRouteSource) +
    '\n({ healthyApiRouteFor, routeBrokenOrCooling });';
  const helpers = vm.runInNewContext(code, { ...ctx, mainCtx: ctx });
  assert.equal(helpers.routeBrokenOrCooling(apiRoutes[0]).broken, true);
  assert.equal(helpers.routeBrokenOrCooling(apiRoutes[1]).cooling, true);
  const picked = helpers.healthyApiRouteFor({ id: 'bot_missing', routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true } }, null);
  assert.equal(picked, null);
});

test('pickBestIdentityReceipt handles multi-slash fallback and newest checkedAt precedence across rawBase/normBase', async (t) => {
  const os = require('node:os');
  const { BotHealthCenter, isQuotaOrSubscriptionFailure } = require('../src/bot-health-center');
  const smartRouteEngine = require('../src/smart-route-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-precedence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let fakeNow = 1_000_000;
  const botHealthCenter = new BotHealthCenter(dir, { now: () => fakeNow, ttlMs: 600_000 });

  // Older fresh healthy receipt on normBase (t = 1_000_000)
  await botHealthCenter.check({ id: 'b_norm_ok', toolsEnabled: false }, {
    identity: { providerId: 'p1', baseUrl: 'http://127.0.0.1:4301/v1', model: 'm1', apiKey: 'k1' },
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => ({ text: 'OK' })
  });

  // Newer fresh 401 receipt on rawBase with trailing '/' (t = 1_010_000)
  fakeNow = 1_010_000;
  await botHealthCenter.check({ id: 'b_raw_401', toolsEnabled: false }, {
    identity: { providerId: 'p1', baseUrl: 'http://127.0.0.1:4301/v1/', model: 'm1', apiKey: 'k1' },
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }); }
  });

  // Equal-timestamp tie-breaker: rawBase (healthy at t = 1_020_000) vs normBase (401 at t = 1_020_000)
  fakeNow = 1_020_000;
  await botHealthCenter.check({ id: 'b_tie_norm_401', toolsEnabled: false }, {
    identity: { providerId: 'p_tie', baseUrl: 'http://127.0.0.1:4302/v1', model: 'm2', apiKey: 'k2' },
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }); }
  });
  await botHealthCenter.check({ id: 'b_tie_raw_ok', toolsEnabled: false }, {
    identity: { providerId: 'p_tie', baseUrl: 'http://127.0.0.1:4302/v1/', model: 'm2', apiKey: 'k2' },
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => ({ text: 'OK' })
  });

  const ctx = {
    Set, Map, Date: { now: () => fakeNow }, Number, String, Array, Boolean,
    botHealthCenter,
    isQuotaOrSubscriptionFailure,
    smartRouteEngine,
    currentState: { bots: [] },
    botHealthDescribe: () => null,
    config: { effective: () => null, view: () => ({ profiles: [] }) },
    apiRoutes: []
  };
  const code = section('const normBaseUrl =', 'const repairedItems = [];', smartRouteSource) +
    '\n({ inspectIdentityHealth, pickBestIdentityReceipt });';
  const helpers = vm.runInNewContext(code, { ...ctx, mainCtx: ctx });

  // Older fresh normBase healthy must NOT shadow newer fresh rawBase 401 (whether queried via normBase or ///)
  assert.deepEqual({ ...helpers.inspectIdentityHealth({ providerId: 'p1', baseUrl: 'http://127.0.0.1:4301/v1', model: 'm1', apiKey: 'k1' }) }, { broken: true, cooling: false });
  assert.deepEqual({ ...helpers.inspectIdentityHealth({ providerId: 'p1', baseUrl: 'http://127.0.0.1:4301/v1///', model: 'm1', apiKey: 'k1' }) }, { broken: true, cooling: false });
  assert.equal(helpers.pickBestIdentityReceipt({ providerId: 'p1', baseUrl: 'http://127.0.0.1:4301/v1///', model: 'm1', apiKey: 'k1' })?.checkedAt, 1_010_000);

  // Equal checkedAt prefers rawBase
  assert.deepEqual({ ...helpers.inspectIdentityHealth({ providerId: 'p_tie', baseUrl: 'http://127.0.0.1:4302/v1/', model: 'm2', apiKey: 'k2' }) }, { broken: false, cooling: false });
  assert.deepEqual({ ...helpers.inspectIdentityHealth({ providerId: 'p_tie', baseUrl: 'http://127.0.0.1:4302/v1', model: 'm2', apiKey: 'k2' }) }, { broken: true, cooling: false });
});

test('handleSmartRouteAction treats stale 401 receipts consistently across quick-diagnose-fleet, repair-fleet, and repair-bot', async (t) => {
  const os = require('node:os');
  const { BotHealthCenter, isQuotaOrSubscriptionFailure } = require('../src/bot-health-center');
  const smartRouteEngine = require('../src/smart-route-engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-stale-consistency-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let fakeNow = 1_000_000;
  const botHealthCenter = new BotHealthCenter(dir, { now: () => fakeNow, ttlMs: 60_000 });
  const brokenIdentity = { providerId: 'broken_slash_p', baseUrl: 'http://127.0.0.1:4401/v1/', model: 'm-401', apiKey: 'key-401' };

  // Record a 401 receipt at t = 1_000_000, then advance clock past ttlMs so it becomes stale
  await botHealthCenter.check({ id: 'bot_slash_401', toolsEnabled: false }, {
    identity: brokenIdentity,
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }); }
  });
  fakeNow = 2_000_000;
  assert.equal(botHealthCenter.inspect(brokenIdentity).stale, true);

  const profiles = [
    { id: 'broken_slash_p', baseUrl: 'http://127.0.0.1:4401/v1/', apiKey: 'key-401', model: 'm-401' },
    { id: 'healthy_p', baseUrl: 'http://127.0.0.1:4402/v1', apiKey: 'key-ok', model: 'healthy-model' }
  ];
  const makeCtx = (healthCenter) => {
    const state = {
      primaryBotId: 'bot_slash_401',
      hiddenBotIds: [],
      bots: [
        { id: 'bot_slash_401', name: 'Slash Bot', harness: 'dsh', providerId: 'broken_slash_p', model: 'm-401', executorBinding: { schema: 1, executorId: 'dsh', model: 'm-401', revision: 1, generation: 1 }, messages: [] },
        { id: 'bot_claude_missing', name: 'Missing Claude', harness: '', agent: { id: 'claude', name: 'Claude' }, providerId: '', model: '', executorBinding: { schema: 1, executorId: 'agent:claude', model: '', revision: 1, generation: 1 }, messages: [] }
      ]
    };
    const ctx = {
      Set, Map, Date: { now: () => fakeNow }, Number, String, Array, Boolean, Promise, Error, Object, JSON, path,
      assertExecutionOpen: () => {},
      app: { getPath: () => dir },
      botById: id => ctx.currentState.bots.find(b => b.id === id) || null,
      config: {
        effective: (pid) => {
          const p = profiles.find(x => x.id === pid) || profiles[0];
          return { profileId: p.id, apiKey: p.apiKey, baseUrl: p.baseUrl, model: p.model };
        },
        view: () => ({ profiles })
      },
      smartRouteEngine,
      botHealthCenter: healthCenter,
      isQuotaOrSubscriptionFailure,
      botHealthDescribe: (b) => b.providerId ? { identity: { providerId: b.providerId, baseUrl: profiles.find(p => p.id === b.providerId)?.baseUrl || '', model: b.model || '', apiKey: profiles.find(p => p.id === b.providerId)?.apiKey || '' } } : { identity: null },
      executorCatalog: { list: async () => ({ executors: [{ id: 'agent:claude', name: 'Claude', available: false }] }) },
      codexBotHomes: () => ({ listHomes: async () => ({ homes: [] }) }),
      multiCodexHomes: () => null,
      multiCodexBotBusy: () => false,
      executorService: { inspect: () => ({ busy: false, state: { status: 'idle' } }) },
      settingsCommitContext: { assertCurrent: () => {} },
      profileWriteBlocked: false,
      executionClosing: false,
      currentState: state,
      replaceCurrentState: (next) => { ctx.currentState = next; },
      store: { save: (next) => ({ ok: true, state: next }) },
      sendWorkbench: () => {},
      maybeUnlockZeroEffectUnknownBot: async () => false
    };
    Object.assign(ctx, createSmartRouteDomain(ctx));
    return ctx;
  };

  // Under stale 401 receipt: quick-diagnose-fleet, repair-fleet, and repair-bot must agree (never evacuate bot_slash_401 as auth_401 while routing another bot onto broken_slash_p)
  const staleFleetCtx = makeCtx(botHealthCenter);
  const diagStale = await staleFleetCtx.handleSmartRouteAction({ action: 'quick-diagnose-fleet', probeCodex: false });
  assert.equal(diagStale.summary.auth_401, 0);
  const repStale = await staleFleetCtx.handleSmartRouteAction({ action: 'repair-fleet', probeCodex: false });
  assert.equal(repStale.repairedItems.some(i => i.botId === 'bot_slash_401'), false);
  assert.equal(repStale.state.bots.find(b => b.id === 'bot_slash_401').providerId, 'broken_slash_p');

  // Once fresh 401 receipt is recorded: quick-diagnose-fleet flags bot_slash_401 as auth_401, and both repair-fleet and repair-bot evacuate bot_slash_401 AND keep bot_claude_missing off broken_slash_p
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-fresh-401-'));
  t.after(() => fs.rmSync(freshDir, { recursive: true, force: true }));
  const freshCenter = new BotHealthCenter(freshDir, { now: () => fakeNow, ttlMs: 60_000 });
  await freshCenter.check({ id: 'bot_slash_401', toolsEnabled: false }, {
    identity: brokenIdentity,
    binding: { ok: true, executorId: 'dsh' },
    wiring: { ok: true, harness: 'dsh', evidence: 'static' },
    chat: async () => { throw Object.assign(new Error('Unauthorized'), { code: 'API_ERROR', status: 401 }); }
  });
  const freshFleetCtx = makeCtx(freshCenter);
  const diagFresh = await freshFleetCtx.handleSmartRouteAction({ action: 'quick-diagnose-fleet', probeCodex: false });
  assert.equal(diagFresh.summary.auth_401, 1);
  const repFresh = await freshFleetCtx.handleSmartRouteAction({ action: 'repair-fleet', probeCodex: false });
  assert.equal(repFresh.repairedCount, 2);
  assert.equal(repFresh.state.bots.find(b => b.id === 'bot_slash_401').providerId, 'healthy_p');
  assert.equal(repFresh.state.bots.find(b => b.id === 'bot_claude_missing').providerId, 'healthy_p');

  const freshSingleCtx = makeCtx(freshCenter);
  const repSingleMissing = await freshSingleCtx.handleSmartRouteAction({ action: 'repair-bot', botId: 'bot_claude_missing', probeCodex: false });
  assert.equal(repSingleMissing.repairedCount, 1);
  assert.equal(repSingleMissing.state.bots.find(b => b.id === 'bot_claude_missing').providerId, 'healthy_p');
});

function fleetFixture() {
  const route = { providerId: 'ready', model: 'working', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:17191/v1' };
  const counts = { plans: 0, saves: 0 };
  const ctx = {
    currentState: { bots: [] },
    app: { getPath: () => __dirname },
    assertExecutionOpen() {},
    smartRouteEngine: { ...require('../src/smart-route-engine'), discoverSmartApiRoutes: () => [route] },
    config: {
      view: () => ({ profiles: [{ id: 'ready' }] }),
      effective: id => id === 'empty' ? { profileId: id, apiKey: '' } : route
    },
    executorCatalog: { list: async () => ({ executors: ['codex','claude'].map(id => ({ id: 'agent:' + id, available: true })) }) },
    codexBotHomes: () => ({ listHomes: async () => ({ homes: [{ mode: 'default', authState: 'expired' }] }) }),
    executorService: { inspect: () => ({ state: { status: 'idle' }, busy: false }) },
    botById: id => ctx.currentState.bots.find(row => row.id === id),
    multiCodexBotBusy: () => false,
    settingsCommitContext: { assertCurrent() {} },
    replaceCurrentState: next => { ctx.currentState = next; },
    store: { save: () => { counts.saves++; return {ok:true}; } },
    sendWorkbench() {}
  };
  const domain = createSmartRouteDomain(ctx);
  return { ctx, counts, run: (action, fields = {}) => domain.handleSmartRouteAction({action, probeCodex:false, ...fields}) };
}

test('a missing profile cannot stop fleet repair or be mistaken for an idle, unconfigured Bot', async () => {
  const {ctx, counts, run} = fleetFixture();
  const broken = ['missing', 'binding', 'state', 'occupied', 'pending'].map(id => ({ id, harness:'dsh', providerId:'empty', model:'fixed' }));
  const codex = {id:'pinned', agent:{id:'codex'}, executorBinding:{executorId:'agent:codex'}};
  const claude = {id:'ink', agent:{id:'claude'}, executorBinding:{executorId:'agent:claude'},
    messages:[{role:'error', text:'HTTP 401'}]};
  const keep = [...broken, codex, claude];
  const original = structuredClone(keep);
  ctx.currentState.bots = [...keep, {id:'repairable', providerId:'empty', harness:'dsh', model:'fixed'}];
  ctx.multiCodexBotBusy = id => id === 'occupied';
  ctx.executorService.inspect = id => {
    const code = {missing:'PROFILE_NOT_FOUND', binding:'EXECUTOR_BINDING_INVALID', state:'EXECUTOR_STATE_INVALID'}[id];
    if (code) throw Object.assign(new Error('unpublished detail'), {code});
    return {busy:id === 'pending', state:{status:'idle'}};
  };
  const quick = await run('quick-diagnose-fleet');
  const byId = Object.fromEntries(quick.items.map(item => [item.botId, item]));
  for (const [id, category] of Object.entries({missing:'provider_invalid',binding:'binding_invalid',state:'executor_invalid',
    pinned:'auth_401',ink:'auth_401'})) {
    assert.equal(byId[id].category, category);
    assert.equal(byId[id].repairable, false);
    assert.equal(byId[id].autoProtected, false);
    assert.equal(byId[id].hasAlternativeChannel, false);
  }
  assert.doesNotMatch(JSON.stringify(quick), /unpublished detail|一键复用/);
  assert.equal(byId.repairable.repairable, true);
  const result = await run('repair-fleet');
  assert.deepEqual(result.repairedItems.map(i => i.botId), ['repairable']);
  assert.equal(ctx.botById('repairable').providerId, 'ready');
  assert.deepEqual(result.manualItems.map(i => i.category),
    ['provider_invalid','binding_invalid','executor_invalid','busy','busy','auth_401','auth_401']);
  assert.deepEqual(result.state.bots.slice(0,keep.length), original);
  assert.equal(counts.saves,1);
  ctx.executorService.inspect = () => { throw Object.assign(new Error('unexpected'), {code:'STORE_FAILURE'}); };
  await assert.rejects(run('repair-bot',{botId:'missing'}), {code:'STORE_FAILURE'});
  assert.equal(counts.saves,1);
});

test('an account chosen during discovery or a later reconciliation survives an in-progress repair', async () => {
  for (const when of ['catalog','reconcile']) {
    const {ctx, counts, run} = fleetFixture();
    const original = {id:'first', harness:'dsh', providerId:'empty', model:'fixed'};
    const selected = {id:'first', settingsRevision:2, agent:{id:'codex'}, executorBinding:{executorId:'agent:codex'}};
    ctx.currentState.bots = [original, {id:'review', harness:'dsh'}];
    ctx.executorCatalog.list = async () => {
      if (when === 'catalog') ctx.currentState.bots[0] = selected;
      return {executors:[]};
    };
    ctx.executorService.inspect = id => ({busy:false,state:{status:id === 'review' ? 'unknown' : 'idle'}});
    ctx.executorService.reconcileVerifiedNotSent = async () => {
      if (when === 'reconcile') ctx.currentState.bots[0] = selected;
      return false;
    };
    const result = await run('repair-fleet');
    assert.equal(counts.saves,0);
    assert.equal(result.repairedCount,0);
    assert.equal(result.manualItems.find(row=>row.botId==='first').category,'settings_changed');
    assert.deepEqual(ctx.botById('first'), selected);
  }
});

test('saved Claude routes survive missing CLI and catalogue failures without a task or credential lookup', async () => {
  const {ctx, counts, run} = fleetFixture();
  ctx.currentState.bots = [{id:'ink',agent:{id:'claude'},executorBinding:{executorId:'agent:claude'}}];
  ctx.agentRuntime = {claudeRepair:{currentRoute:id => ({configured:id === 'ink'})}};
  ctx.executorCatalog.list = async () => ({executors:[{id:'agent:claude',available:false}]});
  assert.equal((await run('quick-diagnose-fleet')).items[0].repairable, false);
  assert.equal((await run('repair-bot', {botId:'ink'})).manualItems[0].category, 'binary_missing');
  ctx.executorCatalog.list = async () => { throw new Error('could not list installed executors'); };
  assert.equal((await run('quick-diagnose-fleet')).items[0].category,'executor_invalid');
  assert.equal((await run('repair-fleet')).manualItems[0].category, 'executor_invalid');
  assert.equal(counts.saves,0);
  assert.equal(ctx.botById('ink').executorBinding.executorId, 'agent:claude');
});

test('quick diagnosis reads only the matching direct subscriptions, once, without an API key or a model request', async () => {
  const {ctx, counts, run} = fleetFixture();
  const accounts = ['111111111111','222222222222','333333333333','444444444444'].map((id, i) => ({
    id,providerId:'chatgpt-plan_' + id,status:'connected',planEnabled:true,welcomeSeen:i !== 1,
    requiresSignIn:i === 2, ...(i === 3 ? {codexHomeId:'other'} : {})
  }));
  ctx.currentState.bots = accounts.map((row,i) => ({id:'plan_' + i, providerId:row.providerId,model:'fixture-model',
    executorBinding:{executorId:'dsh',model:'fixture-model',transport:null,
      modelSource:{kind:'chatgpt-plan',accountId:row.id,authorizationIdentity:'d'.repeat(64)}}}));
  ctx.multiCodexHomes = () => ({authorization: () => ({
    directAccounts: async () => { counts.plans++; return {available:true, accounts}; }
  })});
  ctx.config.effective = () => assert.fail('must not inspect API credentials for subscriptions');
  const diag = await run('quick-diagnose-fleet');
  assert.equal(counts.plans,1);
  assert.deepEqual(diag.items.map(row=>row.category), ['healthy','healthy','fixed_account','fixed_account']);
  assert.equal(diag.items[1].badgeZh, '订阅已连接');
  assert.equal(diag.items[2].badgeZh, '请核对订阅账号');
  assert.doesNotMatch(JSON.stringify(diag), /chatgpt-plan_|API Key|111111111111/);
  assert.ok(diag.items.every(item => !item.autoProtected && !item.repairable && !item.hasAlternativeChannel));
  ctx.multiCodexHomes = () => { throw new Error('offline'); };
  assert.ok((await run('quick-diagnose-fleet')).items.every(item => item.category === 'fixed_account'));
  await run('repair-fleet');
  assert.equal(counts.saves,0);
});

test('R17 apply-route keeps unverified unknown locked and rejects when executorService reports busy', async t => {
  const smartRouteEngine = require('../src/smart-route-engine');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'openbot-main-apply-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = {
    version: 3,
    primaryBotId: 'bot_unknown',
    bots: [{
      id: 'bot_unknown',
      name: '未知锁 Bot',
      harness: 'dsh',
      model: 'deepseek-flash',
      providerId: 'healthy_p',
      executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 1, generation: 1 },
      executorState: { status: 'unknown', runId: 'run_unverified', dispatch: {} }
    }]
  };
  let busyFlag = false;
  const ctx = {
    Set, Map, Date, Number, String, Array, Boolean, Promise, Error, Object, JSON, path,
    assertExecutionOpen: () => {},
    app: { getPath: () => dir },
    botById: id => ctx.currentState.bots.find(b => b.id === id) || null,
    config: {
      effective: () => ({ profileId: 'healthy_p', apiKey: 'sk-ok', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' }),
      view: () => ({ profiles: [{ id: 'healthy_p', name: 'DS', apiKey: 'sk-ok', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' }] })
    },
    smartRouteEngine,
    multiCodexBotBusy: () => false,
    executorService: { inspect: () => ({ busy: busyFlag, state: { status: 'unknown' } }) },
    settingsCommitContext: { assertCurrent: () => {} },
    currentState: state,
    replaceCurrentState: next => { ctx.currentState = next; },
    store: { save: next => ({ ok: true, state: next }) },
    sendWorkbench: () => {},
    maybeUnlockZeroEffectUnknownBot: async () => false
  };
  Object.assign(ctx, createSmartRouteDomain(ctx));

  await assert.rejects(
    () => ctx.handleSmartRouteAction({ action: 'apply-route', botId: 'bot_unknown', routeKind: 'dual-auto' }),
    { code: 'EXECUTOR_OUTCOME_UNKNOWN' }
  );
  assert.equal(ctx.currentState.bots[0].executorState.status, 'unknown');
  await assert.rejects(
    () => ctx.handleSmartRouteAction({ action: 'apply-route', botId: 'bot_unknown', routeKind: 'unlock-unknown', confirmed: true }),
    { code: 'EXECUTOR_REVIEW_REQUIRED' }
  );
  assert.equal(ctx.currentState.bots[0].executorState.runId, 'run_unverified');

  busyFlag = true;
  await assert.rejects(
    () => ctx.handleSmartRouteAction({ action: 'apply-route', botId: 'bot_unknown', routeKind: 'dual-auto' }),
    { code: 'EXECUTOR_BUSY' }
  );
});
