'use strict';

const crypto = require('node:crypto');
const { diagnoseAgentFailure } = require('./agent-error-remediation');
const { classifyDispatchEvidence, digest } = require('./bot-service-contract');
const { sha } = require('./unified-provenance');
const { isSettledTerminal } = require('./tasks');

const REF_TYPES = new Set(['Run', 'WorkTask', 'Thread', 'Project']);
const DIAGNOSIS_KINDS = {
  auth_401: 'auth', quota_429: 'quota', model_invalid: 'model',
  codex_home_required: 'auth', binary_missing: 'agent', openclaw_gateway_unavailable: 'connection',
  network_timeout: 'connection', outcome_unknown: 'unknown'
};
const DISPATCHABLE_KINDS = new Set(['auth', 'quota', 'connection', 'model', 'agent', 'execution']);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,99}$/;
const HEX = /^[a-f0-9]{64}$/;
const actionable = (id, enabled = true) => ({ id, enabled });
const ref = (type, id) => ({ type, id });
const clean = (text, length = 160) => typeof text === 'string'
  ? text.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, length).toWellFormed() : '';
const validId = value => typeof value === 'string' && ID.test(value);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }

function diagnosis({ error, code, agentId, stage }) {
  const errorCode = typeof code === 'string' && CODE.test(code) ? code : null;
  const diagnostic = diagnoseAgentFailure({ error, errorCode, agentId });
  const kind = /^UW_(?:ROOT|WORKTREE|PROJECT)|^ROOT_|^SCOPE_/.test(errorCode || '') ? 'workspace'
    : /PROTOCOL|VERSION|CAPABILITY|MISSING_CLI/.test(errorCode || '') ? 'agent'
      : DIAGNOSIS_KINDS[diagnostic.category] || 'execution';
  return { kind, code: errorCode, stage };
}

function recoveryActions(blocker, { hasRoot = false, retry = false, alternate = false, repair = false, verify = false } = {}) {
  const actions = [actionable('inspect-run')];
  if (hasRoot) actions.push(actionable('inspect-files'));
  if (repair) actions.push(actionable('repair-return'));
  if (verify) actions.push(actionable('verify-goal'));
  if (blocker?.kind === 'auth' || blocker?.kind === 'quota') actions.push(actionable('open-agent-account'));
  if (blocker?.kind === 'model' || blocker?.kind === 'connection' || blocker?.kind === 'quota') actions.push(actionable('open-model-settings'));
  if (blocker?.kind === 'auth' || blocker?.kind === 'agent' || blocker?.kind === 'execution') actions.push(actionable('open-agent-settings'));
  if (alternate && DISPATCHABLE_KINDS.has(blocker?.kind)) actions.push(actionable('choose-alternative'));
  if (retry) actions.push(actionable('retry'));
  return actions;
}

function progress(admission, dispatch, output, delivery, verification) {
  return { status: [admission, dispatch, output, delivery, verification].every(value => value === 'unknown') ? 'unavailable' : 'recorded',
    items: [
      { id: 'admission', status: admission }, { id: 'dispatch', status: dispatch },
      { id: 'output', status: output }, { id: 'delivery', status: delivery },
      { id: 'verification', status: verification }
    ] };
}

function executionOperation(service, spaceId, run) {
  if (!validId(run.operationId)) return null;
  const operation = service.repository.getOperation({ spaceId, operationId: run.operationId });
  return operation?.kind === 'thread-execution' && operation.intent?.runId === run.id &&
    operation.intent.threadId === run.threadId ? operation : null;
}

function dispatchStatus(run, operation) {
  if (!operation || run.resolution === 'user-confirmed-unknown') return 'unknown';
  if (operation.steps?.some(step => step.status === 'dispatched' && step.receipt?.runId === run.id)) return 'confirmed';
  if (operation.status !== 'failed' || run.status !== 'failed' || run.outcomeUnknown !== false) return 'unknown';
  const explicitProof = operation.steps?.some(step => step.status === 'failed' && step.receipt?.runId === run.id &&
    step.receipt.externalDispatch === false);
  const mechanicalProof = run.dispatchEvidence?.adapterId === run.adapterId &&
    classifyDispatchEvidence(run.dispatchEvidence).state === 'not-sent';
  return explicitProof || mechanicalProof ? 'not-started' : 'unknown';
}

