'use strict';

// Owner-initiated, local, read-only conversation search. The canonical stores
// already live on disk. Keep only a small set of matches, never a second
// collection of transcripts. This module does not call a model or register a tool.
const { createHash } = require('node:crypto');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { readPersonalMemory, protectPersonalMemoryOutput } = require('./personal-memory');
const { redactSecrets } = require('./secret-redactor');

const SPACE = 'personal';
const MAX_HITS = 8;
const MAX_SELECTED = 3;
const MAX_QUOTE = 320;
const MAX_NEIGHBOUR = 180;
const MAX_CANDIDATES = 36;
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const fail = (code, message) => {
  throw Object.assign(new Error(message), { code });
};
const denied = () => fail('UW_RECALL_DENIED', '请在有权查看的个人 Bot 会话中查找。');
const changed = () => fail('UW_RECALL_CHANGED', '对话内容或访问范围有变化，请重新查找。');
const active = (item) =>
  !!item && !item.deletedAt && !item.revokedAt && !item.archivedAt && !item.deleted && !item.archived;
const isRef = (value) => value?.type === 'BotInstanceRef' && typeof value.id === 'string' && !!value.id;
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(id);

function validate(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (k) => !['spaceId', 'scopeRevision', 'botId', 'threadId', 'query', 'selected', 'collection'].includes(k)
    ) ||
    !Number.isSafeInteger(input.scopeRevision) ||
    input.scopeRevision < 0 ||
    Object.hasOwn(input, 'botId') === Object.hasOwn(input, 'threadId') ||
    !validId(Object.hasOwn(input, 'botId') ? input.botId : input.threadId) ||
    (Object.hasOwn(input, 'collection') && (!input.botId || typeof input.collection !== 'string' ||
      !/^project_[a-f0-9]{40}$/.test(input.collection))) ||
    typeof input.query !== 'string' ||
    input.query.length > 320 ||
    Array.from(input.query).length > 160 ||
    /[\u0000-\u001f\u007f]/.test(input.query) ||
    (input.selected !== undefined &&
      (!Array.isArray(input.selected) ||
        !input.selected.length ||
        input.selected.length > MAX_SELECTED ||
        new Set(input.selected).size !== input.selected.length ||
        !Array.from(input.selected).every((x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))))
  ) {
    fail('UW_INVALID_INPUT', '查找对话的参数无效。');
  }
  if (input.spaceId !== SPACE) denied();
}

function ownerRef(thread) {
  // A participant can supply identity for a per-thread executor. A second
  // ordinary Bot merely mentioned in a conversation cannot claim ownership.
  if (!isRef(thread.botRef)) return null;
  const executor = /^threadexec_[a-f0-9]{40}$/.test(thread.botRef.id);
  if (executor)
    return thread.executionBinding && isRef(thread.participatingBotRef) ? thread.participatingBotRef.id : null;
  if (thread.participatingBotRef && thread.participatingBotRef.id !== thread.botRef.id) return null;
  return thread.botRef.id;
}

function searchable(thread) {
  return (
    active(thread) &&
    !thread.directDelegation &&
    !thread.delegationChain &&
    !thread.parentThreadRef &&
    thread.messageSourceRef?.sourceType === 'unified-thread' &&
    thread.messageSourceRef.storeId === SPACE &&
    thread.messageSourceRef.nativeId === thread.id
  );
}

function ownsTask(service, thread, ref) {
  if (!thread.primaryTaskId) return true;
  const task = service.read(SPACE, 'WorkTask', thread.primaryTaskId);
  return active(task) && (task.primaryProjectId || null) === (thread.primaryProjectId || null) &&
    (!task.ownerBotRef || task.ownerBotRef.id === ref);
}

