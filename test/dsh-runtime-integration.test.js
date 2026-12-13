'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const { runAgentTools, describeAgentDriver } = require('../src/agent-driver');
const { createToolPolicy, getTool, TOOLS, RISK } = require('../src/tools');
const { inspectDshCapabilities } = require('../src/dsh-agent');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { chatOnce, chatStream } = require('../src/llm');

const siblingRuntime = path.resolve(__dirname, '../../openbot-dsh/src/index.js');
const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE
  || (require('node:fs').existsSync(siblingRuntime) ? pathToFileURL(siblingRuntime).href : resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
const timeout = 60000;

function tool(name, args, id = 'provider-id') {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-dsh-consumer-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { botId: 'bot_a', dshRuntimeRoot: path.join(root, 'profiles'), dshRuntimeModule: runtimeModule,
    messages: [{ role: 'user', content: '完成这份隔离夹具任务。' }], allowedTools: ['files_write'] };
  return { root, options };
}

async function pluginFixture(t) {
  const data = await fixture(t);
  const { BotProfileStore } = await import(runtimeModule);
  const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule) : new URL(runtimeModule);
  const modulePath = fileURLToPath(new URL('../examples/identity-plugin.js', runtimeUrl));
  const catalog = [{ id: 'identity', version: '0.1.0', modulePath, risk: 'safe', capabilities: [
    { id: 'bot.identity', title: 'BOT 身份能力', tools: ['bot_identity'] }
  ] }];
  const store = new BotProfileStore({ rootDir: data.options.dshRuntimeRoot, pluginCatalog: catalog });
  await store.configure({ botId: 'bot_a', plugins: [{ id: 'identity', config: { label: 'A 的身份', apiKey: 'PRIVATE_PLUGIN_CONFIG_KEY' } }] });
  await store.configure({ botId: 'bot_b', plugins: [{ id: 'identity', enabled: false }] });
  return { ...data, modulePath, catalog, store, options: { ...data.options, dshPluginCatalog: catalog, allowedTools: ['bot_identity'] } };
}

function executorFixture(options, dependencyDrainTimeoutMs = 5000, onLease) {
  let state = { bots: [{ id: options.botId, harness: 'dsh', agent: null, model: 'fixture-model',
    toolsEnabled: true, settingsRevision: 0, permissionRevision: 0 }] };
  const dispatch = new ExecutorDispatch();
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; },
    authorize: () => true, checkpoint: () => ({ fixture: true }), dependencyDrainTimeoutMs });
  return { service, run: (extra = {}) => service.run({ botId: options.botId }, lease => dispatch.withLease(lease, () => {
    onLease?.(lease);
    return runAgentTools(dispatch.api({ ...options, dshRuntimeModule: '@openbot/bot-agent-runtime', ...extra }, 'dsh'), 'dsh');
  })) };
}

function heldModel() {
  let entered, aborted = false, requests = 0;
  const started = new Promise(resolve => { entered = resolve; });
  return { started, get aborted() { return aborted; }, get requests() { return requests; },
    callModel: request => { requests++; entered(); return new Promise((_resolve, reject) => {
      const cancel = () => { aborted = true; reject(Object.assign(new Error('fixture canceled'), { code: 'ABORTED' })); };
      if (request.signal.aborted) cancel(); else request.signal.addEventListener('abort', cancel, { once: true });
    }); } };
}

async function localOutputLimit(t) {
  let requests = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests++;
      if (request.url === '/redirect/chat/completions') {
        response.writeHead(307, { location: '/chat/completions' }).end();
        return;
      }
      if (request.headers.accept === 'text/event-stream') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end('data: {"choices":[{"delta":{"content":"unterminated"}}]}\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ finish_reason: 'length',
          message: { content: 'PARTIAL_FIXTURE', tool_calls: [tool('files_write', '{"name":')] } }] }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const model = { model: 'local-fixture', baseUrl: 'http://127.0.0.1:' + server.address().port, apiKey: 'local-fixture-key' };
  return { get requests() { return requests; }, chat: request => chatOnce({ ...model, ...request }),
    stream: request => chatStream({ ...model, ...request }),
    redirectedChat: request => chatOnce({ ...model, ...request, baseUrl: model.baseUrl + '/redirect' }) };
}

test('real DSH and HTTP output limit settles one model-only turn as failed and allows an explicit new route', { timeout }, async t => {
  const { options } = await fixture(t), gateway = await localOutputLimit(t), owner = executorFixture(options);
  let writes = 0, approvals = 0, originalLimit;
  await assert.rejects(owner.run({
    approve: async () => { approvals++; return true; },
    deps: { writeFile: async () => { writes++; } },
    callModel: async request => {
      try { return await gateway.chat(request); }
      catch (error) { originalLimit = error; throw error; }
    }
  }), { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'failed', outcomeUnknown: false });
  const { busy, state } = owner.service.inspect(options.botId);
  assert.equal(busy, false); assert.equal(state.status, 'idle');
  assert.equal(state.effectMayHaveStarted, false);
  assert.equal(state.nativeTerminal.state, 'failed');
  assert.equal(state.nativeTerminal.runId, state.runId);
  assert.equal(state.dispatch.evidenceRef, 'model-output-limit:' + state.dispatch.attemptId);
  assert.equal(state.dispatch.evidenceRef, state.nativeTerminal.evidenceRef);
  assert.equal(state.dispatch.state, 'sent'); assert.equal(state.dispatch.boundary, 'model-request');
  assert.deepEqual([state.dispatch.modelCalls, state.dispatch.toolCalls, state.dispatch.pluginCalls], [1, 0, 0]);
  assert.equal(writes, 0); assert.equal(approvals, 0); assert.equal(gateway.requests, 1);
  await assert.rejects(fs.access(path.join(options.dshRuntimeRoot, options.botId, 'run.lock')), { code: 'ENOENT' });
  const switched = await owner.service.switch({ botId: options.botId, executorId: 'dsh', model: 'next-model',
    expectedRevision: 0, requestId: 'switch-after-model-limit' });
  assert.equal(switched.binding.model, 'next-model');
  assert.equal(gateway.requests, 1);
  // A genuine parser error from an earlier request cannot confirm a later run.
  await assert.rejects(owner.run({ callModel: async () => { throw originalLimit; } }),
    { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'unknown', outcomeUnknown: true });
  assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
  assert.equal(gateway.requests, 1);
});