function outputReceipt(service, spaceId, run, operation) {
  if (!operation || operation.status !== 'confirmed' || run.status !== 'done' ||
      run.outcomeUnknown || !run.outputMessageId || run.error ||
      ['missing', 'corrupt'].includes(run.outputStatus)) return null;
  const confirmed = operation.steps?.find(step => step.status === 'confirmed' && step.receipt?.runId === run.id &&
    step.receipt?.messageId === run.outputMessageId && HEX.test(step.receipt?.outputDigest || ''));
  if (!confirmed) return null;
  const messages = service.transcripts.read({ spaceId, threadId: run.threadId }).messages;
  const output = messages.find(message => message.id === run.outputMessageId && message.runId === run.id &&
    message.role === 'bot' && !message.resultRef);
  return typeof output?.text === 'string' && sha(output.text) === confirmed.receipt.outputDigest ? confirmed.receipt : null;
}

// Host-internal verifier for an already admitted native attempt. Callers
// must supply a plan pinned by the host before dispatch; this read alone
// cannot authorize dispatch, prove task acceptance, or select a target.
function readPinnedNativeAttemptReceipt(service, plan) {
  try {
    const { spaceId, operationId, sourceRunId, threadId, ownerBotRefId, taskId,
      projectId, rootId, locatorRevision, filesystemIdentity, requestDigest, configIdentity, adapterId = 'codex' } = plan;
    if (!['claude','codex'].includes(adapterId)) return null;
    if (spaceId !== 'personal' || ![operationId, sourceRunId, threadId, ownerBotRefId, projectId, rootId].every(validId) ||
        (taskId !== null && !validId(taskId)) || ![requestDigest, configIdentity].every(x => typeof x === 'string' && HEX.test(x))) return null;
    const operation = service.repository.getOperation({ spaceId, operationId });
    if (operation?.kind !== 'thread-execution' || operation.status !== 'confirmed' ||
        operation.intent?.requestDigest !== requestDigest || operation.intent?.threadId !== threadId ||
        operation.intent?.runId !== operation.initialRunRef?.id || !validId(operation.initialRunRef?.id) ||
        operation.initialRunRef.id === sourceRunId) return null;
    const run = service.read(spaceId, 'Run', operation.initialRunRef.id);
    const thread = service.thread(spaceId, threadId);
    const owner = thread.participatingBotRef || thread.botRef;
    const identity = run.sessionIdentity;
    if (run.archivedAt || run.deletedAt || thread.archivedAt || thread.deletedAt ||
        owner?.id !== ownerBotRefId || run.executorBotRef?.id !== thread.botRef?.id ||
        run.operationId !== operationId || run.threadId !== threadId || run.projectRef?.id !== projectId ||
        (run.taskRef?.id ?? null) !== taskId || (thread.primaryTaskId ?? null) !== taskId ||
        run.rootId !== rootId || thread.rootId !== rootId || thread.primaryProjectId !== projectId ||
        run.adapterId !== adapterId || run.hostId !== 'local' ||
        identity?.configIdentity !== configIdentity || identity?.threadId !== threadId ||
        identity?.rootId !== rootId || identity?.locatorRevision !== locatorRevision ||
        !validId(run.nativeSessionLinkId) || !validId(run.nativeSessionId)) return null;
    service.botId(spaceId, owner);
    if (taskId) {
      const task = service.read(spaceId, 'WorkTask', taskId);
      if (task.archivedAt || task.deletedAt || task.primaryProjectId !== projectId || task.ownerBotRef?.id !== ownerBotRefId) return null;
    }
    const root = authorizedRoot(service, spaceId, run);
    if (!root || root.status !== 'online' || root.filesystemIdentity !== filesystemIdentity) return null;
    const link = service.read(spaceId, 'NativeSessionLink', run.nativeSessionLinkId);
    const terminal = run.nativeTerminalEvidence;
    if (link.threadId !== threadId || link.adapterId !== adapterId || link.nativeSessionId !== run.nativeSessionId ||
        link.identity?.identitySha256 !== identity.identitySha256 ||
        terminal?.trusted !== true || terminal.state !== 'completed' || terminal.runId !== run.id ||
        terminal.sessionId !== run.nativeSessionId || !validId(terminal.turnId)) return null;
    if (adapterId === 'codex' ? terminal.turnId !== run.nativeTurnId || !link.nativeEnvironmentIdentity ||
        terminal.environmentIdentity !== link.nativeEnvironmentIdentity :
        terminal.kind !== 'claude-cli-result' || terminal.turnId !== run.claudeResultId ||
        !['claude-cli-init','claude-cli-resume'].includes(link.evidence?.kind)) return null;
    const receipt = outputReceipt(service, spaceId, run, operation);
    // A live write is committed; reopening can mark the same intact output
    // available after storage integrity checks. The durable receipt is required either way.
    if (!receipt || !['committed', 'available'].includes(run.outputStatus)) return null;
    return Object.freeze({ runId: run.id, effectDigest: sha([operationId, run.id, link.id, terminal.turnId, receipt.messageId, receipt.outputDigest]) });
  } catch { return null; }
}

