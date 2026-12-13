'use strict';

function claudeEvidence(result) {
  const t = result?.claudeTerminal;
  if (t?.kind !== 'claude-cli-result' || result.transport !== 'cli' || result.sessionEvidence !== 'claude-cli-init' ||
      result.sessionId !== t.sessionId || result.cwd !== t.cwd || !t.sessionId || !t.resultId ||
      t.sessionId === t.resultId || result.resumed !== false || result.sessionMode !== 'new') return null;
  return { turnId:t.resultId, evidenceRef:'claude-cli-result:' + t.sessionId + ':' + t.resultId };
}

// Used inside the lease. A proof is issued once by the parser only after the
// CLI actually closed and init, cwd, result ID, session and text all matched.
function recordClaudeTaskOutcome(task, lease, result) {
  const trace = task?.execution;
  if (trace?.executorId !== 'agent:claude' || trace.transport !== 'cli') return false;
  const info = claudeEvidence(result);
  if (!info || typeof result.text !== 'string' || !result.text.trim() ||
      result.outputGuard?.unavailable || result.outputGuard?.modelReplyBlocked) return false;
  const proof = require('./agents').takeClaudeTaskProof(result.claudeTerminal);
  if (!proof || proof.botId !== task.botId || proof.runId !== trace.runId ||
      proof.runId !== (task.runId || task.id) || proof.text !== result.text.trim() ||
      lease.bot?.id !== task.botId || lease.execution?.runId !== proof.runId ||
      trace.generation !== lease.execution.generation || lease.execution.executorId !== trace.executorId ||
      proof.textOnly !== require('./claude-peer').isPeerTask(task)) return false;
  if (!proof.textOnly) {
    try { if (require('node:fs').realpathSync(task.cwd) !== result.cwd) return false; }
    catch { return false; }
  }
  lease.options.onExecutionOutcome(info);
  return true;
}

// Project only the original executor owner's settled receipt after run() has
// released its lease. Task output, a process exit, or cancellation intent is
// never proof of native settlement.
function attachTaskNativeTerminal(task, observed, result, { rejected = false, save } = {}) {
  const trace = task?.execution, state = observed?.state, native = state?.nativeTerminal;
  const runId = task?.runId || task?.id, accepted = task?.acceptedCommand?.acceptedRunRef;
  const isDelegated = Boolean(task?.delegatedExecutor && ['dsh', 'pi', 'legacy'].includes(observed?.binding?.executorId));
  const expectedExecutorId = isDelegated ? task.delegatedExecutor.executorId : observed?.binding?.executorId;
  if (!accepted || accepted.ownerRef !== 'taskboard:owner' || accepted.runId !== runId ||
      accepted.generation !== 0 || !trace || trace.runId !== runId ||
      observed.botId !== task.botId || observed.busy !== false || observed.pendingDependencies || observed.fault ||
      expectedExecutorId !== trace.executorId || observed.binding.generation !== trace.generation ||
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
  } else if (!rejected && trace.executorId === 'agent:claude' && trace.transport === 'cli') {
    const info = claudeEvidence(result), receipt = result?.executorReceipt;
    if (!info || native.source !== 'executor-service' || native.turnId !== info.turnId ||
        native.evidenceRef !== info.evidenceRef || receipt?.runId !== runId ||
        receipt.generation !== trace.generation || receipt.executorId !== trace.executorId ||
        receipt.outcome !== 'completed' || receipt.output?.sha256 !== task.executorDelivery?.sha256 ||
        state.receipt?.executorId !== trace.executorId || state.receipt.generation !== trace.generation ||
        result.text !== task.output || !require('./executor-task-delivery').verifiedExecutorTaskDelivery(task,
          { id:task.botId, executorState:state })) return false;
    turnId = info.turnId;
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

module.exports = { attachTaskNativeTerminal, recordClaudeTaskOutcome };