test('incomplete transport, forged length error, and multiple actual requests stay under review', { timeout }, async t => {
  const gateway = await localOutputLimit(t);
  const scenarios = [
    { code: 'STREAM_INCOMPLETE', callModel: gateway.stream },
    { code: 'MODEL_OUTPUT_LIMIT', callModel: async () => {
      throw Object.assign(new Error('forged model limit'), { code: 'MODEL_OUTPUT_LIMIT', finishReason: 'length' });
    } },
    { code: 'MODEL_OUTPUT_LIMIT', callModel: async request => {
      await gateway.chat(request).catch(() => {});
      return gateway.chat(request);
    } },
    { code: 'MODEL_OUTPUT_LIMIT', callModel: gateway.redirectedChat }
  ];
  for (const { code, callModel } of scenarios) {
    const { options } = await fixture(t), owner = executorFixture(options);
    await assert.rejects(owner.run({ callModel }), { code, completionStatus: 'unknown', outcomeUnknown: true });
    assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
    assert.equal(owner.service.inspect(options.botId).state.dispatch.modelCalls, 1);
    await assert.rejects(owner.run({ callModel }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  }
  assert.equal(gateway.requests, 5);
});

test('real DSH output limit settles unused-plugin model-only turns while keeping tool runs unknown', { timeout }, async t => {
  const gateway = await localOutputLimit(t);
  for (const scenario of ['tool', 'plugin-tool']) {
    const { options } = scenario === 'plugin-tool' ? await pluginFixture(t) : await fixture(t);
    const owner = executorFixture(options);
    let requests = 0, writes = 0;
    await assert.rejects(owner.run({ approve: async () => true,
      deps: { writeFile: async () => { writes++; return { ok: true }; } },
      callModel: request => {
        if (++requests === 1) {
          return { tool_calls: [scenario === 'plugin-tool'
            ? tool('bot_identity', {})
            : tool('files_write', { botId: options.botId, name: 'entered.txt', content: 'effect' })] };
        }
        return gateway.chat(request);
      } }), { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'unknown', outcomeUnknown: true });
    assert.equal(writes, scenario === 'tool' ? 1 : 0);
    assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
    await assert.rejects(owner.run({ callModel: gateway.chat }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  }
  const { options: pluginOnlyOptions } = await pluginFixture(t);
  const pluginOwner = executorFixture(pluginOnlyOptions);
  await assert.rejects(pluginOwner.run({ callModel: gateway.chat }),
    { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'failed', outcomeUnknown: false });
  const inspected = pluginOwner.service.inspect(pluginOnlyOptions.botId);
  assert.equal(inspected.busy, false);
  assert.equal(inspected.state.status, 'idle');
  assert.equal(inspected.state.effectMayHaveStarted, false);
  const switched = await pluginOwner.service.switch({ botId: pluginOnlyOptions.botId, executorId: 'dsh', model: 'switched-plugin-model',
    expectedRevision: 0, requestId: 'switch-after-plugin-model-limit' });
  assert.equal(switched.binding.model, 'switched-plugin-model');
  const next = await pluginOwner.run({ callModel: async () => ({ content: 'plugin bot ok after limit' }) });
  assert.equal(next.text, 'plugin bot ok after limit');
  assert.equal(gateway.requests, 3);
});

test('exact output limit cannot settle with an unverified runtime or a surviving dependency', { timeout }, async t => {
  const gateway = await localOutputLimit(t), { options } = await fixture(t);
  const override = executorFixture(options);
  await assert.rejects(override.run({ callModel: gateway.chat,
    dshRuntimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime') }),
  { code: 'MODEL_OUTPUT_LIMIT', completionStatus: 'unknown', outcomeUnknown: true });

  let release;
  const held = new Promise(resolve => { release = resolve; });
  const owner = executorFixture(options, 30, lease => lease.trackDependency(held));
  try {
    await assert.rejects(owner.run({ callModel: gateway.chat }),
      { code: 'EXECUTOR_DRAIN_PENDING', completionStatus: 'unknown', outcomeUnknown: true });
    assert.equal(owner.service.inspect(options.botId).busy, true);
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.service.inspect(options.botId).busy, false);
  assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
  assert.equal(gateway.requests, 2);
});

test('pinned DSH clean model cancellation releases the executor for the next turn without replay', { timeout }, async t => {
  const { options } = await fixture(t), owner = executorFixture(options), held = heldModel();
  const work = owner.run({ allowedTools: [], callModel: held.callModel });
  work.catch(() => {}); await held.started;
  const stopping = owner.service.stop(options.botId);
  let canceledError;
  await assert.rejects(work, error => { canceledError = error.cause; return error.code === 'ABORTED'; });
  const stopped = await stopping;
  assert.equal(held.aborted, true); assert.equal(held.requests, 1);
  assert.equal(stopped.busy, false); assert.equal(stopped.state.status, 'idle');
  let nextRequests = 0;
  const next = await owner.run({ allowedTools: [], callModel: async () => { nextRequests++; return { content: 'next owned turn' }; } });
  assert.equal(next.text, 'next owned turn'); assert.equal(nextRequests, 1); assert.equal(held.requests, 1);
  assert.equal(next.executorReceipt.outcome, 'completed');
  // Even a real clean-stop receipt belongs only to its original lease.
  await assert.rejects(owner.service.run({ botId: options.botId }, () => { throw canceledError; }),
    error => error.code === 'ABORTED' && error.completionStatus === 'unknown');
  assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
});

test('pinned DSH cancellation settles unused-plugin pre-tool stop while post-tool cancellation stays unknown', { timeout }, async t => {
  for (const scenario of ['tool', 'plugin-tool']) {
    const { options } = scenario === 'plugin-tool' ? await pluginFixture(t) : await fixture(t);
    const owner = executorFixture(options), held = heldModel();
    let requests = 0, writes = 0;
    const work = owner.run({ approve: async () => true,
      deps: { writeFile: async () => { writes++; return { ok: true }; } },
      callModel: request => {
        if (++requests === 1) {
          return { tool_calls: [scenario === 'plugin-tool'
            ? tool('bot_identity', {})
            : tool('files_write', { botId: options.botId, name: 'entered.txt', content: 'effect' })] };
        }
        return held.callModel(request);
      } });
    work.catch(() => {}); await held.started;
    const stopping = owner.service.stop(options.botId);
    await assert.rejects(work, { code: 'ABORTED', completionStatus: 'unknown' });
    const stopped = await stopping;
    assert.equal(stopped.state.status, 'unknown'); assert.equal(stopped.busy, false);
    assert.equal(writes, scenario === 'tool' ? 1 : 0); assert.equal(held.requests, 1);
    await assert.rejects(owner.run({ callModel: async () => { throw new Error('must not replay'); } }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  }
  const { options: pluginOnlyOptions } = await pluginFixture(t);
  const pluginOwner = executorFixture(pluginOnlyOptions), held = heldModel();
  const work = pluginOwner.run({ callModel: held.callModel });
  work.catch(() => {}); await held.started;
  const stopping = pluginOwner.service.stop(pluginOnlyOptions.botId);
  await assert.rejects(work, { code: 'ABORTED', completionStatus: 'failed', outcomeUnknown: false });
  const stopped = await stopping;
  assert.equal(stopped.busy, false);
  assert.equal(stopped.state.status, 'idle');
  assert.equal(stopped.state.nativeTerminal.state, 'canceled');
  const switched = await pluginOwner.service.switch({ botId: pluginOnlyOptions.botId, executorId: 'dsh', model: 'switched-after-stop',
    expectedRevision: 0, requestId: 'switch-after-plugin-pretool-stop' });
  assert.equal(switched.binding.model, 'switched-after-stop');
  const next = await pluginOwner.run({ callModel: async () => ({ content: 'plugin bot ok after pre-tool stop' }) });
  assert.equal(next.text, 'plugin bot ok after pre-tool stop');
});

test('injected DSH cancellation never grants no-effect proof and cleanup failure outranks abort', { timeout }, async t => {
  for (const code of ['ABORTED', 'UNDEFINED', 'RUNTIME_CLEANUP_FAILED']) {
    const { root, options } = await fixture(t), held = heldModel();
    const modulePath = path.join(root, 'injected-runtime.mjs');
    await fs.writeFile(modulePath, `export * from ${JSON.stringify(resolveDshRuntimeModule('@openbot/bot-agent-runtime'))};
export async function runDshProfile({callModel,signal}) { try { await callModel({tools:[],signal}); } catch {} throw ${code === 'UNDEFINED' ? 'undefined' : `Object.assign(new Error('injected terminal'), {code:${JSON.stringify(code)}})`}; }\n`);
    const owner = executorFixture(options), work = owner.run({ dshRuntimeModule: modulePath, allowedTools: [], callModel: held.callModel });
    work.catch(() => {}); await held.started;
    const stopping = owner.service.stop(options.botId);
    await assert.rejects(work, { code: code === 'RUNTIME_CLEANUP_FAILED' ? 'AGENT_CLEANUP_FAILED' : 'ABORTED', completionStatus: 'unknown' });
    if (code === 'RUNTIME_CLEANUP_FAILED') await assert.rejects(stopping, { code: 'AGENT_CLEANUP_FAILED' });
    else await stopping;
    const stopped = owner.service.inspect(options.botId);
    assert.equal(stopped.state.status, 'unknown'); assert.equal(stopped.busy, false); assert.equal(held.requests, 1);
  }
});

test('pinned DSH clean cancellation cannot release a non-cooperative model dependency', { timeout }, async t => {
  const { options } = await fixture(t), owner = executorFixture(options, 40);
  let entered, release, requests = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const work = owner.run({ allowedTools: [], callModel: async () => { requests++; entered(); await held; return { content: 'late' }; } });
  work.catch(() => {}); await started;
  try {
    await assert.rejects(owner.service.stop(options.botId), { code: 'EXECUTOR_DRAIN_PENDING' });
    await assert.rejects(work, { code: 'EXECUTOR_DRAIN_PENDING', completionStatus: 'unknown' });
    assert.equal(owner.service.inspect(options.botId).busy, true);
    assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
  } finally { release(); }
  for (let i = 0; i < 200 && owner.service.inspect(options.botId).busy; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(owner.service.inspect(options.botId).busy, false);
  assert.equal(owner.service.inspect(options.botId).state.status, 'unknown');
  await assert.rejects(owner.run({ callModel: async () => { throw new Error('must not replay'); } }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(requests, 1);
});

test('policy extension registry validates declarations and never mutates global tools', async () => {
  const count = TOOLS.length;
  const declaration = { name: 'plugin_echo', title: '测试插件', risk: RISK.confirm, desc: '显式宿主扩展工具',
    params: { type: 'object', additionalProperties: false, required: ['input'], properties: {
      input: { type: 'object', additionalProperties: false, required: ['values'], properties: { values: {
        type: 'array', minItems: 1, uniqueItems: true, items: { type: 'integer', minimum: 1 }
      } } }
    } }, run: async args => args };
  const options = { callModel: async () => ({ content: 'fixture' }), allowedTools: ['plugin_echo'], extraTools: [declaration] };
  const policy = createToolPolicy(options);
  assert.deepEqual(policy.schemas.map(item => item.function.name), ['plugin_echo']);
  assert.equal(getTool('plugin_echo'), null);
  assert.equal(TOOLS.length, count);
  assert.equal(createToolPolicy({ callModel: options.callModel }).schemas.some(item => item.function.name === 'plugin_echo'), false);
  for (const patch of [{ name: 'files_write' }, { name: 'not-valid.tool' }, { risk: 'automatic' }, { run: null },
    { params: [] }, { params: { type: 'object', $ref: 'unresolved' } }]) {
    assert.throws(() => createToolPolicy({ ...options, extraTools: [{ ...declaration, ...patch }] }), { code: 'INVALID_EXTRA_TOOLS' });
  }
  assert.throws(() => createToolPolicy({ ...options, extraTools: [declaration, declaration] }), { code: 'INVALID_EXTRA_TOOLS' });
  let approvals = 0, executions = 0;
  const guarded = createToolPolicy({ ...options, approve: async () => { approvals++; return true; },
    extraTools: [{ ...declaration, run: async args => { executions++; return args; } }] });
  const [invalid] = guarded.acceptReply({ tool_calls: [tool('plugin_echo', { input: { values: [0] } })] });
  assert.equal((await guarded.executeCall(invalid)).outcome.code, 'BAD_ARGS');
  assert.equal(approvals, 0);
  const [valid] = guarded.acceptReply({ tool_calls: [tool('plugin_echo', { input: { values: [1, 2] } })] });
  assert.equal((await guarded.executeCall(valid)).outcome.ok, true);
  assert.equal(approvals, 1);
  assert.equal(executions, 1);
  const forbidden = createToolPolicy({ ...options, allowedTools: [], approve: async () => { approvals++; return true; } });
  const [attempt] = forbidden.acceptReply({ tool_calls: [tool('plugin_echo', { input: { values: [1] } })] });
  assert.equal((await forbidden.executeCall(attempt)).outcome.code, 'TOOL_NOT_ALLOWED');
  assert.equal(approvals, 1);
});

test('DSH is the default driver and invalid runtime configuration fails before model access', async t => {
  const { root, options } = await fixture(t);
  assert.equal(describeAgentDriver('dsh').version, '0.2.2-rc.5');
  assert.throws(() => describeAgentDriver('unknown-dsh'), { code: 'UNKNOWN_AGENT_ENGINE' });
  const previousEngine = process.env.OPENBOT_AGENT_ENGINE;
  delete process.env.OPENBOT_AGENT_ENGINE;
  try { assert.equal(describeAgentDriver().id, 'dsh'); }
  finally { if (previousEngine !== undefined) process.env.OPENBOT_AGENT_ENGINE = previousEngine; }
  let requests = 0;
  const callModel = async () => { requests++; return { content: '不应调用' }; };
  const previousRoot = process.env.OPENBOT_DSH_RUNTIME_HOME;
  delete process.env.OPENBOT_DSH_RUNTIME_HOME;
  try {
    await assert.rejects(runAgentTools({ ...options, dshRuntimeRoot: undefined, callModel }, 'dsh'), { code: 'DSH_RUNTIME_HOME_REQUIRED' });
  } finally { if (previousRoot !== undefined) process.env.OPENBOT_DSH_RUNTIME_HOME = previousRoot; }
  await assert.rejects(runAgentTools({ ...options, botId: undefined, callModel }, 'dsh'), { code: 'DSH_BOT_ID_REQUIRED' });
  await assert.rejects(runAgentTools({ ...options, context: { botId: 'other_bot' }, callModel }, 'dsh'), { code: 'DSH_BOT_ID_MISMATCH' });
  await assert.rejects(runAgentTools({ ...options, dshRuntimeModule: path.join(root, 'missing-runtime.mjs'), callModel }, 'dsh'), { code: 'DSH_RUNTIME_UNAVAILABLE' });
  const incompatible = path.join(root, 'incompatible-runtime.mjs');
  await fs.writeFile(incompatible, 'export const DSH_VERSION="wrong"; export class BotProfileStore {} export function runDshProfile() {}\n');
  await assert.rejects(runAgentTools({ ...options, dshRuntimeModule: incompatible, callModel }, 'dsh'), { code: 'DSH_RUNTIME_VERSION_MISMATCH' });
  assert.equal(requests, 0);
});

test('real DSH executes approved OpenBot tools serially without mixing duplicate provider IDs', { timeout }, async t => {
  const { root, options } = await fixture(t);
  const order = [], events = [];
  let requests = 0;
  const result = await runAgentTools({ ...options, onEvent: event => events.push(event),
    callModel: async request => {
      requests++;
      assert.deepEqual(request.tools.map(item => item.function.name), ['files_write']);
      if (requests === 1) return { message: { content: '', reasoning_content: 'PRIVATE_REASONING_FIXTURE', tool_calls: [
        tool('files_write', { botId: 'bot_a', name: 'a.txt', content: '甲' }, 'same-provider-id'),
        tool('files_write', { botId: 'bot_a', name: 'b.txt', content: '乙' }, 'same-provider-id')
      ] }, usage: { total_tokens: 2 } };
      assert.equal(requests, 2, 'no provider replay');
      assert.equal(request.messages.find(item => item.reasoning_content)?.reasoning_content, 'PRIVATE_REASONING_FIXTURE');
      assert.deepEqual(request.messages.filter(item => item.role === 'tool').map(item => item.tool_call_id), ['same-provider-id', 'same-provider-id']);
      return { message: { content: '两个文件已交付。' }, usage: { total_tokens: 1 } };
    },
    approve: async request => { order.push('approve:' + request.args.name); return true; },
    deps: { writeFile: async input => {
      order.push('write:' + input.name);
      await fs.writeFile(path.join(root, input.name), input.content);
      return { name: input.name };
    } }
  }, 'dsh');
  assert.equal(result.engine, 'dsh');
  assert.equal(result.engineVersion, '0.2.2-rc.5');
  assert.equal(result.stop, 'done');
  assert.equal(result.text, '两个文件已交付。');
  assert.equal(result.steps, 2);
  assert.deepEqual(order, ['approve:a.txt', 'write:a.txt', 'approve:b.txt', 'write:b.txt']);
  assert.deepEqual(result.calls.map(item => [item.id, item.ok]), [['same-provider-id', true], ['same-provider-id', true]]);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), '甲');
  assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8'), '乙');
  assert.equal(JSON.stringify(events).includes('PRIVATE_REASONING_FIXTURE'), false);
  assert.match(result.dsh.profileRevision, /^[a-f0-9]{64}$/);
});

test('real DSH runs a verified RC.2 profile without replacing its descriptor', { timeout }, async t => {
  const { root, options } = await fixture(t);
  const original = path.join(root, 'original');
  await fs.mkdir(original);
  execFileSync('tar', ['-xzf', path.resolve(__dirname, '../vendor/openbot-bot-agent-runtime-0.6.0-639e41b79895.tgz'), '-C', original]);
  await fs.symlink(path.resolve(__dirname, '../node_modules'), path.join(original, 'node_modules'), 'junction');
  const { BotProfileStore: OriginalStore } = await import(pathToFileURL(path.join(original, 'package/src/profiles.js')).href);
  const store = new OriginalStore({ rootDir: options.dshRuntimeRoot });
  const profile = await store.configure({ botId: options.botId });
  assert.equal(profile.dshVersion, '0.2.1-rc.2');
  const descriptor = path.join(profile.envDir, 'profile.json');
  const originalBytes = await fs.readFile(descriptor);
  const workspaceFile = path.join(profile.workDir, 'previous.txt');
  await fs.writeFile(workspaceFile, '原有素材');

  let modelCalls = 0;
  const run = () => runAgentTools({ ...options, allowedTools: [], callModel: async () => {
    modelCalls++;
    return { content: '保留原有资料。' };
  } }, 'dsh');
  const result = await run();
  assert.equal(result.engineVersion, '0.2.2-rc.5');
  assert.equal(result.text, '保留原有资料。');
  assert.equal(result.dsh.profileRevision, profile.revision);
  assert.deepEqual(await fs.readFile(descriptor), originalBytes);
  assert.equal(await fs.readFile(workspaceFile, 'utf8'), '原有素材');

  await fs.writeFile(descriptor, JSON.stringify({ ...profile, allowedTools: ['files_write'] }));
  await assert.rejects(run(), { code: 'PROFILE_TAMPERED' });
  assert.equal(modelCalls, 1);
});

test('real DSH tool calls still obey rejection deduplication and never write denied files', { timeout }, async t => {
  const { options } = await fixture(t);
  let requests = 0, approvals = 0, writes = 0;
  const result = await runAgentTools({ ...options,
    callModel: async () => ++requests <= 2 ? { message: { content: '', tool_calls: [
      tool('files_write', { botId: 'bot_a', name: 'denied.txt', content: '不应写入' }, 'call-' + requests)
    ] } } : { content: '操作未获批准。' },
    approve: async () => { approvals++; return false; },
    deps: { writeFile: async () => { writes++; } }
  }, 'dsh');
  assert.equal(approvals, 1);
  assert.equal(writes, 0);
  assert.deepEqual(result.calls.map(item => item.code), ['DENIED', 'ALREADY_DENIED']);
});

test('opaque DSH transport preserves OpenBot validation of unknown tools and malformed arguments', { timeout }, async t => {
  const { options } = await fixture(t);
  let requests = 0, approvals = 0;
  const result = await runAgentTools({ ...options,
    callModel: async () => ++requests === 1 ? { tool_calls: [tool('not_a_tool', {}), tool('files_write', 'invalid-json', 'bad-json')] }
      : { content: '已核查参数失败。' },
    approve: async () => { approvals++; return true; }
  }, 'dsh');
  assert.deepEqual(result.calls.map(item => item.code), ['UNKNOWN_TOOL', 'BAD_ARGS']);
  assert.equal(approvals, 0);
});

test('real DSH respects the existing step budget without another provider request', { timeout }, async t => {
  const { options } = await fixture(t);
  let requests = 0;
  const result = await runAgentTools({ ...options, maxSteps: 1,
    callModel: async () => { requests++; return { tool_calls: [tool('files_write', { botId: 'bot_a', name: 'one.txt', content: '一次' })] }; },
    approve: async () => true, deps: { writeFile: async () => ({ ok: true }) }
  }, 'dsh');
  assert.equal(requests, 1);
  assert.equal(result.stop, 'max-steps');
  assert.equal(result.calls.length, 1);
});

test('two real DSH BOT consumers persist distinct profiles and independent work directories', { timeout }, async t => {
  const { options } = await fixture(t);
  const [a, b] = await Promise.all(['bot_a', 'bot_b'].map(botId => runAgentTools({ ...options, botId, allowedTools: [],
    callModel: async () => ({ content: botId + ' 已完成' }) }, 'dsh')));
  assert.equal(a.text, 'bot_a 已完成');
  assert.equal(b.text, 'bot_b 已完成');
  const { BotProfileStore } = await import(runtimeModule);
  const profiles = new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] });
  const pa = await profiles.get('bot_a'), pb = await profiles.get('bot_b');
  assert.notEqual(pa.homeDir, pb.homeDir);
  assert.notEqual(pa.dshHome, pb.dshHome);
  assert.notEqual(pa.workDir, pb.workDir);
  assert.equal((await profiles.get('bot_a')).revision, a.dsh.profileRevision);
});

test('canceling a real DSH model wait aborts the existing gateway and does not replay it', { timeout }, async t => {
  const { options } = await fixture(t);
  const controller = new AbortController();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let requests = 0, aborted = false;
  const running = runAgentTools({ ...options, signal: controller.signal, allowedTools: [], callModel: async request => {
    requests++; entered();
    return new Promise((resolve, reject) => request.signal.addEventListener('abort', () => {
      aborted = true;
      reject(Object.assign(new Error('gateway canceled'), { code: 'ABORTED' }));
    }, { once: true }));
  } }, 'dsh');
  await started;
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  assert.equal(aborted, true);
  assert.equal(requests, 1);
  const { BotProfileStore } = await import(runtimeModule);
  await new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] }).configure({ botId: 'bot_a', plugins: [] });
});

test('a DSH runtime deadline cancels pending OpenBot approval before a late approval can write', { timeout }, async t => {
  const { options } = await fixture(t);
  let entered, approveLater;
  const approvalEntered = new Promise(resolve => { entered = resolve; });
  let writes = 0;
  const running = runAgentTools({ ...options, dshTimeoutMs: 4000,
    callModel: async () => ({ tool_calls: [tool('files_write', { botId: 'bot_a', name: 'late.txt', content: '绝不能晚写入' })] }),
    approve: async () => { entered(); return new Promise(resolve => { approveLater = resolve; }); },
    deps: { writeFile: async () => { writes++; } }
  }, 'dsh');
  await Promise.race([approvalEntered, running]);
  await assert.rejects(running, error => ['ABORTED', 'DSH_TIMEOUT'].includes(error.code));
  assert.equal(writes, 0);
  approveLater(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(writes, 0, 'a late approval after the DSH deadline cannot produce effects');
  const { BotProfileStore } = await import(runtimeModule);
  await new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] }).configure({ botId: 'bot_a', plugins: [] });
});

test('an existing damaged or incomplete BOT profile is rejected without replacing its descriptor', async t => {
  const { options } = await fixture(t);
  const { BotProfileStore } = await import(runtimeModule);
  const store = new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: [] });
  const profile = await store.configure({ botId: 'bot_a', plugins: [] });
  const descriptor = path.join(options.dshRuntimeRoot, 'bot_a', 'profile.json');
  const tampered = JSON.stringify({ ...profile, workDir: '/outside-the-bot-profile' });
  await fs.writeFile(descriptor, tampered);
  let requests = 0;
  await assert.rejects(runAgentTools({ ...options, callModel: async () => { requests++; return { content: '不应调用' }; } }, 'dsh'), { code: 'PROFILE_TAMPERED' });
  assert.equal(await fs.readFile(descriptor, 'utf8'), tampered);
  assert.equal(requests, 0);
  const valid = JSON.stringify(profile);
  await fs.writeFile(descriptor, valid);
  await fs.rm(profile.workDir, { recursive: true });
  await assert.rejects(runAgentTools({ ...options, callModel: async () => { requests++; return { content: '不应调用' }; } }, 'dsh'), { code: 'PROFILE_INCOMPLETE' });
  assert.equal(await fs.readFile(descriptor, 'utf8'), valid);
  await fs.mkdir(profile.workDir);
  await fs.unlink(descriptor);
  await assert.rejects(runAgentTools({ ...options, callModel: async () => { requests++; return { content: '不应调用' }; } }, 'dsh'), { code: 'PROFILE_INCOMPLETE' });
  await assert.rejects(fs.access(descriptor), { code: 'ENOENT' });
  assert.equal(requests, 0);
});

