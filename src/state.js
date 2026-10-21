'use strict';
const { normalizeTags } = require('./bot-scope');

// Permission edits have an independent version so an old renderer snapshot
// cannot undo an approved change. Container grants belong to main-process
// tools; the existing tools switch can still be changed explicitly by the UI.
function mergePermissions(incoming, current) {
  if (!current) return { supervisionEnabled: false, containerEnabled: false, desktopEnabled: false, permissionRevision: 0,
    toolsEnabled: incoming.toolsEnabled === true };
  const revision = Number.isSafeInteger(current.permissionRevision) && current.permissionRevision >= 0
    ? current.permissionRevision : 0;
  const snapshotRevision = incoming.permissionRevision === undefined ? 0 : incoming.permissionRevision;
  const previousTools = current.toolsEnabled === true;
  const changed = typeof incoming.toolsEnabled === 'boolean' && incoming.toolsEnabled !== previousTools;
  const canEdit = snapshotRevision === revision && revision < Number.MAX_SAFE_INTEGER;
  return { supervisionEnabled: current.supervisionEnabled === true, containerEnabled: current.containerEnabled === true, desktopEnabled: current.desktopEnabled === true,
    toolsEnabled: canEdit && changed ? incoming.toolsEnabled : previousTools,
    permissionRevision: canEdit && changed ? revision + 1 : revision };
}

// Renderer snapshots can arrive after a task has written a result. Keep the
// main-process-owned task results and identity metadata without resurrecting
// bots removed from the renderer's list. UI-editable fields still follow the
// incoming snapshot.
function mergeTaskResults(incoming, current) {
  const previous = new Map(((current && current.bots) || []).map((b) => [b.id, b]));
  return { ...incoming, bots: incoming.bots.map((bot) => {
    const old = previous.get(bot.id);
    if (!old) return { ...bot, ...(Object.hasOwn(bot, 'tags') ? { tags: normalizeTags(bot.tags) } : {}), ...mergePermissions(bot) };
    // Only main-process tools edit these fields. Presence matters: an explicit
    // empty value must survive a stale snapshot just like a nonempty value.
    const identity = {};
    for (const key of ['title', 'section']) {
      if (Object.hasOwn(old, key)) identity[key] = old[key];
    }
    const oldMessages = new Map((old.messages || []).filter((m) => m && m.id).map((m) => [m.id, m]));
    const messages = (Array.isArray(bot.messages) ? bot.messages : []).map((m) => {
      const prior = m && oldMessages.get(m.id);
      // This receipt is written with the result transaction. A renderer that
      // read an earlier snapshot cannot revoke it and trigger recovery again.
      if (prior && (['steering-user', 'executor-result'].includes(prior.kind) || (prior.kind === 'file-card' && prior.browserDeliveryId))) return prior;
      return prior && prior.kind === 'task' && prior.taskResultSaved === true
        ? { ...m, taskResultSaved: true } : m;
    });
    const ids = new Set(messages.map((m) => m.id));
    const taskMessages = (old.messages || []).filter((m) => (['task', 'tool-run', 'steering-user', 'executor-result'].includes(m.kind) ||
      (m.kind === 'file-card' && m.browserDeliveryId)) && m.id);
    taskMessages.forEach((m) => { if (!ids.has(m.id)) messages.push(m); });
    const oldBrowserFiles = new Map((old.files || []).filter(f => f.browserDeliveryId).map(f => [f.id, f]));
    const files = (Array.isArray(bot.files) ? bot.files : []).map(f => oldBrowserFiles.get(f.id) || f);
    const fileIds = new Set(files.map((f) => f.id));
    (old.files || []).filter((f) => typeof f.id === 'string' && (f.id.startsWith('f_task_') || f.browserDeliveryId))
      .forEach((f) => { if (!fileIds.has(f.id)) files.push(f); });
    const memory = { ...(bot.memory || {}), journal: ((bot.memory && bot.memory.journal) || []).slice() };
    const journalKeys = new Set(memory.journal.map((j) => String(j.ts) + ':' + j.text));
    ((old.memory && old.memory.journal) || []).filter((j) => j.taskId).forEach((j) => {
      if (!journalKeys.has(String(j.ts) + ':' + j.text)) memory.journal.push(j);
    });
    memory.journal = memory.journal.slice(-30);
    return { ...bot, ...identity,
      ...(Object.hasOwn(bot, 'tags') || Object.hasOwn(old, 'tags') ? { tags: normalizeTags(Object.hasOwn(bot, 'tags') ? bot.tags : old.tags) } : {}),
      ...mergePermissions(bot, old), messages, files, memory };
  }) };
}

module.exports = { mergeTaskResults };
