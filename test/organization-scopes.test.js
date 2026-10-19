'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS, normalizeOrganization, createScopeResolver, canDelegate } = require('../src/organization-scopes');

const fixture = () => ({ primaryBotId: 'brain', botIds: ['brain', 'dev', 'verify', 'chef'], spaces: [
  { id: 'engineering', name: '工程', leaderBotId: 'dev', memberBotIds: ['dev', 'verify'], groupConversationId: 'group:engineering' },
  { id: 'restaurant', name: '餐厅', leaderBotId: 'chef', memberBotIds: ['chef', 'dev'], groupConversationId: 'group:restaurant' }
] });
const scope = (orgSpaceId = 'engineering', extra = {}) => ({ botId: 'dev', orgSpaceId,
  conversationId: orgSpaceId ? 'group:' + orgSpaceId : 'private:dev', mode: orgSpaceId ? 'group' : 'private', ...extra });
const throws = (fn, code) => assert.throws(fn, error => error.code === code);

test('organization preserves one Bot in multiple spaces and returns independent data', () => {
  const original = fixture(), normalized = normalizeOrganization(original);
  assert.deepEqual(normalized, original);
  normalized.spaces[0].memberBotIds.pop();
  normalized.botIds.push('other');
  assert.equal(original.spaces[0].memberBotIds.length, 2);
  assert.equal(original.botIds.length, 4);
  assert.ok(normalized.spaces[1].memberBotIds.includes('dev'));
});

test('same Bot has separate immutable group and private scopes', () => {
  const resolver = createScopeResolver(fixture);
  const engineering = resolver.issue(scope()), restaurant = resolver.issue(scope('restaurant'));
  const direct = resolver.issue(scope('engineering', { mode: 'private', conversationId: 'private:engineering:dev' }));
  assert.equal(resolver.resolve(engineering).orgSpaceId, 'engineering');
  assert.equal(resolver.resolve(restaurant).orgSpaceId, 'restaurant');
  assert.deepEqual(resolver.resolve(engineering).audienceBotIds, ['dev', 'verify']);
  assert.deepEqual(resolver.resolve(direct).audienceBotIds, ['dev']);
  assert.ok(Object.isFrozen(engineering));
  const resolved = resolver.resolve(engineering);
  assert.ok(Object.isFrozen(resolved));
  assert.ok(Object.isFrozen(resolved.audienceBotIds));
  assert.throws(() => { resolved.audienceBotIds.push('chef'); }, TypeError);
});

test('forged, copied, foreign-resolver and serialized handles cannot resolve', () => {
  const resolver = createScopeResolver(fixture), handle = resolver.issue(scope());
  for (const invalid of [null, undefined, 'dev', {}, scope(), { ...handle }, JSON.parse(JSON.stringify(handle))]) {
    throws(() => resolver.resolve(invalid), 'INVALID_SCOPE');
  }
  throws(() => createScopeResolver(fixture).resolve(handle), 'INVALID_SCOPE');
});

test('membership and group identities are checked again after a handle was issued', () => {
  let current = fixture();
  const resolver = createScopeResolver(() => current), handle = resolver.issue(scope());
  current.spaces[0].leaderBotId = 'verify';
  current.spaces[0].memberBotIds = ['verify'];
  throws(() => resolver.resolve(handle), 'SCOPE_DENIED');
  current = fixture();
  current.spaces[0].groupConversationId = 'group:new_engineering';
  throws(() => resolver.resolve(handle), 'SCOPE_DENIED');
  current = fixture();
  current.spaces = current.spaces.filter(space => space.id !== 'engineering');
  throws(() => resolver.resolve(handle), 'SCOPE_DENIED');
});

test('group audience always includes current members and cannot be caller-selected', () => {
  let current = fixture();
  const resolver = createScopeResolver(() => current), handle = resolver.issue(scope());
  current.spaces[0].memberBotIds.push('chef');
  assert.deepEqual(resolver.resolve(handle).audienceBotIds, ['dev', 'verify', 'chef']);
  throws(() => resolver.issue({ ...scope(), audienceBotIds: ['dev'] }), 'INVALID_SCOPE');
});

test('unknown Bots, absent membership and mismatched or disguised group conversations fail closed', () => {
  const resolver = createScopeResolver(fixture);
  throws(() => resolver.issue(scope('missing')), 'SCOPE_DENIED');
  throws(() => resolver.issue(scope('engineering', { botId: 'chef' })), 'SCOPE_DENIED');
  throws(() => resolver.issue(scope('engineering', { botId: 'unknown' })), 'SCOPE_DENIED');
  throws(() => resolver.issue(scope('engineering', { conversationId: 'group:restaurant' })), 'SCOPE_DENIED');
  throws(() => resolver.issue(scope('engineering', { mode: 'private' })), 'SCOPE_DENIED');
  throws(() => resolver.issue(scope(null, { conversationId: 'group:restaurant' })), 'SCOPE_DENIED');
  throws(() => resolver.issue(scope(null, { mode: 'group' })), 'INVALID_SCOPE');
});

test('a private handle is invalidated if its conversation later becomes a group', () => {
  const current = fixture(), resolver = createScopeResolver(() => current);
  const handle = resolver.issue(scope(null));
  current.spaces[0].groupConversationId = 'private:dev';
  throws(() => resolver.resolve(handle), 'SCOPE_DENIED');
});

