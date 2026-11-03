'use strict';

// A presentation-only projection. Callers supply already authorized records;
// this module never reads a store, follows a path, dispatches or grants access.
const { normalizeUsage } = require('./usage-accounting');
const array = value => Array.isArray(value) ? value : [];
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value) ? value : null;
const label = value => typeof value === 'string' ? value.slice(0, 240) : '';
const ref = (value, type) => value && id(value.id) && (!type || value.type === type)
  ? { type: value.type, id: value.id } : null;
const entityTarget = (type, value) => id(value) ? { type: 'entity', ref: { type, id: value } } : null;
const timestamp = value => {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(number) && Math.abs(number) <= 8640000000000000 ? number : null;
};
const iso = value => timestamp(value) === null ? null : new Date(timestamp(value)).toISOString();
const ACTIVE = new Set(['queued', 'running', 'waiting_input', 'approval', 'paused']);
const HUMAN = new Set(['waiting_input', 'approval', 'awaiting_review', 'needs_review', 'failed', 'interrupted', 'needs_repair']);
const sameScope = (thread, value) => !thread.spaceId || !value.spaceId || value.spaceId === thread.spaceId;
function order(a, b) {
  const ar = Number.isSafeInteger(a.createdRevision) ? a.createdRevision : null;
  const br = Number.isSafeInteger(b.createdRevision) ? b.createdRevision : null;
  if (ar !== null && br !== null && ar !== br) return ar - br;
  return (timestamp(a.createdAt) ?? timestamp(a.startedAt) ?? 0) - (timestamp(b.createdAt) ?? timestamp(b.startedAt) ?? 0);
}

function dependencyWait(task, runs) {
  if (task?.asyncTeam?.phase !== 'waiting') return null;
  const waitSet = new Set(array(task.asyncTeam.waitSet).filter(id));
  const runIds = runs.filter(run => waitSet.has(run.id) && ACTIVE.has(run.status)).map(run => run.id);
  return runIds.length ? { kind: 'waiting_for_bots', requiresUser: false, runIds, target: entityTarget('WorkTask', task.id) } : null;
}

function select(input) {
  const thread = input.thread || {};
  if (!id(thread.id)) return { thread, tasks: [], ids: new Set(), parents: new Map(), runs: [] };
  const tasks = array(input.tasks).filter(task => task && id(task.id) && sameScope(thread, task));
  const relations = array(input.relations).filter(edge => edge && !edge.endedAt && sameScope(thread, edge));
  const ids = new Set(id(thread.primaryTaskId) ? [thread.primaryTaskId] : []);
  const authorizedTaskIds = new Set(tasks.map(task => task.id));
  // A session may have changed its primary task. Its historical Run receipts
  // still explicitly associate the former task, whose authorized subtree must
  // remain visible. Never use a denied/redacted Run or an unsupplied task here.
  for (const run of array(input.runs)) if (run && id(run.id) && !run.redacted && sameScope(thread, run) &&
      run.threadId === thread.id && ref(run.taskRef, 'WorkTask') && authorizedTaskIds.has(run.taskRef.id)) ids.add(run.taskRef.id);
  for (const edge of relations) if (edge.predicate === 'task_uses_thread' &&
      edge.objectRef?.type === 'Thread' && edge.objectRef.id === thread.id && ref(edge.subjectRef, 'WorkTask')) ids.add(edge.subjectRef.id);
  // Explicit task links only. A shared Bot or overlapping timestamps never
  // establish membership, parenthood, retry or causality.
  const parents = new Map();
  function parent(child, owner) {
    if (parents.has(child) || child === thread.primaryTaskId) return;
    const visited = new Set([child]);
    for (let cursor = owner; cursor; cursor = parents.get(cursor)) {
      if (visited.has(cursor)) return;
      visited.add(cursor);
    }
    parents.set(child, owner);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) if (id(task.parentWorkTaskId) && ids.has(task.parentWorkTaskId) && task.id !== task.parentWorkTaskId) {
      parent(task.id, task.parentWorkTaskId);
      if (!ids.has(task.id)) { ids.add(task.id); changed = true; }
    }
    for (const edge of relations) if (edge.predicate === 'task_delegates_task' && ref(edge.subjectRef, 'WorkTask') && ref(edge.objectRef, 'WorkTask') &&
        ids.has(edge.subjectRef.id) && edge.objectRef.id !== edge.subjectRef.id) {
      parent(edge.objectRef.id, edge.subjectRef.id);
      if (!ids.has(edge.objectRef.id)) { ids.add(edge.objectRef.id); changed = true; }
    }
  }
  const runs = array(input.runs).filter(run => run && id(run.id) && !run.redacted && sameScope(thread, run) &&
    (run.threadId === thread.id || run.taskRef?.type === 'WorkTask' && ids.has(run.taskRef.id))).slice().sort(order);
  return { thread, tasks, ids, parents, runs };
}

