'use strict';

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { validAguiConnectionId } = require('./agui-connections');
const fail = (code, message) => Object.assign(new Error(message), { code });
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const MAX_BYTES = 128 * 1024, MAX_MESSAGES = 64;
const isolatedThreadId = (scope, runId) => 'agui-isolated-' + hash([scope, runId]).slice(0, 40);
const userMessageId = (scope, runId) => 'user-' + hash([scope, runId]).slice(0, 40);
const DISCLOSURE = Object.freeze({
  text: '发送本轮文字及当前连接下已确认完成的对话；不发送旧执行器会话、私人记忆、系统提示、附件或本机工具。',
  textEn: 'Sends this message and confirmed turns for this connection. Previous executor chats, private memory, system prompts, attachments, and local tools are excluded.',
  remoteCancel: false, tools: false, resume: false
});
function aguiScope(bot, binding = bot?.executorBinding) {
  if (!validBotId(bot?.id) || !binding || binding.transport !== 'agui' || !validAguiConnectionId(binding.connectionId) ||
      binding.executorId !== 'agui:' + binding.connectionId || !Number.isSafeInteger(binding.connectionRevision) || binding.connectionRevision < 1 ||
      !Number.isSafeInteger(binding.generation) || binding.generation < 0) throw fail('AGUI_SCOPE_INVALID', '外部 Agent 会话绑定无效。');
  const scope = { botId: bot.id, connectionId: binding.connectionId, connectionRevision: binding.connectionRevision, bindingGeneration: binding.generation };
  return { ...scope, threadId: 'agui-' + hash(scope).slice(0, 40) };
}
function historyFor(bot, scope) {
  const value = bot.aguiConversation;
  if (value === undefined) return [];
  if (!value || value.schema !== 1 || !value.scope ||
      Object.keys(value.scope).sort().join(',') !== 'bindingGeneration,botId,connectionId,connectionRevision,threadId' ||
      !validBotId(value.scope.botId) || !validAguiConnectionId(value.scope.connectionId) || !id(value.scope.threadId) ||
      !Number.isSafeInteger(value.scope.connectionRevision) || value.scope.connectionRevision < 1 ||
      !Number.isSafeInteger(value.scope.bindingGeneration) || value.scope.bindingGeneration < 0) {
    throw fail('AGUI_HISTORY_INVALID', '外部 Agent 会话记录需要核查。');
  }
  if (Object.keys(scope).some(key => value.scope[key] !== scope[key])) return [];
  if (!value || value.schema !== 1 || !Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES || value.messages.length % 2 ||
      !id(value.receiptRunId) || !/^[a-f0-9]{64}$/.test(value.receiptOutputSha256 || '')) throw fail('AGUI_HISTORY_INVALID', '外部 Agent 会话记录需要核查。');
  const seen = new Set();
  for (const [index, message] of value.messages.entries()) {
    if (!message || Object.keys(message).sort().join(',') !== 'content,id,role' || !id(message.id) || seen.has(message.id) ||
        message.role !== (index % 2 ? 'assistant' : 'user') || typeof message.content !== 'string' || !message.content.trim()) {
      throw fail('AGUI_HISTORY_INVALID', '外部 Agent 会话记录需要核查。');
    }
    seen.add(message.id);
  }
  if (Buffer.byteLength(JSON.stringify(value.messages)) > MAX_BYTES) throw fail('AGUI_HISTORY_LIMIT', '当前外部 Agent 会话过长，请重新绑定以开始新会话。');
  return structuredClone(value.messages);
}
function projectionSummary(bot, binding) {
  const scope = aguiScope(bot, binding), messages = historyFor(bot, scope);
  return { ...DISCLOSURE, scope, historyMessageCount: messages.length };
}
function prepareAguiTurn({ bot, binding, runId, text, taskId, isolated = false } = {}) {
  if (!id(runId) || typeof text !== 'string' || !text.trim() || typeof isolated !== 'boolean' ||
      taskId !== undefined && (isolated || !id(taskId))) throw fail('AGUI_INPUT_INVALID', '外部 Agent 仅接受明确的文字消息。');
  const scope = aguiScope(bot, binding);
  if (taskId) scope.threadId = 'agui-task-' + hash([scope, taskId]).slice(0, 40);
  if (isolated) scope.threadId = isolatedThreadId(scope, runId);
  const history = taskId || isolated ? [] : historyFor(bot, scope);
  const messages = [...history, { id: userMessageId(scope, runId), role: 'user', content: text }];
  if (messages.length + 1 > MAX_MESSAGES || Buffer.byteLength(JSON.stringify(messages)) > MAX_BYTES / 2) {
    throw fail('AGUI_HISTORY_LIMIT', '当前外部 Agent 会话过长，请重新绑定以开始新会话。');
  }
  return { schema: 1, kind: isolated ? 'isolated' : taskId ? 'task' : 'chat', scope, runId, baseHash: hash(history), messages };
}

