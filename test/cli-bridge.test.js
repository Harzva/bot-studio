'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { Config } = require('../src/config');
const { CliBridge, MCP_UI_SKINS, DEFAULT_MCP_UI_SKIN, normalizeMcpUiSkin } = require('../src/cli-bridge');

const options = { timeout: 20000 };
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
});
const closeServer = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
async function until(check, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do { const value = await check(); if (value) return value; await delay(20); } while (Date.now() < deadline);
  assert.fail('Timed out: ' + label);
}

const stateSeed = () => ({ version: 6, primaryBotId: 'support',
  bots: [
    { id: 'support', name: 'Lily', providerId: 'fixture', model: 'fixture-model', harness: 'dsh',
      avatar: 'orbit', color: '#123abc', toolsEnabled: true, executionLocation: 'local', temperature: 0.2,
      executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'fixture-model' },
      persona: 'PUBLISHED_PERSONA', messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_HISTORY' }],
      memory: { profile: 'PRIVATE_DESKTOP_MEMORY', journal: [] }, files: [], skills: [] },
    { id: 'bot_agent', name: 'Codex Bot', providerId: '', model: 'codex', harness: '', agent: { id: 'codex' },
      toolsEnabled: false, executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
    { id: 'bot_missing', name: 'Broken Bot', providerId: 'missing', model: '', harness: 'dsh',
      toolsEnabled: false, executionLocation: 'local', messages: [], memory: { profile: '', journal: [] }, files: [], skills: [] },
  ] });

const availability = bot => {
  if (bot.agent?.id) return 'CLI_ACP_UNSUPPORTED';
  if (bot.providerId === 'missing') return 'MODEL_UNCONFIGURED';
  return '';
};

class FakeExecutor {
  constructor(behavior = {}) {
    this.calls = []; this.closed = 0; this.behavior = behavior;
  }
  async execute(options) {
    this.calls.push(options);
    if (this.behavior.hangUntilAbort) {
      await new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
      });
    }
    if (this.behavior.fail) throw Object.assign(new Error('fixture failure'), { code: 'FIXTURE_FAILED' });
    return { text: 'FAKE_DONE: ' + (options.messages?.[0]?.text || ''), stop: 'done', usage: { total_tokens: 7 } };
  }
  async close() { this.closed += 1; }
}

