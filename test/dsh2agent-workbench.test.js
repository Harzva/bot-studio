'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { promisify } = require('node:util');
const { createDsh2AgentWorkbench } = require('../src/dsh2agent-workbench');
const { createToolPolicy } = require('../src/tools');

const bot = { id: 'bot_a', harness: 'dsh' };
const revision = 'a'.repeat(64);
const inputSchema = { type: 'object', required: ['value'], additionalProperties: false, properties: {
  value: { type: 'string' }, extra: { type: 'integer' },
} };
const panelId = 'fixture/notes';
const actionId = 'append';
const action = { id: actionId, title: 'Append note', tool: 'append_note', inputSchema };

function request(fields = {}) {
  return { requestId: randomUUID(), botId: bot.id, workbenchRevision: revision, panelId, actionId, arguments: { value: 'v', extra: 2 }, ...fields };
}

function caller(fields = {}) {
  return { consumerBotId: 'native_a', providerBotId: bot.id, ...fields };
}

function latch() {
  let open;
  const pending = new Promise(resolve => { open = resolve; });
  return { open, pending };
}

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh2agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'receipts');
}

function fixture(t, overrides = {}) {
  let effects = 0;
  const deps = {
    directory: directory(t),
    getBot: id => id === bot.id ? bot : null,
    inspect: async () => ({ botId: bot.id, revision, panels: [
      { id: panelId, title: 'Notes', actions: [action, { ...action, id: 'unreviewed', inputSchema: undefined }] },
    ] }),
    approve: async () => true,
    execute: async options => {
      options.onExecutionBoundary({ kind: 'harness-start' });
      assert.equal(await options.approve({ name: action.tool, args: options.arguments }), true);
      options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
      effects++;
      return { ok: true, botId: options.botId, workbenchRevision: options.workbenchRevision,
        panelId: options.panelId, actionId: options.actionId, data: { saved: options.arguments.value } };
    },
    ...overrides,
  };
  const service = createDsh2AgentWorkbench(deps);
  t.after(() => service.close());
  return { service, deps, effects: () => effects };
}

async function terminal(service, id) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = service.status(id);
    if (result.status !== 'accepted') return result;
    await wait(10);
  }
  throw new Error('Expected a terminal receipt');
}

test('discovery shows only reviewed action schemas of a local DSH Bot', async t => {
  const { service, effects } = fixture(t, { getBot: id => id === bot.id ? bot : { ...bot, id, executionLocation: 'remote' } });
  const view = await service.list(bot.id);
  assert.equal(view.revision, revision);
  assert.deepEqual(view.panels, [{ id: panelId, title: 'Notes', actions: [action] }]);
  await assert.rejects(service.list('bot_remote'), { code: 'DSH_PLUGIN_FLOW_UNAVAILABLE' });
  assert.equal(effects(), 0);
});

test('self-scoped tool discovery, execution, and receipts use the same grant', async t => {
  let enabled = true;
  const own = { ...action, id: 'read', title: 'Read the current media list' };
  const scoped = createDsh2AgentWorkbench({
    directory: directory(t),
    getBot: id => id === bot.id ? bot : null,
    inspect: async (_bot, { ownOnly }) => ({
      botId: bot.id, revision, panels: [{ id: panelId, title: 'Notes', actions: [ownOnly ? own : action] }],
    }),
    approve: async () => true,
    execute: async options => {
      assert.equal(options.ownOnly, true);
      assert.equal(options.approve({ name: own.tool, args: options.arguments }), true);
      options.onExecutionBoundary({ kind: 'tool-effect', toolName: own.tool });
      return { ok: true, botId: options.botId, workbenchRevision: options.workbenchRevision,
        panelId: options.panelId, actionId: options.actionId, data: { items: 1 } };
    },
  });
  t.after(() => scoped.close());
  const scope = caller({ consumerBotId: bot.id, guard: () => enabled });
  assert.equal((await scoped.list(bot.id, scope)).panels[0].actions[0].id, own.id);
  assert.equal((await scoped.list(bot.id)).panels[0].actions[0].id, action.id);
  await assert.rejects(scoped.list(bot.id, { ...scope, providerBotId: 'another' }), { code: 'DSH2AGENT_SCOPE_DENIED' });
  const input = request({ actionId: own.id });
  assert.equal((await scoped.invoke(input, scope)).status, 'accepted');
  let receipt;
  for (let attempt = 0; attempt < 100; attempt++) {
    receipt = scoped.status(input.requestId, scope);
    if (receipt.status !== 'accepted') break;
    await wait(10);
  }
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(receipt.result, { items: 1 });
  assert.throws(() => scoped.status(input.requestId, caller()), { code: 'DSH2AGENT_REQUEST_NOT_FOUND' });
  assert.deepEqual(scoped.status(input.requestId), receipt);
  enabled = false;
  assert.throws(() => scoped.status(input.requestId, scope), { code: 'DSH2AGENT_SCOPE_DENIED' });
});

