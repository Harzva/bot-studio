'use strict';

const { validBotId } = require('./persistence');
const { digest } = require('./bot-service-contract');
const RUN_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/;

// The request supplies identifiers only. The task board and the original
// saved conversation must agree on the exact delivered result.
function resolveChatTaskDelivery({ state, task, request }) {
  if (!request || !validBotId(request.botId) || typeof request.taskId !== 'string' ||
      !RUN_ID.test(request.taskId) || state?.botMode === 'space' ||
      task?.id !== request.taskId || task.runId !== task.id || !validBotId(task.botId) ||
      task.status !== 'done' || task.resultPending || ['unmet', 'unknown'].includes(task.completionStatus)) return null;
  const conversationId = 'chat:' + request.botId;
  const receipt = task.deliveryEvidence;
  if ((task.conversationId || 'chat:' + task.botId) !== conversationId ||
      receipt?.state !== 'committed' || receipt.conversationId !== conversationId ||
      receipt.messageId !== request.messageId || request.messageId !== 'msg_' + task.id) return null;
  const origin = state.bots.find(bot => bot.id === request.botId);
  const owner = state.bots.find(bot => bot.id === task.botId);
  const messages = (origin?.messages || []).filter(row => row.id === receipt.messageId);
  if (!owner || messages.length !== 1) return null;
  const message = messages[0];
  if (message.role !== 'bot' || message.kind !== 'task' || message.taskId !== task.id ||
      message.taskResultSaved !== true || typeof message.text !== 'string' ||
      receipt.digest !== digest(message.text)) return null;
  if (origin !== owner && (message.taskSourceBotId !== owner.id || message.taskSourceRunId !== task.runId ||
      message.taskConversationId !== conversationId)) return null;
  const files = (owner.files || []).filter(row => row?.id === 'f_' + task.id && row.taskId === task.id && typeof row.name === 'string');
  return { origin, owner, task, file: files.length === 1 ? files[0] : null };
}

module.exports = { resolveChatTaskDelivery };