async function fixture(t, { behavior, executorFactory, realExecutor, runAgentTools, bridgeOptions } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-bridge-'));
  const f = { home, state: stateSeed(), executor: null };
  if (realExecutor) {
    f.modelCalls = [];
    f.model = http.createServer(async (req, res) => {
      try {
        assert.equal(req.url, '/v1/chat/completions');
        assert.equal(req.headers.authorization, 'Bearer fixture-only-key');
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const text = body.messages.filter(message => message.role === 'user').at(-1)?.content;
        f.modelCalls.push(text);
        if (behavior?.beforeReply) await behavior.beforeReply(text);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', model: 'fixture-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'FIXTURE_RESULT: ' + text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'fixture model failed' } }));
      }
    });
    f.modelPort = await listen(f.model);
    f.config = new Config(home);
    assert.equal(f.config.upsertProfile({ id: 'fixture', baseUrl: `http://127.0.0.1:${f.modelPort}/v1`, model: 'fixture-model', apiKey: 'fixture-only-key' }).ok, true);
  } else {
    f.config = new Config(home);
  }
  const loadExecutor = realExecutor
    ? () => {
      const Executor = require('../src/external-executor').ExternalExecutor;
      if (!runAgentTools) return Executor;
      return class extends Executor {
        constructor(options) { super({ ...options, runAgentTools }); }
      };
    }
    : () => {
      const instance = executorFactory ? executorFactory() : new FakeExecutor(behavior);
      f.executor = instance;
      // The bridge expects a class (like ExternalExecutor) and constructs it
      // with the runtime facade; hand back a wrapper bound to this instance.
      return class { constructor() { return instance; } };
    };
  f.newBridge = (overrides = {}) => new CliBridge({ home, getState: () => f.state, config: f.config,
    availabilityForBot: availability, loadExecutor, appVersion: () => 'test-1.0', ...overrides });
  f.bridge = f.newBridge(bridgeOptions);
  f.status = await f.bridge.start();
  f.token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  f.call = async (method, route, body, token = f.token) => {
    const response = await fetch(`http://127.0.0.1:${f.status.port}${route}`, { method,
      headers: { Authorization: token ? `Bearer ${token}` : '', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    return { status: response.status, body: payload };
  };
  f.waitTerminal = async id => {
    let task;
    await until(async () => {
      const response = await f.call('GET', `/v1/tasks/${id}`);
      ({ task } = response.body ?? {});
      return Boolean(task) && !['queued', 'running'].includes(task.status);
    }, 'task terminal');
    return task;
  };
  t.after(async () => {
    await f.bridge.close();
    if (f.model) await closeServer(f.model);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return f;
}

test('bridge requires the private bearer token for every route', { ...options }, async t => {
  const f = await fixture(t);
  assert.equal((await f.call('GET', '/v1/bots', undefined, '')).status, 401);
  assert.equal((await f.call('GET', '/v1/bots', undefined, 'obcli_wrong_wrong_wrong_wrong_wrong_wrong')).status, 401);
  const { status, body } = await f.call('GET', '/v1/bots');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  const stat = fs.lstatSync(path.join(f.home, 'cli-bridge', 'token'));
  assert.equal(stat.mode & 0o777, 0o600);
  const endpoint = JSON.parse(fs.readFileSync(path.join(f.home, 'cli-bridge', 'endpoint.json'), 'utf8'));
  assert.equal(endpoint.version, 1);
  assert.equal(endpoint.port, f.status.port);
  assert.equal(fs.lstatSync(path.join(f.home, 'cli-bridge', 'endpoint.json')).mode & 0o777, 0o644);
});

test('bots listing reports availability reasons without leaking private fields', { ...options }, async t => {
  const f = await fixture(t);
  const { body } = await f.call('GET', '/v1/bots');
  const byName = Object.fromEntries(body.bots.map(bot => [bot.name, bot]));
  assert.equal(byName['Lily'].available, true);
  assert.equal(byName['Lily'].harness, 'dsh');
  assert.equal(byName['Lily'].avatar, 'orbit');
  assert.equal(byName['Lily'].color, '#123abc');
  assert.equal(byName['Codex Bot'].available, false);
  assert.equal(byName['Codex Bot'].reason, 'CLI_ACP_UNSUPPORTED');
  assert.equal(byName['Codex Bot'].agentId, 'codex');
  assert.equal(byName['Broken Bot'].reason, 'MODEL_UNCONFIGURED');
  assert.equal(JSON.stringify(body).includes('PRIVATE_DESKTOP'), false);
  assert.equal(JSON.stringify(body).includes('fixture-only-key'), false);
});

test('task snapshots expose safe Bot metadata, sanitized prompt previews, recent tasks, and truthful list degradation', { ...options }, async t => {
  const f = await fixture(t);
  const secretPrompt = 'password=supersecret123\nBearer abcdef123456789 整理周报';
  const submitted = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: secretPrompt });
  assert.equal(submitted.status, 200);
  const initial = submitted.body.task;
  assert.equal(initial.botAvatar, 'orbit');
  assert.equal(initial.botColor, '#123abc');
  assert.equal(initial.harness, 'dsh');
  assert.equal(initial.agentId, null);
  assert.equal(initial.model, 'fixture-model');
  assert.equal(initial.promptPreview.includes('supersecret123'), false);
  assert.equal(initial.promptPreview.includes('abcdef123456789'), false);
  assert.equal(initial.promptPreview.includes('\n'), false);
  assert.ok(initial.promptPreview.length <= 120);
  assert.equal(JSON.stringify(initial).includes('password=supersecret123'), false);

  const completed = await f.waitTerminal(initial.id);
  assert.equal(completed.status, 'completed');
  f.bridge.jobs.set('clitask_other_bot', { id: 'clitask_other_bot', botId: 'bot_agent', botName: 'Codex Bot',
    status: 'queued', createdAt: Date.now() + 1, updatedAt: Date.now() + 1, controller: new AbortController() });
  const withRecent = await f.call('GET', `/v1/tasks/${initial.id}`);
  assert.equal(withRecent.status, 200);
  assert.equal(withRecent.body.task.status, 'completed');
  assert.deepEqual(withRecent.body.recentTasks.map(row => row.botId).sort(), ['bot_agent', 'support']);
  assert.equal(withRecent.body.recentTasksError, undefined);

  const subagent = f.bridge.subagentSnapshot({
    id: 'clitask_' + 'a'.repeat(64), requestId: '00000000-0000-4000-8000-000000000001',
    botId: 'support', botName: 'Lily', status: 'running', createdAt: 1, startedAt: 2,
    prompt: 'token=private-token-value\n并行核验', acceptedCommand: { ownerNamespace: 'cli-subagent', delegationChain: [] },
  });
  assert.equal(subagent.botAvatar, 'orbit');
  assert.equal(subagent.botColor, '#123abc');
  assert.equal(subagent.harness, 'dsh');
  assert.equal(subagent.agentId, null);
  assert.equal(subagent.model, 'fixture-model');
  assert.equal(subagent.promptPreview.includes('private-token-value'), false);
  assert.match(subagent.promptPreview, /并行核验/);

  f.bridge.tasks = () => { throw Object.assign(new Error('private storage path'), { code: 'TASK_ACCEPTANCE_UNKNOWN' }); };
  const degraded = await f.call('GET', `/v1/tasks/${initial.id}`);
  assert.equal(degraded.status, 200);
  assert.equal(degraded.body.task.status, 'completed');
  assert.deepEqual(degraded.body.recentTasks, []);
  assert.equal(degraded.body.recentTasksError, 'RECENT_TASKS_UNAVAILABLE');
  assert.equal(JSON.stringify(degraded.body).includes('private storage path'), false);
});

test('dispatch by name runs the executor and returns the completed result', { ...options }, async t => {
  const f = await fixture(t);
  const { status, body } = await f.call('POST', '/v1/tasks', { bot: 'lily', text: '整理周报要点' });
  assert.equal(status, 200);
  assert.equal(body.task.botName, 'Lily');
  assert.equal(body.task.status, 'running');
  const task = await f.waitTerminal(body.task.id);
  assert.equal(task.status, 'completed');
  assert.equal(task.result.text, 'FAKE_DONE: 整理周报要点');
  assert.deepEqual(task.result.usage, { total_tokens: 7 });
  const call = f.executor.calls[0];
  assert.equal(call.botId, 'support');
  assert.deepEqual(call.messages, [{ role: 'user', text: '整理周报要点' }]);
  assert.equal(call.origin.channel, 'cli');
  assert.equal(call.allowTextDelegation, false);
  assert.equal(call.allowBrowserDelegation, false);
  const journal = fs.readFileSync(path.join(f.home, 'cli-bridge', 'jobs.jsonl'), 'utf8');
  assert.match(journal, /"status":"completed"/);
  assert.equal(journal.includes('FAKE_DONE'), false);
  assert.equal(journal.includes('整理周报要点'), false);
});

test('bot resolution is exact-id first, unique-case-insensitive by name, else not found', { ...options }, async t => {
  const f = await fixture(t);
  assert.equal((await f.call('POST', '/v1/tasks', { bot: 'support', text: 'x' })).body.task.botId, 'support');
  assert.equal((await f.call('POST', '/v1/tasks', { bot: 'LILY', text: 'x' })).body.task.botName, 'Lily');
  const missing = await f.call('POST', '/v1/tasks', { bot: 'nobody', text: 'x' });
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'BOT_NOT_FOUND');
});

test('dispatch to an unavailable bot is refused with the recorded reason', { ...options }, async t => {
  const f = await fixture(t);
  const agent = await f.call('POST', '/v1/tasks', { bot: 'Codex Bot', text: 'x' });
  assert.equal(agent.status, 409);
  assert.equal(agent.body.code, 'CLI_ACP_UNSUPPORTED');
  const broken = await f.call('POST', '/v1/tasks', { bot: 'Broken Bot', text: 'x' });
  assert.equal(broken.body.code, 'MODEL_UNCONFIGURED');
  assert.deepEqual(f.executor.calls, []);
});

test('cancel aborts a running task and reports canceled without fabricating a result', { ...options }, async t => {
  const f = await fixture(t, { behavior: { hangUntilAbort: true } });
  const { body } = await f.call('POST', '/v1/tasks', { bot: 'lily', text: 'long job' });
  await until(async () => f.executor.calls.length === 1, 'executor started');
  const canceled = await f.call('POST', `/v1/tasks/${body.task.id}/cancel`);
  assert.equal(canceled.status, 200);
  const task = await f.waitTerminal(body.task.id);
  assert.equal(task.status, 'canceled');
  assert.equal(task.result, undefined);
});

test('a task running at startup is reported unknown and never re-run', { ...options }, async t => {
  const f = await fixture(t);
  await f.bridge.close();
  fs.appendFileSync(path.join(f.home, 'cli-bridge', 'jobs.jsonl'), JSON.stringify({ id: 'clitask_stale', botId: 'support', botName: 'Lily',
    status: 'running', createdAt: 1, updatedAt: 2, errorCode: null }) + '\n', { mode: 0o600 });
  const revived = f.newBridge();
  await revived.start();
  try {
    const task = revived.task('clitask_stale');
    assert.equal(task.status, 'unknown');
    assert.equal(task.errorCode, 'CLI_RESTART_UNKNOWN');
    assert.equal(revivedExecutorCalls(), 0);
  } finally { await revived.close(); }
  function revivedExecutorCalls() { return f.executor?.calls.length ?? 0; }
});

test('concurrency limit refuses extra dispatches with CLI_BUSY', { ...options }, async t => {
  const f = await fixture(t, { behavior: { hangUntilAbort: true } });
  const limited = f.newBridge({ maxConcurrent: 1 });
  const limitedStatus = await limited.start();
  const limitedToken = fs.readFileSync(path.join(f.home, 'cli-bridge', 'token'), 'utf8').trim();
  const callLimited = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${limitedStatus.port}${route}`, { method,
      headers: { Authorization: `Bearer ${limitedToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  };
  try {
    const first = await callLimited('POST', '/v1/tasks', { bot: 'lily', text: 'one' });
    assert.equal(first.status, 200);
    const second = await callLimited('POST', '/v1/tasks', { bot: 'lily', text: 'two' });
    assert.equal(second.status, 400);
    assert.equal(second.body.code, 'CLI_BUSY');
  } finally { await limited.close(); }
});

test('oversized bodies and invalid JSON are rejected with INVALID_ARGUMENT', { ...options }, async t => {
  const f = await fixture(t);
  const big = await f.call('POST', '/v1/tasks', { bot: 'lily', text: 'x'.repeat(70000) });
  assert.equal(big.status, 400);
  const response = await fetch(`http://127.0.0.1:${f.status.port}/v1/tasks`, { method: 'POST',
    headers: { Authorization: `Bearer ${f.token}`, 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'INVALID_ARGUMENT');
});

test('close stops the server, removes the endpoint file and closes the executor', { ...options }, async t => {
  const f = await fixture(t);
  const port = f.status.port;
  await f.bridge.close();
  assert.equal(fs.existsSync(path.join(f.home, 'cli-bridge', 'endpoint.json')), false);
  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/v1/bots`, { signal: AbortSignal.timeout(1000) }));
  assert.equal(f.executor.closed, 1);
});

test('real ExternalExecutor runs a dsh bot against the fixture provider end to end', { ...options }, async t => {
  const f = await fixture(t, { realExecutor: true });
  const { body } = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'dsh 桥端到端检查' });
  const task = await f.waitTerminal(body.task.id);
  assert.equal(task.status, 'completed', 'expected completed, got ' + JSON.stringify(task));
  assert.match(task.result.text, /^FIXTURE_RESULT: /);
  assert.equal(JSON.stringify(task).includes('PRIVATE_DESKTOP'), false);
  const usage = task.result.usage;
  assert.ok(usage && (usage.total_tokens > 0 || usage === null || usage === undefined), 'usage present or explicitly null');
});

test('async owner dispatch durably deduplicates across retries and keeps one source and result', options, async t => {
  const { randomUUID, createHash } = require('node:crypto');
  const parentThreadId = randomUUID(), requestId = randomUUID();
  const sourceId = 'codex-source-' + 'ab'.repeat(16), threadId = sourceId + ':thread:' + parentThreadId;
  let release;
  const modelGate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, { realExecutor: true, behavior: { beforeReply: () => modelGate },
    bridgeOptions: { resolveCodexParent: async id => id === parentThreadId ? { sourceId, threadId, nativeThreadId: id } : null } });
  const input = { bot: 'support', text: 'SAME_RECEIPT', requestId, parentThreadId };
  const submit = patch => f.call('POST', '/v1/tasks', { ...input, ...patch });
  const [a, b] = await Promise.all([submit({}), submit({})]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(a.body.task.id, b.body.task.id);
  const id = a.body.task.id;
  assert.equal(a.body.task.requestId, requestId);
  assert.ok(['queued', 'running'].includes(a.body.task.status));
  assert.equal(a.body.task.parent.threadId, threadId);
  await until(() => f.modelCalls.length === 1, 'the first provider request is active');
  assert.equal((await submit({ text: 'changed' })).body.code, 'TASK_REQUEST_CONFLICT');
  assert.equal((await submit({ bot: 'Broken Bot' })).body.code, 'TASK_REQUEST_CONFLICT');
  const byRequest = '/v1/tasks/by-request/' + requestId;
  assert.equal((await f.call('GET', byRequest)).body.task.id, id);
  assert.deepEqual(f.bridge.subagentChildren(threadId).map(row => row.id), [id]);
  const otherThread = sourceId + ':thread:' + randomUUID();
  assert.deepEqual(f.bridge.subagentChildren(otherThread), []);
  assert.throws(() => f.bridge.subagentChild(otherThread, id), { code: 'CLI_TASK_NOT_FOUND' });
  const grant = 'obsvc_' + 'a'.repeat(40);
  f.bridge.grantAuthorizations = () => [{ grantId: 'other-scope', botId: 'support',
    scopes: ['bot:read', 'bot:invoke', 'bot:cancel'], tokenHash: createHash('sha256').update(grant).digest('hex') }];
  for (const route of [byRequest, '/v1/tasks/' + id, '/v1/tasks/' + randomUUID()]) {
    assert.equal((await f.call('GET', route, undefined, grant)).body.code, 'CLI_TASK_NOT_FOUND');
  }
  assert.equal((await f.call('POST', '/v1/tasks', input, grant)).body.code, 'CLI_SCOPE_DENIED');
  release();
  const finished = await f.waitTerminal(id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result.text, 'FIXTURE_RESULT: SAME_RECEIPT');
  assert.equal(f.bridge.subagentChild(threadId, id).result.text, finished.result.text);
  await f.bridge.close();
  const restored = f.newBridge();
  t.after(() => restored.close());
  await restored.start();
  assert.deepEqual(restored.task(id), finished);
  assert.deepEqual(await restored.dispatch(input), finished);
  assert.equal(f.modelCalls.length, 1);
});

test('async receipts keep failures and cancellations distinct without a verified parent', options, async t => {
  const { randomUUID } = require('node:crypto');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const f = await fixture(t, { realExecutor: true, behavior: { beforeReply: async text => {
    if (text === 'FAIL') throw new Error('provider rejected fixture');
    await gate;
  } }, bridgeOptions: { resolveCodexParent: async () => { throw new Error('source offline'); } } });
  const submit = text => f.call('POST', '/v1/tasks', { bot: 'Lily', text, requestId: randomUUID(), parentThreadId: randomUUID() });
  const failed = (await submit('FAIL')).body.task;
  const failedReceipt = await f.waitTerminal(failed.id);
  assert.equal(failedReceipt.status, 'failed');
  assert.equal(failedReceipt.parent, null);
  assert.equal(failedReceipt.result, undefined);
  const active = (await submit('CANCEL')).body.task;
  await until(() => f.modelCalls.includes('CANCEL'), 'cancel fixture is executing');
  await f.call('POST', '/v1/tasks/' + active.id + '/cancel', {});
  release();
  const canceled = await f.waitTerminal(active.id);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.result, undefined);
  assert.equal(canceled.parent, null);
});

test('uncertain durable acceptance recovers by original request without replay', options, async t => {
  const { randomUUID } = require('node:crypto');
  const f = await fixture(t, { realExecutor: true });
  const board = f.bridge.executor.board;
  const persist = board.persist;
  board.persist = tasks => {
    persist(tasks);
    throw new Error('acceptance written but unacknowledged');
  };
  const input = { bot: 'Lily', text: 'NEVER_REPLAY', requestId: randomUUID() };
  const pending = await f.call('POST', '/v1/tasks', input);
  assert.equal(pending.body.code, 'TASK_ACCEPTANCE_UNCERTAIN');
  assert.equal(f.modelCalls.length, 0);
  await f.bridge.close();
  const restored = f.newBridge();
  t.after(() => restored.close());
  const { port } = await restored.start();
  const response = await fetch(`http://127.0.0.1:${port}/v1/tasks/by-request/${input.requestId}`, {
    headers: { Authorization: 'Bearer ' + f.token },
  });
  const { task } = await response.json();
  assert.equal(task.requestId, input.requestId);
  assert.equal(task.status, 'unknown');
  assert.equal(task.result, undefined);
  assert.deepEqual(await restored.dispatch(input), task);
  assert.equal(f.modelCalls.length, 0);
});

test('async subagent validation, cancellation, and subagentChildren 15-item cap + result stripping', options, async t => {
  const { randomUUID } = require('node:crypto');
  const parentThreadId = randomUUID();
  const sourceId = 'codex-source-' + 'cd'.repeat(16), threadId = sourceId + ':thread:' + parentThreadId;
  // This cap test covers bridge/executor sequencing, not repeated DSH process
  // startup. Keep the real ExternalExecutor and HTTP model, injecting only the
  // text-only driver turn through the executor's existing dependency seam.
  const runAgentTools = async options => {
    const response = await options.callModel({ messages: options.messages, tools: [], signal: options.signal });
    return { text: response.text, stop: 'done', usage: response.usage, steps: 1 };
  };
  const f = await fixture(t, { realExecutor: true, runAgentTools,
    bridgeOptions: { resolveCodexParent: async id => id === parentThreadId ? { sourceId, threadId, nativeThreadId: id } : null } });
  for (const bad of [
    { bot: 'Lily', text: 'x', requestId: 'not-a-uuid' },
    { bot: 'Lily', text: 'x', requestId: '00000000-0000-3000-8000-000000000000' },
    { bot: 'Lily', text: 'x', requestId: randomUUID(), workspace: '/tmp' },
    { bot: 'Lily', text: 'x', requestId: randomUUID(), parentThreadId: 'bad-thread' },
    { bot: 'Lily', text: 'x', requestId: randomUUID(), extraField: true },
  ]) {
    const res = await f.call('POST', '/v1/tasks', bad);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'INVALID_ARGUMENT');
  }
  assert.equal((await f.call('GET', '/v1/tasks/by-request/not-a-uuid')).body.code, 'INVALID_ARGUMENT');
  for (let i = 0; i < 17; i++) {
    const submitted = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'CAP_' + i, requestId: randomUUID(), parentThreadId });
    assert.equal(submitted.status, 200);
    const done = await f.waitTerminal(submitted.body.task.id);
    assert.equal(done.status, 'completed', JSON.stringify(done));
  }
  const { ExternalExecutor } = require('../src/external-executor');
  assert.ok(f.bridge.executor instanceof ExternalExecutor);
  assert.deepEqual(f.modelCalls, Array.from({ length: 17 }, (_, i) => 'CAP_' + i));
  const children = f.bridge.subagentChildren(threadId);
  assert.equal(children.length, 15);
  for (const child of children) {
    assert.equal(child.result, undefined);
    assert.equal(child.hasResult, true);
    assert.ok(child.title.startsWith('CAP_'));
  }
});

