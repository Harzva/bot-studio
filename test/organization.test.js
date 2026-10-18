'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const organization = require('../src/organization');
const { TaskBoard, newTask } = require('../src/tasks');
const { Store } = require('../src/store');
const turn = () => new Promise(resolve => setImmediate(resolve));
async function run() {
  const results = [];
  async function test(name, fn) { try { await fn(); results.push('PASS | 组织模式：' + name); } catch (error) { results.push('FAIL | 组织模式：' + name + ' → ' + error.stack); } }
  await test('显示模式只在明确开启且匹配主身份时加入协调指令，未开工具只规划', async () => {
    const primary = { id: 'brain', toolsEnabled: false }, worker = { id: 'worker', toolsEnabled: true };
    const state = { orgMinimal: true, primaryBotId: primary.id };
    assert(organization.isOrganizationTurn(state, primary)); assert(!organization.isOrganizationTurn(state, worker));
    assert(!organization.isOrganizationTurn({ ...state, orgMinimal: 'true' }, primary));
    assert.equal(organization.instructions(state, worker, true), '');
    const planning = organization.instructions(state, primary, false); assert.match(planning, /只能对话和规划/); assert.match(planning, /不能宣称/);
    const executing = organization.instructions(state, primary, true); assert.match(executing, /bots_list/); assert.match(executing, /tasks_dispatch/); assert.match(executing, /tasks_wait/);
    assert.match(executing, /拒绝后不要重试/); assert.match(executing, /其它独立任务继续/); assert.equal(primary.toolsEnabled, false);
  });
  await test('停止主轮取消其正在运行和排队子任务，独立任务继续且迟到结果不复活', async () => {
    const controls = new Map(), starts = []; let saved;
    const board = new TaskBoard({ limits: { parallel: 2 }, persist: list => { saved = JSON.parse(JSON.stringify(list)); },
      runner: (task, ctx) => new Promise(resolve => { starts.push(task.id); controls.set(task.id, { resolve, signal: ctx.signal }); }) });
    for (const task of [
      { id: 'owned_run', botId: 'alpha', parentRunId: 'brain_turn' },
      { id: 'owned_queue', botId: 'alpha', parentRunId: 'brain_turn' },
      { id: 'independent', botId: 'beta', parentRunId: 'other_turn' }
    ]) board.enqueue(newTask(task));
    await turn(); assert.equal(board.get('owned_queue').status, 'queued');
    assert.equal(organization.cancelDelegatedTasks(board, 'brain_turn'), 2);
    assert(controls.get('owned_run').signal.aborted); assert(!controls.get('independent').signal.aborted);
    controls.get('owned_run').resolve({ text: 'late ignored' }); controls.get('independent').resolve({ text: 'independent complete' });
    await turn(); await turn();
    assert.deepEqual(starts.sort(), ['independent', 'owned_run']); assert.equal(board.get('owned_run').output, '');
    assert.equal(board.get('owned_queue').status, 'canceled'); assert.equal(board.get('independent').status, 'done');
    let replayed = 0; const cold = new TaskBoard({ runner: () => { replayed++; } }); cold.load(saved); cold.pump(); await turn(); assert.equal(replayed, 0);
  });
  await test('单个取消保存失败仍中止其它本轮子任务，空来源不批量取消', async () => {
    const signals = []; let fail = false;
    const board = new TaskBoard({ persist: () => { if (fail) throw Error('owned disk failure'); },
      runner: (_task, ctx) => new Promise(resolve => { signals.push({ signal: ctx.signal, resolve }); }) });
    board.enqueue(newTask({ id: 'a', botId: 'a', parentRunId: 'round' })); board.enqueue(newTask({ id: 'b', botId: 'b', parentRunId: 'round' })); await turn();
    assert.equal(organization.cancelDelegatedTasks(board, ''), 0); assert(signals.every(control => !control.signal.aborted));
    fail = true; const failures = []; organization.cancelDelegatedTasks(board, 'round', error => failures.push(error.message));
    assert.equal(failures.length, 2); assert(signals.every(control => control.signal.aborted));
    fail = false; signals.forEach(control => control.resolve({ text: 'late' })); await turn(); await turn(); assert(board.list().every(task => task.status === 'canceled'));
  });
  await test('原会话身份跨Store重启保留，恢复目标删除后只清引用不影响Bot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-organization-store-'));
    try {
      const store = new Store(dir), state = { bots: [{ id: 'brain', messages: [] }, { id: 'worker', messages: [{ role: 'user', text: 'keep' }] }],
        primaryBotId: 'brain', activeId: 'brain', orgMinimal: true, orgPreviousActiveId: 'worker' };
      assert(store.save(state).ok); const loaded = new Store(dir).load(); assert.equal(loaded.orgPreviousActiveId, 'worker'); assert.equal(loaded.bots[1].messages[0].text, 'keep');
      state.bots.pop(); assert(store.save(state).ok); const pruned = store.load(); assert.equal(pruned.orgPreviousActiveId, null); assert.equal(pruned.bots[0].id, 'brain');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  return results;
}
module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(line => line.startsWith('FAIL'))) process.exitCode = 1; });
