'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
// Normal repository execution needs no path overrides. Isolated review may provide
// explicit source/candidate roots without changing the test or copying the repo.
const repository = path.resolve(__dirname, '..');
const source = process.env.OPENBOT_SOURCE_ROOT || repository;
const candidate = process.env.OPENBOT_CANDIDATE_ROOT || repository;
const temporary = fs.realpathSync(process.env.OPENBOT_TEST_TMPDIR || require('node:os').tmpdir());
const tasksLib = require(path.join(source, 'src/tasks'));
const { OwnerNativeBridge, guardOwnerNativeTask, taskView } = require(path.join(candidate, 'src/owner-native-bridge'));
let CliBridge;
if (source === candidate) ({ CliBridge } = require(path.join(candidate, 'src/cli-bridge')));
else {
  // Candidate bytes, existing source dependencies. No product-file mutation.
  const filename = path.join(source, 'src/cli-bridge.js');
  const bridgeModule = new Module(filename, module);
  bridgeModule.filename = filename;
  bridgeModule.paths = Module._nodeModulePaths(path.dirname(filename));
  bridgeModule._compile(fs.readFileSync(path.join(candidate, 'src/cli-bridge.js'), 'utf8'), filename);
  ({ CliBridge } = bridgeModule.exports);
}
const owner = { kind: 'owner' }, grant = { kind: 'grant', botId: 'native', scopes: ['bot:read', 'bot:invoke', 'bot:cancel'] };
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await delay(10); }
  assert.fail('task did not settle');
}
function fixture(t, runner) {
  const dir = fs.mkdtempSync(path.join(temporary, 'openbot-owner-native-'));
  fs.mkdirSync(path.join(dir, 'project'));
  let saved = [], calls = 0;
  const native = { id: 'native', name: 'Native', agent: { id: 'codex', transport: 'cli', model: 'saved-native-model' },
    executorBinding: { executorId: 'agent:codex', transport: 'cli', model: 'saved-native-model' },
    model: 'WRONG_PROVIDER_MODEL', executionLocation: 'local', files: [] };
  const text = { id: 'text', name: 'Text', model: 'api-model' };
  const state = { bots: [native, text] };
  const board = new tasksLib.TaskBoard({ persist: rows => { saved = JSON.parse(JSON.stringify(rows)); },
    runner: async (task, ctx) => {
      calls++; guardOwnerNativeTask(task, state.bots.find(b => b.id === task.botId));
      return runner ? runner(task, ctx) : { text: 'native result' };
    } });
  // A host injection seam, not a parser for main.js. Native dispatch remains the
  // product host's responsibility; real compilation is a separate acceptance.
  const dispatch = (request, trustedId, trustedNative) => {
    const bot = state.bots.find(row => row.id === request.botId);
    const task = tasksLib.newTask({ id: trustedId, botId: bot.id, botName: bot.name,
      agentId: bot.agent.id, transport: bot.executorBinding.transport, model: bot.agent.model || '',
      instruction: request.instruction, prompt: request.instruction,
      cwd: trustedNative.workspace.cwd, dispatchSource: 'user', timeoutMs: 2000 });
    task.ownerNative = structuredClone(trustedNative);
    guardOwnerNativeTask(task, bot);
    board.enqueue(task);
    return { ok: true, task: tasksLib.publicTask(task) };
  };
  const adapter = new OwnerNativeBridge({ getBot: id => state.bots.find(b => b.id === id), board, dispatch });
  const bridge = new CliBridge({ home: dir, config: {}, getState: () => state,
    availabilityForBot: bot => bot.agent ? 'EXTERNAL_AGENT_UNSUPPORTED' : '', nativeAdapter: adapter,
    loadExecutor: () => class { execute() { throw new Error('must not fall back to text facade'); } close() {} } });
  t.after(async () => { await bridge.close(); board.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, workspace: path.join(dir, 'project'), state, native, board, adapter, bridge,
    saved: () => saved, calls: () => calls };
}
test('owner workspace facade reuses real TaskBoard; preserves saved native model and disk cwd', async t => {
  const f = fixture(t);
  const row = await f.bridge.dispatch({ bot: 'Native', text: 'write and compile project', workspace: f.workspace }, owner);
  await until(() => f.board.get(row.id).status === 'done');
  const result = f.bridge.task(row.id, owner);
  assert.equal(result.model, 'saved-native-model'); assert.equal(result.workspace, f.workspace);
  assert.equal(result.status, 'completed'); assert.equal(result.result.text, 'native result');
  assert.equal(result.sessionMode, 'oneshot'); assert.equal(f.calls(), 1);
  assert.equal(f.bridge.jobs.size, 0); assert.equal(f.saved().length, 1);
  assert.equal(f.board.get(row.id).agentId, 'codex');
  assert.equal(result.artifactVerification, 'pending-independent-inspection');
});
test('grant cannot submit/query/cancel/list native tasks; no native visibility via its list', async t => {
  const f = fixture(t);
  await assert.rejects(f.bridge.dispatch({ bot: 'Native', text: 'compile', workspace: f.workspace }, grant), { code: 'CLI_SCOPE_DENIED' });
  assert.equal(f.board.list().length, 0);
  const task = await f.bridge.dispatch({ bot: 'native', text: 'compile', workspace: f.workspace }, owner);
  assert.throws(() => f.bridge.task(task.id, grant), { code: 'CLI_SCOPE_DENIED' });
  assert.throws(() => f.bridge.cancel(task.id, grant), { code: 'CLI_SCOPE_DENIED' });
  assert.deepEqual(f.bridge.tasks({}, grant), []);
  assert.throws(() => f.adapter.list(grant), { code: 'CLI_SCOPE_DENIED' });
  await until(() => f.board.get(task.id).status === 'done');
});
test('API text Bot and ordinary native text path never become native project execution', async t => {
  const f = fixture(t);
  await assert.rejects(f.bridge.dispatch({ bot: 'text', text: 'compile', workspace: f.workspace }, owner), { code: 'CLI_NATIVE_BINDING_REQUIRED' });
  await assert.rejects(f.bridge.dispatch({ bot: 'native', text: 'compile' }, owner), { code: 'EXTERNAL_AGENT_UNSUPPORTED' });
  assert.equal(f.calls(), 0); assert.equal(f.board.list().length, 0);
});
test('real absolute directory is required and oversize instructions are rejected before TaskBoard truncation', async t => {
  const f = fixture(t);
  for (const workspace of ['relative', path.join(f.dir, 'missing'), f.dir + '/file']) {
    await assert.rejects(f.bridge.dispatch({ bot: 'native', text: 'compile', workspace }, owner), { code: 'CLI_WORKSPACE_INVALID' });
  }
  await assert.rejects(f.bridge.dispatch({ bot: 'native', text: 'x'.repeat(6001), workspace: f.workspace }, owner), { code: 'INVALID_ARGUMENT' });
  assert.equal(f.board.list().length, 0);
});
test('directory replacement and saved native model drift are refused by execution-time guard', async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const f = fixture(t, async () => { await blocked; return { text: 'done' }; });
  const first = await f.bridge.dispatch({ bot: 'native', text: 'one', workspace: f.workspace }, owner);
  const second = await f.bridge.dispatch({ bot: 'native', text: 'two', workspace: f.workspace }, owner);
  const old = f.workspace + '-previous'; fs.renameSync(f.workspace, old); fs.mkdirSync(f.workspace);
  assert.throws(() => guardOwnerNativeTask(f.board.get(second.id), f.native), { code: 'CLI_WORKSPACE_CHANGED' });
  fs.rmdirSync(f.workspace); fs.renameSync(old, f.workspace);
  f.native.agent.model = 'changed';
  assert.throws(() => guardOwnerNativeTask(f.board.get(second.id), f.native), { code: 'CLI_NATIVE_BINDING_REQUIRED' });
  f.native.agent.model = 'saved-native-model';
  f.board.cancel(second.id); release();
  await until(() => f.board.get(first.id).status === 'done');
});
test('failed plus unknown and pending-save map to CLI unknown retaining original flags', async t => {
  const f = fixture(t, async () => { throw Object.assign(new Error('executor uncertain'), { code: 'EXECUTOR_OUTCOME_UNKNOWN', completionStatus: 'unknown' }); });
  const task = await f.bridge.dispatch({ bot: 'native', text: 'one', workspace: f.workspace }, owner);
  await until(() => f.board.get(task.id).status === 'failed');
  const row = f.bridge.task(task.id, owner);
  assert.equal(row.status, 'unknown'); assert.equal(row.taskBoardStatus, 'failed'); assert.equal(row.completionStatus, 'unknown');
  f.board.get(task.id).completionStatus = 'confirmed'; f.board.get(task.id).resultPending = true;
  assert.equal(f.bridge.task(task.id, owner).status, 'unknown');
  assert.equal(f.bridge.task(task.id, owner).resultPending, true);
});
test('existing TaskBoard restart interruption is reported unknown without resubmitting native execution', async t => {
  const f = fixture(t);
  const row = await f.bridge.dispatch({ bot: 'native', text: 'one', workspace: f.workspace }, owner);
  await until(() => f.board.get(row.id).status === 'done');
  const prior = f.saved(); prior[0].status = 'running';
  let executed = 0;
  const restarted = new tasksLib.TaskBoard({ runner() { executed++; }, persist() {} });
  restarted.load(prior);
  const adapter = new OwnerNativeBridge({ getBot() {}, board: restarted, dispatch() { executed++; } });
  assert.equal(adapter.get(row.id, owner).status, 'unknown'); assert.equal(executed, 0);
  assert.equal(adapter.get(row.id, owner).taskBoardStatus, 'interrupted'); restarted.close();
});
test('cancel targets TaskBoard original and repeated terminal cancel is idempotent', async t => {
  const f = fixture(t, (_task, ctx) => new Promise(resolve => ctx.signal.addEventListener('abort', () => resolve({ text: 'stopped' }), { once: true })));
  const row = await f.bridge.dispatch({ bot: 'native', text: 'one', workspace: f.workspace }, owner);
  assert.equal(f.bridge.cancel(row.id, owner).status, 'canceled');
  assert.equal(f.bridge.cancel(row.id, owner).status, 'canceled');
  await until(() => f.board.live.size === 0); assert.equal(f.bridge.jobs.size, 0);
});
test('bots advertise native workspace entry and native model without claiming native text execution', t => {
  const f = fixture(t), row = f.bridge.bots().find(b => b.id === 'native');
  assert.equal(row.available, true); assert.equal(row.textAvailable, false); assert.equal(row.workspaceAvailable, true);
  assert.equal(row.nativeModel, 'saved-native-model'); assert.match(row.workspacePolicy, /preflight required/);
});
test('workspace-bound native session policy stays explicit; no fabricated resume contract', async t => {
  const f = fixture(t); f.native.workspaceBinding = { id: 'fixture-existing-workspace' };
  const row = await f.bridge.dispatch({ bot: 'native', text: 'one', workspace: f.workspace }, owner);
  assert.equal(row.sessionMode, 'existing-workspace-lane');
  await until(() => f.board.get(row.id).status === 'done');
});