// -- grant-token unification (published bot-service tokens on the bridge) --
const { createHash } = require('node:crypto');

test('publication administration is only available to the local owner credential', options, async t => {
  const f = await fixture(t);
  const botToken = 'obs_' + 'b'.repeat(42), toolToken = 'obs_' + 't'.repeat(42);
  f.bridge.grantAuthorizations = () => [
    { grantId: 'chat', botId: 'support', scopes: ['bot:read', 'bot:invoke'], tokenHash: createHash('sha256').update(botToken).digest('hex') },
    { grantId: 'tool', botId: 'support', scopes: ['tool:web_search'], tokenHash: createHash('sha256').update(toolToken).digest('hex') }
  ];
  const calls = [];
  f.bridge.publicationAdmin = async (action, args) => { calls.push({ action, args }); return { ok: true }; };
  const route = '/v1/publication-admin', args = { publicationId: 'p', expectedRevision: 1, modelTools: [] };
  for (const token of [botToken, toolToken]) assert.notEqual((await f.call('POST', route, { action: 'setWebPolicy', args }, token)).status, 200);
  assert.notEqual((await f.call('POST', route, { action: 'constructor' })).status, 200);
  assert.equal(calls.length, 0);
  assert.equal((await f.call('POST', route, { action: 'setWebPolicy', args })).status, 200);
  assert.deepEqual(calls, [{ action: 'setWebPolicy', args }]);
});

test('setAutoStart is exposed only to the owner and never starts the service', options, async t => {
  const f = await fixture(t);
  const grantToken = 'obsvc_' + 'd'.repeat(40);
  f.bridge.grantAuthorizations = () => [{ grantId: 'research', botId: 'support',
    scopes: ['bot:read', 'bot:invoke', 'bot:cancel'], tokenHash: createHash('sha256').update(grantToken).digest('hex') }];
  const calls = [];
  f.bridge.publicationAdmin = async (action, args) => { calls.push({ action, args }); return { ok: true, echoed: { action, args } }; };
  const route = '/v1/publication-admin';
  const denied = await f.call('POST', route, { action: 'setAutoStart', args: { publicationId: 'pub_x' } }, grantToken);
  assert.notEqual(denied.status, 200);
  assert.equal(denied.body.code, 'CLI_SCOPE_DENIED');
  const invalid = await f.call('POST', route, { action: 'setAutoStart', args: { publicationId: 'pub_x', enabled: true } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'INVALID_ARGUMENT');
  assert.equal(calls.length, 0);
  const owner = await f.call('POST', route, { action: 'setAutoStart', args: { publicationId: null } });
  assert.equal(owner.status, 200);
  assert.deepEqual(calls, [{ action: 'setAutoStart', args: { publicationId: null } }]);
  assert.equal((await f.call('POST', route, { action: 'start', args: {} })).status, 400);
  assert.equal(calls.length, 1, 'CLI exposes only setAutoStart, never start');
});

test('DSH workbench routes require the owner before parsing inputs or looking up receipts', options, async t => {
  const reached = [];
  const workbench = {
    async list() { reached.push('list'); },
    async invoke() { reached.push('invoke'); },
    status() { reached.push('status'); },
    async close() {},
  };
  const f = await fixture(t, { bridgeOptions: { workbench } });
  const token = 'obsvc_' + 'w'.repeat(40);
  f.bridge.grantAuthorizations = () => [{ grantId: 'published-workbench-fixture', botId: 'support',
    scopes: ['bot:read', 'bot:invoke', 'bot:cancel'], tokenHash: createHash('sha256').update(token).digest('hex') }];
  const readBody = f.bridge.readBody.bind(f.bridge);
  f.bridge.readBody = req => { reached.push('body'); return readBody(req); };
  const routes = [
    ['GET', '/v1/workbench/bots/support'],
    ['POST', '/v1/workbench/actions', { botId: 'support', approved: true }],
    ['GET', '/v1/workbench/actions/41fa6f98-1d53-4135-9196-7a00c417fe3f'],
  ];
  for (const [method, route, body] of routes) {
    assert.equal((await f.call(method, route, body, '')).status, 401);
    const denied = await f.call(method, route, body, token);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'CLI_SCOPE_DENIED');
  }
  assert.deepEqual(reached, []);
  assert.deepEqual((await f.call('GET', '/v1/bots', undefined, token)).body.bots.map(bot => bot.id), ['support']);
});