// Only an owner in the Bot's personal chat may deliberately switch the search
// to one of its assigned projects. Never merge roots or accept project IDs
// supplied by a model. This lookup yields labels and opaque selectors, not text.
function projectChoices(service, bot, ref) {
  const groups = new Map();
  for (const candidate of service.repository.listEntities({spaceId:SPACE,type:'Thread'})) {
    if (!candidate.primaryProjectId || !searchable(candidate) || ownerRef(candidate)!==ref) continue;
    const group = digest(candidate.primaryProjectId,candidate.rootId);
    if (groups.has(group)) continue;
    try {
      const thread=service.thread(SPACE,candidate.id);
      if (!ownsTask(service,thread,ref)) continue;
      const project=service.read(SPACE,'Project',thread.primaryProjectId);
      if (!active(project)) continue;
      const root=thread.rootId ? service.read(SPACE,'RootBinding',thread.rootId) : null;
      if (root && (!active(root) || root.online===false || root.hostId!=='local')) continue;
      const name=visible(bot,project.name);
      if (!name) continue;
      const key='project_'+digest(ref,group,root?.locatorRevision,root?.filesystemIdentity).slice(0,40);
      groups.set(group,{ key, label:excerpt(name,0,72), projectId:project.id,rootId:root?.id||null });
    } catch { /* Revoked, incomplete or unavailable sources do not become choices. */ }
  }
  const values=[...groups.values()];
  const labels=new Map();
  for (const group of values) labels.set(group.label,(labels.get(group.label)||0)+1);
  return values.map(group=>labels.get(group.label)>1 ? {...group,label:group.label+' · '+group.key.slice(-6)} : group);
}

function resolveScope(service, input) {
  if (service.closed || service.closing) fail('UW_CLOSING', '工作空间正在停止。');
  const { bots, snapshot } = service.selection(SPACE);
  const current = input.threadId ? service.thread(SPACE, input.threadId) : null;
  if (current && !searchable(current)) denied();
  const ref = current ? ownerRef(current) : service.botReference(SPACE, input.botId).id;
  const bot = bots.find((b) => service.botReference(SPACE, b.id).id === ref);
  if (!active(bot) || snapshot.hiddenBotIds?.includes(bot.id)) denied();
  const choices = current ? [] : projectChoices(service,bot,ref);
  const collection = input.collection ? choices.find(option=>option.key===input.collection) : null;
  if (input.collection && !collection) changed();
  const projectId = current?.primaryProjectId || collection?.projectId || null;
  const rootId = current?.rootId || collection?.rootId || null;
  if (rootId && !projectId) denied();
  if (projectId && !active(service.read(SPACE, 'Project', projectId))) denied();
  const root = rootId && service.root(SPACE, rootId);
  if (root && (!active(root) || root.hostId !== 'local' || root.status !== 'online')) denied();
  const matches = (thread) =>
    searchable(thread) &&
    ownerRef(thread) === ref &&
    (thread.primaryProjectId || null) === projectId &&
    (thread.rootId || null) === rootId;
  const permitted = (thread) => matches(thread) && ownsTask(service,thread,ref);
  if (current && !permitted(current)) denied();
  const stamp = digest(
    ref,
    projectId,
    rootId,
    root?.locatorRevision,
    root?.filesystemIdentity,
    input.threadId,
    current?.executionBinding,
    collection?.key,collection?.label,
    bot.agentSessionResetIndex
  );
  return { bot, projectId, stamp, matches, permitted, choices, collection };
}

const fillers = new Set([
  '我们',
  '之前',
  '那个',
  '当时',
  '最后',
  '怎么',
  '什么',
  '多少',
  '关于',
  '时间是',
  '定的',
  '以前',
  '这次',
  '帮我',
  '一下',
  '上次',
  '是否',
  '有没有',
  '决定',
  '记得',
  '确定',
  'the',
  'and',
  'what',
  'was',
  'did',
  'last',
  'time',
  'for',
  'our',
  'with',
]);
function matcher(query) {
  const literal = query.trim().toLowerCase();
  if (!literal) return () => ({ score: 1, at: 0 });
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
  const words = [
    ...new Set(
      Array.from(segmenter.segment(literal))
        .filter((t) => t.isWordLike && t.segment.length >= 2 && !fillers.has(t.segment))
        .map((t) => t.segment)
    ),
  ].slice(0, 8);
  return (body) => {
    const value = body.toLowerCase();
    const exact = value.indexOf(literal);
    if (exact >= 0) return { score: 100, at: exact };
    // Search keywords, not a vector similarity guess. Keep rare identifying
    // terms together; do not return a record matching only a filler word.
    let first = -1,
      count = 0;
    for (const word of words) {
      const i = value.indexOf(word);
      if (i >= 0) {
        count++;
        if (first === -1) first = i;
      }
    }
    return count > 0 && count >= Math.ceil(words.length * 0.6) ? { score: count * 10, at: first } : null;
  };
}

