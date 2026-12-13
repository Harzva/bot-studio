'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_BATCH_TASKS,
  BATCH_MODES,
  validateBatchInput,
  formatMikaBatchSummaryMessage,
  createMikaTaskQueue,
} = require('../src/mika-task-queue');

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

test('validateBatchInput enforces bounds, modes, duplicate ids and clamps parallel concurrency', () => {
  assert.equal(MAX_BATCH_TASKS, 20);
  assert.deepEqual(BATCH_MODES, ['serial', 'parallel']);
  assert.throws(() => validateBatchInput({ tasks: [] }), /1-20/);
  assert.throws(() => validateBatchInput({ tasks: Array.from({ length: 21 }, (_, i) => `t${i}`) }), /1-20/);
  assert.throws(() => validateBatchInput({ tasks: ['a'], mode: 'bogus' }), /mode/);
  assert.throws(() => validateBatchInput({ tasks: [{ id: 'dup', goal: 'a' }, { id: 'dup', goal: 'b' }] }), /重复/);
  assert.throws(() => validateBatchInput({ tasks: ['a'], mode: 'parallel', concurrency: 0 }), /concurrency/);

  const clamped = validateBatchInput({ tasks: ['a', { title: 'B', goal: 'b', profileBotId: 'p2' }], mode: 'parallel', concurrency: 9 });
  assert.equal(clamped.concurrency, 3);
  assert.equal(clamped.tasks[0].id, 'item_1');
  assert.equal(clamped.tasks[1].profileBotId, 'p2');
});

test('serial mode passes truncated previous answer context when passContext is true', async () => {
  const seenGoals = [];
  const longAnswer = 'A'.repeat(1500);
  const queue = createMikaTaskQueue({
    runSingleTask: async ({ goal, itemId }) => {
      seenGoals.push({ itemId, goal });
      return { ok: true, status: 'done', taskId: `t_${itemId}`, answer: itemId === 'item_1' ? longAnswer : 'step2-ok' };
    },
  });
  const res = await queue.submitBatch({
    callerBotId: 'bot-a',
    title: '串行上下文测试',
    mode: 'serial',
    passContext: true,
    wait: true,
    tasks: ['第一步查订单', '第二步回复客户'],
  });
  assert.equal(res.mode, 'sync');
  assert.equal(res.batch.status, 'done');
  assert.equal(seenGoals.length, 2);
  assert.equal(seenGoals[0].goal, '第一步查订单');
  assert.match(seenGoals[1].goal, /^【上一步手机任务结果】\nA{1200}\n\n【当前步骤任务】\n第二步回复客户$/);
  const summary = formatMikaBatchSummaryMessage(res.batch);
  assert.match(summary, /串行上下文测试/);
  assert.match(summary, /完成 2 \/ 失败 0/);
  queue.close();
});

test('serial mode short-circuits on failure when continueOnError=false and continues when true', async () => {
  const ranStop = [];
  const q1 = createMikaTaskQueue({
    runSingleTask: async ({ itemId }) => {
      ranStop.push(itemId);
      if (itemId === 'item_2') return { ok: false, reason: 'app_crash' };
      return { ok: true, status: 'done', answer: `${itemId}-ok` };
    },
  });
  const r1 = await q1.submitBatch({
    mode: 'serial',
    continueOnError: false,
    wait: true,
    tasks: ['step1', 'step2', 'step3'],
  });
  assert.deepEqual(ranStop, ['item_1', 'item_2']);
  assert.equal(r1.batch.status, 'partial_failed');
  assert.deepEqual(r1.batch.items.map(i => i.status), ['done', 'failed', 'skipped']);
  q1.close();

  const ranCont = [];
  const q2 = createMikaTaskQueue({
    runSingleTask: async ({ itemId, goal }) => {
      ranCont.push({ itemId, goal });
      if (itemId === 'item_1') return { ok: false, reason: 'timeout' };
      return { ok: true, status: 'done', answer: `${itemId}-ok` };
    },
  });
  const r2 = await q2.submitBatch({
    mode: 'serial',
    continueOnError: true,
    passContext: true,
    wait: true,
    tasks: ['step1', 'step2'],
  });
  assert.equal(r2.batch.status, 'partial_failed');
  assert.deepEqual(r2.batch.items.map(i => i.status), ['failed', 'done']);
  assert.equal(ranCont[1].goal, 'step2');
  q2.close();
});

