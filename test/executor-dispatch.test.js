'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ExecutorDispatch, validateApiExecutorResult } = require('../src/executor-dispatch');
const { AgentRuntime } = require('../src/agent-runtime');
const { ExecutorService } = require('../src/executor-service');
const { createToolPolicy } = require('../src/tools');
const { validateApiResult } = require('../src/delegation');
const { mergeTaskResults } = require('../src/state');
test('dispatch lease pins executable, provider generation and exact transport; replacing binary fails', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dispatch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'owned'); fs.writeFileSync(file, 'fixture', { mode: 0o700 });
  const stat = fs.statSync(file), dispatch = new ExecutorDispatch();
  const lease = { bot: { id: 'a' }, binding: { executorId: 'agent:kimi', generation: 4 },
    signal: new AbortController().signal, guard() {}, prepared: { kind: 'native', agent: { id: 'kimi', model: '' }, transport: 'acp',
      executableIdentity: { path: file, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } } };
  assert.throws(() => dispatch.native({ botId: 'a' }), { code: 'EXECUTOR_LEASE_REQUIRED' });
  dispatch.withLease(lease, () => {
    const opts = { botId: 'a', spec: { id: 'kimi' }, transport: 'acp', sessionKey: 'desktop:a' };
    const prepared = dispatch.native(opts);
    assert.equal(prepared.bin, file); assert.equal(prepared.sessionKey, 'desktop:a:executor:agent:kimi:4');
    assert.equal(dispatch.current('b'), null);
    assert.throws(() => dispatch.native({ ...opts, transport: 'cli' }), { code: 'EXECUTOR_BINDING_CHANGED' });
    fs.appendFileSync(file, 'replacement');
    assert.throws(prepared.beforeExecute, { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
  });
});
test('API dispatch cannot invoke another framework and uses the revocable service signal', () => {
  const dispatch = new ExecutorDispatch(), controller = new AbortController(); let valid = true;
  const lease = { bot: { id: 'a' }, binding: { executorId: 'pi' }, prepared: { kind: 'api' }, signal: controller.signal,
    guard() { if (!valid) throw Object.assign(new Error('revoked'), { code: 'REVOKED' }); } };
  dispatch.withLease(lease, () => {
    let forwarded;
    const options = dispatch.api({ botId: 'a', beforeModel(input) { forwarded = input; } }, 'pi'); assert.equal(options.signal, controller.signal);
    const input = { messages: [{ role: 'user', content: 'hello' }], signal: controller.signal };
    options.beforeModel(input); assert.equal(forwarded, input);
    assert.throws(() => dispatch.api({ botId: 'a' }, 'dsh'), { code: 'EXECUTOR_BINDING_CHANGED' });
    valid = false; assert.throws(options.beforeModel, { code: 'REVOKED' });
  });
});
test('host-owned terminal text survives stale renderer and cannot be changed by message id', () => {
  const message = { id: 'result1', kind: 'executor-result', text: 'authoritative' };
  const current = { bots: [{ id: 'a', messages: [message] }] };
  const stale = mergeTaskResults({ bots: [{ id: 'a', messages: [] }] }, current);
  assert.deepEqual(stale.bots[0].messages, [message]);
  const tamper = mergeTaskResults({ bots: [{ id: 'a', messages: [{ ...message, text: 'changed' }] }] }, current);
  assert.equal(tamper.bots[0].messages[0].text, 'authoritative');
});
test('runtime reset and closeAll propagate failed physical cleanup instead of claiming drained', async () => {
  for (const method of ['reset', 'closeAll']) {
    const runtime = new AgentRuntime();
    const controller = new AbortController();
    const promise = new Promise((resolve, reject) => controller.signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('process did not exit'), { code: 'AGENT_CLEANUP_FAILED' })), { once: true }));
    promise.catch(() => {});
    runtime.operations.add({ key: 'desktop:a', controller, promise });
    await assert.rejects(runtime[method]('desktop:a'), { code: 'AGENT_CLEANUP_FAILED' });
  }
});

test('API completion boundary accepts shared-policy done and host-confirmed task-complete without losing metadata', () => {
  for (const stop of ['done', 'task-complete']) {
    const result = Object.freeze({ stop, text: '  deliverable\n', calls: [], engine: 'dsh', usage: { tokens: 4 } });
    const validated = validateApiExecutorResult(result);
    assert.equal(validated.text, 'deliverable'); assert.equal(validated.stop, stop); assert.equal(validated.engine, 'dsh');
    assert.deepEqual(validated.usage, { tokens: 4 }); assert.equal(result.text, '  deliverable\n');
  }
  const recovered = { stop: 'done', text: 'Final answer after handled failure', calls: [{ name: 'settings_get', ok: false }, { name: 'files_read', ok: true }] };
  assert.deepEqual(validateApiExecutorResult(recovered), recovered);
});

test('API completion boundary refuses actual incomplete policy stops and private provider stop enums', () => {
  for (const stop of ['max-steps', 'too-many-calls', 'loop', 'tool-timeout', 'too-many-errors', 'aborted', 'canceled', 'cancelled', 'error', 'stop', 'final', 'complete', 'toolUse', undefined]) {
    assert.throws(() => validateApiExecutorResult({ stop, text: 'A convincing but unfinished plan', calls: [] }), { code: 'API_TASK_INCOMPLETE' });
  }
  for (const result of [undefined, null, [], {}, { stop: 'done', text: '', calls: [] },
    { stop: 'done', text: ' \n ', calls: [] }, { stop: 'done', text: 'text' }, { stop: 'done', text: 'text', calls: {} }]) {
    assert.throws(() => validateApiExecutorResult(result), { code: 'API_TASK_INCOMPLETE' });
  }
});