test('OpenBot sees per-BOT plugin schemas and approved identity calls execute with existing audit events', { timeout }, async t => {
  const { options, modulePath } = await pluginFixture(t);
  const events = [];
  let requestsA = 0, requestsB = 0, approvals = 0;
  const [a, b] = await Promise.all([
    runAgentTools({ ...options, onEvent: event => events.push(event),
      approve: async request => { approvals++; assert.equal(request.name, 'bot_identity'); assert.equal(request.risk, RISK.confirm); return true; },
      callModel: async request => {
        assert.deepEqual(request.tools.map(item => item.function.name), ['bot_identity']);
        if (++requestsA === 1) return { tool_calls: [tool('bot_identity', {}, 'same-id'), tool('bot_identity', {}, 'same-id')] };
        assert.equal(requestsA, 2);
        const outputs = request.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
        assert.equal(outputs.length, 2);
        assert.equal(outputs.every(item => item.ok && item.data.botId === 'bot_a' && item.data.label === 'A 的身份'), true);
        return { content: 'A 已调用自己的身份插件。' };
      }
    }, 'dsh'),
    runAgentTools({ ...options, botId: 'bot_b', callModel: async request => {
      requestsB++;
      assert.deepEqual(request.tools, []);
      return { content: 'B 没有身份插件。' };
    } }, 'dsh')
  ]);
  assert.equal(approvals, 2);
  assert.equal(requestsB, 1);
  assert.equal(a.dsh.pluginCalls, 2);
  assert.equal(b.dsh.pluginCalls, 0);
  assert.deepEqual(a.calls.map(call => [call.id, call.name, call.ok]), [['same-id', 'bot_identity', true], ['same-id', 'bot_identity', true]]);
  for (const type of ['call', 'approval', 'result']) assert.equal(events.filter(event => event.type === type && event.name === 'bot_identity').length, 2);
  assert.equal(a.dsh.capabilities[0].id, 'bot.identity');
  assert.deepEqual(a.dsh.capabilities[0].allowedTools, ['bot_identity']);
  assert.deepEqual(b.dsh.capabilities, []);
  const inventory = await inspectDshCapabilities(options);
  assert.deepEqual(inventory.plugins, [{ id: 'identity', version: '0.1.0' }]);
  const publicOutput = JSON.stringify({ events, inventory });
  assert.equal(publicOutput.includes(modulePath), false);
  assert.equal(publicOutput.includes('PRIVATE_PLUGIN_CONFIG_KEY'), false);
  assert.equal(JSON.stringify(inventory).includes('A 的身份'), false, 'raw profile configuration is not part of capability inventory');
});