test('the model receives the complete workbench action schema only with a host grant', async t => {
  const { service } = fixture(t);
  const tool = 'dsh_workbench_list';
  const options = { callModel() {}, allowedTools: [tool] };
  assert.deepEqual(createToolPolicy(options).schemas, []);
  const policy = createToolPolicy({
    ...options, deps: { dshWorkbenchForTurn: { list: () => service.list(bot.id) } },
  });
  const [call] = policy.acceptReply({ tool_calls: [{ id: 'list', type: 'function', function: { name: tool, arguments: '{}' } }] });
  const { content } = await policy.executeCall(call);
  assert.deepEqual(JSON.parse(content).data.workbench.panels[0].actions[0].inputSchema, inputSchema);
});

test('a host-granted status wait can finish beyond the default per-tool timeout', async () => {
  const tool = 'dsh_workbench_status';
  const requestId = randomUUID();
  let checks = 0;
  const policy = createToolPolicy({
    callModel() {},
    allowedTools: [tool],
    toolTimeoutMs: 25,
    deps: { dshWorkbenchForTurn: {
      async list() {},
      receiptWaitMs: 700,
      status: () => ({ requestId, status: checks++ === 0 ? 'accepted' : 'completed' }),
    } },
  });
  const [call] = policy.acceptReply({ tool_calls: [{ id: 'status', type: 'function',
    function: { name: tool, arguments: JSON.stringify({ requestId }) } }] });
  const { content } = await policy.executeCall(call);
  assert.deepEqual(JSON.parse(content).data.receipt, { requestId, status: 'completed' });
});

test('same request with reordered arguments executes once; conflicting replay is rejected', async t => {
  let confirm;
  let approvals = 0;
  const approval = new Promise(resolve => { confirm = resolve; });
  const { service, deps, effects } = fixture(t, { approve: () => { approvals++; return approval; } });
  const input = request();
  const earlier = await service.invoke(input);
  assert.equal(earlier.status, 'accepted');
  const replay = await service.invoke({ ...input, arguments: { extra: 2, value: 'v' } });
  assert.deepEqual(replay, earlier);
  assert.deepEqual(service.status(input.requestId), earlier);
  await assert.rejects(service.invoke({ ...input, arguments: { value: 'diff' } }), { code: 'DSH2AGENT_REQUEST_CONFLICT' });
  confirm(true);
  const done = await terminal(service, input.requestId);
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.result, { saved: 'v' });
  assert.equal(effects(), 1);
  assert.equal(approvals, 1);
  const reopened = createDsh2AgentWorkbench(deps);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.invoke(input), done);
  assert.equal(effects(), 1);
});