test('explicit task modes reuse delegation completion and tool restrictions exactly', () => {
  const results = [
    { stop: 'done', calls: [], text: ' result ' },
    { stop: 'task-complete', calls: [], text: 'screen result' },
    { stop: 'done', calls: [{ name: 'settings_get' }], text: 'settings result' },
    { stop: 'task-complete', calls: [{ name: 'browser_click' }], text: 'browser result' },
    { stop: 'task-complete', calls: [{ name: 'desktop_launch' }], text: 'desktop result' },
    { stop: 'max-steps', calls: [], text: 'unfinished' }
  ];
  for (const mode of ['text', 'browser', 'desktop', 'unrecognized']) for (const result of results) {
    let expected, error;
    try { expected = validateApiResult(result, mode); } catch (caught) { error = caught; }
    if (error) assert.throws(() => validateApiExecutorResult(result, mode), { code: error.code });
    else assert.deepEqual(validateApiExecutorResult(result, mode), expected);
  }
});

test('real shared tool policy result is accepted only when its public stop confirms completion', () => {
  const callModel = () => { throw new Error('This result-validation fixture must not invoke a model'); };
  const complete = createToolPolicy({ messages: [], allowedTools: [], maxSteps: 1, callModel });
  complete.acceptReply({ content: 'A completed text answer', tool_calls: [] });
  assert.equal(validateApiExecutorResult(complete.finish()).stop, 'done');
  const unfinished = createToolPolicy({ messages: [], allowedTools: [], maxSteps: 1, callModel });
  unfinished.acceptReply({ content: 'A partial plan', tool_calls: [{ id: 'unexecuted', function: { name: 'unused', arguments: '{}' } }] });
  unfinished.finishBatch();
  const result = unfinished.finish(); assert.equal(result.stop, 'max-steps');
  assert.throws(() => validateApiExecutorResult(result), { code: 'API_TASK_INCOMPLETE' });
});

test('incomplete raw API result becomes durable unknown before the unified service can save completed', async () => {
  for (const stop of ['max-steps', 'aborted', 'error']) {
    let state = { bots: [{ id: 'a', agent: null, harness: 'dsh', model: 'fixture-model', permissionRevision: 0, settingsRevision: 0 }] };
    const service = new ExecutorService({
      catalog: { bindingForBot: bot => ({ executorId: bot.harness, model: bot.model }),
        preflight: async request => ({ id: request.executorId, kind: 'api', model: request.model }) },
      getState: () => state, commitState: next => { state = structuredClone(next); return { ok: true }; },
      authorize: () => true, checkpoint: async () => ({ sha256: 'owned-files' }),
      execute: async () => validateApiExecutorResult({ stop, text: 'Unfinished draft', calls: [] })
    });
    await assert.rejects(service.run({ botId: 'a', runId: 'fixture-' + stop }), { code: 'API_TASK_INCOMPLETE' });
    assert.equal(state.bots[0].executorState.status, 'unknown'); assert.equal(state.bots[0].executorState.reason, 'API_TASK_INCOMPLETE');
    assert.equal(state.bots[0].executorState.receipt, undefined);
    await assert.rejects(service.run({ botId: 'a' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  }
});

test('API lease composes local browser timeout and unified stop without dropping either signal', async () => {
  const dispatch = new ExecutorDispatch(), leaseStop = new AbortController(), localStop = new AbortController();
  const lease = {bot:{id:'a'},binding:{executorId:'dsh'},prepared:{kind:'api'},signal:leaseStop.signal,guard() {}};
  await dispatch.withLease(lease, async () => {
    const opts = dispatch.api({botId:'a',signal:localStop.signal},'dsh');
    assert.equal(opts.signal.aborted,false); localStop.abort();
    assert.equal(opts.signal.aborted,true); assert.throws(()=>opts.beforeModel(),{code:'ABORTED'});
    const other = dispatch.api({botId:'a',signal:new AbortController().signal},'dsh');
    assert.equal(other.signal.aborted,false); leaseStop.abort(); assert.equal(other.signal.aborted,true);
  });
});

test('AG-UI dispatch binds resolved connection to the lease and combines local cancellation', async () => {
  const dispatch = new ExecutorDispatch(), controller = new AbortController(), local = new AbortController();
  let guarded = 0;
  const connection = { id: '0123456789abcdef', revision: 3, endpoint: 'https://private.invalid', token: 'secret' };
  const lease = { bot: { id: 'a' }, signal: controller.signal, guard: () => { guarded++; }, trackDependency: promise => promise,
    prepared: { id: 'agui:' + connection.id, kind: 'agui', connection: { id: connection.id, revision: 3 } },
    binding: { executorId: 'agui:' + connection.id, transport: 'agui', connectionId: connection.id, connectionRevision: 3 } };
  assert.throws(() => dispatch.agui({ botId: 'a', connection }), { code: 'EXECUTOR_LEASE_REQUIRED' });
  dispatch.withLease(lease, () => {
    assert.throws(() => dispatch.agui({ botId: 'a', connection: { ...connection, revision: 2 } }), { code: 'EXECUTOR_BINDING_CHANGED' });
    const options = dispatch.agui({ botId: 'a', connection, signal: local.signal });
    options.guard(); assert.ok(guarded > 1); assert.equal(options.trackDependency, lease.trackDependency);
    local.abort(); assert.equal(options.signal.aborted, true);
  });
});
