'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createScopeResolver } = require('../src/organization-scopes');
const { normalizeMemoryState, applyMemoryCommand, queryMemories, LIMITS } = require('../src/scoped-memory-core');

function organization() {
  return { primaryBotId: 'brain', botIds: ['brain', 'leadA', 'leadB', 'worker', 'verify', 'extra'], spaces: [
    { id: 'engineering', name: '工程', leaderBotId: 'leadA', memberBotIds: ['leadA', 'worker', 'verify'], groupConversationId: 'group:engineering' },
    { id: 'restaurant', name: '餐厅', leaderBotId: 'leadB', memberBotIds: ['leadB', 'worker'], groupConversationId: 'group:restaurant' }
  ] };
}
function fixture() {
  let org = organization(), state = { records: [] }, now = 100;
  const resolver = createScopeResolver(() => org);
  const issue = (botId = 'worker', orgSpaceId = 'engineering', mode = 'private') => resolver.issue({
    botId, orgSpaceId, mode, conversationId: mode === 'group' ? org.spaces.find(s => s.id === orgSpaceId).groupConversationId : `private:${botId}:${orgSpaceId || 'none'}`
  });
  return {
    issue, resolved(handle) { return resolver.resolve(handle); },
    organization() { return org; }, replace(next) { org = next; },
    state() { return structuredClone(state); },
    apply(handle, command) { state = applyMemoryCommand(state, { now: now++, ...command }, resolver.resolve(handle), org); return structuredClone(state); },
    read(handle, options) { return queryMemories(state, resolver.resolve(handle), org, options); }
  };
}
function remember(id, kind, text, extras = {}) { return { type: 'remember', record: { id, kind, text, ...extras } }; }
function code(expected) { return error => error?.code === expected; }
function recordIds(records) { return records.map(item => item.id).sort(); }

test('one Bot retains global identity memory and isolates two private work scenes', () => {
  const f = fixture(), eng = f.issue(), restaurant = f.issue('worker', 'restaurant');
  f.apply(eng, remember('general', 'bot', 'COMMON-PREFERENCE'));
  f.apply(eng, remember('code', 'bot-space', 'ENGINEERING-ONLY'));
  f.apply(restaurant, remember('shift', 'bot-space', 'RESTAURANT-ONLY'));
  assert.deepEqual(recordIds(f.read(eng)), ['code', 'general']);
  assert.deepEqual(recordIds(f.read(restaurant)), ['general', 'shift']);
  assert.deepEqual(f.read(restaurant, { query: 'ENGINEERING-ONLY' }), []);
  assert.deepEqual(f.read(eng, { query: 'RESTAURANT-ONLY' }), []);
});

test('Bot private memories are not visible to another Bot or the full group', () => {
  const f = fixture(), worker = f.issue();
  f.apply(worker, remember('personal', 'bot', 'PRIVATE'));
  f.apply(worker, remember('work-notes', 'bot-space', 'PRIVATE-IN-SPACE'));
  assert.deepEqual(f.read(f.issue('verify')), []);
  assert.deepEqual(f.read(f.issue('worker', 'engineering', 'group')), []);
});

test('space memory uses an explicit membership snapshot and newcomers do not inherit history', () => {
  const f = fixture(), owner = f.issue('leadA');
  f.apply(owner, remember('standards', 'space', 'TEAM-NORM'));
  assert.deepEqual(recordIds(f.read(f.issue('worker', 'engineering', 'group'))), ['standards']);
  const next = f.organization(); next.spaces[0].memberBotIds.push('extra'); f.replace(next);
  assert.deepEqual(f.read(f.issue('extra')), []);
  assert.deepEqual(f.read(f.issue('worker', 'engineering', 'group')), []);
  f.apply(owner, { type: 'set-access', id: 'standards', expectedVersion: 1,
    readerBotIds: next.spaces[0].memberBotIds, writerBotIds: ['leadA'] });
  assert.deepEqual(recordIds(f.read(f.issue('worker', 'engineering', 'group'))), ['standards']);
});

test('selected shared memory can cross scenes explicitly but cannot enter a larger group', () => {
  const f = fixture(), worker = f.issue();
  f.apply(worker, remember('selected', 'shared', 'SELECTED-ONLY', {
    readerBotIds: ['worker', 'verify'], writerBotIds: ['worker'], allowedOrgSpaceIds: null
  }));
  assert.deepEqual(recordIds(f.read(f.issue('verify'))), ['selected']);
  assert.deepEqual(recordIds(f.read(f.issue('worker', 'restaurant'))), ['selected']);
  assert.deepEqual(f.read(f.issue('leadA')), []);
  assert.deepEqual(f.read(f.issue('worker', 'engineering', 'group')), []);
});