test('parallel mode enforces concurrency=2 across 5 async tasks and fires onBatchComplete once', async () => {
  let active = 0;
  let maxActive = 0;
  let seq = 0;
  const inflight = [];
  const completedBatches = [];
  const queue = createMikaTaskQueue({
    onBatchComplete: snap => completedBatches.push(snap),
    runSingleTask: async ({ itemId }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const taskId = `pt_${++seq}`;
      inflight.push({ taskId, itemId });
      return { ok: true, mode: 'async', taskId };
    },
  });

  const sub = await queue.submitBatch({
    title: '并行5项',
    mode: 'parallel',
    concurrency: 2,
    wait: false,
    tasks: ['g1', 'g2', 'g3', 'g4', 'g5'],
  });
  await flush();
  assert.equal(sub.mode, 'async');
  assert.equal(active, 2);
  assert.equal(queue.getBatch(sub.batchId).counts.queued, 3);

  while (inflight.length > 0) {
    const cur = inflight.shift();
    active -= 1;
    queue.onTaskFeedback({ taskId: cur.taskId, status: 'done', answer: `ans_${cur.itemId}` });
    await flush();
  }
  // Duplicate terminal feedback must be ignored idempotently
  queue.onTaskFeedback({ taskId: 'pt_1', status: 'done', answer: 'dup' });

  const finalBatch = queue.getBatch(sub.batchId);
  assert.equal(maxActive, 2);
  assert.equal(finalBatch.status, 'done');
  assert.equal(finalBatch.counts.done, 5);
  assert.equal(completedBatches.length, 1);
  assert.match(formatMikaBatchSummaryMessage(finalBatch), /并行（单设备上限 2）/);
  queue.close();
});

test('parallel mode allocates independent concurrency seats per profileBotId device', async () => {
  const activeByDevice = new Map();
  const maxByDevice = new Map();
  let totalActive = 0;
  let maxTotalActive = 0;
  const inflight = [];
  let seq = 0;
  const queue = createMikaTaskQueue({
    runSingleTask: async ({ profileBotId, itemId }) => {
      const next = (activeByDevice.get(profileBotId) || 0) + 1;
      activeByDevice.set(profileBotId, next);
      maxByDevice.set(profileBotId, Math.max(maxByDevice.get(profileBotId) || 0, next));
      totalActive += 1;
      maxTotalActive = Math.max(maxTotalActive, totalActive);
      const taskId = `dev_${++seq}`;
      inflight.push({ taskId, profileBotId, itemId });
      return { ok: true, mode: 'async', taskId };
    },
  });

  const sub = await queue.submitBatch({
    mode: 'parallel',
    concurrency: 2,
    wait: false,
    tasks: [
      { goal: 'a1', profileBotId: 'phone-a' },
      { goal: 'a2', profileBotId: 'phone-a' },
      { goal: 'a3', profileBotId: 'phone-a' },
      { goal: 'b1', profileBotId: 'phone-b' },
      { goal: 'b2', profileBotId: 'phone-b' },
      { goal: 'b3', profileBotId: 'phone-b' },
    ],
  });
  await flush();
  assert.equal(activeByDevice.get('phone-a'), 2);
  assert.equal(activeByDevice.get('phone-b'), 2);
  assert.equal(totalActive, 4);

  while (inflight.length > 0) {
    const cur = inflight.shift();
    activeByDevice.set(cur.profileBotId, activeByDevice.get(cur.profileBotId) - 1);
    totalActive -= 1;
    queue.onTaskFeedback({ taskId: cur.taskId, status: 'done', answer: 'ok' });
    await flush();
  }
  assert.equal(maxByDevice.get('phone-a'), 2);
  assert.equal(maxByDevice.get('phone-b'), 2);
  assert.equal(maxTotalActive, 4);
  assert.equal(queue.getBatch(sub.batchId).counts.done, 6);
  queue.close();
});

