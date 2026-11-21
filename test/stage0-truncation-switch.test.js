'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { runAgentTools } = require('../src/agent-driver');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { chatOnce } = require('../src/llm');

const runtimeModule = resolveDshRuntimeModule('@openbot/bot-agent-runtime');
const timeout = 120000;

function tool(name, args, id = 'provider-id') {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

async function createBotEnv(t, { withPlugin = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-stage0-trunc-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const botId = withPlugin ? 'bot_plugin_auto' : 'bot_plain_auto';
  const dshRuntimeRoot = path.join(root, 'profiles');
  let catalog = null;
  if (withPlugin) {
    const { BotProfileStore } = await import(runtimeModule);
    const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule) : new URL(runtimeModule);
    const modulePath = fileURLToPath(new URL('../examples/identity-plugin.js', runtimeUrl));
    catalog = [{
      id: 'identity',
      version: '0.1.0',
      modulePath,
      risk: 'safe',
      capabilities: [{ id: 'bot.identity', title: 'BOT 身份能力', tools: ['bot_identity'] }]
    }];
    const store = new BotProfileStore({ rootDir: dshRuntimeRoot, pluginCatalog: catalog });
    await store.configure({ botId, plugins: [{ id: 'identity', config: { label: 'Stage0 Plugin Bot' } }] });
  }
  let state = {
    bots: [{
      id: botId,
      harness: 'dsh',
      agent: null,
      model: 'auto',
      toolsEnabled: true,
      settingsRevision: 0,
      permissionRevision: 0
    }]
  };
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({
    catalog: new ExecutorCatalog(),
    getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; },
    authorize: () => true,
    checkpoint: () => ({ fixture: true }),
    dependencyDrainTimeoutMs: 5000
  });
  const baseOptions = {
    botId,
    dshRuntimeRoot,
    dshRuntimeModule: '@openbot/bot-agent-runtime',
    messages: [{ role: 'user', content: 'Stage 0 truncation and switch verification' }],
    allowedTools: withPlugin ? ['bot_identity'] : ['files_write'],
    ...(catalog ? { dshPluginCatalog: catalog } : {})
  };
  const run = (extra = {}) => service.run({ botId }, lease => dispatch.withLease(lease, () =>
    runAgentTools(dispatch.api({ ...baseOptions, ...extra }, 'dsh'), 'dsh')
  ));
  return { root, botId, dshRuntimeRoot, service, run };
}

async function startMockGateway(t) {
  let requests = 0;
  let mode = 'limit';
  let heldPending = null;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests++;
      if (mode === 'limit') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: 'length',
            message: { content: 'PARTIAL_TRUNCATED', tool_calls: [tool('files_write', '{"name":')] }
          }]
        }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: 'OK_AFTER_SWITCH' } }]
        }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = { model: 'local-fixture', baseUrl: 'http://127.0.0.1:' + server.address().port, apiKey: 'fixture-key' };
  return {
    get requests() { return requests; },
    setMode(next) { mode = next; },
    chat: req => chatOnce({ ...base, ...req }),
    heldCall: () => {
      let entered;
      const started = new Promise(resolve => { entered = resolve; });
      return {
        started,
        callModel: req => {
          requests++;
          entered();
          return new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error('fixture aborted'), { code: 'ABORTED' }));
            if (req.signal.aborted) abort();
            else req.signal.addEventListener('abort', abort, { once: true });
          });
        }
      };
    }
  };
}

test('10x no-tool truncation repro and channel switch succeeds across plain and plugin-enabled DSH BOTs', { timeout }, async t => {
  const gateway = await startMockGateway(t);
  const plain = await createBotEnv(t, { withPlugin: false });
  const plugin = await createBotEnv(t, { withPlugin: true });
  let expectedRequests = 0;

  for (let i = 0; i < 10; i++) {
    const env = i % 2 === 0 ? plain : plugin;
    gateway.setMode('limit');
    expectedRequests++;
    await assert.rejects(
      env.run({ callModel: req => gateway.chat(req) }),
      { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'failed', outcomeUnknown: false }
    );
    const inspected = env.service.inspect(env.botId);
    assert.equal(inspected.busy, false, `cycle ${i}: busy must be false`);
    assert.equal(inspected.state.status, 'idle', `cycle ${i}: status must settle to idle`);
    assert.equal(inspected.state.effectMayHaveStarted, false);
    assert.equal(inspected.state.nativeTerminal.state, 'failed');
    await assert.rejects(fs.access(path.join(env.dshRuntimeRoot, env.botId, 'run.lock')), { code: 'ENOENT' });

    const switched = await env.service.switch({
      botId: env.botId,
      executorId: 'dsh',
      model: 'route-after-limit-' + i,
      expectedRevision: inspected.binding.revision,
      requestId: 'switch-limit-' + i
    });
    assert.equal(switched.binding.model, 'route-after-limit-' + i);

    gateway.setMode('ok');
    expectedRequests++;
    const next = await env.run({ callModel: req => gateway.chat(req) });
    assert.equal(next.text, 'OK_AFTER_SWITCH');
    assert.equal(env.service.inspect(env.botId).state.status, 'idle');
  }
  assert.equal(gateway.requests, expectedRequests, 'Zero unconfirmed auto-resends allowed');
});

test('20x consecutive send / interrupt / channel-switch runs with zero false lockups or stale run.lock', { timeout }, async t => {
  const gateway = await startMockGateway(t);
  const plain = await createBotEnv(t, { withPlugin: false });
  const plugin = await createBotEnv(t, { withPlugin: true });
  let expectedRequests = 0;

  for (let i = 0; i < 20; i++) {
    const env = i % 2 === 0 ? plain : plugin;
    const beforeRev = env.service.inspect(env.botId).binding.revision;
    if (i % 2 === 0) {
      const held = gateway.heldCall();
      expectedRequests++;
      const work = env.run({ callModel: held.callModel });
      work.catch(() => {});
      await held.started;
      const stopping = env.service.stop(env.botId);
      await assert.rejects(work, { code: 'ABORTED', completionStatus: 'failed', outcomeUnknown: false });
      const stopped = await stopping;
      assert.equal(stopped.busy, false);
      assert.equal(stopped.state.status, 'idle');
      assert.equal(stopped.state.nativeTerminal.state, 'canceled');
    } else {
      gateway.setMode('limit');
      expectedRequests++;
      await assert.rejects(
        env.run({ callModel: req => gateway.chat(req) }),
        { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'failed', outcomeUnknown: false }
      );
      assert.equal(env.service.inspect(env.botId).state.status, 'idle');
    }

    await assert.rejects(fs.access(path.join(env.dshRuntimeRoot, env.botId, 'run.lock')), { code: 'ENOENT' });

    const switched = await env.service.switch({
      botId: env.botId,
      executorId: 'dsh',
      model: 'cycle-model-' + i,
      expectedRevision: beforeRev,
      requestId: 'cycle-switch-' + i
    });
    assert.equal(switched.binding.model, 'cycle-model-' + i);

    gateway.setMode('ok');
    expectedRequests++;
    const followUp = await env.run({ callModel: req => gateway.chat(req) });
    assert.equal(followUp.text, 'OK_AFTER_SWITCH');
    assert.equal(env.service.inspect(env.botId).busy, false);
    assert.equal(env.service.inspect(env.botId).state.status, 'idle');
  }
  assert.equal(gateway.requests, expectedRequests, 'Total requests must strictly match explicit runs');
});