test('shared memory defaults to its current scene, never silently to all spaces', () => {
  const f = fixture(), worker = f.issue();
  f.apply(worker, remember('local-share', 'shared', 'ONLY-THIS-SCENE', { readerBotIds: ['worker', 'verify'] }));
  assert.deepEqual(f.state().records[0].allowedOrgSpaceIds, ['engineering']);
  assert.deepEqual(f.read(f.issue('worker', 'restaurant')), []);
  assert.throws(() => f.apply(worker, remember('implicit', 'shared', 'NO-EXPLICIT-READERS')), code('INVALID_MEMORY'));
});

test('reader and writer permissions are separate and only owner or primary manages access', () => {
  const f = fixture(), worker = f.issue(), verify = f.issue('verify');
  f.apply(worker, remember('editable', 'shared', 'VERSION-ONE', { readerBotIds: ['worker', 'verify'], writerBotIds: ['worker', 'verify'] }));
  f.apply(verify, { type: 'revise', id: 'editable', expectedVersion: 1, text: 'VERSION-TWO' });
  assert.throws(() => f.apply(verify, { type: 'set-access', id: 'editable', expectedVersion: 2,
    readerBotIds: ['verify'], writerBotIds: ['verify'] }), code('FORBIDDEN'));
  f.apply(worker, { type: 'set-access', id: 'editable', expectedVersion: 2, readerBotIds: ['worker'], writerBotIds: ['worker'] });
  assert.deepEqual(f.read(verify), []);
  assert.throws(() => f.apply(verify, { type: 'revise', id: 'editable', expectedVersion: 3, text: 'NOT-ALLOWED' }), code('FORBIDDEN'));
});

test('owner without read permission retains ACL and deletion control only in the legal scene', () => {
  const f = fixture(), owner = f.issue(), verify = f.issue('verify');
  f.apply(owner, remember('share-without-owner', 'shared', 'SELECTED-READERS', {
    readerBotIds: ['verify'], writerBotIds: []
  }));
  assert.deepEqual(f.read(owner), []);
  assert.deepEqual(recordIds(f.read(verify)), ['share-without-owner']);
  assert.throws(() => f.apply(owner, { type: 'revise', id: 'share-without-owner', expectedVersion: 1, text: 'NO-WRITE' }), code('FORBIDDEN'));
  assert.throws(() => f.apply(f.issue('worker', 'restaurant'), { type: 'set-access', id: 'share-without-owner', expectedVersion: 1,
    readerBotIds: ['worker'], writerBotIds: [] }), code('FORBIDDEN'));
  f.apply(owner, { type: 'set-access', id: 'share-without-owner', expectedVersion: 1, readerBotIds: ['worker'], writerBotIds: ['worker'] });
  assert.deepEqual(f.read(verify), []);
  assert.deepEqual(recordIds(f.read(owner)), ['share-without-owner']);

  const lead = f.issue('leadA');
  f.apply(lead, remember('space-without-owner', 'space', 'TEAM-ONLY', {
    readerBotIds: ['worker', 'verify'], writerBotIds: []
  }));
  assert.deepEqual(f.read(lead), []);
  f.apply(lead, { type: 'set-access', id: 'space-without-owner', expectedVersion: 1, readerBotIds: ['worker'], writerBotIds: [] });
  assert.deepEqual(f.read(verify), []);
  f.apply(lead, { type: 'remove', id: 'space-without-owner', expectedVersion: 2 });
  assert.equal(f.state().records.find(item => item.id === 'space-without-owner').deleted, true);
});

test('stale mutations fail without altering input or allowing deleted ids to be reused', () => {
  const f = fixture(), worker = f.issue();
  f.apply(worker, remember('forever-id', 'bot-space', 'SECRET'));
  const before = f.state();
  assert.throws(() => f.apply(worker, { type: 'revise', id: 'forever-id', expectedVersion: 9, text: 'BAD' }), code('STALE_VERSION'));
  assert.deepEqual(f.state(), before);
  f.apply(worker, { type: 'remove', id: 'forever-id', expectedVersion: 1 });
  assert.equal(f.state().records[0].text, '');
  assert.equal(f.state().records[0].version, 2);
  assert.equal(f.state().records[0].deleted, true);
  assert.deepEqual(f.read(worker), []);
  assert.throws(() => f.apply(worker, remember('forever-id', 'bot-space', 'RESTORED')), code('MEMORY_EXISTS'));
  assert.throws(() => f.apply(worker, { type: 'revise', id: 'forever-id', expectedVersion: 2, text: 'RESTORED' }), code('MEMORY_DELETED'));
});

