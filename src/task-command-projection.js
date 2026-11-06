'use strict';

const { sha } = require('./unified-provenance');
const { validBotId } = require('./persistence');

const MAX_ROWS = 120;
const MAX_DETAIL = 32;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value) ? value : null;
const refId = (ref, type) => ref?.type === type ? id(ref.id) : null;
const list = value => Array.isArray(value) ? value : [];
const clean = (value, cap = 160) => {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (/(?:https?:\/\/|file:\/\/|(?:^|[\s"'\x60(=])(?:\/[^\s]|~\/|[A-Za-z]:[\\/])|(?:sk-|obn_|gh[pousr]_|github_pat_|Bearer\s)[A-Za-z0-9._-]{6,}|\b(?:\d{1,3}\.){3}\d{1,3}\b)/i.test(text)) return '';
  return Array.from(text).slice(0, cap).join('');
};
const time = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value :
  typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) || null : null;
const lookup = (map, key, fallback = 'unknown') => Object.hasOwn(map, key) ? map[key] : fallback;
const RUN_STATUS = Object.freeze({ queued: 'queued', running: 'running', finishing: 'running',
  done: 'ended', failed: 'failed', timed_out: 'failed', canceled: 'canceled', interrupted: 'interrupted',
  waiting_input: 'waiting', needs_review: 'unknown' });
const WORK_STATUS = Object.freeze({ draft: 'draft', ready: 'draft', running: 'running', waiting_input: 'waiting',
  awaiting_review: 'review', completed: 'ended', failed: 'failed', canceled: 'canceled', archived: 'ended' });
const TEAM_STATUS = Object.freeze({ open: 'draft', claimed: 'waiting', running: 'running', review: 'review', done: 'accepted', failed: 'failed' });
const TERMINAL = new Set(['ended', 'failed', 'canceled', 'interrupted']);
const ACTIVE = new Set(['queued', 'running']);
const knownEventActions = new Set(['task_completion_confirmed', 'delegated', 'executor_model_observed', 'team_submitted',
  'team_accepted', 'team_partial_acknowledged', 'team_result_committed', 'team_late_result_archived',
  'delegation_result_returned', 'native_approval_requested', 'native_approval_resolved']);
const accessErrors = new Set(['NOT_FOUND', 'SCOPE_DENIED', 'UW_SCOPE_REVOKED', 'UW_BOT_REVOKED', 'UW_FORBIDDEN', 'UW_THREAD_DELETED',
  'UW_PROJECT_REVOKED', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'UW_ROOT_PROJECT_MISMATCH', 'UW_PROJECT_REQUIRED',
  'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE', 'TA_FORBIDDEN', 'TA_RESULT_CONFLICT', 'TA_PROJECT_MISMATCH', 'TA_PROJECT_FORBIDDEN']);
function readable(callback) {
  try { return callback(); }
  catch (error) { if (!accessErrors.has(error.code)) throw error; return null; }
}

function requestOf(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !['spaceId', 'scopeRevision', 'taskId'].includes(key)) ||
      !id(value.spaceId) || !Number.isSafeInteger(value.scopeRevision) || value.scopeRevision < 0 ||
      (Object.hasOwn(value, 'taskId') && !id(value.taskId))) return null;
  return { spaceId: value.spaceId, scopeRevision: value.scopeRevision, taskId: value.taskId || null };
}

function execution(status, run = {}, overrides = {}) {
  return { status, runId: id(run.id), startedAt: time(run.startedAt), endedAt: time(run.endedAt),
    ended: TERMINAL.has(status), ...overrides };
}
function attention(row) {
  const codes = [];
  if (row.result.coverage === 'blocked') codes.push('TEAM_RESULT_BLOCKED');
  if (row.result.coverage === 'partial') codes.push('TEAM_RESULT_PARTIAL');
  if (row.result.statusOnly && row.result.coverage !== 'blocked') codes.push('TEAM_RESULT_STATUS_ONLY');
  if (row.execution.approvalPending) codes.push('APPROVAL_PENDING');
  if (row.execution.status === 'failed' || row.phase === 'failed') codes.push('EXECUTION_FAILED');
  if (row.execution.status === 'interrupted' || row.phase === 'interrupted') codes.push('EXECUTION_INTERRUPTED');
  if (row.execution.outcomeUnknown || row.execution.status === 'unknown' || row.phase === 'unknown') codes.push('OUTCOME_UNKNOWN');
  if (row.result.status === 'pending' || row.result.delivery === 'pending') codes.push('RESULT_PENDING');
  if (row.result.status === 'unavailable') codes.push('RESULT_UNAVAILABLE');
  if (row.phase === 'waiting') codes.push('AWAITING_INPUT');
  if (row.acceptance.status === 'pending') codes.push('AWAITING_REVIEW');
  return codes;
}
function person(bot, role, working = false) {
  return bot ? { id: bot.id, kind: 'bot', name: clean(bot.name, 100) || bot.id, role,
    color: /^#[a-f\d]{3}(?:[a-f\d]{3})?$/i.test(bot.color || '') ? bot.color : '',
    avatar: typeof bot.avatar === 'string' && /^[A-Za-z\d_-]{1,80}$/.test(bot.avatar) ? bot.avatar : '', working } : null;
}
function actor(value) {
  return value?.sourceType === 'desktop-owner' && value.storeId === 'local' && value.nativeId === 'owner'
    ? { id: 'owner', kind: 'user', name: '', role: 'requester', working: false } : null;
}
function uniquePeople(values) {
  return [...new Map(values.filter(Boolean).map(value => [value.kind + ':' + value.id + ':' + value.role, value])).values()];
}
function detailOf(row, source = {}) {
  return { ...row, runs: [], events: [], evidence: [], related: [], gaps: [], ...source };
}
function event(kind, at, extra = {}) { return { kind, at: time(at), ...extra }; }
function auditEvent(item) {
  if (!id(item.id) || !['start', 'result', 'error', 'approval', 'completion', 'decision', 'end'].includes(item.type) &&
      item.kind !== 'delegation' && item.kind !== 'screen') return null;
  return event(item.kind === 'delegation' ? 'delegation' : item.kind === 'screen' ? 'screen' : 'tool_' + item.type, item.at,
    { id: item.id, runId: id(item.runId) });
}
function errorCode(value) { return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : null; }

function boardTask(task, bots, rawById, audit, guard, approvalRunIds) {
  if (!id(task.id) || !bots.has(task.botId)) return null;
  const raw = rawById.get(task.id);
  const phase = lookup(RUN_STATUS, task.status);
  const runId = id(task.execution?.runId || task.runId) || (raw && time(raw.startedAt) ? id(raw.id) : null);
  const actualRun = runId ? audit.runs.get(runId) : null;
  const sameRun = actualRun?.botId === task.botId ? actualRun : null;
  const receiver = bots.get(task.botId);
  const participants = [person(receiver, 'assignee', phase === 'running')];
  let provenance = 'unrecorded', recordedDelegator = null;
  if (task.dispatchSource === 'user') {
    participants.push(actor({ sourceType: 'desktop-owner', storeId: 'local', nativeId: 'owner' })); provenance = 'recorded';
  } else if (task.dispatchSource === 'bot' && validBotId(task.delegatorBotId)) {
    const bot = bots.get(task.delegatorBotId);
    if (bot) { participants.push(person(bot, 'delegator')); provenance = 'recorded'; recordedDelegator = bot.id; }
    else provenance = 'unavailable';
  } else if (raw && raw.dispatchSource == null) {
    const parent = audit.runs.get(id(task.parentRunId));
    const bot = bots.get(parent?.botId);
    if (bot) { participants.push(person(bot, 'delegator')); provenance = 'parent-run'; }
  }
  const activeExecutor = clean(task.execution?.executorId || task.agentName || task.harness, 80);
  if (activeExecutor && (time(task.startedAt) || task.execution || sameRun)) {
    participants.push({ id: id(activeExecutor) || 'executor', name: activeExecutor, kind: 'executor', role: 'executor', working: phase === 'running' });
  }
  const recordedDelivery = raw && list(receiver.messages).find(message => message?.role === 'bot' &&
    message.taskResultSaved === true && (message.id === 'msg_' + task.id || message.kind === 'task' && message.taskId === task.id));
  const resultBody = raw ? raw.output : task.preview;
  const result = task.resultPending ? { status: 'pending' } : task.status === 'done' && typeof resultBody === 'string' && resultBody.trim()
    ? { status: 'available', evidence: recordedDelivery ? 'delivery-record' : task.readOnly ? 'remote-record' : 'retained-output' }
    : { status: task.status === 'done' ? 'unavailable' : 'unrecorded' };
  const row = { id: task.id, source: task.readOnly ? 'remote-node' : 'task-board',
    title: clean(guard(task.botId, task.title), 160), phase, updatedAt: time(task.endedAt || task.startedAt || task.createdAt),
    ...(['browser', 'desktop', 'text'].includes(task.mode) ? { workType: task.mode } : {}),
    participants: uniquePeople(participants), execution: execution(phase, { ...task, id: runId },
      { code: errorCode(task.errorCode), approvalPending: !task.readOnly && phase === 'running' && approvalRunIds.has(runId),
        outcomeUnknown: task.remoteCancelPending === true || ['sending', 'unknown'].includes(task.remoteSubmission) ||
          phase === 'canceled' && !task.readOnly && Boolean(task.startedAt) && !sameRun?.endedAt }),
    result, acceptance: { status: 'unrecorded' }, destination: { kind: 'bot', botId: task.botId, taskId: task.id },
    ...(raw && !task.readOnly && ACTIVE.has(phase) ? { stop: { kind: 'task', taskId: task.id } } : {}) };
  return { row, detail: () => {
    const events = [];
    if (time(task.createdAt)) events.push(event('task_created', task.createdAt));
    if (recordedDelegator && raw && time(task.createdAt)) events.push(event('handoff', task.createdAt,
      { id: 'dispatch:' + task.id, stage: 'assigned', fromId: recordedDelegator, toId: task.botId }));
    if (time(task.startedAt)) events.push(event('execution_started', task.startedAt, { runId }));
    if (time(task.endedAt)) events.push(event('execution_ended', task.endedAt, { runId, status: phase }));
    for (const item of audit.events) if (runId && item.runId === runId && item.botId === task.botId) {
      const projected = auditEvent(item); if (projected) events.push(projected);
    }
    if (recordedDelivery && task.status === 'done' && !task.resultPending) events.push(event('result_delivered', recordedDelivery.ts));
    const evidence = [{ kind: 'task_record' }];
    if (provenance === 'recorded' || provenance === 'parent-run') evidence.push({ kind: 'delegation_source', provenance });
    if (sameRun) evidence.push({ kind: 'audit_run', runId });
    if (result.status === 'available') evidence.push({ kind: result.evidence });
    if (task.completionStatus === 'confirmed') evidence.push({ kind: 'condition_confirmed' });
    if (task.desktopArtifactResult) evidence.push({ kind: 'artifact_verified' });
    return detailOf(row, { events: orderEvents(events), runs: runId ? [row.execution] : [], evidence,
      gaps: ['ACCEPTANCE_NOT_RECORDED', ...(provenance === 'unrecorded' ? ['DISPATCH_SOURCE_NOT_RECORDED'] : provenance === 'unavailable' ? ['PARTICIPANT_UNAVAILABLE'] : []),
        ...(runId && !sameRun && !task.execution ? ['AUDIT_NOT_RETAINED'] : [])] });
  } };
}

function teamTask(task, bots) {
  if (!id(task.id) || task.assigneeBotId && !bots.has(task.assigneeBotId)) return null;
  const phase = task.status === 'claimed' && task.operatorType === 'ai' ? 'queued' : lookup(TEAM_STATUS, task.status);
  const runId = id(task.runId);
  const state = task.status === 'done' || task.status === 'review' ? runId ? 'ended' : 'unrecorded' :
    task.status === 'running' ? 'running' : task.status === 'failed' && runId ? 'failed' : 'unrecorded';
  const row = { id: task.id, source: 'team-mode', title: clean(task.title), phase, updatedAt: time(task.updatedAt),
    participants: uniquePeople([person(bots.get(task.assigneeBotId), 'assignee', phase === 'running')]),
    operatorType: ['ai', 'human'].includes(task.operatorType) ? task.operatorType : null,
    execution: execution(state, { id: runId }, { code: errorCode(task.errorCode) }),
    result: { status: task.resultAvailable ? 'available' : task.outputMessageId ? 'unavailable' : 'unrecorded' },
    acceptance: { status: task.status === 'done' ? 'accepted' : task.status === 'review' ? 'pending' : 'unrecorded',
      at: task.status === 'done' ? time(task.updatedAt) : null },
    destination: { kind: 'team-task', taskId: task.id },
    ...(task.status === 'running' || task.status === 'claimed' && task.operatorType === 'ai'
      ? { stop: { kind: 'team-task', taskId: task.id, expected: { spaceId: task.spaceId, assigneeBotId: task.assigneeBotId, status: task.status, runId, updatedAt: task.updatedAt } } } : {}) };
  return { row, detail: () => detailOf(row, { runs: runId ? [row.execution] : [],
    events: orderEvents([time(task.createdAt) && event('task_created', task.createdAt),
      row.acceptance.status === 'accepted' && event('task_accepted', task.updatedAt)].filter(Boolean)),
    evidence: [{ kind: 'team_task_record' }, ...(task.resultAvailable ? [{ kind: 'result_record' }] : []),
      ...(task.status === 'done' ? [{ kind: 'explicit_team_completion' }] : [])],
    gaps: [...(!runId ? ['EXECUTION_NOT_RECORDED'] : []), ...(task.outputMessageId && !task.resultAvailable ? ['RESULT_UNAVAILABLE'] : [])] }) };
}

function orderEvents(events) {
  return events.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, MAX_DETAIL);
}
function availableResult(workspace, spaceId, run, readMessage, ref = null) {
  if (run?.status !== 'done' || run.outputError || run.error || run.outcomeUnknown || ['missing', 'corrupt'].includes(run.outputStatus)) return null;
  let threadId = id(run.threadId), messageId = id(run.outputMessageId), digest;
  if (ref) {
    if (ref.runId !== run.id || ref.threadId !== threadId) return null;
    messageId = id(ref.messageId); digest = ref.digest;
  } else {
    if (!id(run.operationId)) return null;
    const operation = readable(() => workspace.repository.getOperation({ spaceId, operationId: run.operationId }));
    if (operation?.kind !== 'thread-execution' || operation.intent?.runId !== run.id || operation.status !== 'confirmed') return null;
    digest = list(operation.steps).find(step => step.status === 'confirmed' && step.receipt?.runId === run.id &&
      step.receipt?.messageId === messageId && /^[a-f0-9]{64}$/.test(step.receipt?.outputDigest || ''))?.receipt?.outputDigest;
  }
  if (!threadId || !messageId || !/^[a-f0-9]{64}$/.test(digest || '')) return null;
  const message = readMessage(threadId, messageId);
  return message?.id === messageId && message.runId === run.id && message.role === 'bot' && !message.resultRef &&
    typeof message.text === 'string' && message.text.trim() && sha(message.text) === digest
    ? { status: 'available', runId: run.id, threadId, messageId } : null;
}

