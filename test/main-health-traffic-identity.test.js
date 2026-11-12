'use strict';

// Extracts the real main owner-context functions and runs the real passive
// traffic observer, real ledger and real health history over an owned profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { BotActivityHost } = require('../src/bot-activity-host');
const { BotActivityLedger } = require('../src/bot-activity-ledger');
const { BotHealthCenter } = require('../src/bot-health-center');
const { openBotHealthHistory } = require('../src/bot-health-history');
const { createHealthTrafficObserver } = require('../src/bot-health-traffic');

const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function section(start, end) {
  const a = main.indexOf(start), b = main.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, `real main section required: ${start}`);
  return main.slice(a, b);
}

function ownerContextFixture(t) {
  const bot = { id: 'traffic_identity_bot', name: 'Traffic identity', harness: 'dsh',
    providerId: 'fixture-provider', model: 'fixture-model', executionLocation: 'local', toolsEnabled: false };
  const binding = { schema: 1, executorId: 'dsh', transport: null, model: 'fixture-model',
    connectionId: 'owned-connection', connectionRevision: 1, codexHomeId: 'owned-home',
    codexHomeIdentity: 'home-identity-1', revision: 4, generation: 2 };
  const ownerState = { status: 'idle', runId: 'previous-run' };
  const ctx = {
    crypto, Date, Number, String, Object, Array, JSON, path, fs,
    currentState: { bots: [bot] },
    effective: { apiKey: 'isolated-fixture-key', baseUrl: 'https://old.example.invalid/v1', model: 'fixture-model', profileId: 'fixture-provider' },
    binding, ownerState,
    config: { effective: () => ({ ...ctx.effective }) },
    executorService: {
      inspect: () => ({ binding: structuredClone(ctx.binding), state: structuredClone(ctx.ownerState) }),
      binding: () => structuredClone(ctx.binding),
    },
    agents: { getSpec: () => null },
    agentDriver: { describeAgentDriver: () => ({ id: 'dsh' }) },
    dshHost: null, executorCatalog: null, remoteExecution: null,
    botHealthCenter: new BotHealthCenter(fs.mkdtempSync(path.join(os.tmpdir(), 'traffic-identity-center-'))),
  };
  vm.runInNewContext(section('function botHealthBinding(', 'function botHealthDescribe(bot)') +
    section('function botHealthDescribe(bot)', 'function botHealthWiring(bot, binding') +
    section('function botHealthWiring(bot, binding', 'async function probeBotHarness(bot)') +
    section('function botHealthOwnerContext(', 'function evaluateBotHealthSuggestions('), ctx);
  return ctx;
}

