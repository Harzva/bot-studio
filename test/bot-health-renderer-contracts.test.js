'use strict';

// Execute the production controller against its IPC boundaries. This harness
// does not render pixels or claim native/App acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-health-center.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 16; i += 1) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const bot = (id, extra = {}) => ({ id, name: id, status: 'healthy', overall: 'healthy', identityKey: 'current', ...extra });

function controller(bridge = {}, documentOverrides = {}) {
  const window = { grokbot: bridge };
  const document = { querySelector: () => null, activeElement: null, contains: () => false, ...documentOverrides };
  const instrumented = source.replace('root.OpenBotHealthCenter = { open: open, close: closeDialog };',
    'root.OpenBotHealthCenter = { open: open, close: closeDialog }; root.contract = {state:state,dom:dom,runQueue:runQueue,close:closeDialog,tabCount:tabCount,providerLamp:providerLamp,harnessLamp:harnessLamp,classifyExternalIssue:classifyExternalIssue,loadTrend:loadTrend,paintTrend:paintTrend,loadSuggestions:loadSuggestions,performSuggestionAction:performSuggestionAction,targetStamp:targetStamp,suggestionState:suggestionState,schedulerStatusText:schedulerStatusText,applyResult:applyResult};');
  vm.runInNewContext(instrumented, { window, document, console, setTimeout, clearTimeout, Promise, Date });
  return { window, api: window.contract };
}

test('HC10 attention is the union of abnormal, stale and unverified items in current scope', () => {
  const { api } = controller();
  api.state.rows = [bot('good-1'), bot('good-2'), bot('good-3'), bot('bad', { status: 'unhealthy', overall: 'unhealthy' }),
    bot('degraded', { status: 'degraded', overall: 'degraded' }), bot('unobserved', { status: 'unchecked', overall: 'unchecked' })];
  assert.equal(api.tabCount('bots'), 3);
  api.state.focusBotId = 'unobserved';
  assert.equal(api.tabCount('bots'), 1);
  api.state.focusBotId = 'good-1';
  assert.equal(api.tabCount('bots'), 0);
  api.state.harnesses = [{ lamp: 'ok' }, { lamp: 'unknown' }];
  assert.equal(api.tabCount('harness'), 1);
  api.state.providers = [{ id: 'mixed', models: [{ status: 'healthy' }, { status: 'unprobed' }] }];
  assert.equal(api.providerLamp(api.state.providers[0]), 'unknown');
  assert.equal(api.tabCount('providers'), 1);
});

test('HC05 manual waves share one batch id and finalize exactly once after every receipt settles', async () => {
  const calls = [], ends = [], pending = [];
  const { api } = controller({
    botHealthCheck: (id, options) => { calls.push({ id, ...options }); const d = deferred(); pending.push(d); return d.promise; },
    botHealthCheckBatchEnd: input => { ends.push(input); return Promise.resolve({ ok: true }); },
  });
  api.state.rows = ['a', 'b', 'c', 'd'].map(id => bot(id));
  api.runQueue(api.state.rows);
  assert.equal(calls.length, 2);
  assert.equal(api.state.running, 2);
  api.dom.overlay = { hidden: false, setAttribute: () => {} };
  api.close();
  assert.equal(api.state.running, 2, 'closing a panel must not erase a still-running batch');
  api.runQueue(api.state.rows);
  assert.equal(calls.length, 2);
  pending[0].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(ends.length, 0);
  pending[1].reject(new Error('fixture network failure'));
  await flush();
  assert.equal(calls.length, 4);
  pending[2].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
  assert.equal(ends.length, 0);
  pending[3].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
  assert.equal(ends.length, 1);
  assert(calls.every(call => call.batchId && call.batchId === ends[0].batchId));
  assert.equal(api.state.running, 0);
  api.runQueue([api.state.rows[0]]);
  assert.notEqual(calls[4].batchId, calls[0].batchId);
  pending[4].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
});

test('HC07 old identity suggestion/history responses cannot replace a newly selected identity', async () => {
  const suggestionRequests = [], historyRequests = [];
  const { api } = controller({
    botHealthSuggestions: () => { const d = deferred(); suggestionRequests.push(d); return d.promise; },
    botHealthHistory: () => { const d = deferred(); historyRequests.push(d); return d.promise; },
  });
  api.state.rows = [bot('same-name')];
  api.loadSuggestions('same-name'); api.loadTrend('same-name');
  api.state.rows[0].identityKey = 'new-identity';
  api.loadSuggestions('same-name'); api.loadTrend('same-name');
  suggestionRequests[0].resolve({ bots: [{ botId: 'same-name', suggestions: [{ intentId: 'old' }] }] });
  historyRequests[0].resolve({ layers: { model: { summary: { identityKey: 'current' } } } });
  await flush();
  assert.equal(api.state.suggestions['same-name'].loading, true);
  assert.equal(api.state.trends['same-name'].loading, true);
  suggestionRequests[1].resolve({ bots: [{ botId: 'same-name', suggestions: [{ intentId: 'current' }] }] });
  historyRequests[1].resolve({ layers: { model: { summary: { identityKey: 'new-identity' } } } });
  await flush();
  assert.equal(api.state.suggestions['same-name'].data.suggestions[0].intentId, 'current');
  assert.equal(api.state.trends['same-name'].data.layers.model.summary.identityKey, 'new-identity');
});

