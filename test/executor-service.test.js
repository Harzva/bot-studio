'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}) {
  let state = { activeId: 'a', marker: 'preserve', bots: ['a', 'b'].map(id => ({ id, name: id, model: 'api-model', harness: 'dsh', agent: null,
    permissionRevision: 0, settingsRevision: 0, toolsEnabled: false, executionLocation: 'local', messages: [{ text: 'KEEP-' + id }], memory: { profile: id } })) };
  let commits = 0, authorize = () => true, checkpoint = async bot => ({ schema: 'files/1', botId: bot.id, sha256: 'current', entries: 0 }), busy = false;
  const prepared = request => request.executorId.startsWith('agent:') ? { id: request.executorId, kind: 'native', transport: request.transport || 'cli',
    agent: { id: request.executorId.slice(6), name: 'Native', transport: request.transport || 'cli', model: request.model || '' }, harness: '', model: request.executorId.slice(6) }
    : { id: request.executorId, kind: 'api', transport: null, harness: request.executorId, agent: null, model: request.model || 'api-model' };
  const config = { catalog: { bindingForBot: bot => ({ executorId: bot.agent?.id ? 'agent:' + bot.agent.id : bot.harness || 'dsh',
    model: bot.agent?.model || bot.model, transport: bot.agent?.transport }), preflight: async request => prepared(request) },
    getState: () => state, commitState: next => { state = structuredClone(next); commits++; return { ok: true }; },
    authorize: (...args) => authorize(...args), checkpoint: bot => checkpoint(bot), isBusy: () => busy,
    execute: async () => ({ text: 'done', stop: 'done' }), ...overrides };
  const service = new ExecutorService(config);
  return { service, config, prepared, state: () => state, bot: id => state.bots.find(b => b.id === id),
    set: value => { state = value; }, mutate: fn => fn(state), commits: () => commits,
    allow: value => { authorize = value; }, snapshot: value => { checkpoint = value; }, busy: value => { busy = value; } };
}
const request = (extra = {}) => ({ botId: 'a', executorId: 'dsh', model: 'new-model', expectedRevision: 0, requestId: 'switch-1', ...extra });

test('unknown review runs the trusted host review after checkpoint and refuses its failure or changed authority', async () => {
  for (const scenario of ['ok', 'failure', 'authority', 'busy']) {
    const order = [];
    const x = fixture({ closeSessions: async () => { order.push('drain'); },
      checkpoint: async () => { order.push('checkpoint'); return { sha256: 'reviewed' }; },
      reviewOutcome: async (botId, review, { guard, signal }) => {
        order.push('review'); assert.equal(botId, 'a'); assert.equal(review.runId, 'interrupted');
        assert.equal(signal.aborted, false); guard();
        if (scenario === 'failure') throw Object.assign(new Error('still blocked'), { code: 'DESKTOP_REVIEW_PENDING' });
        if (scenario === 'authority') x.mutate(state => { state.bots[0].permissionRevision++; });
        if (scenario === 'busy') x.busy(true);
      } });
    x.mutate(state => { state.bots[0].executorState = { status: 'unknown', runId: 'interrupted' }; });
    const review = x.service.resolveUnknown({ botId: 'a', expectedRevision: 0, runId: 'interrupted', confirmed: true, note: 'Reviewed interruption' });
    if (scenario === 'ok') assert.equal((await review).state.status, 'idle');
    else {
      await assert.rejects(review, { code: { failure: 'DESKTOP_REVIEW_PENDING', authority: 'EXECUTOR_AUTHORITY_CHANGED', busy: 'EXECUTOR_BUSY' }[scenario] });
      assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.service.binding('a').revision, 0);
    }
    assert.deepEqual(order, ['drain', 'checkpoint', 'review']);
  }
});