function explicitVerification(service, spaceId, task, run, receipt) {
  if (!task || !receipt || task.status !== 'completed') return false;
  return service.repository.listActivities({ spaceId, ref: ref('WorkTask', task.id) }).some(event =>
    event.action === 'task_completion_confirmed' && event.taskRef?.id === task.id && event.runRef?.id === run.id &&
    event.evidence?.kind === 'explicit-owner-task-completion' && event.evidence.runId === run.id &&
    event.evidence.messageId === receipt.messageId);
}

function orderedRuns(service, spaceId, runs) {
  // The current entity revision moves on every write. Admission is ordered by
  // the original row, so settling an older run cannot make it the latest.
  const original = run => service.repository.getHistory({ spaceId, ref: ref('Run', run.id) })[0]?.revision ?? 0;
  return runs.map(run => [run, original(run)]).sort((a, b) => b[1] - a[1]).map(([run]) => run);
}

function viewRun(service, spaceId, requested) {
  if (requested.type === 'Run') return service.read(spaceId, 'Run', requested.id);
  if (requested.type === 'Thread') service.thread(spaceId, requested.id);
  else service.read(spaceId, requested.type, requested.id);
  const runs = service.repository.listEntities({ spaceId, type: 'Run', includeArchived: true });
  const [latest, previous] = orderedRuns(service, spaceId, runs.filter(run => !run.archivedAt && !run.deletedAt &&
    (requested.type === 'Project' ? run.projectRef?.id === requested.id :
      requested.type === 'WorkTask' ? run.taskRef?.id === requested.id : run.threadId === requested.id)));
  // Keep a live or settled retry tied to the original card when reopening a
  // project, task, or thread. Read-only views must not start another attempt.
  if (latest && previous && previous.threadId === latest.threadId && validId(previous.operationId) &&
      existingRetry(service, spaceId, previous, recoveryOperationId(previous, 'retry'))?.id === latest.id) return previous;
  return latest || null;
}

function recoveryOperationId(run, action) {
  return 'project-task-' + action + ':' + sha([run.operationId, run.id]);
}

function retrySource(run) {
  return { runId: run.id, operationId: run.operationId, revision: run.revision };
}

function retryOperationId(service, spaceId, run, operationId) {
  return service.botService ? service.botServiceOperationId({ spaceId, threadId: run.threadId, operationId }) : operationId;
}

const ALTERNATE_RESERVATION_KIND = 'project-task-alternate-reservation';
function projectTaskRecoverySlot(service, spaceId, run) {
  return retryOperationId(service, spaceId, run, recoveryOperationId(run, 'retry'));
}
function reservedAlternate(service, spaceId, run) {
  if (!validId(run?.operationId)) return false;
  const slot = service.repository.getOperation({ spaceId, operationId: projectTaskRecoverySlot(service, spaceId, run) });
  return slot?.kind === ALTERNATE_RESERVATION_KIND && slot.intent?.sourceRunRef?.id === run.id;
}

function existingRetry(service, spaceId, run, operationId) {
  const stored = service.repository.getOperation({ spaceId, operationId: retryOperationId(service, spaceId, run, operationId) });
  if (stored?.kind !== 'thread-execution' || stored.intent?.threadId !== run.threadId ||
      !validId(stored.intent?.runId) || sha(stored.intent.recoverySource ?? null) !== sha(retrySource(run))) return null;
  const attempt = service.read(spaceId, 'Run', stored.intent.runId);
  if (attempt.threadId !== run.threadId || attempt.taskRef?.id !== run.taskRef?.id ||
      attempt.projectRef?.id !== run.projectRef?.id || attempt.rootId !== run.rootId) {
    fail('UW_RECOVERY_CONFLICT', '恢复记录与原工程不一致，请检查执行记录。');
  }
  return attempt;
}

function authorizedRoot(service, spaceId, run) {
  if (!run.rootId || !run.projectRef?.id) return null;
  try {
    if (!service.activeProjectRoots(spaceId, run.projectRef.id).includes(run.rootId)) return null;
    const root = service.root(spaceId, run.rootId);
    return root.locatorRevision === run.sessionIdentity?.locatorRevision && root.canonicalPath === run.cwd ? root : null;
  } catch (error) {
    if (!['NOT_FOUND', 'SCOPE_DENIED', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'ROOT_ACCESS_DENIED',
      'ROOT_OFFLINE', 'ROOT_PATH_CHANGED', 'ENOENT', 'EACCES'].includes(error.code)) throw error;
    return null;
  }
}