test('fake approval fields, invalid schema arguments, and stale actions cannot reach the runtime', async t => {
  let approvals = 0;
  const { service, effects } = fixture(t, { approve: async () => { approvals++; return true; } });
  await assert.rejects(service.invoke(request({ approved: true })), { code: 'INVALID_ARGUMENT' });
  for (const [fields, code] of [
    [{ arguments: { value: 123 } }, 'BAD_ARGS'],
    [{ workbenchRevision: 'b'.repeat(64) }, 'DSH_WORKBENCH_STALE'],
    [{ actionId: 'unreviewed' }, 'DSH_WORKBENCH_ACTION_UNAVAILABLE'],
  ]) {
    const initial = await service.invoke(request(fields));
    const final = await terminal(service, initial.requestId);
    assert.equal(final.status, 'failed');
    assert.equal(final.code, code);
  }
  assert.equal(approvals, 0);
  assert.equal(effects(), 0);
});

test('a change during approval is checked before runtime and a decline settles canceled', async t => {
  let currentRevision = revision;
  let allow = true;
  const { service, effects } = fixture(t, {
    inspect: async () => ({ botId: bot.id, revision: currentRevision, panels: [{ id: panelId, title: 'Notes', actions: [action] }] }),
    approve: async () => { currentRevision = 'b'.repeat(64); return allow; },
  });
  const first = await service.invoke(request());
  assert.equal((await terminal(service, first.requestId)).code, 'DSH_WORKBENCH_STALE');
  allow = false;
  const second = await service.invoke(request({ workbenchRevision: currentRevision }));
  assert.equal((await terminal(service, second.requestId)).status, 'canceled');
  assert.equal(effects(), 0);
});

test('approval cannot transfer to a new generation of the same executor', async t => {
  let generation = 1;
  const { service, effects } = fixture(t, {
    getBot: () => ({ ...bot, executorBinding: { schema: 1, executorId: 'dsh', model: '', transport: null, revision: 1, generation } }),
    approve: async () => { generation++; return true; },
  });
  const initial = await service.invoke(request());
  assert.equal((await terminal(service, initial.requestId)).code, 'EXECUTOR_FIXED_BINDING');
  assert.equal(effects(), 0);
});

test('an unresolved receipt survives process exit and the original action is never replayed', async t => {
  const input = request();
  const { service, deps, effects } = fixture(t);
  const child = await promisify(execFile)(process.execPath, ['-e', `
    const { createDsh2AgentWorkbench } = require(process.argv[1]);
    const input = JSON.parse(process.argv[2]);
    const directory = process.argv[3];
    const bot = { id: input.botId, harness: 'dsh' };
    const service = createDsh2AgentWorkbench({
      directory, getBot: () => bot,
      inspect: () => new Promise(() => {}),
      execute: () => { process.exitCode = 8; }, approve: () => { process.exitCode = 9; },
    });
    service.invoke(input).then(receipt => process.stdout.write(JSON.stringify(receipt)));
  `, require.resolve('../src/dsh2agent-workbench'), JSON.stringify(input), deps.directory]);
  assert.equal(JSON.parse(child.stdout).status, 'accepted');
  const recovered = service.status(input.requestId);
  assert.equal(recovered.status, 'unknown');
  assert.deepEqual(await service.invoke(input), recovered);
  assert.equal(effects(), 0);
});

test('a raw private result is omitted from transport and disk; uncertain effects stay unknown', async t => {
  let finishNormally = true;
  const { service, deps } = fixture(t, { execute: async options => {
    assert.equal(options.approve({ name: action.tool, args: options.arguments }), true);
    options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
    if (!finishNormally) throw Error('connection dropped after tool start');
    return { ...options, ok: true, data: { modulePath: '/private/runtime/internal' } };
  } });
  const input = await service.invoke(request());
  const done = await terminal(service, input.requestId);
  assert.equal(done.status, 'completed');
  assert.equal(done.resultOmitted, true);
  assert.equal(Object.hasOwn(done, 'result'), false);
  assert.equal(Object.hasOwn(done, 'detailHandle'), false);
  assert.doesNotMatch(fs.readFileSync(path.join(deps.directory, input.requestId + '.json'), 'utf8'), /private\/runtime/);
  finishNormally = false;
  const other = await service.invoke(request());
  assert.equal((await terminal(service, other.requestId)).status, 'unknown');
});