test('DSH workbench routes hand off exact owner requests and drain on bridge close', options, async t => {
  const calls = [];
  const requestId = '41fa6f98-1d53-4135-9196-7a00c417fe3f';
  const workbench = {
    async list(botId) {
      calls.push(['list', botId]);
      if (botId === 'missing') throw Object.assign(new Error('/home/fixture-private/raw-details'), { code: 'PROFILE_NOT_FOUND' });
      return { botId, panels: [] };
    },
    async invoke(input) { calls.push(['invoke', input]); return { requestId, status: 'accepted' }; },
    status(id) { calls.push(['status', id]); return { requestId, status: 'completed', result: { saved: true } }; },
    isBusy() { return true; },
    async close() { calls.push(['close']); },
  };
  const f = await fixture(t, { bridgeOptions: { workbench, beforeMutation: () => calls.push(['mutation']) } });
  const request = { requestId, botId: 'support', workbenchRevision: 'a'.repeat(64),
    panelId: 'fixture/panel', actionId: 'write', arguments: { text: 'exact text' } };
  assert.deepEqual(await f.call('GET', '/v1/workbench/bots/support'),
    { status: 200, body: { ok: true, workbench: { botId: 'support', panels: [] } } });
  const notFound = await f.call('GET', '/v1/workbench/bots/missing');
  assert.equal(notFound.body.code, 'PROFILE_NOT_FOUND');
  assert.equal(JSON.stringify(notFound).includes('fixture-private'), false);
  assert.equal((await f.call('POST', '/v1/workbench/actions', { ...request, approved: true })).status, 400);
  assert.deepEqual(await f.call('POST', '/v1/workbench/actions', request),
    { status: 202, body: { ok: true, receipt: { requestId, status: 'accepted' } } });
  assert.deepEqual(await f.call('GET', `/v1/workbench/actions/${requestId}`),
    { status: 200, body: { ok: true, receipt: { requestId, status: 'completed', result: { saved: true } } } });
  assert.equal(f.bridge.isBusy(), true);
  await f.bridge.close();
  assert.deepEqual(calls, [['list', 'support'], ['list', 'missing'], ['mutation'], ['invoke', request],
    ['status', requestId], ['close']]);
});

test('benchmark control refuses every grant before dispatch, scoring or global reads', options, async t => {
  const f = await fixture(t);
  const token = 'obsvc_' + 'c'.repeat(40);
  f.bridge.grantAuthorizations = () => [{ grantId: 'single-bot', botId: 'support',
    scopes: ['bot:read', 'bot:invoke', 'bot:cancel'], tokenHash: createHash('sha256').update(token).digest('hex') }];
  const calls = [];
  f.bridge.benchmarkAction = async request => { calls.push(request); return { ok: true, echoed: request }; };
  for (const action of ['run', 'get', 'score', 'status']) {
    const denied = await f.call('POST', '/v1/benchmark', { action, solverBotId: 'bot_agent', roundId: 'foreign-round' }, token);
    assert.notEqual(denied.status, 200);
    assert.equal(denied.body.code, 'SCOPE_DENIED');
  }
  assert.equal(calls.length, 0, 'a grant must not reach the host benchmark callback');
  const owner = await f.call('POST', '/v1/benchmark', { action: 'run', solverBotId: 'support', capability: 'appgen', seed: 'held-out-1' });
  assert.equal(owner.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].seed, 'held-out-1');
});

test('published grant tokens work on the bridge with their exact scope and bot visibility', { ...options }, async t => {
  const f = await fixture(t);
  const grantA = 'obsvc_' + 'a'.repeat(40);
  const grantB = 'obsvc_' + 'b'.repeat(40);
  f.bridge.grantAuthorizations = () => [
    { grantId: 'caller_a', botId: 'support', scopes: ['bot:read', 'bot:invoke', 'bot:cancel'], tokenHash: createHash('sha256').update(grantA).digest('hex') },
    { grantId: 'caller_b', botId: 'support', scopes: ['bot:read'], tokenHash: createHash('sha256').update(grantB).digest('hex') },
  ];
  const withA = (method, route, body) => f.call(method, route, body, grantA);
  const withB = (method, route, body) => f.call(method, route, body, grantB);

  const botsA = await withA('GET', '/v1/bots');
  assert.deepEqual(botsA.body.bots.map(bot => bot.id), ['support']);
  const dispatch = await withA('POST', '/v1/tasks', { bot: 'lily', text: '授权凭据派活' });
  assert.equal(dispatch.status, 200);
  const task = await f.waitTerminal(dispatch.body.task.id);
  assert.equal(task.status, 'completed');
  assert.equal(task.authKind, 'grant');
  assert.equal(task.grantId, 'caller_a');
  const foreign = await withA('POST', '/v1/tasks', { bot: 'Codex Bot', text: 'x' });
  assert.equal(foreign.status, 409);
  assert.equal(foreign.body.code, 'CLI_SCOPE_DENIED');
  const denied = await withB('POST', '/v1/tasks', { bot: 'lily', text: 'x' });
  assert.equal(denied.body.code, 'CLI_SCOPE_DENIED');
  const readOnly = await withB('GET', '/v1/bots');
  assert.equal(readOnly.status, 200);
  const cancel = await withA('POST', `/v1/tasks/${dispatch.body.task.id}/cancel`);
  assert.equal(cancel.status, 200);
  const crossCancel = await withA('POST', '/v1/tasks/clitask_does-not-exist/cancel');
  assert.equal(crossCancel.body.code, 'CLI_TASK_NOT_FOUND');
  const owner = await f.call('POST', '/v1/tasks', { bot: 'lily', text: 'owner 仍全权' });
  assert.equal(owner.status, 200);
  const ownerTask = await f.waitTerminal(owner.body.task.id);
  assert.equal(ownerTask.authKind, 'owner');
  const wrongGrant = await f.call('GET', '/v1/bots', undefined, 'obsvc_' + 'f'.repeat(40));
  assert.equal(wrongGrant.status, 401);
});