test('onTaskFeedback propagates waiting_for_answer details and settles to done', async () => {
  const events = [];
  const queue = createMikaTaskQueue({
    onBatchEvent: evt => events.push(evt),
    runSingleTask: async () => ({ ok: true, mode: 'async', taskId: 'ask_1' }),
  });
  const sub = await queue.submitBatch({ wait: false, tasks: ['帮我发消息'] });
  await flush();

  const rWait = queue.onTaskFeedback({
    taskId: 'ask_1',
    status: 'waiting_for_answer',
    question: '发给哪位联系人？',
    options: ['张三', '李四'],
    waitingFor: 'contact_choice',
    app: '微信',
  });
  assert.equal(rWait.matched, true);
  const mid = queue.getBatch(sub.batchId).items[0];
  assert.equal(mid.status, 'waiting_for_answer');
  assert.equal(mid.question, '发给哪位联系人？');
  assert.deepEqual(mid.options, ['张三', '李四']);
  assert.equal(mid.waitingFor, 'contact_choice');
  assert.equal(mid.app, '微信');
  assert.ok(events.some(e => e.type === 'mika:batch:item_waiting'));

  queue.onTaskFeedback({ taskId: 'ask_1', status: 'done', answer: '已发送给张三' });
  const doneBatch = queue.getBatch(sub.batchId);
  assert.equal(doneBatch.status, 'done');
  assert.equal(doneBatch.items[0].answer, '已发送给张三');
  assert.equal(doneBatch.items[0].question, null);
  queue.close();
});

test('wait=true returns sync without duplicate onBatchComplete, and handoff fires onBatchComplete later', async () => {
  const syncCompletes = [];
  const qSync = createMikaTaskQueue({
    onBatchComplete: snap => syncCompletes.push(snap),
    runSingleTask: async () => ({ ok: true, status: 'done', answer: 'fast' }),
  });
  const syncRes = await qSync.submitBatch({ wait: true, waitSeconds: 5, tasks: ['quick'] });
  assert.equal(syncRes.mode, 'sync');
  assert.equal(syncRes.batch.inlineDelivered, true);
  assert.equal(syncCompletes.length, 0);
  qSync.close();

  const handoffCompletes = [];
  const qSlow = createMikaTaskQueue({
    onBatchComplete: snap => handoffCompletes.push(snap),
    runSingleTask: async () => ({ ok: true, mode: 'async', taskId: 'slow_1' }),
  });
  const handoffRes = await qSlow.submitBatch({ wait: true, waitSeconds: 0.04, tasks: ['slow task'] });
  assert.equal(handoffRes.mode, 'handoff');
  assert.equal(handoffRes.batch.inlineDelivered, false);
  assert.equal(handoffCompletes.length, 0);

  qSlow.onTaskFeedback({ taskId: 'slow_1', status: 'done', answer: 'finished later' });
  assert.equal(handoffCompletes.length, 1);
  assert.equal(handoffCompletes[0].status, 'done');
  assert.equal(handoffCompletes[0].items[0].answer, 'finished later');
  qSlow.close();
});