function projectSessionExecution(input = {}) {
  const { thread, tasks, ids, parents, runs } = select(input);
  const now = timestamp(input.now) ?? Date.now();
  const groups = new Map();
  const taskById = new Map(tasks.map(task => [task.id, task]));
  function group(taskId) {
    if (!groups.has(taskId)) {
      const task = taskById.get(taskId);
      groups.set(taskId, { taskId, parentTaskId: parents.get(taskId) || null,
        title: label(task?.goal || task?.title || thread.title), status: label(task?.status) || null,
        ownerBotRef: ref(task?.ownerBotRef, 'BotInstanceRef'), waiting: dependencyWait(task, runs), steps: [], runGroups: [] });
    }
    return groups.get(taskId);
  }
  for (const taskId of ids) group(taskId);
  const messages = array(input.messages).filter(value => value && sameScope(thread, value));
  const activities = array(input.activities).filter(value => value && sameScope(thread, value));
  const snapshots = array(input.contextSnapshots).filter(value => value && sameScope(thread, value));
  const taskFiles = new Set();
  activities.forEach((event, index) => {
    // Delegation and manually registered artifacts need not belong to a Run.
    // Keep their explicit task ownership rather than inventing a causal Run.
    if (event.runRef?.type === 'Run' || event.objectRef?.type === 'Run' || id(event.runId)) return;
    const taskId = ref(event.taskRef, 'WorkTask')?.id || ref(event.objectRef, 'WorkTask')?.id;
    if (!ids.has(taskId)) return;
    const child = ref(event.objectRef, 'WorkTask');
    const file = ref(event.evidence?.fileRef, 'FileRef') || ref(event.objectRef, 'FileRef');
    const handoff = /handoff|delegat|return/.test(event.action || '');
    if (!file && !handoff) return;
    if (child && child.id !== taskId && !ids.has(child.id)) return;
    const target = file ? { type: 'entity', ref: file } : child ? { type: 'entity', ref: child } : entityTarget('WorkTask', taskId);
    group(taskId).steps.push({ id: taskId + ':activity:' + (id(event.id) || index), kind: file ? 'file' : 'handoff',
      label: label(event.action) || 'Task activity', status: label(event.status || event.decision) || null,
      at: iso(event.at ?? event.occurredAt ?? event.createdAt), target,
      delegatorBotRef: ref(event.evidence?.delegatorBotRef, 'BotInstanceRef'), assigneeBotRef: ref(event.evidence?.assigneeBotRef, 'BotInstanceRef') });
    if (file) taskFiles.add(JSON.stringify([taskId, file.id, event.evidence?.operationId || null]));
  });
  array(input.relations).forEach((edge, index) => {
    if (!edge || edge.endedAt || !sameScope(thread, edge) || edge.predicate !== 'file_produced_by_task' ||
        !ref(edge.subjectRef, 'FileRef') || !ref(edge.objectRef, 'WorkTask') || !ids.has(edge.objectRef.id)) return;
    const taskId = edge.objectRef.id, file = ref(edge.subjectRef, 'FileRef');
    if (taskFiles.has(JSON.stringify([taskId, file.id, edge.evidence?.operationId || null]))) return;
    group(taskId).steps.push({ id: taskId + ':artifact:' + (id(edge.id) || index), kind: 'file', label: 'Registered task artifact', status: null,
      at: iso(edge.validFrom ?? edge.createdAt), target: { type: 'entity', ref: file } });
  });
  for (const run of runs) {
    const taskId = ref(run.taskRef, 'WorkTask')?.id || (run.threadId === thread.id ? id(thread.primaryTaskId) : null);
    const started = timestamp(run.startedAt), ended = timestamp(run.endedAt);
    const measured = started !== null && ended !== null && ended >= started;
    const active = !measured && started !== null && ended === null && ACTIVE.has(run.status) && now >= started;
    const steps = [], seen = new Set();
    function step(value) { if (!seen.has(value.id)) { seen.add(value.id); steps.push(value); } }
    const runTarget = entityTarget('Run', run.id);
    if (started !== null) step({ id: run.id + ':start', kind: 'started', label: 'Run started', status: null, at: iso(started), target: runTarget });
    messages.forEach(message => {
      const linked = message.runId === run.id || message.resultRef?.runId === run.id;
      if (!linked || !id(message.id)) return;
      const threadId = id(message.threadId) || (run.threadId === thread.id ? id(thread.id) : null);
      if (!threadId) return; // Cross-thread messages require an explicit locator.
      if (!message.resultRef && threadId !== run.threadId) return;
      const kind = message.resultRef ? 'handoff' : message.role === 'user' ? 'input' : ['bot', 'assistant'].includes(message.role) ? 'result' : 'message';
      step({ id: run.id + ':message:' + message.id, kind, label: ({ input: 'Input', result: 'Result', handoff: 'Handoff', message: 'Message' })[kind],
        status: null, at: iso(message.ts ?? message.createdAt), target: { type: 'message', threadId, messageId: message.id } });
    });
    activities.forEach((event, index) => {
      if (!(event.runRef?.type === 'Run' && event.runRef.id === run.id || event.objectRef?.type === 'Run' && event.objectRef.id === run.id || event.runId === run.id)) return;
      const approvalId = id(event.approvalId || event.evidence?.approvalId);
      const file = ref(event.evidence?.fileRef, 'FileRef');
      const kind = approvalId ? 'approval' : file ? 'file' : /handoff|delegat|return/.test(event.action || '') ? 'handoff' : /wait|sleep/.test(event.action || '') ? 'wait' : 'activity';
      const target = file ? { type: 'entity', ref: file } : approvalId ? { ...runTarget, approvalId } : runTarget;
      step({ id: run.id + ':activity:' + (id(event.id) || index), kind, label: label(event.action || event.kind) || 'Activity',
        status: label(event.evidence?.kind === 'native-approval'
          ? event.evidence.phase === 'pending' ? 'approval' : event.evidence.decision
          : event.status || event.decision) || null, at: iso(event.at ?? event.occurredAt ?? event.createdAt), target });
    });
    snapshots.forEach((snapshot, index) => {
      if (snapshot.runId !== run.id) return;
      array(snapshot.items).forEach((item, itemIndex) => {
        if (!item || item.redacted || item.sourceRef?.sourceType !== 'file' || !id(item.sourceRef.nativeId)) return;
        step({ id: run.id + ':context:' + (id(snapshot.id) || index) + ':' + itemIndex, kind: 'context',
          label: item.inclusion === 'submitted' ? 'Submitted context file' : 'Planned context file', status: item.inclusion === 'submitted' ? 'submitted' : 'planned',
          // selectedContext/attachArtifact persist this exact nativeId as the
          // FileRef ID. A host-resolved reference takes precedence if supplied.
          at: iso(snapshot.createdAt), target: ref(item.fileRef, 'FileRef') ? { type: 'entity', ref: ref(item.fileRef, 'FileRef') } : entityTarget('FileRef', item.sourceRef.nativeId) });
      });
    });
    if (ended !== null) step({ id: run.id + ':end', kind: 'finished', label: 'Run finished', status: label(run.status), at: iso(ended), target: runTarget });
    steps.sort((a, b) => (timestamp(a.at) ?? Infinity) - (timestamp(b.at) ?? Infinity));
    const attempt = run.asyncAttempt;
    group(taskId).runGroups.push({ id: run.id, threadId: id(run.threadId), taskId, botRef: ref(run.executorBotRef, 'BotInstanceRef'),
      status: label(run.status) || 'unknown', createdAt: iso(run.createdAt), startedAt: iso(started), endedAt: iso(ended),
      durationMs: measured ? ended - started : null, elapsedMs: active ? now - started : null,
      timing: measured ? 'measured' : active ? 'active' : 'unknown',
      attempt: attempt ? { generation: Number.isSafeInteger(attempt.generation) ? attempt.generation : null,
        taskRevision: Number.isSafeInteger(attempt.taskRevision) ? attempt.taskRevision : null, kind: label(attempt.kind) || null } : null,
      usage: run.usage && typeof run.usage === 'object' ? { accounting: normalizeUsage(run.usage) } : null, steps });
  }
  const taskGroups = [...groups.values()];
  taskGroups.forEach(item => item.steps.sort((a, b) => (timestamp(a.at) ?? Infinity) - (timestamp(b.at) ?? Infinity)));
  const summary = summarize(input, { thread, runs, taskById, ids });
  return { schemaVersion: 1, threadId: id(thread.id), taskGroups, attention: summary.attention,
    coverage: { runTiming: 'reported-only', stepTiming: 'events-only', usage: 'reported-only', history: 'supplied-only',
      missingRunTiming: taskGroups.reduce((n, item) => n + item.runGroups.filter(run => run.timing === 'unknown').length, 0) } };
}