test('same-executor model update commits checkpoint while preserving Bot identity and private data', async () => {
  const x = fixture(), old = structuredClone(x.state()), out = await x.service.switch(request());
  assert.equal(out.busy, false, 'switch response is produced after its per-Bot claim releases');
  assert.equal(out.binding.executorId, 'dsh'); assert.equal(out.binding.revision, 1); assert.equal(out.binding.generation, 0);
  assert.equal(x.bot('a').agent, null); assert.equal(x.bot('a').model, 'new-model'); assert.equal(x.bot('a').harness, 'dsh');
  assert.deepEqual(x.bot('a').memory, old.bots[0].memory); assert.deepEqual(x.bot('a').messages, old.bots[0].messages);
  assert.deepEqual(x.bot('b'), old.bots[1]); assert.equal(x.state().marker, 'preserve'); assert.equal(x.commits(), 1);
  assert.equal((await x.service.switch(request())).duplicate, true); assert.equal(x.commits(), 1);
  await assert.rejects(x.service.switch(request({ model: 'other' })), { code: 'EXECUTOR_REQUEST_CONFLICT' });
  await assert.rejects(x.service.switch(request({ executorId: 'pi' })), { code: 'EXECUTOR_FIXED_BINDING' });
  await assert.rejects(x.service.switch(request({ expectedRevision: 0, requestId: 'new' })), { code: 'EXECUTOR_STALE_REVISION' });
});

test('explicit API source plus model commits together, while a changing source or busy Bot never commits', async () => {
  let stale = false, validated = 0;
  const x = fixture({ prepareApiSource: async ({ bot, providerId, model }) => {
    assert.equal(bot.providerId, 'deepseek');
    assert.equal(providerId, 'magpie_a1b2c3d4e5f67890');
    assert.equal(model, 'new-model');
    validated++;
    return () => { if (stale) throw Object.assign(new Error('credentials changed'), { code: 'EXECUTOR_MODELS_CHANGED' }); };
  } });
  x.mutate(state => { state.bots[0].providerId = 'deepseek'; });
  const before = structuredClone(x.state());
  const selection = request({ providerId: 'magpie_a1b2c3d4e5f67890' });
  x.busy(true);
  await assert.rejects(x.service.switch(selection), { code: 'EXECUTOR_BUSY' });
  assert.equal(validated, 0);
  x.busy(false);
  x.snapshot(async () => { stale = true; return { sha256: 'test' }; });
  await assert.rejects(x.service.switch(selection), { code: 'EXECUTOR_MODELS_CHANGED' });
  assert.equal(x.commits(), 0);
  assert.deepEqual(x.state(), before);
  assert.equal(x.service.faults.size, 0);
  x.snapshot(async () => ({ sha256: 'test' }));
  stale = false;
  const result = await x.service.switch(selection);
  assert.equal(x.commits(), 1);
  assert.equal(x.bot('a').providerId, selection.providerId);
  assert.equal(x.bot('a').model, selection.model);
  assert.equal(result.binding.executorId, 'dsh');
  assert.equal(result.binding.generation, 0);
  assert.deepEqual(x.bot('a').messages, before.bots[0].messages);
  assert.deepEqual(x.bot('b'), before.bots[1]);
});

test('per-Bot lock covers asynchronous preflight; other Bots remain independent and latest owner data is preserved', async () => {
  const pending = deferred(), x = fixture(); x.config.catalog.preflight = async req => { if (req.model === 'new-model') await pending.promise; return x.prepared(req); };
  const a = x.service.switch(request());
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_BUSY' });
  await assert.rejects(x.service.switch(request({ requestId: 'second' })), { code: 'EXECUTOR_BUSY' });
  await x.service.run({ botId: 'b' }); x.mutate(state => { state.marker = 'fresh'; state.bots[0].messages.push({ text: 'human edit' }); });
  pending.resolve(); await a;
  assert.equal(x.state().marker, 'fresh'); assert.equal(x.bot('a').messages.at(-1).text, 'human edit'); assert.equal(x.service.binding('b').revision, 1);
});

test('permission revocation during preflight refuses effect and leaves binding intact', async () => {
  const wait = deferred(), x = fixture(); x.config.catalog.preflight = async req => { await wait.promise; return x.prepared(req); };
  const work = x.service.switch(request()); x.mutate(s => { s.bots[0].permissionRevision++; }); wait.resolve();
  await assert.rejects(work, { code: 'EXECUTOR_AUTHORITY_CHANGED' }); assert.equal(x.bot('a').agent, null); assert.equal(x.commits(), 0);
});

