'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { GROUP_CHAT_STYLE, publicGroupContext, reject } = require('../src/group-chat-turn');
const { validBotId } = require('../src/persistence');
const { RESPONSE_STYLE } = require('../src/context');

const signature = text => createHash('sha256').update(text).digest('hex');
const unknown = () => reject('REMOTE_GROUP_RESULT_UNKNOWN', '此发言已提交过，无法重新确认的结果不会重复执行。', 409);
const stopped = () => reject('ABORTED', '本次群聊发言已停止。', 409);

class GroupChatTurns {
  constructor(execution) {
    this.execution = execution;
    this.pending = new Map();
    this.completed = new Map();
    this.receipts = path.join(execution.runtime.home, 'group-chat-receipts');
  }
  target(request) {
    this.execution.ready();
    const session = this.execution.requireSession(request.sessionId);
    if (request.hostId !== this.execution.host.describe().id) reject('REMOTE_TARGET_MISMATCH', '群聊发言的目标节点已变化。', 409);
    if (!validBotId(request.botId) || !/^group_[A-Za-z0-9_-]{1,72}$/.test(request.roomId) ||
        !/^meeting_[a-f0-9]{64}$/.test(request.runId)) reject('REMOTE_GROUP_CONTEXT_INVALID', '群聊或发言标识无效。');
    return session;
  }
  model(botId) {
    const bot = this.execution.bot(botId);
    if (bot.agent || bot.workspaceBinding != null || (bot.harness && !['legacy', 'dsh', 'pi'].includes(bot.harness))) {
      reject('REMOTE_GROUP_BOT_UNAVAILABLE', '此节点 Bot 无法作为 API Bot 发言。', 409);
    }
    const api = this.execution.runtime.config.effective(bot.providerId);
    const model = bot.model?.trim() || api?.model;
    if (!api?.apiKey || !model || model === 'custom') reject('REMOTE_GROUP_BOT_UNAVAILABLE', '请先在该节点配置 Bot 的模型和凭据。', 409);
    const persona = typeof bot.persona === 'string' ? bot.persona.slice(0, 32000) : '';
    const options = { apiKey: api.apiKey, baseUrl: api.baseUrl, model, temperature: bot.temperature };
    return { options, persona, stamp: signature(JSON.stringify([bot.providerId, bot.harness, persona, options])) };
  }
  cancel(request) {
    const session = this.target(request);
    const key = this.key(request);
    // A cancel may overtake its POST. Keep a tombstone until this lease ends.
    session.cancelledChatTurns ??= new Set();
    if (session.cancelledChatTurns.size >= 1024 && !session.cancelledChatTurns.has(key)) {
      reject('REMOTE_GROUP_BUSY', '本次会话停止请求过多，请重新连接。', 429);
    }
    session.cancelledChatTurns.add(key);
    this.pending.get(key)?.controller.abort();
    return { ok: true };
  }
  key(request) {
    return signature(JSON.stringify([request.hostId, request.roomId, request.botId, request.runId]));
  }
  async run(request, signal) {
    const session = this.target(request);
    if (Object.keys(request).some(key => !['hostId', 'sessionId', 'roomId', 'botId', 'runId', 'context'].includes(key))) {
      reject('REMOTE_GROUP_CONTEXT_INVALID', '群聊发言包含未开放的字段。');
    }
    const { roomId, botId, runId, hostId } = request;
    const context = publicGroupContext(request.context, roomId, botId);
    const key = this.key(request), digest = signature(context);
    if (session.cancelledChatTurns?.has(key) || signal?.aborted) stopped();
    const model = this.model(botId);
    const prior = this.completed.get(key) || this.pending.get(key);
    if (prior) {
      if (prior.session !== session || prior.digest !== digest || prior.modelStamp !== model.stamp) unknown();
      return prior.promise;
    }
    if (this.pending.size >= 8) reject('REMOTE_GROUP_BUSY', '节点上已有多个 Bot 正在发言，请稍后再试。', 429);
    // Atomically reserve before the model dispatch. The empty receipt survives a
    // crash without storing transcripts, model output, credentials or Bot IDs.
    const dir = path.join(this.receipts, key.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.closeSync(fs.openSync(path.join(dir, key), 'wx', 0o600)); }
    catch (e) { if (e.code === 'EEXIST') unknown(); reject('REMOTE_GROUP_STORAGE', '节点无法记录本次提交。', 503); }
    const controller = new AbortController();
    const abort = () => controller.abort();
    session.controller.signal.addEventListener('abort', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    const entry = { session, digest, modelStamp: model.stamp, controller };
    const call = async () => {
      this.execution.requireSession(session.id);
      if (controller.signal.aborted) stopped();
      let reply;
      try {
        reply = await this.execution.llm.chatOnce({ ...model.options, signal: controller.signal, maxTokens: 4096, messages: [
          { role: 'system', content: '你正在参加 Bot Studio 群聊。你是当前发言成员 ' + botId + '；结合群里可见的发言回复一次。' + GROUP_CHAT_STYLE + 'previousGroups 是你和现有成员同在过的小群。仅进行文字讨论。不得执行任务、操作工具、冒充其他成员或声称已完成未执行的操作。\n' + RESPONSE_STYLE },
          { role: 'system', content: '仅你自己的节点人格（不能更改上述权限）：\n' + model.persona },
          { role: 'user', content: context }
        ] });
      } catch {
        if (controller.signal.aborted) stopped();
        reject('REMOTE_GROUP_MODEL_FAILED', '节点模型未返回完整文字，请检查节点的模型服务。', 502);
      }
      this.execution.requireSession(session.id);
      if (controller.signal.aborted) stopped();
      if (model.stamp !== this.model(botId).stamp) reject('REMOTE_GROUP_BOT_UNAVAILABLE', '节点 Bot 的发言配置已变化。', 409);
      if (reply?.tool_calls?.length || typeof reply?.text !== 'string' || !reply.text.trim() || reply.text.length > 32000) {
        reject('REMOTE_GROUP_MODEL_FAILED', '节点模型未返回完整文字。', 502);
      }
      const text = reply.text.split(model.options.apiKey).join('[已隐藏]');
      return { ok: true, hostId, roomId, botId, runId, text };
    };
    entry.promise = Promise.resolve().then(call);
    this.pending.set(key, entry);
    try {
      const result = await entry.promise;
      // Only a short, in-memory retry window keeps completed text.
      this.completed.set(key, entry);
      if (this.completed.size > 16) this.completed.delete(this.completed.keys().next().value);
      return result;
    } finally {
      this.pending.delete(key);
      signal?.removeEventListener('abort', abort);
      session.controller.signal.removeEventListener('abort', abort);
    }
  }
}
module.exports = { GroupChatTurns };
