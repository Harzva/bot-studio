'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { createOrgWorkspaceExecutor } = require('../src/org-workspace-executor');
const { runToolLoop } = require('../src/tools');

const scope = (extra = {}) => ({ botId: 'dev', orgSpaceId: 'engineering', conversationId: 'group:engineering', mode: 'group', ...extra });
const messages = text => [{ role: 'system', content: '只使用当前空间。' }, { role: 'user', content: text }];
const code = expected => error => error.code === expected;
function fixture(overrides = {}) {
  const state = {
    bot: { id: 'dev', name: 'DevBot', persona: '严谨', providerId: 'provider1', model: 'configured-model', harness: 'dsh', toolsEnabled: true },
    effective: { apiKey: 'test-provider-key-not-for-model', baseUrl: 'https://model.invalid/v1', model: 'provider-model', profileId: 'provider1', source: 'profile' },
    hosts: [], calls: [], drivers: [], closed: false
  };
  const defaults = {
    rootDir: path.join(os.tmpdir(), 'openbot-org-executor-test'),
    getBot: id => state.bot?.id === id ? state.bot : null,
    getEffectiveConfig: providerId => {
      assert.equal(providerId, 'provider1');
      return state.effective;
    },
    apiSettings: (bot, effective) => ({ apiKey: effective.apiKey, baseUrl: effective.baseUrl,
      model: bot.model || effective.model, temperature: bot.temperature }),
    assertOpen: () => { if (state.closed) throw Object.assign(new Error('应用正在关闭'), { code: 'APP_CLOSING' }); },
    describeDriver: id => {
      if (!['dsh', 'pi', 'legacy'].includes(id || 'dsh')) throw Object.assign(new Error('未知 Harness'), { code: 'UNKNOWN_AGENT_ENGINE' });
      state.drivers.push(id || 'dsh');
      return { id: id || 'dsh', version: 'test-version', adapterVersion: 'test-adapter' };
    },
    streamChat: async opts => {
      state.calls.push(opts);
      opts.onDelta?.('真实');
      return { text: '真实结果：' + opts.messages.at(-1).content, usage: { prompt_tokens: 20, completion_tokens: 5 } };
    },
    createHost: options => {
      const saved = { ...options };
      state.hosts.push(saved);
      return { runAgentTools: async (opts, driver) => {
        saved.opts = opts; saved.driver = driver;
        await opts.beforeModel({ signal: opts.signal });
        const reply = await opts.callModel({ messages: opts.messages, signal: opts.signal });
        return { stop: 'done', text: reply.content, usage: reply.usage, internal: { apiKey: state.effective.apiKey } };
      } };
    }
  };
  return { state, executor: createOrgWorkspaceExecutor({ ...defaults, ...overrides }), defaults };
}
const run = (fixture, extra = {}) => fixture.executor.runText({ bot: fixture.state.bot, scope: scope(), messages: messages('工程结果'), ...extra });

test('temporary participation does not open persistent settings, files or plugin tools', async () => {
  const f = fixture({
    getSettingsDeps: () => { throw new Error('must not open settings'); },
    prepareRuntime: () => { throw new Error('must not bind persistent instance'); }
  });
  f.state.bot.temporaryContext = true;
  await run(f);
  assert.deepEqual(f.state.hosts[0].opts.allowedTools, []);
  assert.equal('deps' in f.state.hosts[0].opts, false);
  assert.equal(f.state.calls.length, 1);
});

async function localModel(t, reply) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = ''; request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const input = JSON.parse(body); requests.push(input);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply(input, requests.length)));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { requests, baseUrl: 'http://127.0.0.1:' + server.address().port };
}

