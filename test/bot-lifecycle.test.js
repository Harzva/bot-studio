'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { TaskBoard, newTask } = require('../src/tasks');
const { sessionBotId } = require('../src/agent-workspace-binding');

const turn = () => new Promise(resolve => setImmediate(resolve));
function helpers(board, state, extras = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf('\nfunction cancelInvalidToolRuns('), end = source.indexOf('\nfunction changeScreenControl(', start);
  return vm.runInNewContext(source.slice(start, end) + '\n({replaceCurrentState, assertTaskBot});', {
    require(name) {
      assert.equal(name, './src/claude-peer');
      return require('../src/claude-peer');
    },
    desktopTools:null,
    hardwareInputModes: null, jarvisDeliveryReview: null, weixinClawbotManager: null,
    organization: require('../src/organization'), unifiedWorkspaceServicePromise: null,
    projectAgentSessionThreadId: require('../src/unified-provenance').projectAgentSessionThreadId,
    board, currentState: state, streams: new Map(), toolRuns: new Map(), healthChecks: new Map(), agentRuntime: null,
    macComputerTurnAuthorities: new Map(), // No Mac turns are admitted here.
    // Reply speech is inactive and outside this lifecycle fixture.
    syncReplySpeechContext() {},
    codexHomeRuntime: null, trackExecution: pending => pending,
    supervisor: null, botServiceManager: null, feishuManager: null, superterminalManager: null, sessionBotId, console: { warn() {} }, ...extras
  });
}