test('deleted or revised source invalidates derived memory without invalidating the durable snapshot', () => {
  for (const operation of ['remove', 'revise']) {
    const f = fixture(), worker = f.issue();
    f.apply(worker, remember('source', 'bot-space', 'ORIGINAL'));
    f.apply(worker, remember('summary', 'bot-space', 'DERIVED', { sourceRefs: [{ id: 'source', version: 1 }] }));
    assert.deepEqual(recordIds(f.read(worker)), ['source', 'summary']);
    f.apply(worker, { type: operation, id: 'source', expectedVersion: 1, ...(operation === 'revise' ? { text: 'UPDATED' } : {}) });
    const restored = normalizeMemoryState(JSON.parse(JSON.stringify(f.state())), f.organization());
    assert.equal(restored.records.length, 2);
    assert(!recordIds(f.read(worker)).includes('summary'));
  }
});

test('owner can still delete an invalidated summary without reading its revoked source', () => {
  const f = fixture(), owner = f.issue();
  f.apply(owner, remember('source', 'bot-space', 'ORIGINAL'));
  f.apply(owner, remember('summary', 'bot-space', 'DERIVED', { sourceRefs: [{ id: 'source', version: 1 }] }));
  f.apply(owner, { type: 'remove', id: 'source', expectedVersion: 1 });
  assert.deepEqual(f.read(owner), []);
  f.apply(owner, { type: 'remove', id: 'summary', expectedVersion: 1 });
  assert(f.state().records.every(item => item.deleted && item.text === ''));
});

test('private provenance cannot be laundered through a nominally shared summary', () => {
  const f = fixture(), owner = f.issue();
  f.apply(owner, remember('private-source', 'bot-space', 'PRIVATE-SOURCE'));
  f.apply(owner, remember('shared-summary', 'shared', 'DERIVED-SECRET', {
    readerBotIds: ['worker', 'verify'], sourceRefs: [{ id: 'private-source', version: 1 }]
  }));
  assert.deepEqual(f.read(f.issue('verify')), []);
  assert.deepEqual(recordIds(f.read(owner)), ['private-source', 'shared-summary']);
  assert.throws(() => f.apply(f.issue('verify'), remember('bad-source', 'bot-space', 'BAD', {
    sourceRefs: [{ id: 'private-source', version: 1 }]
  })), code('FORBIDDEN'));
});

test('current grants and membership are rechecked while former-member records remain normalizable', () => {
  const f = fixture(), owner = f.issue('leadA'), worker = f.issue();
  f.apply(owner, remember('team', 'space', 'TEAM'));
  f.apply(worker, remember('work', 'bot-space', 'WORK'));
  const next = f.organization(); next.spaces[0].memberBotIds = ['leadA', 'verify']; f.replace(next);
  assert.doesNotThrow(() => normalizeMemoryState(f.state(), next));
  assert.throws(() => f.read(worker));
  assert.throws(() => f.apply(owner, { type: 'set-access', id: 'team', expectedVersion: 1,
    readerBotIds: ['leadA', 'worker'], writerBotIds: ['leadA'] }), code('FORBIDDEN'));
  assert.deepEqual(recordIds(f.read(f.issue('verify'))), ['team']);
});

test('primary explicitly manages records but does not get automatic private recall', () => {
  const f = fixture(), owner = f.issue(), primary = f.issue('brain', null);
  f.apply(owner, remember('private', 'bot-space', 'PRIVATE'));
  assert.deepEqual(f.read(primary), []);
  f.apply(primary, { type: 'revise', id: 'private', expectedVersion: 1, text: 'ADMIN-EDIT' });
  assert.equal(f.read(owner)[0].text, 'ADMIN-EDIT');
  assert.deepEqual(f.read(primary), []);
});

test('private memories cannot be widened and writer permissions must remain a subset', () => {
  const f = fixture(), owner = f.issue();
  f.apply(owner, remember('private', 'bot-space', 'PRIVATE'));
  assert.throws(() => f.apply(owner, { type: 'set-access', id: 'private', expectedVersion: 1,
    readerBotIds: ['worker', 'verify'], writerBotIds: ['worker'] }), code('FORBIDDEN'));
  assert.throws(() => f.apply(owner, remember('bad-writers', 'shared', 'BAD', {
    readerBotIds: ['worker'], writerBotIds: ['verify']
  })), code('INVALID_MEMORY'));
});

test('strict schemas reject identity overrides, unsafe identifiers, unknown metadata and sparse ACLs', () => {
  const f = fixture(), owner = f.issue();
  const before = f.state();
  for (const command of [
    { ...remember('good', 'bot', 'TEXT'), botId: 'brain' },
    remember('__proto__', 'bot', 'TEXT'),
    remember('unknown-meta', 'bot', 'TEXT', { secret: true }),
    remember('bad-owner', 'bot', 'TEXT', { ownerBotId: 'verify' }),
    remember('sparse', 'shared', 'TEXT', { readerBotIds: new Array(1) })
  ]) assert.throws(() => f.apply(owner, command));
  assert.deepEqual(f.state(), before);
  assert.throws(() => normalizeMemoryState(JSON.parse('{"records":[],"__proto__":{}}'), f.organization()), code('INVALID_MEMORY'));
  const narrow = { ...f.resolved(f.issue('worker', 'engineering', 'group')), audienceBotIds: ['worker'] };
  assert.throws(() => queryMemories(before, narrow, f.organization()), code('FORBIDDEN'));
});