function goalAtAdmission(service, spaceId, task, operation) {
  if (!task || !Number.isSafeInteger(operation?.initialRunRevision)) return null;
  return service.repository.getHistory({ spaceId, ref: ref('WorkTask', task.id) })
    .filter(version => version.revision <= operation.initialRunRevision).at(-1) || null;
}

function retryInput(service, scope, source, operation, thread, task, root, isLatest) {
  if (!isLatest || !root || source.goalSupervision || task?.archivedAt || task?.deletedAt ||
      ['completed', 'canceled'].includes(task?.status) || task?.goalSupervisionRunId || task?.asyncTeam || task?.asyncParent ||
      thread.kind === 'team-attempt' || operation.intent.continuationSource ||
      thread.primaryProjectId !== source.projectRef?.id || thread.botRef?.id !== source.executorBotRef?.id ||
      (task && task.primaryProjectId !== source.projectRef.id)) return null;
  const originalGoal = goalAtAdmission(service, scope.spaceId, task, operation);
  if (task && (!originalGoal || task.goal !== originalGoal.goal || task.acceptanceCriteria !== originalGoal.acceptanceCriteria)) return null;
  const messages = service.transcripts.read({ spaceId: scope.spaceId, threadId: thread.id }).messages;
  const originalRow = messages.find(row => row.runId === source.id && row.role === 'user' &&
    row.id === 'message_' + sha([source.id, 'user']).slice(0, 40));
  const originalText = originalRow?.text || task?.goal;
  if (typeof originalText !== 'string' || !originalText.trim()) return null;
  const directContext = service.contextRefs([...(task?.delegationContextRefs || []), ...(thread.handoffContextRefs || [])]);
  const knownContext = [...new Map(directContext.map(item => [sha(item), item])).values()];
  // An interactive attachment or a moved goal is not reconstructible from an
  // outbox digest. The original prompt, context refs and optional root must
  // match before a new attempt can ever be admitted.
  if (![null, root.id].some(originalRoot => sha([originalText.trim(), knownContext, originalRoot]) === operation.intent.requestDigest)) return null;
  return { ...scope, threadId: thread.id, ...(task ? { taskId: task.id } : {}), rootId: root.id,
    operationId: recoveryOperationId(source, 'retry'), action: originalRow?.kind === 'task-brief' ? 'startTask' : 'sendThread',
    text: originalText.trim(), expectedControlEpoch: Number.isSafeInteger(thread.controlEpoch) ? thread.controlEpoch : 0 };
}

