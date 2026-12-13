'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { CliBridge } = require('../src/cli-bridge');
const { ExternalExecutor } = require('../src/external-executor');
const { Config } = require('../src/config');
const { createBotTaskReflection } = require('../src/bot-task-reflection');

const output = 'Plan\n1. Identify source units.\n2. Confirm the converted value.';
const rejectedPlan = 'Plan\n1. Inspect the source units.\n2. Compare the totals.';
const sha = value => createHash('sha256').update(value).digest('hex');
const taskRoute = '/v1/tasks';
const options = { timeout: 20000 };

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reflect-cli-'));
  const journalFile = path.join(home, 'cli-bridge', 'jobs.jsonl');
  const workerFile = path.join(home, 'cli-bridge', 'runtime', 'external-worker-tasks.json');
  const bot = { id: 'units-bot', name: 'Units Bot', providerId: 'fixture', model: 'fixture-model', harness: 'dsh',
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'fixture-model' }, executionLocation: 'local',
    toolsEnabled: false, messages: [], files: [], skills: [], memory: { profile: '', journal: [] } };
  const calls = [];
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const text = body.messages.filter(message => message.role === 'user').at(-1)?.content;
    calls.push({ path: req.url, text });
    if (text === rejectedPlan) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Fixture provider rejected the request.' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'completion-fixture', model: 'fixture-model',
      choices: [{ index: 0, message: { role: 'assistant', content: output }, finish_reason: 'stop' }] }));
  });
  await new Promise((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', resolve);
  });
  const config = new Config(home);
  assert.equal(config.upsertProfile({ id: 'fixture', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    apiKey: 'fixture-only-key', model: 'fixture-model' }).ok, true);
  const reflections = createBotTaskReflection({ home, getBot: id => id === bot.id ? bot : null });
  const observations = [];
  const readJournal = () => fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(JSON.parse);
  const readWorker = () => JSON.parse(fs.readFileSync(workerFile, 'utf8')).tasks;
  let bridge;
  let status;
  async function start() {
    bridge = new CliBridge({ home, config, getState: () => ({ version: 6, bots: [bot] }),
      loadExecutor: () => ExternalExecutor, onTaskReflection(event) {
        const observation = { event };
        observations.push(observation);
        try {
          const rows = event.source === 'cli' ? readJournal() : readWorker();
          observation.receipt = rows.findLast(row => row.id === event.runId);
          observation.result = reflections.record(event);
        } catch (error) { observation.error = error; }
      } });
    status = await bridge.start();
  }
  t.after(async () => {
    try { await bridge?.close(); }
    finally {
      await new Promise(resolve => provider.close(resolve));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  await start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  async function call(route, input, auth = token) {
    const response = await fetch(`http://127.0.0.1:${status.port}${route}`, {
      method: input === undefined ? 'GET' : 'POST', headers: {
        ...(auth ? { authorization: 'Bearer ' + auth } : {}), 'content-type': 'application/json'
      }, body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(5000)
    });
    return { status: response.status, payload: await response.json() };
  }
  async function waitTask(id) {
    const deadline = Date.now() + 5000;
    do {
      const { payload } = await call(`${taskRoute}/${id}`);
      if (payload.task && !['queued', 'running'].includes(payload.task.status)) return payload.task;
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail('Task did not reach an HTTP terminal state');
  }
  return { bot, call, calls, observations, waitTask, readJournal, readWorker, journalFile, workerFile,
    get bridge() { return bridge; }, summarize: () => reflections.summarize({ spaceId: 'personal', botIds: [bot.id] }),
    async restart() { await bridge.close(); await start(); }
  };
}

test('owner sync journal and async TaskBoard commit before reflection, and HTTP/restart replays deduplicate', options, async t => {
  const f = await fixture(t);
  const sync = await f.call(taskRoute, { bot: f.bot.id, text: 'Check units in the sync report.' });
  assert.equal(sync.status, 200);
  const syncId = sync.payload.task.id;
  assert.equal((await f.waitTask(syncId)).status, 'completed');
  assert.equal(f.observations.length, 1);
  const first = f.observations[0];
  assert.ifError(first.error);
  assert.equal(first.receipt.status, 'completed');
  assert.equal(first.event.source, 'cli');
  assert.equal(first.event.evidenceDigest, first.receipt.evidenceDigest);
  assert.equal(first.event.evidenceDigest, sha(output));
  assert.equal(first.result.status, 'observed');

  const input = { bot: f.bot.id, text: 'Check units in the async report.', requestId: randomUUID() };
  const [posted, retry] = await Promise.all([f.call(taskRoute, input), f.call(taskRoute, input)]);
  assert.equal(posted.status, 200);
  assert.equal(retry.status, 200);
  const workerId = posted.payload.task.id;
  assert.equal(retry.payload.task.id, workerId);
  assert.equal((await f.waitTask(workerId)).status, 'completed');
  assert.equal(f.observations.length, 2);
  const second = f.observations[1];
  assert.ifError(second.error);
  assert.equal(second.event.source, 'cli-worker');
  assert.equal(second.event.runId, workerId);
  assert.equal(second.receipt.status, 'done');
  assert.equal(second.receipt.output, output);
  assert.equal(second.event.evidenceDigest, sha(second.receipt.output));
  assert.equal(second.receipt.acceptedCommand.scopeRef, 'local:desktop-owner');
  assert.equal(second.receipt.acceptedCommand.acceptedRunRef.runId, workerId);
  assert.equal(second.result.status, 'draft');
  assert.equal(f.summarize().latest[0].occurrences, 2);
  assert.deepEqual(f.calls.map(call => call.path), ['/v1/chat/completions', '/v1/chat/completions']);

  await f.restart();
  const replay = await f.call(taskRoute, input);
  assert.equal(replay.payload.task.id, workerId);
  assert.equal(replay.payload.task.status, 'completed');
  assert.equal(f.calls.length, 2);
  assert.equal(f.observations.length, 3);
  assert.ifError(f.observations[2].error);
  assert.equal(f.observations[2].result.status, 'duplicate');
  assert.equal(f.summarize().latest[0].occurrences, 2);
});

test('a real synchronous journal append failure and an asynchronous terminal rename failure create no reflection', options, async t => {
  const f = await fixture(t);
  let journalFailed = false;
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (file, content, ...args) => {
    if (file === f.journalFile && JSON.parse(content).status === 'completed') {
      journalFailed = true;
      throw Object.assign(new Error('injected journal I/O error'), { code: 'EIO' });
    }
    return append(file, content, ...args);
  });
  const sync = await f.call(taskRoute, { bot: f.bot.id, text: 'Hold journal confirmation.' });
  const syncId = sync.payload.task.id;
  assert.equal((await f.waitTask(syncId)).status, 'completed');
  assert.equal(journalFailed, true);
  assert.equal(f.readJournal().findLast(row => row.id === syncId).status, 'running');

  let workerFailed = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === f.workerFile && JSON.parse(fs.readFileSync(source, 'utf8')).tasks.some(row => row.status === 'done')) {
      workerFailed = true;
      throw Object.assign(new Error('injected worker I/O error'), { code: 'EIO' });
    }
    return rename(source, destination);
  });
  const posted = await f.call(taskRoute, { bot: f.bot.id, text: 'Hold worker confirmation.', requestId: randomUUID() });
  assert.equal(posted.status, 200);
  const workerId = posted.payload.task.id;
  assert.equal((await f.waitTask(workerId)).status, 'unknown');
  assert.equal(workerFailed, true);
  assert.equal(f.readWorker().find(row => row.id === workerId).status, 'running');
  assert.equal(f.bridge.executor.board.get(workerId).resultPending, true);
  assert.equal(f.observations.length, 0);
  assert.equal(f.summarize().candidateCount, 0);
});