async function run() {
  const results = [];
  async function test(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  }
  await test('删除状态取消运行与排队派单，其他Bot继续，迟到结果及重启不复活任务', async () => {
    const started = [], controls = new Map(); let persisted;
    const board = new TaskBoard({ persist: list => { persisted = JSON.parse(JSON.stringify(list)); },
      runner: (task, ctx) => new Promise(resolve => { started.push(task.id); controls.set(task.id, { signal: ctx.signal, resolve }); }) });
    const h = helpers(board, { primaryBotId: 'victim', bots: [{ id: 'victim' }, { id: 'survivor' }] });
    board.enqueue(newTask({ id: 'victim_running', botId: 'victim' }));
    board.enqueue(newTask({ id: 'victim_queued', botId: 'victim' }));
    board.enqueue(newTask({ id: 'survivor_task', botId: 'survivor' }));
    await turn(); assert.equal(board.get('victim_queued').status, 'queued');
    h.replaceCurrentState({ primaryBotId: 'survivor', bots: [{ id: 'survivor' }] });
    assert(controls.get('victim_running').signal.aborted); assert(!controls.get('survivor_task').signal.aborted);
    assert.equal(board.get('victim_queued').status, 'canceled');
    controls.get('victim_running').resolve({ text: 'late output must not be ingested' });
    controls.get('survivor_task').resolve({ text: 'independent work finished' }); await turn(); await turn();
    assert.deepEqual(started.sort(), ['survivor_task', 'victim_running']);
    assert.equal(board.get('victim_running').status, 'canceled'); assert.equal(board.get('victim_running').output, '');
    assert.equal(board.get('survivor_task').status, 'done');
    let replayed = 0; const restarted = new TaskBoard({ runner: () => { replayed++; } }); restarted.load(persisted); restarted.pump(); await turn();
    assert.equal(replayed, 0); assert.equal(restarted.get('victim_queued').status, 'canceled');
  });
  await test('取消记录保存失败时仍逐个中止已删除Bot，队列不因单个异常继续执行', async () => {
    const controls = new Map(); let failSave = false;
    const board = new TaskBoard({ persist: () => { if (failSave) throw new Error('disk unavailable'); },
      runner: (task, ctx) => new Promise(resolve => controls.set(task.id, { signal: ctx.signal, resolve })) });
    const h = helpers(board, { primaryBotId: 'a', bots: [{ id: 'a' }, { id: 'b' }] });
    board.enqueue(newTask({ id: 'a_running', botId: 'a' })); board.enqueue(newTask({ id: 'b_running', botId: 'b' }));
    board.enqueue(newTask({ id: 'a_queued', botId: 'a' })); await turn(); failSave = true;
    h.replaceCurrentState({ primaryBotId: null, bots: [] });
    assert(controls.get('a_running').signal.aborted); assert(controls.get('b_running').signal.aborted);
    assert(board.list().every(task => task.status === 'canceled'));
    failSave = false; controls.forEach(control => control.resolve({ text: 'late' })); await turn(); await turn();
    assert.equal(controls.size, 2);
  });
  await test('仅切换主角色不取消仍存在Bot的派单，删除后派发检查明确拒绝', async () => {
    const canceled = [], controller = new AbortController();
    const board = { list: () => [{ id: 'kept_task', botId: 'kept', status: 'running' }], cancel: id => canceled.push(id) };
    const h = helpers(board, { primaryBotId: 'kept', bots: [{ id: 'kept' }, { id: 'next' }] }, {
      streams: new Map([['old_primary_run', controller]]), toolRuns: new Map([['kept', { id: 'old_primary_run' }]]) });
    h.replaceCurrentState({ primaryBotId: 'next', bots: [{ id: 'kept' }, { id: 'next' }] });
    assert(controller.signal.aborted); assert.deepEqual(canceled, []); h.assertTaskBot({ botId: 'kept' });
    h.replaceCurrentState({ primaryBotId: 'next', bots: [{ id: 'next' }] });
    assert.deepEqual(canceled, ['kept_task']);
    assert.throws(() => h.assertTaskBot({ botId: 'kept' }), error => error.code === 'BOT_REMOVED');
  });
  await test('普通派单不依赖 Claude 授权，标记为 Claude 协作的任务无宿主授权时拒绝继续', async () => {
    const h = helpers(null, { primaryBotId:'kept', bots:[{id:'kept'}] });
    h.assertTaskBot({botId:'kept'});
    for(const extra of [
      {organizationAdmission:{claudeTextOnly:true}},
      {acceptedCommand:{scopeRef:'personal:organization:claude:closed'}}
    ])assert.throws(()=>h.assertTaskBot({botId:'kept',...extra}),{code:'CLAUDE_PEER_CHANGED'});
  });
  await test('删除Bot中止直接CLI/API与健康检测，角色切换保留独立对话', async () => {
    const cli = new AbortController(), api = new AbortController(), survivor = new AbortController(), health = new AbortController();
    cli.botId = 'victim'; api.botId = 'victim'; survivor.botId = 'survivor';
    const streams = new Map([['cli', cli], ['api', api], ['survivor', survivor]]);
    const h = helpers(null, { primaryBotId: 'victim', bots: [{ id: 'victim' }, { id: 'survivor' }] },
      { streams, healthChecks: new Map([['victim', health]]) });
    h.replaceCurrentState({ primaryBotId: 'survivor', bots: [{ id: 'victim' }, { id: 'survivor' }] });
    assert(!cli.signal.aborted); assert(!api.signal.aborted); assert(!health.signal.aborted);
    h.replaceCurrentState({ primaryBotId: 'survivor', bots: [{ id: 'survivor' }] });
    assert(cli.signal.aborted); assert(api.signal.aborted); assert(health.signal.aborted); assert(!survivor.signal.aborted);
  });
  await test('退出封闭执行入口，普通状态读取不依赖执行许可', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
    const start = source.indexOf('function assertExecutionOpen('), end = source.indexOf('function withBotActivity(', start);
    assert(start > 0 && end > start);
    const context = vm.createContext({ executionClosing: false, profileWriteBlocked: false });
    const guard = vm.runInContext(source.slice(start, end) + '\nassertExecutionOpen', context);
    guard(); context.executionClosing = true;
    assert.throws(guard, error => error.code === 'APP_SHUTTING_DOWN');
    assert.throws(guard, /重新打开/);
    context.executionClosing = false; context.profileWriteBlocked = true;
    assert.throws(guard, error => error.code === 'META_PROFILE_RECOVERY_REQUIRED');
  });
  await test('删除状态统一清理闲置ACP、持久会话与排队CLI，保留其他Bot的会话', async () => {
    const reset = [];
    const runtime = Object.assign(new (require('../src/agent-runtime').AgentRuntime)(), { sessions: new Map([['desktop:victim', {}], ['desktop:survivor', {}]]),
      saved: { 'telegram:victim:123': {}, 'telegram:survivor:456': {} },
      operations: new Set([{ key: 'desktop:victim' }, { key: 'desktop:queued' }]),
      cleanupFailures: new Map([['oneshot:victim', new Error('owned cleanup pending')]]),
      reset: async key => { reset.push(key); } });
    const h = helpers(null, { bots: [{ id: 'victim' }, { id: 'survivor' }, { id: 'queued' }] }, { agentRuntime: runtime });
    h.replaceCurrentState({ primaryBotId: 'survivor', bots: [{ id: 'survivor' }] });
    assert.deepEqual(reset.sort(), ['desktop:queued', 'desktop:victim', 'oneshot:victim', 'telegram:victim:123']);
  });
  await test('删除或切换执行位置关闭该Bot终端和Codex Home会话，主角色切换保留', async () => {
    const disposed = [], resetHomes = [];
    const h = helpers(null, { primaryBotId: 'a', bots: [{ id: 'a', executionLocation: 'local' }, { id: 'b', executionLocation: 'local' }] }, {
      superterminalManager: { disposeBot: async id => { disposed.push(id); } },
      codexHomeRuntime: { resetBot: async id => { resetHomes.push(id); } }
    });
    h.replaceCurrentState({ primaryBotId: 'b', bots: [{ id: 'a', executionLocation: 'local' }, { id: 'b', executionLocation: 'local' }] });
    assert.deepEqual(disposed, []);
    assert.deepEqual(resetHomes, []);
    h.replaceCurrentState({ primaryBotId: 'b', bots: [{ id: 'a', executionLocation: 'node' }, { id: 'b', executionLocation: 'local' }] });
    assert.deepEqual(disposed, ['a']);
    assert.deepEqual(resetHomes, ['a']);
    h.replaceCurrentState({ primaryBotId: 'a', bots: [{ id: 'a', executionLocation: 'node' }] });
    assert.deepEqual(disposed, ['a', 'b']);
    assert.deepEqual(resetHomes, ['a', 'b']);
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; });