test('F3 & F6: CliBridge enforces delegation tokens, depth=3, cycles, external codex resume inheritance (Omini A1), live events & Studio thread queries', { ...options }, async t => {
  const { randomUUID } = require('node:crypto');
  const { DelegationRegistry, getActiveDelegationContext } = require('../src/delegation-guard');
  const registry = new DelegationRegistry();
  const events = [];
  const observedContexts = [];
  const linkedNativeId = randomUUID();
  const f = await fixture(t, {
    realExecutor: true,
    bridgeOptions: {
      delegationRegistry: registry,
      onSubagentChanged: payload => events.push(payload),
      observeExecution: (opts, exec) => {
        observedContexts.push(getActiveDelegationContext());
        return exec();
      },
      resolveStudioThreadByNativeId: async nativeId => {
        if (nativeId === linkedNativeId) {
          return {
            studioThreadId: 'thread_linked_1',
            adapterId: 'codex',
            rootId: 'root-1',
            delegationChain: [
              { kind: 'bot', id: 'other-bot' },
              { kind: 'session', id: 'thread_linked_1', adapterId: 'codex', rootId: 'root-1' },
            ],
          };
        }
        return null;
      },
    },
  });

  // 1. Unknown, empty, tampered, cross-boot, and revoked tokens fail closed with 403 DELEGATION_TOKEN_INVALID.
  const tokenHeader = fs.readFileSync(path.join(f.home, 'cli-bridge', 'token'), 'utf8').trim();
  const postWithToken = async (body, delToken) => {
    const res = await fetch(`http://127.0.0.1:${f.status.port}/v1/tasks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenHeader}`,
        'content-type': 'application/json',
        ...(delToken !== undefined ? { 'X-OpenBot-Delegation-Token': delToken } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  for (const badToken of ['', 'forged', 'obdel_' + 'z'.repeat(43)]) {
    const res = await postWithToken({ bot: 'Lily', text: 'x', requestId: randomUUID() }, badToken);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'DELEGATION_TOKEN_INVALID');
  }

  // 2. Token parentThreadId mismatch fails closed with 403 DELEGATION_PARENT_MISMATCH.
  const nativeA = randomUUID();
  const nativeB = randomUUID();
  const lease1 = registry.issueToken({
    parentThreadId: 'thread_studio_1',
    parentNativeThreadId: nativeA,
    chain: [{ kind: 'bot', id: 'other-bot' }, { kind: 'session', id: 'thread_studio_1', adapterId: 'codex', rootId: 'r1' }],
  });
  const mismatch = await postWithToken({ bot: 'Lily', text: 'x', requestId: randomUUID(), parentThreadId: nativeB }, lease1.token);
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.code, 'DELEGATION_PARENT_MISMATCH');

  // 3. Valid token dispatches async subagent, emits live queued->running->completed events, persists chain, and supports Studio Thread.id queries.
  const reqId1 = randomUUID();
  const okRes = await postWithToken({ bot: 'Lily', text: 'hello studio', requestId: reqId1, parentThreadId: nativeA }, lease1.token);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.task.studioThreadId, 'thread_studio_1');
  assert.equal(okRes.body.task.delegationDepth, 3);
  assert.equal(okRes.body.task.delegationChain.length, 3);
  const doneTask = await f.waitTerminal(okRes.body.task.id);
  assert.equal(doneTask.status, 'completed');
  assert.ok(observedContexts.some(ctx => ctx && ctx.parentThreadId === 'thread_studio_1' && ctx.depth === 3));

  // Wait briefly for final event flush and check event sequence + Studio Thread.id queries.
  await until(() => events.some(e => e.taskId === okRes.body.task.id && e.status === 'completed'), 'subagent completed event');
  const taskEvents = events.filter(e => e.taskId === okRes.body.task.id);
  assert.ok(taskEvents.some(e => e.source === 'subagent' && e.threadId === 'thread_studio_1' && e.status === 'queued'));
  assert.ok(taskEvents.some(e => e.status === 'running'));
  assert.ok(taskEvents.some(e => e.status === 'completed'));

  const byStudio = f.bridge.subagentChildren('thread_studio_1');
  assert.equal(byStudio.length, 1);
  assert.equal(byStudio[0].id, okRes.body.task.id);
  assert.equal(f.bridge.subagentChild('thread_studio_1', okRes.body.task.id).delegationDepth, 3);

  // 4. Revoked token (e.g. rollout JSONL replay) fails closed EVEN with matching requestId!
  lease1.revoke();
  const replay = await postWithToken({ bot: 'Lily', text: 'hello studio', requestId: reqId1, parentThreadId: nativeA }, lease1.token);
  assert.equal(replay.status, 403);
  assert.equal(replay.body.code, 'DELEGATION_TOKEN_INVALID');

  // 5. Depth === 3 and cycle re-entry rejected.
  const depth3Lease = registry.issueToken({
    parentThreadId: 'thread_d3',
    chain: [
      { kind: 'bot', id: 'other-1' },
      { kind: 'session', id: 'thread_d3', adapterId: 'codex', rootId: 'r1' },
      { kind: 'bot', id: 'other-2' },
    ],
  });
  const depthErr = await postWithToken({ bot: 'Lily', text: 'too deep', requestId: randomUUID() }, depth3Lease.token);
  assert.equal(depthErr.status, 403);
  assert.equal(depthErr.body.code, 'DELEGATION_DEPTH_EXCEEDED');
  depth3Lease.revoke();

  const cycleLease = registry.issueToken({
    parentThreadId: 'thread_cycle',
    chain: [
      { kind: 'bot', id: 'support' },
      { kind: 'session', id: 'thread_cycle', adapterId: 'codex', rootId: 'r1' },
    ],
  });
  const cycleErr = await postWithToken({ bot: 'Lily', text: 'cycle back', requestId: randomUUID() }, cycleLease.token);
  assert.equal(cycleErr.status, 403);
  assert.equal(cycleErr.body.code, 'DELEGATION_CYCLE_FORBIDDEN');
  cycleLease.revoke();

  // 6. Omini A1: external `codex resume <nativeThreadId>` without token inherits Studio Thread.delegationChain!
  const extReq = randomUUID();
  const extOk = await postWithToken({ bot: 'Lily', text: 'external resume', requestId: extReq, parentThreadId: linkedNativeId });
  assert.equal(extOk.status, 200);
  assert.equal(extOk.body.task.studioThreadId, 'thread_linked_1');
  assert.equal(extOk.body.task.delegationDepth, 3);
  await f.waitTerminal(extOk.body.task.id);

  // 7. Persistence across CliBridge reload preserves delegationChain & delegationDepth.
  const reloaded = f.newBridge();
  t.after(() => reloaded.close());
  await reloaded.start();
  const restoredSnap = reloaded.task(okRes.body.task.id);
  assert.equal(restoredSnap.delegationDepth, 3);
  assert.equal(restoredSnap.delegationChain.length, 3);
  assert.equal(restoredSnap.studioThreadId, 'thread_studio_1');

  // 8. Single-Bot grant token attempting cli-subagent request (requestId/parentThreadId or delegation token) fails with HTTP 403 CLI_SCOPE_DENIED.
  const { createHash } = require('node:crypto');
  const grantToken = 'obsvc_' + 'g'.repeat(40);
  const readOnlyGrantToken = 'obsvc_' + 'r'.repeat(40);
  reloaded.grantAuthorizations = () => [
    { grantId: 'caller_sub', botId: 'support', scopes: ['bot:read', 'bot:invoke'], tokenHash: createHash('sha256').update(grantToken).digest('hex') },
    { grantId: 'caller_ro', botId: 'support', scopes: ['bot:read'], tokenHash: createHash('sha256').update(readOnlyGrantToken).digest('hex') },
  ];
  for (const tok of [grantToken, readOnlyGrantToken]) {
    const grantSubRes = await fetch(`http://127.0.0.1:${reloaded.status().port}/v1/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ bot: 'Lily', text: 'subagent', requestId: randomUUID() }),
    });
    assert.equal(grantSubRes.status, 403);
    assert.equal((await grantSubRes.json()).code, 'CLI_SCOPE_DENIED');
  }

  // 9. Turn-1 (parentNativeThreadId === null) rejects unlinked/arbitrary parentThreadId UUID (1C-null-native) and non-codex adapters, while allowing confirmed Studio link.
  const forgedUuid = randomUUID();
  const confirmedTurn1Uuid = randomUUID();
  const turn1CodexBridge = f.newBridge({
    delegationRegistry: registry,
    resolveStudioThreadByNativeId: async nid => (nid === confirmedTurn1Uuid ? { studioThreadId: 'thread_turn1_codex', delegationChain: [] } : null),
  });
  t.after(() => turn1CodexBridge.close());
  await turn1CodexBridge.start();
  const turn1Tok = fs.readFileSync(path.join(f.home, 'cli-bridge', 'token'), 'utf8').trim();
  const postTurn1 = async (body, delToken) => {
    const res = await fetch(`http://127.0.0.1:${turn1CodexBridge.status().port}/v1/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${turn1Tok}`, 'content-type': 'application/json', 'X-OpenBot-Delegation-Token': delToken },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const turn1CodexLease = registry.issueToken({
    parentThreadId: 'thread_turn1_codex',
    parentNativeThreadId: null,
    originAdapterId: 'codex',
    rootId: 'root-turn1',
    cwd: '/tmp/repo-turn1',
    chain: [{ kind: 'session', id: 'thread_turn1_codex', adapterId: 'codex', rootId: 'root-turn1', cwd: '/tmp/repo-turn1' }],
  });
  t.after(() => turn1CodexLease.revoke());
  const spoofedTurn1 = await postTurn1({ bot: 'Lily', text: 'spoof', requestId: randomUUID(), parentThreadId: forgedUuid }, turn1CodexLease.token);
  assert.equal(spoofedTurn1.status, 403);
  assert.equal(spoofedTurn1.body.code, 'DELEGATION_PARENT_MISMATCH');

  const turn1ClaudeLease = registry.issueToken({
    parentThreadId: 'thread_turn1_claude',
    parentNativeThreadId: null,
    originAdapterId: 'claude',
    chain: [{ kind: 'session', id: 'thread_turn1_claude', adapterId: 'claude', rootId: 'root-1' }],
  });
  t.after(() => turn1ClaudeLease.revoke());
  const claudeSpoof = await postTurn1({ bot: 'Lily', text: 'claude-spoof', requestId: randomUUID(), parentThreadId: confirmedTurn1Uuid }, turn1ClaudeLease.token);
  assert.equal(claudeSpoof.status, 403);
  assert.equal(claudeSpoof.body.code, 'DELEGATION_PARENT_MISMATCH');

  // Confirmed link on Turn 1 succeeds and preserves rootId + cwd onto acceptedCommand & runOwnerText delegationContext.
  let runOwnerCtx = null;
  const ctxBridge = f.newBridge({
    delegationRegistry: registry,
    resolveStudioThreadByNativeId: async nid => (nid === confirmedTurn1Uuid ? { studioThreadId: 'thread_turn1_codex', delegationChain: [] } : null),
    observeExecution: (_opts, exec) => {
      runOwnerCtx = getActiveDelegationContext();
      return exec();
    },
  });
  await turn1CodexBridge.close();
  await ctxBridge.start();
  t.after(() => ctxBridge.close());
  const confirmedRes = await fetch(`http://127.0.0.1:${ctxBridge.status().port}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${turn1Tok}`, 'content-type': 'application/json', 'X-OpenBot-Delegation-Token': turn1CodexLease.token },
    body: JSON.stringify({ bot: 'Lily', text: 'confirmed turn1', requestId: randomUUID(), parentThreadId: confirmedTurn1Uuid }),
  });
  assert.equal(confirmedRes.status, 200);
  const confirmedJson = await confirmedRes.json();
  const storedTask = ctxBridge.executor.board.get(confirmedJson.task.id);
  assert.equal(storedTask.acceptedCommand.rootId, 'root-turn1');
  assert.equal(storedTask.acceptedCommand.cwd, path.resolve('/tmp/repo-turn1'));
  await until(() => Boolean(runOwnerCtx), 'runOwnerText context');
  assert.equal(runOwnerCtx.rootId, 'root-turn1');
  assert.equal(runOwnerCtx.cwd, path.resolve('/tmp/repo-turn1'));

  // 10. Sync POST /v1/tasks with X-OpenBot-Codex-Thread-Id enforces depth & cycle (1E-sync-codex-drop).
  const syncDepth3Id = randomUUID();
  const syncCycleId = randomUUID();
  await ctxBridge.close();
  const syncBridge = f.newBridge({
    delegationRegistry: registry,
    resolveStudioThreadByNativeId: async nid => {
      if (nid === syncDepth3Id) {
        return {
          studioThreadId: 'thread_sync_d3',
          adapterId: 'codex',
          rootId: 'r1',
          delegationChain: [
            { kind: 'bot', id: 'other-1' },
            { kind: 'session', id: 'thread_sync_d3', adapterId: 'codex', rootId: 'r1' },
            { kind: 'bot', id: 'other-2' },
          ],
        };
      }
      if (nid === syncCycleId) {
        return {
          studioThreadId: 'thread_sync_cyc',
          adapterId: 'codex',
          rootId: 'r1',
          delegationChain: [
            { kind: 'bot', id: 'support' },
            { kind: 'session', id: 'thread_sync_cyc', adapterId: 'codex', rootId: 'r1' },
          ],
        };
      }
      return null;
    },
  });
  await syncBridge.start();
  t.after(() => syncBridge.close());
  const syncDepthErr = await fetch(`http://127.0.0.1:${syncBridge.status().port}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${turn1Tok}`, 'content-type': 'application/json', 'X-OpenBot-Codex-Thread-Id': syncDepth3Id },
    body: JSON.stringify({ bot: 'Lily', text: 'sync-depth3' }),
  });
  assert.equal(syncDepthErr.status, 403);
  assert.equal((await syncDepthErr.json()).code, 'DELEGATION_DEPTH_EXCEEDED');

  const syncCycleErr = await fetch(`http://127.0.0.1:${syncBridge.status().port}/v1/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${turn1Tok}`, 'content-type': 'application/json', 'X-OpenBot-Codex-Thread-Id': syncCycleId },
    body: JSON.stringify({ bot: 'Lily', text: 'sync-cycle' }),
  });
  assert.equal(syncCycleErr.status, 403);
  assert.equal((await syncCycleErr.json()).code, 'DELEGATION_CYCLE_FORBIDDEN');
});

