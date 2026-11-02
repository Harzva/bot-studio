'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ActionLedger } = require('../src/action-ledger');
const { ToolHistory } = require('../src/tool-history');
const { newTask, publicTask, TaskBoard } = require('../src/tasks');
const { selectDataDirectory } = require('../src/migration');

const origin = { hostId: 'local_10000000-0000-4000-8000-000000000001', screenDriverId: 'chromium-browser' };
const contract = { version: 1, rules: [{ screenBotId: 'bot_a', limits: { click: 2 } }], postconditions: [] };
const create = (ledger, extra = {}) => ledger.open({ botId: 'bot_a', sourceMessageId: 'user_a', runId: 'run_a', contract, ...origin, ...extra });
const action = (extra = {}) => ({ screenBotId: 'bot_a', type: 'click', ...origin, screenId: 'screen_a', generation: 2,
  inputRevision: 3, approvalId: 'approval_a', callId: 'call_a', runId: 'run_a', ...extra });
const reject = (fn, code) => assert.throws(fn, error => error.code === code);

async function run() {
  const results = [], dirs = [];
  const fresh = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-lineage-')); dirs.push(dir); return dir; };
  const check = (name, fn) => { try { fn(); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.stack); } };
  try {
    check('持久任务、预留、审批和实际屏幕的关联跨重启保留，未决输入仍占用', () => {
      const dir = fresh(), ledger = new ActionLedger(dir), task = create(ledger);
      const reservation = ledger.reserve(task.id, action());
      assert.equal(reservation.hostId, origin.hostId); assert.equal(reservation.screenDriverId, origin.screenDriverId);
      assert.equal(reservation.screenId, 'screen_a'); assert.equal(reservation.approvalId, 'approval_a');
      assert.equal(reservation.generation, 2); assert.equal(reservation.inputRevision, 3);
      const restarted = new ActionLedger(dir), saved = restarted.inspect(task.id);
      assert.equal(restarted.locked, false); assert.equal(saved.status, 'interrupted');
      assert.equal(saved.hostId, origin.hostId); assert.equal(saved.reservations[0].state, 'unknown');
      assert.equal(saved.reservations[0].id, reservation.id); assert.equal(saved.remaining[0].remaining, 1);
      assert.equal(fs.statSync(ledger.file).mode & 0o777, 0o600);
    });
    check('显式不同主机或后端在预留前拒绝，不消费预算也不修改原任务', () => {
      const dir = fresh(), ledger = new ActionLedger(dir), task = create(ledger), before = fs.readFileSync(ledger.file, 'utf8');
      for (const changed of [{ hostId: 'local_other' }, { screenDriverId: 'unknown-driver' }]) {
        reject(() => ledger.preflight(task.id, action(changed)), 'ACTION_EXECUTION_SCOPE_DENIED');
        reject(() => ledger.reserve(task.id, action(changed)), 'ACTION_EXECUTION_SCOPE_DENIED');
      }
      assert.equal(fs.readFileSync(ledger.file, 'utf8'), before); assert.equal(ledger.inspect(task.id).reservations.length, 0);
    });
    check('预留可继承已固定的主机归属，但无法把输入正文塞进责任记录', () => {
      const ledger = new ActionLedger(fresh()), task = create(ledger);
      const reservation = ledger.reserve(task.id, { screenBotId: 'bot_a', type: 'click', text: 'private-input', dataUrl: 'private-frame' });
      assert.equal(reservation.hostId, origin.hostId); assert.equal(reservation.screenDriverId, origin.screenDriverId);
      const bytes = fs.readFileSync(ledger.file, 'utf8'); assert(!bytes.includes('private-input')); assert(!bytes.includes('private-frame'));
    });
    check('半份执行归属、非法屏幕标识和负数控制序号不能进入预留', () => {
      const ledger = new ActionLedger(fresh());
      reject(() => create(ledger, { screenDriverId: undefined }), 'BAD_EXECUTION_LINEAGE');
      const task = create(ledger);
      for (const bad of [{ generation: -1 }, { inputRevision: 1.5 }, { screenId: '../screen' }, { approvalId: 'contains spaces' }]) {
        assert.throws(() => ledger.reserve(task.id, action(bad)));
      }
      assert.equal(ledger.inspect(task.id).reservations.length, 0);
    });
    check('同一任务恢复只沿用原主机与后端，原已花费次数不会重授', () => {
      const dir = fresh(), ledger = new ActionLedger(dir), task = create(ledger);
      const first = ledger.reserve(task.id, action()); ledger.settle(task.id, first.id, { state: 'applied' });
      ledger.finish(task.id, { status: 'needs-review' });
      const restarted = new ActionLedger(dir);
      reject(() => create(restarted, { runId: 'run_bad', resumeTaskId: task.id, hostId: 'local_other' }), 'ACTION_EXECUTION_SCOPE_DENIED');
      const resumed = create(restarted, { runId: 'run_b', resumeTaskId: task.id });
      assert.equal(resumed.id, task.id); assert.equal(resumed.hostId, origin.hostId); assert.equal(resumed.remaining[0].remaining, 1);
      const second = restarted.reserve(task.id, action({ runId: 'run_b' })); assert.equal(second.runId, 'run_b');
      reject(() => restarted.preflight(task.id, action()), 'ACTION_BUDGET_EXCEEDED');
    });
    check('0.0.6原始账目保持已知与未知额度，历史归属不回填为本机', () => {
      const dir = fresh();
      const old = { version: 1, tasks: [{ id: 'action_old', botId: 'bot_a', sourceMessageId: 'user_old', runId: 'run_old', runIds: ['run_old'],
        status: 'needs-review', startedAt: 1, updatedAt: 3, contract, reservations: [
          { id: 'effect_one', screenBotId: 'bot_a', type: 'click', units: 1, runId: 'run_old', callId: 'one', state: 'applied', createdAt: 1, updatedAt: 2 },
          { id: 'effect_two', screenBotId: 'bot_a', type: 'click', units: 1, runId: 'run_old', callId: 'two', state: 'unknown', createdAt: 2, updatedAt: 3 }
        ] }] };
      fs.writeFileSync(path.join(dir, 'action-tasks.json'), JSON.stringify(old), { mode: 0o600 });
      const ledger = new ActionLedger(dir), before = fs.readFileSync(ledger.file, 'utf8'); assert.equal(ledger.locked, false);
      const saved = ledger.inspect('action_old'); assert.equal(saved.remaining[0].remaining, 0); assert(saved.hasUnknownEffects);
      assert(!Object.hasOwn(saved, 'hostId')); assert(!Object.hasOwn(saved.reservations[0], 'hostId'));
      assert.equal(fs.readFileSync(ledger.file, 'utf8'), before);
      reject(() => ledger.open({ botId: 'bot_a', sourceMessageId: 'user_old', runId: 'run_new', resumeTaskId: 'action_old', ...origin }), 'ACTION_EXECUTION_SCOPE_DENIED');
      const resumed = ledger.open({ botId: 'bot_a', sourceMessageId: 'user_old', runId: 'run_new', resumeTaskId: 'action_old' });
      assert(!Object.hasOwn(resumed, 'hostId')); reject(() => ledger.reserve(resumed.id, { screenBotId: 'bot_a', type: 'click' }), 'ACTION_BUDGET_EXCEEDED');
    });
    check('旧未知归属任务不能在后续预留时补写本机事实', () => {
      const ledger = new ActionLedger(fresh()), task = create(ledger, { hostId: undefined, screenDriverId: undefined });
      reject(() => ledger.reserve(task.id, action()), 'ACTION_EXECUTION_SCOPE_DENIED');
      assert.equal(ledger.inspect(task.id).reservations.length, 0); assert(!Object.hasOwn(ledger.inspect(task.id), 'hostId'));
    });
    check('落盘后的任务与动作执行归属矛盾会锁账，不生成新余额', () => {
      const dir = fresh(), ledger = new ActionLedger(dir), task = create(ledger); ledger.reserve(task.id, action());
      const d = JSON.parse(fs.readFileSync(ledger.file)); d.tasks[0].reservations[0].hostId = 'local_forged'; fs.writeFileSync(ledger.file, JSON.stringify(d));
      const restarted = new ActionLedger(dir); assert(restarted.locked);
      reject(() => create(restarted, { sourceMessageId: 'new_message' }), 'ACTION_LEDGER_UNAVAILABLE');
    });
    check('审计保留完整安全责任链，冷启动不丢关联且不记录截图与输入', () => {
      const dir = fresh(), history = new ToolHistory(dir);
      history.begin({ id: 'run_a', botId: 'bot_a', taskId: 'action_a', actionTaskId: 'action_a', sourceMessageId: 'user_a', ...origin });
      history.record({ runId: 'run_a', botId: 'bot_a', taskId: 'action_a', actionTaskId: 'action_a', ...origin,
        type: 'approval', approvalId: 'approval_a', reservationId: 'effect_a', screenBotId: 'bot_a', screenId: 'screen_a', generation: 2,
        inputRevision: 3, decision: 'denied', data: { observedRevision: 2, paintSequence: 7, text: 'private-text', dataUrl: 'private-frame' },
        args: { apiKey: 'private-key', content: 'private-content' } });
      const restarted = new ToolHistory(dir), run = restarted.list().runs[0], event = restarted.list().events[0];
      assert.equal(run.status, 'interrupted'); assert.equal(run.taskId, 'action_a'); assert.equal(run.hostId, origin.hostId);
      assert.equal(run.sourceMessageId, 'user_a'); assert.equal(event.approvalId, 'approval_a'); assert.equal(event.reservationId, 'effect_a');
      assert.equal(event.screenId, 'screen_a'); assert.equal(event.generation, 2); assert.equal(event.inputRevision, 3);
      assert.equal(event.observedRevision, 2); assert.equal(event.paintSequence, 7); assert.equal(event.decision, 'denied');
      const bytes = fs.readFileSync(history.file, 'utf8'); for (const secret of ['private-key', 'private-content', 'private-text', 'private-frame']) assert(!bytes.includes(secret));
    });
    check('审计不把无效责任标识或控制序号当作可信事实', () => {
      const h = new ToolHistory(fresh());
      const run = h.begin({ id: 'run_a', botId: 'bot_a', hostId: '../host', taskId: 'unsafe task' });
      const e = h.record({ type: 'result', hostId: 'unsafe host', screenId: 'data:image/png', generation: -1, inputRevision: 2.5, data: { paintSequence: 4 } });
      assert(!Object.hasOwn(run, 'hostId')); assert(!Object.hasOwn(run, 'taskId')); assert(!Object.hasOwn(e, 'hostId'));
      assert(!Object.hasOwn(e, 'screenId')); assert(!Object.hasOwn(e, 'generation')); assert(!Object.hasOwn(e, 'inputRevision')); assert.equal(e.paintSequence, 4);
    });
    check('派单保存原任务ID和执行归属，公开投影不包含任务prompt', () => {
      const task = newTask({ id: 'task_a', botId: 'bot_a', runId: 'task_a', ...origin, prompt: 'private-prompt' });
      const out = publicTask(task); assert.equal(out.runId, task.id); assert.equal(out.hostId, origin.hostId); assert(!('prompt' in out));
      const board = new TaskBoard({ persist: () => {}, runner: () => { throw new Error('unexpected replay'); } }); board.load([task]);
      assert.equal(board.get(task.id).status, 'interrupted'); assert.equal(board.get(task.id).hostId, origin.hostId);
      const old = newTask({ id: 'task_old', botId: 'bot_a' }); board.load([old]);
      assert(!Object.hasOwn(board.get('task_old'), 'hostId')); assert(!Object.hasOwn(publicTask(board.get('task_old')), 'runId'));
      assert.throws(() => newTask({ botId: 'bot_a', hostId: '../host' }));
    });
    check('子派单持久关联父任务、父轮次与原批准，人工派单不伪造批准事实', () => {
      const parent = { parentRunId: 'parent_run', parentTaskId: 'action_parent', dispatchApprovalId: 'approval_dispatch' };
      const child = newTask({ id: 'task_child', runId: 'task_child', botId: 'bot_child', hostId: origin.hostId, ...parent, prompt: 'private-parent-context' });
      const published = publicTask(child);
      for (const [key, value] of Object.entries(parent)) assert.equal(published[key], value);
      assert(!('prompt' in published)); assert(!Object.hasOwn(published, 'screenDriverId'));
      let stored;
      const board = new TaskBoard({ persist: tasks => { stored = JSON.parse(JSON.stringify(tasks)); } }); board.load([child]);
      const recovered = new TaskBoard(); recovered.load(stored);
      for (const [key, value] of Object.entries(parent)) assert.equal(recovered.get(child.id)[key], value);
      const dir = fresh(), audit = new ToolHistory(dir);
      audit.begin({ id: child.runId, taskId: child.id, botId: child.botId, hostId: child.hostId, engine: 'fixture-worker:cli', ...parent });
      audit.record({ runId: child.runId, taskId: child.id, botId: child.botId, type: 'approval', ...parent });
      const restarted = new ToolHistory(dir);
      for (const value of [restarted.list().runs[0], restarted.list().events[0]]) {
        for (const [key, id] of Object.entries(parent)) assert.equal(value[key], id);
        assert(!Object.hasOwn(value, 'screenDriverId'));
      }
      assert(!fs.readFileSync(audit.file, 'utf8').includes('private-parent-context'));
      const manual = newTask({ id: 'manual_task', botId: 'bot_a' });
      for (const key of Object.keys(parent)) assert(!Object.hasOwn(publicTask(manual), key));
      for (const key of Object.keys(parent)) assert.throws(() => newTask({ botId: 'bot_a', [key]: '../forged' }));
    });
    check('旧目录迁移一并保留执行账目、审计、健康和主机身份及所有损坏证据', () => {
      const appData = fresh(), legacy = path.join(appData, 'grok-bot-desktop'); fs.mkdirSync(legacy);
      const names = ['action-tasks.json', 'tool-history.json', 'agent-health.json', 'execution-host.json'];
      for (const name of names) for (const suffix of ['', '.bak', '.corrupt-123']) fs.writeFileSync(path.join(legacy, name + suffix), name + suffix);
      fs.writeFileSync(path.join(legacy, 'bots.json'), '{"bots":[]}'); fs.writeFileSync(path.join(legacy, 'ignored.json'), 'ignored');
      const selected = selectDataDirectory(appData, {}); assert.equal(selected.warning, ''); assert.equal(selected.dir, path.join(appData, 'openbot'));
      assert.equal(fs.statSync(selected.dir).mode & 0o777, 0o700);
      for (const name of names) for (const suffix of ['', '.bak', '.corrupt-123']) {
        const p = path.join(selected.dir, name + suffix); assert.equal(fs.readFileSync(p, 'utf8'), name + suffix); assert.equal(fs.statSync(p).mode & 0o777, 0o600);
        assert(fs.existsSync(path.join(legacy, name + suffix)));
      }
      assert(!fs.existsSync(path.join(selected.dir, 'ignored.json')));
    });
    check('执行账目迁移遇到链接时保留旧目录，不返回缺失账目的新环境', () => {
      const appData = fresh(), legacy = path.join(appData, 'grok-bot-desktop'); fs.mkdirSync(legacy);
      const original = path.join(appData, 'outside.json'); fs.writeFileSync(original, '{}'); fs.symlinkSync(original, path.join(legacy, 'action-tasks.json'));
      const selected = selectDataDirectory(appData, {}); assert.equal(selected.dir, legacy); assert(selected.warning.includes('迁移未完成'));
      assert(!fs.existsSync(path.join(appData, 'openbot'))); assert(fs.lstatSync(path.join(legacy, 'action-tasks.json')).isSymbolicLink());
    });
  } finally { dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })); }
  return results;
}
module.exports = { run };
