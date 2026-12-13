'use strict';
const crypto = require('node:crypto');
const { digest, validateExecutionPlan } = require('./bot-service-contract');
const { projectPlanBinding } = require('./chatgpt-plan-provider');
const fail = () => Object.assign(new Error('原对话完成回执无法核对，请保留执行记录'), { code: 'DESKTOP_COMPLETION_UNCONFIRMED' });
const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const same = (a, b) => digest(a) === digest(b);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const originFields = ['schema', 'provenance', 'executorId', 'executorGeneration', 'hostId', 'screenDriverId',
  'sourceMessageId', 'messageId', 'messageSha256', 'receiptSha256', 'completedAt'];
function validCompletionOrigin(value) {
  return !!value && value.schema === 1 && Object.keys(value).length === originFields.length &&
    Object.keys(value).every(key => originFields.includes(key)) && ['host-run', 'native-turn'].includes(value.provenance) &&
    ['executorId', 'hostId', 'sourceMessageId', 'messageId'].every(key => token(value[key])) &&
    (value.screenDriverId === null || token(value.screenDriverId)) && count(value.executorGeneration) &&
    hex(value.messageSha256) && hex(value.receiptSha256) && Number.isSafeInteger(value.completedAt) && value.completedAt > 0;
}
function authority(bot) {
  return [bot.executorBinding, bot.agent ?? null, bot.harness ?? null, bot.model ?? null, bot.providerId ?? null,
    bot.permissionRevision ?? null, bot.settingsRevision ?? null, bot.toolsEnabled === true,
    bot.containerEnabled === true, bot.executionLocation ?? null, bot.nodeHostId ?? null,
    bot.workspaceBinding ?? null, bot.agentWorkspaceProfile ?? null, bot.agentWorkspaceNeedsSetup ?? null];
}

