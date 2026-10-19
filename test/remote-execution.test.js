'use strict';
const assert = require('assert');
const { RemoteExecution, connectionKey, validateRemoteExecution } = require('../src/remote-execution');
const { newTask, publicTask, TaskBoard } = require('../src/tasks');
const { DesktopTools } = require('../src/desktop-tools');
const delegation = require('../src/delegation');
const agentDriver = require('../src/agent-driver');

function fixture() {
  const bot = { id: 'node_bot', name: 'Node Bot', model: 'fixture-model', toolsEnabled: true, executionLocation: 'node' };
  const plan = delegation.planApiDispatch(bot, { apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:1/v1', model: bot.model },
    agentDriver.describeAgentDriver('legacy'), { mode: 'browser', screenDriverId: 'chromium-browser' });
  const host = { id: 'local_11111111-1111-4111-8111-111111111111' };
  const calls = [], events = [];
  let submitted = 0, networkBroken = false;
  const client = { url: 'http://127.0.0.1:4718', token: 'private-fixture',
    executionDescribe: async () => ({ ok: true, available: true, host, bots: [{ id: bot.id, plan }] }),
    executionOpen: async () => ({ ok: true, sessionId: 'session_fixture', leaseMs: 30000 }),
    executionClose: async () => ({ ok: true }), executionHeartbeat: async () => ({ ok: !networkBroken, message: '断线' }),
    executionEvents: async () => ({ ok: true, events, cursor: 20 }),
    executionSubmit: async input => { calls.push(input); submitted++; return { ok: true, task: { id: 'remote_task', botId: bot.id, hostId: host.id } }; },
    executionTask: async () => ({ ok: true, task: { id: 'remote_task', botId: bot.id, hostId: host.id, status: 'done', output: '来自真实节点的结果', completionStatus: 'not-required' } }),
    executionCancel: async () => ({ ok: true }),
    executionScreen: async (botId, op, body) => { calls.push({ botId, op, body }); return { ok: true, hostId: host.id }; },
    executionApprove: async (...args) => { calls.push(args); return { ok: true }; }
  };
  const forwarded = [];
  const bridge = new RemoteExecution({ getClient: () => client, pollMs: 10000, onEvent: (channel, payload) => forwarded.push({ channel, payload }) });
  return { bot, plan, host, client, bridge, calls, forwarded, events, count: () => submitted, breakNetwork: () => { networkBroken = true; } };
}
async function run() {
  const results = [];
  const check = async (name, fn) => { let f; try { f = fixture(); await fn(f); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.stack); } finally { await f?.bridge.disconnect(); } };
  await check('节点派单固定自己的模型计划；公开记录不含连接指纹和凭据', async f => {
    await f.bridge.connect();
    const d = f.bridge.plan(f.bot.id);
    assert.strictEqual(d.apiExecution.model, f.bot.model);
    const task = newTask({ botId: f.bot.id, executorKind: 'remote', transport: 'node', model: f.bot.model,
      remoteExecution: d, hostId: d.hostId, screenDriverId: d.screenDriverId, instruction: '读取网页', dispatchSource: 'user' });
    task.runId = task.id;
    const safe = JSON.stringify(publicTask(task));
    assert(!safe.includes(d.connectionKey)); assert(!safe.includes(f.client.token));
    const persisted = [];
    const output = await f.bridge.run(task, { signal: new AbortController().signal, save: () => persisted.push(JSON.parse(JSON.stringify(task))) });
    assert.strictEqual(output.text, '来自真实节点的结果'); assert.strictEqual(f.count(), 1);
    assert.strictEqual(persisted[0].remoteSubmission, 'sending'); assert.strictEqual(persisted[1].remoteTaskId, 'remote_task');
    assert.strictEqual(f.calls[0].requestId, task.id); assert.deepStrictEqual(f.calls[0].apiExecution, d.apiExecution);
  });
  await check('节点地址或令牌改变不会把旧任务移到其他主机', async f => {
    await f.bridge.connect(); const descriptor = f.bridge.plan(f.bot.id);
    f.client.token = 'rotated-fixture';
    assert.throws(() => f.bridge._live(descriptor), /断开/); assert.strictEqual(f.count(), 0);
    assert.notStrictEqual(connectionKey(f.client), descriptor.connectionKey);
  });
  await check('同 ID Bot 的节点绑定阻止跨主机派单、屏幕、审计与授权串台', async f => {
    f.bridge.getBotHost = () => 'local_other_host';
    f.events.push({channel:'tool:event',payload:{botId:f.bot.id,type:'started'}});
    f.events.push({channel:'screen:update',payload:{screens:[{botId:f.bot.id}]}});
    f.events.push({channel:'tool:approval',payload:{id:'foreign',botId:f.bot.id,sourceTaskId:'node_task',sessionId:'session_fixture'}});
    f.client.executionEvents = async () => ({ok:true,events:f.events,approvals:[{id:'foreign_list',botId:f.bot.id,sourceTaskId:'node_task',sessionId:'session_fixture'}]});
    f.client.executionScreens = async () => ({ok:true,screens:[{botId:f.bot.id}]});
    await f.bridge.connect();
    assert.throws(() => f.bridge.plan(f.bot.id), error => error.code === 'REMOTE_TARGET_MISMATCH');
    await assert.rejects(f.bridge.screen(f.bot.id,'status'), error => error.code === 'REMOTE_TARGET_MISMATCH');
    await assert.rejects(f.bridge.audit(f.bot.id), error => error.code === 'REMOTE_TARGET_MISMATCH');
    assert.deepStrictEqual(await f.bridge.screens(),[]);assert.strictEqual(f.forwarded.length,1);assert.deepStrictEqual(f.forwarded[0].payload.screens,[]);assert.strictEqual(f.bridge.approvals.size,0);assert.strictEqual(f.calls.length,0);
    f.bridge.approvals.set('stale',{botId:f.bot.id});await assert.rejects(f.bridge.approve('stale',true),error=>error.code==='REMOTE_TARGET_MISMATCH');assert.strictEqual(f.calls.length,0);
    f.bridge.getBotHost = () => f.host.id;assert(f.bridge.plan(f.bot.id));
  });
  await check('提交响应丢失只提交一次，并保留 unknown 记录供核查', async f => {
    await f.bridge.connect(); const d = f.bridge.plan(f.bot.id);
    f.client.executionSubmit = async input => { f.calls.push(input); return { ok: false, message: '响应丢失' }; };
    const task = { id: 'task_unknown', botId: f.bot.id, remoteExecution: d, timeoutMs: 1000 };
    await assert.rejects(f.bridge.run(task, { save() {} }), /未自动重派/);
    assert.strictEqual(task.remoteSubmission, 'unknown'); assert.strictEqual(f.calls.length, 1);
    await assert.rejects(f.bridge.run(task, { save() {} }), /已经提交过/); assert.strictEqual(f.calls.length, 1);
  });
  await check('旧屏幕身份逐字段原样发送，不用最新状态代替用户画面', async f => {
    await f.bridge.connect();
    const target = { hostId: f.host.id, screenDriverId: 'chromium-browser', screenId: 'screen_old', generation: 4, inputRevision: 9 };
    await f.bridge.screen(f.bot.id, 'input', { ...target, botId: f.bot.id, persist: true, action: { type: 'click', x: 1, y: 2 } });
    assert.deepStrictEqual(f.calls.at(-1).body, { ...target, action: { type: 'click', x: 1, y: 2 }, sessionId: 'session_fixture' });
    await assert.rejects(f.bridge.screen(f.bot.id, 'input', { ...target, hostId: 'local_other' }), /主机已变化/);
  });
  await check('断线使授权失效且不自动打开控制会话', async f => {
    await f.bridge.connect(); f.bridge.approvals.set('approval_old', { botId: f.bot.id, runId: 'run_old' });
    f.bridge._lost(new Error('连接断开')); assert.strictEqual(f.bridge.status().connected, false);
    assert.strictEqual(f.bridge.approvals.size, 0); assert.strictEqual(f.forwarded.at(-1).payload.ok, false);
    assert.strictEqual((await f.bridge.approve('approval_old', true)).ok, false);
  });
  await check('代理保留父子轮次，Node 原始身份单独记录', async f => {
    const proxy = { id: 'proxy_task', runId: 'proxy_run', parentRunId: 'brain_run', parentTaskId: 'brain_action', dispatchApprovalId: 'dispatch_ok' };
    f.bridge.proxies.set('node_task', proxy);
    const mapped = f.bridge._map({ sourceTaskId: 'node_task', runId: 'node_run', botId: f.bot.id });
    assert.strictEqual(mapped.sourceTaskId, 'proxy_task'); assert.strictEqual(mapped.runId, 'proxy_run');
    assert.strictEqual(mapped.remoteRunId, 'node_run'); assert.strictEqual(mapped.parentRunId, 'brain_run');
  });
  await check('远程 Bot 派单在本机模型和执行器检查前分流，无本机回退', async f => {
    const dt = new DesktopTools({ getState: () => ({ bots: [f.bot], primaryBotId: f.bot.id }),
      remoteDispatch: bot => ({ id: 'proxy_task', botId: bot.id }),
      prepareApiDispatch: () => { throw new Error('不应读取本机凭据'); } });
    assert.strictEqual((await dt.dispatch({ botId: f.bot.id, instruction: '读取页面', mode: 'browser' })).id, 'proxy_task');
    delete dt.remoteDispatch;
    await assert.rejects(dt.dispatch({ botId: f.bot.id, instruction: '读取页面', mode: 'browser' }), /节点尚未连接/);
  });
  await check('重启不会重新提交远程排队或运行任务', async f => {
    const board = new TaskBoard({ runner: () => { throw new Error('不应重跑'); } });
    board.load([{ id: 'proxy_restart', botId: f.bot.id, status: 'running', executorKind: 'remote', transport: 'node', remoteSubmission: 'sending' }]);
    assert.strictEqual(board.get('proxy_restart').status, 'interrupted'); assert.strictEqual(f.count(), 0);
    assert.throws(() => validateRemoteExecution({ version: 1 }), /固定的节点归属/);
  });
  await check('远程接单后本机保存失败立即取消节点任务，不留下无人跟踪执行', async f => {
    await f.bridge.connect(); const d = f.bridge.plan(f.bot.id); let canceled = 0, saved = 0;
    f.client.executionCancel = async () => { canceled++; return { ok: true }; };
    const task = { id: 'save_failed_task', botId: f.bot.id, remoteExecution: d };
    await assert.rejects(f.bridge.run(task, { save() { if (++saved === 2) throw Error('磁盘失败'); } }), /磁盘失败/);
    assert.strictEqual(canceled, 1); assert.strictEqual(task.remoteCancelPending, true); assert.strictEqual(f.bridge.proxies.size, 0);
  });
  await check('重连先取消离线已取消、中断和提交结果不确定的任务，再开放审批', async f => {
    await f.bridge.connect(); const d = f.bridge.plan(f.bot.id); await f.bridge.disconnect();
    const stale = ['canceled', 'interrupted', 'failed'].map((status, index) => ({ id: 'proxy_' + index, botId: f.bot.id,
      executorKind: 'remote', remoteExecution: d, status, remoteCancelPending: true }));
    f.bridge.getTasks = () => stale; const order = [];
    f.client.executionTasks = async () => ({ ok: true, tasks: stale.map((task, i) => ({ id: 'node_' + i, requestId: task.id, status: 'running', hostId: d.hostId, botId: f.bot.id })) });
    f.client.executionCancel = async id => { order.push(id); assert.strictEqual(f.bridge.status().connected, false); return { ok: true }; };
    await f.bridge.connect(); assert.deepStrictEqual(order, ['node_0', 'node_1', 'node_2']);
    assert(stale.every(task => task.remoteCancelPending === false)); assert.strictEqual(f.count(), 0);
  });
  await check('旧屏幕列表响应不能关闭重连后的新会话', async f => {
    await f.bridge.connect(); let finish;
    f.client.executionScreens = () => new Promise(resolve => { finish = resolve; });
    const pending = f.bridge.screens(); await f.bridge.connect();
    finish({ ok: false, message: '旧请求失效' }); await assert.rejects(pending, /连接已变化/);
    assert.strictEqual(f.bridge.status().connected, true);
  });
  await check('有次数上限或页面条件的主脑任务跨节点在入队前拒绝', async f => {
    const fs = require('fs'), vm = require('vm'), path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const start = source.indexOf('function dispatchRemote('), end = source.indexOf('\nasync function workbenchScreenList', start);
    await f.bridge.connect(); const parent = { botId: 'brain', runIds: ['brain_run'], contract: { rules: [{ screenBotId: 'brain', limits: { click: 1 } }], postconditions: [] } };
    let queued = 0;
    const dispatch = vm.runInNewContext(source.slice(start, end) + '\ndispatchRemote', { assertExecutionOpen() {}, remoteExecution: f.bridge,
      tasksLib: require('../src/tasks'), contractForDispatch: require('../src/action-contract').contractForDispatch,
      actionLedger: { inspect: () => parent }, board: { enqueue: () => queued++ } });
    const ctx = { runId: 'brain_run', actionTaskId: 'brain_action', approvalId: 'approved' };
    for (const contract of [{ rules: parent.contract.rules, postconditions: [] }, { rules: [], postconditions: [{ kind: 'text-includes' }] }]) {
      parent.contract = contract;
      assert.throws(() => dispatch(f.bot, { instruction: '只读取标题', mode: 'browser' }, ctx, { id: 'brain' }), error => error.code === 'REMOTE_BUDGET_NOT_SUPPORTED');
    }
    assert.strictEqual(queued, 0); assert.strictEqual(f.count(), 0);
  });
  await check('历史裁剪保留离线取消和提交不确定记录，核查后才允许归档', async f => {
    const { pruneTasks } = require('../src/tasks');
    const pending = { id: 'pending_cancel', botId: f.bot.id, status: 'canceled', remoteCancelPending: true, createdAt: 1 };
    const unknown = { id: 'unknown_submit', botId: f.bot.id, status: 'failed', remoteSubmission: 'unknown', createdAt: 2 };
    const ended = Array.from({ length: 40 }, (_, i) => ({ id: 'ended_' + i, botId: f.bot.id, status: 'done', createdAt: i + 10 }));
    assert(pruneTasks([pending, unknown, ...ended], 30).some(t => t.id === pending.id));
    assert(pruneTasks([pending, unknown, ...ended], 30).some(t => t.id === unknown.id));
    pending.remoteCancelPending = false; unknown.remoteSubmission = 'reconciled';
    assert(!pruneTasks([pending, unknown, ...ended], 30).some(t => [pending.id, unknown.id].includes(t.id)));
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); process.exitCode = results.some(s => s.startsWith('FAIL')) ? 1 : 0; });
