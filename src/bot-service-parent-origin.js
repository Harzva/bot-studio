'use strict';
const tasks = require('./tasks');
const { digest } = require('./bot-service-contract');
const { validCompletionOrigin } = require('./bot-service-desktop-completion');
const fail = () => Object.assign(new Error('原派单轮次归属或完成状态无法核对'), { code: 'ORGANIZATION_PARENT_UNCONFIRMED' });
const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
function matchedProof(proof, ref) {
  return proof?.trusted === true && proof.ownerRef === ref.ownerRef && proof.runId === ref.runId &&
    proof.generation === ref.generation && token(proof.turnId) && typeof proof.evidenceRef === 'string';
}

// Resolve an action ID in its original ledger. A board lookup miss is never
// permission to accept an arbitrary action ID or a foreign chat as the parent.
function resolveParentOrigin({ botId, runId, parentTaskId = null, conversationId, board, actionLedger,
  desktop, scopeRef, readBot, assertCurrent, hostOrigin, terminal = false }) {
  assertCurrent();
  if (!token(botId) || !token(runId) || parentTaskId !== null && !token(parentTaskId)) throw fail();
  const direct = parentTaskId ? board.get(parentTaskId) : null;
  const action = parentTaskId ? actionLedger.inspectVerified(parentTaskId) : null;
  if (direct && action) throw fail();
  if (parentTaskId && !direct && !action) throw fail();
  if (action && (action.botId !== botId || action.runId !== runId ||
      !token(action.hostId) || !token(action.screenDriverId) ||
      terminal && (action.status !== 'done' || action.hasUnknownEffects) ||
      !terminal && action.status !== 'active')) throw fail();
  const parent = direct || (action?.sourceTaskId ? board.get(action.sourceTaskId) : null);
  if (parent) {
    const ref = parent.acceptedCommand?.acceptedRunRef;
    if (parent.botId !== botId || parent.runId !== runId || !parent.conversationId ||
        !ref || ref.runId !== runId || ref.ownerRef !== 'taskboard:owner' ||
        conversationId && conversationId !== parent.conversationId ||
        terminal && (parent.status !== 'done' || !tasks.isSettledTerminal(parent)) ||
        !terminal && parent.status !== 'running') throw fail();
    if (action && (action.sourceMessageId || action.hostId !== parent.hostId || action.screenDriverId !== parent.screenDriverId)) throw fail();
    const stable = { kind: 'taskboard', parentId: parent.id, runId, botId, conversationId: parent.conversationId,
      sourceMessageId: null, hostId: parent.hostId || null, screenDriverId: parent.screenDriverId || null };
    return { ...stable, originDigest: digest(stable),
      ...(terminal ? { window: { opensAt: parent.createdAt, closesAt: Math.max(parent.createdAt + 1, parent.endedAt) } } : {}) };
  }
  if (action?.sourceTaskId) throw fail();
  if (desktop.fault) throw fail();
  const matches = desktop.records.filter(row => row.streamId === runId && row.botId === botId);
  if (matches.length !== 1) throw fail();
  const record = matches[0], accepted = record.acceptedCommand, ref = accepted?.acceptedRunRef;
  if (!accepted || accepted.scopeRef !== scopeRef || accepted.logicalTarget !== 'bot:' + botId ||
      accepted.ownerNamespace !== 'desktop-chat' || ref?.ownerRef !== 'desktop-chat:owner' ||
      ref.runId !== runId || ref.generation !== 0 ||
      conversationId && conversationId !== 'chat:' + botId ||
      action && (action.sourceMessageId !== record.sourceMessageId || !token(action.sourceMessageId))) throw fail();
  const live = readBot(botId), source = live?.messages?.filter(row => row.id === record.sourceMessageId);
  if (live?.id !== botId || source?.length !== 1 || source[0].role !== 'user' || typeof source[0].text !== 'string' ||
      require('node:crypto').createHash('sha256').update(source[0].text).digest('hex') !== record.instructionHash) throw fail();
  let origin = hostOrigin;
  if (terminal) {
    const binding = record.nativeBinding, ended = record.terminalEvidence, delivery = record.deliveryEvidence;
    if (record.status !== 'succeeded' || !matchedProof(binding, ref) || !matchedProof(ended, ref) ||
        !matchedProof(delivery, ref) || ended.turnId !== binding.turnId || delivery.turnId !== binding.turnId ||
        ended.state !== 'completed' || delivery.state !== 'committed' || !validCompletionOrigin(ended.completion)) throw fail();
    origin = ended.completion;
    const message = live.messages.filter(row => row.id === origin.messageId);
    if (origin.sourceMessageId !== record.sourceMessageId || message.length !== 1 || message[0].runId !== runId ||
        message[0].requestId !== record.requestId || message[0].role !== 'bot' || typeof message[0].text !== 'string' ||
        require('node:crypto').createHash('sha256').update(message[0].text).digest('hex') !== origin.messageSha256 ||
        origin.completedAt < record.createdAt) throw fail();
  } else if (record.status !== 'running') throw fail();
  if (!origin || !token(origin.hostId) || action &&
      (action.hostId !== origin.hostId || action.screenDriverId !== origin.screenDriverId)) throw fail();
  const stable = { kind: 'desktop-chat', parentId: parentTaskId, runId, botId, conversationId: 'chat:' + botId,
    sourceMessageId: record.sourceMessageId, hostId: origin.hostId, screenDriverId: origin.screenDriverId || null };
  return { ...stable, originDigest: digest(stable), ...(terminal ? {
    window: { opensAt: record.createdAt, closesAt: Math.max(record.createdAt + 1, origin.completedAt) } } : {}) };
}
module.exports = { resolveParentOrigin };