test('formatted output remains queryable and missing native results are unknown', async t => {
  let data = Array.from({ length: 800 }, () => ({ a: 1 }));
  for (let level = 0; level < 40; level++) data = { a: data };
  const { service } = fixture(t, { execute: async options => {
    assert.equal(options.approve({ name: action.tool, args: options.arguments }), true);
    options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
    return data ? { ...options, ok: true, data } : { ok: false, code: 'DSH_PLUGIN_RESULT_INVALID' };
  } });
  const first = await service.invoke(request());
  const done = await terminal(service, first.requestId);
  assert.equal(done.status, 'completed');
  assert.equal(done.resultOmitted, true);
  data = null;
  const second = await service.invoke(request());
  const unresolved = await terminal(service, second.requestId);
  assert.equal(unresolved.status, 'unknown');
  assert.equal(unresolved.code, 'DSH_PLUGIN_RESULT_INVALID');
});

test('scoped receipts only replay to the recorded consumer and provider after restart', async t => {
  const approvingBots = [];
  const { service, deps, effects } = fixture(t, { approve: async details => {
    approvingBots.push([details.consumerBotId, details.botId]);
    return true;
  } });
  const input = request();
  const scope = caller();
  assert.equal((await service.invoke(input, scope)).consumerBotId, scope.consumerBotId);
  const result = await terminal(service, input.requestId);
  assert.equal(result.status, 'completed');
  assert.deepEqual(approvingBots, [[scope.consumerBotId, scope.providerBotId]]);
  const restarted = createDsh2AgentWorkbench(deps);
  t.after(() => restarted.close());
  assert.deepEqual(restarted.status(input.requestId, scope), result);
  assert.deepEqual(restarted.status(input.requestId), result);
  assert.deepEqual(await restarted.invoke(input, scope), result);
  const otherBot = caller({ consumerBotId: 'native_b' });
  const otherProvider = caller({ providerBotId: 'bot_b' });
  assert.throws(() => restarted.status(input.requestId, otherBot), { code: 'DSH2AGENT_REQUEST_NOT_FOUND' });
  assert.throws(() => restarted.status(input.requestId, otherProvider), { code: 'DSH2AGENT_REQUEST_NOT_FOUND' });
  await assert.rejects(restarted.invoke(input, otherBot), { code: 'DSH2AGENT_REQUEST_CONFLICT' });
  await assert.rejects(restarted.invoke(input, otherProvider), { code: 'DSH2AGENT_SCOPE_DENIED' });
  await assert.rejects(restarted.invoke({ ...input, botId: otherProvider.providerBotId }, otherProvider), { code: 'DSH2AGENT_REQUEST_CONFLICT' });
  await assert.rejects(restarted.invoke(input), { code: 'DSH2AGENT_REQUEST_CONFLICT' });
  assert.equal(effects(), 1);
});

test('legacy owner receipts cannot be read or replayed by a consumer Bot', async t => {
  const { service, effects } = fixture(t);
  const input = request();
  await service.invoke(input);
  const ownerResult = await terminal(service, input.requestId);
  assert.equal(Object.hasOwn(ownerResult, 'consumerBotId'), false);
  assert.throws(() => service.status(input.requestId, caller()), { code: 'DSH2AGENT_REQUEST_NOT_FOUND' });
  await assert.rejects(service.invoke(input, caller()), { code: 'DSH2AGENT_REQUEST_CONFLICT' });
  assert.deepEqual(await service.invoke(input), ownerResult);
  assert.equal(effects(), 1);
});