function workspaceProjection(service, scope, original, retry, { inspectReserved = false, verifiedSuccessorId = null } = {}) {
  const { spaceId } = scope;
  const run = retry || original;
  const thread = service.thread(spaceId, run.threadId);
  if (run.executorBotRef) service.botId(spaceId, run.executorBotRef);
  const task = run.taskRef?.type === 'WorkTask' ? service.read(spaceId, 'WorkTask', run.taskRef.id) : null;
  const project = run.projectRef?.type === 'Project' ? service.read(spaceId, 'Project', run.projectRef.id) : null;
  const operation = executionOperation(service, spaceId, run);
  const dispatch = dispatchStatus(run, operation);
  const root = authorizedRoot(service, spaceId, run);
  const receipt = outputReceipt(service, spaceId, run, operation);
  const originalGoal = goalAtAdmission(service, spaceId, task, executionOperation(service, spaceId, original));
  const sameGoal = Boolean(originalGoal && task.goal === originalGoal.goal && task.acceptanceCriteria === originalGoal.acceptanceCriteria);
  const verified = sameGoal && explicitVerification(service, spaceId, task, run, receipt);
  const active = ['queued', 'running'].includes(run.status);
  const unknown = !active && (run.outcomeUnknown === true || run.status === 'needs_review' ||
    run.status === 'interrupted' || run.resolution === 'user-confirmed-unknown' ||
    (run.status === 'failed' && dispatch === 'unknown') || (run.status === 'done' && !receipt));
  const failedReturn = Boolean(receipt && run.returnStatus === 'needs_repair');
  const needsVerification = Boolean(receipt && sameGoal && task.status === 'awaiting_review' && !failedReturn);
  const status = active ? 'recovering' : verified ? 'completed' : needsVerification ? 'awaiting-verification' :
    unknown || receipt && !failedReturn ? 'needs-review' : 'blocked';
  const stage = failedReturn ? 'delivery' : needsVerification ? 'acceptance'
    : dispatch === 'not-started' ? 'before-dispatch' : dispatch === 'confirmed' ? 'after-dispatch' : 'unverified';
  const blocker = verified || active ? null : failedReturn ? { kind: 'delivery', code: 'UW_RETURN_FAILED', stage }
    : needsVerification ? { kind: 'acceptance', code: null, stage }
      : diagnosis({ error: run.error?.message, code: run.error?.code, agentId: run.adapterId, stage });
  if (unknown && blocker?.kind === 'execution') blocker.kind = 'unknown';

  const latest = project ? orderedRuns(service, spaceId,
    service.repository.listEntities({ spaceId, type: 'Run', includeArchived: true }).filter(candidate =>
      (candidate.threadId === run.threadId || task && candidate.taskRef?.id === task.id) && candidate.id !== verifiedSuccessorId))[0] : null;
  const isLatest = latest?.id === run.id;
  const alternateReserved = !retry && dispatch === 'not-started' && reservedAlternate(service,spaceId,original);
  const candidate = !retry && (!alternateReserved || inspectReserved) && dispatch === 'not-started' && project ? retryInput(service, scope, run, operation, thread, task, root, isLatest) : null;
  const verificationStatus = verified ? 'passed' : needsVerification ? 'pending' :
    dispatch === 'not-started' ? 'not-run' : 'unavailable';
  const card = {
    sourceKind: 'workspace-run', runId: original.id, operationId: original.operationId || null, revision: original.revision,
    ...(retry ? { retryRunId: retry.id } : {}), ...(alternateReserved ? { alternateReserved: true } : {}), projectId: project?.id || null, projectName: clean(project?.name),
    threadId: thread.id, taskId: task?.id || null, rootId: root?.id || null,
    title: clean(originalGoal?.goal || task?.goal || thread.title),
    acceptanceCriteria: clean(originalGoal?.acceptanceCriteria || '', 500),
    ...(receipt ? { outputMessageId: receipt.messageId } : {}),
    status, blocker,
    executor: { id: clean(run.adapterId, 80) },
    progress: progress(operation ? 'confirmed' : 'unknown', active && dispatch === 'unknown' ? 'pending' : dispatch,
      receipt ? 'confirmed' : dispatch === 'not-started' ? 'not-started' : 'unknown',
      receipt && !failedReturn && (!task?.parentWorkTaskId || run.returnStatus === 'returned') ? 'confirmed'
        : receipt && failedReturn ? 'unmet' : dispatch === 'not-started' ? 'not-started' : 'unknown',
      verified ? 'confirmed' : needsVerification ? 'pending' : dispatch === 'not-started' ? 'not-started' : 'unknown'),
    verification: { status: verificationStatus },
    actions: recoveryActions(blocker, { hasRoot: !!root, retry: !!candidate,
      // Viewing an alternate for this task requires the same clean boundary as retry.
      // The action still only opens settings; it never starts another run.
      alternate: !!candidate && !active && !unknown && !failedReturn && !needsVerification && !verified,
      repair: failedReturn, verify: needsVerification }),
  };
  return { card, candidate };
}

function readProjectTaskRecovery(service, input) {
  const { spaceId, scopeRevision } = input || {};
  const selectors = [['runId','Run'], ['taskId','WorkTask'], ['threadId','Thread'], ['projectId','Project']]
    .filter(([key]) => input?.[key] !== undefined).map(([key, type]) => ref(type, input[key]));
  if (input?.ref !== undefined) selectors.push(input.ref);
  const [target] = selectors;
  if (selectors.length !== 1 || !Number.isSafeInteger(scopeRevision) || scopeRevision < 0 ||
      !REF_TYPES.has(target?.type) || !validId(target.id)) {
    fail('UW_RECOVERY_INVALID', '请选择有效的原任务或执行记录。');
  }
  service.selection(spaceId);
  const original = viewRun(service, spaceId, target);
  if (!original || original.archivedAt || original.deletedAt ||
      !['failed', 'interrupted', 'needs_review'].includes(original.status) &&
      original.returnStatus !== 'needs_repair' && !(original.status === 'done' && original.taskRef)) return { recovery: null };
  const retry = validId(original.operationId) ? existingRetry(service, spaceId, original, recoveryOperationId(original, 'retry')) : null;
  return { recovery: workspaceProjection(service, { spaceId, scopeRevision }, original, retry).card };
}

