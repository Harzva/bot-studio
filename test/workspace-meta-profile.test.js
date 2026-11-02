'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCHEMA, normalizeProfile, defaultProfile, profileContext } = require('../src/workspace-meta-profile');

function example() {
  return { ...defaultProfile('业务数据研究'), goal: '解释收入变化，并保留可复算证据。',
    instructions: '先核对粒度、缺失与口径，再分析。', roles: [
      { id: 'lead', name: '研究负责人', instructions: '形成问题与研究计划。' },
      { id: 'reviewer', name: '证据审阅者', instructions: '核对口径和证据。' }
    ], dataRequirements: 'CSV 或只读数据库查询结果', validation: '结论需标注数据来源。' };
}

test('portable profile round-trips with independent normalized data', () => {
  const input = example(), output = normalizeProfile(JSON.parse(JSON.stringify(input)));
  assert.deepEqual(output, input);
  assert.equal(output.schema, SCHEMA);
  output.roles[0].name = 'Changed';
  assert.equal(input.roles[0].name, '研究负责人');
});

test('default profile carries safe research intent without membership or permissions', () => {
  const profile = defaultProfile('  销售分析  ');
  assert.equal(profile.name, '销售分析');
  assert.equal(profile.compute, 'cpu');
  assert.deepEqual(profile.budget, { maxRounds: 8, maxParallel: 1 });
  assert.deepEqual(normalizeProfile(profile), profile);
  assert.equal(defaultProfile().name, '工作空间 Profile');
});

test('unknown schema, connection, authorization and local state fields are rejected', () => {
  for (const key of ['profileId', 'spaceId', 'bindings', 'apiKey', 'baseUrl', 'toolsEnabled', 'paths', 'history', 'runs', 'permissions']) {
    assert.throws(() => normalizeProfile({ ...example(), [key]: 'private' }), { code: 'WORKSPACE_PROFILE_INVALID' }, key);
  }
  assert.throws(() => normalizeProfile({ ...example(), schema: 'openbot.meta-profile/1' }), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.throws(() => normalizeProfile({ ...example(), roles: [{ ...example().roles[0], botId: 'bot_a' }] }), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.throws(() => normalizeProfile({ ...example(), budget: { maxRounds: 8, maxParallel: 1, authorizeGpu: true } }), { code: 'WORKSPACE_PROFILE_INVALID' });
});

test('missing fields, invalid roles and excessive budgets fail validation', () => {
  const missing = example(); delete missing.validation;
  assert.throws(() => normalizeProfile(missing), { code: 'WORKSPACE_PROFILE_INVALID' });
  const bad = [
    { name: '' }, { name: 'x'.repeat(121) }, { goal: 'x'.repeat(2001) },
    { instructions: 'x'.repeat(8001) }, { dataRequirements: 'x'.repeat(4001) },
    { validation: 'x'.repeat(4001) }, { instructions: 'x\0y' }, { compute: 'gpu-enabled' },
    { budget: { maxRounds: 0, maxParallel: 1 } }, { budget: { maxRounds: 101, maxParallel: 1 } },
    { budget: { maxRounds: 1, maxParallel: 11 } }, { budget: { maxRounds: 1.5, maxParallel: 1 } },
    { roles: [{ id: '../private', name: 'Role', instructions: '' }] },
    { roles: [example().roles[0], example().roles[0]] },
    { roles: [{ id: 'role', name: 'Role', instructions: 'x'.repeat(2001) }] },
    { roles: Array.from({ length: 21 }, (_, i) => ({ id: 'role-' + i, name: 'Role', instructions: '' })) }
  ];
  for (const patch of bad) assert.throws(() => normalizeProfile({ ...example(), ...patch }), { code: 'WORKSPACE_PROFILE_INVALID' });
});

test('normalization rejects accessors, sparse arrays, symbols and hostile prototypes without evaluating them', () => {
  let accessed = false;
  const getter = example(); Object.defineProperty(getter, 'goal', { get() { accessed = true; throw new Error('getter'); }, enumerable: true });
  assert.throws(() => normalizeProfile(getter), { code: 'WORKSPACE_PROFILE_INVALID' });
  const sparse = example(); sparse.roles = new Array(1);
  assert.throws(() => normalizeProfile(sparse), { code: 'WORKSPACE_PROFILE_INVALID' });
  const roleGetter = example(); Object.defineProperty(roleGetter.roles, '0', { get() { accessed = true; throw new Error('getter'); }, enumerable: true });
  assert.throws(() => normalizeProfile(roleGetter), { code: 'WORKSPACE_PROFILE_INVALID' });
  const symbol = example(); symbol[Symbol('x')] = true;
  assert.throws(() => normalizeProfile(symbol), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.throws(() => normalizeProfile(Object.assign(Object.create({ hidden: true }), example())), { code: 'WORKSPACE_PROFILE_INVALID' });
  assert.equal(accessed, false);
});

test('context applies only this Bot’s workspace roles and declares capability limits', () => {
  const record = { revision: 4, profile: example(), bindings: { lead: 'bot_a', reviewer: 'bot_b' } };
  const context = profileContext(record, 'bot_a');
  assert.match(context, /\[WORKSPACE_PROFILE\]/);
  assert.match(context, /Profile 版本：4/);
  assert.match(context, /解释收入变化/);
  assert.match(context, /研究负责人：形成问题与研究计划/);
  assert.doesNotMatch(context, /证据审阅者：/);
  assert.match(context, /不代表已接通研究调度器/);
  assert.match(context, /CPU/);
  const other = profileContext(record, 'bot_c');
  assert.doesNotMatch(other, /你在此空间的角色/);
  assert.match(other, /先核对粒度/);
  assert.deepEqual(record.profile, example());
});