test('ExternalExecutor and CliBridge capture live and terminal task.activity across sync and async dispatches with redaction and 30-step bounding', { ...options }, async t => {
  const { randomUUID } = require('node:crypto');
  const subagentEvents = [];
  let releaseTool1;
  const tool1Gate = new Promise(resolve => { releaseTool1 = resolve; });
  t.after(() => releaseTool1?.());

  const runAgentTools = async opts => {
    const promptText = opts.messages?.at(-1)?.content || '';
    if (promptText === 'ASYNC_LIVE_TRACE') {
      opts.onEvent({
        type: 'call',
        id: 'call_live_1',
        name: 'bots_list',
        title: '查看机器人列表',
        args: { token: 'secret-arg-value' },
        summary: '正在查机器人列表',
      });
      await tool1Gate;
      await delay(5);
      opts.onEvent({ type: 'result', id: 'call_live_1', name: 'bots_list', ok: true, code: '' });
      opts.onEvent({
        type: 'call',
        id: 'call_live_2',
        name: 'tasks_wait',
        title: '等待子任务',
        args: { taskId: 'child_1' },
        summary: '等待结果 Bearer super_secret_bearer_token_999 password=pass_abc',
      });
      await delay(5);
      opts.onEvent({ type: 'result', id: 'call_live_2', name: 'tasks_wait', ok: false, code: 'TIMEOUT', error: 'timeout' });
      return { text: 'ASYNC_TRACE_DONE', stop: 'done', usage: { total_tokens: 18 }, steps: 3 };
    }
    if (promptText === 'SYNC_BOUNDED_REDACT') {
      for (let i = 1; i <= 35; i += 1) {
        const id = 'call_bulk_' + i;
        opts.onEvent({
          type: 'call',
          id,
          name: 'app_connection_call',
          title: '读取应用',
          args: { apiKey: 'sk-never-leak-key-123456' },
          summary: `step-${i}\n\tBearer tok_${i}_abcdef123456 obcli_tok_secret_987654 AIzaSyDummyKey1234567890 api_key=my_key_val ` + 'X'.repeat(90),
        });
        opts.onEvent({ type: 'result', id, name: 'app_connection_call', ok: true, code: '' });
      }
      return { text: 'SYNC_BOUNDED_DONE', stop: 'done', usage: { total_tokens: 42 }, steps: 4 };
    }
    return { text: 'DEFAULT_DONE', stop: 'done', usage: { total_tokens: 5 }, steps: 1 };
  };

  const f = await fixture(t, {
    realExecutor: true,
    runAgentTools,
    bridgeOptions: {
      onSubagentChanged: payload => subagentEvents.push(payload),
    },
  });

  // 1. Async subagent live + terminal activity
  const reqId = randomUUID();
  const asyncCreated = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'ASYNC_LIVE_TRACE', requestId: reqId });
  assert.equal(asyncCreated.status, 200);
  const asyncId = asyncCreated.body.task.id;

  await until(() => {
    const live = subagentEvents.find(e => e.taskId === asyncId && e.task?.activity?.toolCount === 1);
    return live || null;
  }, 'live async activity update for first running tool call');

  const liveQuery = await f.call('GET', `/v1/tasks/by-request/${reqId}`);
  assert.equal(liveQuery.status, 200);
  const liveActivity = liveQuery.body.task.activity;
  assert.equal(liveActivity.toolCount, 1);
  assert.equal(liveActivity.stepCount, 1);
  assert.equal(liveActivity.phase, 'delegating');
  assert.equal(liveActivity.steps[0].name, 'bots_list');
  assert.equal(liveActivity.steps[0].label, '查看机器人列表');
  assert.equal(liveActivity.steps[0].status, 'running');
  assert.ok(Number.isFinite(liveActivity.steps[0].startedAt));
  assert.equal(liveActivity.steps[0].endedAt, null);
  assert.equal(liveActivity.steps[0].durationMs, null);
  assert.equal(JSON.stringify(liveActivity).includes('secret-arg-value'), false);

  releaseTool1();
  const asyncDone = await f.waitTerminal(asyncId);
  assert.equal(asyncDone.status, 'completed');
  assert.equal(asyncDone.activity.toolCount, 2);
  assert.equal(asyncDone.activity.stepCount, 2);
  assert.equal(asyncDone.activity.phase, 'completed');
  assert.equal(asyncDone.activity.steps[0].status, 'completed');
  assert.ok(Number.isFinite(asyncDone.activity.steps[0].endedAt));
  assert.ok(Number.isFinite(asyncDone.activity.steps[0].durationMs) && asyncDone.activity.steps[0].durationMs >= 0);
  assert.equal(asyncDone.activity.steps[1].name, 'tasks_wait');
  assert.equal(asyncDone.activity.steps[1].status, 'failed');
  assert.ok(Number.isFinite(asyncDone.activity.steps[1].durationMs) && asyncDone.activity.steps[1].durationMs >= 0);
  assert.equal(asyncDone.activity.steps[1].summary.includes('super_secret_bearer_token_999'), false);
  assert.equal(asyncDone.activity.steps[1].summary.includes('pass_abc'), false);
  assert.match(asyncDone.activity.steps[1].summary, /Bearer \[REDACTED\]/);
  assert.match(asyncDone.activity.steps[1].summary, /password=\[REDACTED\]/);

  // 2. Sync dispatch captures bounded 30 steps, full toolCount=35, <=100-char summaries, and secret redaction
  const syncRes = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'SYNC_BOUNDED_REDACT' });
  assert.equal(syncRes.status, 200);
  const syncDone = await f.waitTerminal(syncRes.body.task.id);
  assert.equal(syncDone.status, 'completed');
  assert.equal(syncDone.activity.toolCount, 35);
  assert.equal(syncDone.activity.stepCount, 30);
  assert.equal(syncDone.activity.steps.length, 30);
  assert.equal(syncDone.activity.phase, 'completed');
  assert.equal(syncDone.activity.steps[0].summary.startsWith('step-6 '), true);
  assert.equal(syncDone.activity.steps[29].summary.startsWith('step-35 '), true);
  const serializedSync = JSON.stringify(syncDone.activity);
  for (const leak of ['sk-never-leak-key-123456', 'tok_35_abcdef123456', 'obcli_tok_secret_987654', 'AIzaSyDummyKey1234567890', 'my_key_val']) {
    assert.equal(serializedSync.includes(leak), false, `activity leaked ${leak}`);
  }
  for (const step of syncDone.activity.steps) {
    assert.ok(step.summary.length <= 100, `summary exceeded 100 chars: ${step.summary.length}`);
    assert.equal(/[\r\n\t]/.test(step.summary), false);
    assert.equal(step.status, 'completed');
    assert.ok(Number.isFinite(step.durationMs) && step.durationMs >= 0);
  }
});

test('CliBridge normalizes mikaProgress and antigravityProgress into sanitized task.activity and caps taskActivity at MAX_JOBS * 2', { ...options }, async t => {
  const f = await fixture(t);
  const mikaTaskId = 'clitask_' + 'b'.repeat(64);
  f.bridge.mikaTaskProgress.set(mikaTaskId, {
    phase: 'running',
    status: 'running',
    step: 2,
    app: 'WeChat',
    progress: '正在发送消息 Bearer secret_mika_bearer_123 sk-1234567890abcdef ' + 'Z'.repeat(120),
  });
  const mikaSnap = f.bridge.subagentSnapshot({
    id: mikaTaskId,
    requestId: '00000000-0000-4000-8000-000000000011',
    botId: 'support',
    botName: 'Lily',
    status: 'running',
    createdAt: 100,
    startedAt: 101,
    prompt: 'mika job',
    acceptedCommand: { ownerNamespace: 'cli-subagent', delegationChain: [] },
  });
  assert.equal(mikaSnap.activity.phase, 'running');
  assert.equal(mikaSnap.activity.toolCount, 1);
  assert.equal(mikaSnap.activity.stepCount, 1);
  assert.equal(mikaSnap.activity.steps[0].name, 'mika');
  assert.equal(mikaSnap.activity.steps[0].label, 'WeChat');
  assert.ok(mikaSnap.activity.steps[0].summary.length <= 100);
  assert.equal(mikaSnap.activity.steps[0].summary.includes('secret_mika_bearer_123'), false);
  assert.equal(mikaSnap.activity.steps[0].summary.includes('sk-1234567890abcdef'), false);

  const agyTaskId = 'clitask_' + 'c'.repeat(64);
  f.bridge.antigravityTaskProgress.set(agyTaskId, {
    eventType: 'SESSION_PROGRESS',
    payload: {
      toolName: 'run_command',
      text: 'token=agy_secret_token_xyz 执行测试',
    },
  });
  const agySnap = f.bridge.subagentSnapshot({
    id: agyTaskId,
    requestId: '00000000-0000-4000-8000-000000000012',
    botId: 'support',
    botName: 'Lily',
    status: 'done',
    createdAt: 100,
    startedAt: 101,
    endedAt: 150,
    output: 'ok',
    prompt: 'agy job',
    acceptedCommand: { ownerNamespace: 'cli-subagent', delegationChain: [] },
  });
  assert.equal(agySnap.activity.phase, 'completed');
  assert.equal(agySnap.activity.toolCount, 1);
  assert.equal(agySnap.activity.steps[0].name, 'run_command');
  assert.equal(agySnap.activity.steps[0].status, 'completed');
  assert.ok(Number.isFinite(agySnap.activity.steps[0].durationMs));
  assert.equal(agySnap.activity.steps[0].summary.includes('agy_secret_token_xyz'), false);

  for (let i = 0; i < 450; i += 1) {
    f.bridge.recordTaskActivity('bounded_task_' + i, { phase: 'executing', toolCount: 1, steps: [{ name: 't', label: 't', summary: 'ok', status: 'completed', startedAt: 1, endedAt: 2, durationMs: 1 }] });
  }
  assert.equal(f.bridge.taskActivity.size, 400);
});