test('HC08 failed mute, changed revision and owner rejection cannot be shown as resolved', async () => {
  const calls = [];
  const { api } = controller({ botHealthSuggestionAction: input => { calls.push(input); return Promise.resolve({ ok: false, message: 'owner rejected' }); } });
  api.state.rows = [bot('a')];
  const suggestion = { intentId: 'credential_refresh', revision: 'rev-1', state: 'pending', target: { identityKey: 'current' } };
  const cache = { target: api.targetStamp(api.state.rows[0]), data: { suggestions: [suggestion] } };
  api.state.suggestions.a = cache;
  api.performSuggestionAction('a', suggestion, 'snooze', cache);
  await flush();
  assert.equal(suggestion.state, 'pending');
  assert(Object.values(api.state.suggestionActions)[0].message.includes('owner rejected'));
  api.state.rows[0].identityKey = 'changed';
  api.performSuggestionAction('a', suggestion, 'verify', cache);
  await flush();
  assert.equal(calls.length, 1, 'old target must not be submitted to an owner action');
  assert.equal(api.suggestionState({ state: 'resolved' }), 'pending_verify');
  assert.equal(api.suggestionState({ state: 'snoozed' }), 'snoozed');
});

test('HC08 unknown outcome only inspects original owner; it creates no new model request', async () => {
  let checks = 0; const actions = [], navigations = [];
  const { api, window } = controller({
    botHealthCheck: () => { checks += 1; return Promise.resolve({}); },
    botHealthSuggestionAction: input => { actions.push(input); return Promise.resolve({ ok: true, state: 'handling', navigation: { botId: 'unknown', runId: 'original-run', requestId: 'original-request' } }); },
  });
  window.OpenBotHealthOwnerBridge = () => ({ openHandler: navigation => { navigations.push(navigation); return true; } });
  api.state.rows = [bot('unknown', { execution: { unknownOutcome: true, runId: 'original-run' } })];
  api.runQueue(api.state.rows);
  const suggestion = { intentId: 'acknowledge_only', revision: 'unknown-rev', target: { identityKey: 'current' }, state: 'pending', handler: { kind: 'owner_run' } };
  const cache = { target: api.targetStamp(api.state.rows[0]), data: { suggestions: [suggestion] } };
  api.state.suggestions.unknown = cache;
  api.performSuggestionAction('unknown', suggestion, 'open_handler', cache);
  await flush();
  assert.equal(checks, 0);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'open_handler');
  assert.equal(navigations[0].runId, 'original-run');
  assert.equal(suggestion.state, 'handling');
});

test('HC06 recovery reconfirmation and save failures remain visible as stopped', () => {
  const { api } = controller();
  api.state.scheduler = { enabled: false, requiresReconfirmation: true };
  assert(api.schedulerStatusText().includes('重新确认'));
  api.state.scheduler = { enabled: false, persistFailed: true };
  assert(api.schedulerStatusText().includes('未保存'));
});

for (const missingKind of ['missing', 'explicit-empty']) {
  test('H1 review: renderer rejects model-key binding/Harness history when layer identity is ' + missingKind, () => {
    const summaryNodes = { binding: { textContent: '' }, harness: { textContent: '' }, model: { textContent: '' } };
    const section = { querySelector: selector => {
      const layer = selector.match(/data-trend-layer="([^"]+)"/)[1];
      return { querySelector: kind => kind === '.ob-health-trendsummary' ? summaryNodes[layer] : null };
    } };
    const { api } = controller({}, { querySelector: () => section });
    const row = bot('scope-unknown');
    if (missingKind === 'explicit-empty') row.layerIdentityKeys = { binding: '', harness: '' };
    api.state.rows = [row];
    api.state.trends[row.id] = { target: api.targetStamp(row), data: { layers: Object.fromEntries(['binding', 'harness', 'model'].map(layer => [layer, {
      summary: { identityKey: 'current', identityScope: 'selected_identity', samples24h: 8, availability24h: 1 },
    }])) } };
    api.paintTrend(row.id);
    assert(summaryNodes.binding.textContent.includes('身份范围未确认'));
    assert(summaryNodes.harness.textContent.includes('身份范围未确认'));
    assert(summaryNodes.model.textContent.includes('100%'));
  });
}

test('H1 review: every queued dispatch revalidates a snapshot that changed to unknown', async () => {
  const calls = [], ends = [], pending = [];
  const { api } = controller({
    botHealthCheck: id => { calls.push(id); const d = deferred(); pending.push(d); return d.promise; },
    botHealthCheckBatchEnd: input => { ends.push(input); return Promise.resolve({ ok: true }); },
  });
  api.state.rows = ['a', 'b', 'c'].map(id => bot(id));
  api.runQueue(api.state.rows);
  api.state.rows = api.state.rows.map(row => row.id === 'c' ? bot('c', { execution: { unknownOutcome: true } }) : row);
  pending[0].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
  assert.deepEqual(calls, ['a', 'b'], 'C changed to unknown while queued and must never emit check IPC');
  assert.equal(ends.length, 0, 'B is still in flight');
  pending[1].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
  assert.equal(ends.length, 1);
  assert.equal(api.state.running, 0);
});