test('cancelItem backfills seat in parallel mode and cancelBatch halts all remaining work', async () => {
  const launched = [];
  const cancelledRemote = [];
  let seq = 0;
  const queue = createMikaTaskQueue({
    runSingleTask: async ({ itemId }) => {
      const taskId = `c_${++seq}`;
      launched.push({ itemId, taskId });
      return { ok: true, mode: 'async', taskId };
    },
    cancelSingleTask: async req => {
      cancelledRemote.push(req);
      return { ok: true };
    },
  });

  const sub = await queue.submitBatch({
    mode: 'parallel',
    concurrency: 2,
    wait: false,
    tasks: ['t1', 't2', 't3', 't4'],
  });
  await flush();
  assert.equal(launched.length, 2);

  const ci = await queue.cancelItem(sub.batchId, 'item_1');
  await flush();
  assert.equal(ci.ok, true);
  assert.equal(ci.item.status, 'cancelled');
  assert.equal(cancelledRemote.length, 1);
  assert.equal(cancelledRemote[0].taskId, 'c_1');
  assert.equal(launched.length, 3); // item_3 took freed seat

  const cb = await queue.cancelBatch(sub.batchId);
  await flush();
  assert.equal(cb.ok, true);
  assert.equal(cb.batch.status, 'cancelled');
  assert.equal(launched.length, 3); // item_4 was never started
  assert.deepEqual(cb.batch.items.map(i => i.status), ['cancelled', 'cancelled', 'cancelled', 'cancelled']);
  assert.deepEqual(cancelledRemote.map(r => r.taskId).sort(), ['c_1', 'c_2', 'c_3']);
  assert.equal(queue.listBatches(5)[0].batchId, sub.batchId);
  queue.close();
});

test('callerBotName propagates cleanly and onBatchSync emits full lifecycle snapshots', async () => {
  const syncSnapshots = [];
  const seenSingleTasks = [];
  let seq = 0;
  const queue = createMikaTaskQueue({
    onBatchSync: (snap, meta) => syncSnapshots.push({ type: meta?.type, snap }),
    runSingleTask: async req => {
      seenSingleTasks.push(req);
      return { ok: true, mode: 'async', taskId: `sync_t_${++seq}` };
    },
  });

  const sub = await queue.submitBatch({
    callerBotId: 'wave_brain',
    callerBotName: '  阿波\n助手  ',
    title: '5项清单同步',
    mode: 'serial',
    wait: false,
    tasks: ['任务1', '任务2', '任务3', '任务4', '任务5'],
  });
  await flush();

  assert.equal(sub.batch.callerBotId, 'wave_brain');
  assert.equal(sub.batch.callerBotName, '阿波 助手');
  assert.equal(seenSingleTasks[0].callerBotName, '阿波 助手');

  // Creation + item_started + item_running snapshots should show all 5 items immediately
  assert.equal(syncSnapshots[0].type, 'mika:batch:created');
  assert.equal(syncSnapshots[0].snap.items.length, 5);
  assert.equal(syncSnapshots[0].snap.counts.queued, 5);

  const runningEvt = syncSnapshots.find(e => e.type === 'mika:batch:item_running');
  assert.ok(runningEvt);
  assert.equal(runningEvt.snap.callerBotName, '阿波 助手');
  assert.equal(runningEvt.snap.items[0].status, 'running');
  assert.equal(runningEvt.snap.items[0].taskId, 'sync_t_1');
  assert.deepEqual(runningEvt.snap.items.slice(1).map(i => i.status), ['queued', 'queued', 'queued', 'queued']);

  // Prompt transition (waiting_for_answer)
  queue.onTaskFeedback({
    taskId: 'sync_t_1',
    status: 'waiting_for_answer',
    question: '请选择联系人',
    waitingFor: 'contact',
  });
  const waitingEvt = syncSnapshots.find(e => e.type === 'mika:batch:item_waiting');
  assert.ok(waitingEvt);
  assert.equal(waitingEvt.snap.items[0].status, 'waiting_for_answer');
  assert.equal(waitingEvt.snap.items[0].question, '请选择联系人');
  assert.equal(waitingEvt.snap.items[0].waitingFor, 'contact');

  // Complete item 1 -> short-circuit or finish remaining items
  queue.onTaskFeedback({ taskId: 'sync_t_1', status: 'done', answer: '第1步完成' });
  await flush();
  assert.ok(syncSnapshots.some(e => e.type === 'mika:batch:item_finished' && e.snap.items[0].status === 'done'));

  // Fail item 2 with continueOnError=false -> remaining 3 become skipped & batch completes
  queue.onTaskFeedback({ taskId: 'sync_t_2', status: 'failed', reason: '页面异常' });
  await flush();
  const completedEvt = syncSnapshots.find(e => e.type === 'mika:batch:completed');
  assert.ok(completedEvt);
  assert.equal(completedEvt.snap.status, 'partial_failed');
  assert.deepEqual(completedEvt.snap.items.map(i => i.status), ['done', 'failed', 'skipped', 'skipped', 'skipped']);
  queue.close();
});

