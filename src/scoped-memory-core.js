'use strict';

const { validBotId } = require('./persistence');
const { normalizeOrganization } = require('./organization-scopes');

const LIMITS = Object.freeze({ records: 1000, text: 8000, sources: 8, depth: 32, query: 1024, results: 100 });
const RECORD_KEYS = ['id', 'kind', 'ownerBotId', 'orgSpaceId', 'text', 'readerBotIds', 'writerBotIds',
  'allowedOrgSpaceIds', 'version', 'deleted', 'sourceRefs', 'createdAt', 'updatedAt'];
const INPUT_KEYS = RECORD_KEYS.filter(key => !['version', 'deleted', 'createdAt', 'updatedAt'].includes(key));

function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function object(value, keys, label) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !keys.includes(key) ||
        !Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
    fail('INVALID_MEMORY', 'Invalid ' + label + '.');
  }
  return value;
}
function id(value, label) {
  if (!validBotId(value)) fail('INVALID_MEMORY', 'Invalid ' + label + '.');
  return value;
}
function integer(value, label, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) fail('INVALID_MEMORY', 'Invalid ' + label + '.');
  return value;
}
function arrayData(value, max, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) {
    fail('INVALID_MEMORY', 'Invalid ' + label + '.');
  }
  const result = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      fail('INVALID_MEMORY', label + ' must contain only dense data values.');
    }
    result.push(descriptor.value);
  }
  return result;
}
function ids(value, known, label, max = 500) {
  const values = arrayData(value, max, label);
  if (new Set(values).size !== values.length) fail('INVALID_MEMORY', 'Duplicate ' + label + '.');
  return values.map(value => {
    id(value, label);
    if (!known.has(value)) fail('INVALID_MEMORY', 'Unknown ' + label + '.');
    return value;
  }).sort();
}
function environment(input) {
  const organization = normalizeOrganization(input);
  return { organization, bots: new Set(organization.botIds),
    spaces: new Map(organization.spaces.map(space => [space.id, space])) };
}
function sources(value) {
  const values = arrayData(value, LIMITS.sources, 'source references');
  const seen = new Set();
  return values.map(ref => {
    object(ref, ['id', 'version'], 'source reference');
    const result = { id: id(ref.id, 'source id'), version: integer(ref.version, 'source version', 1) };
    if (seen.has(result.id)) fail('INVALID_MEMORY', 'Duplicate source reference.');
    seen.add(result.id);
    return result;
  });
}
function record(input, env) {
  object(input, RECORD_KEYS, 'memory record');
  for (const key of RECORD_KEYS) if (!Object.prototype.hasOwnProperty.call(input, key)) {
    fail('INVALID_MEMORY', 'Missing memory field: ' + key);
  }
  if (!['bot', 'bot-space', 'space', 'shared'].includes(input.kind)) fail('INVALID_MEMORY', 'Unknown memory kind.');
  const owner = id(input.ownerBotId, 'memory owner');
  if (!env.bots.has(owner)) fail('INVALID_MEMORY', 'Unknown memory owner.');
  if (typeof input.deleted !== 'boolean') fail('INVALID_MEMORY', 'Invalid deletion state.');
  if (typeof input.text !== 'string' || input.text.length > LIMITS.text || input.text.includes('\0') ||
      (!input.deleted && !input.text.trim()) || (input.deleted && input.text !== '')) {
    fail('INVALID_MEMORY', 'Invalid memory text.');
  }
  const result = { id: id(input.id, 'memory id'), kind: input.kind, ownerBotId: owner,
    orgSpaceId: input.orgSpaceId, text: input.text,
    readerBotIds: ids(input.readerBotIds, env.bots, 'memory reader'),
    writerBotIds: ids(input.writerBotIds, env.bots, 'memory writer'),
    allowedOrgSpaceIds: input.allowedOrgSpaceIds,
    version: integer(input.version, 'memory version', 1), deleted: input.deleted,
    sourceRefs: sources(input.sourceRefs), createdAt: integer(input.createdAt, 'creation time'),
    updatedAt: integer(input.updatedAt, 'update time') };
  if (result.updatedAt < result.createdAt || result.writerBotIds.some(bot => !result.readerBotIds.includes(bot))) {
    fail('INVALID_MEMORY', 'Invalid memory revision or write permissions.');
  }
  if (result.kind === 'bot' || result.kind === 'shared') {
    if (result.orgSpaceId !== null) fail('INVALID_MEMORY', 'This memory kind does not have a single owning space.');
  } else if (!env.spaces.has(id(result.orgSpaceId, 'memory space'))) {
    fail('INVALID_MEMORY', 'Unknown memory space.');
  }
  if (result.kind === 'shared') {
    if (!result.readerBotIds.length) fail('INVALID_MEMORY', 'Shared memory needs explicit readers.');
    result.allowedOrgSpaceIds = result.allowedOrgSpaceIds === null ? null :
      ids(result.allowedOrgSpaceIds, new Set(env.spaces.keys()), 'allowed memory space');
    if (result.allowedOrgSpaceIds && !result.allowedOrgSpaceIds.length) fail('INVALID_MEMORY', 'Shared scene list cannot be empty.');
  } else {
    if (result.allowedOrgSpaceIds !== null) fail('INVALID_MEMORY', 'Non-shared memory has a fixed scene.');
    if (['bot', 'bot-space'].includes(result.kind) &&
        (result.readerBotIds.length !== 1 || result.readerBotIds[0] !== owner ||
          result.writerBotIds.length !== 1 || result.writerBotIds[0] !== owner)) {
      fail('INVALID_MEMORY', 'Private memory is exclusive to its owner.');
    }
  }
  // Existing grants may mention former members. They remain durable metadata,
  // but current membership is checked at every access, never repaired on load.
  return result;
}
function normalized(input, env) {
  object(input, ['records'], 'memory state');
  const values = arrayData(input.records, LIMITS.records, 'memory collection');
  const result = { records: values.map(item => record(item, env)) };
  const byId = new Map();
  for (const item of result.records) {
    if (byId.has(item.id)) fail('INVALID_MEMORY', 'Duplicate memory id.');
    byId.set(item.id, item);
  }
  const visiting = new Set(), heights = new Map();
  function visit(item) {
    if (heights.has(item.id)) return heights.get(item.id);
    if (visiting.has(item.id)) fail('INVALID_MEMORY', 'Cyclic memory provenance.');
    visiting.add(item.id);
    let height = 0;
    for (const ref of item.sourceRefs) {
      const target = byId.get(ref.id);
      if (!target || ref.version > target.version) fail('INVALID_MEMORY', 'Invalid memory provenance.');
      height = Math.max(height, 1 + visit(target));
    }
    if (height > LIMITS.depth) fail('INVALID_MEMORY', 'Excessively deep memory provenance.');
    visiting.delete(item.id); heights.set(item.id, height);
    return height;
  }
  for (const item of result.records) visit(item);
  return result;
}
function normalizeMemoryState(input, organization) { return normalized(input, environment(organization)); }
function scope(input, env) {
  object(input, ['botId', 'orgSpaceId', 'conversationId', 'mode', 'audienceBotIds', 'primaryBotId'], 'resolved scope');
  if (!env.bots.has(id(input.botId, 'scope Bot')) || input.primaryBotId !== env.organization.primaryBotId ||
      !['private', 'group'].includes(input.mode)) fail('FORBIDDEN', 'Invalid scope identity.');
  if (typeof input.conversationId !== 'string' || input.conversationId.length > 160 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(input.conversationId) ||
      ['__proto__', 'constructor', 'prototype'].includes(input.conversationId)) {
    fail('INVALID_MEMORY', 'Invalid conversation id.');
  }
  const audience = ids(input.audienceBotIds, env.bots, 'scope audience');
  const space = input.orgSpaceId === null ? null : env.spaces.get(id(input.orgSpaceId, 'scope space'));
  if (input.orgSpaceId !== null && (!space || !space.memberBotIds.includes(input.botId))) {
    fail('FORBIDDEN', 'The Bot is not a current member of this space.');
  }
  if (input.mode === 'private') {
    if (audience.length !== 1 || audience[0] !== input.botId ||
        env.organization.spaces.some(space => space.groupConversationId === input.conversationId)) {
      fail('FORBIDDEN', 'Private scope cannot impersonate a group.');
    }
  } else if (!space || input.conversationId !== space.groupConversationId ||
      audience.join(',') !== [...space.memberBotIds].sort().join(',')) {
    fail('FORBIDDEN', 'Group scope must represent its full current audience.');
  }
  return { ...input, audienceBotIds: audience };
}
function permitted(item, current, env, byId, seen = new Set(), depth = 0, memo = new Map()) {
  if (memo.has(item.id)) return memo.get(item.id);
  if (item.deleted || depth > LIMITS.depth || seen.has(item.id)) return false;
  if (['bot', 'bot-space'].includes(item.kind) && current.mode !== 'private') return false;
  if (['bot-space', 'space'].includes(item.kind) && item.orgSpaceId !== current.orgSpaceId) return false;
  if (item.kind === 'shared' && item.allowedOrgSpaceIds !== null && !item.allowedOrgSpaceIds.includes(current.orgSpaceId)) return false;
  if (!current.audienceBotIds.every(bot => item.readerBotIds.includes(bot))) return false;
  // A private owner or grantee that left a space is not authorized merely
  // because an older ACL still contains its identity.
  if (['bot-space', 'space'].includes(item.kind)) {
    const members = env.spaces.get(item.orgSpaceId).memberBotIds;
    if (!current.audienceBotIds.every(bot => members.includes(bot))) return false;
  }
  const next = new Set(seen).add(item.id);
  const allowed = item.sourceRefs.every(ref => {
    const source = byId.get(ref.id);
    return source && source.version === ref.version && permitted(source, current, env, byId, next, depth + 1, memo);
  });
  memo.set(item.id, allowed);
  return allowed;
}
function currentGrant(item, env) {
  if (['bot-space', 'space'].includes(item.kind)) {
    const members = env.spaces.get(item.orgSpaceId).memberBotIds;
    if (!members.includes(item.ownerBotId) || item.readerBotIds.some(bot => !members.includes(bot))) {
      fail('FORBIDDEN', 'New space memory grants must name current members.');
    }
  }
}
function contextualActor(current) { return { ...current, mode: 'private', audienceBotIds: [current.botId] }; }
function ownerCanManage(item, current, env) {
  // Ownership grants ACL/deletion control in the legal scene, not recall. An
  // owner may deliberately be absent from readers and still revoke a grant.
  if (item.ownerBotId !== current.botId) return false;
  if (item.kind === 'bot') return current.mode === 'private';
  if (['bot-space', 'space'].includes(item.kind)) {
    return current.orgSpaceId === item.orgSpaceId && env.spaces.get(item.orgSpaceId).memberBotIds.includes(current.botId);
  }
  return item.allowedOrgSpaceIds === null || item.allowedOrgSpaceIds.includes(current.orgSpaceId);
}
function applyMemoryCommand(input, command, resolvedScope, organization) {
  const env = environment(organization), state = normalized(input, env), current = scope(resolvedScope, env);
  const allowed = {
    remember: ['type', 'record', 'now'], revise: ['type', 'id', 'text', 'expectedVersion', 'now'],
    'set-access': ['type', 'id', 'readerBotIds', 'writerBotIds', 'allowedOrgSpaceIds', 'expectedVersion', 'now'],
    remove: ['type', 'id', 'expectedVersion', 'now']
  };
  object(command, ['type', 'record', 'id', 'text', 'expectedVersion', 'now', 'readerBotIds', 'writerBotIds', 'allowedOrgSpaceIds'], 'memory command');
  if (!command || !Object.prototype.hasOwnProperty.call(allowed, command.type)) fail('INVALID_COMMAND', 'Unknown memory command.');
  object(command, allowed[command.type], 'memory command');
  const now = integer(command.now === undefined ? Date.now() : command.now, 'command time');
  const admin = current.botId === env.organization.primaryBotId;
  const byId = new Map(state.records.map(item => [item.id, item]));
  if (command.type === 'remember') {
    object(command.record, INPUT_KEYS, 'new memory');
    const raw = command.record;
    if (byId.has(raw.id)) fail('MEMORY_EXISTS', 'This memory id has already been used.');
    if (state.records.length === LIMITS.records) fail('MEMORY_LIMIT', 'Memory record limit reached.');
    const owner = raw.ownerBotId === undefined ? current.botId : raw.ownerBotId;
    if (current.botId !== owner && !admin) fail('FORBIDDEN', 'Cannot create memory for another Bot.');
    const kind = raw.kind;
    const spaceId = raw.orgSpaceId === undefined ? (['bot-space', 'space'].includes(kind) ? current.orgSpaceId : null) : raw.orgSpaceId;
    const members = env.spaces.get(spaceId)?.memberBotIds || [];
    const readers = ids(raw.readerBotIds === undefined ? (kind === 'space' ? members : [owner]) : raw.readerBotIds,
      env.bots, 'memory reader');
    const writers = raw.writerBotIds === undefined ? (readers.includes(owner) ? [owner] : []) : raw.writerBotIds;
    const item = record({ ...raw, ownerBotId: owner, orgSpaceId: spaceId, readerBotIds: readers, writerBotIds: writers,
      allowedOrgSpaceIds: raw.allowedOrgSpaceIds === undefined ?
        (kind === 'shared' && current.orgSpaceId !== null ? [current.orgSpaceId] : null) : raw.allowedOrgSpaceIds,
      sourceRefs: raw.sourceRefs === undefined ? [] : raw.sourceRefs, version: 1, deleted: false,
      createdAt: now, updatedAt: now }, env);
    if (kind === 'shared' && raw.readerBotIds === undefined) fail('INVALID_MEMORY', 'Shared memory requires an explicit reader list.');
    currentGrant(item, env);
    if (!admin && ['bot-space', 'space'].includes(kind) && spaceId !== current.orgSpaceId) {
      fail('FORBIDDEN', 'Cannot write into another space.');
    }
    for (const ref of item.sourceRefs) {
      const source = byId.get(ref.id);
      if (!source || source.id === item.id || source.version !== ref.version ||
          !permitted(source, contextualActor(current), env, byId)) {
        fail('FORBIDDEN', 'Memory sources must be current and accessible to the writer.');
      }
    }
    state.records.push(item);
  } else {
    const item = byId.get(id(command.id, 'memory id'));
    if (!item) fail('MEMORY_NOT_FOUND', 'Memory not found.');
    if (integer(command.expectedVersion, 'expected memory version', 1) !== item.version) fail('STALE_VERSION', 'Memory changed; reload before editing.');
    if (item.deleted) fail('MEMORY_DELETED', 'Deleted memory cannot be modified or restored.');
    if (item.version === Number.MAX_SAFE_INTEGER) fail('VERSION_LIMIT', 'Memory version limit reached.');
    if (now < item.updatedAt) fail('INVALID_MEMORY', 'Memory update time cannot move backwards.');
    if (command.type === 'revise') {
      if (!admin && (!item.writerBotIds.includes(current.botId) || !permitted(item, contextualActor(current), env, byId))) {
        fail('FORBIDDEN', 'This Bot cannot edit the memory in this scene.');
      }
      item.text = command.text;
    } else {
      if (!admin && !ownerCanManage(item, current, env)) {
        fail('FORBIDDEN', 'Only the current owner or global primary may manage this memory.');
      }
      if (command.type === 'remove') { item.deleted = true; item.text = ''; }
      else {
        if (!['space', 'shared'].includes(item.kind)) fail('FORBIDDEN', 'Private memory cannot be widened into shared memory.');
        item.readerBotIds = command.readerBotIds;
        item.writerBotIds = command.writerBotIds;
        item.allowedOrgSpaceIds = command.allowedOrgSpaceIds === undefined ? item.allowedOrgSpaceIds : command.allowedOrgSpaceIds;
        const checked = record(item, env);
        currentGrant(checked, env);
        Object.assign(item, checked);
      }
    }
    item.version++;
    item.updatedAt = now;
  }
  return normalized(state, env);
}
function getMemory(input, resolvedScope, organization, memoryId) {
  const env = environment(organization), state = normalized(input, env), current = scope(resolvedScope, env);
  id(memoryId, 'memory id');
  const byId = new Map(state.records.map(item => [item.id, item])), item = byId.get(memoryId);
  return item && permitted(item, current, env, byId) ? item : null;
}
const { isAlgorithmSwitchEnabled } = require('./algorithm-lab');

