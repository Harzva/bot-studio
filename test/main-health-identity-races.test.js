'use strict';
// Regression fixtures exercise actual main, center, scheduler and transport.
// Only fetch is controlled; no provider or real user profile is accessed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(root + '/main.js', 'utf8');
const renderer = fs.readFileSync(root + '/renderer/openbot-health-center.js', 'utf8');
const index = fs.readFileSync(root + '/renderer/index.html', 'utf8');
const { BotHealthCenter, identityOf } = require(root + '/src/bot-health-center');
const { BotHealthScheduler } = require(root + '/src/bot-health-scheduler');
const { evaluateBot, INTENTS } = require(root + '/src/bot-suggestions');
const { agentProjection, layerIdentityKey } = require(root + '/src/bot-health-views');
const { writeJson } = require(root + '/src/persistence');
const llm = require(root + '/src/llm');
function part(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, 'exact production section must exist: ' + start);
  return source.slice(a, b);
}
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const emit = (name, verdict, evidence) => console.log(JSON.stringify({ case: name, verdict, ...evidence }));
function controller(bridge = {}) {
  const window = { grokbot: bridge }, document = { querySelector: () => null, activeElement: null, contains: () => false };
  const marker = 'root.OpenBotHealthCenter = { open: open, close: closeDialog };';
  assert(renderer.includes(marker));
  vm.runInNewContext(renderer.replace(marker, marker + 'root.audit={state,runQueue,applyResult,targetStamp,canCheck};'),
    { window, document, console, setTimeout, clearTimeout, Promise, Date });
  return window.audit;
}
function mainHealthContext(dir, initialBot) {
  const bot = initialBot || { id: 'audit_bot', name: 'Audit', harness: 'dsh', toolsEnabled: true, providerId: 'fixture', model: '' };
  const binding = { schema: 1, executorId: bot.agent ? 'agent:codex' : 'dsh', transport: bot.agent ? 'appserver' : null,
    model: '', revision: 4, generation: 1 };
  const ctx = { crypto, Date, Number, String, Object, Map, Promise, AbortController, path, fs, layerIdentityKey, profileWriteBlocked: false, executionClosing: false,
    currentState: { bots: [bot] },
    effective: { apiKey: 'fixture-old-key', baseUrl: 'https://old.example.invalid/v1', model: 'old-model', profileId: 'fixture' },
    binding, ownerState: { status: 'idle', runId: 'old-run' },
    config: { effective: () => ({ ...ctx.effective }) },
    executorService: { binding: () => structuredClone(ctx.binding), inspect: () => ({ binding: structuredClone(ctx.binding), state: structuredClone(ctx.ownerState) }) },
    agents: { getSpec: () => ({ id: 'codex' }) }, agentDriver: { describeAgentDriver: () => ({ id: 'dsh' }) },
    dshHost: null, executorCatalog: null, botHealthCenter: new BotHealthCenter(dir),
    historyRecords: [], botHealthHistory: { record: item => ctx.historyRecords.push(item) }, llm,
  };
  vm.runInNewContext(part(main, 'function botHealthBinding(', '// Probe lifetimes share') +
    part(main, 'function botHealthOwnerContext(', 'function evaluateBotHealthSuggestions(') +
    part(main, 'function botApiModel(', 'function currentApiDispatch('), ctx);
  return ctx;
}
function ownedDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-health-races-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
for (const timing of ['before-probe', 'after-hello-config', 'after-hello-permission', 'during-reservation', 'stable']) {
  test('actual request boundary keeps original identity and authority: ' + timing, async t => {
    const dir = ownedDir(t), ctx = mainHealthContext(dir), sent = [];
    const previousFetch = globalThis.fetch;
    const change = () => { ctx.effective = { ...ctx.effective, apiKey: 'changed', model: 'changed-model', baseUrl: 'https://changed.invalid/v1' }; };
    globalThis.fetch = async (url, req) => {
      const body = JSON.parse(req.body); sent.push({ url, body });
      if (timing === 'after-hello-config') change();
      if (timing === 'after-hello-permission') ctx.currentState.bots[0].permissionRevision = 1;
      return new Response(JSON.stringify({ choices: [{ message: body.tools
        ? { tool_calls: [{ function: { name: 'health_ping', arguments: '{"ok":true}' } }] }
        : { content: 'hello fixture' } }] }), { headers: { 'content-type': 'application/json' } });
    };
    const scheduler = new BotHealthScheduler({ dir }); await scheduler.ready;
    try {
      const admission = { ...scheduler.manualAdmission({ batchId: 'identity-' + timing }) };
      const original = { ...ctx.effective, providerId: 'fixture' };
      if (timing === 'before-probe') queueMicrotask(change);
      if (timing === 'during-reservation') {
        const reserve = admission.requestBoundary.reserve;
        admission.requestBoundary = { ...admission.requestBoundary, reserve: (...args) => { const id = reserve(...args); change(); return id; } };
      }
      const out = await ctx.checkBotHealth('audit_bot', admission);
      assert.equal(sent.length, timing === 'stable' ? 2 : timing.startsWith('after-hello') ? 1 : 0);
      assert(sent.every(x => x.body.model === original.model && x.url.startsWith(original.baseUrl)));
      assert.equal(out.health.identityKey, identityOf(original));
      assert.equal(out.health.status === 'healthy', timing === 'stable');
      if (timing === 'during-reservation') assert.equal(admission.requestBoundary.summary().httpRequests, 0);
    } finally { globalThis.fetch = previousFetch; scheduler.stopManual(); scheduler.stop(); await scheduler.dispose(); }
  });
}
test('late observation retains original binding, run and checkedAt', t => {
  const ctx = mainHealthContext(ownedDir(t)), old = ctx.botHealthOwnerContext(ctx.currentState.bots[0]);
  const health = { ...old, identityKey: 'old-model-key', checkedAt: Date.now() - 1000,
    layers: { bot: { status: 'healthy' }, harness: { status: 'healthy' }, model: { status: 'healthy' } },
    checks: [{ id: 'hello', status: 'pass', ms: 10 }] };
  ctx.binding = { ...ctx.binding, revision: 5 }; ctx.ownerState = { status: 'running', runId: 'new-run' };
  ctx.recordBotHealthHistory('audit_bot', health);
  const event = ctx.historyRecords.find(r => r.layer === 'binding');
  assert.equal(event.modelIdentityKey, old.layerIdentityKeys.binding); assert.equal(event.runId, 'old-run'); assert.equal(event.at, health.checkedAt);
});
test('remote node selection and resolved endpoint both invalidate binding and harness scopes', t => {
  const ctx = mainHealthContext(ownedDir(t), { id: 'audit_bot', harness: 'dsh', executionLocation: 'node', nodeHostId: 'host-A' });
  let host = 'resolved-A', url = 'https://node-a.invalid';
  ctx.remoteExecution = { resolvedBotHost: () => host, statusForBot: () => ({ nodeId: 'alias', url }) };
  let previous = ctx.botHealthOwnerContext(ctx.currentState.bots[0]);
  for (const mutate of [() => { ctx.currentState.bots[0].nodeHostId = 'host-B'; }, () => { host = 'resolved-B'; }, () => { url = 'https://node-b.invalid'; }]) {
    mutate(); const current = ctx.botHealthOwnerContext(ctx.currentState.bots[0]);
    for (const layer of ['binding', 'harness']) assert.notEqual(current.layerIdentityKeys[layer], previous.layerIdentityKeys[layer]);
    previous = current;
  }
});
test('native unknown reaches all health consumers and keeps its original run handler', t => {
  const ctx = mainHealthContext(ownedDir(t), { id: 'audit_bot', harness: 'agent:codex', toolsEnabled: false, agent: { id: 'codex', transport: 'appserver' } });
  ctx.ownerState = { status: 'unknown', runId: 'native-original', execution: { routeKey: 'owned-route' } };
  const row = { ...ctx.botHealthCenter.rows(ctx.currentState.bots, ctx.botHealthDescribe)[0], ...ctx.botHealthOwnerContext(ctx.currentState.bots[0]) };
  assert.equal(row.execution.unknownOutcome, true);
  assert(agentProjection({ rows: [row] })[0].blockingReasons.includes('execution_unknown'));
  assert.equal(controller().canCheck(row), false);
  const finding = evaluateBot({ bot: ctx.currentState.bots[0], health: row, now: Date.now() }).suggestions.find(x => x.handler.kind === 'owner_run');
  assert(finding); assert.equal(finding.target.runId, 'native-original'); assert.equal(finding.target.routeKey, 'owned-route');
});
test('health owner navigation refuses replacement binding after delayed inspection', async () => {
  let bot = { id: 'audit_bot', executorBinding: { revision: 4 } }, opened = 0;
  const pending = defer(), window = { OpenBotHealthCenter: { close() {} } };
  const c = { window, botById: () => bot, selectVisibleBot: () => true,
    bridge: { inspectExecutor: () => pending.promise }, openExecutorPickerForBot: () => { opened++; return true; } };
  vm.runInNewContext(part(index, 'window.OpenBotHealthOwnerBridge = function(){', 'function normalizeProfile('), c);
  const opening = window.OpenBotHealthOwnerBridge().openHandler({ botId: bot.id, kind: 'owner_run', runId: 'old-run', bindingRevision: '4' });
  bot = { id: bot.id, executorBinding: { revision: 5 } };
  pending.resolve({ ok: true, botId: bot.id, binding: { revision: 4 }, state: { runId: 'old-run' } });
  assert.equal(await opening, false); assert.equal(opened, 0);
});