// Host-only metadata for an alternate-executor confirmation. Do not expose
// the original prompt, context references or local paths to a caller.
function readProjectTaskAlternateProof(service, { spaceId, scopeRevision, runId, revision }, { inspectReserved = false, readClaim = null } = {}) {
  if (spaceId !== 'personal' || !validId(runId) || !Number.isSafeInteger(revision) || revision < 1 ||
      !Number.isSafeInteger(scopeRevision) || scopeRevision < 0) fail('UW_RECOVERY_INVALID', '原执行与恢复范围无效。');
  service.selection(spaceId);
  const original = service.read(spaceId, 'Run', runId);
  if (original.revision !== revision || original.archivedAt || original.deletedAt || original.status !== 'failed' ||
      service.active.has(runId) || !original.operationId || !original.executorBotRef ||
      !['claude', 'codex'].includes(original.adapterId)) return null;
  const operationId = recoveryOperationId(original, 'retry');
  if (existingRetry(service, spaceId, original, operationId)) return null;
  const scope = { spaceId, scopeRevision };
  let verifiedSuccessorId=null;
  let pinnedTaskRevision=null;
  // Only a stored claim may be passed here, and only by the *read-only*
  // reconciliation path. Prove the exact native successor, not the newest run.
  if (readClaim && original.taskRef?.id && validId(readClaim.targetThreadId) && Number.isSafeInteger(readClaim.taskRevision)) {
    const task=service.read(spaceId,'WorkTask',original.taskRef.id);
    const sourceThread=service.thread(spaceId,original.threadId);
    const owner=sourceThread.participatingBotRef || sourceThread.botRef;
    const sourceRoot=authorizedRoot(service,spaceId,original);
    const sourceOperation=executionOperation(service,spaceId,original);
    if (!sourceRoot || !sourceOperation || !owner) return null;
    const receipt=readPinnedNativeAttemptReceipt(service,{spaceId,operationId:readClaim.targetOperationId,
      sourceRunId:runId,threadId:readClaim.targetThreadId,ownerBotRefId:owner.id,taskId:task.id,
      projectId:task.primaryProjectId,rootId:sourceRoot.id,locatorRevision:sourceRoot.locatorRevision,
      filesystemIdentity:sourceRoot.filesystemIdentity,requestDigest:sourceOperation.intent.requestDigest,
      configIdentity:readClaim.targetConfigIdentity,adapterId:readClaim.targetEngine ?? 'codex'});
    if (receipt) {
      const reviewed=service.repository.getOperation({spaceId,operationId:readClaim.targetOperationId+':task-review'});
      if (task.status!=='awaiting_review'||!reviewed?.results?.some(row=>row.entity?.type==='WorkTask'&&
          row.entity.id===task.id&&row.entity.revision===task.revision&&row.entity.status==='awaiting_review')) return null;
      verifiedSuccessorId=receipt.runId;
      pinnedTaskRevision=readClaim.taskRevision;
    }
  }
  const { card, candidate } = workspaceProjection(service, scope, original, null, { inspectReserved, verifiedSuccessorId });
  if (!candidate || !card.actions.some(action => action.id === 'choose-alternative' && action.enabled)) return null;
  const root = service.root(spaceId, candidate.rootId);
  const thread = service.thread(spaceId, candidate.threadId);
  // Reject fork targets, automatic continuation, and changed control. This
  // approval is for one original task/Thread, not a grant to a related lane.
  if (thread.archivedAt || thread.deletedAt || thread.logicalHandoff || thread.handoffTargetThreadId ||
      thread.handoffTransactionId || thread.continuationIntent || thread.pendingExecutionBinding ||
      root.status !== 'online' || root.hostId !== 'local' || !validId(root.id) ||
      !Number.isSafeInteger(root.locatorRevision) || typeof root.filesystemIdentity !== 'string' || !root.filesystemIdentity) return null;
  const task = candidate.taskId ? service.read(spaceId, 'WorkTask', candidate.taskId) : null;
  const ownerBotRef = thread.participatingBotRef || thread.botRef;
  if (!validId(ownerBotRef?.id)) return null;
  service.botId(spaceId, ownerBotRef);
  const source = { spaceId, runId, revision, projectId:card.projectId, taskId:task?.id ?? null,
    botRefId: original.executorBotRef.id, ownerBotRefId: ownerBotRef.id,
    threadId: thread.id, rootId:root.id, sourceEngine: original.adapterId,
    controlEpoch: candidate.expectedControlEpoch };
  const proofDigest = sha([source, scopeRevision, thread.revision, pinnedTaskRevision ?? task?.revision ?? null,
    root.locatorRevision, root.filesystemIdentity, executionOperation(service,spaceId,original).intent.requestDigest]);
  return Object.freeze({ ...source, taskRevision: pinnedTaskRevision ?? task?.revision ?? null, proofDigest, recoverySlot: projectTaskRecoverySlot(service, spaceId, original) });
}

