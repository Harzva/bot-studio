'use strict';

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const fail = () => Object.assign(new Error('任务执行来源无效'), { code: 'EXECUTOR_TASK_TRACE_INVALID' });

// A portable, bounded projection of the actual admitted lease. Never infer a
// historical executor from the Bot's current settings, or expose native paths,
// session IDs, model configuration, environment or credentials here.
function projectExecution(value) {
  if (!value || value.schema !== 1 || !id(value.runId) || !id(value.executorId) ||
      !Number.isSafeInteger(value.generation) || value.generation < 0 ||
      ![null, 'cli', 'acp', ...(value.executorId.startsWith('agui:') ? ['agui'] : []), ...(value.executorId === 'agent:codex' ? ['appserver'] : [])].includes(value.transport)) return null;
  const result = { schema: 1, runId: value.runId, executorId: value.executorId,
    transport: value.transport, generation: value.generation };
  for (const key of ['adapterVersion', 'agentVersion']) {
    if (typeof value[key] === 'string' && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$/.test(value[key])) result[key] = value[key];
  }
  if (value.modelSourceKind === 'chatgpt-plan') result.modelSourceKind = 'chatgpt-plan';
  if (typeof value.definitionSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.definitionSha256)) result.definitionSha256 = value.definitionSha256;
  return result;
}

function leaseExecution(binding, prepared, runId) {
  return projectExecution({ schema: 1, runId, executorId: binding.executorId,
    transport: binding.transport, generation: binding.generation,
    adapterVersion: prepared.provenance?.adapterVersion, agentVersion: prepared.provenance?.agentVersion,
    definitionSha256: prepared.provenance?.definitionSha256, modelSourceKind: prepared.modelSource?.kind });
}

function taskExecution(task) {
  const record = projectExecution(task?.execution);
  return record && record.runId === (task.runId || task.id) ? record : null;
}

// Written before the runner starts, in the existing tasks.json transaction.
// The trusted host holds the lease; no IPC accepts this descriptor as authority.
function stampTaskExecution(task, lease, save) {
  lease.guard();
  const record = projectExecution(lease.execution);
  if (!record || task.status !== 'running' || task.botId !== lease.bot.id ||
      record.runId !== (task.runId || task.id) || typeof save !== 'function' ||
      task.execution && JSON.stringify(taskExecution(task)) !== JSON.stringify(record)) throw fail();
  task.execution = record;
  const saved = save();
  if (saved && typeof saved.then === 'function') { Promise.resolve(saved).catch(() => {}); throw fail(); }
  if (saved !== undefined && saved !== true && saved?.ok !== true) throw fail();
  lease.guard();
  return record;
}

// Versioned snapshots ride the existing task:update channel and can be rebuilt
// from the retained TaskBoard after reconnect. They are not another event log,
// a replay command, or a promise of a framework's unavailable tool/usage events.
function taskEvent(task) {
  if (!task || !id(task.id) || !id(task.botId)) return null;
  const execution = taskExecution(task);
  let phase = task.status === 'done' ? 'completed' : task.status;
  if (!['queued', 'running', 'completed', 'failed', 'canceled', 'interrupted'].includes(phase)) return null;
  if (task.completionStatus === 'unknown' || task.remoteSubmission === 'unknown') phase = 'unknown';
  else if (task.resultPending === true || task.resultError) phase = 'result-pending';
  else if (task.completionStatus === 'unmet') phase = 'unmet';
  else if (phase === 'completed') {
    const acceptance = (task.activeAcceptanceResult || task.activeAcceptance)?.status;
    if (acceptance === 'unmet') phase = 'unmet';
    else if (acceptance === 'unverifiable') phase = 'unknown';
  }
  return { schema: 1, type: 'task.snapshot', taskId: task.id, runId: execution?.runId || (id(task.runId) ? task.runId : task.id),
    botId: task.botId, phase, execution };
}

module.exports = { projectExecution, leaseExecution, taskExecution, stampTaskExecution, taskEvent };
