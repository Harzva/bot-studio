'use strict';
const { normalizeTags } = require('./bot-scope');
const { mergePersonalMemory, preparePersonalMemoryForSave } = require('./personal-memory');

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
    if (!old) {
      const { primaryInbox, ...initial } = bot;
      return { ...initial, ...(Array.isArray(bot.messages) ? { messages: bot.messages.filter(m => !['primary-inbox-user', 'executor-failure'].includes(m?.kind)) } : {}),
        ...(Object.hasOwn(bot, 'tags') ? { tags: normalizeTags(bot.tags) } : {}), ...mergePermissions(bot),
        ...(bot.memory ? {memory: preparePersonalMemoryForSave(bot.memory, null, bot.id)} : {}) };
    }
    // Only main-process tools edit these fields. Presence matters: an explicit
    // empty value must survive a stale snapshot just like a nonempty value.
    const identity = {};
    for (const key of ['title', 'section']) {
      if (Object.hasOwn(old, key)) identity[key] = old[key];
    }
    const oldMessages = new Map((old.messages || []).filter((m) => m && m.id).map((m) => [m.id, m]));
    let messages = (Array.isArray(bot.messages) ? bot.messages : []).filter(m =>
      m?.kind !== 'executor-failure' && oldMessages.get(m?.id)?.kind !== 'executor-failure' &&
      (m?.kind !== 'primary-inbox-user' || oldMessages.get(m.id)?.kind === 'primary-inbox-user')).map((m) => {
      const prior = m && oldMessages.get(m.id);
      // This receipt is written with the result transaction. A renderer that
      // read an earlier snapshot cannot revoke it and trigger recovery again.
      if (prior && (['steering-user', 'mobile-user', 'queued-chat-user', 'primary-inbox-user', 'executor-result', 'tool-run', 'mika-tool-feedback'].includes(prior.kind) || (prior.kind === 'file-card' && prior.browserDeliveryId))) return prior;
      return prior && prior.kind === 'task' && prior.taskResultSaved === true
        ? { ...m, taskResultSaved: true } : m;
    });
    const ids = new Set(messages.map((m) => m.id));
    const taskMessages = (old.messages || []).filter((m) => (['task', 'tool-run', 'steering-user', 'executor-result', 'mika-tool-feedback'].includes(m.kind) ||
      (m.kind === 'file-card' && m.browserDeliveryId)) && m.id);
    taskMessages.forEach((m) => { if (!ids.has(m.id)) messages.push(m); });
    // Host-authored users were committed before a stale renderer composed its next
    // user. Restore their canonical order between surviving desktop anchors,
    // always before that newly composed user. Appending them would make the
    // desktop source gate and context assembler see the wrong latest user.
    const canonical = (old.messages || []).filter(m => m && m.id);
    const mobileIds = new Set(canonical.filter(m => m.kind === 'mobile-user' || m.kind === 'queued-chat-user' || m.kind === 'primary-inbox-user').map(m => m.id));
    if (mobileIds.size) {
      const newDesktopUsers = new Set(messages.filter(m => m && m.id && m.role === 'user' && !oldMessages.has(m.id)).map(m => m.id));
      messages = messages.filter(m => !mobileIds.has(m.id));
      let lastMobileIndex = -1;
      canonical.forEach((message, index) => {
        if (!mobileIds.has(message.id)) return;
        const positions = new Map(messages.map((m, position) => [m.id, position]));
        const next = canonical.slice(index + 1).find(m => !mobileIds.has(m.id) && positions.has(m.id));
        let insertion;
        if (next) insertion = positions.get(next.id);
        else {
          const prior = canonical.slice(0, index).reverse().find(m => !mobileIds.has(m.id) && positions.has(m.id));
          insertion = prior ? positions.get(prior.id) + 1 : messages.length;
        }
        const newUserIndex = messages.findIndex(m => newDesktopUsers.has(m.id));
        if (newUserIndex >= 0) insertion = Math.min(insertion, newUserIndex);
        insertion = Math.max(insertion, lastMobileIndex + 1);
        messages.splice(insertion, 0, message);
        lastMobileIndex = insertion;
      });
    }

    // A confirmed model-only failure belongs to its saved user turn. Older
    // snapshots cannot erase it, and a subsequent reply clears the notice.
    for (const failure of canonical.filter(message => message.kind === 'executor-failure')) {
      const sourceAt = messages.findIndex(message => message?.id === failure.errorSourceMessageId && message.role === 'user');
      if (sourceAt < 0 || messages.slice(sourceAt + 1).some(message =>
        ['bot', 'assistant'].includes(message?.role) && message.error !== true && String(message.text || '').trim())) continue;
      const nextUserAt = messages.findIndex((message, index) => index > sourceAt && message?.role === 'user');
      messages.splice(nextUserAt < 0 ? messages.length : nextUserAt, 0, failure);
    }

    const hostFile = f => f && typeof f.id === 'string' && (f.browserDeliveryId ||
      f.id.startsWith('f_task_') || typeof f.taskId === 'string' && f.id === 'f_' + f.taskId);
    const savedFiles = new Map((old.files || []).filter(hostFile).map(f => [f.id, f]));
    const files = (Array.isArray(bot.files) ? bot.files : []).map(f => savedFiles.get(f.id) || f);
    const fileIds = new Set(files.map((f) => f.id));
    for (const f of savedFiles.values()) if (!fileIds.has(f.id)) files.push(f);
    const memory = mergePersonalMemory(bot.memory, old.memory, bot.id);
    const { primaryInbox, ...editable } = bot;
    return { ...editable, ...identity, ...(old.primaryInbox !== undefined ? { primaryInbox: old.primaryInbox } : {}),
      ...(Object.hasOwn(bot, 'tags') || Object.hasOwn(old, 'tags') ? { tags: normalizeTags(Object.hasOwn(bot, 'tags') ? bot.tags : old.tags) } : {}),
      ...mergePermissions(bot, old), messages, files, ...(memory !== undefined ? { memory } : {}) };
  }) };
}

module.exports = { mergeTaskResults };