function summarize(input, { thread, runs, taskById, ids }) {
  const ownRuns = runs.filter(run => run.threadId === thread.id);
  const latest = ownRuns.at(-1);
  const taskId = id(thread.primaryTaskId) || ref(latest?.taskRef, 'WorkTask')?.id || null;
  const task = taskById.get(taskId);
  let status = latest && (ACTIVE.has(latest.status) || ['failed', 'needs_review', 'interrupted', 'canceled'].includes(latest.status))
    ? latest.status : task?.status || latest?.status || thread.status || 'ready';
  const attention = [];
  const activeRunIds = new Set(runs.filter(run => ACTIVE.has(run.status)).map(run => run.id));
  const approvalStates = new Map();
  array(input.activities).filter(event => event && sameScope(thread, event) && event.evidence?.kind === 'native-approval')
    .slice().sort((a, b) => Number.isSafeInteger(a.revision) && Number.isSafeInteger(b.revision) && a.revision !== b.revision
      ? a.revision - b.revision : (timestamp(a.at ?? a.occurredAt ?? a.createdAt) ?? 0) - (timestamp(b.at ?? b.occurredAt ?? b.createdAt) ?? 0))
    .forEach(event => {
      const runId = ref(event.runRef, 'Run')?.id || ref(event.objectRef, 'Run')?.id;
      const approvalId = id(event.evidence.approvalId);
      if (!activeRunIds.has(runId) || !approvalId || !['pending', 'resolved'].includes(event.evidence.phase)) return;
      approvalStates.set(JSON.stringify([runId, approvalId]), { runId, approvalId, phase: event.evidence.phase, title: event.evidence.title });
    });
  for (const pending of approvalStates.values()) if (pending.phase === 'pending') {
    attention.push({ kind: 'approval', requiresUser: true, title: label(pending.title),
      target: { ...entityTarget('Run', pending.runId), approvalId: pending.approvalId } });
    if (pending.runId === latest?.id) status = 'approval';
  }
  const approval = array(input.activities).find(event => event && sameScope(thread, event) && latest &&
    (event.runRef?.type === 'Run' && event.runRef.id === latest.id || event.objectRef?.type === 'Run' && event.objectRef.id === latest.id || event.runId === latest.id) &&
    id(event.approvalId || event.evidence?.approvalId));
  if (HUMAN.has(status) && status !== 'approval') attention.push({ kind: status, requiresUser: true, target: latest ? entityTarget('Run', latest.id) : entityTarget('WorkTask', taskId) || entityTarget('Thread', thread.id) });
  if (status === 'approval' && approval && !attention.some(item => item.kind === 'approval' && item.target?.ref?.id === latest?.id)) attention.push({ kind: 'approval', requiresUser: true,
    target: { ...entityTarget('Run', latest.id), approvalId: id(approval.approvalId || approval.evidence?.approvalId) } });
  // An old ordinary failure remains history. An explicit unresolved external
  // outcome survives later unrelated work until its own authority clears it.
  for (const run of runs) if (run.outcomeUnknown === true || run.asyncAttempt?.error?.outcomeUnknown === true) {
    const existing = attention.find(item => item.kind === 'needs_review' && item.target?.ref?.type === 'Run' && item.target.ref.id === run.id);
    if (!existing) attention.push({ kind: 'needs_review', requiresUser: true, outcomeUnknown: true, target: entityTarget('Run', run.id) });
    else existing.outcomeUnknown = true;
  }
  // For delegated tasks only the supplied task's explicit current state can
  // establish a present human action; a new sibling Run is not a retry receipt.
  const childIds = new Set([...ids].filter(value => value && value !== taskId));
  for (const childId of childIds) {
    const child = taskById.get(childId);
    if (child && HUMAN.has(child.status) && child.status !== 'approval') attention.push({ kind: child.status, requiresUser: true, taskId: childId, target: entityTarget('WorkTask', childId) });
  }
  for (const candidateId of new Set([taskId, ...childIds])) {
    const waiting = dependencyWait(taskById.get(candidateId), runs);
    if (waiting) attention.push(waiting);
  }
  for (const wait of array(input.botWaits)) if (wait?.threadId === thread.id && sameScope(thread, wait)) attention.push({ kind: 'waiting', requiresUser: false,
    reason: label(wait.reason) || null, waitKind: ['bot-message', 'manual'].includes(wait.reason) ? wait.reason : 'unknown',
    label: wait.reason === 'bot-message' ? 'Reply continuation registered' : wait.reason === 'manual' ? 'Manual continuation registered' : 'Continuation reason unknown',
    registeredAt: iso(wait.registeredAt), target: entityTarget('Thread', thread.id) });
  return { threadId: id(thread.id), taskId, taskTitle: label(task?.goal || task?.title || thread.title),
    botRef: ref(latest?.executorBotRef, 'BotInstanceRef') || ref(thread.botRef, 'BotInstanceRef'), status,
    latestRunId: latest?.id || null, attention, needsAttention: attention.some(item => item.requiresUser), runCount: ownRuns.length,
    failureCount: ownRuns.filter(run => ['failed', 'interrupted', 'needs_review'].includes(run.status)).length,
    historicalFailureCount: ownRuns.filter(run => run !== latest && ['failed', 'interrupted', 'needs_review'].includes(run.status)).length };
}

function projectSessionSummary(input = {}) {
  const { thread, tasks, runs, ids } = select(input);
  return summarize(input, { thread, runs, ids, taskById: new Map(tasks.map(task => [task.id, task])) });
}

module.exports = { projectSessionExecution, projectSessionSummary };
