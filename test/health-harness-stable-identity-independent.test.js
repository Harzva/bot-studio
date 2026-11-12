'use strict';
// Independent identity delta: actual main projection, actual ExecutorService
// success revisions, actual persisted history and actual suggestion action gate.
// No App, provider, credentials or subprocess execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { ExecutorService } = require('../src/executor-service');
const { openBotHealthHistory } = require('../src/bot-health-history');
const botSuggestions = require('../src/bot-suggestions');
const { layerIdentityKey } = require('../src/bot-health-views');
const { validBotId } = require('../src/persistence');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function part(start, end) {
  const a = main.indexOf(start), b = main.indexOf(end, a + start.length);
  assert(a >= 0 && b > a); return main.slice(a, b);
}
const ownerCode = part('function botHealthOwnerContext(', 'function evaluateBotHealthSuggestions(');
const actionCode = part('function evaluateBotHealthSuggestions(', 'const executionTarget =');
function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-independent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
function context({ bot, binding, state, service } = {}) {
  const ctx = { crypto, bot: bot || { id: 'audit_bot', harness: 'native', executionLocation: 'local', agent: { id: 'codex', transport: 'appserver', model: 'model-a' } },
    binding: binding || { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'model-a', revision: 0, generation: 2,
      codexHomeId: 'home-a', codexHomeIdentity: 'volume:inode-a' },
    state: state || { status: 'idle', runId: 'run-old' },
    route: { host: 'host-a', nodeId: 'node-a', url: 'https://node-a.invalid' } };
  // Return the same objects deliberately: a projection must not delete or
  // mutate the authority owner's revision even if an adapter shares a snapshot.
  ctx.executorService = service || { inspect: () => ({ binding: ctx.binding, state: ctx.state }) };
  ctx.remoteExecution = { resolvedBotHost: () => ctx.route.host, statusForBot: () => ({ nodeId: ctx.route.nodeId, url: ctx.route.url }) };
  vm.createContext(ctx); vm.runInContext(ownerCode, ctx);
  ctx.read = () => ctx.botHealthOwnerContext(ctx.bot);
  return ctx;
}
const scope = ctx => ({ modelIdentityKey: ctx.read().layerIdentityKeys.harness, source: 'traffic' });
const sample = (ctx, index, now, status = 'ok') => ({ botId: ctx.bot.id, layer: 'harness', status, source: 'traffic',
  observationId: 'business-' + index + ':harness', runId: 'business-' + index, phase: 'execution',
  at: now - 1000 + index, modelIdentityKey: ctx.read().layerIdentityKeys.harness });

test('four actual successful owner runs increment revision but retain one current history scope across reopen', async t => {
  const dir = profile(t), now = Date.now();
  let data = { bots: [{ id: 'audit_bot', name: 'Audit', model: 'model-a', harness: 'dsh', agent: null,
    permissionRevision: 0, settingsRevision: 0, executionLocation: 'local', messages: [], memory: {} }] };
  let callbacks = 0;
  const service = new ExecutorService({
    catalog: { bindingForBot: bot => ({ executorId: bot.harness, model: bot.model, transport: null }),
      preflight: async req => ({ id: req.executorId, kind: 'api', harness: req.executorId, model: req.model, agent: null, transport: null }) },
    getState: () => data, commitState: value => { data = structuredClone(value); return { ok: true }; },
    authorize: () => true, checkpoint: async bot => ({ schema: 'owned/1', botId: bot.id, sha256: 'unchanged' }),
    execute: async () => { callbacks++; return { text: 'owned-local-result' }; },
  });
  const ctx = context({ bot: data.bots[0], service }), history = openBotHealthHistory(dir, { now: () => now });
  const initial = ctx.read(), bindingKeys = new Set(), harnessKeys = new Set();
  for (let i = 0; i < 4; i++) {
    const captured = ctx.read(); bindingKeys.add(captured.layerIdentityKeys.binding); harnessKeys.add(captured.layerIdentityKeys.harness);
    const event = sample(ctx, i, now);
    await service.run({ botId: ctx.bot.id, runId: 'business-' + i });
    assert.equal(service.binding(ctx.bot.id).revision, i + 1); assert.equal(service.binding(ctx.bot.id).generation, 0);
    assert.equal(history.record(event).recorded, true);
  }
  const current = ctx.read(); harnessKeys.add(current.layerIdentityKeys.harness);
  assert.equal(callbacks, 4); assert.equal(bindingKeys.size, 4); assert.equal(harnessKeys.size, 1);
  assert.notEqual(current.layerIdentityKeys.binding, initial.layerIdentityKeys.binding); assert.equal(current.bindingRevision, '4');
  assert.equal(history.summary(ctx.bot.id, 'harness', scope(ctx)).eventCount24h, 4);
  const file = path.join(dir, 'bot-health-history.json'), before = fs.readFileSync(file);
  const reopened = openBotHealthHistory(dir, { now: () => now });
  assert.equal(reopened.summary(ctx.bot.id, 'harness', scope(ctx)).eventCount24h, 4);
  assert.equal(reopened.summary(ctx.bot.id, 'harness', scope(ctx)).sources24h.traffic, 4);
  assert.deepEqual(reopened.events.map(row => row.runId), ['business-0', 'business-1', 'business-2', 'business-3']);
  assert.deepEqual(fs.readFileSync(file), before, 'Read/reopen must not relabel historical events');
});