// Called from prepareStartCommand so the exact source and authorization are
// checked at atomic admission, including after a BotService await.
function assertProjectTaskRetrySource(service, input, source) {
  const scope = { spaceId: input.spaceId, scopeRevision: input.scopeRevision };
  const original = service.read(scope.spaceId, 'Run', source.runId);
  const operationId = recoveryOperationId(original, 'retry');
  const expectedId = retryOperationId(service, scope.spaceId, original, operationId);
  if (sha(source) !== sha(retrySource(original)) || input.operationId !== expectedId || input.threadId !== original.threadId) {
    fail('UW_RECOVERY_STALE', '原执行或恢复标识已变化，请重新读取恢复卡。');
  }
  if (existingRetry(service, scope.spaceId, original, operationId)) return;
  const { candidate } = workspaceProjection(service, scope, original, null);
  if (!candidate || input.taskId !== candidate.taskId || input.rootId !== candidate.rootId ||
      input.text !== candidate.text || input.action !== candidate.action ||
      input.expectedControlEpoch !== candidate.expectedControlEpoch) {
    fail('UW_RECOVERY_STALE', '原任务、目录或执行状态已变化，请重新读取恢复卡。');
  }
}

async function recoverProjectTask(service, input, commandOptions) {
  const allowed = ['spaceId', 'scopeRevision', 'runId', 'revision', 'action'];
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).some(key => !allowed.includes(key)) ||
      !validId(input.runId) || !Number.isSafeInteger(input.revision) || input.revision < 1 ||
      !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0 ||
      !['retry', 'repair-return'].includes(input.action)) fail('UW_RECOVERY_INVALID', '恢复操作缺少有效的原执行标识。');
  const { spaceId, scopeRevision, runId, action, revision } = input;
  const scope = { spaceId, scopeRevision };
  service.selection(spaceId);
  const original = service.read(spaceId, 'Run', runId);
  service.thread(spaceId, original.threadId);
  if (original.executorBotRef) service.botId(spaceId, original.executorBotRef);
  if (!original.operationId || original.archivedAt || original.deletedAt) fail('UW_RECOVERY_UNAVAILABLE', '原执行记录无法恢复。');
  const operationId = recoveryOperationId(original, action);
  const reread = () => ({ ok: true, ...scope, ...readProjectTaskRecovery(service, { ...scope, ref: ref('Run', runId) }) });
  if (action === 'retry') {
    const prior = existingRetry(service, spaceId, original, operationId);
    if (prior) return { ...reread(), retryRunId: prior.id, duplicate: true };
  } else if (service.repository.getOperation({ spaceId, operationId })) {
    await service.command({ ...scope, action: 'repairReturn', runId, operationId }, commandOptions);
    return reread();
  }
  if (original.revision !== revision) fail('UW_RECOVERY_STALE', '执行记录已更新，请重新读取恢复卡。');
  const { card, candidate } = workspaceProjection(service, scope, original, null);
  if (action === 'repair-return') {
    if (!card.actions.some(item => item.id === 'repair-return' && item.enabled)) fail('UW_RECOVERY_UNAVAILABLE', '原结果暂不能修复回传。');
    await service.command({ ...scope, action: 'repairReturn', runId, operationId }, commandOptions);
    return reread();
  }
  if (!candidate) fail('UW_RECOVERY_UNAVAILABLE', '缺少未派发的明确证据或原工程范围已变化，请先核查执行记录。');
  const reply = await service.command(candidate, { ...commandOptions, projectTaskRetrySource: retrySource(original) });
  return { ...reread(), retryRunId: reply.runId, duplicate: reply.duplicate === true };
}