function excerpt(text, at, size) {
  const start = Math.max(0, Math.min(at - Math.floor(size / 3), text.length - size));
  const end = Math.min(text.length, start + size);
  const from = start + (start && /[\uDC00-\uDFFF]/.test(text[start]) ? 1 : 0);
  const to = end - (end && /[\uD800-\uDBFF]/.test(text[end - 1]) ? 1 : 0);
  return (from ? '…' : '') + text.slice(from, to).trim() + (end < text.length ? '…' : '');
}

function visible(bot, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  // Check whole messages before clipping, so a clipped prefix cannot bypass a
  // deletion fence. Withhold the entire message if a secret is detected.
  if (protectPersonalMemoryOutput(bot.memory, bot.id, raw).blocked) return '';
  if (
    redactSecrets(raw, {
      includeBroadAuth: true,
      includeBroadKv: true,
      includeQueryParams: true,
      includeXai: true,
      skipValues: new Set(),
    }).hits
  )
    return '';
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

function usable(message) {
  return (
    !!message &&
    ['user', 'bot', 'assistant'].includes(message.role) &&
    typeof message.text === 'string' &&
    !!message.text.trim() &&
    !message.error &&
    !message.emptyPlaceholder &&
    !message.hidden &&
    !message.private &&
    !message.kind &&
    !message.author &&
    !message.deletedAt &&
    !message.deleted &&
    !message.cancelled &&
    !message.pending &&
    !message.botMessageSource &&
    !message.resultRef &&
    !message.toolCalls &&
    !message.toolCallId &&
    !message.pageInstruction &&
    message.outputStatus !== 'corrupt' &&
    message.sourceAvailable !== false &&
    !/^(?:（这次没有返回内容）|\(No content returned\))$/.test(message.text.trim()) &&
    !message.text.includes('【历史摘录 · 仅供参考】') &&
    !message.text.includes('[Past conversation · reference only]')
  );
}

function timestamp(message) {
  const raw = message.ts ?? message.timestamp;
  const ms = typeof raw === 'number' ? raw : Date.parse(raw);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000 ? ms : null;
}

function importedSession(message) {
  const source = message?.importedFrom;
  if (!source) return '';
  if (source.schema !== 1 || !source.sourceId || !source.sessionId) return null;
  return digest(source.sourceId, source.sessionId);
}

// Keep a short list per originating conversation, and only a bounded number
// of conversations in total. This prevents a busy thread crowding out others.
function compare(a, b) {
  return b.score - a.score || b.time - a.time || b.index - a.index || a.origin.localeCompare(b.origin);
}
function collect(candidates, row) {
  if (candidates.length >= MAX_CANDIDATES && compare(row, candidates.at(-1)) >= 0) return;
  const same = candidates.filter((other) => other.origin === row.origin);
  if (same.length >= 3) {
    if (compare(row, same.at(-1)) >= 0) return;
    candidates.splice(candidates.indexOf(same.at(-1)), 1);
  }
  candidates.push(row);
  candidates.sort(compare);
  if (candidates.length > MAX_CANDIDATES) candidates.pop();
}

function scan(messages, start, source, find, matches, next = null) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (usable(item)) {
      const session = source.kind === 'chat' ? importedSession(item) : '';
      const match = session !== null && find(item.text);
      if (match) {
        const paired =
          item.role === 'user' &&
          usable(next) &&
          next.role !== 'user' &&
          (item.runId || null) === (next.runId || null) &&
          (source.kind !== 'chat' || importedSession(next) === session);
        const origin = session ? 'migration:' + session : source.origin;
        // A matching question paired with its immediate answer represents
        // one exchange, even if both messages contain the phrase.
        if (paired) {
          const duplicate=matches.findIndex(hit=>hit.origin===origin && hit.item===next && hit.score<=match.score);
          if (duplicate>=0) matches.splice(duplicate,1);
        }
        collect(matches, {
          source,
          origin,
          index: start + i,
          item,
          reply: paired ? next : null,
          time: timestamp(item) || 0,
          ...match,
        });
      }
    }
    next = item;
  }
  return next;
}