test('published grant may execute its sync task but neither it nor an unauthenticated request may create owner reflection', options, async t => {
  const f = await fixture(t);
  const grantToken = 'obsvc_' + 'a'.repeat(40);
  f.bridge.grantAuthorizations = () => [{ grantId: 'fixture-grant', botId: f.bot.id,
    scopes: ['bot:read', 'bot:invoke'], tokenHash: sha(grantToken) }];
  const input = { bot: f.bot.id, text: 'Check units with a scoped grant.' };
  const unauthenticated = await f.call(taskRoute, input, '');
  assert.equal(unauthenticated.status, 401);
  const denied = await f.call(taskRoute, { ...input, requestId: randomUUID() }, grantToken);
  assert.equal(denied.payload.code, 'CLI_SCOPE_DENIED');
  const granted = await f.call(taskRoute, input, grantToken);
  assert.equal(granted.status, 200);
  const id = granted.payload.task.id;
  const finished = await f.waitTask(id);
  assert.equal(finished.authKind, 'grant');
  assert.equal(finished.status, 'completed');
  assert.equal(f.readJournal().findLast(row => row.id === id).evidenceDigest, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(f.observations.length, 0);
});

test('confirmed provider failures are persisted as failure evidence on both owner routes', options, async t => {
  const f = await fixture(t);
  for (const request of [{}, { requestId: randomUUID() }]) {
    const submitted = await f.call(taskRoute, { bot: f.bot.id, text: rejectedPlan, ...request });
    assert.equal(submitted.status, 200);
    const id = submitted.payload.task.id;
    const failed = await f.waitTask(id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.result, undefined);
    const observed = f.observations.find(row => row.event.runId === id);
    assert.ifError(observed?.error);
    assert.equal(observed?.event.outcome, 'failed');
    assert.equal(observed.receipt.status, 'failed');
    assert.equal(observed.event.planText, '');
    assert.equal(observed.event.requestPlan, rejectedPlan);
    const evidenceDigest = request.requestId
      ? sha(JSON.stringify([id, observed.receipt.errorCode, observed.receipt.error]))
      : observed.receipt.evidenceDigest;
    assert.match(observed.event.evidenceDigest, /^[a-f0-9]{64}$/);
    assert.equal(observed.event.evidenceDigest, evidenceDigest);
  }
  assert.equal(f.observations.length, 2);
  assert.equal(f.summarize().latest[0].occurrences, 2);
});