// Private host capability. Neither the envelope nor these events are accepted
// from IPC. Every serialized append rereads the original durable Bot/message
// and exact ExecutorService receipt, so a stale latest-run cache is insufficient.
function createDesktopCompletionProof({ envelope, plan, runRef, botId, streamId, requestId, sourceMessageId,
  readCurrent, assertCurrent }) {
  if (typeof readCurrent !== 'function' || typeof assertCurrent !== 'function') throw fail();
  const owned = structuredClone(envelope), expected = structuredClone(plan), ref = structuredClone(runRef);
  const result = owned?.result, before = owned?.binding, receipt = result?.executorReceipt;
  if (!before || !same(projectPlanBinding(before), expected.binding) || ref?.ownerRef !== 'desktop-chat:owner' ||
      ref.runId !== streamId || ref.generation !== 0 || !token(botId) || !token(streamId) ||
      !token(sourceMessageId) || !token(requestId) || !token(owned.messageId) || !token(owned.hostOrigin?.hostId)) throw fail();
  const native = before.executorId === 'agent:codex' && before.transport === 'appserver';
  const planSource = before.modelSource?.kind === 'chatgpt-plan';
  // Other adapters retain their existing unknown projection until their own
  // completion contract is wired. A settings transaction is not a native turn.
  if (before.executorId !== 'dsh' && !native && !planSource || result.hostSettingsCommitted === true) return null;
  if (planSource && (result.authKind !== 'chatgpt-plan' || result.engine !== before.executorId ||
      result.model !== before.model || receipt?.execution?.modelSourceKind !== 'chatgpt-plan')) throw fail();
  if (native ? result.nativeTurnStatus !== 'completed' ||
      !['codex-app-server', 'codex-app-server-thread-response'].includes(result.sessionEvidence) ||
      !token(result.threadId) || result.sessionId !== result.threadId || !token(result.turnId)
    : !['done', 'task-complete'].includes(result.stop) || !Array.isArray(result.calls) ||
      (before.executorId === 'dsh' && !token(result.dsh?.sessionId))) throw fail();
  if (!receipt || receipt.outcome !== 'completed' || receipt.runId !== streamId ||
      receipt.executorId !== before.executorId || receipt.generation !== before.generation ||
      receipt.revision !== before.revision + 1 || !Number.isSafeInteger(receipt.completedAt) || receipt.completedAt < 1 ||
      receipt.execution?.runId !== streamId || receipt.execution?.executorId !== before.executorId ||
      receipt.execution?.generation !== before.generation || receipt.execution?.transport !== before.transport ||
      !hex(receipt.output?.sha256) || !count(receipt.output?.bytes)) throw fail();
  const afterBinding = { ...before, revision: before.revision + 1 };
  let frozenAuthority;
  const verifyCurrent = () => {
    assertCurrent();
    const now = readCurrent(), live = now?.liveBot, disk = now?.durableBot, inspected = now?.execution;
    if (!live || !disk || live.id !== botId || disk.id !== botId || inspected?.botId !== botId ||
        inspected.busy || inspected.fault || inspected.pendingDependencies ||
        !same(inspected.binding, afterBinding) || !same(live.executorBinding, afterBinding) ||
        !same(disk.executorBinding, afterBinding) || !same(authority(live), authority(disk))) throw fail();
    const stamp = digest(authority(live));
    if (frozenAuthority && frozenAuthority !== stamp) throw fail();
    frozenAuthority ||= stamp;
    const referenceTerminal = inspected.state?.nativeTerminal;
    for (const state of [inspected.state, live.executorState, disk.executorState]) {
      const terminal = state?.nativeTerminal;
      if (state?.status !== 'idle' || state.runId !== streamId || state.unknownOutcome ||
          !same(state.receipt, receipt) || !same(state.execution, receipt.execution) ||
          terminal?.state !== 'completed' || terminal.source !== 'executor-service' ||
          terminal.ownerRef !== 'executor:bot:' + botId || terminal.runId !== streamId ||
          terminal.generation !== before.generation || !token(terminal.evidenceRef) ||
          !same(terminal, referenceTerminal) || native && terminal.turnId !== undefined && terminal.turnId !== result.turnId) throw fail();
    }
    for (const bot of [live, disk]) {
      const source = bot.messages?.filter(row => row.id === sourceMessageId);
      const delivered = bot.messages?.filter(row => row.id === owned.messageId);
      if (source?.length !== 1 || source[0].role !== 'user' || digest(source[0]) !== expected.sourceDigest ||
          delivered?.length !== 1 || delivered[0].role !== 'bot' ||
          !['executor-result', 'tool-run'].includes(delivered[0].kind) || delivered[0].runId !== streamId ||
          delivered[0].requestId !== requestId || typeof delivered[0].text !== 'string' ||
          Buffer.byteLength(delivered[0].text) !== receipt.output.bytes || sha(delivered[0].text) !== receipt.output.sha256) throw fail();
    }
    return true;
  };
  verifyCurrent();
  const completion = { schema: 1, provenance: native ? 'native-turn' : 'host-run', executorId: before.executorId,
    executorGeneration: before.generation, hostId: owned.hostOrigin.hostId,
    screenDriverId: owned.hostOrigin.screenDriverId ?? null, sourceMessageId, messageId: owned.messageId,
    messageSha256: receipt.output.sha256, receiptSha256: digest(receipt), completedAt: receipt.completedAt };
  if (!validCompletionOrigin(completion)) throw fail();
  // A DSH host run is deliberately namespaced; it is not a fabricated native
  // session/turn. The accepted owner and executor generation remain distinct.
  const turnId = native ? result.turnId : 'host-run:' + digest([completion.hostId, botId, streamId, before, receipt]);
  const base = { trusted: true, ownerRef: ref.ownerRef, runId: ref.runId, generation: ref.generation, turnId };
  const events = [
    { ...base, kind: 'native-binding', evidenceRef: 'executor-binding:' + digest([before, receipt.execution]) },
    { ...base, kind: 'native-terminal', state: 'completed', evidenceRef: 'executor-completion:' + digest(receipt), completion },
    { ...base, kind: 'delivery', state: 'committed', evidenceRef: 'message:' + owned.messageId + ':' + receipt.output.sha256 },
  ];
  return { events: structuredClone(events), verify(event, record) {
    verifyCurrent();
    if (record.botId !== botId || record.streamId !== streamId || record.sourceMessageId !== sourceMessageId ||
        record.requestId !== requestId || !['running'].includes(record.status) ||
        record.acceptedCommand?.planHash !== validateExecutionPlan(expected).planHash ||
        !same(record.acceptedCommand.acceptedRunRef, ref) || !events.some(item => same(item, event))) throw fail();
    return true;
  } };
}
module.exports = { createDesktopCompletionProof, validCompletionOrigin };
