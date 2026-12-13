'use strict';

// HC04/D20 Bot health routing. Explicit checks execute the actual main health
// section against a real BotHealthCenter, a real BotHealthScheduler writer, and
// the real ExecutorCatalog/ExecutorService. Only the model transport is a fake
// counter. Stale AgentHealth receipts are history and are never read as current.

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { Config } = require('../src/config');
const { AgentHealth, completeHealthProbe } = require('../src/agent-health');
const { BotHealthCenter } = require('../src/bot-health-center');
const { BotHealthScheduler } = require('../src/bot-health-scheduler');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { layerIdentityKey } = require('../src/bot-health-views');
const { validBotId } = require('../src/persistence');
const agents = require('../src/agents');
const agentDriver = require('../src/agent-driver');

const NONCE = 'OB_HEALTH_001122334455';
const FIRST = { id: 'alpha', name: 'Alpha', baseUrl: 'https://alpha.test/v1', apiKey: 'fixture-alpha-key', model: 'alpha-default' };
const SECOND = { id: 'beta', name: 'Beta', baseUrl: 'https://beta.test/v1', apiKey: 'fixture-beta-key', model: 'beta-default' };
const mainPath = process.env.OPENBOT_MAIN_PATH || path.join(__dirname, '..', 'main.js');
const mainSource = fs.readFileSync(mainPath, 'utf8');

// The health section of main.js, executed unchanged.
function healthFunctions() {
  const start = mainSource.indexOf('\nfunction botHealthPlan(');
  const end = mainSource.indexOf('\nfunction evaluateBotHealthSuggestions(', start);
  const apiStart = mainSource.indexOf('\nfunction botApiModel(', end);
  const apiEnd = mainSource.indexOf('\nfunction currentApiDispatch(', apiStart);
  assert(start >= 0 && end > start && apiStart > end && apiEnd > apiStart, 'main.js must expose the health and API binding functions');
  return mainSource.slice(start, end) + mainSource.slice(apiStart, apiEnd);
}

