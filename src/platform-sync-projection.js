'use strict';

const { createHash } = require('node:crypto');
const { KINDS, PREFERENCES, validateRecord } = require('./platform-sync-schema');

const SPACE = 'personal';
const LEGACY_TASK_STATUS = Object.freeze({
  open: 'queued', claimed: 'queued', queued: 'queued', running: 'running', review: 'waiting', waiting: 'waiting',
  done: 'completed', completed: 'completed', failed: 'failed', canceled: 'canceled', interrupted: 'interrupted',
});
const UNIFIED_TASK_STATUS = Object.freeze({
  draft: 'queued', ready: 'queued', running: 'running', waiting_input: 'waiting', awaiting_review: 'waiting',
  completed: 'completed', failed: 'failed', canceled: 'canceled',
});

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function invalid() { fail('SYNC_PROJECTION_INVALID', 'Invalid local account sync source.'); }

function nativeId(value) {
  if (typeof value !== 'string' || !value || value.length > 8192 || value.includes('\0')) invalid();
  return value;
}
function time(value) {
  if (value === undefined || value === null) return 0;
  const result = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : value;
  if (!Number.isSafeInteger(result) || result < 0) invalid();
  return result;
}
function rows(value) {
  if (!Array.isArray(value)) invalid();
  return value;
}
function personal(value) {
  return value && typeof value === 'object' && !value.deletedAt && !value.archivedAt &&
    (value.spaceId === undefined || value.spaceId === null || value.spaceId === '' || value.spaceId === SPACE) &&
    !value.orgSpaceId && !value.teamSpaceId && !value.teamId && value.sourceType !== 'team-task' && value.storeId !== 'team-mode';
}
function portableMessage(value) {
  return personal(value) && (value.role === 'user' || value.role === 'bot' || value.role === 'assistant') &&
    // Tool/compaction, cross-Bot events and file/task cards are not authored chat.
    (!value.kind || value.kind === 'chat') && !value.resultRef && !value.fileView &&
    !value.look && !value.streaming && !value.partial && !value.stopped && !value.pending &&
    value.outputStatus !== 'corrupt' && value.sourceAvailable !== false;
}
function portableStatus(table, key) { return typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : 'unknown'; }