test('array schemas reject accessors, custom iterators, extra symbols and subclasses without executing them', () => {
  const f = fixture(), owner = f.issue();
  let calls = 0;
  const malicious = [
    values => { const result = [...values]; Object.defineProperty(result, '0', { get() { calls++; return values[0]; } }); return result; },
    values => { const result = [...values]; Object.defineProperty(result, Symbol.iterator, { get() { calls++; return Array.prototype[Symbol.iterator]; } }); return result; },
    values => { const result = [...values]; Object.defineProperty(result, Symbol('extra'), { get() { calls++; return true; } }); return result; },
    values => { class NonDataArray extends Array { *[Symbol.iterator]() { calls++; yield* super[Symbol.iterator](); } } return NonDataArray.from(values); }
  ];
  for (const make of malicious) {
    assert.throws(() => f.apply(owner, remember('reader-attempt', 'shared', 'TEXT', {
      readerBotIds: make(['worker'])
    })), code('INVALID_MEMORY'));
    assert.throws(() => f.apply(owner, remember('writer-attempt', 'shared', 'TEXT', {
      readerBotIds: ['worker'], writerBotIds: make(['worker'])
    })), code('INVALID_MEMORY'));
    assert.throws(() => f.apply(owner, remember('scene-attempt', 'shared', 'TEXT', {
      readerBotIds: ['worker'], allowedOrgSpaceIds: make(['engineering'])
    })), code('INVALID_MEMORY'));
    assert.throws(() => f.apply(owner, remember('source-attempt', 'bot-space', 'TEXT', {
      sourceRefs: make([{ id: 'source', version: 1 }])
    })), code('INVALID_MEMORY'));
    assert.throws(() => normalizeMemoryState({ records: make([{}]) }, f.organization()), code('INVALID_MEMORY'));
  }
  assert.equal(calls, 0);
  assert.deepEqual(f.state(), { records: [] });
});

test('queries return independent records and apply bounded text relevance after permission checks', () => {
  const f = fixture(), owner = f.issue();
  f.apply(owner, remember('one', 'bot-space', 'CODE guideline Alpha'));
  f.apply(owner, remember('two', 'bot-space', 'CODE guideline Beta'));
  assert.deepEqual(recordIds(f.read(owner, { query: 'code alpha' })), ['one']);
  assert.equal(f.read(owner, { query: 'code', limit: 1 }).length, 1);
  const result = f.read(owner); result[0].text = 'MUTATED'; result[0].readerBotIds.push('extra');
  assert(!f.state().records.some(item => item.text === 'MUTATED' || item.readerBotIds.includes('extra')));
  for (const options of [{ limit: 0 }, { limit: LIMITS.results + 1 }, { query: 'x'.repeat(LIMITS.query + 1) }, { botId: 'brain' }]) {
    assert.throws(() => f.read(owner, options));
  }
});

test('corrupt provenance cycles and missing/future sources are rejected while stale versions remain loadable', () => {
  const f = fixture(), owner = f.issue();
  f.apply(owner, remember('one', 'bot-space', 'ONE'));
  f.apply(owner, remember('two', 'bot-space', 'TWO', { sourceRefs: [{ id: 'one', version: 1 }] }));
  const cyclic = f.state(); cyclic.records[0].sourceRefs = [{ id: 'two', version: 1 }];
  assert.throws(() => normalizeMemoryState(cyclic, f.organization()), code('INVALID_MEMORY'));
  const missing = f.state(); missing.records[1].sourceRefs = [{ id: 'absent', version: 1 }];
  assert.throws(() => normalizeMemoryState(missing, f.organization()), code('INVALID_MEMORY'));
  const future = f.state(); future.records[1].sourceRefs[0].version = 2;
  assert.throws(() => normalizeMemoryState(future, f.organization()), code('INVALID_MEMORY'));
});

test('shared provenance DAGs are evaluated without exponential repeated traversal', () => {
  const f = fixture(), owner = f.issue();
  f.apply(owner, remember('node0', 'bot-space', 'BASE'));
  f.apply(owner, remember('node1', 'bot-space', 'BASE'));
  const state = f.state(), template = state.records[0];
  for (let i = 2; i < 28; i++) state.records.push({ ...template, id: 'node' + i,
    sourceRefs: [{ id: 'node' + (i - 1), version: 1 }, { id: 'node' + (i - 2), version: 1 }] });
  const result = queryMemories(state, f.resolved(owner), f.organization());
  assert.equal(result.length, 20);
});
