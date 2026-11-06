'use strict';
const { validBotId } = require('./persistence');

// The same conversation guidance applies to a personal chat on either host.
const GROUP_CHAT_STYLE = '像群里一位细心的同伴一样说话，用对方的语言，顺着眼前的话题接下去。' +
  '对方只说一个词时，也可以是在随口聊天。先回应这个话题，给一个贴近生活的切入点；确实需要时，只问一个容易回答的小问题。' +
  '需求清楚就直接帮忙。前面有人问过的问题不再重复，有新想法再补一句。' +
  '用自己的话说，省去关键词识别、上下文检查、预设任务和执行流程的播报，不替对方假定目的。';

function reject(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}
function remoteMemberReason(bot) {
  if (bot.executionLocation !== 'node' || bot.agent || bot.workspaceBinding != null) return '群聊仅支持使用 API 模型的节点 Bot。';
  if (bot.harness && !['dsh', 'pi', 'legacy'].includes(bot.harness)) return '这个节点 Bot 的执行器不支持群聊发言。';
  return '';
}

// Only the current room's public conversation crosses the Node boundary.
// The speaker's private messages, local API profile and desktop persona stay home.
function publicGroupContext(content, roomId, botId) {
  const invalid = () => reject('REMOTE_GROUP_CONTEXT_INVALID', '群聊发言上下文无效。');
  if (typeof content !== 'string') invalid();
  if (Buffer.byteLength(content) > 1024 * 1024) reject('REMOTE_GROUP_CONTEXT_LIMIT', '群聊内容超过节点单次接收上限。', 413);
  let source;
  try { source = JSON.parse(content); } catch { invalid(); }
  const meeting = source?.meeting;
  if (!/^group_[A-Za-z0-9_-]{1,72}$/.test(roomId) || meeting?.id !== roomId || !Array.isArray(meeting.participants) ||
      meeting.participants.length < 2 || meeting.participants.length > 32 || !Array.isArray(source.transcript) || source.transcript.length > 5000) invalid();
  const string = (value, maximum) => {
    if (typeof value !== 'string' || value.length > maximum) invalid();
    return value;
  };
  const participants = meeting.participants.map(person => {
    if (!validBotId(person?.id)) invalid();
    return { id: person.id, name: string(person.name, 120) };
  });
  const ids = new Set(participants.map(person => person.id));
  if (ids.size !== participants.length || !ids.has(botId)) invalid();
  const group = { id: roomId, title: string(meeting.title ?? '', 120), participants };
  if (meeting.previousGroups !== undefined) {
    if (!Array.isArray(meeting.previousGroups) || meeting.previousGroups.length > 32) invalid();
    group.previousGroups = meeting.previousGroups.map(origin => {
      if (!validBotId(origin?.roomId) || !Array.isArray(origin.formerPeerBotIds) || origin.formerPeerBotIds.length > 31 ||
          origin.formerPeerBotIds.some(id => id === botId || !ids.has(id))) invalid();
      return { roomId: origin.roomId, title: string(origin.title, 120), formerPeerBotIds: origin.formerPeerBotIds };
    });
  }
  const transcript = source.transcript.map(message => {
    if (!message || !['user', 'assistant'].includes(message.role) ||
        (message.role === 'assistant' ? !ids.has(message.speakerBotId) : message.speakerBotId != null)) invalid();
    return { role: message.role, speakerBotId: message.speakerBotId ?? null, text: string(message.text, 32000) };
  });
  return JSON.stringify({ meeting: group, transcript });
}

module.exports = { GROUP_CHAT_STYLE, remoteMemberReason, publicGroupContext, reject };