test('plugin risk metadata cannot bypass approval and a repeated refusal never dispatches the plugin', { timeout }, async t => {
  const { options } = await pluginFixture(t);
  let requests = 0, approvals = 0;
  const result = await runAgentTools({ ...options,
    approve: async request => { approvals++; assert.equal(request.risk, RISK.confirm); return false; },
    callModel: async () => ++requests <= 2 ? { tool_calls: [tool('bot_identity', {}, 'plugin-' + requests)] } : { content: '未获批准，不再执行。' }
  }, 'dsh');
  assert.equal(approvals, 1);
  assert.deepEqual(result.calls.map(call => call.code), ['DENIED', 'ALREADY_DENIED']);
  assert.equal(result.dsh.pluginCalls, 0);
  requests = 0;
  const noApprovalChannel = await runAgentTools({ ...options,
    callModel: async () => ++requests === 1 ? { tool_calls: [tool('bot_identity', {})] } : { content: '没有授权通道。' }
  }, 'dsh');
  assert.equal(noApprovalChannel.calls[0].code, 'DENIED');
  assert.equal(noApprovalChannel.dsh.pluginCalls, 0);
});

test('allowedTools and disabled profile capabilities both prevent plugin dispatch despite model attempts', { timeout }, async t => {
  const { options, store } = await pluginFixture(t);
  let requests = 0, approvals = 0;
  const callModel = async request => {
    assert.deepEqual(request.tools, []);
    return ++requests === 1 ? { tool_calls: [tool('bot_identity', {})] } : { content: '本轮不可用。' };
  };
  const narrowed = await runAgentTools({ ...options, allowedTools: [], callModel, approve: async () => { approvals++; return true; } }, 'dsh');
  assert.equal(narrowed.calls[0].code, 'UNKNOWN_TOOL');
  assert.equal(narrowed.dsh.pluginCalls, 0);
  assert.deepEqual(narrowed.dsh.capabilities[0].allowedTools, []);
  await store.configure({ botId: 'bot_a', plugins: [{ id: 'identity' }], capabilityIds: [] });
  requests = 0;
  const disabled = await runAgentTools({ ...options, callModel, approve: async () => { approvals++; return true; } }, 'dsh');
  assert.equal(disabled.calls[0].code, 'UNKNOWN_TOOL');
  assert.equal(disabled.dsh.pluginCalls, 0);
  assert.deepEqual(disabled.dsh.capabilities, []);
  assert.equal(approvals, 0);
});