test('ordinary success revisions keep harness identity while binding authority changes', async t => {
  const ownerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traffic-identity-owner-'));
  const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traffic-identity-history-'));
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traffic-identity-ledger-'));
  t.after(() => {
    for (const dir of [ownerDir, historyDir, ledgerDir]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const ctx = ownerContextFixture(t);
  const bot = ctx.currentState.bots[0];
  let clock = Date.now() - 10 * 60 * 1000;
  const tick = () => { clock += 1000; return clock; };
  const history = openBotHealthHistory(historyDir, { now: () => clock + 1 });
  const ledger = new BotActivityLedger({ dir: ledgerDir, now: () => clock });
  const observer = createHealthTrafficObserver({
    describe: input => ctx.botHealthDescribe(input),
    captureOwner: input => ctx.botHealthOwnerContext(input),
    history,
    now: () => clock,
  });
  const host = new BotActivityHost({ ledger, hostId: 'desktop', now: () => clock, observer });
  const runs = [];
  const harnessKeys = [];
  const bindingKeys = [];
  const bindingRevisions = [];
  for (let index = 0; index < 4; index += 1) {
    const before = ctx.botHealthOwnerContext(bot);
    const runId = `traffic_identity_run_${index + 1}`;
    await host.run({ bot, source: 'chat', kind: 'invocation', runId, startedAt: clock }, async () => {
      ctx.binding = { ...ctx.binding, revision: ctx.binding.revision + 1 };
      return { status: 'done' };
    });
    tick();
    const current = ctx.botHealthOwnerContext(bot);
    runs.push(runId);
    harnessKeys.push(before.layerIdentityKeys.harness);
    bindingKeys.push(before.layerIdentityKeys.binding);
    bindingRevisions.push(before.bindingRevision);
    if (index) {
      assert.equal(current.layerIdentityKeys.harness, harnessKeys[index - 1],
        'a successful business turn advances only revision and cannot split harness history');
      assert.notEqual(current.layerIdentityKeys.binding, bindingKeys[index - 1],
        'binding history remains scoped to the current authority revision');
      assert.notEqual(current.bindingRevision, bindingRevisions[index - 1]);
    }
  }
  assert.equal(new Set(harnessKeys).size, 1);
  const currentKey = ctx.botHealthOwnerContext(bot).layerIdentityKeys.harness;
  const summary = history.summary(bot.id, 'harness', { identityKey: currentKey, source: 'traffic' });
  assert.equal(summary.eventCount24h, 4);
  assert.deepEqual(history.stream(bot.id, 'harness', { identityKey: currentKey, source: 'traffic' })
    .map(event => event.runId), runs);
  assert.equal(summary.sampleBasis, 'retained_events');
});

test('real binding, harness, route and generation changes keep their exact scopes', t => {
  const ctx = ownerContextFixture(t);
  const bot = ctx.currentState.bots[0];
  const initial = ctx.botHealthOwnerContext(bot);
  const expect = (mutation, bindingChanges, harnessChanges) => {
    mutation();
    const current = ctx.botHealthOwnerContext(bot);
    if (bindingChanges) assert.notEqual(current.layerIdentityKeys.binding, initial.layerIdentityKeys.binding, bindingChanges);
    else assert.equal(current.layerIdentityKeys.binding, initial.layerIdentityKeys.binding, bindingChanges);
    if (harnessChanges) assert.notEqual(current.layerIdentityKeys.harness, initial.layerIdentityKeys.harness, harnessChanges);
    else assert.equal(current.layerIdentityKeys.harness, initial.layerIdentityKeys.harness, harnessChanges);
    ctx.binding = structuredClone(initialBinding);
    bot.executionLocation = 'local';
    ctx.remoteExecution = null;
  };
  const initialBinding = structuredClone(ctx.binding);
  expect(() => { ctx.binding = { ...ctx.binding, executorId: 'agent:codex', transport: 'appserver' }; },
    'executor identity leaves binding scope', 'executor identity leaves harness scope');
  expect(() => { ctx.binding = { ...ctx.binding, model: 'replacement-model' }; },
    'model leaves binding scope', 'model leaves harness scope');
  expect(() => {
    ctx.binding = { ...ctx.binding, codexHomeId: 'replacement-home', codexHomeIdentity: 'replacement-home-identity' };
  }, 'Codex home leaves binding scope', 'Codex home leaves harness scope');
  expect(() => { ctx.binding = { ...ctx.binding, connectionId: 'replacement', connectionRevision: 2 }; },
    'connection leaves binding scope', 'connection leaves harness scope');
  expect(() => { ctx.binding = { ...ctx.binding, generation: ctx.binding.generation + 1 }; },
    'ordinary generation is not binding authority', 'generation leaves harness scope');
  expect(() => {
    bot.executionLocation = 'node';
    bot.nodeHostId = 'host-B';
    ctx.remoteExecution = { resolvedBotHost: () => 'resolved-B', statusForBot: () => ({ nodeId: 'node-B', url: 'https://node-b.invalid' }) };
  }, 'route leaves binding scope', 'route leaves harness scope');
  const revisionOnly = ctx.botHealthOwnerContext(bot);
  ctx.binding = { ...initialBinding, revision: initialBinding.revision + 1 };
  const revisionChanged = ctx.botHealthOwnerContext(bot);
  assert.notEqual(revisionChanged.layerIdentityKeys.binding, revisionOnly.layerIdentityKeys.binding);
  assert.equal(revisionChanged.layerIdentityKeys.harness, revisionOnly.layerIdentityKeys.harness);
  assert.notEqual(revisionChanged.bindingRevision, revisionOnly.bindingRevision);
});

