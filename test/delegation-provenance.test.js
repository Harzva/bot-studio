'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('node:crypto');
const { createRequire } = require('module');
const mainRequire = createRequire(path.join(__dirname, '../main.js'));
const personalMemory = require('../src/personal-memory');
const tasks = require('../src/tasks');
const agents = require('../src/agents');
const { Store } = require('../src/store');
const { readJson, writeJson } = require('../src/persistence');
const { DesktopTools } = require('../src/desktop-tools');
const { runToolLoop } = require('../src/tools');
const { assertWorkspaceDispatch, hasWorkspaceBinding } = require('../src/agent-workspace-binding');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { createProfileOwnerStore } = require('../src/profile-owner-integrity');

const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const provenanceKeys = ['dispatchSource', 'delegatorBotId', 'delegatorBotName'];
const provenance = task => Object.fromEntries(provenanceKeys.filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]]));
const request = extra => ({ botId: 'primary', title: '本地测试', instruction: '整理本地测试资料', ...extra });

// Execute the real main-process persistence and IPC bodies without Electron.
function persistence(dir, taskOwnerStore) {
  const start = mainSource.indexOf('\nfunction tasksFile()');
  const end = mainSource.indexOf('\nfunction taskResultFile(', start);
  assert(start >= 0 && end > start);
  return vm.runInNewContext(mainSource.slice(start, end) + '\n({ readTasks, writeTasks });', {
    app: { getPath: () => dir }, path, fs, readJson, writeJson, console, require: mainRequire,
    supervisionTaskIntegrity: { reliable: false, missing: true }, taskOwnerStore
  }, { timeout: 1000 });
}

function dispatchHandler(fixture) {
  const start = mainSource.indexOf("  handle('task:dispatch',");
  // The dispatch handler ends at the next registered IPC handler. Keep this
  // boundary structural so inserting another handler does not execute it here.
  const end = mainSource.indexOf('\n  handle(', start + 1);
  const browserStart = mainSource.indexOf('\nfunction beforeBrowserEnqueue(');
  const browserEnd = mainSource.indexOf('\nfunction assertScreenTarget(', browserStart);
  assert(start >= 0 && end > start);
  assert(browserStart >= 0 && browserEnd > browserStart);
  const directoryStart = mainSource.indexOf('function desktopContextOptions('), directoryEnd = mainSource.indexOf('// 独立 userData', directoryStart);
  assert(directoryStart >= 0 && directoryEnd > directoryStart);
  const sharedStart = mainSource.indexOf('function dispatchOwnerTask('), sharedEnd = mainSource.indexOf('function registerIpc()', sharedStart);
  assert(sharedStart > 0 && sharedEnd > sharedStart);
  let handler;
  vm.runInNewContext(mainSource.slice(directoryStart, directoryEnd) + mainSource.slice(browserStart, browserEnd) +
    mainSource.slice(sharedStart, sharedEnd) + mainSource.slice(start, end), {
    require: mainRequire, delegation: require('../src/delegation'), assertWorkspaceDispatch, hasWorkspaceBinding,
    assertExecutionOpen() {},
    handle(name, callback) { assert.equal(name, 'task:dispatch'); handler = callback; },
    executorService: { binding: id => require('../src/executor-catalog').executorBindingFromBot(fixture.state.bots.find(bot => bot.id === id)) },
    currentState: fixture.state, store: fixture.store, board: fixture.board, agents, tasksLib: tasks,
    botById: id => fixture.state.bots.find(bot => bot.id === id) || null,
    localBotServiceHost: fixture.localHost, taskOwnerStore: fixture.ownerStore,
    config: { effective: () => ({ model: 'fixture-model' }) }, settingsCommitContext: { assertCurrent() {} },
    superbotEnabled: () => false, superbotSubs: () => {}, crypto, app: { getPath: () => fixture.dir },
    botDirectoryContext: require('../src/bot-directory-context'), remoteExecution: null, process,
    desktopRuntimeInfo: { runtimeId: 'runtime_owned_dispatch_provenance', platform: process.platform },
    executionHost: { requireCapability() {}, describe: () => ({ id: 'local_test' }) },
    executionTarget: value => Object.fromEntries(['hostId', 'screenDriverId'].filter(key => value[key] !== undefined).map(key => [key, value[key]]))
  }, { timeout: 1000 });
  return handler;
}