test('H1 review: queue admission freezes target identity before a mutable queued row changes', async () => {
  const calls = [], pending = [];
  const { api } = controller({ botHealthCheck: id => { calls.push(id); const d = deferred(); pending.push(d); return d.promise; } });
  api.state.rows = ['a', 'b', 'c'].map(id => bot(id));
  api.runQueue(api.state.rows);
  api.state.rows[2].identityKey = 'replacement-identity';
  pending[0].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
  assert.deepEqual(calls, ['a', 'b'], 'a queued request must not silently retarget a changed identity');
  pending[1].resolve({ health: { status: 'healthy', identityKey: 'current' } });
  await flush();
});

test('H1 review: an explicit empty check identity clears the old identity and cached evidence', () => {
  const { api } = controller();
  api.state.rows = [bot('identity-lost', { layerIdentityKeys: { model: 'current' } })];
  api.state.trends['identity-lost'] = { old: true };
  api.state.suggestions['identity-lost'] = { old: true };
  api.applyResult('identity-lost', { status: 'unverified', identityKey: '', layers: {} });
  assert.equal(api.state.rows[0].identityKey, '');
  assert.equal(api.state.rows[0].layerIdentityKeys.model, '');
  assert.equal(api.state.trends['identity-lost'], undefined);
  assert.equal(api.state.suggestions['identity-lost'], undefined);
  api.state.rows = [bot('identity-lost', { layers: { model: { status: 'healthy', identityKey: 'old-layer-key' } } })];
  api.applyResult('identity-lost', { status: 'unverified', identityKey: '', checkedAt: null });
  assert.equal(api.state.rows[0].layerIdentityKeys.model, '');
  assert.equal(api.state.rows[0].layers.model.status, 'unchecked');
  assert.equal(api.state.rows[0].checkedAt, null, 'an unknown observation must not receive a fresh synthetic timestamp');
});

for (const change of ['deleted', 'cooling']) {
  test('H1 review: queued ' + change + ' target is revalidated even when a fresh check was requested', async () => {
    const calls = [], pending = [], ends = [];
    const { api } = controller({
      botHealthCheck: id => { calls.push(id); const d = deferred(); pending.push(d); return d.promise; },
      botHealthCheckBatchEnd: input => { ends.push(input); return Promise.resolve({ ok: true }); },
    });
    api.state.rows = ['a', 'b', 'c'].map(id => bot(id));
    api.runQueue(api.state.rows, { force: true });
    if (change === 'deleted') api.state.rows = api.state.rows.filter(row => row.id !== 'c');
    else api.state.rows[2].restUntil = Date.now() + 60000;
    pending[0].resolve({ health: { status: 'healthy', identityKey: 'current' } });
    await flush();
    assert.deepEqual(calls, ['a', 'b']);
    pending[1].resolve({ health: { status: 'healthy', identityKey: 'current' } });
    await flush();
    assert.equal(ends.length, 1);
  });
}

test('H1 review: force does not bypass an initial cooldown', () => {
  let checks = 0;
  const { api } = controller({ botHealthCheck: () => { checks += 1; return Promise.resolve({}); } });
  api.state.rows = [bot('cooling', { restUntil: Date.now() + 60000 })];
  api.runQueue(api.state.rows, { force: true });
  assert.equal(checks, 0);
});

test('R14 harnessLamp maps non-Studio harness failures to warn while preserving Studio wiring faults and unprobed unknown', () => {
  const { api } = controller();
  assert.equal(api.harnessLamp({ lamp: 'bad', detailCodes: ['executor_outcome_unknown'], members: [] }), 'warn');
  assert.equal(api.harnessLamp({ lamp: 'bad', detailCodes: ['binary_missing'], members: [] }), 'warn');
  assert.equal(api.harnessLamp({ lamp: 'bad', detailCodes: ['harness_locked'], members: [] }), 'bad');
  assert.equal(api.harnessLamp({ lamp: 'bad', detailCodes: ['harness_detection_unavailable'], members: [] }), 'bad');
  assert.equal(api.harnessLamp({ lamp: 'unknown', detailCodes: ['native_login_unverified'], members: [] }), 'unknown');

  api.state.rows = [
    bot('bot_binding_bad', { status: 'unhealthy', overall: 'unhealthy', layers: { bot: { status: 'unhealthy' }, harness: { status: 'healthy' } } }),
    bot('bot_detection_bad', { status: 'unhealthy', overall: 'unhealthy', layers: { bot: { status: 'healthy' }, harness: { status: 'unhealthy', detailCode: 'harness_detection_unavailable' } } })
  ];
  assert.equal(api.classifyExternalIssue(api.state.rows[1]).faultOwner, 'studio');
  assert.equal(
    api.harnessLamp({ lamp: 'bad', detailCodes: [], members: [{ botId: 'bot_binding_bad', status: 'unhealthy' }] }),
    'bad'
  );
});