test('invalid, revoked, asynchronous and pre-aborted scopes fail before receipt access', async t => {
  const { service, deps, effects } = fixture(t);
  const input = request();
  const aborted = AbortSignal.abort();
  for (const [scope, code] of [
    [null, 'DSH2AGENT_SCOPE_DENIED'],
    [caller({ consumerBotId: '../../invalid' }), 'DSH2AGENT_SCOPE_DENIED'],
    [caller({ providerBotId: undefined }), 'DSH2AGENT_SCOPE_DENIED'],
    [caller({ guard: () => false }), 'DSH2AGENT_SCOPE_DENIED'],
    [caller({ guard: async () => true }), 'ASYNC_EXECUTION_GUARD'],
    [caller({ signal: aborted }), 'ABORTED'],
  ]) {
    await assert.rejects(service.invoke(input, scope), { code });
    assert.throws(() => service.status(input.requestId, scope), { code });
  }
  await assert.rejects(service.invoke({ ...input, consumerBotId: 'native_a' }), { code: 'INVALID_ARGUMENT' });
  assert.equal(fs.existsSync(deps.directory), false);
  assert.equal(effects(), 0);
});

test('revoking access during discovery or approval prevents any tool effect', async t => {
  let authorized = true;
  let revokeDuringInspect = true;
  let approvals = 0;
  const { service, effects } = fixture(t, {
    inspect: async () => {
      if (revokeDuringInspect) authorized = false;
      return { botId: bot.id, revision, panels: [{ id: panelId, title: 'Notes', actions: [action] }] };
    },
    approve: async () => {
      approvals++;
      await wait(1);
      authorized = false;
      return true;
    },
  });
  const scope = caller({ guard: () => authorized });
  const first = await service.invoke(request(), scope);
  assert.equal((await terminal(service, first.requestId)).code, 'DSH2AGENT_SCOPE_DENIED');
  assert.equal(approvals, 0);
  revokeDuringInspect = false;
  authorized = true;
  const second = await service.invoke(request(), scope);
  assert.equal((await terminal(service, second.requestId)).code, 'DSH2AGENT_SCOPE_DENIED');
  assert.throws(() => service.status(second.requestId, scope), { code: 'DSH2AGENT_SCOPE_DENIED' });
  assert.equal(approvals, 1);
  assert.equal(effects(), 0);
});

test('the native tool cannot cross its effect boundary after scope revocation', async t => {
  let authorized = true;
  let effects = 0;
  const { service } = fixture(t, { execute: async options => {
    assert.equal(options.approve({ name: action.tool, args: options.arguments }), true);
    authorized = false;
    options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
    effects++;
  } });
  const accepted = await service.invoke(request(), caller({ guard: () => authorized }));
  const result = await terminal(service, accepted.requestId);
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'DSH2AGENT_SCOPE_DENIED');
  assert.equal(effects, 0);
});

test('aborting a caller cancels pending approval and keeps post-effect uncertainty', async t => {
  const approval = latch();
  const pendingTurn = new AbortController();
  const executingTurn = new AbortController();
  let shouldWait = true;
  let effects = 0;
  const { service } = fixture(t, {
    approve: async ({ signal }) => {
      if (!shouldWait) return true;
      approval.open(signal);
      await once(signal, 'abort');
      return true;
    },
    execute: async options => {
      assert.equal(options.approve({ name: action.tool, args: options.arguments }), true);
      options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
      effects++;
      executingTurn.abort();
      return { code: 'TOOL_FAILED' };
    },
  });
  const first = await service.invoke(request(), caller({ signal: pendingTurn.signal }));
  const approvalSignal = await approval.pending;
  pendingTurn.abort();
  assert.equal(approvalSignal.aborted, true);
  const canceled = await terminal(service, first.requestId);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.code, 'ABORTED');
  assert.equal(effects, 0);
  shouldWait = false;
  const second = await service.invoke(request(), caller({ signal: executingTurn.signal }));
  const unknown = await terminal(service, second.requestId);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.code, 'ABORTED');
  assert.equal(effects, 1);
});