function indexByTask(values, keyOf) {
  const index = new Map();
  for (const value of values) for (const key of new Set([keyOf(value)].flat().filter(Boolean))) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(value);
  }
  return index;
}
function workspaceRecords(workspace, spaceId, selected, bots, teamAsync) {
  const repository = workspace.repository;
  const memberRefs = new Map(selected.bots.filter(bot => bots.has(bot.id)).map(bot => {
    const instance = selected.snapshot?.instances?.find(value => value.spaceId === spaceId && value.botId === bot.id);
    return [workspace.botReference(spaceId, bot.id).id, instance?.name ? { ...bot, name: instance.name } : bot];
  }));
  const byType = type => repository.listEntities({ spaceId, type });
  // Imported TaskBoard and Team Mode mirrors are not separate work items.
  const all = byType('WorkTask').filter(task => !task.sourceRef);
  const allById = new Map(all.map(task => [task.id, task]));
  const allowedTeamRoots = new Map();
  let unavailableTeam = false;
  const allowedRoot = rootId => {
    if (allowedTeamRoots.has(rootId)) return allowedTeamRoots.get(rootId);
    const root = allById.get(rootId);
    const ctx = spaceId !== 'personal' && root?.primaryProjectId && teamAsync &&
      readable(() => teamAsync.ctx(spaceId, false, root.primaryProjectId));
    const allowed = ctx && teamAsync.authorize({ action: 'inspect', ctx, root }) ? { root, ctx } : null;
    if (!allowed) unavailableTeam = true;
    allowedTeamRoots.set(rootId, allowed);
    return allowed;
  };
  const tasks = all.filter(task => {
    if (!id(task.id) || (task.ownerBotRef && !memberRefs.has(refId(task.ownerBotRef, 'BotInstanceRef')))) return false;
    if (task.primaryProjectId && !readable(() => {
      const project = workspace.read(spaceId, 'Project', task.primaryProjectId);
      return !project.archivedAt && !project.deletedAt;
    })) return false;
    if (task.asyncTeam) return Boolean(allowedRoot(task.id));
    if (task.asyncParent) return Boolean(allowedRoot(task.asyncParent.rootId));
    return true;
  });
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const rawRuns = byType('Run');
  const rawRunsByTask = indexByTask(rawRuns, run => refId(run.taskRef, 'WorkTask'));
  const threads = new Map();
  const threadFor = threadId => {
    if (!threads.has(threadId)) threads.set(threadId, readable(() => workspace.thread(spaceId, threadId)));
    return threads.get(threadId);
  };
  const roots = new Map();
  const rootFor = rootId => {
    if (!roots.has(rootId)) roots.set(rootId, readable(() => workspace.root(spaceId, rootId)));
    return roots.get(rootId);
  };
  const runs = rawRuns.filter(run => {
    if (!id(run.id) || !tasksById.has(refId(run.taskRef, 'WorkTask')) ||
        !threadFor(run.threadId) || (run.rootId && !rootFor(run.rootId))) return false;
    if (run.asyncAttempt) {
      const scoped = allowedRoot(run.asyncAttempt.rootId);
      return scoped && (run.projectRef?.id === scoped.root.primaryProjectId) &&
        teamAsync.authorize({ action: 'read-result', ctx: scoped.ctx, root: scoped.root, run });
    }
    return true;
  });
  const runsById = new Map(runs.map(run => [run.id, run]));
  const runsByTask = indexByTask(runs, run => refId(run.taskRef, 'WorkTask'));
  const relations = ['task_delegates_task', 'task_uses_thread', 'task_in_project'].flatMap(predicate =>
    repository.queryRelations({ spaceId, predicate }).filter(relation =>
      tasksById.has(refId(relation.subjectRef, 'WorkTask')) &&
      (predicate === 'task_delegates_task' ? tasksById.has(refId(relation.objectRef, 'WorkTask')) :
        predicate === 'task_uses_thread' ? threadFor(refId(relation.objectRef, 'Thread')) :
          refId(relation.objectRef, 'Project') === tasksById.get(relation.subjectRef.id)?.primaryProjectId)));
  const relationByTask = indexByTask(relations, relation => [refId(relation.subjectRef, 'WorkTask'), refId(relation.objectRef, 'WorkTask')]);
  const eventRows = repository.listActivities({ spaceId }).filter(item => knownEventActions.has(item.action) &&
    (!item.runRef || runsById.has(refId(item.runRef, 'Run'))));
  const eventsByTask = indexByTask(eventRows, item => [refId(item.taskRef, 'WorkTask'), refId(item.objectRef, 'WorkTask'),
    refId(runsById.get(refId(item.runRef, 'Run'))?.taskRef, 'WorkTask')]);
  const readMessage = (threadId, messageId) => readable(() => workspace.transcripts.readMessage({ spaceId, threadId, messageId }));
  const firstRevision = new Map();
  const createdOrder = run => {
    if (!firstRevision.has(run.id)) firstRevision.set(run.id, readable(() => repository.getHistory({ spaceId, ref: { type: 'Run', id: run.id } }))?.[0]?.revision || 0);
    return firstRevision.get(run.id);
  };
  const assignableBots = [...memberRefs].map(([id, bot]) => ({ id, type: 'BotInstanceRef', name: clean(bot.name, 100) || bot.id, botId: bot.id }));

  const entries = tasks.map(task => {
    const state = task.asyncTeam, parent = task.asyncParent;
    const scoped = state ? allowedRoot(task.id) : parent ? allowedRoot(parent.rootId) : null;
    const teamRunIds = state ? new Set(list(state.runIds)) : null;
    const taskRuns = (state ? [...teamRunIds].map(id => runsById.get(id)).filter(Boolean) : runsByTask.get(task.id) || []).sort((a, b) =>
      (time(b.createdAt) || 0) - (time(a.createdAt) || 0) || createdOrder(b) - createdOrder(a));
    const activeRuns = taskRuns.filter(run => ACTIVE.has(lookup(RUN_STATUS, run.status)));
    const latest = activeRuns.find(run => run.status === 'running' || run.status === 'finishing') || activeRuns[0] || taskRuns[0];
    const taskRelations = relationByTask.get(task.id) || [];
    const ownEvents = eventsByTask.get(task.id) || [];
    const delegation = ownEvents.find(item => item.action === 'delegated' && item.objectRef?.id === task.id);
    const working = botRef => activeRuns.some(run => run.executorBotRef?.id === botRef?.id && ['running', 'finishing'].includes(run.status));
    const participant = (ref, role) => person(memberRefs.get(refId(ref, 'BotInstanceRef')), role, working(ref));
    const participants = state ? [participant(state.leaderRef, 'leader'),
      ...list(state.memberRefs).map(ref => participant(ref, taskRuns.some(run => run.asyncAttempt?.kind === 'member' && run.executorBotRef?.id === ref.id) ? 'member' : 'candidate'))] :
      [participant(task.ownerBotRef, parent || delegation ? 'assignee' : 'owner'), participant(delegation?.evidence?.delegatorBotRef, 'delegator'),
        actor(task.creator?.actorRef)];
    const executorRefs = new Set(taskRuns.map(run => refId(run.executorBotRef, 'BotInstanceRef')).filter(Boolean));
    for (const ref of executorRefs) if (!participants.some(person => person?.id === memberRefs.get(ref)?.id)) {
      const executor = memberRefs.get(ref);
      if (executor) participants.push(participant({ type: 'BotInstanceRef', id: ref }, 'executor'));
      else if (/^threadexec_[a-f0-9]{40}$/.test(ref)) {
        const profile = readable(() => workspace.read(spaceId, 'BotInstanceRef', ref));
        if (profile?.executionThreadId) participants.push({ id: ref, name: clean(profile.name, 100), kind: 'executor', role: 'executor',
          working: working({ id: ref }) });
      }
    }
    const expected = state ? state.summaryRef : parent ? latest?.asyncAttempt?.resultRef : null;
    const resultRun = state ? runsById.get(id(expected?.runId)) : latest;
    const proof = state || parent ? expected ? availableResult(workspace, spaceId, resultRun, readMessage, expected) : null :
      availableResult(workspace, spaceId, resultRun, readMessage);
    const acceptanceEvent = ownEvents.find(item => item.action === 'task_completion_confirmed' && item.taskRef?.id === task.id &&
      item.evidence?.kind === 'explicit-owner-task-completion' && item.evidence.runId === item.runRef?.id &&
      refId(item.runRef, 'Run') === latest?.id && latest?.outputMessageId === item.evidence.messageId);
    const teamAcceptance = state && state.acceptance?.criteriaSatisfied === true && time(state.acceptedAt) &&
      state.acceptance.summaryRef?.digest && state.acceptance.summaryRef.digest === state.summaryRef?.digest &&
      state.acceptance.taskRevision === state.taskRevision && state.acceptance.generation === state.generation;
    const accepted = task.status === 'completed' && Boolean(state ? teamAcceptance : acceptanceEvent);
    let phase = accepted ? 'accepted' : lookup(WORK_STATUS, task.status);
    if (!accepted && latest && ACTIVE.has(lookup(RUN_STATUS, latest.status))) phase = lookup(RUN_STATUS, latest.status);
    const outcomeUnknown = Boolean(state?.hasUnknown || latest?.outcomeUnknown || latest?.asyncAttempt?.error?.outcomeUnknown ||
      latest?.status === 'needs_review' || teamRunIds && taskRuns.length !== teamRunIds.size);
    const coverage = ['unknown', 'blocked', 'partial', 'complete'].includes(state?.resultCoverage) ? state.resultCoverage : null;
    const reviewBlocked = state && (state.sealed || state.continuation?.status !== 'committed' || outcomeUnknown || coverage === 'blocked' || !proof);
    if (!accepted && phase === 'review' && reviewBlocked) phase = coverage === 'blocked' ? 'failed' : 'waiting';
    if (parent && phase === 'review') phase = 'ended';
    const approvalEvents = ownEvents.filter(item => item.runRef?.id === latest?.id && item.evidence?.kind === 'native-approval' && id(item.evidence?.approvalId));
    const resolved = new Set(approvalEvents.filter(item => item.action === 'native_approval_resolved' && item.evidence.phase === 'resolved')
      .map(item => item.evidence.approvalId));
    const approvalPending = latest?.status === 'running' && workspace.active?.get(latest.id)?.spaceId === spaceId &&
      approvalEvents.some(item => item.action === 'native_approval_requested' && item.evidence.phase === 'pending' && !resolved.has(item.evidence.approvalId));
    const latestExecution = latest ? execution(lookup(RUN_STATUS, latest.status), latest, {
      code: errorCode(latest.error?.code || latest.asyncAttempt?.error?.code), outcomeUnknown, approvalPending
    }) :
      execution(outcomeUnknown ? 'unknown' : 'unrecorded');
    const isTeam = Boolean(state || parent);
    const threadId = id(latest?.threadId) || taskRelations.find(relation => relation.predicate === 'task_uses_thread')?.objectRef?.id;
    const result = proof ? { ...proof, ...(coverage ? { coverage } : {}),
      ...(state && resultRun?.asyncAttempt?.origin === 'host-status' ? { statusOnly: true } : {}), ...(latest?.returnStatus === 'needs_repair' ? { delivery: 'pending' } : latest?.returnStatus === 'returned' ? { delivery: 'returned' } : {}) }
      : { ...(coverage ? { coverage } : {}), status: latest?.returnStatus === 'needs_repair' ? 'pending' : expected || (latest?.status === 'done' && !state) || phase === 'review'
      ? 'unavailable' : 'unrecorded' };
    const destination = isTeam ? { kind: 'team-execution', taskId: task.id, projectId: scoped.root.primaryProjectId }
      : { kind: 'workspace-task', taskId: task.id, ...(threadId ? { threadId } : {}) };
    const canOpenTeam = spaceId !== 'personal' && !isTeam && !task.parentWorkTaskId && task.status === 'ready' &&
      id(task.primaryProjectId) && memberRefs.has(refId(task.ownerBotRef, 'BotInstanceRef')) &&
      taskRelations.some(relation => relation.predicate === 'task_in_project') &&
      !(rawRunsByTask.get(task.id) || []).some(run =>
        ['queued', 'running', 'finishing', 'needs_review', 'interrupted'].includes(run.status) || run.outcomeUnknown || run.asyncAttempt?.error?.outcomeUnknown);
    const row = { id: task.id, source: isTeam ? 'team-execution' : 'workspace',
      title: clean(task.goal || task.title), phase, updatedAt: Math.max(time(task.updatedAt) || 0, time(latest?.updatedAt) || 0) || null,
      participants: uniquePeople(participants), execution: latestExecution, result, acceptance: { status: accepted ? 'accepted' : phase === 'review' ? 'pending' : 'unrecorded',
        at: accepted ? time(state ? state.acceptedAt : acceptanceEvent.occurredAt) : null }, destination,
      ...(canOpenTeam ? { teamDestination: { kind: 'team-execution', taskId: task.id, projectId: task.primaryProjectId } } : {}),
      ...(state && !state.sealed && !accepted && (ACTIVE.has(phase) || phase === 'waiting' || phase === 'review') ?
        { stop: { kind: 'team-execution', taskId: scoped.root.id, projectId: scoped.root.primaryProjectId } } :
        !isTeam && latest && ACTIVE.has(lookup(RUN_STATUS, latest.status)) && workspace.active?.get(latest.id)?.spaceId === spaceId ?
          { stop: { kind: 'workspace-run', taskId: task.id, runId: latest.id } } : {}) };
    return { row, detail: () => {
      const evidence = [{ kind: 'task_record' }];
      if (proof) evidence.push({ kind: 'verified_output', runId: proof.runId, messageId: proof.messageId });
      if (accepted) evidence.push({ kind: state ? 'explicit_team_acceptance' : 'explicit_owner_acceptance', runId: id(acceptanceEvent?.runRef?.id || expected?.runId) });
      if (delegation) evidence.push({ kind: 'delegation_source', provenance: 'recorded' });
      const related = taskRelations.filter(relation => relation.predicate === 'task_delegates_task').slice(0, MAX_DETAIL).map(relation => {
        const outgoing = relation.subjectRef.id === task.id;
        const peer = tasksById.get(outgoing ? relation.objectRef.id : relation.subjectRef.id);
        return { id: peer.id, title: clean(peer.goal || peer.title), relationship: outgoing ? 'delegated-to' : 'delegated-from' };
      });
      const events = ownEvents.map(item => {
        const runId = refId(item.runRef, 'Run') || id(item.evidence?.runId);
        const action = item.action;
        if (action === 'delegated' && item.evidence?.kind === 'explicit-owner-action') {
          const from = memberRefs.get(refId(item.evidence.delegatorBotRef, 'BotInstanceRef'));
          const to = memberRefs.get(refId(item.evidence.assigneeBotRef, 'BotInstanceRef'));
          const relation = taskRelations.find(value => value.predicate === 'task_delegates_task' &&
            value.subjectRef.id === item.taskRef?.id && value.objectRef.id === item.objectRef?.id);
          if (from && to && relation && tasksById.get(relation.subjectRef.id)?.ownerBotRef?.id === item.evidence.delegatorBotRef.id &&
              tasksById.get(relation.objectRef.id)?.ownerBotRef?.id === item.evidence.assigneeBotRef.id) {
            return event('handoff', item.occurredAt, { id: id(item.id), stage: 'assigned', fromId: from.id, toId: to.id });
          }
        }
        if (action === 'delegation_result_returned' && item.evidence?.kind === 'completed-run-output' &&
            id(item.evidence.returnMessageId) && id(item.evidence.returnThreadId)) {
          const run = runsById.get(runId), child = tasksById.get(item.taskRef?.id), receiver = tasksById.get(item.objectRef?.id);
          const from = memberRefs.get(refId(run?.executorBotRef, 'BotInstanceRef'));
          const to = memberRefs.get(refId(receiver?.ownerBotRef, 'BotInstanceRef'));
          const recipientThread = threadFor(item.evidence.returnThreadId);
          if (run && child && receiver && recipientThread && run.taskRef?.id === child.id && child.parentWorkTaskId === receiver.id &&
              run.returnStatus === 'returned' && run.returnThreadId === recipientThread.id &&
              recipientThread.botRef?.id === receiver.ownerBotRef?.id && recipientThread.primaryTaskId === receiver.id &&
              run.returnMessageId === item.evidence.returnMessageId && run.outputMessageId === item.evidence.messageId &&
              item.evidence.runId === run.id && item.evidence.threadId === run.threadId && from && to &&
              availableResult(workspace, spaceId, run, readMessage)) {
            const pointer = readMessage(recipientThread.id, run.returnMessageId);
            if (pointer?.role === 'system' && pointer.resultRef?.runId === run.id && pointer.resultRef.threadId === run.threadId &&
                pointer.resultRef.messageId === run.outputMessageId && pointer.resultRef.taskId === child.id) {
              return event('handoff', item.occurredAt, { id: id(item.id), runId, stage: 'returned', fromId: from.id, toId: to.id });
            }
          }
        }
        const kinds = { native_approval_requested: 'approval_requested', native_approval_resolved: 'approval_resolved' };
        return event(lookup(kinds, action, action), item.occurredAt, { id: id(item.id), runId: runsById.has(runId) ? runId : null });
      });
      if (scoped) for (const relation of taskRelations) {
        if (relation.predicate !== 'task_delegates_task' || relation.subjectRef.id !== scoped.root.id ||
            relation.evidence?.kind !== 'execution_receipt' ||
            relation.evidence.batchId !== scoped.root.asyncTeam.batchId || !id(relation.id)) continue;
        const child = tasksById.get(relation.objectRef.id);
        const run = (runsByTask.get(child?.id) || []).find(value => value.asyncAttempt?.kind === 'member' &&
          value.asyncAttempt.rootId === scoped.root.id && value.asyncAttempt.taskRevision === child.asyncParent?.taskRevision &&
          value.asyncAttempt.generation === child.asyncParent?.generation && scoped.root.asyncTeam.waitSet?.includes(value.id) &&
          value.executorBotRef?.id === child.ownerBotRef?.id);
        const from = memberRefs.get(refId(scoped.root.asyncTeam.leaderRef, 'BotInstanceRef'));
        const to = memberRefs.get(refId(run?.executorBotRef, 'BotInstanceRef'));
        if (from && to && run) events.push(event('handoff', relation.validFrom || relation.createdAt,
          { id: relation.id, stage: 'assigned', runId: run.id, fromId: from.id, toId: to.id }));
      }
      for (const run of taskRuns.slice(0, MAX_DETAIL)) {
        if (time(run.startedAt)) events.push(event('execution_started', run.startedAt, { runId: run.id }));
        if (time(run.endedAt)) events.push(event('execution_ended', run.endedAt, { runId: run.id, status: lookup(RUN_STATUS, run.status) }));
      }
      return detailOf(row, { acceptanceCriteria: clean(task.acceptanceCriteria, 2000), related, evidence, events: orderEvents(events),
        runs: taskRuns.slice(0, MAX_DETAIL).map(run => ({ ...execution(lookup(RUN_STATUS, run.status), run),
          threadId: id(run.threadId), kind: ['plan', 'member', 'summary'].includes(run.asyncAttempt?.kind) ? run.asyncAttempt.kind : 'execution' })),
        gaps: [...(!latest ? ['EXECUTION_NOT_RECORDED'] : []), ...(row.acceptance.status === 'unrecorded' ? ['ACCEPTANCE_NOT_RECORDED'] : []),
          ...(result.status === 'unavailable' ? ['RESULT_UNAVAILABLE'] : []), ...(outcomeUnknown ? ['OUTCOME_UNKNOWN'] : []),
          ...(taskRuns.length > MAX_DETAIL || events.length > MAX_DETAIL ? ['DETAIL_TRUNCATED'] : [])] });
    } };
  });
  return { entries, assignableBots, unavailableTeam };
}