test('stop-shaped unknown traffic remains unknown while revision-only changes retain all four observations', t => {
  const ctx = context(), now = Date.now(), dir = profile(t), history = openBotHealthHistory(dir, { now: () => now });
  for (const [i, revision, status] of [[0, 0, 'ok'], [1, 1, 'ok'], [2, 2, 'unknown'], [3, 2, 'ok']]) {
    ctx.binding.revision = revision; assert.equal(history.record(sample(ctx, i, now, status)).recorded, true);
  }
  ctx.binding.revision = 3;
  const result = history.summary(ctx.bot.id, 'harness', scope(ctx));
  assert.equal(result.eventCount24h, 4); assert.equal(result.unknownEvents24h, 1); assert.equal(result.knownEvents24h, 3);
  assert.equal(result.availability24h, null, 'Four observations are not a sufficient availability sample');
  const reopened = openBotHealthHistory(dir, { now: () => now });
  assert.equal(reopened.summary(ctx.bot.id, 'harness', scope(ctx)).unknownEvents24h, 1);
});

for (const [name, mutate] of [
  ['executor', x => { x.binding.executorId = 'agent:claude'; }],
  ['transport', x => { x.binding.transport = 'cli'; }],
  ['model', x => { x.binding.model = 'model-b'; }],
  ['Home id', x => { x.binding.codexHomeId = 'home-b'; }],
  ['Home filesystem identity', x => { x.binding.codexHomeIdentity = 'volume:inode-b'; }],
  ['connection id', x => { x.binding.connectionId = 'connection-b'; }],
  ['connection revision', x => { x.binding.connectionRevision = 2; }],
  ['generation', x => { x.binding.generation++; }],
  ['configured harness', x => { x.bot.harness = 'different-harness'; }],
  ['agent configuration', x => { x.bot.agent = { ...x.bot.agent, model: 'different-model' }; }],
  ['selected host', x => { x.bot.nodeHostId = 'host-b'; }],
  ['resolved host', x => { x.route.host = 'host-b'; }],
  ['resolved node', x => { x.route.nodeId = 'node-b'; }],
  ['endpoint', x => { x.route.url = 'https://node-b.invalid'; }],
]) test('real identity change isolates prior history: ' + name, t => {
  const ctx = context(), now = Date.now(), history = openBotHealthHistory(profile(t), { now: () => now });
  ctx.bot.executionLocation = 'node'; ctx.bot.nodeHostId = 'host-a';
  const old = ctx.read(); assert.equal(history.record(sample(ctx, 0, now)).recorded, true);
  mutate(ctx); const next = ctx.read();
  assert.notEqual(next.layerIdentityKeys.harness, old.layerIdentityKeys.harness);
  assert.equal(history.summary(ctx.bot.id, 'harness', scope(ctx)).eventCount24h, 0);
  assert.equal(history.summary(ctx.bot.id, 'harness', { modelIdentityKey: old.layerIdentityKeys.harness, source: 'traffic' }).eventCount24h, 1);
});

test('projection keeps owner snapshots intact and does not clear unknown state', () => {
  const ctx = context({ state: { status: 'unknown', runId: 'unknown-run', execution: { routeKey: 'original-route' } } });
  const before = structuredClone({ binding: ctx.binding, state: ctx.state });
  const observed = ctx.read();
  assert.deepEqual({ binding: ctx.binding, state: ctx.state }, before);
  assert.equal(observed.execution.unknownOutcome, true); assert.equal(observed.execution.runId, 'unknown-run');
  assert.equal(observed.execution.routeKey, 'original-route'); assert.equal(observed.bindingRevision, '0');
});

test('actual suggestion action still rejects stale revision despite stable harness scope', async () => {
  const ctx = context({ state: { status: 'unknown', runId: 'unknown-run' } }), now = Date.now();
  const modelKey = 'a'.repeat(64), writes = [];
  Object.assign(ctx, { Date, Map, Number, String, Object, path, layerIdentityKey, validBotId, botSuggestions,
    currentState: { bots: [ctx.bot] }, botSuggestionCooldowns: new Map(), botSuggestionActions: new Map(),
    profileWriteBlocked: false, executionClosing: false,
    botHealthCenter: { inspect() { throw Error('must not inspect/probe stale action'); } },
    botHealthHistory: { incidents: () => [], summary: () => ({}) },
    botHealthDescribe: () => ({ identity: null }), app: { getPath: () => '/not-written' }, writeJson: (file, value) => writes.push(value),
  });
  const row = () => ({ id: ctx.bot.id, name: 'Audit', identityKey: modelKey, checkedAt: now,
    layers: { bot: { status: 'healthy' }, harness: { status: 'unverified' }, model: { status: 'unchecked' } }, ...ctx.read() });
  ctx.buildBotHealthRows = async () => [row()];
  vm.runInContext(actionCode, ctx);
  const before = row(), finding = ctx.evaluateBotHealthSuggestions(before, [before]).suggestions.find(value => value.handler.kind === 'owner_run');
  assert(finding, 'Actual suggestions must provide an original owner action');
  const originalRevision = finding.target.bindingRevision, originalBindingKey = finding.target.bindingIdentityKey;
  ctx.binding.revision++;
  assert.equal(row().layerIdentityKeys.harness, before.layerIdentityKeys.harness);
  assert.notEqual(row().bindingRevision, originalRevision); assert.notEqual(row().layerIdentityKeys.binding, originalBindingKey);
  for (const kind of ['acknowledge', 'snooze', 'open_handler', 'verify']) {
    const result = await ctx.actOnBotHealthSuggestion({ botId: ctx.bot.id, identityKey: modelKey,
      intentId: finding.intentId, revision: finding.revision, actionId: 'stale-' + kind, kind });
    assert.equal(result.ok, false); assert.equal(result.code, 'HEALTH_TARGET_CHANGED');
  }
  assert.equal(writes.length, 0); assert.equal(ctx.state.status, 'unknown');
});
