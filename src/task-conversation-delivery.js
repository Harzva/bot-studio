'use strict';
const { validBotId } = require('./persistence');
const fail = code => Object.assign(new Error(code), { code });

// Copy only this task's accepted owner projection, never a worker transcript or
// whichever Bot happens to be selected now. The caller saves this state in the
// same existing Store transaction as the worker's result.
function projectTaskConversationResult(state, task, message) {
  const cua = task?.remoteExecution?.version === 2 ? require('./cua-dispatch-receipt').cuaOrigin(task) : null;
  if ((!task?.acceptedCommand && !cua) || !task.conversationId || task.conversationId === 'chat:' + task.botId)
    return { state, changed: false };
  const botId = task.conversationId.startsWith('chat:') ? task.conversationId.slice(5) : '';
  const ref = task.acceptedCommand?.acceptedRunRef;
  if (!validBotId(botId) || (!cua && (task.acceptedCommand.ownerNamespace !== 'taskboard' ||
      task.acceptedCommand.logicalTarget !== 'bot:' + task.botId || ref?.runId !== task.runId ||
      task.id !== task.runId || ref.ownerRef !== 'taskboard:owner')) ||
      message?.taskId !== task.id || message.id !== 'msg_' + task.id || message.taskResultSaved !== true)
    throw fail('TASK_DELIVERY_SCOPE_INVALID');
  const target = state.bots.find(bot => bot.id === botId);
  if (!target || cua && (target.messages || []).filter(row => row.id === cua.sourceMessageId && row.role === 'user').length !== 1)
    throw fail('TASK_ORIGINAL_CONVERSATION_REMOVED');
  const prior = (target.messages || []).find(row => row.id === message.id);
  if (prior) {
    if (prior.taskId !== task.id || prior.taskSourceBotId !== task.botId || prior.taskSourceRunId !== task.runId)
      throw fail('TASK_DELIVERY_RECEIPT_CONFLICT');
    return { state, changed: false };
  }
  const delivered = { ...message, taskSourceBotId: task.botId, taskSourceRunId: task.runId,
    taskConversationId: task.conversationId };
  return { changed: true, state: { ...state, bots: state.bots.map(bot => bot === target
    ? { ...target, messages: [...(target.messages || []), delivered] } : bot) } };
}

module.exports = { projectTaskConversationResult };
