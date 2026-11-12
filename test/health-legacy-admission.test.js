'use strict';

// HC04/D20 boundary: native health is limited, legacy AgentHealth receipts are
// historical only, and every explicit manual check shares the scheduler's send
// admission. These fixtures execute the actual main functions with real health
// centre/scheduler stores and fake transport counters.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { Config } = require('../src/config');
const { AgentHealth } = require('../src/agent-health');
const { BotHealthCenter } = require('../src/bot-health-center');
const { BotHealthScheduler } = require('../src/bot-health-scheduler');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { officeAvailability } = require('../src/office-availability');
const { layerIdentityKey } = require('../src/bot-health-views');
const { validBotId } = require('../src/persistence');
const agents = require('../src/agents');
const agentDriver = require('../src/agent-driver');

const mainPath = process.env.OPENBOT_MAIN_PATH || path.join(__dirname, '..', 'main.js');
const mainSource = fs.readFileSync(mainPath, 'utf8');

function healthFunctions() {
  const start = mainSource.indexOf('\nfunction botHealthPlan(');
  const end = mainSource.indexOf('\nfunction runDesktopToolChat(', start);
  assert(start >= 0 && end > start, 'main.js must expose the complete health section');
  return mainSource.slice(start, end);
}

function ownedDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-health-legacy-'));
  return dir;
}

async function fixture(t, { scheduler = true } = {}) {
  const dir = ownedDir(t);
  const config = new Config(dir);
  assert(config.upsertProfile({ id: 'alpha', name: 'Alpha', baseUrl: 'https://alpha.invalid/v1',
    apiKey: 'fixture-alpha-key', model: 'alpha-default' }).ok);
  assert(config.selectProfile('alpha').ok);
  const currentState = { bots: [] };
  const catalog = new ExecutorCatalog({ runtime: agents,
    resolveApiBinding: bot => ({ executorId: bot.harness || 'dsh',
      model: bot.model || config.effective(bot.providerId).model }) });
  const executorService = new ExecutorService({ catalog, getState: () => currentState,
    commitState: () => ({ ok: true }), authorize: () => true, checkpoint: () => ({}) });
  const botHealthCenter = new BotHealthCenter(dir);
  const botHealthScheduler = scheduler ? new BotHealthScheduler({ dir }) : null;
  if (botHealthScheduler) {
    assert.equal(await botHealthScheduler.ready, true, 'the real scheduler writer must be acquired');
    t.after(async () => { try { botHealthScheduler.stop(); await botHealthScheduler.dispose(); }
      finally { fs.rmSync(dir, { recursive: true, force: true }); } });
  }
  else t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sends = { api: 0, native: 0 };
  const llm = { chatOnce: async options => {
    // Explicit fake transport seam implements the same persisted boundary as
    // llm.chatOnce. Its HTTP implementation has separate loopback coverage.
    const boundary = options.healthProbe.requestBoundary;
    const id = boundary.reserve({ kind: options.healthProbe.kind });
    try {
      boundary.beforeSend(id); sends.api += 1; boundary.confirmSent(id);
      if (options?.tools) return { text: '', tool_calls: [{ id: 'ping', type: 'function',
        function: { name: 'health_ping', arguments: '{"ok":true}' } }] };
      return { text: 'hello fixture', tool_calls: [] };
    } finally { boundary.finish(id); }
  } };
  const healthChecks = new Map();
  const sandbox = {
    crypto, AbortController, validBotId, layerIdentityKey, currentState, config, executorService, executorCatalog: catalog,
    agents, agentDriver, llm, botHealthCenter, botHealthScheduler,
    botHealthHistory: { record() {} }, healthChecks,
    profileWriteBlocked: false, executionClosing: false,
    trackExecution: promise => promise, dshHost: null, remoteExecution: null,
  };
  vm.runInNewContext(healthFunctions() +
    '\n({ botHealthPlan, inspectBotHealth, botHealthDescribe, botHealthBinding, botHealthWiring, probeBotHarness, runManualBotHealthCheck, checkBotHealth, currentBotHealthRow, projectBotHealthReceipt });',
  sandbox);
  return { ...sandbox, dir, catalog, executorService, botHealthCenter, botHealthScheduler, sends, llm };
}

function apiBot(overrides = {}) {
  return { id: 'bot_api', name: 'API', providerId: 'alpha', model: 'alpha-model', harness: 'pi',
    toolsEnabled: true, messages: [], ...overrides };
}

function nativeBot(overrides = {}) {
  return { id: 'bot_native', name: 'Native', toolsEnabled: true, messages: [],
    agent: { id: 'codex', transport: 'appserver', model: '' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '',
      revision: 1, generation: 1, codexHomeId: 'abcdef123456', codexHomeIdentity: '1:2' }, ...overrides };
}

test('native binding with toolsEnabled true stays limited and sends nothing', async t => {
  const f = await fixture(t);
  const bot = nativeBot();
  f.currentState.bots.push(bot);
  f.catalog.list = async () => ({ executors: [{ id: 'agent:codex', available: true }] });
  const plan = f.botHealthPlan(bot);
  assert.equal(plan.identity, null);
  assert.equal(plan.limited, true);
  assert.equal(plan.detailCode, 'native_limited');
  const checked = await f.inspectBotHealth(bot.id, true);
  assert.equal(checked.ok, false);
  assert.equal(checked.health.status, 'unknown');
  assert.equal(f.sends.api, 0);
  assert.equal(f.sends.native, 0);
  const harness = await f.probeBotHarness(bot);
  assert.equal(harness.detailCode, 'native_login_unverified');
  assert.equal(harness.evidence, 'installed');
  const row = f.currentBotHealthRow(bot);
  assert.equal(row.identityKey, '');
  assert.notEqual(row.status, 'healthy');
});