function createPlatformSyncProjection({ namespace, getState, getAppearance, getTasks, getUnifiedService,
  isLocalBot = () => true } = {}) {
  if ([getState, getAppearance, getTasks, getUnifiedService, isLocalBot]
    .some(fn => fn !== undefined && typeof fn !== 'function')) invalid();

  return async function project({ kinds = KINDS, namespace: installation = namespace } = {}) {
    if (typeof installation !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(installation) ||
        !Array.isArray(kinds) || new Set(kinds).size !== kinds.length || kinds.some(kind => !KINDS.includes(kind))) invalid();
    const id = (kind, source, ...parts) => kind + '_' + createHash('sha256')
      .update(JSON.stringify([installation, source, ...parts.map(nativeId)])).digest('hex');
    const botId = value => id('bot', 'local-bot', value);
    const legacyChatId = value => id('chat', 'legacy-bot', value);
    const taskId = (source, value) => id('task', source, value);
    const wanted = new Set(kinds);
    const projectChats = wanted.has('chat') || wanted.has('message');
    const result = [];
    const emitted = new Set();
    function add(kind, recordId, payload) {
      if (!wanted.has(kind)) return;
      try { validateRecord(kind, recordId, payload); }
      catch { fail('SYNC_PROJECTION_INVALID_RECORD', 'Local ' + kind + ' cannot be synced in full.'); }
      const key = kind + ':' + recordId;
      if (emitted.has(key)) fail('SYNC_PROJECTION_DUPLICATE', 'Duplicate local ' + kind + ' identity.');
      emitted.add(key);
      result.push({ kind, id: recordId, payload });
    }
    if (wanted.has('setting')) {
      if (!getAppearance) invalid();
      const appearance = await getAppearance();
      if (!appearance || typeof appearance !== 'object') invalid();
      for (const key of Object.keys(PREFERENCES)) {
        if (Object.hasOwn(appearance, key)) add('setting', key, { key, value: appearance[key] });
      }
    }
    if (!wanted.has('bot') && !projectChats && !wanted.has('task')) return result;

    // Get the shared workspace before taking the desktop snapshot. Do not open
    // it for settings-only calls; an opted-out chat never reads a transcript.
    const unified = projectChats || wanted.has('task') ? await getUnifiedService?.() : null;
    if (!getState) invalid();
    const state = await getState();
    const bots = new Map();
    for (const bot of rows(state?.bots)) {
      if (!personal(bot) || bot.nodeHostId || ['node', 'remote'].includes(bot.executionLocation) || isLocalBot(bot) !== true) continue;
      nativeId(bot.id);
      if (bots.has(bot.id)) fail('SYNC_PROJECTION_DUPLICATE', 'Duplicate local Bot identity.');
      bots.set(bot.id, bot);
      if (!wanted.has('bot')) continue;
      const payload = { name: bot.name };
      if (bot.description !== undefined) payload.description = bot.description;
      if (bot.persona !== undefined) payload.persona = bot.persona;
      // Avatar identifiers name bundled characters; paths, URLs, and inline
      // images are deliberately left on their source device.
      if (typeof bot.avatar === 'string' && /^[A-Za-z0-9_-]+$/.test(bot.avatar)) payload.avatarId = bot.avatar;
      add('bot', botId(bot.id), payload);
    }

    let workspace = null;
    if (unified) {
      workspace = unified.state({ spaceId: SPACE, scopeRevision: 0 });
      if (workspace?.ok !== true || workspace.spaceId !== SPACE) invalid();
    }
    const threads = workspace && projectChats ? rows(workspace.threads).filter(personal) : [];
    const refToBot = new Map();
    if (workspace) {
      for (const ref of rows(workspace.bots).filter(personal)) {
        if (ref.type === 'BotInstanceRef' && ref.personalIdentityRef?.sourceType === 'bot' &&
            ref.personalIdentityRef.storeId === 'bots' && ref.personalIdentityRef.nativeId === ref.botId && bots.has(ref.botId)) {
          refToBot.set(nativeId(ref.id), ref.botId);
        }
      }
    }
    const associatedBot = ref => ref?.type === 'BotInstanceRef' ? refToBot.get(ref.id) : undefined;
    const selectedDaily = new Map();
    for (const thread of threads) {
      const source = thread.messageSourceRef;
      const owner = associatedBot(thread.botRef);
      if (thread.kind === 'daily' && source?.sourceType === 'bot-messages' && source.storeId === SPACE &&
          owner && source.nativeId === owner && thread.navigation?.botId === owner) {
        if (selectedDaily.has(owner)) fail('SYNC_PROJECTION_DUPLICATE', 'Duplicate local chat identity.');
        selectedDaily.set(owner, thread);
      }
    }

    function emitMessages(chatId, source, localChatId, messages) {
      if (!wanted.has('message')) return;
      for (const message of messages.filter(portableMessage)) {
        if (typeof message.id !== 'string' || !message.id) {
          fail('SYNC_PROJECTION_UNANCHORED', 'A local chat message has no persistent identity.');
        }
        add('message', id('message', source, localChatId, message.id), {
          chatId, role: message.role === 'user' ? 'user' : 'assistant', text: message.text, createdAt: time(message.ts),
        });
      }
    }

    if (projectChats) {
      for (const [localBotId, bot] of bots) {
        const thread = selectedDaily.get(localBotId);
        const source = bot.messages === undefined ? [] : rows(bot.messages);
        if (!source.some(portableMessage)) continue;
        // The legacy mapper persists identities for old id-less rows and only
        // reuses anchors proven by native IDs, explicit mapping or an append prefix.
        // If it is unavailable, keep only native anchors; fail rather than guess.
        const messages = thread && wanted.has('message') ? rows(unified.messages(SPACE, thread)) : source;
        const chatId = legacyChatId(localBotId);
        const timestamps = messages.filter(portableMessage).map(message => time(message.ts)).filter(Boolean);
        const first = timestamps.reduce((earliest, current) => Math.min(earliest, current), Infinity);
        add('chat', chatId, { title: bot.name, botId: botId(localBotId), createdAt: time(thread?.createdAt || bot.createdAt) || (first === Infinity ? 0 : first) });
        emitMessages(chatId, 'legacy-bot', localBotId, messages);
      }

      for (const thread of threads) {
        const source = thread.messageSourceRef;
        if (source?.sourceType !== 'unified-thread' || source.storeId !== SPACE || source.nativeId !== thread.id) continue;
        const localBotId = associatedBot(thread.participatingBotRef) || associatedBot(thread.botRef);
        // A personal project may have a thread-specific executor, rather than
        // a reusable local Bot. The transcript can be projected without it.
        if (!localBotId && !thread.executionBinding) continue;
        const chatId = id('chat', 'unified-thread', thread.id);
        add('chat', chatId, { title: thread.title, createdAt: time(thread.createdAt), ...(localBotId ? { botId: botId(localBotId) } : {}) });
        if (!wanted.has('message')) continue;
        const checked = unified.thread(SPACE, thread.id);
        if (!personal(checked) || checked.id !== thread.id || checked.messageSourceRef?.sourceType !== 'unified-thread' ||
            checked.messageSourceRef.storeId !== SPACE || checked.messageSourceRef.nativeId !== thread.id) invalid();
        // Read this authorized transcript directly. unified.messages() can
        // resolve resultRef into a different transcript; sync must not do that.
        const messages = rows(unified.transcripts.read({ spaceId: SPACE, threadId: checked.id }).messages)
          .filter(message => {
            if (!portableMessage(message)) return false;
            return message.role !== 'bot' || !message.runId || unified.read(SPACE, 'Run', message.runId).outputStatus !== 'corrupt';
          });
        emitMessages(chatId, 'unified-thread', thread.id, messages);
      }
    }

    if (wanted.has('task')) {
      const legacy = getTasks ? rows(await getTasks()) : [];
      for (const task of legacy) {
        if (!personal(task) || !bots.has(task.botId) || task.transport === 'node' || task.remoteExecution || task.nodeHostId) continue;
        const createdAt = time(task.createdAt);
        add('task', taskId('legacy-task', task.id), {
          title: task.title, status: portableStatus(LEGACY_TASK_STATUS, task.status), createdAt,
          updatedAt: Math.max(createdAt, time(task.updatedAt), time(task.startedAt), time(task.endedAt)),
          botId: botId(task.botId), ...(typeof task.summary === 'string' && task.summary ? { summary: task.summary } : {}),
        });
      }
      for (const task of workspace ? rows(workspace.tasks).filter(personal) : []) {
        // The workspace also contains mapped legacy work. Its metadata can be
        // a different revision and is not a second portable task.
        if (task.type !== 'WorkTask' || task.sourceRef) continue;
        const localBotId = associatedBot(task.ownerBotRef);
        if (!localBotId) continue;
        const createdAt = time(task.createdAt);
        add('task', taskId('unified-task', task.id), {
          title: task.goal, status: portableStatus(UNIFIED_TASK_STATUS, task.status), createdAt,
          updatedAt: Math.max(createdAt, time(task.updatedAt)), botId: botId(localBotId),
          ...(typeof task.summary === 'string' && task.summary ? { summary: task.summary } : {}),
        });
      }
    }
    return result;
  };
}

module.exports = { createPlatformSyncProjection };