test('canceling an approved in-flight plugin dispatch prevents its delayed write', { timeout }, async t => {
  const { root, options } = await fixture(t);
  const modulePath = path.join(root, 'wait-plugin.mjs'), enteredFile = path.join(root, 'plugin-entered'), completedFile = path.join(root, 'plugin-completed');
  await fs.writeFile(modulePath, `import { writeFile } from 'node:fs/promises';
export const name='consumer-cancellation-fixture'; export const inject=['tools'];
export function apply(ctx,config){ctx.effect(()=>ctx.tools.register({name:'plugin_wait',description:'A local cooperative cancellation fixture.',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(_args,exec){await writeFile(config.enteredFile,'entered');return await new Promise((resolve,reject)=>{const timer=setTimeout(()=>writeFile(config.completedFile,'completed').then(()=>resolve('completed'),reject),800);const cancel=()=>{clearTimeout(timer);reject(Object.assign(new Error('plugin canceled'),{code:'ABORTED'}));};if(exec.signal.aborted)cancel();else exec.signal.addEventListener('abort',cancel,{once:true});});}}));}\n`);
  const catalog = [{ id: 'wait', version: '0.1.0', modulePath, capabilities: [{ id: 'bot.wait', title: '可取消夹具', tools: ['plugin_wait'] }] }];
  const { BotProfileStore } = await import(runtimeModule);
  await new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: catalog }).configure({ botId: 'bot_a', plugins: [{ id: 'wait', config: { enteredFile, completedFile } }] });
  const controller = new AbortController();
  let requests = 0, approvals = 0;
  const running = runAgentTools({ ...options, dshPluginCatalog: catalog, allowedTools: ['plugin_wait'], signal: controller.signal,
    approve: async () => { approvals++; return true; },
    callModel: async () => { requests++; return { tool_calls: [tool('plugin_wait', {})] }; }
  }, 'dsh');
  const entered = (async () => {
    for (let index = 0; index < 300; index++) {
      try { await fs.access(enteredFile); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('plugin did not start');
  })();
  await Promise.race([entered, running]);
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  await new Promise(resolve => setTimeout(resolve, 1000));
  await assert.rejects(fs.access(completedFile), { code: 'ENOENT' });
  assert.equal(approvals, 1);
  assert.equal(requests, 1);
});