test('ui-preferences persists MCP UI skin with 0600 mode, validates inputs, enforces owner-only PUT, and attaches uiSkin to taskResponse', options, async t => {
  assert.deepEqual(MCP_UI_SKINS, ['studio', 'kimi', 'rail', 'terminal']);
  assert.equal(DEFAULT_MCP_UI_SKIN, 'studio');
  assert.equal(normalizeMcpUiSkin(' KIMI '), 'kimi');
  assert.equal(normalizeMcpUiSkin('Terminal'), 'terminal');
  assert.equal(normalizeMcpUiSkin('invalid'), null);
  assert.equal(normalizeMcpUiSkin(null), null);

  const notifications = [];
  const f = await fixture(t, {
    bridgeOptions: {
      onUiPreferencesChanged: payload => notifications.push(payload),
    },
  });

  const initial = await f.call('GET', '/v1/ui-preferences');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, {
    ok: true,
    mcpUiSkin: 'studio',
    availableSkins: ['studio', 'kimi', 'rail', 'terminal'],
    updatedAt: null,
  });

  const updated = await f.call('PUT', '/v1/ui-preferences', { mcpUiSkin: 'kimi' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.ok, true);
  assert.equal(updated.body.mcpUiSkin, 'kimi');
  assert.deepEqual(updated.body.availableSkins, ['studio', 'kimi', 'rail', 'terminal']);
  assert.ok(Number.isFinite(updated.body.updatedAt));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].mcpUiSkin, 'kimi');

  const prefsFile = path.join(f.home, 'cli-bridge', 'ui-preferences.json');
  assert.equal(fs.statSync(prefsFile).mode & 0o777, 0o600);

  for (const badBody of [{ mcpUiSkin: 'unknown' }, { mcpUiSkin: 'kimi', extra: 1 }, {}, []]) {
    const rejected = await f.call('PUT', '/v1/ui-preferences', badBody);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'INVALID_ARGUMENT');
  }

  const { createHash } = require('node:crypto');
  const grantToken = 'obsvc_' + 'u'.repeat(40);
  f.bridge.grantAuthorizations = () => [{
    grantId: 'ui-read-only',
    botId: 'support',
    scopes: ['bot:read', 'bot:invoke'],
    tokenHash: createHash('sha256').update(grantToken).digest('hex'),
  }];
  const grantGet = await f.call('GET', '/v1/ui-preferences', undefined, grantToken);
  assert.equal(grantGet.status, 200);
  assert.equal(grantGet.body.mcpUiSkin, 'kimi');

  const grantPut = await f.call('PUT', '/v1/ui-preferences', { mcpUiSkin: 'terminal' }, grantToken);
  assert.equal(grantPut.status, 403);
  assert.equal(grantPut.body.code, 'CLI_SCOPE_DENIED');
  assert.throws(
    () => f.bridge.setUiPreferences({ mcpUiSkin: 'terminal' }, { kind: 'grant' }),
    error => error.code === 'CLI_SCOPE_DENIED' && error.httpStatus === 403
  );

  const dispatched = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'check uiSkin' });
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.body.uiSkin, 'kimi');
  const readTask = await f.call('GET', `/v1/tasks/${dispatched.body.task.id}`);
  assert.equal(readTask.status, 200);
  assert.equal(readTask.body.uiSkin, 'kimi');

  const fallbackBridge = Object.create(f.bridge);
  fallbackBridge.tasks = () => { throw new Error('boom'); };
  assert.equal(fallbackBridge.taskResponse(dispatched.body.task, { kind: 'owner' }).uiSkin, 'kimi');

  await f.bridge.close();
  const restarted = f.newBridge();
  await restarted.start();
  t.after(() => restarted.close());
  assert.equal(restarted.getUiPreferences().mcpUiSkin, 'kimi');

  fs.writeFileSync(prefsFile, '{corrupt json', { mode: 0o600 });
  assert.equal(restarted.getUiPreferences().mcpUiSkin, 'studio');
  assert.equal(restarted.getUiPreferences().updatedAt, null);

  fs.writeFileSync(prefsFile, JSON.stringify({ version: 1, mcpUiSkin: 'bogus', updatedAt: 123 }), { mode: 0o600 });
  assert.equal(restarted.getUiPreferences().mcpUiSkin, 'studio');
});

test('DSH workspace dispatch (read-only & workspace-write, sync & async requestId) records activity.steps and keeps ownerWorkspace/ownerResearch strictly owner-only', { ...options }, async t => {
  const { randomUUID, createHash } = require('node:crypto');
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-ws-')));
  fs.writeFileSync(path.join(workspace, 'hello.txt'), 'line1\nline2\n', 'utf8');
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

  const observedToolSets = [];
  const runAgentTools = async opts => {
    observedToolSets.push({
      allowedTools: [...(opts.allowedTools || [])],
      hasHarness: typeof opts.deps?.harnessInvoke === 'function',
      hasResearch: typeof opts.deps?.ownerResearchInvoke === 'function',
    });
    const promptText = opts.messages?.at(-1)?.content || '';
    if (promptText === 'READ_ONLY_SYNC') {
      opts.onEvent({ type: 'call', id: 'c_list', name: 'harness_list_dir', title: '列出工作目录', args: { dir_path: '.' } });
      const listed = await opts.deps.harnessInvoke('harness_list_dir', { dir_path: '.' }, opts.context);
      opts.onEvent({ type: 'result', id: 'c_list', name: 'harness_list_dir', ok: true, code: '' });
      assert.ok(listed.value.entries.some(e => e.path === 'hello.txt'));

      opts.onEvent({ type: 'call', id: 'c_know', name: 'owner_knowledge_search', title: '搜索知识库', args: { query: 'hello' } });
      const kb = await opts.deps.ownerResearchInvoke('owner_knowledge_search', { query: 'hello' }, opts.context);
      opts.onEvent({ type: 'result', id: 'c_know', name: 'owner_knowledge_search', ok: true, code: '' });
      assert.equal(kb.pages[0].id, '11111111-1111-4111-8111-111111111111');
      return { text: 'READ_ONLY_OK', stop: 'done', usage: { total_tokens: 11 }, steps: 3 };
    }
    if (promptText === 'WRITE_ASYNC') {
      opts.onEvent({ type: 'call', id: 'c_write', name: 'harness_write', title: '写入工作文件', args: { file_path: 'created.txt', content: 'written' } });
      await opts.deps.harnessInvoke('harness_write', { file_path: 'created.txt', content: 'written' }, opts.context);
      opts.onEvent({ type: 'result', id: 'c_write', name: 'harness_write', ok: true, code: '' });
      return { text: 'WRITE_ASYNC_OK', stop: 'done', usage: { total_tokens: 15 }, steps: 2 };
    }
    return { text: 'TEXT_OK', stop: 'done', usage: { total_tokens: 4 }, steps: 1 };
  };

  const f = await fixture(t, {
    realExecutor: true,
    runAgentTools,
    bridgeOptions: {
      knowledge: async ({ query }) => ({ pages: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Doc ' + query }] }),
      mikaMcp: {
        isBot: bot => bot?.id === 'mika_bot',
        run: async () => ({ text: 'mika' }),
      },
    },
  });
  f.state.bots.push({
    id: 'mika_bot', name: 'MikaPhone', harness: 'mika-mcp', executionLocation: 'local',
    messages: [], memory: { profile: '', journal: [] }, files: [], skills: [],
  });

  // Validation errors
  for (const bad of [
    { bot: 'Lily', text: 'x', accessMode: 'read-only' },
    { bot: 'Lily', text: 'x', workspace, accessMode: 'full-access' },
    { bot: 'MikaPhone', text: 'x', workspace, accessMode: 'read-only' },
  ]) {
    const res = await f.call('POST', '/v1/tasks', bad);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'INVALID_ARGUMENT');
  }

  // Grant isolation: grant cannot use accessMode/workspace (403 CLI_SCOPE_DENIED) and normal grant text dispatch gets NO owner tools
  const grantToken = 'obsvc_' + 'w'.repeat(40);
  f.bridge.grantAuthorizations = () => [{
    grantId: 'ws-grant',
    botId: 'support',
    scopes: ['bot:read', 'bot:invoke', 'bot:cancel'],
    tokenHash: createHash('sha256').update(grantToken).digest('hex'),
  }];
  const grantWsDenied = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'x', workspace, accessMode: 'read-only' }, grantToken);
  assert.equal(grantWsDenied.status, 403);
  assert.equal(grantWsDenied.body.code, 'CLI_SCOPE_DENIED');

  const grantTextRes = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'GRANT_TEXT' }, grantToken);
  assert.equal(grantTextRes.status, 200);
  const grantTextDone = await f.waitTerminal(grantTextRes.body.task.id);
  assert.equal(grantTextDone.status, 'completed');
  assert.deepEqual(observedToolSets.at(-1), { allowedTools: [], hasHarness: false, hasResearch: false });

  // Owner text dispatch without workspace gets ownerResearch only
  const ownerTextRes = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'OWNER_TEXT' });
  assert.equal(ownerTextRes.status, 200);
  await f.waitTerminal(ownerTextRes.body.task.id);
  assert.equal(observedToolSets.at(-1).hasHarness, false);
  assert.equal(observedToolSets.at(-1).hasResearch, true);
  assert.deepEqual(observedToolSets.at(-1).allowedTools.sort(), ['owner_knowledge_read', 'owner_knowledge_search', 'owner_web_read']);

  // Owner sync read-only workspace dispatch
  const roRes = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'READ_ONLY_SYNC', workspace, accessMode: 'read-only' });
  assert.equal(roRes.status, 200);
  assert.equal(roRes.body.task.workspace, workspace);
  assert.equal(roRes.body.task.accessMode, 'read-only');
  const roDone = await f.waitTerminal(roRes.body.task.id);
  assert.equal(roDone.status, 'completed');
  assert.equal(roDone.result.text, 'READ_ONLY_OK');
  assert.equal(roDone.activity.toolCount, 2);
  assert.deepEqual(roDone.activity.steps.map(s => s.name), ['harness_list_dir', 'owner_knowledge_search']);
  const roTools = observedToolSets.at(-1);
  assert.equal(roTools.hasHarness, true);
  assert.equal(roTools.hasResearch, true);
  assert.equal(roTools.allowedTools.includes('harness_read'), true);
  assert.equal(roTools.allowedTools.includes('harness_write'), false);
  assert.equal(roTools.allowedTools.includes('harness_bash'), false);

  // Owner async requestId workspace-write dispatch
  const reqId = randomUUID();
  const rwRes = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'WRITE_ASYNC', workspace, accessMode: 'workspace-write', requestId: reqId });
  assert.equal(rwRes.status, 200);
  assert.equal(rwRes.body.task.workspace, workspace);
  assert.equal(rwRes.body.task.accessMode, 'workspace-write');
  const rwDone = await f.waitTerminal(rwRes.body.task.id);
  assert.equal(rwDone.status, 'completed');
  assert.equal(rwDone.result.text, 'WRITE_ASYNC_OK');
  assert.equal(fs.readFileSync(path.join(workspace, 'created.txt'), 'utf8'), 'written');
  assert.equal(rwDone.activity.toolCount, 1);
  assert.equal(rwDone.activity.steps[0].name, 'harness_write');
  assert.equal(observedToolSets.at(-1).allowedTools.includes('harness_write'), true);
  assert.equal(observedToolSets.at(-1).allowedTools.includes('harness_bash'), true);

  const byReq = await f.call('GET', `/v1/tasks/by-request/${reqId}`);
  assert.equal(byReq.status, 200);
  assert.equal(byReq.body.task.workspace, workspace);
  assert.equal(byReq.body.task.accessMode, 'workspace-write');
  assert.equal(byReq.body.task.activity.steps[0].name, 'harness_write');

  // Same requestId with mismatched accessMode fails with TASK_REQUEST_CONFLICT
  const conflict = await f.call('POST', '/v1/tasks', { bot: 'Lily', text: 'WRITE_ASYNC', workspace, accessMode: 'read-only', requestId: reqId });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'TASK_REQUEST_CONFLICT');
});