test('invalid binding is limited and never falls back to the API', async t => {
  const f = await fixture(t);
  const bot = apiBot({ id: 'bot_invalid', model: 'alpha-model',
    executorBinding: { schema: 0, executorId: 'pi', transport: null, model: 'alpha-model', revision: 0, generation: 0 } });
  f.currentState.bots.push(bot);
  assert.throws(() => f.botHealthPlan(bot), { code: 'EXECUTOR_BINDING_INVALID' });
  const checked = await f.inspectBotHealth(bot.id, true);
  assert.equal(checked.ok, false);
  assert.equal(checked.health.status, 'unavailable');
  assert.equal(f.sends.api, 0);
  assert.equal(f.sends.native, 0);
});

test('a legacy native positive is not reused after the Home incarnation changes', async t => {
  const f = await fixture(t);
  const bot = nativeBot();
  f.currentState.bots.push(bot);
  const legacy = new AgentHealth(f.dir);
  const oldIdentity = { harness: 'codex:appserver', engineVersion: 'fixture', adapterVersion: '0.1.0',
    providerId: 'codex:abcdef123456', baseUrl: '/fixture/codex', model: '执行器默认模型', apiKey: '' };
  await legacy.check(oldIdentity, async () => ({ ok: true, modelReady: true, harnessReady: true }),
    { signal: new AbortController().signal });
  assert.equal(legacy.inspect(oldIdentity).status, 'healthy');
  const before = await f.inspectBotHealth(bot.id);
  assert.notEqual(before.health.status, 'healthy');
  bot.executorBinding = { ...bot.executorBinding, codexHomeIdentity: '3:4' };
  const after = await f.inspectBotHealth(bot.id);
  assert.notEqual(after.health.status, 'healthy');
  assert.equal(f.sends.api, 0);
  assert.equal(f.sends.native, 0);
});

test('API manual checks share scheduler admission, budget and the stop fence', async t => {
  const f = await fixture(t);
  const bot = apiBot();
  f.currentState.bots.push(bot);
  let admissions = 0;
  const manualAdmission = f.botHealthScheduler.manualAdmission.bind(f.botHealthScheduler);
  f.botHealthScheduler.manualAdmission = options => { admissions += 1; return manualAdmission(options); };

  const checked = await f.inspectBotHealth(bot.id, true);
  assert.equal(checked.ok, true);
  assert.equal(checked.health.status, 'healthy');
  assert.equal(admissions, 1);
  assert.equal(f.sends.api, 2);
  assert.equal((await f.inspectBotHealth(bot.id)).health.status, 'healthy');
  bot.model = 'changed-model';
  assert.notEqual((await f.inspectBotHealth(bot.id)).health.status, 'healthy');

  const direct = await f.runManualBotHealthCheck(bot.id, { batchId: 'direct-batch' });
  assert.equal(direct.ok, true);
  assert.equal(admissions, 2);
  assert.equal(f.sends.api, 4);

  const admission = f.botHealthScheduler.manualAdmission({ batchId: 'fenced-batch' });
  f.botHealthScheduler.stopManual();
  const fenced = await f.checkBotHealth(bot.id, { ...admission, force: true, signal: new AbortController().signal });
  assert.equal(fenced.ok, false);
  assert.equal(fenced.health.status, 'unverified');
  assert.equal(admission.requestBoundary.summary().httpRequests, 0);
  assert.equal(f.sends.api, 4);
});

test('absent scheduler or send budget means zero sends', async t => {
  const f = await fixture(t, { scheduler: false });
  const bot = apiBot();
  f.currentState.bots.push(bot);
  const result = await f.inspectBotHealth(bot.id, true);
  assert.equal(result.ok, false);
  assert.match(result.message, /尚未就绪/);
  assert.equal(f.sends.api, 0);
  assert.equal(f.sends.native, 0);
});

test('office availability projects the current health centre row, not a legacy receipt', async t => {
  const f = await fixture(t);
  const bot = apiBot();
  f.currentState.bots.push(bot);
  const checked = await f.inspectBotHealth(bot.id, true);
  assert.equal(checked.health.status, 'healthy');
  const availability = officeAvailability({
    getState: () => f.currentState,
    bindingForBot: value => f.catalog.bindingForBot(value),
    describeHarness: id => f.catalog.describe(id),
    getHarnessCatalog: () => [],
    inspectHealth: value => f.projectBotHealthReceipt(f.currentBotHealthRow(value)),
    getWorkspaceSnapshot: () => null, contextForAgent: () => null, peekMagpie: () => null,
  });
  const row = availability.bots.find(value => value.botId === bot.id);
  assert.equal(row.health.state, 'healthy');
  assert.equal(f.projectBotHealthReceipt({ status: 'unchecked' }).status, 'unknown');
  assert.equal(f.projectBotHealthReceipt({ status: 'unhealthy' }).status, 'unavailable');
  assert.equal(f.projectBotHealthReceipt({ status: 'stale' }).status, 'stale');
  assert.equal(f.projectBotHealthReceipt({ status: 'checking' }).status, 'checking');
});
