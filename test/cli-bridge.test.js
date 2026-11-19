'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { Config } = require('../src/config');
const { CliBridge } = require('../src/cli-bridge');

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
      toolsEnabled: true, executionLocation: 'local', temperature: 0.2,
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

async function fixture(t, { behavior, executorFactory, realExecutor, bridgeOptions } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-bridge-'));
  const f = { home, state: stateSeed(), executor: null };
  if (realExecutor) {
    f.model = http.createServer(async (req, res) => {
      try {
        assert.equal(req.url, '/v1/chat/completions');
        assert.equal(req.headers.authorization, 'Bearer fixture-only-key');
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const text = body.messages.filter(message => message.role === 'user').at(-1)?.content;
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
    ? () => require('../src/external-executor').ExternalExecutor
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
  assert.equal(byName['Codex Bot'].available, false);
  assert.equal(byName['Codex Bot'].reason, 'CLI_ACP_UNSUPPORTED');
  assert.equal(byName['Codex Bot'].agentId, 'codex');
  assert.equal(byName['Broken Bot'].reason, 'MODEL_UNCONFIGURED');
  assert.equal(JSON.stringify(body).includes('PRIVATE_DESKTOP'), false);
  assert.equal(JSON.stringify(body).includes('fixture-only-key'), false);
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