test('Native async requestId + workspace dispatch, by-request route, snapshot metadata, and recordNativeTaskEvent/finalizeNativeTaskActivity', { ...options }, async t => {
  const { randomUUID, createHash } = require('node:crypto');
  const tasksLib = require('../src/tasks');
  const { OwnerNativeBridge, guardOwnerNativeTask } = require('../src/owner-native-bridge');

  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-native-async-')));
  const workspace = path.join(home, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  const externalEvents = [];
  const state = {
    version: 6,
    primaryBotId: 'support',
    bots: [
      {
        id: 'native', name: 'Codex Native', avatar: 'peek', color: '#445566',
        agent: { id: 'codex', transport: 'appserver', model: 'gpt-5.2-codex' },
        executorBinding: { executorId: 'agent:codex', transport: 'appserver', model: 'gpt-5.2-codex' },
        model: 'WRONG_MODEL', executionLocation: 'local', files: [], skills: [],
      },
      {
        id: 'support', name: 'Lily', providerId: 'fixture', model: 'fixture-model', harness: 'dsh',
        executionLocation: 'local', files: [], skills: [],
      },
    ],
  };

  let releaseRunner;
  const runnerGate = new Promise(resolve => { releaseRunner = resolve; });
  t.after(() => releaseRunner?.());

  const board = new tasksLib.TaskBoard({
    persist() {},
    runner: async task => {
      guardOwnerNativeTask(task, state.bots.find(b => b.id === task.botId));
      await runnerGate;
      return { text: 'NATIVE_ASYNC_DONE' };
    },
  });
  const nativeAdapter = new OwnerNativeBridge({
    getBot: id => state.bots.find(b => b.id === id),
    board,
    dispatch: (request, trustedId, trustedNative) => {
      const bot = state.bots.find(row => row.id === request.botId);
      const task = tasksLib.newTask({
        id: trustedId, botId: bot.id, botName: bot.name,
        agentId: bot.agent.id, transport: bot.executorBinding.transport, model: bot.agent.model || '',
        instruction: request.instruction, prompt: request.instruction,
        requestId: request.requestId, cwd: trustedNative.workspace.cwd, dispatchSource: 'user', timeoutMs: 5000,
      });
      task.ownerNative = structuredClone(trustedNative);
      guardOwnerNativeTask(task, bot);
      board.enqueue(task);
      return { ok: true, task: tasksLib.publicTask(task) };
    },
  });

  const grantToken = 'obsvc_' + 'n'.repeat(40);
  const bridge = new CliBridge({
    home,
    getState: () => state,
    config: new Config(home),
    availabilityForBot: bot => bot.agent ? 'CLI_ACP_UNSUPPORTED' : '',
    nativeAdapter,
    grantAuthorizations: () => [{
      grantId: 'native-grant',
      botId: 'support',
      scopes: ['bot:read', 'bot:invoke', 'bot:cancel'],
      tokenHash: createHash('sha256').update(grantToken).digest('hex'),
    }],
    onExternalTaskEvent: ev => externalEvents.push(ev),
  });
  const status = await bridge.start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  const call = async (method, route, body, auth = token) => {
    const res = await fetch(`http://127.0.0.1:${status.port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${auth}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  t.after(async () => {
    releaseRunner?.();
    await bridge.close();
    board.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const requestId = randomUUID();
  const submitted = await call('POST', '/v1/tasks', {
    bot: 'Codex Native',
    text: '检查仓库 Bearer secret_tok_123456',
    workspace,
    requestId,
  });
  assert.equal(submitted.status, 200);
  const nativeTask = submitted.body.task;
  assert.equal(nativeTask.requestId, requestId);
  assert.equal(nativeTask.botAvatar, 'peek');
  assert.equal(nativeTask.botColor, '#445566');
  assert.equal(nativeTask.harness, 'appserver');
  assert.equal(nativeTask.agentId, 'codex');
  assert.equal(nativeTask.model, 'gpt-5.2-codex');
  assert.equal(nativeTask.workspace, workspace);
  assert.equal(nativeTask.promptPreview.includes('secret_tok_123456'), false);
  assert.match(nativeTask.promptPreview, /Bearer \[REDACTED\]/);
  assert.equal(nativeTask.activity.phase, 'queued');
  assert.equal(nativeTask.activity.toolCount, 0);

  // statusOnly updates phase without incrementing toolCount
  bridge.recordNativeTaskEvent(nativeTask.id, { phase: 'thinking', statusOnly: true });
  assert.equal(bridge.task(nativeTask.id).activity.phase, 'thinking');
  assert.equal(bridge.task(nativeTask.id).activity.toolCount, 0);

  // running -> completed updates duration & summary in place without double-counting toolCount
  bridge.recordNativeTaskEvent(nativeTask.id, {
    callId: 'call_cmd_1', name: 'commandExecution', label: '执行命令', summary: 'npm test', status: 'running',
  });
  await delay(15);
  bridge.recordNativeTaskEvent(nativeTask.id, {
    callId: 'call_cmd_1', name: 'commandExecution', label: '执行命令', summary: 'npm test (exit 0)', status: 'completed',
  });

  const byReq = await call('GET', `/v1/tasks/by-request/${requestId}`);
  assert.equal(byReq.status, 200);
  assert.equal(byReq.body.task.id, nativeTask.id);
  assert.equal(byReq.body.task.botAvatar, 'peek');
  assert.equal(byReq.body.task.activity.toolCount, 1);
  assert.equal(byReq.body.task.activity.stepCount, 1);
  assert.equal(byReq.body.task.activity.steps[0].status, 'completed');
  assert.equal(byReq.body.task.activity.steps[0].summary, 'npm test (exit 0)');
  assert.ok(Number.isFinite(byReq.body.task.activity.steps[0].durationMs) && byReq.body.task.activity.steps[0].durationMs >= 0);

  // Grant cannot see native task via by-request
  const grantLookup = await call('GET', `/v1/tasks/by-request/${requestId}`, undefined, grantToken);
  assert.equal(grantLookup.status, 409);
  assert.equal(grantLookup.body.code, 'CLI_TASK_NOT_FOUND');

  // Settle board task and finalize native activity
  releaseRunner();
  await until(() => board.get(nativeTask.id).status === 'done', 'native board task done');
  const latest = board.get(nativeTask.id);
  bridge.finalizeNativeTaskActivity(nativeTask.id, 'completed', latest);
  assert.equal(bridge.nativeStepIndex.has(nativeTask.id), false);
  assert.ok(externalEvents.some(ev => ev.id === nativeTask.id && ev.status === 'completed'));

  const finalTask = bridge.task(nativeTask.id);
  assert.equal(finalTask.status, 'completed');
  assert.equal(finalTask.botAvatar, 'peek');
  assert.equal(finalTask.activity.phase, 'completed');
  assert.equal(finalTask.activity.toolCount, 1);
});