test('actual candidate CLI --workspace traverses authenticated HTTP and host TaskBoard; no text fallback', async t => {
  const f = fixture(t);
  await f.bridge.start();
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  const run = await execFile(process.execPath, [path.join(candidate, 'bin/openbot'), '--home', f.dir,
    'exec', '-b', 'Native', '--workspace', f.workspace, 'write and compile', '--json']);
  const result = JSON.parse(run.stdout).tasks[0];
  assert.equal(result.status, 'completed'); assert.equal(result.model, 'saved-native-model');
  assert.equal(f.calls(), 1); assert.equal(f.bridge.jobs.size, 0);
  const listing = await execFile(process.execPath, [path.join(candidate, 'bin/openbot'), '--home', f.dir, 'bots']);
  assert.match(listing.stdout, /工程入口·需--workspace/);
  assert.match(listing.stdout, /saved-native-model/); assert.doesNotMatch(listing.stdout, /WRONG_PROVIDER_MODEL/);
  const details = await execFile(process.execPath, [path.join(candidate, 'bin/openbot'), '--home', f.dir, 'bot', 'native']);
  assert.match(details.stdout, /textAvailable: false/); assert.match(details.stdout, /workspaceAvailable: true/);
});
test('actual CLI failed+unknown returns exit 3 preserving original completion flags', async t => {
  const f = fixture(t, async () => { throw Object.assign(new Error('uncertain'), { code: 'EXECUTOR_OUTCOME_UNKNOWN', completionStatus: 'unknown' }); });
  await f.bridge.start();
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  await assert.rejects(execFile(process.execPath, [path.join(candidate, 'bin/openbot'), '--home', f.dir,
    'exec', '-b', 'native', '--workspace', f.workspace, 'compile', '--json']), error => {
    assert.equal(error.code, 3);
    const row = JSON.parse(error.stdout).tasks[0];
    assert.equal(row.status, 'unknown'); assert.equal(row.taskBoardStatus, 'failed');
    assert.equal(row.completionStatus, 'unknown'); return true;
  });
  assert.equal(f.calls(), 1);
});
test('HTTP grant workspace escalation and supplied native model are denied before native execution', async t => {
  const f = fixture(t); await f.bridge.start();
  const token = 'fixture-grant-token';
  f.bridge.grantAuthorizations = () => [{ ...grant, grantId: 'fixture', tokenHash: require('node:crypto').createHash('sha256').update(token).digest('hex') }];
  const url = `http://127.0.0.1:${f.bridge.server.address().port}/v1/tasks`;
  let response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bot: 'native', text: 'compile', workspace: f.workspace }) });
  assert.equal((await response.json()).code, 'CLI_SCOPE_DENIED');
  response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${f.bridge.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ bot: 'native', text: 'compile', workspace: f.workspace, model: 'evil-model' }) });
  assert.equal((await response.json()).code, 'INVALID_ARGUMENT'); assert.equal(f.calls(), 0);
});
test('owner status merges original native TaskBoard identities and remains busy while CLI view is unknown; grant sees none', async t => {
  let release;
  const blocking = new Promise(resolve => { release = resolve; });
  const f = fixture(t, async () => { await blocking; return { text: 'finished' }; });
  const row = await f.bridge.dispatch({ bot: 'native', text: 'compile', workspace: f.workspace }, owner);
  f.bridge.jobs.set('fixture-api-job', { id: 'fixture-api-job', botId: 'text', status: 'running',
    createdAt: Date.now(), controller: new AbortController() });
  const native = f.board.get(row.id); native.completionStatus = 'unknown'; native.resultPending = true;
  const current = f.bridge.status(owner);
  assert.equal(current.active, 2); assert.equal(current.total, 2); assert.equal(f.bridge.isBusy(), true);
  const activeNative = current.tasks.find(task => task.id === row.id);
  assert.equal(activeNative.taskBoardId, row.id); assert.equal(activeNative.status, 'unknown');
  assert.equal(activeNative.taskBoardStatus, 'running'); assert.equal(activeNative.resultPending, true);
  assert.equal(activeNative.completionStatus, 'unknown');
  const restricted = f.bridge.status(grant);
  assert.equal(restricted.active, 0); assert.equal(restricted.total, 0); assert.deepEqual(restricted.tasks, []);
  release(); await until(() => native.status === 'done');
  f.bridge.jobs.get('fixture-api-job').status = 'completed';
  assert.equal(f.bridge.status(owner).active, 0); assert.equal(f.bridge.status(owner).total, 2);
  assert.equal(f.bridge.isBusy(), false);
});
test('authenticated grant GET bots and bot advertise only text capability; owner keeps native workspace eligibility', async t => {
  const f = fixture(t); await f.bridge.start();
  const token = 'native-grant-visibility-fixture';
  const authorization = { ...grant, grantId: 'fixture', tokenHash: require('node:crypto').createHash('sha256').update(token).digest('hex') };
  f.bridge.grantAuthorizations = () => [authorization];
  const base = `http://127.0.0.1:${f.bridge.server.address().port}`;
  for (const route of ['/v1/bots', '/v1/bots/native']) {
    const response = await fetch(base + route, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const json = await response.json(), row = json.bot || json.bots[0];
    if (json.bots) assert.equal(json.bots.length, 1);
    assert.equal(row.id, 'native'); assert.equal(row.available, false); assert.equal(row.textAvailable, false);
    assert.equal(row.workspaceAvailable, false); assert.equal(row.workspaceSessionMode, null);
    assert.match(row.workspacePolicy, /text-only/);
  }
  const response = await fetch(base + '/v1/bots/native', { headers: { authorization: `Bearer ${f.bridge.token}` } });
  const row = (await response.json()).bot;
  assert.equal(row.workspaceAvailable, true); assert.equal(row.available, true);
  authorization.botId = 'text';
  const textResponse = await fetch(base + '/v1/bots', { headers: { authorization: `Bearer ${token}` } });
  const textRow = (await textResponse.json()).bots[0];
  assert.equal(textRow.id, 'text'); assert.equal(textRow.available, true); assert.equal(textRow.textAvailable, true);
  assert.equal(textRow.workspaceAvailable, false);
});
test('actual CLI help and workspace-bound Bot description explain original lane reuse without promising every session is oneshot', async t => {
  const f = fixture(t); f.native.workspaceBinding = { id: 'fixture-existing-workspace' }; await f.bridge.start();
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  const help = await execFile(process.execPath, [path.join(candidate, 'bin/openbot'), '--help']);
  assert.match(help.stdout, /沿用原生会话策略（工作空间绑定可复用）/);
  assert.doesNotMatch(help.stdout, /单次会话/);
  const details = await execFile(process.execPath, [path.join(candidate, 'bin/openbot'), '--home', f.dir, 'bot', 'native']);
  assert.match(details.stdout, /session=existing-workspace-lane/);
  assert.doesNotMatch(details.stdout, /oneshot/);
  assert.match(details.stdout, /保存绑定与原有会话策略/);
});

test('submit with requestId is idempotent on identical args and throws TASK_REQUEST_CONFLICT on mismatch', async t => {
  const f = fixture(t);
  const otherWorkspace = path.join(f.dir, 'other-project');
  fs.mkdirSync(otherWorkspace);
  const secondNative = { id: 'native2', name: 'Native Two', agent: { id: 'codex', transport: 'cli', model: 'saved-native-model' },
    executorBinding: { executorId: 'agent:codex', transport: 'cli', model: 'saved-native-model' },
    executionLocation: 'local', files: [] };
  f.state.bots.push(secondNative);
  const requestId = '11111111-2222-4333-8444-555555555555';
  const first = f.adapter.submit({ botId: 'native', text: '  run   build  ', workspace: f.workspace, requestId }, owner);
  assert.equal(first.requestId, requestId);
  assert.equal(first.promptPreview, 'run build');
  const dup = f.adapter.submit({ botId: 'native', text: 'run   build', workspace: f.workspace, requestId }, owner);
  assert.equal(dup.id, first.id);
  assert.equal(dup.requestId, requestId);
  assert.throws(() => f.adapter.submit({ botId: 'native2', text: 'run   build', workspace: f.workspace, requestId }, owner),
    { code: 'TASK_REQUEST_CONFLICT' });
  assert.throws(() => f.adapter.submit({ botId: 'native', text: 'different instruction', workspace: f.workspace, requestId }, owner),
    { code: 'TASK_REQUEST_CONFLICT' });
  assert.throws(() => f.adapter.submit({ botId: 'native', text: 'run   build', workspace: otherWorkspace, requestId }, owner),
    { code: 'TASK_REQUEST_CONFLICT' });
  await until(() => f.board.get(first.id).status === 'done');
  assert.equal(f.calls(), 1);
});

test('submit rejects malformed requestId with INVALID_ARGUMENT', async t => {
  const f = fixture(t);
  for (const requestId of ['not-a-uuid', '11111111-2222-3333-8444-555555555555', '11111111-2222-4333-c444-555555555555', '11111111-2222-4333-8444-55555555555G', '', 123, null]) {
    assert.throws(() => f.adapter.submit({ botId: 'native', text: 'compile', workspace: f.workspace, requestId }, owner),
      { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(f.board.list().length, 0);
});

test('findByRequestId returns matching taskView for owner, null for missing/invalid, and denies grant', async t => {
  const f = fixture(t);
  const requestId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const submitted = f.adapter.submit({ botId: 'native', text: 'inspect workspace', workspace: f.workspace, requestId }, owner);
  const found = f.adapter.findByRequestId(requestId, owner);
  assert.ok(found);
  assert.equal(found.id, submitted.id);
  assert.equal(found.requestId, requestId);
  assert.equal(found.promptPreview, 'inspect workspace');
  assert.equal(f.adapter.findByRequestId('99999999-8888-4777-8666-555555555555', owner), null);
  assert.equal(f.adapter.findByRequestId('invalid-id', owner), null);
  assert.equal(f.adapter.findByRequestId(null, owner), null);
  assert.throws(() => f.adapter.findByRequestId(requestId, grant), { code: 'CLI_SCOPE_DENIED' });
  await until(() => f.board.get(submitted.id).status === 'done');
});

test('taskView includes requestId, promptPreview, and bounded workspaceChanges summary', () => {
  const longText = 'line one\n\nline two   ' + 'a'.repeat(150);
  const task = {
    id: 'ownernative_view_test',
    botId: 'native',
    botName: 'Native',
    status: 'done',
    createdAt: 1000,
    endedAt: 2000,
    agentId: 'codex',
    transport: 'appserver',
    model: 'saved-native-model',
    cwd: '/tmp/project',
    instruction: longText,
    output: 'ok',
    ownerNative: {
      version: 1,
      requestId: '12345678-1234-4234-8234-1234567890ab',
      sessionMode: 'oneshot',
    },
    workspaceChanges: {
      status: 'changed',
      changes: Array.from({ length: 25 }, (_, i) => ({ kind: 'modified', name: `file-${i}.js` })),
    },
  };
  const view = taskView(task);
  assert.equal(view.requestId, '12345678-1234-4234-8234-1234567890ab');
  assert.equal(view.promptPreview.length, 120);
  assert.ok(view.promptPreview.startsWith('line one line two '));
  assert.equal(view.workspaceChanges.status, 'changed');
  assert.equal(view.workspaceChanges.changes.length, 20);
});

test('extractNativeTaskProgressEvent maps Codex AppServer and ACP session/update notifications', () => {
  const { createTaskExecutionDomain } = require(path.join(candidate, 'src/main-domains/task-execution'));
  const { extractNativeTaskProgressEvent: extract } = createTaskExecutionDomain({});
  assert.equal(typeof extract, 'function', 'extractNativeTaskProgressEvent missing from the task execution domain');

  assert.equal(extract(null), null);
  assert.equal(extract({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'm1' } } }), null);

  assert.deepEqual(extract({
    method: 'item/started',
    params: { item: { id: 'c1', type: 'commandExecution', command: 'npm test' } }
  }), { callId: 'c1', name: 'commandExecution', label: '执行命令', summary: 'npm test', status: 'running' });

  assert.deepEqual(extract({
    method: 'item/completed',
    params: { item: { id: 'c1', type: 'commandExecution', cmd: 'npm test', exitCode: 1 } }
  }), { callId: 'c1', name: 'commandExecution', label: '执行命令', summary: 'npm test', status: 'failed' });

  assert.deepEqual(extract({
    method: 'item/completed',
    params: { item: { id: 'f1', type: 'fileChange', changes: [{ path: 'a.js' }, { file: 'b.js' }] } }
  }), { callId: 'f1', name: 'fileChange', label: '修改文件', summary: 'a.js, b.js', status: 'completed' });

  assert.deepEqual(extract({
    method: 'item/started',
    params: { item: { id: 'm2', type: 'mcpToolCall', tool: 'read_file', server: 'fs' } }
  }), { callId: 'm2', name: 'read_file', label: 'read_file', summary: 'fs', status: 'running' });

  assert.deepEqual(extract({
    method: 'item/completed',
    params: { item: { id: 'w1', type: 'webSearch', query: 'node test' } }
  }), { callId: 'w1', name: 'webSearch', label: '搜索网页', summary: 'node test', status: 'completed' });

  assert.deepEqual(extract({
    method: 'session/update',
    params: { update: { sessionUpdate: 'tool_call', toolCallId: 'acp-1', kind: 'edit', locations: [{ path: 'src/app.js' }], status: 'in_progress' } }
  }), { callId: 'acp-1', name: 'edit', label: 'edit', summary: 'src/app.js', status: 'running' });

  assert.deepEqual(extract({
    method: 'session/update',
    params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'acp-1', kind: 'edit', title: 'Update app.js', status: 'completed' } }
  }), { callId: 'acp-1', name: 'edit', label: 'Update app.js', summary: 'Update app.js', status: 'completed' });

  assert.deepEqual(extract({
    method: 'session/update',
    params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'acp-2', kind: 'bash', status: 'cancelled' } }
  }), { callId: 'acp-2', name: 'bash', label: 'bash', summary: 'bash', status: 'failed' });
});
