'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { Config } = require('../src/config');
const { AgentHealth, completeHealthProbe } = require('../src/agent-health');
const { validBotId } = require('../src/persistence');
const realDriver = require('../src/agent-driver');
const { LocalExecutionHost } = require('../src/execution-hosts');

const NONCE = 'OB_HEALTH_001122334455';
const FIRST = { id: 'alpha', name: 'Alpha', baseUrl: 'https://alpha.test/v1', apiKey: 'fixture-alpha-key', model: 'alpha-default' };
const SECOND = { id: 'beta', name: 'Beta', baseUrl: 'https://beta.test/v1', apiKey: 'fixture-beta-key', model: 'beta-default' };
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const plain = value => JSON.parse(JSON.stringify(value));

// Exercise the actual main-process routing/probe functions without starting
// Electron. Dependencies remain injectable; their function bodies are not copied.
function helpers(globals) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('\nfunction botHealthPlan(');
  const end = source.indexOf('\nfunction runDesktopToolChat(', start);
  assert(start >= 0 && end > start, 'main.js must expose complete Bot health helpers');
  return vm.runInNewContext(source.slice(start, end) + '\n({ botHealthPlan, inspectBotHealth });', {
    SUPERVISION_TOOLS:require('../src/supervision-authority').SUPERVISION_TOOLS,
    AbortController, validBotId, completeHealthProbe,
    require: name => { assert.strictEqual(name, './package.json'); return require('../package.json'); },
    ...globals
  }, { timeout: 1000 });
}

function fixture(dir, overrides = {}) {
  const config = new Config(dir);
  assert(config.upsertProfile(FIRST).ok);
  assert(config.upsertProfile(SECOND).ok);
  assert(config.upsertProfile({ id: 'empty', name: 'No key', baseUrl: 'https://empty.test/v1', model: 'empty-model' }).ok);
  assert(config.selectProfile(FIRST.id).ok);
  const requests = [], drivers = [], executions = [], specs = [];
  const currentState = { bots: [] };
  const healthChecks = new Map();
  const runtimeHealth = new AgentHealth(dir);
  const llm = { chatOnce: async req => { requests.push(req); return { message: { content: NONCE }, usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }; } };
  const agentDriver = { ...realDriver, runAgentTools: async (opts, id) => {
    const entry = { opts, id }; drivers.push(entry);
    entry.result = await realDriver.runAgentTools(opts, id);
    return entry.result;
  } };
  const agents = {
    getSpec: id => { specs.push(id); return ['codex', 'claude'].includes(id) ? { id, bin: '/fixture/' + id } : null; },
    runAgent: async opts => { executions.push(opts); return { text: NONCE }; }
  };
  Object.assign(llm, overrides.llm);
  Object.assign(agentDriver, overrides.agentDriver);
  Object.assign(agents, overrides.agents);
  const executionHost = new LocalExecutionHost({ dir,
    runAgentTask: (opts, id) => agentDriver.runAgentTools(opts, id), runNativeTask: opts => agents.runAgent(opts) });
  const api = helpers({ config, llm, agentDriver, agents, executionHost, currentState, healthChecks, runtimeHealth,
    fs, path, os: { ...os, tmpdir: () => dir },
    crypto: { randomBytes: size => { assert.strictEqual(size, 6); return Buffer.from('001122334455', 'hex'); } } });
  return { ...api, config, requests, drivers, executions, specs, currentState, healthChecks, runtimeHealth };
}

