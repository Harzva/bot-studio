'use strict';

// Bot-private memory remains inside bots.json. Reuse the organizational core's
// record CAS, immutable IDs, tombstones and provenance, without a second store.
const crypto = require('crypto');
const { validBotId } = require('./persistence');
const { normalizeMemoryState, applyMemoryCommand, getMemory, LIMITS } = require('./scoped-memory-core');
const { addDeletionFences, validateOutputFences, guardMemoryOutput } = require('./memory-output-guard');
const transitions = new WeakMap();
const copy = value => JSON.parse(JSON.stringify(value));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function digest(memory) {
  // Reject executable/accessor mutations before serialization can invoke them.
  const seen = new Set();
  function data(value) {
    if (value === null || ['string', 'boolean', 'number'].includes(typeof value)) return;
    if (!value || typeof value !== 'object' || seen.has(value)) throw new Error('Invalid transition data.');
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new Error('Invalid transition prototype.');
    seen.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(descriptors);
    if (array && keys.length !== value.length + 1) throw new Error('Invalid transition array.');
    for (const key of keys) {
      if (array && key === 'length') continue;
      const descriptor = descriptors[key];
      if (typeof key !== 'string' || !Object.hasOwn(descriptor, 'value')) throw new Error('Invalid transition property.');
      data(descriptor.value);
    }
    seen.delete(value);
  }
  data(memory);
  return crypto.createHash('sha256').update(JSON.stringify(memory)).digest('hex');
}
function assertTransition(memory, botId) {
  const transition = memory && transitions.get(memory);
  if (!transition) return null;
  let actual;
  try { actual = digest(memory); } catch (_) { fail('INVALID_MEMORY_TRANSITION', 'Memory transition was changed before persistence.'); }
  if (transition.botId !== botId) fail('INVALID_MEMORY', 'Memory belongs to another Bot.');
  if (transition.digest !== actual) fail('INVALID_MEMORY_TRANSITION', 'Memory transition was changed before persistence.');
  return transition;
}
function bindTransition(memory, botId, base) {
  transitions.set(memory, { botId, base, digest: digest(memory) });
  return memory;
}
function context(botId) {
  if (!validBotId(botId)) fail('INVALID_MEMORY', 'Invalid memory Bot.');
  return { organization: { primaryBotId: botId, botIds: [botId], spaces: [] },
    scope: { botId, primaryBotId: botId, orgSpaceId: null, conversationId: 'personal-memory', mode: 'private', audienceBotIds: [botId] } };
}
function command(state, botId, req) {
  const ctx = context(botId);
  return applyMemoryCommand(state, req, ctx.scope, ctx.organization);
}
function stamp(state) { return Math.max(Date.now(), ...state.records.map(item => item.updatedAt)); }
function legacyId(botId, section, index, part) {
  return 'pm_' + crypto.createHash('sha256').update(JSON.stringify([botId, section, index, part])).digest('hex').slice(0, 32);
}
function insert(data, botId, text, layout, ids) {
  if (typeof text !== 'string' || text.includes('\0')) fail('INVALID_MEMORY', 'Memory text must be a string without NUL.');
  // Legacy whitespace-only content is kept verbatim in the layout. Core records
  // intentionally require meaningful text; this also avoids silent truncation.
  const pieces = [];
  for (let start = 0; start < text.length; start += LIMITS.text) pieces.push(text.slice(start, start + LIMITS.text));
  if (!pieces.length) pieces.push('');
  pieces.forEach((piece, index) => {
    const id = ids ? ids(index) : 'pm_' + crypto.randomBytes(16).toString('hex');
    if (piece.trim()) {
      data.state = command(data.state, botId, { type: 'remember', record: { id, kind: 'bot', text: piece, sourceRefs: layout.sourceRefs || [] }, now: 0 });
      data.layout.push({ ...layout, id, separator: index ? '' : (layout.separator || '') });
    } else data.layout.push({ ...layout, id, literal: piece, separator: index ? '' : (layout.separator || '') });
  });
}
function migrate(memory, botId) {
  const data = { schema: 1, revision: 0, state: { records: [] }, layout: [] };
  const profile = typeof memory?.profile === 'string' ? memory.profile : '';
  if (profile.length) insert(data, botId, profile, { section: 'profile', separator: '' }, part => legacyId(botId, 'profile', 0, part));
  (Array.isArray(memory?.journal) ? memory.journal : []).forEach((entry, index) => {
    const meta = entry && typeof entry === 'object' ? copy(entry) : { text: String(entry ?? '') };
    const text = typeof meta.text === 'string' ? meta.text : String(meta.text ?? '');
    delete meta.text;
    insert(data, botId, text, { section: 'journal', entry: 'legacy_' + index, meta, separator: '' }, part => legacyId(botId, 'journal', index, part));
  });
  return data;
}
function canonical(memory, botId) {
  context(botId);
  assertTransition(memory, botId);
  if (!memory || !Object.hasOwn(memory, '_personal')) return migrate(memory, botId);
  const raw = memory._personal;
  if (!raw || raw.schema !== 1 || !Number.isSafeInteger(raw.revision) || raw.revision < 0 || !Array.isArray(raw.layout)) {
    fail('INVALID_MEMORY', 'Invalid native personal memory metadata.');
  }
  const state = normalizeMemoryState(raw.state, context(botId).organization);
  const byId = new Map(state.records.map(item => [item.id, item]));
  const seen = new Set();
  const layout = raw.layout.map(item => {
    if (!item || !validBotId(item.id) || seen.has(item.id) || !['profile', 'journal'].includes(item.section) ||
        typeof item.separator !== 'string' || !['', '\n'].includes(item.separator) ||
        (Object.hasOwn(item, 'literal') ? typeof item.literal !== 'string' || !!item.literal.trim() || byId.has(item.id) : !byId.has(item.id)) ||
        (item.section === 'journal' && (typeof item.entry !== 'string' || !item.meta || typeof item.meta !== 'object' || Array.isArray(item.meta)))) {
      fail('INVALID_MEMORY', 'Invalid personal memory layout.');
    }
    seen.add(item.id); return copy(item);
  });
  if (state.records.some(item => !seen.has(item.id))) fail('INVALID_MEMORY', 'Memory record has no projection.');
  const outputGuard = validateOutputFences(raw.outputGuard, state.records, botId);
  return { schema: 1, revision: raw.revision, state, layout, ...(outputGuard ? { outputGuard } : {}) };
}
function project(data, botId) {
  const ctx = context(botId), byId = new Map(data.state.records.map(item => [item.id, item]));
  let profile = ''; const journal = [], entries = new Map();
  for (const slot of data.layout) {
    const item = byId.get(slot.id);
    const visible = item && getMemory(data.state, ctx.scope, ctx.organization, item.id);
    if (item && !visible) continue;
    const text = item ? item.text : slot.literal;
    if (slot.section === 'profile') profile += (profile ? slot.separator : '') + text;
    else {
      let entry = entries.get(slot.entry);
      if (!entry) { entry = { ...copy(slot.meta), text: '' }; entries.set(slot.entry, entry); journal.push(entry); }
      entry.text += (entry.text ? slot.separator : '') + text;
    }
  }
  return { profile, journal };
}
function materialize(data, botId) { return { ...project(data, botId), _personal: data }; }
function normalizePersonalMemory(memory, botId) { return materialize(canonical(memory, botId), botId); }
function readPersonalMemory(memory, botId, query) {
  const data = canonical(memory, botId), ctx = context(botId);
  const slots = new Map(data.layout.map(slot => [slot.id, slot]));
  const records = data.state.records.map(item => {
    const visible = getMemory(data.state, ctx.scope, ctx.organization, item.id);
    return { id: item.id, text: visible ? item.text : '', version: item.version, deleted: item.deleted,
      section: slots.get(item.id).section, sourceRefs: copy(item.sourceRefs),
      ...(!item.deleted && !visible ? { staleSource: true } : {}) };
  });
  const total = records.length;
  if (query === undefined) return { ...project(data, botId), revision: data.revision, records,
    offset: 0, limit: total, total, nextOffset: null, hasMore: false };
  if (!query || Object.getPrototypeOf(query) !== Object.prototype || Reflect.ownKeys(query).some(key =>
    !['offset', 'limit', 'recordId'].includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(query, key), 'value'))) {
    fail('INVALID_QUERY', 'Invalid personal memory query.');
  }
  if (Object.hasOwn(query, 'recordId')) {
    if (Object.hasOwn(query, 'offset') || Object.hasOwn(query, 'limit') || !validBotId(query.recordId)) fail('INVALID_QUERY', 'recordId cannot be combined with pagination.');
    const index = records.findIndex(item => item.id === query.recordId);
    return { revision: data.revision, records: index < 0 ? [] : [records[index]], recordId: query.recordId,
      notFound: index < 0, offset: Math.max(index, 0), limit: 1, total, nextOffset: null, hasMore: false, projectionOmitted: true };
  }
  const offset = query.offset === undefined ? 0 : query.offset, limit = query.limit === undefined ? 20 : query.limit;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20) fail('INVALID_QUERY', 'Use a nonnegative offset and limit 1–20.');
  const page = records.slice(offset, offset + limit), nextOffset = offset + page.length < total ? offset + page.length : null;
  return { revision: data.revision, records: page, offset, limit, total, nextOffset, hasMore: nextOffset !== null, projectionOmitted: true };
}
function changedMemory(base, data, botId, previousMemory) {
  if (base.revision === Number.MAX_SAFE_INTEGER) fail('VERSION_LIMIT', 'Personal memory revision limit reached.');
  addDeletionFences(base, data, botId);
  data.revision = base.revision + 1;
  const memory = materialize(data, botId);
  const inherited = assertTransition(previousMemory, botId);
  return bindTransition(memory, botId, inherited ? inherited.base : JSON.stringify(base));
}
function applyCommand(memory, botId, req = {}, rendererSnapshot = false) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) fail('INVALID_COMMAND', 'Invalid personal memory command.');
  const allowed = ['operation', 'expectedRevision', 'recordId', 'expectedVersion', 'text', 'section', 'sourceRefs', 'profile', 'journal'];
  if (Reflect.ownKeys(req).some(key => !allowed.includes(key))) fail('INVALID_COMMAND', 'Unsupported personal memory command field.');
  const base = canonical(memory, botId), data = copy(base);
  const expected = req.expectedRevision === undefined && base.revision === 0 ? 0 : req.expectedRevision;
  if (!Number.isSafeInteger(expected) || expected !== base.revision) fail('STALE_REVISION', 'Memory changed; read memory before writing and supply expectedRevision.');
  const native = req.operation !== undefined;
  if (native) {
    if (req.profile !== undefined || req.journal !== undefined) fail('INVALID_COMMAND', 'Do not mix record operations and legacy projections.');
    if (!['remember', 'revise', 'remove'].includes(req.operation)) fail('INVALID_COMMAND', 'Unknown memory operation.');
    let cmd;
    if (req.operation === 'remember') {
      if (req.recordId !== undefined || req.expectedVersion !== undefined) fail('INVALID_COMMAND', 'New memory IDs and versions are assigned by the host.');
      if (req.section !== undefined && !['profile', 'journal'].includes(req.section)) fail('INVALID_COMMAND', 'Invalid memory section.');
      const id = 'pm_' + crypto.randomBytes(16).toString('hex');
      cmd = { type: 'remember', record: { id, kind: 'bot', text: req.text, sourceRefs: req.sourceRefs === undefined ? [] : req.sourceRefs }, now: stamp(data.state) };
      data.state = command(data.state, botId, cmd);
      data.layout.push({ id, section: req.section || 'profile', separator: '\n',
        ...(req.section === 'journal' ? { entry: id, meta: { ts: Date.now() } } : {}) });
    } else {
      if (req.section !== undefined || req.sourceRefs !== undefined || (req.operation === 'remove' && req.text !== undefined)) fail('INVALID_COMMAND', 'Unsupported revision fields.');
      cmd = { type: req.operation, id: req.recordId, expectedVersion: req.expectedVersion, now: stamp(data.state),
        ...(req.operation === 'revise' ? { text: req.text } : {}) };
      data.state = command(data.state, botId, cmd);
      if (req.operation === 'remove') {
        const slot = data.layout.find(slot => slot.id === req.recordId);
        if (slot) delete slot.retired;
      }
    }
  } else {
    if (['recordId', 'expectedVersion', 'text', 'section', 'sourceRefs'].some(key => req[key] !== undefined)) fail('INVALID_COMMAND', 'Record fields require operation.');
    if (req.profile === undefined && req.journal === undefined) fail('INVALID_COMMAND', 'No memory change supplied.');
    if (req.profile !== undefined) {
      if (typeof req.profile !== 'string' || req.profile.length > 12000 || req.profile.includes('\0')) fail('INVALID_MEMORY', 'Profile must be at most 12000 characters.');
      const prior = project(base, botId).profile;
      if (req.profile !== prior) {
        if (!rendererSnapshot && base.state.records.some(item => item.deleted && base.layout.some(slot => slot.id === item.id && slot.section === 'profile' && slot.retired !== true))) fail('MEMORY_REPLACE_BLOCKED', 'Memory contains deletion fences. Use record operations after reading current memory.');
        data.layout = data.layout.filter(slot => slot.section !== 'profile' || !Object.hasOwn(slot, 'literal'));
        const profileContext = context(botId);
        const slots = data.layout.filter(slot => slot.section === 'profile' && data.state.records.some(item =>
          item.id === slot.id && !item.deleted && getMemory(data.state, profileContext.scope, profileContext.organization, item.id)));
        const parts = []; for (let start = 0; start < req.profile.length; start += LIMITS.text) parts.push(req.profile.slice(start, start + LIMITS.text));
        const meaningful = parts.some(text => text.trim());
        for (let i = 0; i < Math.max(parts.length, slots.length); i++) {
          const slot = slots[i], text = parts[i];
          const record = slot && data.state.records.find(item => item.id === slot.id);
          if (record) {
            slot.separator = '';
            data.state = command(data.state, botId, { type: text?.trim() ? 'revise' : 'remove', id: record.id,
              expectedVersion: record.version, ...(text?.trim() ? { text } : {}), now: stamp(data.state) });
            if (!text?.trim()) slot.retired = meaningful;
            if (text !== undefined && !text.trim()) insert(data, botId, text, { section: 'profile', separator: '' });
          } else if (text !== undefined) insert(data, botId, text, { section: 'profile', separator: '' });
        }
      }
    }
    if (req.journal !== undefined) {
      if (typeof req.journal !== 'string' || !req.journal.trim() || req.journal.length > 2000 || req.journal.includes('\0')) fail('INVALID_MEMORY', 'Journal entry must contain 1–2000 characters.');
      insert(data, botId, req.journal, { section: 'journal', entry: 'entry_' + crypto.randomBytes(16).toString('hex'), meta: { ts: Date.now() }, separator: '' });
    }
  }
  return changedMemory(base, data, botId, memory);
}
function applyPersonalMemory(memory, botId, req) { return applyCommand(memory, botId, req); }
// Host task-result append: preserve metadata and convert it through the same
// canonical transition rather than mutating the compatibility projection.
function appendPersonalJournal(memory, botId, entry, expectedRevision) {
  const base = canonical(memory, botId);
  if (expectedRevision !== undefined && expectedRevision !== base.revision) fail('STALE_REVISION', 'Memory changed before journal append.');
  if (entry?.taskId && base.layout.some(slot => slot.section === 'journal' && slot.meta?.taskId === entry.taskId)) return memory?._personal ? memory : normalizePersonalMemory(memory, botId);
  const data = copy(base), meta = copy(entry);
  const text = meta.text; delete meta.text;
  insert(data, botId, text, { section: 'journal', entry: 'entry_' + crypto.randomBytes(16).toString('hex'), meta, separator: '' });
  return changedMemory(base, data, botId, memory);
}
function journalKey(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.text !== 'string') fail('INVALID_MEMORY', 'Journal entries require text.');
  if (typeof entry.taskId === 'string' && entry.taskId) return 'task:' + entry.taskId;
  if (typeof entry.id === 'string' && entry.id) return 'id:' + entry.id;
  if (typeof entry.ts === 'number' || typeof entry.ts === 'string') return 'ts:' + entry.ts;
  const meta = { ...entry }; delete meta.text; return 'meta:' + JSON.stringify(meta);
}
function editJournal(memory, botId, incoming) {
  const base = canonical(memory, botId), data = copy(base), view = project(base, botId);
  if (equal(view.journal, incoming)) return memory;
  const oldByKey = new Map(), nextByKey = new Map();
  const entries = [...new Set(base.layout.filter(slot => slot.section === 'journal').map(slot => slot.entry))];
  for (const entryId of entries) {
    const entry = project({ ...base, layout: base.layout.filter(slot => slot.section === 'journal' && slot.entry === entryId) }, botId).journal[0];
    if (!entry) continue;
    const key = journalKey(entry);
    if (oldByKey.has(key)) fail('AMBIGUOUS_MEMORY_EDIT', 'Journal entries share an identity. Use memory record IDs to edit or delete them.');
    oldByKey.set(key, { entry, entryId });
  }
  for (const entry of incoming) {
    const key = journalKey(entry);
    if (nextByKey.has(key)) fail('AMBIGUOUS_MEMORY_EDIT', 'Journal entries share an identity. Use memory record IDs to edit or delete them.');
    nextByKey.set(key, entry);
  }
  for (const [key, old] of oldByKey) {
    const next = nextByKey.get(key);
    const slots = data.layout.filter(slot => slot.section === 'journal' && slot.entry === old.entryId);
    if (next && equal(old.entry, next)) continue;
    const parts = []; if (next) for (let start = 0; start < next.text.length; start += LIMITS.text) parts.push(next.text.slice(start, start + LIMITS.text));
    const meta = next && copy(next); if (meta) delete meta.text;
    const recordSlots = slots.filter(slot => !Object.hasOwn(slot, 'literal') && data.state.records.some(item => item.id === slot.id && !item.deleted));
    data.layout = data.layout.filter(slot => !(slots.includes(slot) && Object.hasOwn(slot, 'literal')));
    for (let index = 0; index < Math.max(recordSlots.length, parts.length); index++) {
      const slot = recordSlots[index], text = parts[index];
      const item = slot && data.state.records.find(record => record.id === slot.id);
      if (item) {
        data.state = command(data.state, botId, { type: text?.trim() ? 'revise' : 'remove', id: item.id,
          expectedVersion: item.version, ...(text?.trim() ? { text } : {}), now: stamp(data.state) });
        if (next) slot.meta = meta;
      }
      if ((!item || !text?.trim()) && text !== undefined) insert(data, botId, text, { section: 'journal', entry: old.entryId, meta, separator: '' });
    }
    if (next && !parts.length) insert(data, botId, '', { section: 'journal', entry: old.entryId, meta, separator: '' });
  }
  for (const [key, entry] of nextByKey) {
    if (oldByKey.has(key)) continue;
    // A late task projection cannot revive the same task after its removal.
    if (entry.taskId && base.layout.some(slot => slot.meta?.taskId === entry.taskId)) fail('MEMORY_DELETED', 'This task journal has already been removed.');
    const meta = copy(entry); delete meta.text;
    insert(data, botId, entry.text, { section: 'journal', entry: 'entry_' + crypto.randomBytes(16).toString('hex'), meta, separator: '' });
  }
  // Keep the visible incoming order, with immutable deleted slots retained.
  const order = new Map([...nextByKey.keys()].map((key, index) => [key, index]));
  const sortedSlots = data.layout.filter(slot => slot.section === 'journal').map((slot, index) => ({ slot, index })).sort((a, b) => {
    const ka = journalKey({ ...a.slot.meta, text: '' }), kb = journalKey({ ...b.slot.meta, text: '' });
    return (order.get(ka) ?? Number.MAX_SAFE_INTEGER) - (order.get(kb) ?? Number.MAX_SAFE_INTEGER) || a.index - b.index;
  }).map(item => item.slot);
  let journalIndex = 0;
  data.layout = data.layout.map(slot => slot.section === 'journal' ? sortedSlots[journalIndex++] : slot);
  return changedMemory(base, data, botId, memory);
}
function mergePersonalMemory(incoming, current, botId) {
  if (!incoming && !current) return undefined;
  if (!incoming?._personal && !current?._personal && equal(incoming, current)) return incoming && copy(incoming);
  const base = canonical(current, botId);
  const transition = assertTransition(incoming, botId);
  if (transition && transition.base === JSON.stringify(base)) { canonical(incoming, botId); return incoming; }
  // Native metadata is host-owned. A snapshot may only edit projections of
  // exactly the state it read; it cannot author tombstones/versions/records.
  if (incoming?._personal && !equal(incoming._personal, base)) return materialize(base, botId);
  if (!incoming?._personal && base.revision !== 0) return materialize(base, botId);
  let next = materialize(base, botId);
  const view = project(base, botId);
  if (typeof incoming?.profile === 'string' && incoming.profile !== view.profile) {
    next = applyCommand(next, botId, { profile: incoming.profile, expectedRevision: base.revision }, !!incoming?._personal && !!current?._personal);
  }
  if (Array.isArray(incoming?.journal)) {
    let journal = incoming.journal;
    // Before the first native revision, legacy renderers have no CAS token.
    // Preserve main-owned task results they never saw; native snapshots can
    // deliberately edit/remove these entries using their current revision.
    if (!incoming?._personal && !current?._personal) {
      journal = journal.slice();
      for (const entry of view.journal.filter(entry => entry.taskId)) {
        if (!journal.some(nextEntry => nextEntry.taskId === entry.taskId)) journal.push(entry);
      }
    }
    next = editJournal(next, botId, journal);
  }
  if (!equal(next._personal, base)) bindTransition(next, botId, JSON.stringify(base));
  return next;
}
function preparePersonalMemoryForSave(incoming, current, botId) {
  const transition = assertTransition(incoming, botId);
  if (transition) canonical(incoming, botId);
  if (!current) {
    if (transition && transition.botId === botId) return normalizePersonalMemory(incoming, botId);
    // New Bot snapshots cannot import host metadata. Their profile/journal are
    // legacy user content, including any opaque JSON the model happened to use.
    return incoming ? { profile: typeof incoming.profile === 'string' ? incoming.profile : '', journal: Array.isArray(incoming.journal) ? copy(incoming.journal) : [] } : undefined;
  }
  if (incoming?._personal && equal(incoming._personal, canonical(current, botId))) return mergePersonalMemory(incoming, current, botId);
  if (transition && (transition.botId !== botId || transition.base !== JSON.stringify(canonical(current, botId)))) fail('STALE_REVISION', 'Memory changed before persistence; reload before retrying.');
  return mergePersonalMemory(incoming, current, botId);
}
function clearPersonalMemory(memory, botId, kind, expectedRevision) {
  if (!['profile', 'journal'].includes(kind)) fail('INVALID_COMMAND', 'Invalid memory section.');
  const base = canonical(memory, botId);
  if (expectedRevision !== undefined && expectedRevision !== base.revision) fail('STALE_REVISION', 'Memory changed before clearing.');
  const data = copy(base), ids = new Set(data.layout.filter(slot => slot.section === kind).map(slot => slot.id));
  for (const item of data.state.records.filter(item => ids.has(item.id) && !item.deleted)) {
    data.state = command(data.state, botId, { type: 'remove', id: item.id, expectedVersion: item.version, now: stamp(data.state) });
  }
  data.layout = data.layout.filter(slot => slot.section !== kind || !Object.hasOwn(slot, 'literal'));
  if (kind === 'profile') data.layout.filter(slot => slot.section === kind).forEach(slot => { delete slot.retired; });
  return changedMemory(base, data, botId, memory);
}
function personalMemoryRevision(memory, botId) { return canonical(memory, botId).revision; }
function protectPersonalMemoryOutput(memory, botId, text) { return guardMemoryOutput(canonical(memory, botId), botId, text); }
function isCanonicalPersonalMemory(memory) { return !!memory && !!memory._personal && memory._personal.schema === 1; }
function acknowledgePersonalMemoryCommit(memory) { if (memory && typeof memory === 'object') transitions.delete(memory); }
module.exports = { acknowledgePersonalMemoryCommit, clearPersonalMemory, personalMemoryRevision, protectPersonalMemoryOutput, isCanonicalPersonalMemory, readPersonalMemory, applyPersonalMemory, normalizePersonalMemory, appendPersonalJournal,
  mergePersonalMemory, preparePersonalMemoryForSave };
