'use strict';

// PhoneBot Task List scheduler supporting serial (with optional context passing
// & fail-fast short-circuit) and per-device bounded parallel execution.
const crypto = require('node:crypto');

const MAX_BATCH_TASKS = 20;
const MAX_STORED_BATCHES = 50;
const MAX_CONTEXT_CHARS = 1200;
const BATCH_MODES = Object.freeze(['serial', 'parallel']);
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'skipped']);
const ACTIVE_STATUSES = new Set(['starting', 'running', 'waiting_for_answer', 'waiting_on_phone']);
const PROMPT_STATUSES = new Set(['waiting_for_answer', 'waiting_on_phone']);

function fail(code, message) {
  throw Object.assign(new Error(message || code), { code });
}

function validateBatchInput(input, { defaultParallelConcurrency = 2, maxParallelConcurrency = 3 } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('MIKA_BATCH_INVALID_INPUT', '批量任务参数必须是对象。');
  }
  const mode = input.mode === undefined ? 'serial' : String(input.mode);
  if (!BATCH_MODES.includes(mode)) {
    fail('MIKA_BATCH_INVALID_INPUT', `mode 仅支持 ${BATCH_MODES.join(' / ')}。`);
  }
  const profileBotId = input.profileBotId === undefined ? 'mika-phone' : String(input.profileBotId).trim();
  if (!profileBotId || profileBotId.length > 80) fail('MIKA_BATCH_INVALID_INPUT', 'profileBotId 格式无效。');
  if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > MAX_BATCH_TASKS) {
    fail('MIKA_BATCH_INVALID_INPUT', `tasks 必须是 1-${MAX_BATCH_TASKS} 条任务数组。`);
  }
  const maxC = Math.max(1, Math.floor(Number(maxParallelConcurrency) || 3));
  const defC = Math.max(1, Math.min(maxC, Math.floor(Number(defaultParallelConcurrency) || 2)));
  let concurrency = 1;
  if (mode === 'parallel') {
    if (input.concurrency === undefined || input.concurrency === null) {
      concurrency = defC;
    } else if (!Number.isInteger(input.concurrency) || input.concurrency < 1) {
      fail('MIKA_BATCH_INVALID_INPUT', `concurrency 必须是正整数（每台上限 ${maxC}）。`);
    } else {
      concurrency = Math.min(maxC, input.concurrency);
    }
  }
  for (const key of ['continueOnError', 'passContext', 'wait', 'preflightReadiness']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      fail('MIKA_BATCH_INVALID_INPUT', `${key} 必须是布尔值。`);
    }
  }
  const waitSeconds = input.waitSeconds === undefined ? 180 : Number(input.waitSeconds);
  if (!Number.isFinite(waitSeconds) || waitSeconds <= 0 || waitSeconds > 600) {
    fail('MIKA_BATCH_INVALID_INPUT', 'waitSeconds 必须在 (0, 600] 秒范围内。');
  }
  const seenIds = new Set();
  const tasks = input.tasks.map((raw, index) => {
    const isStr = typeof raw === 'string';
    if (!isStr && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
      fail('MIKA_BATCH_INVALID_INPUT', `第 ${index + 1} 条任务格式无效。`);
    }
    const goal = String(isStr ? raw : raw.goal || '').trim();
    if (!goal || goal.length > 8000) fail('MIKA_BATCH_INVALID_INPUT', `第 ${index + 1} 条任务 goal 必须是 1-8000 字符。`);
    const id = !isStr && raw.id !== undefined && String(raw.id).trim()
      ? String(raw.id).trim().slice(0, 64) : `item_${index + 1}`;
    if (seenIds.has(id)) fail('MIKA_BATCH_INVALID_INPUT', `任务 id 重复：${id}`);
    seenIds.add(id);
    const itemProfile = !isStr && raw.profileBotId !== undefined ? String(raw.profileBotId).trim() : profileBotId;
    if (!itemProfile || itemProfile.length > 80) fail('MIKA_BATCH_INVALID_INPUT', `第 ${index + 1} 条任务 profileBotId 无效。`);
    if (!isStr && raw.newConversation !== undefined && typeof raw.newConversation !== 'boolean') {
      fail('MIKA_BATCH_INVALID_INPUT', `第 ${index + 1} 条任务 newConversation 必须是布尔值。`);
    }
    return {
      id,
      index,
      title: !isStr && raw.title ? String(raw.title).trim().slice(0, 120) : '',
      goal,
      profileBotId: itemProfile,
      newConversation: !isStr && raw.newConversation !== undefined ? raw.newConversation : undefined,
    };
  });
  const rawCallerBotName = typeof input.callerBotName === 'string'
    ? input.callerBotName.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 80)
    : '';
  return {
    callerBotId: input.callerBotId ? String(input.callerBotId).trim().slice(0, 80) : profileBotId,
    callerBotName: rawCallerBotName || null,
    callerRunId: input.callerRunId ? String(input.callerRunId) : null,
    profileBotId,
    title: input.title ? String(input.title).trim().slice(0, 160) : '',
    mode,
    concurrency,
    continueOnError: input.continueOnError === true,
    passContext: input.passContext !== false,
    wait: input.wait === true,
    ...(input.preflightReadiness !== undefined ? { preflightReadiness: input.preflightReadiness } : {}),
    waitSeconds,
    tasks,
  };
}