test('tool-enabled workspace uses an explicit response budget through actual HTTP for both tool and final rounds', async t => {
  const receipt = 'local-receipt-' + require('node:crypto').randomUUID(); let reads = 0, steps;
  const model = await localModel(t, (request, round) => ({ choices: [{
    // A deterministic response-envelope fixture: the old implicit512 must fail.
    finish_reason: request.max_tokens < 4096 ? 'length' : round === 1 ? 'tool_calls' : 'stop',
    message: round === 1 ? { role: 'assistant', content: null, tool_calls: [{ id: 'read', type: 'function',
      function: { name: 'settings_read', arguments: '{"target":"preferences"}' } }] }
      : { role: 'assistant', content: receipt }
  }], usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 } }));
  const f = fixture({ getSettingsDeps: () => ({ settingsRead: () => { reads++; return { receipt }; } }),
    prepareRuntime: () => ({ maxSteps: 4 }),
    createHost: () => ({ runAgentTools: options => { steps = options.maxSteps; return runToolLoop(options); } }) });
  f.state.effective.baseUrl = model.baseUrl;
  const result = await run(f);
  assert.equal(result.text, receipt); assert.equal(reads, 1); assert.equal(model.requests.length, 2); assert.equal(steps, 4);
  for (const request of model.requests) {
    assert.equal(request.max_tokens, 4096); assert.equal(request.model, 'configured-model');
    assert.equal(request.stream, false); assert.ok(request.tools.length);
    assert.equal(Object.hasOwn(request, 'thinking'), false); assert.equal(Object.hasOwn(request, 'reasoning_effort'), false);
  }
});

test('local HTTP preserves shared nonstream default and explicit small response limits outside workspace host policy', async t => {
  const model = await localModel(t, () => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }));
  const { chatOnce } = require('../src/llm');
  for (const maxTokens of [undefined, 1, 800, 1200, 2048]) {
    const response = await chatOnce({ baseUrl: model.baseUrl, apiKey: 'local-key', model: 'local',
      messages: messages('local request'), ...(maxTokens === undefined ? {} : { maxTokens }) });
    assert.equal(response.text, 'ok');
  }
  assert.deepEqual(model.requests.map(request => request.max_tokens), [512, 1, 800, 1200, 2048]);
});

test('workspace response budget never accepts or retries an HTTP length-terminated partial tool request', async t => {
  let writes = 0, approvals = 0;
  const model = await localModel(t, () => ({ choices: [{ finish_reason: 'length', message: { role: 'assistant',
    content: 'PARTIAL_CANARY', tool_calls: [{ id: 'partial', type: 'function', function: {
      name: 'settings_update', arguments: '{"target":"class","expectedRevision":0,"patch":' } }] } }],
    usage: { prompt_tokens: 31, completion_tokens: 4096, total_tokens: 4127 } }));
  const f = fixture({ getSettingsDeps: () => ({ settingsUpdate: () => { writes++; }, approveTool: () => { approvals++; return true; } }),
    prepareRuntime: () => ({ maxSteps: 4 }), createHost: () => ({ runAgentTools: options => runToolLoop(options) }) });
  f.state.effective.baseUrl = model.baseUrl;
  await assert.rejects(run(f), error => error.code === 'MODEL_OUTPUT_LIMIT' && !JSON.stringify(error).includes('PARTIAL_CANARY'));
  assert.equal(model.requests.length, 1); assert.equal(model.requests[0].max_tokens, 4096);
  assert.equal(writes, 0); assert.equal(approvals, 0);
});

test('same Bot uses different space roots and exact isolated transcripts, with no tools or extra model parameters', async () => {
  const f = fixture(), deltas = [];
  const a = await run(f, { onDelta: text => deltas.push(text) });
  const b = await run(f, { scope: scope({ orgSpaceId: 'restaurant', conversationId: 'group:restaurant' }), messages: messages('餐厅结果') });
  assert.deepEqual(a, { text: '真实结果：工程结果', usage: { prompt_tokens: 20, completion_tokens: 5 } });
  assert.equal(b.text, '真实结果：餐厅结果');
  assert.deepEqual(deltas, ['真实']);
  assert.notEqual(f.state.hosts[0].rootDir, f.state.hosts[1].rootDir);
  for (const host of f.state.hosts) {
    assert.equal(path.dirname(host.rootDir), path.join(f.defaults.rootDir, 'org-text-sessions'));
    assert.match(path.basename(host.rootDir), /^[a-f0-9]{64}$/);
    assert.deepEqual(host.opts.allowedTools, []);
    assert.equal(host.opts.maxSteps, 1);
    assert.equal(host.opts.botId, 'dev');
    assert.equal(host.opts.context.botId, 'dev');
    assert.match(host.opts.context.runId, /^[0-9a-f-]{36}$/);
    assert.equal(host.driver, 'dsh');
    assert.equal('deps' in host.opts, false);
  }
  assert.notEqual(f.state.hosts[0].opts.context.runId, f.state.hosts[1].opts.context.runId);
  assert.deepEqual(f.state.calls.map(call => call.messages), [messages('工程结果'), messages('餐厅结果')]);
  for (const call of f.state.calls) {
    assert.equal(call.apiKey, f.state.effective.apiKey);
    assert.equal(call.model, 'configured-model');
    assert.equal('tools' in call, false);
    assert.equal('maxTokens' in call, false);
    assert.equal('scope' in call, false);
    assert.equal('rootDir' in call, false);
  }
  assert.equal(JSON.stringify([a, b]).includes(f.state.effective.apiKey), false);
});

