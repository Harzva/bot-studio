'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { layerIdentityKey } = require('../src/bot-health-views');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function section(start, end) {
  const at = source.indexOf(start), until = source.indexOf(end, at + start.length);
  assert(at >= 0 && until > at, 'actual main contract must exist');
  return source.slice(at, until);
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
  vm.runInNewContext(section('function persistHealthSuggestionAction(', 'const executionTarget =') +
    section("  handle('bot-health:history',", "  handle('bot-health:providers',"), c);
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
  const code = section('    const normBaseUrl =', '    const repairedItems = [];') +
    '\n({ inspectIdentityHealth, routeBrokenOrCooling, healthyApiRouteFor, brokenCredentials, coolingCredentials });';
  const helpers = vm.runInNewContext(code, ctx);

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