async function run() {
  const results = [];
  const check = async (name, test) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bot-health-test-'));
    try { await test(dir); results.push('PASS | Bot健康：' + name); }
    catch (error) { results.push('FAIL | Bot健康：' + name + ' → ' + error.message); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };

  await check('每Bot使用自己的provider、模型与Harness，API自检通过真实驱动且不开放工具', async dir => {
    const f = fixture(dir), controller = new AbortController();
    const bots = [
      { id: 'bot_pi', toolsEnabled: true, providerId: 'beta', model: 'beta-override', harness: 'pi' },
      { id: 'bot_legacy', toolsEnabled: true, providerId: 'alpha', model: 'alpha-override', harness: 'legacy' }
    ];
    for (const bot of bots) {
      const plan = f.botHealthPlan(bot);
      const expected = bot.providerId === 'beta' ? SECOND : FIRST;
      assert.strictEqual(plan.identity.providerId, bot.providerId);
      assert.strictEqual(plan.identity.model, bot.model);
      assert.strictEqual(plan.identity.harness, bot.harness);
      assert.strictEqual(plan.identity.apiKey, expected.apiKey);
      assert.strictEqual(plan.identity.baseUrl, expected.baseUrl);
      assert.strictEqual(plan.identity.engineVersion, realDriver.describeAgentDriver(bot.harness).version);
      assert.strictEqual((await plan.probe({ signal: controller.signal })).ok, true);
      const driver = f.drivers.at(-1), req = f.requests.at(-1);
      assert.strictEqual(driver.id, bot.harness);
      assert.strictEqual(driver.opts.signal, controller.signal);
      assert.deepStrictEqual(plain(driver.opts.allowedTools), []);
      assert.strictEqual(driver.opts.maxSteps, 1);
      assert.strictEqual(driver.opts.modelTimeoutMs, 45000);
      assert.strictEqual(driver.opts.approve, undefined);
      assert.deepStrictEqual(plain(req.tools), []);
      assert.strictEqual(req.apiKey, expected.apiKey);
      assert.strictEqual(req.baseUrl, expected.baseUrl);
      assert.strictEqual(req.model, bot.model);
      assert.strictEqual(req.temperature, 0);
      assert.strictEqual(req.maxTokens, 512);
      assert.ok(req.messages[0].content.endsWith(NONCE));
      assert.ok(req.signal instanceof AbortSignal);
      assert.strictEqual(driver.result.calls.length, 0);
    }
    assert.strictEqual(f.config.view().activeProfileId, 'alpha');
    assert.strictEqual(f.executions.length, 0);
  });

  await check('未单独填写模型时只继承该Bot所选provider模型', async dir => {
    const f = fixture(dir);
    const plan = f.botHealthPlan({ id: 'inherit', providerId: 'beta', harness: 'pi' });
    assert.strictEqual(plan.identity.model, SECOND.model);
    await plan.probe({ signal: new AbortController().signal });
    assert.strictEqual(f.requests[0].model, SECOND.model);
    assert.strictEqual(f.requests[0].apiKey, SECOND.apiKey);
  });

  await check('缺Key、未知provider、无效模型或不支持的Harness在API请求前拒绝', async dir => {
    const f = fixture(dir);
    for (const bot of [
      { providerId: 'empty', model: 'x', harness: 'pi' },
      { providerId: 'missing', model: 'x', harness: 'pi' },
      { providerId: 'alpha', model: 'custom', harness: 'pi' },
      { providerId: 'alpha', model: 'x', harness: 'unregistered' }
    ]) assert.throws(() => f.botHealthPlan(bot));
    assert.strictEqual(f.requests.length, 0);
    assert.strictEqual(f.drivers.length, 0);
    assert.strictEqual(f.executions.length, 0);
  });

  await check('只有完整完成、精确nonce且零调用才通过，不把兼容性错误当健康', async dir => {
    for (const patch of [{ text: NONCE + ' extra' }, { text: '' }, { stop: 'max-steps' }, { calls: [{ name: 'bots_list' }] }]) {
      const f = fixture(dir, { agentDriver: { runAgentTools: async () => ({ stop: 'done', calls: [], text: NONCE, ...patch }) } });
      const plan = f.botHealthPlan({ providerId: 'alpha', harness: 'pi' });
      await assert.rejects(plan.probe({ signal: new AbortController().signal }), /未完成最小自检/);
    }
    const f = fixture(dir, { agentDriver: { runAgentTools: async () => ({ stop: 'done', calls: [], text: NONCE, usage: { total_tokens: 9 } }) } });
    const ready = await f.botHealthPlan({ providerId: 'alpha', harness: 'pi' }).probe({ signal: new AbortController().signal });
    assert.deepStrictEqual(plain(ready), { ok: true, modelReady: true, harnessReady: true, usage: { total_tokens: 9 } });
  });

  await check('模型试图调用工具时真实Pi与legacy均拒绝健康，且无授权或副作用通道', async dir => {
    for (const harness of ['pi', 'legacy']) {
      const f = fixture(dir, { llm: { chatOnce: async () => ({ message: { content: NONCE, tool_calls: [
        { id: 'injected', type: 'function', function: { name: 'bots_remove', arguments: '{"botId":"victim"}' } }
      ] } }) } });
      await assert.rejects(f.botHealthPlan({ providerId: 'alpha', harness }).probe({ signal: new AbortController().signal }), /未完成最小自检/);
      assert.strictEqual(f.drivers[0].result.calls[0].code, 'TOOL_NOT_ALLOWED');
      assert.strictEqual(f.drivers[0].opts.deps, undefined);
      assert.strictEqual(f.executions.length, 0);
    }
  });

  await check('实际主进程自检保留不同失败条件，收据与真实返回usage经桥可查且不带回复', async dir => {
    for (const [patch, category] of [[{ text: NONCE + ' extra' }, 'response-mismatch'], [{ text: '' }, 'empty-response'],
      [{ stop: 'max-steps' }, 'incomplete'], [{ calls: [{ name: 'bots_list' }] }, 'unexpected-tool-call']]) {
      const f = fixture(dir, { agentDriver: { runAgentTools: async () => ({ stop: 'done', calls: [], text: NONCE,
        usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8, text: 'PRIVATE_USAGE' }, ...patch }) } });
      const bot = { id: 'health_diagnostic', providerId: 'alpha', harness: 'pi', toolsEnabled: true };
      f.currentState.bots.push(bot);
      const checked = await f.inspectBotHealth(bot.id, true);
      assert.strictEqual(checked.ok, false); assert.strictEqual(checked.health.status, 'unavailable');
      assert.strictEqual(checked.health.diagnostic.category, category);
      assert.strictEqual(checked.health.diagnostic.stop, patch.stop || 'done');
      assert.strictEqual(checked.health.diagnostic.toolCallCount, patch.calls ? 1 : 0);
      assert.deepStrictEqual(plain(checked.health.usage), { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 });
      const cached = await f.inspectBotHealth(bot.id);
      assert.deepStrictEqual(plain(cached.health.diagnostic), plain(checked.health.diagnostic));
      assert.strictEqual(f.drivers.length, 0); // injected driver does not invoke real model scheduling
      const evidence = JSON.stringify(checked) + fs.readFileSync(f.runtimeHealth.file, 'utf8');
      for (const secret of [NONCE, FIRST.apiKey, 'PRIVATE_USAGE']) assert(!evidence.includes(secret));
    }
  });

  await check('真实Pi与legacy的自检工具尝试以结构诊断拒绝，不能以正确校验串冒充健康', async dir => {
    for (const harness of ['pi', 'legacy']) {
      const f = fixture(dir, { llm: { chatOnce: async () => ({ message: { content: NONCE, tool_calls: [
        { id: 'injected', type: 'function', function: { name: 'bots_remove', arguments: '{"botId":"victim"}' } }
      ] }, usage: { total_tokens: 11 } }) } });
      const bot = { id: 'no_tool_health', providerId: 'alpha', harness, toolsEnabled: true };
      f.currentState.bots.push(bot);
      const checked = await f.inspectBotHealth(bot.id, true);
      assert.strictEqual(checked.ok, false);
      assert.strictEqual(checked.health.diagnostic.category, 'unexpected-tool-call');
      // The nonce accompanied an unexecuted tool request. It is progress, not
      // the policy's final response, and must not count as a matched answer.
      assert.strictEqual(checked.health.diagnostic.responseMatched, false);
      assert.notStrictEqual(f.drivers[0].result.text, NONCE);
      assert.strictEqual(f.drivers[0].result.calls[0].code, 'TOOL_NOT_ALLOWED');
      assert.strictEqual(checked.health.diagnostic.toolCallCount, 1);
      assert.strictEqual(checked.health.diagnostic.stop, 'max-steps');
      assert.strictEqual(checked.health.usage.total_tokens, 11);
      assert.strictEqual(f.executions.length, 0);
    }
  });

  await check('关闭工具时按绑定订阅执行器及CLI或ACP自检，拒绝权限并移除隔离目录', async dir => {
    for (const transport of ['cli', 'acp']) {
      let cwd;
      const controller = new AbortController();
      const f = fixture(dir, { agents: { runAgent: async opts => {
        cwd = opts.cwd;
        assert.ok(fs.existsSync(cwd));
        assert.strictEqual(path.dirname(cwd), dir);
        assert.deepStrictEqual(fs.readdirSync(cwd), []);
        assert.strictEqual(opts.spec.id, 'codex');
        assert.strictEqual(opts.transport, transport);
        assert.strictEqual(opts.model, 'subscription-selected-model');
        assert.strictEqual(opts.signal, controller.signal);
        assert.strictEqual(opts.timeoutMs, 60000);
        assert.strictEqual(opts.maxOutputBytes, 65536);
        assert.strictEqual(opts.onPermission({ command: 'write-something' }), null);
        assert.ok(opts.prompt.endsWith(NONCE));
        fs.writeFileSync(path.join(cwd, 'fixture-output'), 'discard me');
        return { text: NONCE };
      } } });
      const plan = f.botHealthPlan({ id: 'subscription_bot', toolsEnabled: false, providerId: 'empty', harness: 'unregistered',
        agent: { id: 'codex', transport, model: 'subscription-selected-model' } });
      assert.strictEqual(plan.identity.harness, 'codex:' + transport);
      assert.strictEqual(plan.identity.model, 'subscription-selected-model');
      assert.strictEqual(plan.identity.apiKey, '');
      assert.strictEqual(plan.identity.providerId, 'codex');
      assert.strictEqual((await plan.probe({ signal: controller.signal })).ok, true);
      assert.ok(!fs.existsSync(cwd));
      assert.strictEqual(f.drivers.length, 0);
      assert.strictEqual(f.requests.length, 0);
    }
  });

  await check('订阅执行器失败或返回错误nonce后清理目录，绝不偷偷回退API', async dir => {
    for (const mode of ['error', 'wrong-nonce']) {
      let cwd;
      const f = fixture(dir, { agents: { runAgent: async opts => {
        cwd = opts.cwd;
        if (mode === 'error') throw Object.assign(new Error('fixture login required'), { code: 'LOGIN_REQUIRED' });
        return { text: 'wrong nonce' };
      } } });
      const plan = f.botHealthPlan({ agent: { id: 'claude', transport: 'cli' }, providerId: 'alpha' });
      await assert.rejects(plan.probe({ signal: new AbortController().signal }));
      assert.ok(!fs.existsSync(cwd));
      assert.strictEqual(f.drivers.length, 0);
      assert.strictEqual(f.requests.length, 0);
    }
    const f = fixture(dir);
    assert.throws(() => f.botHealthPlan({ toolsEnabled: false, agent: { id: 'not-installed' } }), /找不到绑定/);
    assert.strictEqual(f.drivers.length, 0);
  });

  await check('工具已启用时绑定CLI仍走所选API与Harness，API错误不回退订阅', async dir => {
    const f = fixture(dir);
    const bot = { toolsEnabled: true, providerId: 'beta', model: 'api-only-model', harness: 'legacy', agent: { id: 'codex', transport: 'cli' } };
    const plan = f.botHealthPlan(bot);
    assert.strictEqual(plan.identity.harness, 'legacy');
    await plan.probe({ signal: new AbortController().signal });
    assert.strictEqual(f.requests[0].model, 'api-only-model');
    assert.strictEqual(f.requests[0].apiKey, SECOND.apiKey);
    assert.strictEqual(f.executions.length, 0);
    assert.deepStrictEqual(f.specs, []);
    assert.throws(() => f.botHealthPlan({ ...bot, providerId: 'empty' }), /未配置/);
    assert.strictEqual(f.executions.length, 0);
    assert.strictEqual(f.drivers.length, 1);
  });

  await check('inspect只读，显式测试保存该配置收据，换模型后不自动发请求', async dir => {
    const f = fixture(dir), bot = { id: 'health_bot', providerId: 'beta', model: 'bot-model', harness: 'pi', toolsEnabled: true };
    f.currentState.bots.push(bot);
    const before = await f.inspectBotHealth(bot.id);
    assert.strictEqual(before.ok, true);
    assert.strictEqual(before.health.status, 'unknown');
    assert.strictEqual(f.requests.length, 0);
    const checked = await f.inspectBotHealth(bot.id, true);
    assert.strictEqual(checked.ok, true);
    assert.strictEqual(checked.health.status, 'healthy');
    assert.strictEqual(checked.health.usage.total_tokens, 7);
    assert.strictEqual(f.healthChecks.size, 0);
    assert.strictEqual((await f.inspectBotHealth(bot.id)).health.status, 'healthy');
    bot.model = 'changed-model';
    assert.strictEqual((await f.inspectBotHealth(bot.id)).health.status, 'unknown');
    assert.strictEqual(f.requests.length, 1);
    assert.strictEqual((await f.inspectBotHealth('missing', true)).ok, false);
    f.currentState.bots.push({ ...bot, id: '../invalid' });
    assert.strictEqual((await f.inspectBotHealth('../invalid', true)).ok, false);
    assert.strictEqual(f.requests.length, 1);
  });

  await check('同Bot自检不重复发请求，取消会传到模型并清理检查状态', async dir => {
    const entered = defer();
    let modelSignal;
    const f = fixture(dir, { llm: { chatOnce: async req => { modelSignal = req.signal; entered.resolve(); return new Promise(() => {}); } } });
    const bot = { id: 'cancel_bot', providerId: 'alpha', harness: 'pi', toolsEnabled: true };
    f.currentState.bots.push(bot);
    const pending = f.inspectBotHealth(bot.id, true);
    await entered.promise;
    const duplicate = await f.inspectBotHealth(bot.id, true);
    assert.strictEqual(duplicate.ok, false);
    assert.strictEqual(duplicate.health.status, 'unknown');
    assert.match(duplicate.health.reason, /仍在进行/);
    assert.strictEqual(f.drivers.length, 1);
    f.healthChecks.get(bot.id).abort();
    const result = await pending;
    assert.strictEqual(result.ok, false);
    assert.strictEqual(modelSignal.aborted, true);
    assert.strictEqual(f.healthChecks.size, 0);
    assert.notStrictEqual((await f.inspectBotHealth(bot.id)).health.status, 'healthy');
  });

  return results;
}

module.exports = { run };