test('every scope component participates in the stable private host directory', async () => {
  const f = fixture();
  await run(f);
  await run(f);
  await run(f, { scope: scope({ conversationId: 'other' }) });
  await run(f, { scope: scope({ mode: 'private' }) });
  await run(f, { scope: scope({ mode: 'private', orgSpaceId: null }) });
  const roots = f.state.hosts.map(host => host.rootDir);
  assert.equal(roots[0], roots[1]);
  assert.equal(new Set(roots).size, 4);
});

test('selected existing dsh, pi and legacy drivers are preserved', async () => {
  for (const harness of ['dsh', 'pi', 'legacy', undefined]) {
    const f = fixture();
    f.state.bot.harness = harness;
    f.state.bot.temperature = 0.4;
    await run(f);
    assert.equal(f.state.hosts[0].driver, harness || 'dsh');
    assert.equal(f.state.calls[0].temperature, 0.4);
    assert.deepEqual(f.state.hosts[0].opts.allowedTools, []);
  }
});

test('unsupported CLI, workspace-bound and node Bots never start a host or call a model', async () => {
  for (const fields of [{ agent: { id: 'codex' } }, { workspaceBinding: {} },
    { executionLocation: 'node' }, { executionLocation: 'remote' }, { nodeHostId: 'cloud1' }]) {
    const f = fixture();
    Object.assign(f.state.bot, fields);
    assert.ok(f.executor.unsupportedReason(f.state.bot));
    await assert.rejects(run(f), code('ORG_EXECUTION_UNSUPPORTED'));
    assert.equal(f.state.hosts.length, 0);
    assert.equal(f.state.calls.length, 0);
  }
  const f = fixture();
  assert.equal(f.executor.unsupportedReason(f.state.bot), '');
  assert.ok(f.executor.unsupportedReason(null));
});

test('missing Bot, missing key, invalid model and unsupported Harness fail without fallback', async () => {
  for (const [mutate, expected] of [
    [f => { f.state.bot = null; }, 'ORG_BOT_NOT_FOUND'],
    [f => { f.state.effective.apiKey = ''; }, 'NO_KEY'],
    [f => { f.state.bot.model = 'custom'; }, 'INVALID_MODEL'],
    [f => { f.state.bot.harness = 'unknown'; }, 'UNKNOWN_AGENT_ENGINE']
  ]) {
    const f = fixture(), original = structuredClone(f.state.bot);
    mutate(f);
    await assert.rejects(run(f, { bot: original }), code(expected));
    assert.equal(f.state.hosts.length, 0);
    assert.equal(f.state.calls.length, 0);
  }
});

test('scope actors, bounded identifiers and unissued extra parameters are rejected', async () => {
  const f = fixture();
  await assert.rejects(run(f, { scope: scope({ botId: 'other' }) }), code('ORG_SCOPE_MISMATCH'));
  for (const invalid of [scope({ orgSpaceId: '../../escape' }), scope({ conversationId: 'a'.repeat(161) }),
    scope({ orgSpaceId: null }), scope({ mode: 'anything' }), { ...scope(), allowedTools: ['screen'] }, {}, null]) {
    await assert.rejects(run(f, { scope: invalid }), code('INVALID_SCOPE'));
  }
  let accessed = false;
  const accessor = { ...scope() };
  Object.defineProperty(accessor, 'botId', { get() { accessed = true; return 'dev'; } });
  await assert.rejects(run(f, { scope: accessor }), code('INVALID_SCOPE'));
  assert.equal(accessed, false);
  assert.equal(f.state.hosts.length, 0);
  assert.equal(f.state.calls.length, 0);
});

