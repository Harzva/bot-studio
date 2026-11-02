'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ActionLedger, normalizeContract } = require('../src/action-ledger');
const { writeJson } = require('../src/persistence');

const origin = { hostId: 'local_owned', screenDriverId: 'chromium-browser' };
const contract = (botId, limits = { click: 1 }, postconditions = []) => normalizeContract({
  rules: limits ? [{ screenBotId: botId, limits }] : [], postconditions
}, { botId });
const reject = (fn, code) => assert.throws(fn, error => error.code === code, code);

async function run() {
  const results = [], dirs = [];
  const fresh = options => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-action-allocation-'));
    dirs.push(dir); return { dir, ledger: new ActionLedger(dir, options) };
  };
  const parent = (ledger, extra = {}) => ledger.open({ botId: 'brain', sourceMessageId: 'human_owned', runId: 'primary_run',
    contract: contract('brain'), ...origin, ...extra });
  const allocate = (ledger, owner, extra = {}) => ledger.allocate(owner.id, { sourceTaskId: 'queue_alpha', botId: 'alpha',
    contract: contract('alpha'), ...origin, ...extra });
  const child = (ledger, owner, extra = {}) => ledger.open({ botId: 'alpha', sourceTaskId: 'queue_alpha',
    parentActionTaskId: owner.id, runId: 'worker_run', contract: contract('alpha'), ...origin, ...extra });
  const request = (botId, extra = {}) => ({ screenBotId: botId, type: 'click', ...origin, ...extra });
  const check = (name, fn) => {
    try { fn(); results.push('PASS | 额度分配：' + name); }
    catch (error) { results.push('FAIL | 额度分配：' + name + ': ' + error.stack); }
  };
  try {
    check('旧v1消息账目兼容，派单来源与同名消息分属不同命名空间', () => {
      const { dir, ledger } = fresh();
      const message = parent(ledger, { sourceMessageId: 'queue_shared' });
      const independent = ledger.open({ botId: 'brain', sourceTaskId: 'queue_shared', runId: 'human_queue_run', contract: contract('brain'), ...origin });
      assert.notEqual(message.id, independent.id);
      assert.equal(independent.sourceTaskId, 'queue_shared'); assert(!Object.hasOwn(independent, 'sourceMessageId'));
      const stored = JSON.parse(fs.readFileSync(ledger.file)); assert.equal(stored.version, 1);
      const restored = new ActionLedger(dir);
      assert.equal(restored.locked, false); assert.equal(restored.inspect(message.id).sourceMessageId, 'queue_shared');
      assert.equal(restored.inspect(independent.id).sourceTaskId, 'queue_shared');
      reject(() => restored.open({ botId: 'other', sourceTaskId: 'queue_shared', runId: 'forged_other', contract: contract('other'), ...origin }), 'ACTION_TASK_SCOPE_DENIED');
    });

    check('恰一合法来源且派单不能混用用户消息或越过自己的屏幕', () => {
      const { ledger } = fresh();
      const base = { botId: 'alpha', runId: 'worker', contract: contract('alpha'), ...origin };
      reject(() => ledger.open(base), 'ACTION_TASK_SOURCE_REQUIRED');
      reject(() => ledger.open({ ...base, sourceMessageId: 'human', sourceTaskId: 'queue' }), 'ACTION_TASK_SOURCE_REQUIRED');
      reject(() => ledger.open({ ...base, sourceMessageId: 'human', parentActionTaskId: 'action_parent' }), 'ACTION_TASK_SCOPE_DENIED');
      reject(() => ledger.open({ ...base, sourceTaskId: 'queue', contract: contract('beta') }), 'ACTION_RESOURCE_NOT_ALLOWED');
      reject(() => ledger.open({ ...base, sourceTaskId: 'queue', contract: contract('alpha', null,
        [{ screenBotId: 'beta', kind: 'text-includes', text: 'foreign result' }]) }), 'ACTION_RESOURCE_NOT_ALLOWED');
      assert.equal(ledger.list().length, 0);
    });

    check('预分配持久化且区别于实际动作，一次额度不能再派一次或留给主脑直接使用', () => {
      const { ledger } = fresh(), owner = parent(ledger); allocate(ledger, owner);
      const saved = JSON.parse(fs.readFileSync(ledger.file)).tasks.find(task => task.id === owner.id);
      assert.equal(saved.budgetAllocations[0].sourceTaskId, 'queue_alpha'); assert.equal(saved.reservations.length, 0);
      const receipt = ledger.inspect(owner.id);
      assert.deepEqual(receipt.spent, []); assert.equal(receipt.allocated[0].units, 1);
      assert.deepEqual(receipt.remaining.find(value => value.type === 'click'), { screenBotId: 'brain', type: 'click', limit: 1, spent: 0, allocated: 1, remaining: 0 });
      reject(() => allocate(ledger, owner, { sourceTaskId: 'queue_beta', botId: 'beta', contract: contract('beta') }), 'ACTION_BUDGET_EXCEEDED');
      reject(() => ledger.reserve(owner.id, request('brain')), 'ACTION_BUDGET_EXCEEDED');
      assert.equal(ledger.inspect(owner.id).budgetAllocations.length, 1);
    });

    check('子账目必须匹配已分配的Bot、完整合同、来源和执行位置', () => {
      const { ledger } = fresh(), owner = parent(ledger); allocate(ledger, owner);
      reject(() => child(ledger, owner, { contract: contract('alpha', { click: 2 }) }), 'ACTION_ALLOCATION_MISMATCH');
      reject(() => child(ledger, owner, { contract: contract('alpha', { click: 1 }, [{ screenBotId: 'alpha', kind: 'text-includes', text: 'changed condition' }]) }), 'ACTION_ALLOCATION_MISMATCH');
      reject(() => child(ledger, owner, { botId: 'beta', contract: contract('beta') }), 'ACTION_ALLOCATION_MISMATCH');
      reject(() => child(ledger, owner, { parentActionTaskId: undefined }), 'ACTION_ALLOCATION_MISMATCH');
      reject(() => child(ledger, owner, { hostId: 'local_other' }), 'ACTION_EXECUTION_SCOPE_DENIED');
      reject(() => child(ledger, owner, { hostId: undefined, screenDriverId: undefined }), 'ACTION_EXECUTION_SCOPE_DENIED');
      const worker = child(ledger, owner); assert.equal(worker.parentActionTaskId, owner.id);
      assert.equal(worker.sourceTaskId, 'queue_alpha'); assert.equal(worker.sourceMessageId, undefined);
      ledger.reserve(worker.id, request('alpha', { runId: worker.runId }));
      reject(() => ledger.reserve(worker.id, request('alpha')), 'ACTION_BUDGET_EXCEEDED');
    });

    check('父轮结束不会撤销已经登记的执行子任务，但不能继续新派单', () => {
      const { ledger } = fresh(), owner = parent(ledger); allocate(ledger, owner); ledger.finish(owner.id, { status: 'done' });
      const worker = child(ledger, owner); const effect = ledger.reserve(worker.id, request('alpha'));
      ledger.settle(worker.id, effect.id, { state: 'applied' });
      assert.equal(ledger.inspect(worker.id).spent[0].units, 1);
      reject(() => allocate(ledger, owner, { sourceTaskId: 'after_parent_end' }), 'ACTION_TASK_NOT_ACTIVE');
      assert.equal(ledger.inspect(owner.id).allocated[0].units, 1);
    });

    check('两个不同屏幕共享单父自身规则的总上限，不为每个Bot复制额度', () => {
      const { ledger } = fresh(), owner = parent(ledger, { contract: contract('brain', { click: 2 }) });
      allocate(ledger, owner); allocate(ledger, owner, { sourceTaskId: 'queue_beta', botId: 'beta', contract: contract('beta') });
      assert.equal(ledger.inspect(owner.id).allocated[0].units, 2);
      reject(() => allocate(ledger, owner, { sourceTaskId: 'queue_gamma', botId: 'gamma', contract: contract('gamma') }), 'ACTION_BUDGET_EXCEEDED');
      const beta = child(ledger, owner, { sourceTaskId: 'queue_beta', botId: 'beta', contract: contract('beta'), runId: 'beta_run' });
      assert.equal(ledger.preflight(beta.id, request('beta')).remaining, 1);
    });

    check('多屏结构化父额度仅接受明确目标，不把他屏额度自动变成全局额度', () => {
      const { ledger } = fresh(), owner = parent(ledger, { contract: { rules: [
        { screenBotId: 'alpha', limits: { click: 1 } }, { screenBotId: 'beta', limits: { click: 2 } }
      ] } });
      allocate(ledger, owner); allocate(ledger, owner, { sourceTaskId: 'queue_beta', botId: 'beta', contract: contract('beta', { click: 2 }) });
      reject(() => allocate(ledger, owner, { sourceTaskId: 'queue_gamma', botId: 'gamma', contract: contract('gamma') }), 'ACTION_RESOURCE_NOT_ALLOWED');
      assert.equal(ledger.inspect(owner.id).remaining.find(value => value.screenBotId === 'beta').remaining, 0);
      const targeted = parent(ledger, { sourceMessageId: 'human_targeted', runId: 'targeted_run', contract: contract('alpha', { click: 2 }) });
      reject(() => allocate(ledger, targeted, { sourceTaskId: 'targeted_beta', botId: 'beta', contract: contract('beta') }), 'ACTION_RESOURCE_NOT_ALLOWED');
    });

    check('多种动作一次原子检查，后一个类型超额不部分扣减前一类型', () => {
      const { ledger } = fresh(), owner = parent(ledger, { contract: contract('brain', { click: 2, type: 1 }) });
      const before = fs.readFileSync(ledger.file, 'utf8');
      reject(() => allocate(ledger, owner, { contract: contract('alpha', { click: 1, type: 2 }) }), 'ACTION_BUDGET_EXCEEDED');
      assert.equal(fs.readFileSync(ledger.file, 'utf8'), before);
      assert.deepEqual(ledger.inspect(owner.id).allocated, []);
      allocate(ledger, owner, { contract: contract('alpha', { click: 1, type: 1 }) });
      assert.equal(ledger.inspect(owner.id).remaining.find(value => value.type === 'click').remaining, 1);
      assert.equal(ledger.inspect(owner.id).remaining.find(value => value.type === 'type').remaining, 0);
    });

    check('有限父动作的每一类型都要求明确子上限，缺失不能视零后实际无限执行', () => {
      const { ledger } = fresh(), owner = parent(ledger, { contract: contract('brain', { click: 1, key: 0 }) });
      reject(() => allocate(ledger, owner, { contract: contract('alpha', null) }), 'ACTION_ALLOCATION_UNBOUNDED');
      reject(() => allocate(ledger, owner, { contract: contract('alpha', { click: 1 }) }), 'ACTION_ALLOCATION_UNBOUNDED');
      reject(() => allocate(ledger, owner, { contract: contract('alpha', { click: 1, key: 1 }) }), 'ACTION_BUDGET_EXCEEDED');
      allocate(ledger, owner, { contract: contract('alpha', { click: 1, key: 0 }) });
      assert.equal(ledger.inspect(owner.id).budgetAllocations.length, 1);
    });

    check('父页面条件不静默搬到子屏；无父有限额度仍固定完整子合同', () => {
      const { ledger } = fresh(), constrained = parent(ledger, { contract: contract('brain', null,
        [{ screenBotId: 'brain', kind: 'text-includes', text: 'parent condition' }]) });
      reject(() => allocate(ledger, constrained), 'ACTION_ALLOCATION_CONDITION');
      const owner = parent(ledger, { sourceMessageId: 'unbounded_human', runId: 'unbounded_run', contract: contract('brain', null) });
      allocate(ledger, owner, { contract: contract('alpha', { click: 2 }) });
      assert.deepEqual(ledger.inspect(owner.id).allocated, []);
      const worker = child(ledger, owner, { contract: contract('alpha', { click: 2 }) });
      assert.equal(ledger.preflight(worker.id, request('alpha')).limit, 2);
      reject(() => child(ledger, owner, { contract: contract('alpha', { click: 3 }) }), 'ACTION_ALLOCATION_MISMATCH');
    });

    check('同一派单不能重复分配、跨父再分配或改为另一Bot取得新额度', () => {
      const { ledger } = fresh(), owner = parent(ledger); allocate(ledger, owner);
      reject(() => allocate(ledger, owner), 'ACTION_ALLOCATION_EXISTS');
      const other = parent(ledger, { sourceMessageId: 'other_human', runId: 'other_run' });
      reject(() => allocate(ledger, other), 'ACTION_ALLOCATION_EXISTS');
      const worker = child(ledger, owner);
      reject(() => child(ledger, owner, { botId: 'beta', contract: contract('beta') }), 'ACTION_TASK_SCOPE_DENIED');
      ledger.finish(worker.id, { status: 'canceled' });
      reject(() => allocate(ledger, owner, { sourceTaskId: 'replacement_queue' }), 'ACTION_BUDGET_EXCEEDED');
      assert.equal(ledger.inspect(owner.id).budgetAllocations.length, 1);
    });

    check('执行位置不能丢失或换主机；旧未知位置也不自动补成新位置', () => {
      const { ledger } = fresh(), owner = parent(ledger);
      reject(() => allocate(ledger, owner, { hostId: 'local_other' }), 'ACTION_EXECUTION_SCOPE_DENIED');
      reject(() => allocate(ledger, owner, { screenDriverId: 'other-driver' }), 'ACTION_EXECUTION_SCOPE_DENIED');
      reject(() => allocate(ledger, owner, { hostId: undefined, screenDriverId: undefined }), 'ACTION_EXECUTION_SCOPE_DENIED');
      const unknown = parent(ledger, { sourceMessageId: 'old_human', runId: 'old_run', hostId: undefined, screenDriverId: undefined });
      reject(() => allocate(ledger, unknown), 'ACTION_EXECUTION_SCOPE_DENIED');
      assert(!ledger.inspect(owner.id).budgetAllocations);
    });

    check('重启保留预分配且不重授额度，子任务显式恢复仍使用同一来源和上限', () => {
      const { dir, ledger } = fresh(), owner = parent(ledger); allocate(ledger, owner); const worker = child(ledger, owner);
      ledger.reserve(worker.id, request('alpha', { runId: 'worker_run' }));
      const restarted = new ActionLedger(dir);
      assert.equal(restarted.locked, false); assert.equal(restarted.inspect(owner.id).status, 'interrupted');
      assert.equal(restarted.inspect(worker.id).status, 'interrupted'); assert.equal(restarted.inspect(owner.id).remaining[0].remaining, 0);
      reject(() => child(restarted, owner, { runId: 'replacement_run' }), 'TASK_INTERRUPTED');
      const resumed = child(restarted, owner, { runId: 'resumed_worker', resumeTaskId: worker.id });
      assert.equal(resumed.id, worker.id); assert.equal(resumed.reservations[0].state, 'unknown');
      reject(() => restarted.reserve(worker.id, request('alpha', { runId: 'resumed_worker' })), 'ACTION_BUDGET_EXCEEDED');
      restarted.open({ botId: 'brain', sourceMessageId: 'human_owned', runId: 'resumed_parent', resumeTaskId: owner.id, contract: contract('brain'), ...origin });
      reject(() => allocate(restarted, owner, { sourceTaskId: 'new_after_restart' }), 'ACTION_BUDGET_EXCEEDED');
    });

    check('已分配但未执行或入队失败的额度不自动返还；实际未派发预留仍按原规则释放', () => {
      const { dir, ledger } = fresh(), owner = parent(ledger, { contract: contract('brain', { click: 2 }) });
      const effect = ledger.reserve(owner.id, request('brain')); ledger.settle(owner.id, effect.id, { state: 'not-applied' });
      allocate(ledger, owner); assert.equal(ledger.inspect(owner.id).remaining[0].remaining, 1);
      const restarted = new ActionLedger(dir); const restored = restarted.inspect(owner.id);
      assert.equal(restored.allocated[0].units, 1); assert.equal(restored.spent.length, 0); assert.equal(restored.remaining[0].remaining, 1);
      restarted.open({ botId: 'brain', sourceMessageId: 'human_owned', runId: 'retry_parent', resumeTaskId: owner.id, contract: contract('brain', { click: 2 }), ...origin });
      reject(() => allocate(restarted, owner), 'ACTION_ALLOCATION_EXISTS');
      allocate(restarted, owner, { sourceTaskId: 'another_queue' });
      reject(() => restarted.reserve(owner.id, request('brain')), 'ACTION_BUDGET_EXCEEDED');
    });

    check('预分配落盘失败则锁定且不返回可执行回执；旧对象不得覆盖其他实例', () => {
      let writes = 0;
      const { dir, ledger } = fresh({ writeJson(file, data) { if (++writes === 2) throw Error('owned disk full'); writeJson(file, data); } });
      const owner = parent(ledger); let enqueued = 0;
      try { allocate(ledger, owner); enqueued++; } catch (error) { assert.equal(error.code, 'ACTION_LEDGER_UNAVAILABLE'); }
      assert.equal(enqueued, 0); assert.equal(ledger.locked, true);
      const recovered = new ActionLedger(dir); assert(!recovered.inspect(owner.id).budgetAllocations);
      const next = fresh(), nextParent = parent(next.ledger); allocate(next.ledger, nextParent);
      const reloaded = new ActionLedger(next.dir);
      reject(() => allocate(next.ledger, nextParent, { sourceTaskId: 'stale_queue' }), 'ACTION_LEDGER_UNAVAILABLE');
      assert.equal(reloaded.inspect(nextParent.id).budgetAllocations.length, 1);
    });

    check('损坏分配、重复来源或子合同不匹配锁定账目，不从旧备份恢复额度', () => {
      for (const mutate of [
        data => { data.tasks[0].budgetAllocations[0].contract.rules[0].limits.click = 2; },
        data => { data.tasks[0].budgetAllocations.push({ ...data.tasks[0].budgetAllocations[0] }); },
        data => { data.tasks[0].budgetAllocations[0].untrusted = true; },
        data => { data.tasks[1].contract.rules[0].limits.click = 0; },
        data => { delete data.tasks[1].parentActionTaskId; },
        data => { data.tasks[1].sourceMessageId = 'forged_human'; },
        data => {
          const [owner, worker] = data.tasks; delete owner.sourceMessageId; owner.sourceTaskId = 'cyclic_parent';
          owner.parentActionTaskId = worker.id;
          worker.budgetAllocations = [{ sourceTaskId: owner.sourceTaskId, botId: owner.botId, contract: owner.contract, ...origin, createdAt: Date.now() }];
        }
      ]) {
        const { dir, ledger } = fresh(), owner = parent(ledger); allocate(ledger, owner); child(ledger, owner);
        const data = JSON.parse(fs.readFileSync(ledger.file)); mutate(data); fs.writeFileSync(ledger.file, JSON.stringify(data));
        const restarted = new ActionLedger(dir); assert.equal(restarted.locked, true);
        reject(() => parent(restarted), 'ACTION_LEDGER_UNAVAILABLE');
      }
    });

    check('迟到副作用可使父额超出预分配但不返还或继续派发，公开副本不能改动合同', () => {
      const { dir, ledger } = fresh(), owner = parent(ledger);
      const effect = ledger.reserve(owner.id, request('brain')); ledger.settle(owner.id, effect.id, { state: 'not-applied' });
      const input = contract('alpha'); const allocation = allocate(ledger, owner, { contract: input });
      input.rules[0].limits.click = 100; allocation.contract.rules[0].limits.click = 100;
      ledger.inspect(owner.id).budgetAllocations[0].contract.rules[0].limits.click = 100;
      ledger.settle(owner.id, effect.id, { state: 'applied' });
      assert.equal(ledger.inspect(owner.id).status, 'needs-review'); assert.equal(ledger.inspect(owner.id).spent[0].units, 1);
      assert.equal(ledger.inspect(owner.id).allocated[0].units, 1); assert.equal(ledger.inspect(owner.id).remaining[0].remaining, 0);
      reject(() => allocate(ledger, owner, { sourceTaskId: 'after_contradiction' }), 'ACTION_TASK_NOT_ACTIVE');
      const restarted = new ActionLedger(dir); assert.equal(restarted.locked, false);
      assert.equal(restarted.inspect(owner.id).budgetAllocations[0].contract.rules[0].limits.click, 1);
    });
  } finally { dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })); }
  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => {
  console.log(results.join('\n'));
  const failed = results.filter(result => result.startsWith('FAIL')).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  if (failed) process.exitCode = 1;
}).catch(error => { console.error(error); process.exitCode = 1; });