function legacyTaskRecovery({ task, ownerBot, messageId } = {}) {
  if (!task?.id || !ownerBot?.id || !['failed', 'interrupted', 'done'].includes(task.status) ||
      task.organizationAdmission || task.acceptedCommand?.scopeRef?.includes(':organization:')) return { recovery: null };
  const own = task.botId === ownerBot.id;
  const recipient = task.conversationId === 'chat:' + ownerBot.id &&
    task.acceptedCommand?.ownerNamespace === 'taskboard' && task.acceptedCommand.logicalTarget === 'bot:' + task.botId &&
    task.acceptedCommand.acceptedRunRef?.ownerRef === 'taskboard:owner' &&
    task.acceptedCommand.acceptedRunRef?.runId === task.id && task.runId === task.id;
  if (!own && !recipient) return { recovery: null };
  const message = (ownerBot.messages || []).find(row => row.id === 'msg_' + task.id && row.taskId === task.id &&
    row.kind === 'task' && row.role === 'bot' && typeof row.text === 'string' && row.taskResultSaved === true &&
    (own || row.taskSourceBotId === task.botId && row.taskSourceRunId === task.runId && row.taskConversationId === task.conversationId));
  if (messageId !== undefined && (!validId(messageId) || message?.id !== messageId)) return { recovery: null };
  if (!own && !message) return { recovery: null };
  const acceptance = task.activeAcceptanceResult?.status;
  if (task.status === 'done' && !task.resultPending && acceptance !== 'unmet' && acceptance !== 'unverifiable') return { recovery: null };
  const terminal = isSettledTerminal(task);
  const delivery = Boolean(message && task.deliveryEvidence?.state === 'committed' && task.deliveryEvidence.messageId === message.id &&
    task.deliveryEvidence.conversationId === 'chat:' + ownerBot.id && task.deliveryEvidence.digest === digest(message.text));
  const output = typeof task.output === 'string' && task.output.length > 0 && task.executorDelivery?.schema === 1 &&
    task.executorDelivery.runId === (task.runId || task.id) && task.executorDelivery.bytes === Buffer.byteLength(task.output) &&
    task.executorDelivery.sha256 === crypto.createHash('sha256').update(task.output).digest('hex');
  const stage = task.resultPending ? 'delivery' : output ? 'after-dispatch' : 'unverified';
  const blocker = task.resultPending ? { kind: 'delivery', code: 'TASK_DELIVERY_PENDING', stage } :
    acceptance === 'unmet' ? { kind: 'acceptance', code: null, stage: 'acceptance' }
      : diagnosis({ code: task.errorCode, error: task.error, agentId: task.agentId, stage });
  if (!terminal && blocker.kind === 'execution') blocker.kind = 'unknown';
  const admission = task.acceptedCommand?.acceptedRunRef?.runId === task.id ? 'confirmed' : 'unknown';
  return { recovery: {
    sourceKind: 'legacy-task', taskId: task.id, runId: validId(task.runId) ? task.runId : null, operationId: null,
    revision: Number.isSafeInteger(task.revision) ? task.revision : null, projectId: null, rootId: null,
    threadId: null, projectName: '', title: clean(task.title),
    status: acceptance === 'unmet' ? 'awaiting-verification' : terminal ? 'blocked' : 'needs-review', blocker,
    executor: { id: clean(task.agentId, 80), name: clean(task.agentName, 80) }, workerBotId: task.botId, executorBotId: task.botId,
    ...(message ? { messageId: message.id } : {}),
    progress: progress(admission, output ? 'confirmed' : 'unknown', output ? 'confirmed' : 'unknown',
      delivery ? 'confirmed' : task.resultPending ? 'unmet' : 'unknown', acceptance === 'unmet' ? 'unmet' : 'unknown'),
    verification: { status: acceptance === 'unmet' ? 'unmet' : 'unavailable' },
    actions: recoveryActions(blocker, { alternate: true })
  } };
}

function toolRunRecovery({ message, run, events } = {}) {
  if (!run || !message || !validId(message.id) || !validId(run.id) || message.runId !== run.id || message.role !== 'bot' ||
      !['tool-run', 'executor-result'].includes(message.kind) || !validId(run.botId) ||
      !Array.isArray(events)) return { recovery: null };
  const failure = events.findLast(event => event.runId === run.id && event.botId === run.botId &&
    event.type === 'result' && typeof event.ok === 'boolean' && event.name === 'local_agent_run');
  if (failure?.ok !== false) return { recovery: null };
  const report = Array.isArray(message.toolRemediations) ? message.toolRemediations.find(item =>
    item.code === failure.code && typeof item.agentId === 'string') : null;
  const blocker = diagnosis({ code: failure.code, agentId: report?.agentId, stage: 'unverified' });
  return { recovery: {
    sourceKind: 'tool-run', taskId: null, runId: run.id, messageId: message.id, operationId: null, revision: null, projectId: null,
    rootId: null, threadId: null, projectName: '', title: '',
    status: 'needs-review', blocker, executor: { id: clean(report?.agentId, 80) },
    progress: progress('confirmed', 'unknown', 'unknown', 'unknown', 'unknown'),
    verification: { status: 'unavailable' }, actions: recoveryActions(blocker, { alternate: true })
  } };
}

module.exports = { ALTERNATE_RESERVATION_KIND, projectTaskRecoverySlot, readProjectTaskAlternateProof, readPinnedNativeAttemptReceipt, readProjectTaskRecovery, recoverProjectTask, assertProjectTaskRetrySource, legacyTaskRecovery, toolRunRecovery };