test('constructor rejects generic or nonabsolute roots and missing trusted hooks', () => {
  const f = fixture();
  for (const rootDir of [undefined, '', '.', '/', os.homedir(), path.join(os.homedir(), '.')]) {
    assert.throws(() => createOrgWorkspaceExecutor({ ...f.defaults, rootDir }), code('DSH_RUNTIME_HOME_REQUIRED'));
  }
  assert.throws(() => createOrgWorkspaceExecutor({ ...f.defaults, getBot: undefined }), code('ORG_EXECUTOR_INVALID'));
});

test('caller Bot snapshot must match live prompt and routing identity', async () => {
  const f = fixture(), stale = structuredClone(f.state.bot);
  f.state.bot.persona = '不同人设';
  await assert.rejects(run(f, { bot: stale }), code('ORG_EXECUTION_CHANGED'));
  assert.equal(f.state.hosts.length, 0);
  assert.equal(f.state.calls.length, 0);
});

test('lifecycle and beforeModel failures block host creation and model calls', async () => {
  const f = fixture();
  f.state.closed = true;
  await assert.rejects(run(f), code('APP_CLOSING'));
  f.state.closed = false;
  await assert.rejects(run(f, { beforeModel: () => { throw Object.assign(new Error('成员资格已撤销'), { code: 'SCOPE_DENIED' }); } }), code('SCOPE_DENIED'));
  await assert.rejects(run(f, { beforeModel: async () => { f.state.closed = true; } }), code('APP_CLOSING'));
  assert.equal(f.state.hosts.length, 0);
  assert.equal(f.state.calls.length, 0);
});

test('missing provider usage is omitted rather than persisted as null', async () => {
  for (const usage of [undefined, null]) {
    const f = fixture({ streamChat: async () => ({ text: '完整文本', usage }) });
    assert.deepEqual(await run(f), { text: '完整文本' });
  }
});

test('configuration edits or deletion during the external guard are caught before any model call', async () => {
  for (const [mutate, expected] of [
    [f => { f.state.bot = null; }, 'ORG_BOT_NOT_FOUND'],
    [f => { f.state.bot.persona = 'creative'; }, 'ORG_EXECUTION_CHANGED'],
    [f => { f.state.bot.model = 'new-model'; }, 'ORG_EXECUTION_CHANGED'],
    [f => { f.state.bot.harness = 'pi'; }, 'ORG_EXECUTION_CHANGED'],
    [f => { f.state.bot.agent = { id: 'codex' }; }, 'ORG_EXECUTION_UNSUPPORTED'],
    [f => { f.state.bot.executionLocation = 'node'; }, 'ORG_EXECUTION_UNSUPPORTED'],
    [f => { f.state.bot.workspaceBinding = { workspaceId: 'other' }; }, 'ORG_EXECUTION_UNSUPPORTED'],
    [f => { f.state.effective.apiKey = 'new-test-key'; }, 'ORG_EXECUTION_CHANGED'],
    [f => { f.state.effective.baseUrl = 'https://different.invalid/v1'; }, 'ORG_EXECUTION_CHANGED']
  ]) {
    const f = fixture();
    await assert.rejects(run(f, { beforeModel: () => mutate(f) }), code(expected));
    assert.equal(f.state.hosts.length, 0);
    assert.equal(f.state.calls.length, 0);
  }
});

test('model entry rechecks scope even when a host omits its own beforeModel callback', async () => {
  const f = fixture({ createHost: () => ({ runAgentTools: async opts => {
    f.state.bot.model = 'changed-after-host-start';
    await opts.callModel({ messages: opts.messages, signal: opts.signal });
    assert.fail('changed model must not run');
  } }) });
  await assert.rejects(run(f), code('ORG_EXECUTION_CHANGED'));
  assert.equal(f.state.calls.length, 0);
});

