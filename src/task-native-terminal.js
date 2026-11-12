'use strict';

// Project only the original executor owner's settled receipt after run() has
// released its lease. Task output, a process exit, or cancellation intent is
// never proof of native settlement.
function attachTaskNativeTerminal(task, observed, result, { rejected = false, save } = {}) {
  const trace = task?.execution, state = observed?.state, native = state?.nativeTerminal;
  const runId = task?.runId || task?.id, accepted = task?.acceptedCommand?.acceptedRunRef;
  if (!accepted || accepted.ownerRef !== 'taskboard:owner' || accepted.runId !== runId ||
      accepted.generation !== 0 || !trace || trace.runId !== runId ||
      observed.botId !== task.botId || observed.busy !== false || observed.pendingDependencies || observed.fault ||
      observed.binding?.executorId !== trace.executorId || observed.binding.generation !== trace.generation ||
      state?.status !== 'idle' || state.runId !== runId || native?.ownerRef !== 'executor:bot:' + task.botId ||
      native.runId !== runId || native.generation !== trace.generation ||
      !['completed', 'failed', 'canceled'].includes(native.state) ||
      typeof native.evidenceRef !== 'string' || !native.evidenceRef ||
      (rejected ? native.state === 'completed' : native.state !== 'completed')) return false;
  let turnId;
  if (trace.executorId === 'dsh') {
    if (rejected) {
      if (native.source !== 'dsh-runtime' || native.state !== 'canceled' ||
          !native.evidenceRef.startsWith('dsh-clean-stop:')) return false;
      // DSH has no provider turn ID. Its host dispatch attempt is the original
      // correlated turn identifier and only the runtime's verified clean stop
      // lets the executor owner publish this evidence.
      turnId = native.evidenceRef;
    } else {
      if (native.source !== 'executor-service' || typeof result?.dsh?.sessionId !== 'string' || !result.dsh.sessionId ||
          result.executorReceipt?.runId !== runId || result.executorReceipt?.generation !== trace.generation) return false;
      turnId = result.dsh.sessionId;
    }
  } else if (trace.executorId === 'agent:codex' && trace.transport === 'appserver') {
    const evidence = rejected ? result?.cause?.nativeEvidence : result;
    const status = rejected ? result?.cause?.nativeTurnStatus : result?.nativeTurnStatus;
    if (!evidence || !['codex-app-server', 'codex-app-server-thread-response'].includes(evidence.sessionEvidence) ||
        typeof evidence.sessionId !== 'string' || evidence.sessionId !== evidence.threadId ||
        typeof evidence.turnId !== 'string' || !evidence.turnId ||
        (native.turnId && native.turnId !== evidence.turnId) ||
        status !== ({ completed: 'completed', failed: 'failed', canceled: 'interrupted' })[native.state]) return false;
    turnId = evidence.turnId;
  } else return false;
  const previous = task.terminalEvidence;
  task.terminalEvidence = { trusted: true, ownerRef: 'taskboard:owner', runId, generation: accepted.generation,
    state: native.state, turnId, evidenceRef: native.evidenceRef, resourcesSettled: true };
  try {
    const written = save();
    if (written?.then || (written !== undefined && written !== true && written?.ok !== true)) {
      if (written?.then) Promise.resolve(written).catch(() => {});
      throw Object.assign(new Error('Task terminal evidence was not synchronously saved'), { code: 'TASK_TERMINAL_SAVE_UNKNOWN' });
    }
  } catch (error) {
    if (previous === undefined) delete task.terminalEvidence; else task.terminalEvidence = previous;
    error.completionStatus = 'unknown';
    error.taskTerminalSaveUnknown = true;
    throw error;
  }
  return true;
}

module.exports = { attachTaskNativeTerminal };