async function run() {
  const results = [], dirs = [], hosts = [];
  const ownerStoreFor = dir => createProfileOwnerStore({ home: dir, owner: 'taskboard', file: 'tasks.json',
    validate: value => !!value && value.version === 1 && Array.isArray(value.tasks) });
  const fresh = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-delegation-provenance-'));
    dirs.push(dir);
    const state = { primaryBotId: 'primary', bots: [
      { id: 'primary', name: '主调度', agent: { id: 'codex' }, persona: 'PRIVATE_PERSONA', messages: [] },
      { id: 'worker', name: '执行员', agent: { id: 'codex' }, messages: [] }
    ] };
    const ownerStore = ownerStoreFor(dir);
    const store = new Store(dir), disk = persistence(dir, ownerStore);
    assert.equal(store.save(state).ok, true);
    const board = new tasks.TaskBoard({ persist: disk.writeTasks });
    board.load(disk.readTasks());
    const localHost = createLocalBotServiceHost();
    hosts.push(localHost);
    const runtime = new DesktopTools({ getState: () => state, store, board, changed() {} });
    const fixture = { dir, state, store, disk, board, runtime, ownerStore, localHost };
    fixture.dispatch = dispatchHandler(fixture);
    fixture.deps = () => runtime.depsFor('primary', new Map(), new Set());
    fixture.cold = () => {
      const coldDisk = persistence(dir, ownerStoreFor(dir)), board = new tasks.TaskBoard({ persist: coldDisk.writeTasks });
      board.load(coldDisk.readTasks());
      return board;
    };
    return fixture;
  };
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  };

  try {
    await check('newTask 只保存显式合法来源，Bot 名称快照限定 120 字符', () => {
      assert.deepEqual(provenance(tasks.newTask({})), {});
      assert.deepEqual(provenance(tasks.newTask({ dispatchSource: 'user' })), { dispatchSource: 'user' });
      const bot = tasks.newTask({ dispatchSource: 'bot', delegatorBotId: 'bot_source-1', delegatorBotName: '名'.repeat(500) });
      assert.deepEqual(provenance(bot), { dispatchSource: 'bot', delegatorBotId: 'bot_source-1', delegatorBotName: '名'.repeat(120) });
      assert.deepEqual(provenance(tasks.newTask({ dispatchSource: 'bot', delegatorBotId: 'primary' })), { dispatchSource: 'bot', delegatorBotId: 'primary' });
    });

    await check('newTask 拒绝伪造 enum、非法 Bot ID 和不完整来源组', () => {
      const invalid = [
        { dispatchSource: 'agent' }, { dispatchSource: null }, { dispatchSource: 1 },
        { dispatchSource: 'bot' }, { dispatchSource: 'bot', delegatorBotId: '../primary' },
        { dispatchSource: 'bot', delegatorBotId: 'constructor' }, { dispatchSource: 'bot', delegatorBotId: 'x'.repeat(81) },
        { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: {} },
        { delegatorBotId: 'primary' }, { delegatorBotName: '主调度' },
        { dispatchSource: 'user', delegatorBotId: 'primary' }, { dispatchSource: 'user', delegatorBotName: '主调度' }
      ];
      for (const value of invalid) assert.throws(() => tasks.newTask(value), /任务派单来源无效/);
    });

    await check('publicTask 输出有限来源字段并隐藏 prompt、key、persona', () => {
      const raw = { ...tasks.newTask({ dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '主调度' }),
        prompt: 'PRIVATE_PROMPT', key: 'PRIVATE_KEY', apiKey: 'PRIVATE_API_KEY', persona: 'PRIVATE_PERSONA',
        sourceRunId: 'forged_run', parentActionTaskId: 'forged_action', arbitrary: { secret: true } };
      const value = tasks.publicTask(raw);
      assert.deepEqual(provenance(value), { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '主调度' });
      for (const key of ['prompt', 'key', 'apiKey', 'persona', 'sourceRunId', 'parentActionTaskId', 'arbitrary']) assert.equal(Object.hasOwn(value, key), false);
      assert.equal(tasks.publicTask({ ...raw, delegatorBotName: '名'.repeat(500) }).delegatorBotName.length, 120);
    });

    await check('原始历史覆盖 newTask 后非法来源整组不被 publicTask 当作可信来源', () => {
      const invalid = [
        { dispatchSource: 'agent', delegatorBotId: 'primary' }, { dispatchSource: { kind: 'bot' } },
        { dispatchSource: 'bot' }, { dispatchSource: 'bot', delegatorBotId: '../primary' },
        { dispatchSource: 'bot', delegatorBotId: 'prototype' }, { dispatchSource: 'bot', delegatorBotId: 1 },
        { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: { text: '主调度' } },
        { dispatchSource: 'user', delegatorBotId: 'primary' }, { delegatorBotId: 'primary' }
      ];
      for (let index = 0; index < invalid.length; index++) {
        const board = new tasks.TaskBoard();
        board.load([{ id: 'task_invalid_' + index, botId: 'worker', status: 'done', ...invalid[index] }]);
        assert.deepEqual(provenance(tasks.publicTask(board.list()[0])), {});
      }
    });

    await check('实际 depsFor 同 Bot 派单来源来自闭包，req/context 不能冒充派单者', async () => {
      const f = fresh();
      const forged = { dispatchSource: 'user', delegatorBotId: 'worker', delegatorBotName: '伪造来源' };
      const value = await f.deps().dispatch(request(forged), { botId: 'worker', ...forged,
        runId: 'run_owned', actionTaskId: 'action_owned', taskId: 'action_fallback', approvalId: 'approval_owned' });
      assert.equal(value.botId, 'primary');
      assert.deepEqual(provenance(value), { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '主调度' });
      assert.equal(value.parentRunId, 'run_owned'); assert.equal(value.parentTaskId, 'action_owned');
      assert.equal(value.dispatchApprovalId, 'approval_owned'); assert.equal(value.runId, value.id);
    });

    await check('实际 depsFor 跨 Bot 派单区分来源与目标，并在派单时保存名称快照', async () => {
      const f = fresh(), deps = f.deps();
      f.state.bots[0].name = '派单时的新名称';
      const value = await deps.dispatch(request({ botId: 'worker' }), { botId: 'worker', taskId: 'action_fallback' });
      f.state.bots[0].name = '后来名称';
      assert.equal(value.botId, 'worker'); assert.equal(value.botName, '执行员');
      assert.equal(value.parentTaskId, 'action_fallback');
      assert.deepEqual(provenance(value), { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '派单时的新名称' });
    });

    await check('直接 dispatch 没有来源闭包时不采信 req/context 的来源字段', async () => {
      const f = fresh(), forged = { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '伪造名称' };
      const value = await f.runtime.dispatch(request(forged), { botId: 'primary', ...forged });
      assert.deepEqual(provenance(value), {});
    });

    await check('主 Bot 权限仍由闭包验证，伪造 context 不能让普通 Bot 派单', async () => {
      const f = fresh(), deps = f.runtime.depsFor('worker', new Map(), new Set());
      assert.throws(() => deps.dispatch(request(), { botId: 'primary', dispatchSource: 'user' }), { code: 'SCOPE_DENIED' });
      assert.equal(f.board.list().length, 0);
    });

    await check('实际 tasks_dispatch 工具经用户批准后仍记录 Bot 来源和原审批关联', async () => {
      const f = fresh();
      let approvals = 0;
      const replies = [
        { message: { role: 'assistant', tool_calls: [{ id: 'call_dispatch', type: 'function', function: {
          name: 'tasks_dispatch', arguments: JSON.stringify(request({ botId: 'worker' }))
        } }] } },
        { message: { role: 'assistant', content: '派单已记录' } }
      ];
      const result = await runToolLoop({
        messages: [{ role: 'user', content: '请派单整理资料' }], deps: f.deps(), callModel: async () => replies.shift(),
        context: { botId: 'worker', dispatchSource: 'user', delegatorBotId: 'worker', delegatorBotName: '伪造名称',
          runId: 'run_tool_owned', actionTaskId: 'action_tool_owned' },
        approve: async () => { approvals++; return { ok: true, approvalId: 'approval_human' }; }
      });
      assert.equal(approvals, 1); assert.equal(result.calls[0].ok, true);
      const value = tasks.publicTask(f.board.list()[0]);
      assert.deepEqual(provenance(value), { dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '主调度' });
      assert.equal(value.parentRunId, 'run_tool_owned'); assert.equal(value.parentTaskId, 'action_tool_owned');
      assert.equal(value.dispatchApprovalId, 'approval_human');
    });

    await check('真实 UI IPC 白名单固定 user 并忽略伪造来源、关联和私密请求字段', async () => {
      const f = fresh(), req = request({ botId: 'worker' });
      f.state.bots[1].memory = personalMemory.applyPersonalMemory(f.state.bots[1].memory, 'worker', { profile: 'current host memory', expectedRevision: 0 });
      assert.equal(f.store.save(f.state).ok, true);
      for (const key of [...provenanceKeys, 'parentRunId', 'parentTaskId', 'dispatchApprovalId', 'sourceRunId', 'parentActionTaskId', 'prompt', 'key', 'persona', 'personalMemoryRevision']) {
        Object.defineProperty(req, key, { enumerable: true, get() { throw new Error('IPC 不应读取：' + key); } });
      }
      const result = await f.dispatch({}, req);
      assert.equal(result.ok, true);
      assert.deepEqual(provenance(result.task), { dispatchSource: 'user' });
      const raw = f.board.get(result.task.id);
      assert.equal(raw.personalMemoryRevision, personalMemory.personalMemoryRevision(f.state.bots[1].memory, 'worker'));
      assert.equal(raw.personalMemoryRevision, 1);
      for (const key of ['parentRunId', 'parentTaskId', 'dispatchApprovalId', 'sourceRunId', 'parentActionTaskId', 'key', 'persona']) assert.equal(Object.hasOwn(raw, key), false);
      assert.equal(result.task.botId, 'worker'); assert.equal(result.task.runId, result.task.id);
      assert.equal(Object.hasOwn(result.task, 'prompt'), false);
    });

    await check('主进程真实持久化函数保存 user/Bot 来源，冷启动继续公开相同 provenance', async () => {
      const f = fresh(), user = (await f.dispatch({}, request())).task;
      const bot = await f.deps().dispatch(request({ botId: 'worker' }), { runId: 'run_parent', actionTaskId: 'action_parent', approvalId: 'approval_parent' });
      const stored = JSON.parse(fs.readFileSync(path.join(f.dir, 'tasks.json'), 'utf8')).tasks;
      assert.deepEqual(provenance(stored.find(t => t.id === user.id)), provenance(user));
      assert.deepEqual(provenance(stored.find(t => t.id === bot.id)), provenance(bot));
      for (const before of [user, bot]) assert.equal(stored.find(t => t.id === before.id).personalMemoryRevision, 0);
      const cold = f.cold();
      for (const before of [user, bot]) assert.deepEqual(provenance(tasks.publicTask(cold.get(before.id))), provenance(before));
      const recovered = tasks.publicTask(cold.get(bot.id));
      assert.equal(recovered.parentRunId, 'run_parent'); assert.equal(recovered.parentTaskId, 'action_parent');
      assert.equal(recovered.dispatchApprovalId, 'approval_parent');
    });

    await check('删除来源 Bot 并冷启动后保留派单时名称快照', async () => {
      const f = fresh(), value = await f.deps().dispatch(request({ botId: 'worker' }), {});
      f.state.bots = f.state.bots.filter(bot => bot.id !== 'primary');
      assert.equal(f.store.save(f.state).ok, true);
      const coldState = new Store(f.dir).load();
      assert.equal(coldState.bots.some(bot => bot.id === 'primary'), false);
      assert.deepEqual(provenance(tasks.publicTask(f.cold().get(value.id))), {
        dispatchSource: 'bot', delegatorBotId: 'primary', delegatorBotName: '主调度'
      });
    });

    await check('旧数据即使带父 run、动作和人工审批关联，冷启动后来源仍 unknown', () => {
      const f = fresh(), legacy = tasks.newTask({ id: 'task_legacy', botId: 'worker', parentRunId: 'run_legacy',
        parentTaskId: 'action_legacy', dispatchApprovalId: 'approval_legacy' });
      legacy.status = 'done'; f.board.enqueue(legacy);
      const recovered = tasks.publicTask(f.cold().get(legacy.id));
      assert.deepEqual(provenance(recovered), {});
      assert.equal(recovered.parentRunId, 'run_legacy'); assert.equal(recovered.parentTaskId, 'action_legacy');
      assert.equal(recovered.dispatchApprovalId, 'approval_legacy');
    });
  } finally {
    for (const host of hosts) { try { await host.close(); } catch (_) {} }
    dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => {
  console.log(results.join('\n'));
  console.log('\n' + results.filter(line => line.startsWith('PASS')).length + '/' + results.length + ' passed');
  if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1;
});
