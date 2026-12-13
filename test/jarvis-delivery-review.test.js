'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const http = require('node:http');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { JarvisDeliveryReview, reviewVerdict } = require('../src/jarvis-delivery-review');
const { chatOnce } = require('../src/llm');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const reviewer = { id: 'jarvis', identity: 'reviewer-fixture' };
const output = 'The rehearsal used batch A. Reported wall time was 35 seconds.';
const receipt = (decision = 'pass', quote = 'Reported wall time was 35 seconds.') => ({
  finishReason: 'stop', tool_calls: [],
  text: JSON.stringify({ decision, reason: 'The original output provides the measured wall time.',
    quotes: decision === 'pass' ? [{ criterion: 0, quote }] : [] })
});

async function until(predicate) {
  const deadline = Date.now() + 6000;
  while (!predicate()) {
    assert(Date.now() < deadline, 'Timed out waiting for the expected review state');
    await delay(10);
  }
}

async function fixture(t, invoke = async () => receipt()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-jarvis-review-'));
  const bots = ['jarvis', 'worker-a', 'worker-b'].map(id => ({ id, name: id, persona: '', memory: {}, skills: [] }));
  let authority = reviewer;
  let authorizeText = () => true;
  const prompts = [];
  let host;
  const service = new UnifiedWorkspaceService({ dir,
    getSnapshot: () => ({ bots, spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => bots.find(bot => bot.id === botId),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture-cli', hostId: 'local', transport: 'cli', configIdentity: 'fixture', spec: { cli: {} } }),
    execute: async input => {
      input.beforeExecute();
      input.onDispatch();
      return { text: output, transport: 'cli', sessionMode: 'oneshot' };
    },
    onChanged: change => { if (change.spaceId === 'personal') host?.wake(); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 } });
  await service.files.ready();
  service.state(scope);
  function openHost() {
    host = new JarvisDeliveryReview({ service, dir, reviewer: () => authority,
      stillUses: saved => saved.identity === authority?.identity,
      authorizeText: (botId, text) => authorizeText(botId, text),
      invoke: (saved, messages, signal) => {
        assert.equal(saved.id, 'jarvis');
        assert.equal(messages.length, 2);
        const payload = JSON.parse(messages[1].content);
        assert.deepEqual(Object.keys(payload), ['title', 'criteria', 'output']);
        assert.equal(payload.output, output, 'Only original committed deliverable text is sent');
        prompts.push(payload);
        return invoke(payload, signal, messages);
      } });
    host.wake();
    return host;
  }
  openHost();
  t.after(async () => {
    await host.close();
    await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const command = (action, operationId, data) => service.command({ ...scope, action, operationId, ...data });
  const tasks = [];
  async function delivery(goal, acceptanceCriteria = 'State the observed wall time', botId = 'worker-a') {
    const id = 'jarvis-review-fixture-' + tasks.length;
    const botRef = service.botReference(scope.spaceId, botId);
    const task = command('createTask', id + ':task', { goal, acceptanceCriteria, ownerBotRef: botRef }).entity;
    const thread = command('createThread', id + ':thread', { title: goal, botRef, taskId: task.id }).entity;
    const started = command('sendThread', id + ':run', { threadId: thread.id, text: 'Run the rehearsal' });
    await service.active.get(started.runId)?.promise;
    const read = () => service.read(scope.spaceId, 'WorkTask', task.id);
    const run = service.read(scope.spaceId, 'Run', started.runId);
    assert.equal(run.status, 'done');
    assert.equal(read().status, 'awaiting_review');
    const delivery = { id: task.id, run, read };
    tasks.push(delivery);
    return delivery;
  }
  return { service, command, prompts, delivery, openHost, get host() { return host; },
    setAuthority(value) { authority = value; host.wake(); },
    setTextGuard(value) { authorizeText = value; } };
}

test('manual bulk reviews multiple Bots and preserves the owner acceptance decision', async t => {
  const f = await fixture(t);
  const a = await f.delivery('Rehearsal A');
  const b = await f.delivery('Rehearsal B', '', 'worker-b');
  await f.delivery('Jarvis cannot review its own delivery', undefined, 'jarvis');
  assert.deepEqual(f.host.state(), { available: true, enabled: false, running: false, eligibleCount: 2, receipts: [] });
  f.host.start('manual');
  f.host.start('manual');
  await until(() => !f.host.state().running);
  const receipts = f.host.state().receipts;
  assert.equal(f.prompts.length, 2);
  assert.equal(f.host.state().eligibleCount, 0);
  assert.deepEqual(new Set(receipts.map(row => row.taskId)), new Set([a.id, b.id]));
  assert(receipts.every(row => row.status === 'pass' && row.mode === 'manual' && row.quotes.length === 1));
  assert.equal(a.read().status, 'awaiting_review');
  assert.equal(b.read().status, 'awaiting_review');
  await f.host.close();
  assert.deepEqual(f.openHost().state().receipts, receipts, 'The displayed receipts survive host restart');
});

test('hosted review advances only proven deliveries with explicit criteria and records the Jarvis actor', async t => {
  const f = await fixture(t, async ({ title }) =>
    title === 'External evidence' ? receipt('needs_user') : receipt());
  const good = await f.delivery('First verified task');
  const ambiguous = await f.delivery('External evidence');
  const noCriteria = await f.delivery('Needs criteria', '');
  assert.equal(f.host.setHosting(true).enabled, true);
  await until(() => f.host.state().receipts.length === 2 && !f.host.state().running);
  assert.equal(good.read().status, 'completed');
  assert.equal(ambiguous.read().status, 'awaiting_review');
  assert.equal(noCriteria.read().status, 'awaiting_review');
  assert.equal(f.prompts.length, 2);
  const accepted = f.service.repository.listActivities({ spaceId: 'personal' })
    .find(event => event.action === 'task_completion_confirmed' && event.taskRef.id === good.id);
  assert.equal(accepted.actorRef.nativeId, 'jarvis');
  assert.equal(accepted.evidence.kind, 'jarvis-delivery-review');
  assert.equal(accepted.evidence.messageId, good.run.outputMessageId);
  assert.equal(accepted.evidence.status, 'accepted');
  assert.doesNotMatch(JSON.stringify(accepted), /wall time|35 seconds/);
  await f.host.close();
  assert.equal(f.openHost().state().enabled, true);
  const later = await f.delivery('Next delivery after restart');
  await until(() => later.read().status === 'completed');
  assert.equal(f.prompts.length, 3, 'New evidence is noticed without reprocessing old receipts');
});

test('disabling hosting while a review is pending prevents acceptance and no identical work is replayed', async t => {
  let settle;
  let observedSignal;
  const f = await fixture(t, async (_payload, signal) => {
    observedSignal = signal;
    return new Promise(resolve => { settle = resolve; });
  });
  const task = await f.delivery('Grant revoked during review');
  f.host.setHosting(true);
  await until(() => !!settle);
  assert.equal(f.host.setHosting(false).enabled, false);
  assert.equal(observedSignal.aborted, true);
  settle(receipt());
  await until(() => !f.host.state().running);
  assert.equal(f.host.state().receipts[0].status, 'interrupted');
  assert.equal(task.read().status, 'awaiting_review');
  await f.host.close();
  assert.equal(f.openHost().state().enabled, false);
  f.host.setHosting(true);
  await delay(200);
  assert.equal(f.prompts.length, 1);
});

test('unverified quotes, tools and changed reviewer cannot complete an original WorkTask', async t => {
  const f = await fixture(t, async ({ title }) => {
    if (title === 'Unverified quote') return receipt('pass', 'fabricated timing');
    if (title === 'Tool misuse') return { ...receipt(), tool_calls: [{ id: 'prohibited' }] };
    f.setAuthority(null);
    return receipt();
  });
  const a = await f.delivery('Unverified quote');
  const b = await f.delivery('Tool misuse');
  const c = await f.delivery('Changed reviewer');
  f.host.setHosting(true);
  await until(() => f.host.state().receipts.length === 3 && !f.host.state().running);
  const statuses = Object.fromEntries(f.host.state().receipts.map(row => [row.taskId, row.status]));
  assert.equal(statuses[a.id], 'failed');
  assert.equal(statuses[b.id], 'failed');
  assert.equal(statuses[c.id], 'interrupted');
  for (const task of [a, b, c]) assert.equal(task.read().status, 'awaiting_review');
});

test('a dispatch interrupted across restarts remains uncertain and is never replayed', async t => {
  const f = await fixture(t);
  const task = await f.delivery('Previous dispatch without completion');
  const proof = f.host.candidates(reviewer)[0];
  const operation = { spaceId: 'personal', operationId: proof.operationId };
  f.service.repository.prepareOperation({ ...operation, kind: 'jarvis-delivery-review',
    intent: { taskId: task.id, runId: task.run.id, taskTitle: 'Previous dispatch', mode: 'hosted' } });
  f.service.repository.recordOperationStep({ ...operation, stepId: 'dispatch', status: 'dispatched', receipt: { claimId: 'fixture' } });
  await f.host.close();
  f.openHost().setHosting(true);
  await delay(200);
  const state = f.host.state();
  assert.equal(state.eligibleCount, 0);
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].status, 'interrupted');
  assert.equal(task.read().status, 'awaiting_review');
  assert.deepEqual(f.prompts, []);
});

test('changed reviewer revokes the grant durably even when the former identity returns', async t => {
  const f = await fixture(t);
  f.host.setHosting(true);
  f.setAuthority({ ...reviewer, identity: 'changed-model-identity' });
  f.setAuthority(reviewer);
  assert.equal(f.host.state().enabled, false);
  await f.host.close();
  assert.equal(f.openHost().state().enabled, false);
  const task = await f.delivery('New work needs a new hosting grant');
  await delay(200);
  assert.equal(task.read().status, 'awaiting_review');
  assert.deepEqual(f.prompts, []);
});

test('protected original output is not sent and protected stored evidence is redacted on read', async t => {
  const f = await fixture(t);
  const task = await f.delivery('Protect the originating Bot');
  f.setTextGuard((botId, value) => botId !== 'worker-a' || !value.includes('35 seconds'));
  assert.equal(f.host.state().eligibleCount, 0);
  f.host.start('manual');
  assert.equal(f.prompts.length, 0);
  f.setTextGuard(() => true);
  f.host.start('manual');
  await until(() => !f.host.state().running);
  assert.equal(f.host.state().receipts[0].quotes[0].quote, 'Reported wall time was 35 seconds.');
  f.setTextGuard((botId, value) => botId !== 'worker-a' || !value.includes('35 seconds'));
  assert.equal('quotes' in f.host.state().receipts[0], false);
  assert.equal(task.read().status, 'awaiting_review');
});

test('reviewer transport uses the configured endpoint and sends no tools through the real request path', async t => {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push({ method: request.method, route: request.url, body: JSON.parse(raw) });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: receipt().text } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const f = await fixture(t, async (_payload, signal, messages) =>
    chatOnce({ apiKey: 'owned-loopback-fixture', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      model: 'jarvis-fixture', temperature: 0, maxTokens: 1600, timeoutMs: 1000, rejectRedirect: true, signal, messages }));
  const task = await f.delivery('Native HTTP review path');
  f.host.setHosting(true);
  await until(() => task.read().status === 'completed');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].route, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'jarvis-fixture');
  assert.equal('tools' in requests[0].body, false);
  assert.deepEqual(requests[0].body.messages.map(message => message.role), ['system', 'user']);
});

test('provider replies with duplicate JSON keys cannot authorize completion', () => {
  const proof = { output: { text: output }, criteria: ['State the observed wall time'] };
  const valid = receipt();
  assert.equal(reviewVerdict(valid, proof).decision, 'pass');
  const ambiguous = { ...valid, text: valid.text.replace('"decision":', '"decision":"needs_user","decision":') };
  assert.equal(reviewVerdict(ambiguous, proof), null);
});
