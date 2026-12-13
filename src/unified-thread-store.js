'use strict';

// Sole writer for NEW unified Thread transcripts and UI preferences. Legacy
// conversations remain in their original stores and are never copied here.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const SCHEMA = 'openbot.unified-transcripts/1';
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const MAX_DRAFT_RECEIPTS = 64;
const clone = value => structuredClone(value);
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha256Text = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(value);
function scopeKey(spaceId, threadId = '') {
  if (!identifier(spaceId) || threadId && !identifier(threadId)) fail('UW_INVALID_INPUT', 'Invalid scope or thread identity');
  return JSON.stringify([spaceId, threadId]);
}
function readPrivate(file, maxBytes = DEFAULT_MAX_BYTES) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077) {
    fail('UW_UNSAFE_STORE', 'Transcript store must be a private regular file');
  }
  const hardCap = Math.max(maxBytes * 4, 512 * 1024 * 1024);
  if (stat.size > hardCap) fail('UW_RECOVERY_REQUIRED', 'Transcript store requires archival before more writes');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { return { data: JSON.parse(fs.readFileSync(fd, 'utf8')), fileBytes: stat.size }; } finally { fs.closeSync(fd); }
}
function isDraftOperation(entry) {
  if (entry?.kind === 'draft') return true;
  const res = entry?.result;
  return Boolean(res && typeof res === 'object' &&
    ((res.draft && typeof res.draft.text === 'string') ||
      (typeof res.composerKind === 'string' && typeof res.textSha256 === 'string')));
}
function compactDraftResult(result, fallbackKind = 'text') {
  if (result?.draft && typeof result.draft.text === 'string') {
    return {
      ok: true,
      composerKind: result.composerKind || fallbackKind,
      length: result.draft.text.length,
      textSha256: sha256Text(result.draft.text),
      ...(result.revision !== undefined ? { revision: result.revision } : {})
    };
  }
  return result;
}
function compactAndPruneDraftOperations(operations) {
  const entries = Object.entries(operations && typeof operations === 'object' ? operations : {});
  const nonDraftEntries = [];
  const draftEntries = [];
  let changed = false;
  entries.forEach(([key, entry], idx) => {
    if (isDraftOperation(entry)) {
      const compacted = compactDraftResult(entry.result);
      if (compacted !== entry.result || entry.kind !== 'draft') changed = true;
      draftEntries.push({
        key,
        entry: { ...entry, kind: 'draft', result: compacted },
        at: Number(entry?.at) || 0,
        idx
      });
    } else {
      nonDraftEntries.push({ key, entry, idx });
    }
  });
  let keptDrafts = draftEntries;
  if (draftEntries.length > MAX_DRAFT_RECEIPTS) {
    changed = true;
    keptDrafts = [...draftEntries]
      .sort((a, b) => (a.at - b.at) || (a.idx - b.idx))
      .slice(-MAX_DRAFT_RECEIPTS);
  }
  const combined = [...nonDraftEntries, ...keptDrafts].sort((a, b) => a.idx - b.idx);
  const nextOps = {};
  for (const item of combined) nextOps[item.key] = item.entry;
  return { operations: nextOps, changed };
}
function atomicWrite(file, document) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(document)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function openUnifiedThreadStore({ dir, authorize, write = atomicWrite, maxBytes = DEFAULT_MAX_BYTES }) {
  if (!path.isAbsolute(dir || '') || typeof authorize !== 'function' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) fail('UW_HOST_POLICY_REQUIRED', 'Thread storage needs an absolute private directory and host policy');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.mode & 0o077) fail('UW_UNSAFE_STORE', 'Thread directory must be private');
  const file = path.join(dir, 'transcripts.json');
  const loaded = readPrivate(file, maxBytes);
  let data = loaded ? loaded.data : { schema: SCHEMA, revision: 0, threads: {}, preferences: {}, operations: {} };
  if (data.schema !== SCHEMA || !Number.isSafeInteger(data.revision) || !data.threads || !data.preferences || !data.operations) fail('UW_RECOVERY_REQUIRED', 'Unsupported transcript schema; preserve the file and use recovery');
  const initialBytes = loaded ? loaded.fileBytes : 0;
  if (initialBytes > maxBytes || Buffer.byteLength(JSON.stringify(data), 'utf8') > maxBytes) {
    const healed = clone(data);
    const { operations: compactedOps, changed } = compactAndPruneDraftOperations(healed.operations);
    healed.operations = compactedOps;
    if (Buffer.byteLength(JSON.stringify(healed), 'utf8') > maxBytes) {
      fail('UW_RECOVERY_REQUIRED', 'Transcript store exceeds size limit and requires recovery');
    }
    if (changed || initialBytes > maxBytes) {
      try { write(file, healed); } catch (error) {
        throw Object.assign(new Error('Transcript recovery write failed'), { code: 'UW_RECOVERY_REQUIRED', cause: error });
      }
      data = healed;
    }
  }
  let sealed = false;
  function allowed(spaceId, threadId, action) {
    scopeKey(spaceId, threadId);
    if (authorize({ spaceId, threadId, action }) !== true) fail('UW_FORBIDDEN', 'This conversation is no longer accessible');
    if (sealed) fail('UW_RECOVERY_REQUIRED', 'A previous write could not be confirmed; reopen the store before continuing');
  }
  function mutate({ spaceId, threadId, operationId }, action, payload, fn, receiptTransform) {
    allowed(spaceId, threadId, action);
    if (!identifier(operationId)) fail('UW_INVALID_INPUT', 'A stable operation identifier is required');
    const key = scopeKey(spaceId, operationId), fingerprint = hash([action, threadId, payload]);
    const old = data.operations[key];
    if (old) {
      if (old.fingerprint !== fingerprint) fail('UW_OPERATION_CONFLICT', 'Operation identifier was already used for another request');
      return { ...clone(old.result), duplicate: true };
    }
    const next = clone(data), result = fn(next);
    next.revision++; result.revision = next.revision;
    const storedResult = typeof receiptTransform === 'function' ? receiptTransform(result, next) : result;
    next.operations[key] = { kind: action, fingerprint, result: storedResult, at: Date.now() };
    if (action === 'draft') next.operations = compactAndPruneDraftOperations(next.operations).operations;
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > maxBytes) {
      fail('UW_RECOVERY_REQUIRED', 'Transcript store exceeds maximum size');
    }
    try { write(file, next); } catch (error) {
      // A failure after rename is ambiguous. Do not overwrite newer bytes or
      // retry a prompt. Reopen/read the durable operation receipt first.
      sealed = true;
      throw Object.assign(new Error('Transcript write could not be confirmed'), { code: 'UW_COMMIT_UNCERTAIN', cause: error, operationId });
    }
    data = next;
    return clone(result);
  }
  function read({ spaceId, threadId }) {
    allowed(spaceId, threadId, 'read');
    const value = data.threads[scopeKey(spaceId, threadId)];
    return value ? clone(value) : { spaceId, threadId, revision: 0, messages: [], drafts: {} };
  }
  return {
    file, read,
    // Bounded, backwards reads for local recall. Do not clone an entire thread
    // (or its drafts) for a single match. An edit between pages invalidates the cursor.
    readMessagePage({ spaceId, threadId, before, revision }) {
      allowed(spaceId, threadId, 'read');
      const value = data.threads[scopeKey(spaceId, threadId)];
      const messages = value?.messages || [];
      const end = before ?? messages.length;
      if (!Number.isSafeInteger(end) || end < 0 || end > messages.length ||
          (revision !== undefined && revision !== (value?.revision ?? 0))) {
        fail('UW_SCOPE_CHANGED', 'Conversation changed during recall');
      }
      let start = end, size = 0;
      while (start > 0 && end - start < 64 && size < 128 * 1024) {
        size += messages[--start].text.length;
      }
      return { revision: value?.revision ?? 0, before: start, messages: clone(messages.slice(start, end)) };
    },
    append(input) {
      const messages = input.messages;
      if (!Array.isArray(messages) || !messages.length || messages.length > 50) fail('UW_INVALID_INPUT', 'Invalid message batch');
      for (const message of messages) if (!identifier(message?.id) || !['user', 'bot', 'system'].includes(message.role) || typeof message.text !== 'string' || message.text.length > 1024 * 1024 || !Number.isFinite(message.ts)) fail('UW_INVALID_INPUT', 'Invalid transcript message');
      return mutate(input, 'append', messages, next => {
        const key = scopeKey(input.spaceId, input.threadId);
        const thread = next.threads[key] ||= { spaceId: input.spaceId, threadId: input.threadId, revision: 0, messages: [], drafts: {} };
        const existing = new Map(thread.messages.map(message => [message.id, message]));
        for (const message of messages) {
          const prior = existing.get(message.id);
          if (prior && hash(prior) !== hash(message)) fail('UW_MESSAGE_CONFLICT', 'Message identity already exists with different content');
          if (!prior) { thread.messages.push(clone(message)); existing.set(message.id, message); }
        }
        thread.revision++;
        return { ok: true, messageIds: messages.map(message => message.id), threadRevision: thread.revision };
      });
    },
    saveDraft(input) {
      const { composerKind = 'text', draft, draftRevision } = input;
      if (!['text', 'task'].includes(composerKind) || typeof draft?.text !== 'string' || draft.text.length > 1024 * 1024) fail('UW_INVALID_INPUT', 'Invalid draft');
      const hasRevision = draftRevision !== undefined;
      if (hasRevision && (!Number.isSafeInteger(draftRevision) || draftRevision < 0)) fail('UW_INVALID_INPUT', 'Invalid draft revision');
      const saved = { text: draft.text, selectionStart: Math.max(0, Math.min(draft.text.length, Number(draft.selectionStart) || 0)), selectionEnd: Math.max(0, Math.min(draft.text.length, Number(draft.selectionEnd) || 0)), scrollTop: Math.max(0, Number(draft.scrollTop) || 0) };
      return mutate(input, 'draft', [composerKind, saved, hasRevision ? draftRevision : null], next => {
        const key = scopeKey(input.spaceId, input.threadId);
        const thread = next.threads[key] ||= { spaceId: input.spaceId, threadId: input.threadId, revision: 0, messages: [], drafts: {} };
        thread.draftRevisions ||= {};
        const existingRevision = Number.isSafeInteger(thread.draftRevisions[composerKind]) ? thread.draftRevisions[composerKind] : -1;
        if (hasRevision && draftRevision < existingRevision) {
          return { ok: true, draft: thread.drafts[composerKind] || saved, stale: true, draftRevision: existingRevision };
        }
        thread.drafts[composerKind] = saved;
        if (hasRevision) thread.draftRevisions[composerKind] = draftRevision;
        thread.revision++;
        return { ok: true, draft: saved, ...(hasRevision ? { draftRevision } : {}) };
      }, (_result, next) => ({
        ok: true,
        composerKind,
        length: saved.text.length,
        textSha256: sha256Text(saved.text),
        revision: next.revision
      }));
    },
    preferences({ spaceId }) { allowed(spaceId, '', 'read'); return clone({ navigationView: 'bots', experimentalMainPerspective: 'bots', experimentalCollapsedSections: {}, expanded: [], selectedRootId: null, queries: {}, codexHistoryEnabled: false, agentHistoryEnabled: false, pinnedProjectIds: [], ...data.preferences[scopeKey(spaceId)] }); },
    setProjectPin(input) {
      if (!identifier(input.projectId) || typeof input.pinned !== 'boolean') fail('UW_INVALID_INPUT', 'Invalid project pin');
      return mutate({ ...input, threadId: '' }, 'project-pin', [input.projectId, input.pinned], next => {
        const key = scopeKey(input.spaceId), previous = next.preferences[key] || {};
        const ids = new Set(previous.pinnedProjectIds || []);
        if (input.pinned) ids.add(input.projectId); else ids.delete(input.projectId);
        if (ids.size > 500) fail('UW_INVALID_INPUT', 'Too many pinned projects');
        next.preferences[key] = { ...previous, pinnedProjectIds: [...ids] };
        return { ok: true, projectId: input.projectId, pinned: input.pinned };
      });
    },
    savePreferences(input) {
      const patch = input.patch;
      const booleanPreferences = ['codexHistoryEnabled', 'agentHistoryEnabled', 'showNativeHistoryInSessionList', 'firstStartComplete'];
      const allowed = ['navigationView', 'experimentalMainPerspective', 'experimentalCollapsedSections', 'expanded', 'selectedRootId', 'queries', ...booleanPreferences];
      const perspectiveViews = ['bots', 'projects', 'files'];
      const sectionViews = ['bots', 'tasks', 'files'];
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !allowed.includes(key)) ||
          patch.navigationView !== undefined && !perspectiveViews.includes(patch.navigationView) ||
          patch.experimentalMainPerspective !== undefined && !perspectiveViews.includes(patch.experimentalMainPerspective) ||
          booleanPreferences.some(key => Object.hasOwn(patch, key) && typeof patch[key] !== 'boolean') ||
          patch.experimentalCollapsedSections !== undefined && (
            !patch.experimentalCollapsedSections || typeof patch.experimentalCollapsedSections !== 'object' ||
            Array.isArray(patch.experimentalCollapsedSections) ||
            Object.keys(patch.experimentalCollapsedSections).some(key => !sectionViews.includes(key) || typeof patch.experimentalCollapsedSections[key] !== 'boolean')
          ) ||
          JSON.stringify(patch).length > 32768) fail('UW_INVALID_INPUT', 'Invalid navigation preference');
      return mutate({ ...input, threadId: '' }, 'preferences', patch, next => {
        const key = scopeKey(input.spaceId);
        const previous = { navigationView: 'bots', experimentalMainPerspective: 'bots', experimentalCollapsedSections: {}, expanded: [], selectedRootId: null, queries: {}, codexHistoryEnabled: false, agentHistoryEnabled: false, ...next.preferences[key] };
        const update = clone(patch);
        // Each disclosure control submits one complete category map. Keep the
        // other categories, while allowing an explicit empty map to clear one.
        if (update.expanded && typeof update.expanded === 'object' && !Array.isArray(update.expanded)) {
          const expanded = previous.expanded && typeof previous.expanded === 'object' && !Array.isArray(previous.expanded) ? previous.expanded : {};
          update.expanded = { ...expanded, ...update.expanded };
        }
        next.preferences[key] = { ...previous, ...update };
        return { ok: true, preferences: next.preferences[key] };
      });
    },
    snapshot() { return clone(data); },
    get revision() { return data.revision; }
  };
}
module.exports = { openUnifiedThreadStore, SCHEMA, atomicWrite };