test('leaders may delegate only to different members in their current space', () => {
  const current = fixture();
  assert.equal(canDelegate(current, { fromBotId: 'dev', toBotId: 'verify', orgSpaceId: 'engineering' }), true);
  assert.equal(canDelegate(current, { fromBotId: 'dev', toBotId: 'chef', orgSpaceId: 'restaurant' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'verify', toBotId: 'dev', orgSpaceId: 'engineering' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'dev', toBotId: 'chef', orgSpaceId: 'engineering' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'dev', toBotId: 'verify' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'dev', toBotId: 'dev', orgSpaceId: 'engineering' }), false);
  current.spaces[0].leaderBotId = 'verify';
  assert.equal(canDelegate(current, { fromBotId: 'dev', toBotId: 'verify', orgSpaceId: 'engineering' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'verify', toBotId: 'dev', orgSpaceId: 'engineering' }), true);
});

test('global primary can coordinate known Bots without a space but cannot attach the wrong space', () => {
  const current = fixture();
  assert.equal(canDelegate(current, { fromBotId: 'brain', toBotId: 'chef' }), true);
  assert.equal(canDelegate(current, { fromBotId: 'brain', toBotId: 'verify', orgSpaceId: 'engineering' }), true);
  assert.equal(canDelegate(current, { fromBotId: 'brain', toBotId: 'chef', orgSpaceId: 'engineering' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'brain', toBotId: 'unknown' }), false);
  assert.equal(canDelegate(current, { fromBotId: 'unknown', toBotId: 'dev' }), false);
});

test('invalid organization references, duplicate IDs and unknown fields are rejected', () => {
  const variants = [
    value => { value.botIds.push('dev'); },
    value => { value.botIds.push('__proto__'); },
    value => { value.primaryBotId = 'missing'; },
    value => { value.spaces.push({ ...value.spaces[0] }); },
    value => { value.spaces[1].groupConversationId = value.spaces[0].groupConversationId; },
    value => { value.spaces[0].memberBotIds.push('dev'); },
    value => { value.spaces[0].memberBotIds.push('missing'); },
    value => { value.spaces[0].leaderBotId = 'chef'; },
    value => { value.spaces[0].name = 'x'.repeat(LIMITS.nameChars + 1); },
    value => { value.spaces[0].name = 'bad\nname'; },
    value => { value.spaces[0].groupConversationId = '../group'; },
    value => { value.extra = true; },
    value => { value.spaces[0].extra = true; },
    value => { value.botIds = new Array(2); },
    value => { value.spaces[0].memberBotIds = []; }
  ];
  for (const mutate of variants) {
    const current = fixture(); mutate(current);
    throws(() => normalizeOrganization(current), 'INVALID_ORGANIZATION');
  }
});

test('prototype fields and accessors never become organization data or execute', () => {
  const current = fixture();
  const malicious = JSON.parse(JSON.stringify(current).replace('"spaces":', '"__proto__":{"polluted":true},"spaces":'));
  throws(() => normalizeOrganization(malicious), 'INVALID_ORGANIZATION');
  let accessed = 0;
  Object.defineProperty(current, 'botIds', { get() { accessed++; return ['brain']; }, enumerable: true });
  throws(() => normalizeOrganization(current), 'INVALID_ORGANIZATION');
  assert.equal(accessed, 0);
  assert.equal({}.polluted, undefined);
  throws(() => normalizeOrganization(Object.create(fixture())), 'INVALID_ORGANIZATION');
});

test('scope and delegation validation reject unsupported or executable fields', () => {
  const resolver = createScopeResolver(fixture);
  for (const invalid of [scope('engineering', { mode: 'unknown' }), scope('engineering', { botId: '../dev' }),
    scope('engineering', { conversationId: '' }), scope('engineering', { extra: true })]) {
    throws(() => resolver.issue(invalid), 'INVALID_SCOPE');
  }
  throws(() => canDelegate(fixture(), { fromBotId: 'dev', toBotId: 'verify', role: 'primary' }), 'INVALID_DELEGATION');
  throws(() => canDelegate(fixture(), { fromBotId: 'dev', toBotId: '__proto__' }), 'INVALID_DELEGATION');
  throws(() => createScopeResolver({}), 'INVALID_ORGANIZATION');
});

test('collection and conversation limits fail without truncating identity data', () => {
  const current = fixture();
  current.botIds = Array.from({ length: LIMITS.bots + 1 }, (_, i) => i === 0 ? 'brain' : 'bot_' + i);
  throws(() => normalizeOrganization(current), 'INVALID_ORGANIZATION');
  const spaces = fixture();
  spaces.spaces = Array.from({ length: LIMITS.spaces + 1 }, (_, i) => ({ id: 'space_' + i,
    name: 'Space', leaderBotId: 'dev', memberBotIds: ['dev'], groupConversationId: 'group:' + i }));
  throws(() => normalizeOrganization(spaces), 'INVALID_ORGANIZATION');
  throws(() => createScopeResolver(fixture).issue(scope(null, {
    conversationId: 'a'.repeat(LIMITS.conversationChars + 1)
  })), 'INVALID_SCOPE');
});

test('deleted Bots and invalid current organization never fall back to issued context', () => {
  let current = fixture();
  const resolver = createScopeResolver(() => current), handle = resolver.issue(scope(null));
  current.spaces = [];
  current.botIds = current.botIds.filter(botId => botId !== 'dev');
  throws(() => resolver.resolve(handle), 'SCOPE_DENIED');
  current = { ...fixture(), primaryBotId: 'missing' };
  throws(() => resolver.resolve(handle), 'INVALID_ORGANIZATION');
});