test('oversized public workbench result exposes scoped paginated readResultDetail without spilling across scopes', async t => {
  const bigRows = Array.from({ length: 400 }, (_, index) => ({ index, text: 'public-row-' + 'x'.repeat(120) }));
  const { service } = fixture(t, {
    execute: async options => {
      assert.equal(options.approve({ name: action.tool, args: options.arguments }), true);
      options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
      return { ...options, ok: true, data: { rows: bigRows } };
    },
  });
  const scope = caller();
  const input = request();
  const accepted = await service.invoke(input, scope);
  const done = await terminal(service, accepted.requestId, scope);
  assert.equal(done.status, 'completed');
  assert.equal(done.resultOmitted, true);
  assert.ok(done.detailHandle);

  let assembled = '';
  let offset = 0;
  for (;;) {
    const page = service.readResultDetail(done.detailHandle, scope, { offset, limit: 16384 });
    assembled += page.chunk;
    offset = page.nextOffset;
    if (!page.hasMore) break;
  }
  const parsed = JSON.parse(assembled);
  assert.equal(parsed.rows.length, 400);
  assert.throws(
    () => service.readResultDetail(done.detailHandle, caller({ consumerBotId: 'native_other' })),
    { code: 'DETAIL_SCOPE_DENIED' }
  );
});

test('workbench shares external detailStore safely and converges onto mcp-app-host via asMcpAppHandlers', async t => {
  const { createAppDetailStore } = require('../src/result-payload-guard');
  const { createMcpAppHost } = require('../src/mcp-app-host');
  const { asMcpAppHandlers } = require('../src/dsh2agent-workbench');

  const sharedDetailStore = createAppDetailStore();
  const foreignEntry = sharedDetailStore.put({ external: true }, { scope: { appId: 'other', botId: bot.id, viewId: 'v-ext' } });

  const bigRows = Array.from({ length: 400 }, (_, index) => ({ index, text: 'public-row-' + 'x'.repeat(120) }));
  const { service } = fixture(t, {
    detailStore: sharedDetailStore,
    execute: async options => {
      assert.equal(options.approve({ name: action.tool, args: options.arguments }), true);
      options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
      return { ...options, ok: true, data: { rows: bigRows } };
    },
  });

  const host = createMcpAppHost({ detailStore: sharedDetailStore });
  t.after(() => host.close());
  host.registerApp(asMcpAppHandlers(service, { providerBotId: bot.id, consumerBotId: 'native_a' }));
  const opened = host.openView({ appId: 'dsh2agent-workbench', botId: bot.id, viewId: 'wb-view-1' });
  assert.match(opened.uri, /^ui:\/\/dsh2agent-workbench\//);

  const view = await host.handleRpc('wb-view-1', {
    method: 'tools/call',
    params: { name: 'dsh_workbench_list', arguments: {} },
  }, { caller: 'model' });
  assert.equal(view.panels[0].id, panelId);

  const input = request();
  const accepted = await host.handleRpc('wb-view-1', {
    method: 'tools/call',
    params: { name: 'dsh_workbench_invoke', arguments: input },
  }, { caller: 'model' });
  assert.equal(accepted.status, 'accepted');
  const done = await terminal(service, input.requestId);
  assert.equal(done.status, 'completed');
  assert.ok(done.detailHandle);

  // Reading via mcpAppHost openbot/read-detail delegates cleanly to workbench.readResultDetail
  const page = await host.handleRpc('wb-view-1', {
    method: 'openbot/read-detail',
    params: { detailHandle: done.detailHandle, offset: 0, limit: 4096 },
  });
  assert.ok(page.chunk.length > 0);

  // Spoofing another providerBotId fails closed
  await assert.rejects(host.handleRpc('wb-view-1', {
    method: 'tools/call',
    params: { name: 'dsh_workbench_invoke', arguments: { ...input, botId: 'other_bot' } },
  }, { caller: 'model' }), { code: 'DSH2AGENT_SCOPE_DENIED' });

  // Closing workbench must NOT clear entries belonging to other apps in sharedDetailStore
  await service.close();
  assert.equal(sharedDetailStore.has(foreignEntry.handle), true);
});
