'use strict';

// Renderer snapshots can arrive after a task has written a result. Keep the
// main-process-owned task results without resurrecting deleted bots.

// 主进程写过、渲染层可能还没看见的消息：派单结论与工具轮次结果。
// 两段对话（主对话 / 贾维斯会话）都要各自合并一次，否则哪边先写哪边就丢。
function mergeOwnedMessages(messages, previous) {
  const out = Array.isArray(messages) ? messages.slice() : [];
  const ids = new Set(out.map((m) => m && m.id).filter(Boolean));
  (previous || [])
    .filter((m) => m && ['task', 'tool-run'].includes(m.kind) && m.id)
    .forEach((m) => { if (!ids.has(m.id)) out.push(m); });
  return out;
}

function mergeJarvis(incoming, current) {
  const next = incoming && typeof incoming === 'object' ? incoming : null;
  const prev = current && typeof current === 'object' ? current : null;
  if (!next && !prev) return incoming;
  const merged = { ...(prev || {}), ...(next || {}) };
  merged.messages = mergeOwnedMessages(merged.messages, prev && prev.messages);
  return merged;
}

function mergeTaskResults(incoming, current) {
  const previous = new Map(((current && current.bots) || []).map((b) => [b.id, b]));
  return { ...incoming, bots: incoming.bots.map((bot) => {
    const old = previous.get(bot.id);
    if (!old) return bot;
    const messages = mergeOwnedMessages(bot.messages, old.messages);
    const files = Array.isArray(bot.files) ? bot.files.slice() : [];
    const fileIds = new Set(files.map((f) => f.id));
    (old.files || []).filter((f) => typeof f.id === 'string' && f.id.startsWith('f_task_')).forEach((f) => { if (!fileIds.has(f.id)) files.push(f); });
    const memory = { ...(bot.memory || {}), journal: ((bot.memory && bot.memory.journal) || []).slice() };
    const journalKeys = new Set(memory.journal.map((j) => String(j.ts) + ':' + j.text));
    ((old.memory && old.memory.journal) || []).filter((j) => j.taskId).forEach((j) => {
      if (!journalKeys.has(String(j.ts) + ':' + j.text)) memory.journal.push(j);
    });
    memory.journal = memory.journal.slice(-30);
    return { ...bot, messages, files, memory, jarvis: mergeJarvis(bot.jarvis, old.jarvis) };
  }) };
}

module.exports = { mergeTaskResults, mergeOwnedMessages, mergeJarvis };
