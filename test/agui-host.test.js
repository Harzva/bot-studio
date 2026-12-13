'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');
const { AguiConnections } = require('../src/agui-connections');
const { projectAguiCompletion } = require('../src/agui-conversation');
const { executeAguiTurn } = require('../src/agui-host');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-agui-'));
  const requests = [], sockets = new Set();
  let handler = (input, response) => {
    emit(response, { type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId });
    emit(response, { type: 'TEXT_MESSAGE_START', messageId: 'reply-' + input.runId, role: 'assistant' });
    emit(response, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'reply-' + input.runId, delta: 'reply:' + input.messages.at(-1).content });
    emit(response, { type: 'TEXT_MESSAGE_END', messageId: 'reply-' + input.runId });
    emit(response, { type: 'RUN_FINISHED', threadId: input.threadId, runId: input.runId }); response.end();
  };
  const server = http.createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks)); requests.push(input);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }); handler(input, response);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let blob = null;
  const connections = new AguiConnections({ storage: { open: async () => {}, read: () => blob,
    write: value => { blob = structuredClone(value); }, close: async () => {} } });
  await connections.open();
  const row = connections.save({ action: 'save', name: 'local test', endpoint: 'http://127.0.0.1:' + server.address().port + '/agui',
    enabled: true, credential: { operation: 'clear' } }).connection;
  const executorId = 'agui:' + row.id;
  let state = { bots: ['a', 'b'].map(id => ({ id, name: id, harness: executorId, model: '', agent: null,
    executorBinding: { schema: 1, executorId, transport: 'agui', model: '', connectionId: row.id,
      connectionRevision: row.revision, generation: 0, revision: 0 },
    permissionRevision: 0, settingsRevision: 0, toolsEnabled: false, executionLocation: 'local',
    messages: [{ role: 'user', text: 'PRIVATE UI HISTORY ' + id }], memory: { profile: 'PRIVATE MEMORY' } })) };
  let failCompletion = false;
  const file = path.join(dir, 'bots.json'), commits = [];
  const catalog = new ExecutorCatalog({ listAguiConnections: () => connections.list(), resolveAguiConnection: id => connections.describe(id) });
  const config = { catalog, getState: () => state, commitState: next => {
    if (failCompletion && next.bots.some(bot => bot.executorState?.receipt?.runId === 'crash')) throw Error('simulated commit failure');
    fs.writeFileSync(file + '.tmp', JSON.stringify(next)); fs.renameSync(file + '.tmp', file);
    state = structuredClone(next); commits.push(structuredClone(next)); return { ok: true };
  }, authorize: () => true, checkpoint: async () => ({ sha256: 'unchanged' }), projectCompletion: projectAguiCompletion };
  const service = new ExecutorService(config), dispatch = new ExecutorDispatch();
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve));
    await connections.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const rebindFixture = botId => config.commitState({ ...state, bots: state.bots.map(bot => {
    if (bot.id !== botId) return bot;
    const binding = bot.executorBinding;
    return { ...bot, executorBinding: { ...binding, connectionRevision: connections.describe(row.id).revision,
      generation: binding.generation + 1, revision: binding.revision + 1 } };
  }) });
  const run = (botId, runId, text, extra = {}) => service.run({ botId, runId }, lease => dispatch.withLease(lease,
    () => executeAguiTurn({ bot: lease.bot, lease, connections, dispatch, text, ...extra })));
  return { row, connections, catalog, config, service, dispatch, requests, commits, rebindFixture, run,
    bot: id => state.bots.find(bot => bot.id === id), state: () => state,
    handler: value => { handler = value; }, failCompletion: () => { failCompletion = true; },
    reload: () => { state = JSON.parse(fs.readFileSync(file)); } };
}
function emit(response, event) { response.write('data: ' + JSON.stringify(event) + '\n\n'); }

test('real HTTP host execution commits two turns atomically and isolates Bot, revision, and TaskBoard history', async t => {
  const x = await fixture(t), deltas = [];
  await x.run('a', 'a1', 'one', { onDelta: delta => deltas.push(delta) });
  await x.run('a', 'a2', 'two');
  assert.deepEqual(x.requests[1].messages.map(m => m.content), ['one', 'reply:one', 'two']);
  assert.deepEqual(deltas, ['reply:one']);
  assert.equal(x.requests[0].threadId, x.requests[1].threadId);
  assert.equal(x.bot('a').aguiConversation.messages.length, 4);
  for (const state of x.commits) for (const bot of state.bots) if (bot.aguiConversation) {
    assert.equal(bot.aguiConversation.receiptRunId, bot.executorState.receipt.runId);
    assert.equal(bot.aguiConversation.receiptOutputSha256, bot.executorState.receipt.output.sha256);
  }
  await x.run('b', 'b1', 'other bot'); assert.equal(x.requests[2].messages.length, 1);
  assert.notEqual(x.requests[2].threadId, x.requests[1].threadId);
  await x.run('a', 'task-run', 'isolated task', { taskId: 'task-1' });
  assert.equal(x.requests[3].messages.length, 1); assert.match(x.requests[3].threadId, /^agui-task-/);
  assert.equal(x.bot('a').aguiConversation.messages.length, 4);
  x.connections.save({ action: 'save', id: x.row.id, expectedRevision: 1, name: 'edited', endpoint: x.row.endpoint,
    enabled: true, credential: { operation: 'keep' } });
  await assert.rejects(x.run('a', 'stale', 'must not send'), { code: 'AGUI_CONNECTION_CHANGED' });
  assert.equal(x.requests.length, 4);
  x.rebindFixture('a'); await x.run('a', 'new-scope', 'fresh');
  assert.equal(x.requests[4].messages.length, 1); assert.notEqual(x.requests[4].threadId, x.requests[0].threadId);
  assert.equal(JSON.stringify(x.requests).includes('PRIVATE'), false);
  assert.equal(JSON.stringify(x.state()).includes(x.row.endpoint), false);
});