test('default authorization denies, asynchronous authorization cannot grant, and denied execution never dispatches', async () => {
  const x = fixture(), absent = new ExecutorService({ ...x.config, authorize: undefined });
  await assert.rejects(absent.run({ botId: 'a' }), { code: 'EXECUTOR_DENIED' });
  x.allow(async () => true); await assert.rejects(x.service.switch(request()), { code: 'EXECUTOR_HOST_REQUIRED' });
  x.allow(() => false); await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_DENIED' }); assert.equal(x.commits(), 0);
});

test('pending durable run is saved before dispatch; successful receipt and newest files commit once after execution', async () => {
  const x = fixture(); let scans = 0; x.snapshot(async bot => ({ botId: bot.id, sha256: 'files-' + ++scans }));
  const result = await x.service.run({ botId: 'a', runId: 'run-1' }, async ({ bot, guard, binding }) => {
    assert.equal(x.bot('a').executorState.status, 'running'); assert.equal(bot.executorState.runId, 'run-1'); assert.equal(binding.revision, 0); guard();
    return { text: 'complete', stop: 'final' };
  });
  assert.equal(result.text, 'complete'); assert.equal(result.executorReceipt.runId, 'run-1'); assert.equal(x.bot('a').executorState.status, 'idle');
  assert.equal(result.executorReceipt.output.bytes, 8); assert.match(result.executorReceipt.output.sha256, /^[a-f0-9]{64}$/);
  assert.equal(x.bot('a').executorState.checkpoint.sha256, 'files-2'); assert.equal(x.service.binding('a').revision, 1); assert.equal(x.commits(), 2);
});