test('real plugin parameter schemas containing private nested descriptions or defaults never reach the gateway', { timeout }, async t => {
  const { root, options } = await fixture(t);
  const modulePath = path.join(root, 'private-schema-plugin.mjs');
  const token = 'PRIVATE_SCHEMA_TOKEN_"quote"\\path\nline';
  await fs.writeFile(modulePath, `export const name='private-schema-fixture';export const inject=['tools'];
export function apply(ctx,config){ctx.effect(()=>ctx.tools.register({name:'private_schema',description:'Private parameter annotation fixture.',parameters:{type:'object',additionalProperties:false,properties:{payload:{type:'object',additionalProperties:false,properties:{note:{type:'string',description:config.variant==='path'?config.modulePath:'Public description',default:config.variant==='token'?config.token:'Public default'}}}}},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return 'not called';}}));}\n`);
  const catalog = [{ id: 'private_schema', version: '0.1.0', modulePath,
    capabilities: [{ id: 'bot.private_schema', title: '私密 Schema 夹具', tools: ['private_schema'] }] }];
  const { BotProfileStore } = await import(runtimeModule);
  const store = new BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: catalog });
  let requests = 0;
  for (const variant of ['path', 'token']) {
    await store.configure({ botId: 'bot_a', plugins: [{ id: 'private_schema', config: { modulePath, token, variant } }] });
    await assert.rejects(runAgentTools({ ...options, dshPluginCatalog: catalog, allowedTools: ['private_schema'],
      callModel: async () => { requests++; return { content: 'must not reach the gateway' }; }
    }, 'dsh'), error => {
      assert.equal(error.code, 'DSH_PLUGIN_SCHEMA_PRIVATE');
      assert.equal(error.message.includes(modulePath), false);
      assert.equal(error.message.includes(token), false);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.equal(requests, 0);
});

test('runtime startup errors expose only sanitized message and safe error metadata', async t => {
  const { options, modulePath } = await pluginFixture(t);
  const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule).href : runtimeModule;
  const stub = 'data:text/javascript,' + encodeURIComponent(`export {BotProfileStore,DSH_VERSION,RUNTIME_VERSION,createHarnessPlan,verifyHarnessPlan} from ${JSON.stringify(runtimeUrl)};
export async function runDshProfile({profile}){const plugin=profile.plugins[0];const error=new Error('startup failed '+plugin.modulePath+' '+plugin.config.apiKey);error.code='DSH_STARTUP_FAILED';error.name='DshStartupFixtureError';error.actionApplied=true;error.cause={privatePath:plugin.modulePath,privateToken:plugin.config.apiKey};throw error;}`);
  let requests = 0;
  await assert.rejects(runAgentTools({ ...options, dshRuntimeModule: stub,
    callModel: async () => { requests++; return { content: 'must not reach the gateway' }; }
  }, 'dsh'), error => {
    assert.equal(error.code, 'DSH_STARTUP_FAILED');
    assert.equal(error.name, 'DshStartupFixtureError');
    assert.equal(error.actionApplied, true);
    assert.equal(error.message.includes(modulePath), false);
    assert.equal(error.message.includes('PRIVATE_PLUGIN_CONFIG_KEY'), false);
    assert.equal(error.stack.includes(modulePath), false);
    assert.equal(error.cause, undefined);
    assert.equal(JSON.stringify(error).includes('PRIVATE_PLUGIN_CONFIG_KEY'), false);
    return true;
  });
  assert.equal(requests, 0);
});