test('callerBotName falls back cleanly to null when omitted or blank', async () => {
  const queue = createMikaTaskQueue({
    runSingleTask: async () => ({ ok: true, status: 'done', answer: 'ok' }),
  });
  const res = await queue.submitBatch({ callerBotName: '   ', wait: true, tasks: ['单步'] });
  assert.equal(res.batch.callerBotName, null);
  assert.equal(res.batch.callerBotId, 'mika-phone');
  queue.close();
});

test('launchItem propagates preflightReadiness, waiting_on_phone before taskId, and clean cancellation', async () => {
  assert.throws(() => validateBatchInput({ tasks: ['a'], preflightReadiness: 'yes' }), /preflightReadiness/);
  const cfg = validateBatchInput({ tasks: ['a'], preflightReadiness: false });
  assert.equal(cfg.preflightReadiness, false);

  const syncEvents = [];
  const seenArgs = [];
  let releaseResume;
  const resumeGate = new Promise(resolve => { releaseResume = resolve; });

  const queue = createMikaTaskQueue({
    onBatchSync: (snap, meta) => syncEvents.push({ type: meta?.type, snap }),
    runSingleTask: async req => {
      seenArgs.push(req);
      if (req.goal === '待预检任务') {
        queue.onTaskFeedback({
          batchId: req.batchId,
          itemId: req.itemId,
          status: 'waiting_on_phone',
          waitingFor: 'phone_setup',
          reason: '手机助手未就绪',
        });
        await resumeGate;
        queue.onTaskFeedback({
          batchId: req.batchId,
          itemId: req.itemId,
          status: 'running',
        });
        return { ok: true, mode: 'async', taskId: 'resumed_task_1' };
      }
      return await new Promise((resolve, reject) => {
        req.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('手机任务已取消。'), { code: 'MIKA_ABORTED' }));
        }, { once: true });
      });
    },
  });

  const sub = await queue.submitBatch({
    title: '预检挂起队列测试',
    preflightReadiness: true,
    wait: false,
    tasks: ['待预检任务'],
  });
  await flush();

  assert.equal(seenArgs[0].preflightReadiness, true);
  const waitSync = syncEvents.find(e => e.type === 'mika:batch:item_waiting');
  assert.ok(waitSync);
  assert.equal(waitSync.snap.items[0].status, 'waiting_on_phone');
  assert.equal(waitSync.snap.items[0].waitingFor, 'phone_setup');
  assert.equal(waitSync.snap.items[0].taskId, null);

  releaseResume();
  await flush();
  await flush();

  const runningBatch = queue.getBatch(sub.batchId);
  assert.equal(runningBatch.items[0].status, 'running');
  assert.equal(runningBatch.items[0].taskId, 'resumed_task_1');
  assert.equal(runningBatch.items[0].waitingFor, null);
  assert.equal(runningBatch.items[0].reason, null);

  queue.onTaskFeedback({ taskId: 'resumed_task_1', status: 'done', answer: '恢复完成' });
  assert.equal(queue.getBatch(sub.batchId).status, 'done');

  // Cancelling a batch while an item is suspended before taskId aborts signal cleanly
  const cancelSub = await queue.submitBatch({ wait: false, tasks: ['预检取消项'] });
  await flush();
  queue.onTaskFeedback({
    batchId: cancelSub.batchId,
    itemId: 'item_1',
    status: 'waiting_on_phone',
    waitingFor: 'phone_setup',
    reason: '手机助手未就绪',
  });
  const cancelled = await queue.cancelBatch(cancelSub.batchId);
  assert.equal(cancelled.batch.status, 'cancelled');
  assert.equal(cancelled.batch.items[0].status, 'cancelled');
  queue.close();
});