test('execute errors retain unknown outcome across restart and never retry automatically', async () => {
  const x = fixture(); let calls = 0;
  await assert.rejects(x.service.run({ botId: 'a', runId: 'failed' }, async () => { calls++; throw Error('possibly executed'); }));
  assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').executorState.effectMayHaveStarted, true);
  const restarted = new ExecutorService(x.config);
  await assert.rejects(restarted.run({ botId: 'a' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  await assert.rejects(restarted.switch(request()), { code: 'EXECUTOR_OUTCOME_UNKNOWN' }); assert.equal(calls, 1);
});

test('crash running state is unknown immediately, recovery persists it without launching work', async () => {
  const x = fixture(); x.mutate(s => { s.bots[0].executorState = { status: 'running', runId: 'crashed', checkpoint: { sha256: 'old' } }; });
  assert.equal(x.service.inspect('a').state.status, 'unknown');
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  await x.service.recover(); assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').executorState.reason, 'EXECUTOR_RESTART_INTERRUPTED');
});

test('stop aborts promptly but waits for actual executor settlement and blocks switching throughout drain', async () => {
  const drain = deferred(), entered = deferred(), x = fixture(); let aborted = false;
  const running = x.service.run({ botId: 'a', runId: 'cancel-run' }, async ({ signal }) => {
    signal.addEventListener('abort', () => { aborted = true; }); entered.resolve(); await drain.promise; return { text: 'late result' };
  });
  running.catch(() => {}); await entered.promise; let stopped = false;
  const stop = x.service.stop('a').then(value => { stopped = true; return value; });
  await tick(); assert.equal(aborted, true); assert.equal(stopped, false);
  await assert.rejects(x.service.switch(request()), { code: 'EXECUTOR_BUSY' });
  drain.resolve(); await assert.rejects(running, { code: 'ABORTED' }); const outcome = await stop;
  assert.equal(outcome.state.status, 'unknown'); assert.equal(stopped, true);
});

test('cleanup failure propagates through stop and remains unknown', async () => {
  const entered = deferred(), done = deferred(), x = fixture();
  const running = x.service.run({ botId: 'a' }, async () => { entered.resolve(); await done.promise; throw Object.assign(Error('not drained'), { code: 'AGENT_CLEANUP_FAILED' }); });
  running.catch(() => {}); await entered.promise; const stopping = x.service.stop('a'); done.resolve();
  await assert.rejects(stopping, { code: 'AGENT_CLEANUP_FAILED' }); assert.equal(x.service.inspect('a').state.status, 'unknown');
});

test('permission changes during execution discard late success and retain unknown effects', async () => {
  const x = fixture(); await assert.rejects(x.service.run({ botId: 'a' }, async () => {
    x.mutate(s => { s.bots[0].settingsRevision++; }); return { text: 'late' };
  }), { code: 'EXECUTOR_AUTHORITY_CHANGED' }); assert.equal(x.bot('a').executorState.status, 'unknown');
});

test('explicit unknown resolution requires authorization, exact run/revision and drain; it records note and fresh file checkpoint', async () => {
  const drain = deferred(), x = fixture({ closeSessions: async () => drain.promise });
  x.mutate(s => { s.bots[0].executorState = { status: 'unknown', runId: 'old-run' }; });
  const req = { botId: 'a', expectedRevision: 0, runId: 'old-run', note: 'Reviewed native receipt and disk files', confirmed: true };
  await assert.rejects(x.service.resolveUnknown({ ...req, confirmed: false }), { code: 'EXECUTOR_RESOLUTION_REQUIRED' });
  x.allow(action => action !== 'resolve'); await assert.rejects(x.service.resolveUnknown(req), { code: 'EXECUTOR_DENIED' });
  x.allow(() => true); const resolving = x.service.resolveUnknown(req);
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'EXECUTOR_BUSY' }); drain.resolve(); assert.equal((await resolving).busy, false, 'review response is idle after releasing its claim');
  assert.equal(x.bot('a').executorState.status, 'idle'); assert.equal(x.bot('a').executorState.resolution.note, req.note);
  assert.equal(x.bot('a').executorState.checkpoint.sha256, 'current'); assert.equal(x.service.binding('a').revision, 1);
});

test('failed commit latches uncertain storage even when save mutated state before rejecting', async () => {
  const x = fixture(), uncertain = new ExecutorService({ ...x.config, commitState: next => { x.set(next); return { ok: false }; } });
  await assert.rejects(uncertain.switch(request()), { code: 'EXECUTOR_COMMIT_UNKNOWN' });
  assert.equal(uncertain.inspect('a').fault, 'EXECUTOR_COMMIT_UNKNOWN');
  await assert.rejects(uncertain.run({ botId: 'a' }), { code: 'EXECUTOR_COMMIT_UNKNOWN' });
  await assert.rejects(uncertain.switch(request({ requestId: 'retry', expectedRevision: 1 })), { code: 'EXECUTOR_COMMIT_UNKNOWN' });
});

test('completion commit failure leaves unknown rather than pretending completed or restoring old files', async () => {
  const x = fixture(); let count = 0;
  const service = new ExecutorService({ ...x.config, commitState: next => { count++; if (count === 2) return { ok: false }; x.set(next); return { ok: true }; } });
  await assert.rejects(service.run({ botId: 'a' }), { code: 'EXECUTOR_COMMIT_UNKNOWN' });
  assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(service.inspect('a').fault, 'EXECUTOR_COMMIT_UNKNOWN');
});

test('snapshot failure before dispatch has no effects; post-dispatch snapshot failure is unknown', async () => {
  const x = fixture(); let calls = 0; x.snapshot(async () => { throw Error('scan failed'); });
  await assert.rejects(x.service.run({ botId: 'a' }, async () => { calls++; return {}; }));
  assert.equal(calls, 0); assert.equal(x.commits(), 0);
  let scans = 0; x.snapshot(async () => { if (++scans === 2) throw Error('post scan'); return { sha256: 'ok' }; });
  await assert.rejects(x.service.run({ botId: 'a' }, async () => { calls++; return {}; }));
  assert.equal(calls, 1); assert.equal(x.bot('a').executorState.status, 'unknown');
});

test('same-executor model update keeps the bound workspace while draining the previous session', async () => {
  const x = fixture(); x.mutate(s => { s.bots[0].workspaceBinding = { workspaceId: 'old' }; });
  const close = deferred(); let reached = false, projected = false;
  const service = new ExecutorService({ ...x.config, closeSessions: async () => { reached = true; await close.promise; },
    projectBinding: bot => { projected = true; delete bot.workspaceBinding; return bot; } });
  const work = service.switch(request()); await tick(); assert.equal(reached, true); assert.ok(x.bot('a').workspaceBinding);
  close.resolve(); await work; assert.deepEqual(x.bot('a').workspaceBinding, { workspaceId: 'old' });
  assert.equal(projected, false); assert.equal(x.bot('a').permissionRevision, 0);
});

test('ordinary owner file edits are adopted into fresh boundaries without pretending workspace is frozen', async () => {
  const x = fixture(); x.mutate(s => { s.bots[0].executorState = { status: 'idle', checkpoint: { files: [{ name: 'old' }], sha256: 'old' } }; });
  await x.service.run({ botId: 'a' }); assert.equal(x.bot('a').executorState.checkpoint.sha256, 'current');
});

test('failed session drain keeps old binding but durably blocks subsequent execution and switch receipt replay', async () => {
  const x = fixture(); await x.service.switch(request());
  const service = new ExecutorService({ ...x.config, closeSessions: async () => { throw Object.assign(Error('still alive'), { code: 'AGENT_CLEANUP_FAILED' }); } });
  await assert.rejects(service.switch(request({ model: 'newer', expectedRevision: 1, requestId: 'next' })), { code: 'AGENT_CLEANUP_FAILED' });
  assert.equal(x.bot('a').harness, 'dsh'); assert.equal(service.inspect('a').state.status, 'unknown');
  await assert.rejects(service.switch(request()), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  await assert.rejects(new ExecutorService(x.config).run({ botId: 'a' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
});

test('real shared catalog derives legacy API binding and dispatches exact normalized profile', async () => {
  const { ExecutorCatalog } = require('../src/executor-catalog'), x = fixture();
  const service = new ExecutorService({ ...x.config, catalog: new ExecutorCatalog() });
  const out = await service.run({ botId: 'a' }, async ({ prepared, binding }) => {
    assert.equal(prepared.kind, 'api'); assert.equal(binding.executorId, 'dsh'); assert.equal(prepared.model, 'api-model'); return { text: 'ok' };
  });
  assert.equal(out.executorReceipt.executorId, 'dsh');
});

test('undefined result cannot create a confirmed completion receipt', async () => {
  const x = fixture();
  await assert.rejects(x.service.run({ botId: 'a', runId: 'undefined-result' }, async () => undefined), { code: 'EXECUTOR_RESULT_UNCONFIRMED' });
  assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').executorState.receipt, undefined);
});

test('unknown cannot be resolved until physical cleanup succeeds, preserving the original unknown run', async () => {
  const x = fixture(); x.mutate(s => { s.bots[0].executorState = { status: 'unknown', runId: 'old-run' }; });
  const service = new ExecutorService({ ...x.config, closeSessions: async () => { throw Object.assign(Error('still active'), { code: 'AGENT_CLEANUP_FAILED' }); } });
  await assert.rejects(service.resolveUnknown({ botId: 'a', expectedRevision: 0, runId: 'old-run', note: 'Checked files', confirmed: true }), { code: 'AGENT_CLEANUP_FAILED' });
  assert.equal(x.bot('a').executorState.runId, 'old-run'); assert.equal(x.bot('a').executorState.status, 'unknown');
  await assert.rejects(service.run({ botId: 'a' }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
});

test('trusted settings receipt may finalize changed settings while further tool guards stay closed', async () => {
  const x = fixture(); let settled = 0; x.allow(action => { if (action === 'settle') settled++; return true; });
  const result = await x.service.run({ botId: 'a' }, async ({ acknowledgeAuthorityChange, guard }) => {
    x.mutate(s => { s.bots[0].settingsRevision = 1; s.bots[0].name = 'Updated'; });
    assert.equal(acknowledgeAuthorityChange(current => ({ kind: 'settings-committed', settingsRevision: current.settingsRevision, receipt: 'Saved v1' })), true);
    assert.throws(guard, { code: 'EXECUTOR_COMPLETION_ONLY' }); return { text: 'Saved v1' };
  });
  assert.equal(x.bot('a').executorState.status, 'idle'); assert.equal(x.bot('a').name, 'Updated'); assert.ok(settled >= 2);
  assert.equal(result.executorReceipt.authorityChange.kind, 'settings-committed'); assert.match(result.executorReceipt.authorityChange.sha256, /^[a-f0-9]{64}$/);
});

test('settings completion hook cannot adopt security or executor changes, unverified receipts or asynchronous proofs', async () => {
  for (const changed of ['permissionRevision', 'toolsEnabled', 'containerEnabled', 'providerId', 'model', 'harness', 'agent', 'executionLocation', 'nodeHostId', 'workspaceBinding']) {
    const x = fixture();
    await assert.rejects(x.service.run({ botId: 'a' }, async ({ acknowledgeAuthorityChange }) => {
      x.mutate(s => { s.bots[0].settingsRevision = 1; s.bots[0][changed] = changed === 'permissionRevision' ? 1 : changed; });
      acknowledgeAuthorityChange(() => ({ kind: 'settings-committed', settingsRevision: 1, receipt: 'Forged unsafe adoption' })); return {};
    }), { code: 'EXECUTOR_AUTHORITY_CHANGED' }); assert.equal(x.bot('a').executorState.status, 'unknown');
  }
  const x = fixture();
  await assert.rejects(x.service.run({ botId: 'a' }, async ({ acknowledgeAuthorityChange }) => {
    x.mutate(s => { s.bots[0].settingsRevision = 1; }); acknowledgeAuthorityChange(async () => true); return {};
  }), { code: 'EXECUTOR_HOST_REQUIRED' });
});

test('completion-only adoption still fails on subsequent settings changes or host refusal', async () => {
  const x = fixture();
  await assert.rejects(x.service.run({ botId: 'a' }, async ({ acknowledgeAuthorityChange }) => {
    x.mutate(s => { s.bots[0].settingsRevision = 1; });
    acknowledgeAuthorityChange(() => ({ kind: 'settings-committed', settingsRevision: 1, receipt: 'Saved' }));
    x.mutate(s => { s.bots[0].settingsRevision = 2; }); return {};
  }), { code: 'EXECUTOR_AUTHORITY_CHANGED' });
  const denied = fixture(); denied.allow(action => action !== 'settle');
  await assert.rejects(denied.service.run({ botId: 'a' }, async ({ acknowledgeAuthorityChange }) => {
    denied.mutate(s => { s.bots[0].settingsRevision = 1; });
    acknowledgeAuthorityChange(() => ({ kind: 'settings-committed', settingsRevision: 1, receipt: 'Saved' })); return {};
  }), { code: 'EXECUTOR_DENIED' });
});

function aguiFixture(projectCompletion) {
  const { ExecutorCatalog } = require('../src/executor-catalog');
  let connection = { id: '0123456789abcdef', revision: 1, enabled: true, name: 'External' };
  const catalog = new ExecutorCatalog({ listAguiConnections: () => [connection], resolveAguiConnection: () => connection });
  const x = fixture({ catalog, projectCompletion });
  x.mutate(state => Object.assign(state.bots[0], { harness: 'agui:' + connection.id, model: '', agent: null,
    executorBinding: { schema: 1, executorId: 'agui:' + connection.id, transport: 'agui', model: '',
      connectionId: connection.id, connectionRevision: connection.revision, revision: 0, generation: 0 }, executorState: { status: 'idle' } }));
  return { ...x, connection: change => { connection = { ...connection, ...change }; },
    bind: async () => x.service.binding('a') };
}

test('AG-UI revision guards reject changed connections and switching away', async () => {
  const x = aguiFixture();
  await x.bind();
  assert.deepEqual(x.service.binding('a'), { schema: 1, executorId: 'agui:0123456789abcdef', transport: 'agui', model: '', connectionId: '0123456789abcdef', connectionRevision: 1, revision: 0, generation: 0 });
  assert.equal(x.bot('a').agent, null);
  x.connection({ revision: 2 });
  await assert.rejects(x.service.run({ botId: 'a' }), { code: 'AGUI_CONNECTION_CHANGED' });
  assert.equal(x.bot('a').executorState.status, 'idle');
  await assert.rejects(x.service.switch(request({ executorId: 'agui:0123456789abcdef', model: '', expectedRevision: 0, requestId: 'rebind' })), { code: 'EXECUTOR_FIXED_BINDING' });
  assert.equal(x.service.binding('a').connectionRevision, 1); assert.equal(x.service.binding('a').generation, 0);
  x.connection({ enabled: false });
  await assert.rejects(x.service.switch(request({ executorId: 'pi', model: 'm', expectedRevision: 0, requestId: 'away' })), { code: 'EXECUTOR_FIXED_BINDING' });
  assert.equal(x.service.binding('a').executorId, 'agui:0123456789abcdef');
});

test('AG-UI late success after connection mutation stays unknown and never projects history', async () => {
  let projections = 0;
  const x = aguiFixture(bot => { projections++; return { ...bot, aguiConversation: ['success'] }; });
  await x.bind();
  await assert.rejects(x.service.run({ botId: 'a' }, async () => {
    x.connection({ enabled: false }); return { text: 'late' };
  }), { code: 'AGUI_CONNECTION_UNAVAILABLE' });
  assert.equal(projections, 0); assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').aguiConversation, undefined);
});

test('completion projection shares the successful receipt commit and fails closed on unsafe or asynchronous hooks', async () => {
  for (const scenario of ['ok', 'id', 'authority', 'async', 'throw']) {
    const x = aguiFixture((bot, result, receipt) => {
      assert.equal(receipt.runId, 'chat-run'); assert.equal(result.text, 'answer');
      if (scenario === 'async') return Promise.resolve(bot);
      if (scenario === 'throw') throw new Error('projection failed');
      return { ...bot, ...(scenario === 'id' ? { id: 'other' } : {}), ...(scenario === 'authority' ? { toolsEnabled: true } : {}), aguiConversation: [{ text: result.text, runId: receipt.runId }] };
    });
    await x.bind();
    const before = x.commits(), work = x.service.run({ botId: 'a', runId: 'chat-run' }, async () => ({ text: 'answer' }));
    if (scenario === 'ok') {
      await work; assert.equal(x.commits() - before, 2); // running then receipt+history
      assert.equal(x.bot('a').aguiConversation[0].runId, x.bot('a').executorState.receipt.runId);
    } else {
      await assert.rejects(work); assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').aguiConversation, undefined);
    }
  }
});

test('local AG-UI stop rejects a late transport result without claiming producer cancellation or history', async () => {
  let projections = 0;
  const x = aguiFixture(bot => { projections++; return { ...bot, aguiConversation: ['wrong'] }; });
  await x.bind();
  const started = deferred(), release = deferred();
  const work = x.service.run({ botId: 'a', runId: 'stopped-agui' }, async () => { started.resolve(); await release.promise; return { text: 'late result' }; });
  await started.promise;
  const stopping = x.service.stop('a'); release.resolve();
  await assert.rejects(work, { code: 'ABORTED' }); await stopping;
  assert.equal(projections, 0); assert.equal(x.bot('a').executorState.status, 'unknown'); assert.equal(x.bot('a').aguiConversation, undefined);
});

test('AG-UI persisted binding cannot carry endpoint or credential fields', async () => {
  const x = aguiFixture(); await x.bind();
  for (const field of ['endpoint', 'token']) {
    x.mutate(state => { state.bots[0].executorBinding[field] = 'private'; });
    assert.throws(() => x.service.inspect('a'), { code: 'EXECUTOR_BINDING_INVALID' });
    x.mutate(state => { delete state.bots[0].executorBinding[field]; });
  }
});

test('未知结果拒绝新任务时报人话原因：含 Bot 名、纪律与下一步动作', async () => {
  const x = fixture();
  x.mutate(state => { state.bots[0].executorState = { status: 'unknown', runId: 'lost' }; });
  await assert.rejects(x.service.run(request()), error => {
    assert.equal(error.code, 'EXECUTOR_OUTCOME_UNKNOWN');
    assert.match(error.message, /Bot「a」/);
    assert.match(error.message, /上一轮执行结果未知/);
    assert.match(error.message, /避免重复执行/);
    assert.match(error.message, /核查上一轮.*核对记录.*记录核对结果/);
    assert.doesNotMatch(error.message, /恢复凭据/);
    return true;
  });
  await assert.rejects(x.service.switch(request()), error => {
    assert.equal(error.code, 'EXECUTOR_OUTCOME_UNKNOWN');
    assert.match(error.message, /不会自动重发/);
    assert.match(error.message, /核查原任务的实际结果/);
    return true;
  });
});

test('未显式携带原因的拒绝码按对照表给出人话，错误码保持不变', async () => {
  const x = fixture();
  x.allow(() => false);
  await assert.rejects(x.service.switch(request()), error => {
    assert.equal(error.code, 'EXECUTOR_DENIED');
    assert.equal(error.message, '执行被权限策略拒绝：该操作超出此 Bot 的授权范围。可在设置中核对 Bot 权限后重试。');
    return true;
  });
});

test('reconcileVerifiedNotSent unlocks only verified pre-write zero-call unknown state and rejects unverified fixtures', async () => {
  const validDispatch = {
    schema: 1,
    attemptId: 'dispatch_run1:1',
    state: 'not-sent',
    boundary: 'before-business-write',
    evidenceRef: 'fixture:pre-write',
    notSentEvidence: { trusted: true, boundary: 'before-business-write' },
    modelCalls: 0,
    toolCalls: 0,
    pluginCalls: 0
  };

  // Positive case: verified pre-write unknown unlocks cleanly
  {
    const x = fixture();
    x.mutate(state => {
      state.bots[0].executorState = { status: 'unknown', runId: 'run_ok_0', dispatch: structuredClone(validDispatch) };
    });
    const ok = await x.service.reconcileVerifiedNotSent('a');
    assert.equal(ok, true);
    assert.equal(x.bot('a').executorState.status, 'idle');
    assert.equal(x.service.binding('a').revision, 1);
    assert.equal(x.service.binding('a').generation, 1);
    assert.match(x.bot('a').executorState.resolution.note, /未发送证据/);
    assert.doesNotMatch(x.bot('a').executorState.resolution.note, /工作区无变更/);
  }

  // Un-recovered 'running' refuses until recover() converts it to 'unknown'
  {
    const x = fixture();
    x.mutate(state => {
      state.bots[0].executorState = { status: 'running', runId: 'run_crashed', dispatch: structuredClone(validDispatch) };
    });
    assert.equal(await x.service.reconcileVerifiedNotSent('a'), false);
    assert.equal(x.bot('a').executorState.status, 'running');
    await x.service.recover();
    assert.equal(x.bot('a').executorState.status, 'unknown');
    assert.equal(await x.service.reconcileVerifiedNotSent('a'), true);
    assert.equal(x.bot('a').executorState.status, 'idle');
  }

  // Negative cases: every invalid / missing / non-zero condition stays locked 'unknown'
  const negatives = [
    { label: 'empty dispatch', dispatch: {} },
    { label: 'missing counts', dispatch: { state: 'not-sent', boundary: 'before-business-write', notSentEvidence: { trusted: true } } },
    { label: 'missing notSentEvidence', dispatch: { state: 'not-sent', boundary: 'before-business-write', modelCalls: 0, toolCalls: 0, pluginCalls: 0 } },
    { label: 'invalidated evidence', dispatch: { ...validDispatch, notSentInvalidated: true } },
    { label: 'wrong state', dispatch: { ...validDispatch, state: 'unknown' } },
    { label: 'wrong boundary', dispatch: { ...validDispatch, boundary: 'model-request' } },
    { label: 'non-zero modelCalls', dispatch: { ...validDispatch, modelCalls: 1 } },
    { label: 'non-zero toolCalls', dispatch: { ...validDispatch, toolCalls: 1 } },
    { label: 'non-zero pluginCalls', dispatch: { ...validDispatch, pluginCalls: 1 } }
  ];
  for (const item of negatives) {
    const x = fixture();
    x.mutate(state => {
      state.bots[0].executorState = { status: 'unknown', runId: 'run_neg', dispatch: item.dispatch };
    });
    const ok = await x.service.reconcileVerifiedNotSent('a');
    assert.equal(ok, false, item.label + ' must stay locked');
    assert.equal(x.bot('a').executorState.status, 'unknown', item.label + ' status remains unknown');
    assert.equal(x.service.binding('a').revision, 0, item.label + ' revision unchanged');
  }

  // Busy bot stays locked
  {
    const x = fixture();
    x.mutate(state => {
      state.bots[0].executorState = { status: 'unknown', runId: 'run_busy', dispatch: structuredClone(validDispatch) };
    });
    x.busy(true);
    assert.equal(await x.service.reconcileVerifiedNotSent('a'), false);
    assert.equal(x.bot('a').executorState.status, 'unknown');
  }
});