test('pre-cancellation and cancellation inside guard never start the model', async () => {
  const f = fixture(), controller = new AbortController();
  controller.abort();
  await assert.rejects(run(f, { signal: controller.signal }), code('ABORTED'));
  const second = new AbortController();
  await assert.rejects(run(f, { signal: second.signal, beforeModel: () => second.abort() }), code('ABORTED'));
  assert.equal(f.state.hosts.length, 0);
  assert.equal(f.state.calls.length, 0);
});

test('cancellation reaches model and a late cooperative result cannot return success', async () => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ streamChat: opts => {
    f.state.calls.push(opts);
    entered();
    return new Promise(resolve => { release = resolve; });
  } });
  const controller = new AbortController(), running = run(f, { signal: controller.signal });
  await started;
  assert.equal(f.state.calls[0].signal.aborted, false);
  controller.abort();
  assert.equal(f.state.calls[0].signal.aborted, true);
  release({ text: 'too late', usage: {} });
  await assert.rejects(running, code('ABORTED'));
});

test('late API edits, Bot deletion and lifecycle shutdown reject a finished provider response', async () => {
  for (const [mutate, expected] of [
    [f => { f.state.effective.apiKey = 'changed-key'; }, 'ORG_EXECUTION_CHANGED'],
    [f => { f.state.bot = null; }, 'ORG_BOT_NOT_FOUND'],
    [f => { f.state.closed = true; }, 'APP_CLOSING']
  ]) {
    const f = fixture({ streamChat: async opts => {
      f.state.calls.push(opts);
      mutate(f);
      return { text: 'stale result', usage: {} };
    } });
    await assert.rejects(run(f), code(expected));
    assert.equal(f.state.calls.length, 1);
  }
});

test('host completion is checked again, and incomplete stops never report success', async () => {
  const f = fixture({ createHost: () => ({ runAgentTools: async opts => {
    const reply = await opts.callModel({ messages: opts.messages });
    f.state.bot.persona = 'changed-after-model';
    return { stop: 'done', text: reply.content };
  } }) });
  await assert.rejects(run(f), code('ORG_EXECUTION_CHANGED'));
  for (const stop of ['maxSteps', 'cancelled', 'failed', undefined]) {
    const g = fixture({ createHost: () => ({ runAgentTools: async () => ({ stop, text: 'partial' }) }) });
    await assert.rejects(run(g), code('CHAT_INCOMPLETE'));
    assert.equal(g.state.calls.length, 0);
  }
});

test('ordinary chat updates cannot change the copied space transcript or invalidate its run', async () => {
  const f = fixture(), input = messages('空间原文');
  const result = await run(f, { messages: input, beforeModel: () => {
    input[1].content = 'caller edited';
    f.state.bot.messages = messages('普通对话资料');
    f.state.bot.summary = '不属于本空间';
  } });
  assert.equal(result.text, '真实结果：空间原文');
  assert.equal(f.state.calls[0].messages[1].content, '空间原文');
});

test('provider keys never escape through response fields, deltas or error diagnostics', async () => {
  const deltas = [];
  const f = fixture({ streamChat: async opts => {
    opts.onDelta(opts.apiKey);
    return { text: opts.apiKey, usage: { apiKey: opts.apiKey, detail: opts.apiKey, completion_tokens: 1 } };
  } });
  const result = await run(f, { onDelta: text => deltas.push(text) });
  assert.equal(JSON.stringify([result, deltas]).includes(f.state.effective.apiKey), false);
  assert.equal(result.usage.completion_tokens, 1);
  const g = fixture({ streamChat: async opts => { throw Object.assign(new Error('diagnostic ' + opts.apiKey), {
    code: 'API_ERROR', apiKey: opts.apiKey, request: opts
  }); } });
  await assert.rejects(run(g), error => {
    assert.equal(error.code, 'API_ERROR');
    assert.equal(String(error.stack).includes(g.state.effective.apiKey), false);
    assert.equal(JSON.stringify(error).includes(g.state.effective.apiKey), false);
    return true;
  });
});

test('unavailable pinned workspace assets refuse execution before any host or model call', async () => {
  const f = fixture();
  f.state.bot.unsupportedReason = '引用的类共享版本已撤回或不可用。';
  await assert.rejects(run(f), { code: 'ORG_EXECUTION_UNSUPPORTED' });
  assert.equal(f.state.hosts.length, 0);
});