test('isolated HTTP runs wait for preflight, omit replay context, and leave normal history unchanged after reload', async t => {
  const x = await fixture(t);
  await x.run('a', 'chat-1', 'Existing chat');
  const saved = structuredClone(x.bot('a').aguiConversation);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let checks = 0;
  const running = x.run('a', 'adopt-1', 'Selected adoption prompt', {
    isolated: true,
    beforeDispatch: async () => { checks++; entered.resolve(); await release.promise; },
  });
  await entered.promise;
  assert.equal(x.requests.length, 1);
  release.resolve();
  const result = await running;
  assert.equal(checks, 1);
  assert.equal(result.aguiTurn.kind, 'isolated');
  assert.equal(result.executorReceipt.outcome, 'completed');
  assert.equal(result.text, 'reply:Selected adoption prompt');
  await x.run('a', 'adopt-2', 'Another adoption prompt', { isolated: true });
  for (const [index, input] of ['Selected adoption prompt', 'Another adoption prompt'].entries()) {
    const request = x.requests[index + 1];
    assert.match(request.threadId, /^agui-isolated-/);
    assert.deepEqual(request.messages.map(row => [row.role, row.content]), [['user', input]]);
    assert.deepEqual(request.tools, []);
    assert.equal(Object.hasOwn(request, 'isolated'), false);
    assert.equal(Object.hasOwn(request, 'beforeDispatch'), false);
  }
  assert.notEqual(x.requests[1].threadId, x.requests[2].threadId);
  x.reload();
  assert.deepEqual(x.bot('a').aguiConversation, saved);
  await x.run('a', 'chat-2', 'Continue chat');
  assert.equal(x.requests[3].threadId, x.requests[0].threadId);
  assert.deepEqual(x.requests[3].messages.map(row => row.content), ['Existing chat', 'reply:Existing chat', 'Continue chat']);
});

test('page conflict or guard revocation at the HTTP boundary leaves the isolated run unsent', async t => {
  const x = await fixture(t);
  await assert.rejects(x.run('a', 'stale-page', 'Never sent', {
    isolated: true,
    beforeDispatch: async () => { throw Object.assign(new Error('Page changed'), { code: 'PAGE_CONFLICT' }); },
  }), { code: 'PAGE_CONFLICT', outcomeUnknown: false });
  assert.equal(x.bot('a').executorState.status, 'idle');
  assert.equal(x.bot('a').executorState.dispatch.state, 'not-sent');
  assert.equal(x.bot('a').aguiConversation, undefined);

  let allowed = true;
  await assert.rejects(x.run('a', 'revoked', 'Never sent either', {
    isolated: true,
    beforeDispatch: async () => { allowed = false; },
    guard: () => allowed,
  }), { code: 'AGUI_GUARD_INVALIDATED', outcomeUnknown: false });
  assert.equal(x.requests.length, 0);
  assert.equal(x.bot('a').executorState.dispatch.state, 'not-sent');
});

test('a synchronous page revision check reaches fetch before queued work', async t => {
  const x = await fixture(t);
  const events = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (...args) => {
    events.push('fetch');
    return fetch(...args);
  });
  await x.run('a', 'adopt-sync', 'Selected suggestion', {
    isolated: true,
    beforeDispatch: () => {
      events.push('revision');
      queueMicrotask(() => events.push('queued revision write'));
    },
  });
  assert.deepEqual(events, ['revision', 'fetch', 'queued revision write']);
  assert.equal(x.requests.length, 1);
});

test('EOF leaves unknown, no committed turn, and restart cannot automatically replay', async t => {
  const x = await fixture(t);
  x.handler((input, response) => { emit(response, { type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId }); response.end(); });
  await assert.rejects(x.run('a', 'truncated', 'one'), { code: 'AGUI_TRUNCATED' });
  assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').aguiConversation, undefined);
  x.reload(); const restarted = new ExecutorService(x.config); await restarted.recover();
  await assert.rejects(restarted.run({ botId: 'a' }, () => assert.fail('must not replay')), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(x.requests.length, 1);
});

test('local stop drains the HTTP run and records unknown without committing partial text', async t => {
  const x = await fixture(t); let entered; const ready = new Promise(resolve => { entered = resolve; });
  x.handler((input, response) => { emit(response, { type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId });
    emit(response, { type: 'TEXT_MESSAGE_START', messageId: 'partial', role: 'assistant' });
    emit(response, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'partial', delta: 'partial' }); entered(); });
  const running = x.run('a', 'stopped', 'one'); running.catch(() => {}); await ready;
  await x.service.stop('a'); await assert.rejects(running);
  assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').aguiConversation, undefined);
  assert.equal(x.requests.length, 1);
});

test('connection disable during streaming refuses late completion and history commit', async t => {
  const x = await fixture(t);
  await assert.rejects(x.run('a', 'disabled', 'one', { onDelta: () => x.connections.disable({ action: 'disable', id: x.row.id, expectedRevision: 1 }) }));
  assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').aguiConversation, undefined);
  assert.equal(x.requests.length, 1);
});

test('success event before failed durable receipt never promotes history on restart', async t => {
  const x = await fixture(t); x.failCompletion();
  await assert.rejects(x.run('a', 'crash', 'one'));
  x.reload(); assert.equal(x.bot('a').aguiConversation, undefined);
  assert.equal(x.bot('a').executorState.status, 'unknown');
  const restarted = new ExecutorService(x.config); await restarted.recover();
  await assert.rejects(restarted.run({ botId: 'a' }, () => assert.fail('must not replay')), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(x.requests.length, 1);
});