async function fixture(t, { scheduler = true, llmReply } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bot-health-'));
  const config = new Config(dir);
  assert(config.upsertProfile(FIRST).ok);
  assert(config.upsertProfile(SECOND).ok);
  assert(config.upsertProfile({ id: 'empty', name: 'No key', baseUrl: 'https://empty.test/v1', model: 'empty-model' }).ok);
  assert(config.selectProfile(FIRST.id).ok);
  const currentState = { bots: [] };
  const catalog = new ExecutorCatalog({ runtime: agents,
    resolveApiBinding: bot => ({ executorId: bot.harness || 'dsh', model: bot.model || config.effective(bot.providerId).model }) });
  const executorService = new ExecutorService({ catalog, getState: () => currentState,
    commitState: () => ({ ok: true }), authorize: () => true, checkpoint: () => ({}) });
  const botHealthCenter = new BotHealthCenter(dir);
  const botHealthScheduler = scheduler ? new BotHealthScheduler({ dir }) : null;
  const cleanup = async () => {
    try { if (botHealthScheduler) { botHealthScheduler.stop(); await botHealthScheduler.dispose(); } }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  if (botHealthScheduler) {
    const acquired = await botHealthScheduler.ready;
    assert.equal(acquired, true, 'the real scheduler writer must be acquired: ' + (botHealthScheduler.warning || 'no warning'));
  }
  t.after(cleanup);
  const sends = { api: 0, native: 0 };
  const requests = [];
  // Model transport counter. Hello answers with text; the tools probe answers
  // with the health_ping tool call. Replies are overridable per test.
  const llm = { chatOnce: async options => {
    const boundary = options.healthProbe?.requestBoundary;
    assert(boundary, 'real health request boundary is required');
    const attempt = boundary.reserve({ kind: options.healthProbe.kind });
    boundary.beforeSend(attempt);
    boundary.confirmSent(attempt);
    try {
    sends.api += 1;
    requests.push({ model: options.model, apiKey: options.apiKey, baseUrl: options.baseUrl, tools: options.tools });
    if (llmReply) return llmReply(options);
    if (options?.tools) return { text: '', tool_calls: [{ id: 'ping', type: 'function',
      function: { name: 'health_ping', arguments: '{"ok":true}' } }], usage: { total_tokens: 7 } };
    return { text: 'hello fixture', tool_calls: [], usage: { total_tokens: 7 } };
    } finally { boundary.finish(attempt); }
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
  return { ...sandbox, dir, catalog, executorService, botHealthCenter, botHealthScheduler, sends, requests, llm, currentState, config };
}

function apiBot(overrides = {}) {
  return { id: 'bot_api', name: 'API', providerId: 'alpha', model: 'alpha-model', harness: 'pi', toolsEnabled: true, messages: [], ...overrides };
}

function nativeBot(overrides = {}) {
  return { id: 'bot_native', name: 'Native', toolsEnabled: true, messages: [],
    agent: { id: 'codex', transport: 'appserver', model: '' },
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '',
      revision: 1, generation: 1, codexHomeId: 'abcdef123456', codexHomeIdentity: '1:2' }, ...overrides };
}

async function run() {
  const results = [];
  const check = async (name, test) => {
    const cleanups = [];
    const t = { after: fn => cleanups.push(fn) };
    try { await test(t); results.push('PASS | Bot健康：' + name); }
    catch (error) { results.push('FAIL | Bot健康：' + name + ' → ' + error.message); }
    finally { for (const fn of cleanups.reverse()) await fn(); }
  };

  await check('API Bot身份精确到provider、模型与Harness，botHealthPlan只做诊断且不发送', async t => {
    const f = await fixture(t);
    for (const bot of [
      apiBot({ id: 'bot_pi', providerId: 'beta', model: 'beta-override', harness: 'pi' }),
      apiBot({ id: 'bot_legacy', providerId: 'alpha', model: 'alpha-override', harness: 'legacy' })
    ]) {
      f.currentState.bots.push(bot);
      const plan = f.botHealthPlan(bot);
      const expected = bot.providerId === 'beta' ? SECOND : FIRST;
      assert.equal(plan.limited, false);
      assert.equal(plan.identity.providerId, bot.providerId);
      assert.equal(plan.identity.model, bot.model);
      assert.equal(plan.identity.harness, bot.harness);
      assert.equal(plan.identity.apiKey, expected.apiKey);
      assert.equal(plan.identity.baseUrl, expected.baseUrl);
      assert.equal(plan.identity.engineVersion, agentDriver.describeAgentDriver(bot.harness).version);
      assert.equal(plan.probe, undefined, 'the diagnostic plan carries no probe');
    }
    assert.equal(f.config.view().activeProfileId, 'alpha');
    assert.equal(f.sends.api, 0);
  });

  await check('ChatGPT 订阅不走通用 API 密钥探测，不发送内容，也不推断额度', async t => {
    const f = await fixture(t);
    const accountId = 'abcdef123456';
    const bot = apiBot({ id: 'bot_plan', providerId: 'chatgpt-plan_' + accountId, model: 'model-x',
      executorBinding: { schema: 1, executorId: 'pi', transport: null, revision: 1, generation: 1, model: 'model-x',
        modelSource: { kind: 'chatgpt-plan', accountId, authorizationIdentity: 'd'.repeat(64) } } });
    f.currentState.bots.push(bot);
    const plan = f.botHealthPlan(bot);
    assert.equal(plan.limited, true);
    assert.equal(plan.identity, null);
    assert.equal(plan.detailCode, 'subscription_unprobed');
    const desc = f.botHealthDescribe(bot);
    assert.equal(desc.identity, null);
    assert.equal(desc.detailCode, plan.detailCode);
    const receipt = await f.checkBotHealth(bot.id, { force: true });
    assert.equal(receipt.health.checks.some(row => row.detailCode === 'no_key'), false);
    assert.equal(receipt.ok, false);
    assert.equal(f.sends.api, 0);
    assert.equal(f.sends.native, 0);
  });

  await check('未单独填写模型时只继承该Bot所选provider模型', async t => {
    const f = await fixture(t);
    const bot = apiBot({ id: 'inherit', providerId: 'beta', model: '', harness: 'pi' });
    f.currentState.bots.push(bot);
    const plan = f.botHealthPlan(bot);
    assert.equal(plan.identity.model, SECOND.model);
    assert.equal(plan.identity.apiKey, SECOND.apiKey);
    assert.equal(f.sends.api, 0);
  });

  await check('缺Key、未知provider、无效模型或不支持的Harness在任何请求前拒绝', async t => {
    const f = await fixture(t);
    for (const bot of [
      apiBot({ providerId: 'empty', model: 'x', harness: 'pi' }),
      apiBot({ providerId: 'missing', model: 'x', harness: 'pi' }),
      apiBot({ providerId: 'alpha', model: 'custom', harness: 'pi' }),
      apiBot({ providerId: 'alpha', model: 'x', harness: 'unregistered' })
    ]) assert.throws(() => f.botHealthPlan(bot));
    assert.equal(f.sends.api, 0);
    assert.equal(f.sends.native, 0);
  });

  await check('完整的自检经真实D20 admission发送hello与tools探测，精确绑定身份，结果为healthy', async t => {
    const f = await fixture(t);
    const bot = apiBot({ providerId: 'beta', model: 'beta-override', harness: 'pi' });
    f.currentState.bots.push(bot);
    let admissions = 0;
    const manualAdmission = f.botHealthScheduler.manualAdmission.bind(f.botHealthScheduler);
    f.botHealthScheduler.manualAdmission = options => { admissions += 1; return manualAdmission(options); };
    const checked = await f.inspectBotHealth(bot.id, true);
    assert.equal(checked.ok, true);
    assert.equal(checked.health.status, 'healthy');
    assert.equal(admissions, 1);
    assert.equal(f.sends.api, 2, 'hello and tools probes only');
    for (const req of f.requests) {
      assert.equal(req.model, 'beta-override');
      assert.equal(req.apiKey, SECOND.apiKey);
      assert.equal(req.baseUrl, SECOND.baseUrl);
    }
    assert.equal(f.requests[1].tools[0].function.name, 'health_ping');
    assert.equal(f.requests[0].tools, undefined);
    // A cached read does not send; changing the saved model stops current health.
    assert.equal((await f.inspectBotHealth(bot.id)).health.status, 'healthy');
    assert.equal(f.sends.api, 2);
    bot.model = 'changed-model';
    assert.notEqual((await f.inspectBotHealth(bot.id)).health.status, 'healthy');
    assert.equal(f.sends.api, 2);
  });

  await check('工具探测返回其它工具或缺失调用时不是healthy，不以正确校验串替代', async t => {
    for (const toolReply of [
      { text: 'hello fixture', tool_calls: [{ id: 'x', type: 'function', function: { name: 'bots_remove', arguments: '{"botId":"victim"}' } }] },
      { text: 'hello fixture', tool_calls: [] },
    ]) {
      const f = await fixture(t, { llmReply: options => options.tools ? toolReply : { text: 'hello fixture', tool_calls: [] } });
      const bot = apiBot();
      f.currentState.bots.push(bot);
      const checked = await f.inspectBotHealth(bot.id, true);
      assert.notEqual(checked.health.status, 'healthy');
      assert.equal(f.sends.api, 2);
    }
  });

  await check('explicit check仍经同一D20 admission，停止栅栏后零发送', async t => {
    const f = await fixture(t);
    const bot = apiBot();
    f.currentState.bots.push(bot);
    const admission = f.botHealthScheduler.manualAdmission({ batchId: 'fenced-batch' });
    f.botHealthScheduler.stopManual();
    const fenced = await f.checkBotHealth(bot.id, { ...admission, force: true, signal: new AbortController().signal });
    assert.equal(fenced.ok, false);
    assert.equal(fenced.health.status, 'unverified');
    assert.equal(admission.requestBoundary.summary().httpRequests, 0);
    assert.equal(f.sends.api, 0);
  });

  await check('scheduler未就绪时explicit check零发送', async t => {
    const f = await fixture(t, { scheduler: false });
    const bot = apiBot();
    f.currentState.bots.push(bot);
    const result = await f.inspectBotHealth(bot.id, true);
    assert.equal(result.ok, false);
    assert.match(result.message, /尚未就绪/);
    assert.equal(f.sends.api, 0);
    assert.equal(f.sends.native, 0);
  });

  await check('原生绑定即使toolsEnabled为真仍是limited，explicit check不发送API也不做原生探测', async t => {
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
    assert.equal(f.currentBotHealthRow(bot).identityKey, '');
  });

  await check('无效执行器绑定失败关闭，explicit check不回退API', async t => {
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

  await check('旧AgentHealth成功回执只作历史，不是当前healthy', async t => {
    const f = await fixture(t);
    const bot = apiBot();
    f.currentState.bots.push(bot);
    const legacy = new AgentHealth(f.dir);
    const identity = { harness: 'pi', engineVersion: 'fixture', adapterVersion: '0.1.0',
      providerId: FIRST.id, baseUrl: FIRST.baseUrl, model: FIRST.model, apiKey: FIRST.apiKey };
    await legacy.check(identity, async () => ({ ok: true, modelReady: true, harnessReady: true }), { signal: new AbortController().signal });
    assert.equal(legacy.inspect(identity).status, 'healthy');
    assert.notEqual((await f.inspectBotHealth(bot.id)).health.status, 'healthy');
    assert.equal(f.sends.api, 0);
  });

  await check('completeHealthProbe纯校验：完整、错误nonce、空回复、工具调用与未完成均拒绝', async () => {
    const ok = completeHealthProbe({ text: NONCE, calls: [], stop: 'done', usage: { total_tokens: 9 } }, NONCE);
    assert.deepEqual(JSON.parse(JSON.stringify(ok)), { ok: true, modelReady: true, harnessReady: true, usage: { total_tokens: 9 } });
    for (const [result, category] of [
      [{ text: NONCE + ' extra', calls: [], stop: 'done' }, 'response-mismatch'],
      [{ text: '', calls: [], stop: 'done' }, 'empty-response'],
      [{ text: NONCE, calls: [], stop: 'max-steps' }, 'incomplete'],
      [{ text: NONCE, calls: [{ name: 'bots_list' }], stop: 'done' }, 'unexpected-tool-call'],
    ]) {
      assert.throws(() => completeHealthProbe(result, NONCE), error => error.code === 'HEALTH_PROBE_FAILED' && error.diagnostic.category === category);
    }
    // Native probes do not have an API tool-call field; their completeness is the nonce itself.
    assert.equal(completeHealthProbe({ text: NONCE, stop: 'done' }, NONCE, 'native').ok, true);
  });

  return results;
}

module.exports = { run };