// Called by the host inside the SAME bots.json success transaction as the
// executor receipt. Streaming buffers and renderer-owned messages are never a
// source of outbound history, including after a crash before this transaction.
function projectAguiCompletion(bot, result, receipt) {
  if (!bot?.executorBinding?.executorId?.startsWith('agui:')) return bot;
  const turn = result?.aguiTurn;
  if (!turn || turn.schema !== 1 || !['chat', 'task', 'isolated'].includes(turn.kind) || !turn.scope || turn.runId !== receipt.runId ||
      result.agui?.runId !== turn.runId || result.agui?.threadId !== turn.scope?.threadId || result.agui?.outcome !== 'success' ||
      typeof result.text !== 'string' || !result.text.trim() || receipt.outcome !== 'completed' ||
      receipt.executorId !== bot.executorBinding.executorId || receipt.generation !== bot.executorBinding.generation ||
      receipt.output?.bytes !== Buffer.byteLength(result.text) || receipt.output?.sha256 !== crypto.createHash('sha256').update(result.text).digest('hex')) {
    throw fail('AGUI_HISTORY_COMMIT_INVALID', '外部 Agent 完成记录不一致，历史未更新。');
  }
  const expected = aguiScope(bot);
  if (['botId', 'connectionId', 'connectionRevision', 'bindingGeneration'].some(key => turn.scope[key] !== expected[key])) throw fail('AGUI_SCOPE_CHANGED', '外部 Agent 会话绑定已变化。');
  if (turn.kind === 'isolated') {
    const messages = turn.messages;
    const input = Array.isArray(messages) && messages.length === 1 && messages[0];
    if (!id(turn.runId) || turn.scope.threadId !== isolatedThreadId(expected, turn.runId) || turn.baseHash !== hash([]) ||
        !input || Object.keys(input).sort().join(',') !== 'content,id,role' ||
        input.id !== userMessageId(turn.scope, turn.runId) || input.role !== 'user' ||
        typeof input.content !== 'string' || !input.content.trim() ||
        Buffer.byteLength(JSON.stringify(messages)) > MAX_BYTES / 2) {
      throw fail('AGUI_HISTORY_COMMIT_INVALID', '外部 Agent 隔离运行记录不一致。');
    }
    return bot;
  }
  if (turn.kind === 'task') return bot;
  const history = historyFor(bot, expected);
  if (turn.scope.threadId !== expected.threadId || turn.baseHash !== hash(history) ||
      !Array.isArray(turn.messages) || turn.messages.length !== history.length + 1 ||
      hash(turn.messages.slice(0, -1)) !== hash(history)) throw fail('AGUI_HISTORY_CHANGED', '外部 Agent 会话历史已变化。');
  const input = turn.messages.at(-1);
  if (!input || input.role !== 'user' || !id(input.id) || typeof input.content !== 'string' || !input.content.trim()) throw fail('AGUI_HISTORY_COMMIT_INVALID', '外部 Agent 消息无效。');
  const messages = [...turn.messages, { id: 'assistant-' + hash([turn.scope, turn.runId]).slice(0, 40), role: 'assistant', content: result.text }];
  if (messages.length > MAX_MESSAGES || Buffer.byteLength(JSON.stringify(messages)) > MAX_BYTES) throw fail('AGUI_HISTORY_LIMIT', '外部 Agent 历史超出本地保存上限，请核查本轮结果。');
  return { ...bot, aguiConversation: { schema: 1, scope: expected, messages, receiptRunId: receipt.runId, receiptOutputSha256: receipt.output.sha256 } };
}

module.exports = { aguiScope, prepareAguiTurn, projectionSummary, projectAguiCompletion, AGUI_DISCLOSURE: DISCLOSURE };