function projectTaskCommand(request, { workspace, selected, bots: personalBots, localTasks, tasks, audit, approvalRunIds = new Set(),
  teamTasks, teamAsync, boardPartial = false, remoteStatus = 'unavailable', remoteTruncated = false, guard = (_botId, text) => text } = {}) {
  const { spaceId, scopeRevision, taskId } = request;
  const personal = spaceId === 'personal';
  if (!personal && !selected) return { ok: false, spaceId, scopeRevision, code: 'SCOPE_UNAVAILABLE' };
  const bots = new Map();
  for (const bot of list(selected?.bots || personalBots)) if (validBotId(bot?.id)) bots.set(bot.id, bot);
  const entries = [];
  const sources = { taskBoard: personal ? boardPartial ? 'partial' : 'ready' : 'not-in-scope', remoteNode: personal ? remoteStatus : 'not-in-scope',
    workspace: workspace && selected ? 'ready' : 'unavailable', teamMode: personal ? 'not-in-scope' : Array.isArray(teamTasks) ? 'ready' : 'unavailable',
    teamExecution: personal ? 'not-in-scope' : 'ready' };
  const gaps = [{ code: 'RETAINED_HISTORY_ONLY' }];
  if (personal) {
    if (boardPartial) gaps.push({ code: 'TASK_BOARD_PARTIAL' });
    const raws = new Map(list(localTasks).filter(task => !task.spaceId || task.spaceId === 'personal').map(task => [task.id, task]));
    const auditRuns = new Map();
    for (const run of list(audit?.runs)) if (id(run.id) && bots.has(run.botId)) {
      if (!auditRuns.has(run.id)) auditRuns.set(run.id, run);
      else auditRuns.set(run.id, null);
    }
    for (const task of list(tasks)) if ((raws.has(task.id) || task.readOnly === true) && bots.has(task.botId)) {
      const item = boardTask(task, bots, raws, { runs: auditRuns, events: list(audit?.events) }, guard, approvalRunIds);
      if (item) entries.push(item);
    }
    if (remoteStatus === 'unavailable' || remoteStatus === 'partial') gaps.push({ code: 'REMOTE_HISTORY_UNAVAILABLE' });
    if (remoteTruncated) gaps.push({ code: 'REMOTE_HISTORY_TRUNCATED' });
  } else {
    gaps.push({ code: 'UNATTRIBUTED_PERSONAL_TASKS_EXCLUDED' });
    for (const task of list(teamTasks)) if (task.spaceId === spaceId) {
      const item = teamTask(task, bots); if (item) entries.push(item);
    }
  }
  let assignableBots = [];
  if (workspace && selected) {
    try {
      const work = workspaceRecords(workspace, spaceId, selected, bots, teamAsync);
      entries.push(...work.entries); assignableBots = work.assignableBots;
      if (work.unavailableTeam) { sources.teamExecution = 'partial'; gaps.push({ code: 'TEAM_EXECUTION_UNAVAILABLE' }); }
    } catch (_) {
      // A failed read cannot contribute stale records or counts from this source.
      sources.workspace = 'unavailable';
      if (!personal) sources.teamExecution = 'unavailable';
      gaps.push({ code: 'WORKSPACE_UNAVAILABLE' });
    }
  } else gaps.push({ code: 'WORKSPACE_UNAVAILABLE' });
  if (sources.teamMode === 'unavailable') gaps.push({ code: 'TEAM_MODE_UNAVAILABLE' });
  const unique = new Map(), ambiguous = new Set();
  for (const entry of entries) {
    if (unique.has(entry.row.id)) ambiguous.add(entry.row.id);
    unique.set(entry.row.id, entry);
  }
  for (const collision of ambiguous) unique.delete(collision);
  if (ambiguous.size) gaps.push({ code: 'DUPLICATE_TASK_ID' });
  const ordered = [...unique.values()];
  const summary = { total: ordered.length, active: 0, ended: 0, resultAvailable: 0, accepted: 0, needsAttention: 0 };
  for (const { row } of ordered) {
    row.attention = attention(row);
    if (ACTIVE.has(row.phase)) summary.active++;
    if (row.execution.ended) summary.ended++;
    if (row.result.status === 'available') summary.resultAvailable++;
    if (row.acceptance.status === 'accepted') summary.accepted++;
    if (row.attention.length) summary.needsAttention++;
  }
  ordered.sort((a, b) => Number(ACTIVE.has(b.row.phase)) - Number(ACTIVE.has(a.row.phase)) ||
    Number(b.row.attention.length > 0) - Number(a.row.attention.length > 0) ||
    (b.row.updatedAt || 0) - (a.row.updatedAt || 0) || a.row.id.localeCompare(b.row.id));
  const item = taskId ? unique.get(taskId) : null;
  const retained = ordered.slice(0, MAX_ROWS);
  if (item && !retained.includes(item)) retained[retained.length - 1] = item;
  const shown = retained.map(item => item.row);
  if (ordered.length > shown.length) gaps.push({ code: 'TASK_LIST_TRUNCATED' });
  return { ok: true, spaceId, scopeRevision, scope: { kind: personal ? 'personal' : 'space', label: personal ? '' : clean(selected?.name) },
    summary, tasks: shown, assignableBots, canCreate: assignableBots.length > 0, detail: item ? item.detail() : null,
    ...(taskId && !item ? { detailCode: 'TASK_UNAVAILABLE' } : {}),
    coverage: { sources, gaps, shown: shown.length, omitted: ordered.length - shown.length } };
}

module.exports = { requestOf, projectTaskCommand };
