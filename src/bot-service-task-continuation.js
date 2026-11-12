'use strict';
const tasks = require('./tasks');
const { digest } = require('./bot-service-contract');
const { admitOwnerTask } = require('./bot-service-task-admission');
const fail = code => Object.assign(new Error(code), { code });

// The terminal callback is a wake-up only. Original TaskBoard followups,
// terminal evidence, authority and budget are rechecked before its single
// consume-followups + create-child transaction. It never drains first.
async function admitTaskContinuation({ host, board, ownerStore, sourceId, caller,
  authorize, getSnapshot, prepare }) {
  ownerStore.assertCurrent();
  const source = board.get(sourceId);
  if (!source?.followups?.length) return { status: 'no-followups' };
  if (source.status !== 'done' || source.completionStatus === 'unknown' || source.completionStatus === 'unmet' ||
      source.cancelPending || !tasks.validTerminalEvidence(source) || !source.acceptedCommand ||
      !source.conversationId || !source.executionBudget) throw fail('TASK_CONTINUATION_NOT_CONFIRMED');
  if (source.executorKind === 'remote' || source.transport === 'node' || source.transport === 'agui')
    throw fail('TASK_CONTINUATION_UNSUPPORTED');
  const followups = structuredClone(source.followups), sourceFollowupDigest = tasks.followupDigest(followups);
  const continuation = { sourceTaskId: source.id, sourceRunId: source.runId,
    sourceFollowupIds: followups.map(row => row.id), sourceFollowupDigest,
    conversationId: source.conversationId,
    ...(source.parentTaskId ? { parentTaskId: source.parentTaskId } : {}),
    ...(source.parentRunId ? { parentRunId: source.parentRunId } : {}) };
  const requestId = 'continue_' + digest(continuation), childId = 'bsvc_' + digest([source.acceptedCommand.scopeRef, requestId]);
  const intent = { task: { botId: source.botId, sourceTaskId: source.id, followups }, continuation };
  const check = () => {
    ownerStore.assertCurrent(); authorize(source);
    const live = board.get(sourceId);
    if (!live || live.conversationId !== source.conversationId || live.runId !== source.runId ||
        live.acceptedCommand?.scopeRef !== source.acceptedCommand.scopeRef ||
        tasks.followupDigest(live.followups || []) !== sourceFollowupDigest) throw fail('TASK_CONTINUATION_CHANGED');
  };
  return admitOwnerTask({ host, board, ownerStore, scopeRef: source.acceptedCommand.scopeRef, caller,
    requestId, intent, inheritedBudget: source.executionBudget, timeoutMs: source.timeoutMs,
    authorize: check, getSnapshot: () => getSnapshot(source),
    prepare: () => ({ ok: true, task: prepare({ source, followups, childId, requestId }) }),
    commitAdmission: input => board.acceptContinuation({ ...input, continuation, hostToken: tasks.HOST_ADMISSION_TOKEN }) });
}

module.exports = { admitTaskContinuation };