async function scanStores(service, scope, find, query) {
  const candidates = [];
  let indexed = false;
  let lastYield = performance.now();
  function yieldIfNeeded() {
    if (performance.now() - lastYield < 10) return false;
    lastYield = performance.now();
    return true;
  }
  if (!scope.projectId) {
    const all = Array.isArray(scope.bot.messages) ? scope.bot.messages : [];
    const start = Number.isSafeInteger(scope.bot.agentSessionResetIndex)
      ? Math.max(0, scope.bot.agentSessionResetIndex)
      : 0;
    const source = { kind: 'chat', origin: 'chat' };
    let next;
    for (let end = all.length; end > start;) {
      const from = Math.max(start, end - 64);
      next = scan(all.slice(from, end), from, source, find, candidates, next);
      end = from;
      if (yieldIfNeeded()) await yieldTurn();
    }
    if (query && scope.bot.memory) {
      const memories = readPersonalMemory(scope.bot.memory, scope.bot.id);
      for (const record of memories.records) {
        if (record.deleted || record.staleSource || !record.text) continue;
        const match = find(record.text);
        if (match)
          collect(candidates, {
            source: { kind: 'memory', revision: memories.revision },
            origin: 'memory',
            item: { ...record, role: 'memory' },
            time: 0,
            index: 0,
            ...match,
          });
      }
    }
  }
  for (const candidate of service.repository.listEntities({ spaceId: SPACE, type: 'Thread' })) {
    if (!scope.matches(candidate)) continue;
    let thread;
    try {
      thread = service.thread(SPACE, candidate.id);
      if (!scope.permitted(thread)) continue;
    } catch {
      continue;
    }
    if (thread.importedSession) indexed = true;
    const source = { kind: 'thread', origin: thread.id, threadId: thread.id, revision: undefined };
    let before, next;
    do {
      const page = service.transcripts.readMessagePage({
        spaceId: SPACE,
        threadId: thread.id,
        before,
        revision: source.revision,
      });
      source.revision = page.revision;
      next = scan(page.messages, page.before, source, find, candidates, next);
      before = page.before;
      if (yieldIfNeeded()) await yieldTurn();
    } while (before);
  }
  return { candidates, indexed };
}

function addVaultMatches(service, input, scope, query, candidates) {
  // Reuse the owner's read-only SQLite projection, never a global search of
  // other vaults. Filter the authorized threads before FTS ranking/limiting.
  const allow = (thread) => {
    try {
      return scope.permitted(thread);
    } catch {
      return false;
    }
  };
  const found = service._searchImportedHistory(
    { spaceId: SPACE, scopeRevision: input.scopeRevision, query, limit: 12 },
    allow,
    true
  );
  if (!found.available) return false;
  for (const hit of found.results) {
    const thread = service.thread(SPACE, hit.threadId);
    if (!scope.permitted(thread)) continue;
    const page = service.readImportedHistory({
      spaceId: SPACE,
      scopeRevision: input.scopeRevision,
      threadId: thread.id,
      anchor: hit.messageId,
    });
    if (!page.available || page.snapshot !== hit.snapshot || page.anchorMessageId !== hit.messageId) changed();
    const index = page.items.findIndex((item) => item.id === hit.messageId);
    const item = page.items[index];
    if (!usable(item)) continue;
    const at = item.text.indexOf(query);
    if (at < 0) continue;
    const next = page.items[index + 1];
    const reply = item.role === 'user' && usable(next) && next.role === 'assistant' ? next : null;
    collect(candidates, {
      source: { kind: 'vault', threadId: thread.id, revision: page.snapshot },
      item,
      reply,
      time: timestamp(item) || 0,
      origin: thread.id,
      index,
      score: 100,
      at,
    });
  }
  return true;
}

function currentRow(service, scope, candidate) {
  const { source, item, index } = candidate;
  if (source.kind === 'memory') {
    const memory = readPersonalMemory(scope.bot.memory, scope.bot.id, { recordId: item.id });
    const live = memory.records[0];
    if (!live || live.deleted || live.staleSource || live.text !== item.text || memory.revision !== source.revision)
      changed();
    return { message: item };
  }
  if (source.kind === 'chat') {
    const message = scope.bot.messages?.[index];
    const reply = candidate.reply ? scope.bot.messages?.[index + 1] : null;
    if (
      !usable(message) ||
      message.id !== item.id ||
      message.text !== item.text ||
      (candidate.reply && (!usable(reply) || reply.id !== candidate.reply.id || reply.text !== candidate.reply.text))
    )
      changed();
    return { message, reply };
  }
  const thread = service.thread(SPACE, source.threadId);
  if (!scope.permitted(thread)) changed();
  if (source.kind === 'thread') {
    // A retained page is immutable. Validate its revision and the referenced
    // output receipts synchronously after the last async boundary.
    service.transcripts.readMessagePage({ spaceId: SPACE, threadId: thread.id, before: 0, revision: source.revision });
    for (const entry of [item, candidate.reply]) {
      if (!entry?.runId) continue;
      const run = service.read(SPACE, 'Run', entry.runId);
      if (
        run.threadId !== thread.id ||
        run.outputStatus === 'corrupt' ||
        (entry.role === 'bot' &&
          (run.status !== 'done' || run.outputStatus !== 'committed' || run.outputMessageId !== entry.id))
      )
        return null;
    }
  }
  return { thread, message: item, reply: candidate.reply };
}