function queryMemories(input, resolvedScope, organization, options = {}) {
  const env = environment(organization), state = normalized(input, env), current = scope(resolvedScope, env);
  object(options, ['query', 'limit'], 'memory query');
  const query = options.query === undefined ? '' : options.query;
  const limit = options.limit === undefined ? 20 : options.limit;
  if (typeof query !== 'string' || query.length > LIMITS.query || !Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.results) {
    fail('INVALID_QUERY', 'Invalid memory query or result limit.');
  }
  const byId = new Map(state.records.map(item => [item.id, item]));
  // Authorization is deliberately evaluated before examining text relevance.
  const memo = new Map();
  if (!isAlgorithmSwitchEnabled('memoryTrieTopK')) {
    const rawTerms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return state.records.filter(item => permitted(item, current, env, byId, new Set(), 0, memo))
      .filter(item => rawTerms.every(term => item.text.toLocaleLowerCase().includes(term)))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, limit);
  }
  const terms = [...new Set(query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const worse = (a, b) => a.updatedAt !== b.updatedAt ? a.updatedAt < b.updatedAt : a.id.localeCompare(b.id) > 0;
  const heap = [];
  for (const item of state.records) {
    if (!permitted(item, current, env, byId, new Set(), 0, memo)) continue;
    if (terms.length > 0) {
      const lowered = item.text.toLocaleLowerCase();
      if (!terms.every(term => lowered.includes(term))) continue;
    }
    if (heap.length < limit) {
      heap.push(item);
      let idx = heap.length - 1;
      while (idx > 0) {
        const parent = (idx - 1) >>> 1;
        if (!worse(heap[idx], heap[parent])) break;
        [heap[parent], heap[idx]] = [heap[idx], heap[parent]];
        idx = parent;
      }
    } else if (worse(heap[0], item)) {
      heap[0] = item;
      let idx = 0;
      while (true) {
        const left = (idx << 1) + 1, right = left + 1;
        let smallest = idx;
        if (left < heap.length && worse(heap[left], heap[smallest])) smallest = left;
        if (right < heap.length && worse(heap[right], heap[smallest])) smallest = right;
        if (smallest === idx) break;
        [heap[idx], heap[smallest]] = [heap[smallest], heap[idx]];
        idx = smallest;
      }
    }
  }
  return heap.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

module.exports = { normalizeMemoryState, applyMemoryCommand, queryMemories, getMemory, LIMITS };