function buildGoalWithContext(goal, prevAnswer) {
  const clean = String(prevAnswer || '').trim();
  if (!clean) return goal;
  const truncated = clean.length > MAX_CONTEXT_CHARS ? clean.slice(0, MAX_CONTEXT_CHARS) : clean;
  return `【上一步手机任务结果】\n${truncated}\n\n【当前步骤任务】\n${goal}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function summarizeCounts(items) {
  const c = { total: items.length, queued: 0, active: 0, done: 0, failed: 0, cancelled: 0, skipped: 0 };
  for (const it of items) {
    if (it.status === 'queued') c.queued += 1;
    else if (ACTIVE_STATUSES.has(it.status)) c.active += 1;
    else if (it.status in c) c[it.status] += 1;
  }
  return c;
}

function formatMikaBatchSummaryMessage(batch) {
  if (!batch || typeof batch !== 'object') return '';
  const items = Array.isArray(batch.items) ? batch.items : [];
  const counts = batch.counts || summarizeCounts(items);
  const statusMap = {
    done: '已完成', partial_failed: '部分完成', failed: '执行失败', cancelled: '已取消', running: '执行中',
  };
  const itemStatusMap = {
    done: '完成', failed: '失败', cancelled: '取消', skipped: '跳过',
    waiting_for_answer: '待回复', waiting_on_phone: '待手机确认', running: '执行中', starting: '启动中', queued: '排队中',
  };
  const titlePart = batch.title ? `（${batch.title}）` : '';
  const modeLabel = batch.mode === 'parallel' ? `并行（单设备上限 ${batch.concurrency || 2}）` : '串行';
  const dur = formatDuration(batch.durationMs ?? (batch.finishedAt && batch.startedAt ? batch.finishedAt - batch.startedAt : NaN));
  const lines = [
    `【手机任务列表${statusMap[batch.status] || batch.status || '已结束'}】${titlePart}`,
    `模式：${modeLabel}｜共 ${counts.total} 项（完成 ${counts.done} / 失败 ${counts.failed} / 取消 ${counts.cancelled} / 跳过 ${counts.skipped}）${dur ? `｜耗时 ${dur}` : ''}`,
  ];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const label = it.title || String(it.goal || '').slice(0, 48);
    const idur = formatDuration(it.durationMs);
    const body = it.status === 'done'
      ? String(it.answer || '已完成').trim().replace(/\s+/g, ' ').slice(0, 140)
      : String(it.reason || it.question || it.message || '').trim().replace(/\s+/g, ' ').slice(0, 140);
    lines.push(`${i + 1}. [${itemStatusMap[it.status] || it.status}] ${label}${idur ? ` (${idur})` : ''}${body ? ` — ${body}` : ''}`);
  }
  return lines.join('\n');
}

function cloneItem(it) {
  return {
    id: it.id, index: it.index, title: it.title, goal: it.goal, effectiveGoal: it.effectiveGoal,
    profileBotId: it.profileBotId, newConversation: it.newConversation, status: it.status,
    taskId: it.taskId, conversationId: it.conversationId, answer: it.answer, reason: it.reason,
    question: it.question, options: it.options ? [...it.options] : null, waitingFor: it.waitingFor,
    app: it.app, message: it.message, startedAt: it.startedAt, finishedAt: it.finishedAt,
    durationMs: it.startedAt && it.finishedAt ? Math.max(0, it.finishedAt - it.startedAt) : null,
  };
}

function createMikaTaskQueue({
  runSingleTask,
  cancelSingleTask = async () => ({ ok: true }),
  onBatchEvent = () => {},
  onBatchSync = () => {},
  onBatchComplete = () => {},
  defaultParallelConcurrency = 2,
  maxParallelConcurrency = 3,
} = {}) {
  if (typeof runSingleTask !== 'function') fail('MIKA_BATCH_INVALID_CONFIG', 'runSingleTask 必须是函数。');
  const maxC = Math.max(1, Math.floor(Number(maxParallelConcurrency) || 3));
  const defC = Math.max(1, Math.min(maxC, Math.floor(Number(defaultParallelConcurrency) || 2)));
  const batches = new Map(); // batchId -> batch state
  const taskIdToRef = new Map(); // phone taskId -> { batchId, itemId }
  const pendingFeedback = new Map(); // phone taskId -> feedback[] (guards callback-before-resolve race)
  let closed = false;

  const safeEmitEvent = evt => { try { onBatchEvent(evt); } catch (_) {} };
  const safeEmitSync = (snap, meta) => { try { onBatchSync(snap, meta); } catch (_) {} };
  const safeEmitComplete = snap => { try { onBatchComplete(snap); } catch (_) {} };

  function snapshotBatch(batch) {
    const counts = summarizeCounts(batch.items);
    return {
      batchId: batch.batchId,
      callerBotId: batch.callerBotId,
      callerBotName: batch.callerBotName || null,
      callerRunId: batch.callerRunId,
      profileBotId: batch.profileBotId, title: batch.title, mode: batch.mode, concurrency: batch.concurrency,
      continueOnError: batch.continueOnError, passContext: batch.passContext, status: batch.status,
      inlineDelivered: batch.inlineDelivered, createdAt: batch.createdAt, startedAt: batch.startedAt,
      updatedAt: batch.updatedAt,
      finishedAt: batch.finishedAt,
      durationMs: batch.startedAt && batch.finishedAt ? Math.max(0, batch.finishedAt - batch.startedAt) : null,
      counts, items: batch.items.map(cloneItem),
    };
  }

  function emitBatchSnapshot(batch, type, extra = {}) {
    batch.updatedAt = Date.now();
    const snap = snapshotBatch(batch);
    safeEmitEvent({ type, batchId: batch.batchId, ...extra, batch: snap });
    safeEmitSync(snap, { type, batchId: batch.batchId, ...extra });
    return snap;
  }

  function pruneOldBatches() {
    if (batches.size <= MAX_STORED_BATCHES) return;
    for (const [id, b] of batches) {
      if (batches.size <= MAX_STORED_BATCHES) break;
      if (b.finishedAt) batches.delete(id);
    }
  }

  function countGlobalActiveOnDevice(profileBotId) {
    let n = 0;
    for (const b of batches.values()) {
      if (b.finishedAt) continue;
      for (const it of b.items) if (it.profileBotId === profileBotId && ACTIVE_STATUSES.has(it.status)) n += 1;
    }
    return n;
  }

  function finalizeBatch(batch) {
    if (batch.finishedAt) return;
    if (!batch.items.every(it => TERMINAL_STATUSES.has(it.status))) return;
    const c = summarizeCounts(batch.items);
    batch.finishedAt = Date.now();
    batch.status = (batch.cancelled || (c.cancelled > 0 && c.done === 0 && c.failed === 0))
      ? 'cancelled'
      : (c.failed === 0 && c.cancelled === 0 && c.skipped === 0 ? 'done' : (c.done > 0 ? 'partial_failed' : 'failed'));
    if (batch.waitTimer) { clearTimeout(batch.waitTimer); batch.waitTimer = null; }
    const deliveredSync = batch.pendingSyncWaiter === true;
    if (deliveredSync) {
      batch.inlineDelivered = true;
      batch.completionEmitted = true;
      batch.pendingSyncWaiter = false;
    }
    const snap = emitBatchSnapshot(batch, 'mika:batch:completed');
    if (deliveredSync && batch.resolveWaiter) {
      const fn = batch.resolveWaiter;
      batch.resolveWaiter = null;
      fn('sync');
    } else if (!batch.completionEmitted) {
      batch.completionEmitted = true;
      safeEmitComplete(snap);
    }
    pruneOldBatches();
  }

  function settleItem(batch, item, { status, answer, reason, conversationId, message, taskId } = {}) {
    if (TERMINAL_STATUSES.has(item.status)) return;
    if (item.taskId) taskIdToRef.delete(item.taskId);
    if (taskId) item.taskId = String(taskId);
    item.controller = null;
    item.status = TERMINAL_STATUSES.has(status) ? status : 'failed';
    if (conversationId !== undefined && conversationId !== null) item.conversationId = String(conversationId);
    if (answer !== undefined && answer !== null) item.answer = String(answer);
    if (reason !== undefined && reason !== null) item.reason = String(reason);
    if (message !== undefined && message !== null) item.message = String(message);
    item.question = null; item.options = null; item.waitingFor = null;
    item.finishedAt = Date.now();
    if (batch.mode === 'serial' && !batch.continueOnError && (item.status === 'failed' || item.status === 'cancelled')) {
      const skipReason = item.status === 'cancelled' ? 'skipped_due_to_previous_cancel' : 'skipped_due_to_previous_failure';
      for (const other of batch.items) {
        if (other.status === 'queued' && other.index > item.index) {
          other.status = 'skipped';
          other.reason = skipReason;
          other.finishedAt = item.finishedAt;
        }
      }
    }
    emitBatchSnapshot(batch, 'mika:batch:item_finished', { itemId: item.id, item: cloneItem(item) });
    finalizeBatch(batch);
    pumpAll();
  }

  function applyFeedback(batch, item, fb) {
    if (TERMINAL_STATUSES.has(item.status)) return { matched: true, ignored: true, batchId: batch.batchId, itemId: item.id };
    const status = String(fb.status || '').trim();
    if (PROMPT_STATUSES.has(status)) {
      item.status = status;
      if (fb.question !== undefined) item.question = fb.question ? String(fb.question) : null;
      if (Array.isArray(fb.options)) item.options = fb.options.map(String);
      const wf = fb.waitingFor ?? fb.waiting_for;
      if (wf !== undefined) item.waitingFor = wf ? String(wf) : null;
      if (fb.app !== undefined) item.app = fb.app ? String(fb.app) : null;
      if (fb.message !== undefined) item.message = fb.message ? String(fb.message) : null;
      if (fb.reason !== undefined) item.reason = fb.reason ? String(fb.reason) : null;
      if (fb.conversationId) item.conversationId = String(fb.conversationId);
      emitBatchSnapshot(batch, 'mika:batch:item_waiting', { itemId: item.id, item: cloneItem(item) });
      return { matched: true, batchId: batch.batchId, itemId: item.id, status };
    }
    if (status === 'running') {
      item.status = 'running';
      item.question = null; item.options = null; item.waitingFor = null;
      item.reason = null; item.message = null;
      if (fb.conversationId) item.conversationId = String(fb.conversationId);
      emitBatchSnapshot(batch, 'mika:batch:item_running', { itemId: item.id, item: cloneItem(item) });
      return { matched: true, batchId: batch.batchId, itemId: item.id, status };
    }
    if (TERMINAL_STATUSES.has(status) && status !== 'skipped') {
      settleItem(batch, item, {
        status, answer: fb.answer, reason: fb.reason, conversationId: fb.conversationId, message: fb.message,
      });
      return { matched: true, batchId: batch.batchId, itemId: item.id, status };
    }
    return { matched: true, ignored: true, batchId: batch.batchId, itemId: item.id };
  }

  async function launchItem(batch, item) {
    const prev = batch.mode === 'serial' && batch.passContext && item.index > 0 ? batch.items[item.index - 1] : null;
    item.effectiveGoal = prev && prev.status === 'done' && prev.answer
      ? buildGoalWithContext(item.goal, prev.answer) : item.goal;
    item.status = 'starting';
    item.startedAt = Date.now();
    item.controller = new AbortController();
    emitBatchSnapshot(batch, 'mika:batch:item_started', { itemId: item.id, item: cloneItem(item) });
    let result;
    try {
      result = await runSingleTask({
        callerBotId: batch.callerBotId,
        callerBotName: batch.callerBotName || null,
        callerRunId: batch.callerRunId,
        profileBotId: item.profileBotId,
        goal: item.effectiveGoal, newConversation: item.newConversation,
        batchId: batch.batchId, itemId: item.id, signal: item.controller.signal,
        ...(batch.preflightReadiness !== undefined ? { preflightReadiness: batch.preflightReadiness } : {}),
        onItemFeedback: fb => {
          if (fb && typeof fb === 'object' && !TERMINAL_STATUSES.has(item.status)) {
            return applyFeedback(batch, item, fb);
          }
          return { matched: false };
        },
      });
    } catch (err) {
      if (!TERMINAL_STATUSES.has(item.status)) {
        const cancelled = err?.code === 'MIKA_ABORTED' || item.controller?.signal?.aborted === true;
        settleItem(batch, item, { status: cancelled ? 'cancelled' : 'failed', reason: err?.message || String(err) });
      }
      return;
    }
    if (TERMINAL_STATUSES.has(item.status)) {
      if (result?.taskId) {
        Promise.resolve(cancelSingleTask({ botId: item.profileBotId, taskId: String(result.taskId) })).catch(() => {});
      }
      return;
    }
    if (!result || result.ok === false) {
      settleItem(batch, item, {
        status: result?.status === 'cancelled' ? 'cancelled' : 'failed',
        taskId: result?.taskId,
        reason: result?.reason || result?.error || result?.message || 'task_failed',
      });
      return;
    }
    if (TERMINAL_STATUSES.has(result.status) || (result.mode !== 'async' && !result.taskId)) {
      settleItem(batch, item, {
        status: TERMINAL_STATUSES.has(result.status) ? result.status : 'done',
        taskId: result.taskId, conversationId: result.conversationId,
        answer: result.answer, reason: result.reason, message: result.message,
      });
      return;
    }
    if (result.mode === 'async' && !result.taskId) {
      settleItem(batch, item, { status: 'failed', reason: 'missing_task_id' });
      return;
    }
    if (result.taskId) {
      item.taskId = String(result.taskId);
      taskIdToRef.set(item.taskId, { batchId: batch.batchId, itemId: item.id });
    }
    if (result.conversationId) item.conversationId = String(result.conversationId);
    if (PROMPT_STATUSES.has(result.status)) {
      applyFeedback(batch, item, result);
    } else {
      item.status = 'running';
      emitBatchSnapshot(batch, 'mika:batch:item_running', { itemId: item.id, item: cloneItem(item) });
    }
    if (item.taskId && pendingFeedback.has(item.taskId)) {
      const buffered = pendingFeedback.get(item.taskId);
      pendingFeedback.delete(item.taskId);
      for (const fb of buffered) applyFeedback(batch, item, fb);
    }
  }

  function pumpBatch(batch) {
    if (closed || batch.finishedAt || batch.cancelled) return;
    if (batch.mode === 'serial') {
      if (batch.items.some(it => ACTIVE_STATUSES.has(it.status))) return;
      const next = batch.items.find(it => it.status === 'queued');
      if (next) void launchItem(batch, next);
      return;
    }
    const perDeviceActive = new Map();
    for (const it of batch.items) {
      if (ACTIVE_STATUSES.has(it.status)) {
        perDeviceActive.set(it.profileBotId, (perDeviceActive.get(it.profileBotId) || 0) + 1);
      }
    }
    for (const it of batch.items) {
      if (it.status !== 'queued') continue;
      const batchActive = perDeviceActive.get(it.profileBotId) || 0;
      if (batchActive >= batch.concurrency) continue;
      if (countGlobalActiveOnDevice(it.profileBotId) >= maxC) continue;
      perDeviceActive.set(it.profileBotId, batchActive + 1);
      void launchItem(batch, it);
    }
  }

  function pumpAll() {
    for (const batch of batches.values()) pumpBatch(batch);
  }

  async function submitBatch(input) {
    if (closed) fail('MIKA_BATCH_CLOSED', '任务队列已关闭。');
    const cfg = validateBatchInput(input, { defaultParallelConcurrency: defC, maxParallelConcurrency: maxC });
    const now = Date.now();
    const batch = {
      batchId: `mikabatch_${crypto.randomUUID().slice(0, 12)}`,
      callerBotId: cfg.callerBotId,
      callerBotName: cfg.callerBotName || null,
      callerRunId: cfg.callerRunId,
      profileBotId: cfg.profileBotId,
      title: cfg.title, mode: cfg.mode, concurrency: cfg.concurrency,
      continueOnError: cfg.continueOnError, passContext: cfg.passContext,
      ...(cfg.preflightReadiness !== undefined ? { preflightReadiness: cfg.preflightReadiness } : {}),
      status: 'running', inlineDelivered: false, completionEmitted: false, cancelled: false,
      pendingSyncWaiter: false, resolveWaiter: null, waitTimer: null,
      createdAt: now, startedAt: now, updatedAt: now, finishedAt: null,
      items: cfg.tasks.map(t => ({
        ...t, effectiveGoal: t.goal, status: 'queued', taskId: null, conversationId: null,
        answer: null, reason: null, question: null, options: null, waitingFor: null,
        app: null, message: null, startedAt: null, finishedAt: null, controller: null,
      })),
    };
    batches.set(batch.batchId, batch);
    emitBatchSnapshot(batch, 'mika:batch:created');
    if (!cfg.wait) {
      pumpBatch(batch);
      return { ok: true, mode: 'async', batchId: batch.batchId, batch: snapshotBatch(batch) };
    }
    batch.pendingSyncWaiter = true;
    const outcome = await new Promise(resolve => {
      batch.resolveWaiter = resolve;
      batch.waitTimer = setTimeout(() => {
        batch.waitTimer = null;
        if (!batch.pendingSyncWaiter) return;
        batch.pendingSyncWaiter = false;
        batch.resolveWaiter = null;
        resolve('handoff');
      }, Math.max(1, Math.round(cfg.waitSeconds * 1000)));
      batch.waitTimer.unref?.();
      pumpBatch(batch);
    });
    return { ok: true, mode: outcome, batchId: batch.batchId, batch: snapshotBatch(batch) };
  }

  function onTaskFeedback(feedback) {
    if (!feedback || typeof feedback !== 'object') return { matched: false };
    const directBatchId = feedback.batchId ? String(feedback.batchId).trim() : '';
    const directItemId = feedback.itemId ? String(feedback.itemId).trim() : '';
    if (directBatchId && directItemId) {
      const directBatch = batches.get(directBatchId);
      const directItem = directBatch?.items.find(it => it.id === directItemId);
      if (directBatch && directItem) {
        return applyFeedback(directBatch, directItem, feedback);
      }
    }
    const taskId = String(feedback.taskId || feedback.mikaTaskId || feedback.task_id || '').trim();
    if (!taskId) return { matched: false };
    const ref = taskIdToRef.get(taskId);
    if (!ref) {
      let hasStarting = false;
      for (const b of batches.values()) if (!b.finishedAt && b.items.some(i => i.status === 'starting')) { hasStarting = true; break; }
      if (hasStarting) {
        if (!pendingFeedback.has(taskId)) {
          if (pendingFeedback.size >= 100) pendingFeedback.delete(pendingFeedback.keys().next().value);
          pendingFeedback.set(taskId, []);
        }
        pendingFeedback.get(taskId).push(feedback);
      }
      return { matched: false };
    }
    const batch = batches.get(ref.batchId);
    const item = batch?.items.find(it => it.id === ref.itemId);
    if (!batch || !item) return { matched: false };
    return applyFeedback(batch, item, feedback);
  }

  async function cancelBatch(batchId) {
    const batch = batches.get(String(batchId || ''));
    if (!batch) return { ok: false, code: 'MIKA_BATCH_NOT_FOUND', batchId };
    if (batch.finishedAt) return { ok: true, alreadyFinished: true, batchId: batch.batchId, batch: snapshotBatch(batch) };
    batch.cancelled = true;
    const now = Date.now();
    const toCancel = [];
    for (const it of batch.items) {
      if (TERMINAL_STATUSES.has(it.status)) continue;
      if (it.controller) { try { it.controller.abort(); } catch (_) {} it.controller = null; }
      if (it.taskId) {
        toCancel.push({ botId: it.profileBotId, taskId: it.taskId });
        taskIdToRef.delete(it.taskId);
      }
      it.status = 'cancelled';
      it.reason = 'batch_cancelled';
      it.finishedAt = now;
    }
    if (toCancel.length > 0) {
      batch.updatedAt = now;
      safeEmitSync(snapshotBatch(batch), { type: 'mika:batch:cancelling', batchId: batch.batchId });
    }
    await Promise.allSettled(toCancel.map(c => cancelSingleTask(c)));
    finalizeBatch(batch);
    pumpAll();
    return { ok: true, batchId: batch.batchId, batch: snapshotBatch(batch) };
  }

  async function cancelItem(batchId, itemId) {
    const batch = batches.get(String(batchId || ''));
    if (!batch) return { ok: false, code: 'MIKA_BATCH_NOT_FOUND', batchId };
    const item = batch.items.find(it => it.id === String(itemId || ''));
    if (!item) return { ok: false, code: 'MIKA_BATCH_ITEM_NOT_FOUND', batchId, itemId };
    if (TERMINAL_STATUSES.has(item.status)) {
      return { ok: true, alreadyFinished: true, batchId: batch.batchId, itemId: item.id, item: cloneItem(item), batch: snapshotBatch(batch) };
    }
    const remote = item.taskId ? { botId: item.profileBotId, taskId: item.taskId } : null;
    if (remote) taskIdToRef.delete(remote.taskId);
    if (item.controller) { try { item.controller.abort(); } catch (_) {} }
    if (remote) await Promise.resolve(cancelSingleTask(remote)).catch(() => {});
    settleItem(batch, item, { status: 'cancelled', reason: 'item_cancelled' });
    return { ok: true, batchId: batch.batchId, itemId: item.id, item: cloneItem(item), batch: snapshotBatch(batch) };
  }

  return {
    submitBatch,
    onTaskFeedback,
    getBatch(batchId) {
      const batch = batches.get(String(batchId || ''));
      return batch ? snapshotBatch(batch) : null;
    },
    listBatches(limit = 20) {
      const bounded = Math.max(1, Math.min(MAX_STORED_BATCHES, Math.floor(Number(limit) || 20)));
      return [...batches.values()].reverse().slice(0, bounded).map(snapshotBatch);
    },
    cancelBatch,
    cancelItem,
    close() {
      closed = true;
      pendingFeedback.clear();
      for (const batch of batches.values()) {
        if (batch.waitTimer) { clearTimeout(batch.waitTimer); batch.waitTimer = null; }
        if (batch.pendingSyncWaiter && batch.resolveWaiter) {
          batch.pendingSyncWaiter = false;
          const fn = batch.resolveWaiter;
          batch.resolveWaiter = null;
          fn('handoff');
        }
        for (const it of batch.items) {
          if (it.controller) { try { it.controller.abort(); } catch (_) {} it.controller = null; }
        }
      }
    },
  };
}

module.exports = {
  MAX_BATCH_TASKS,
  BATCH_MODES,
  validateBatchInput,
  formatMikaBatchSummaryMessage,
  createMikaTaskQueue,
};