function adapterName(thread, message) {
  const name =
    thread?.executionBinding?.adapterId ||
    thread?.executionBinding?.executorId ||
    message?.model ||
    message?.importedFrom?.sourceId ||
    thread?.importedSession?.sourceRuntime ||
    '';
  return (
    /(?:^|[:/\s_-])(codex|claude|gemini|kimi|grok|dsh|pi|antigravity|openai|chatgpt)(?:$|[:/\s_-])/i
      .exec(name)?.[1]
      .toLowerCase() || ''
  );
}

function project(service, scope, row, expanded) {
  const current = currentRow(service, scope, row);
  if (!current) return null;
  const { thread, message, reply } = current;
  const text = visible(scope.bot, message.text);
  if (!text) return null;
  const answer = reply && visible(scope.bot, reply.text);
  const kind = row.origin.startsWith('migration:') ? 'migration' : row.source.kind;
  const title = thread && visible(scope.bot, thread.title);
  const key = digest(
    scope.stamp,
    row.origin,
    kind,
    thread?.revision,
    title,
    message.id,
    message.role,
    text,
    reply?.id,
    answer,
    message.ts,
    row.source.revision
  );
  const result = {
    key,
    kind,
    sourceKey: digest(scope.stamp, row.origin).slice(0, 12),
    role: message.role === 'assistant' ? 'bot' : message.role,
    title: title ? excerpt(title, 0, 90) : '',
    time: timestamp(message),
    adapter: adapterName(thread, reply || message),
    quote: excerpt(text, row.at, MAX_QUOTE),
    reply: answer ? excerpt(answer, 0, MAX_NEIGHBOUR) : '',
    truncated: !!(
      message.truncated ||
      text.length > MAX_QUOTE ||
      (answer && (reply.truncated || answer.length > MAX_NEIGHBOUR))
    ),
  };
  if (expanded) {
    result.original = excerpt(text, row.at, 1600);
    result.originalReply = answer ? excerpt(answer, 0, 900) : '';
    result.originalTruncated = !!(
      message.truncated ||
      text.length > 1600 ||
      (answer && (reply.truncated || answer.length > 900))
    );
  }
  return result;
}

async function recallConversations(service, input) {
  validate(input);
  const query = input.query.trim();
  const initial = resolveScope(service, input);
  const { candidates, indexed } = await scanStores(service, initial, matcher(query), query);
  const scope = resolveScope(service, input);
  if (initial.stamp !== scope.stamp) changed();
  let partial = false;
  if (indexed && query) {
    try {
      partial = !addVaultMatches(service, input, scope, query, candidates);
    } catch (e) {
      if (e.code === 'UW_RECALL_CHANGED') throw e;
      // Missing, stale, or unreadable index. Never fall back to agent homes.
      partial = true;
    }
  }
  const results = [],
    duplicates = new Set();
  for (const candidate of candidates) {
    const hit = project(service, scope, candidate, !!input.selected);
    if (!hit) continue;
    const fingerprint = digest(hit.role, hit.quote, hit.reply);
    if (duplicates.has(fingerprint)) continue;
    duplicates.add(fingerprint);
    results.push(hit);
    if (results.length === MAX_HITS) break;
  }
  const selected = input.selected?.map((key) => results.find((hit) => hit.key === key) || changed());
  return {
    ok: true,
    spaceId: SPACE,
    scopeRevision: input.scopeRevision,
    botId: scope.bot.id,
    project: !!scope.projectId,
    collections: scope.choices.map(({key,label})=>({key,label})),
    collection: scope.collection?.key || null,
    results: selected || results,
    partial,
    maxSelected: MAX_SELECTED,
  };
}

module.exports = { recallConversations };
