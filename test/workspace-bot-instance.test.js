'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { writeJson } = require('../src/persistence');
const { SCHEMA, FILE_NAME, PROFILE_FIELDS, normalizeBotSettings, snapshotBotSettings,
  snapshotExecution, normalizeExecution, normalizeDocument, openWorkspaceBotInstances } = require('../src/workspace-bot-instance');

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-bot-instance-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function bot(id = 'analyst') {
  return { id, name: id === 'owner' ? 'Harvis' : 'Analyst', persona: 'Check the data.', avatar: 'pal-peek', color: '#345678',
    model: 'model-v1', providerId: 'main_api', temperature: 0.4, harness: 'dsh', toolsEnabled: false, containerEnabled: false,
    tags: [{ type: 'role', label: 'Analyst' }], role: 'Analyst', style: 'Use concise facts.', title: '', section: '',
    messages: [{ role: 'user', content: 'PRIVATE_CHAT' }], memory: { profile: 'PRIVATE_MEMORY' }, summary: { text: 'PRIVATE_SUMMARY' },
    files: [{ path: '/PRIVATE_FILE' }], skills: [{ id: 'private', desc: 'PRIVATE_SKILL' }], apiKey: 'PRIVATE_KEY',
    agent: { id: 'codex' }, workspaceBinding: { installationId: 'PRIVATE_LOGIN' } };
}
function organization(spaces = [['space_a', ['owner', 'analyst']], ['space_b', ['owner', 'analyst']]]) {
  return { primaryBotId: 'owner', botIds: ['owner', 'analyst'], spaces: spaces.map(([id, members]) => ({
    id, name: id, leaderBotId: 'owner', memberBotIds: members, groupConversationId: 'group:' + id
  })) };
}
function ensure(store, spaceId = 'space_a', template = bot()) {
  return store.ensure({ spaceId, botId: template.id, bot: template });
}
function save(store, patch, expectedRevision = 1, spaceId = 'space_a') {
  return store.save({ spaceId, botId: 'analyst', expectedRevision, patch });
}

test('class snapshot contains only settings, never private state or live execution bindings', () => {
  const template = bot(), before = JSON.stringify(template), snapshot = snapshotBotSettings(template);
  assert.deepEqual(Object.keys(snapshot), PROFILE_FIELDS.filter(key=>key!=='roleLabelOverrides'));
  assert.equal(snapshot.name, 'Analyst'); assert.equal(snapshot.model, 'model-v1'); assert.equal(snapshot.temperature, 0.4);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|messages|memory|summary|files|workspaceBinding|agent|apiKey/);
  assert.deepEqual(snapshot.skills, []);
  snapshot.tags[0].label = 'Changed';
  assert.equal(JSON.stringify(template), before);
  const defaults = snapshotBotSettings({ id: 'minimal', name: 'Minimal' });
  assert.equal(defaults.persona, ''); assert.equal(defaults.avatar, 'pal-peek'); assert.equal(defaults.harness, '');
  assert.equal(defaults.temperature, 0.7); assert.deepEqual(defaults.tags, []); assert.deepEqual(defaults.skills, []);
  assert.equal(defaults.toolsEnabled, false); assert.equal(defaults.containerEnabled, false);
});

test('settings validation rejects unknown fields, executable properties and unsafe display values without invoking getters', () => {
  const valid = snapshotBotSettings(bot()); let getterCalls = 0;
  const getter = {}; Object.defineProperty(getter, 'name', { enumerable: true, get() { getterCalls++; return 'Bad'; } });
  assert.throws(() => normalizeBotSettings(getter, { partial: true }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  const classGetter = bot(); Object.defineProperty(classGetter, 'persona', { get() { getterCalls++; return 'Bad'; } });
  assert.throws(() => snapshotBotSettings(classGetter), { code: 'WORKSPACE_INSTANCE_INVALID' });
  const privateGetter = bot(); Object.defineProperty(privateGetter, 'secret', { get() { getterCalls++; return 'PRIVATE'; } });
  assert.equal(snapshotBotSettings(privateGetter).name, 'Analyst');
  assert.equal(getterCalls, 0);
  const badValues = [{ apiKey: 'secret' }, { memory: {} }, { __proto__: { polluted: true } },
    { avatar: '/private/avatar.svg' }, { avatar: 'https://example.com/icon.png' }, { color: 'url(https://example.com)' },
    { temperature: NaN }, { temperature: 2.1 }, { providerId: '../private' }, { providerId: 'a'.repeat(65) },
    { harness: 'constructor' }, { toolsEnabled: 1 }, { name: ' ' }, { name: 'x\0y' }, { persona: 'x'.repeat(8001) }];
  for (const value of badValues) assert.throws(() => normalizeBotSettings(value, { partial: true }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeBotSettings({}, { partial: true }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeBotSettings({ name: 'partial' }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.deepEqual(normalizeBotSettings(valid), valid);
  assert.deepEqual(normalizeBotSettings({ avatar: 'orbit', color: '#abc', providerId: '', harness: '' }, { partial: true }),
    { avatar: 'orbit', color: '#abc', providerId: '', harness: '' });
});

test('tags are bounded ordinary data, not sparse arrays, getters or inherited attributes', () => {
  let called = 0;
  const getter = {}; Object.defineProperty(getter, 'type', { enumerable: true, get() { called++; return 'role'; } });
  Object.defineProperty(getter, 'label', { enumerable: true, value: 'Secret' });
  for (const value of [new Array(1), [getter], [Object.assign(Object.create({ type: 'role' }), { label: 'Bad' })],
    [{ type: 'space', label: 'Not a grant' }], [{ type: 'role', label: 'x', private: true }],
    [{ type: 'role', label: 'Duplicate' }, { type: 'role', label: 'Duplicate' }]]) {
    assert.throws(() => normalizeBotSettings({ tags: value }, { partial: true }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  }
  assert.equal(called, 0);
});

test('skills must be explicit bounded declarations and cannot contain file paths, grants or executable attributes', () => {
  const declaration = { id: 'quality-check', name: 'Data quality', desc: 'Verify grain and missing values.' };
  assert.deepEqual(normalizeBotSettings({ skills: [declaration] }, { partial: true }), { skills: [declaration] });
  assert.deepEqual(normalizeBotSettings({ skills: [] }, { partial: true }), { skills: [] });
  let calls = 0; const executable = { id: 'getter', name: 'Getter' };
  Object.defineProperty(executable, 'desc', { enumerable: true, get() { calls++; return 'Never read'; } });
  const badLists = [new Array(1), [executable], [{ ...declaration, path: '/private/skill' }], [{ ...declaration, shared: true }],
    [{ ...declaration, login: 'secret' }], [declaration, declaration], [{ ...declaration, id: '../private' }],
    [{ ...declaration, name: ' ' }], [{ ...declaration, name: 'x'.repeat(121) }], [{ ...declaration, desc: 'x'.repeat(8001) }],
    Array.from({ length: 33 }, (_, index) => ({ ...declaration, id: 'skill_' + index })),
    Array.from({ length: 9 }, (_, index) => ({ id: 'large_' + index, name: 'Large', desc: 'x'.repeat(8000) }))];
  for (const value of badLists) assert.throws(() => normalizeBotSettings({ skills: value }, { partial: true }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.equal(calls, 0);
});

test('class skill content is not copied by default while explicit read projections keep only declarations', () => {
  const legacy = { id: 'analyst', name: 'Analyst', skills: [{ id: 'check', name: 'Check', desc: 'INSTANCE_METHOD',
    path: '/PRIVATE_FILE', enabled: true, installationId: 'PRIVATE_LOGIN' }] };
  assert.deepEqual(snapshotBotSettings(legacy).skills, []);
  const projected = snapshotBotSettings(legacy, { includeSkills: true });
  assert.deepEqual(projected.skills, [{ id: 'check', name: 'Check', desc: 'INSTANCE_METHOD' }]);
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_|enabled|installationId|path/);
  let calls = 0; const getter = { id: 'analyst', name: 'Analyst' };
  Object.defineProperty(getter, 'skills', { get() { calls++; return legacy.skills; } });
  assert.deepEqual(snapshotBotSettings(getter).skills, []);
  assert.throws(() => snapshotBotSettings(getter, { includeSkills: true }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.equal(calls, 0);
});

test('opening and reading missing instances never writes a file', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir });
  assert.equal(store.get('space_a', 'analyst'), null); assert.deepEqual(store.list(), []); assert.equal(store.revision, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('one class has independent stable instances and later class edits never propagate', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }), template = bot(), before = JSON.stringify(template);
  const a = ensure(store, 'space_a', template), b = ensure(store, 'space_b', template);
  assert.notEqual(a.instanceId, b.instanceId); assert.match(a.instanceId, /^instance_/);
  const edited = save(store, { name: 'A Analyst', persona: 'A_ONLY', model: 'model-a', toolsEnabled: true });
  assert.equal(edited.instanceId, a.instanceId); assert.equal(edited.revision, 2);
  assert.equal(store.get('space_b', 'analyst').profile.persona, 'Check the data.');
  assert.equal(store.get('space_b', 'analyst').revision, 1);
  template.persona = 'NEW_CLASS_DEFAULT'; template.model = 'model-v2';
  assert.deepEqual(ensure(store, 'space_a', template), edited);
  assert.equal(ensure(store, 'space_b', template).profile.model, 'model-v1');
  const c = ensure(store, 'space_c', template); assert.equal(c.profile.persona, 'NEW_CLASS_DEFAULT');
  assert.equal(c.profile.model, 'model-v2');
  const serialized = JSON.stringify(store.snapshot()); assert.doesNotMatch(serialized, /PRIVATE_/);
  const original = JSON.parse(before); assert.equal(template.memory.profile, original.memory.profile);
  assert.deepEqual(template.messages, original.messages); assert.deepEqual(template.workspaceBinding, original.workspaceBinding);
});

test('execution kind is frozen per instance and class API-to-native or node changes never rebind existing instances', t => {
  const store = openWorkspaceBotInstances({ home: home(t) }), template = { ...bot(), agent: null, workspaceBinding: null, executionLocation: 'local' };
  const a = ensure(store, 'space_a', template);
  assert.deepEqual(a.execution, { kind: 'api', agentId: '', transport: '', nodeHostId: '' });
  template.agent = { id: 'codex', transport: 'acp', sessionToken: 'PRIVATE_CLI_TOKEN' };
  template.workspaceBinding = { installationId: 'PRIVATE_INSTALL', login: 'PRIVATE_LOGIN' };
  assert.deepEqual(ensure(store, 'space_a', template).execution, a.execution);
  const native = ensure(store, 'space_b', template);
  assert.deepEqual(native.execution, { kind: 'native', agentId: 'codex', transport: 'acp', nodeHostId: '' });
  assert.doesNotMatch(JSON.stringify(native), /PRIVATE_/);
  const changed = save(store, { name: 'Still API' }); assert.deepEqual(changed.execution, a.execution);
  assert.throws(() => save(store, { execution: native.execution }, 2), { code: 'WORKSPACE_INSTANCE_INVALID' });
  template.executionLocation = 'node'; template.nodeHostId = 'host:node-a';
  const remote = ensure(store, 'space_c', template);
  assert.deepEqual(remote.execution, { kind: 'node', agentId: '', transport: '', nodeHostId: 'host:node-a' });
  assert.deepEqual(store.get('space_a', 'analyst').execution, a.execution);
  assert.deepEqual(store.get('space_b', 'analyst').execution, native.execution);
});

test('execution declarations fail closed on invalid fields and never read credential or getter values', () => {
  const original = bot(); let calls = 0;
  Object.defineProperty(original.agent, 'password', { get() { calls++; return 'PRIVATE'; } });
  assert.deepEqual(snapshotExecution(original), { kind: 'native', agentId: 'codex', transport: 'cli', nodeHostId: '' });
  assert.equal(calls, 0);
  const bad = { id: 'bad' }; Object.defineProperty(bad, 'agent', { get() { calls++; return { id: 'codex' }; } });
  assert.throws(() => snapshotExecution(bad), { code: 'WORKSPACE_INSTANCE_INVALID' }); assert.equal(calls, 0);
  for (const value of [{ agent: { id: 0 } }, { executionLocation: 'shell' }, { nodeHostId: false }]) {
    assert.throws(() => snapshotExecution(value), { code: 'WORKSPACE_INSTANCE_INVALID' });
  }
  for (const input of [{ kind: 'api', agentId: 'codex', transport: 'cli', nodeHostId: '' },
    { kind: 'node', agentId: '', transport: '', nodeHostId: 'https://private.example' },
    { kind: 'native', agentId: 'codex', transport: 'cli', nodeHostId: '', token: 'PRIVATE' },
    { kind: 'native', agentId: 'codex', transport: 'shell', nodeHostId: '' }]) {
    assert.throws(() => normalizeExecution(input), { code: 'WORKSPACE_INSTANCE_INVALID' });
  }
});

test('reconcile migrates all active memberships in one commit and never refreshes an existing snapshot', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }), templates = [bot('owner'), bot()];
  const records = store.reconcile({ organization: organization(), bots: templates });
  assert.equal(records.length, 4); assert.equal(store.revision, 1); assert(records.every(item => item.revision === 1));
  assert.equal(new Set(records.map(item => item.instanceId)).size, 4);
  assert.equal(fs.existsSync(path.join(dir, FILE_NAME + '.bak')), false);
  const before = fs.readFileSync(path.join(dir, FILE_NAME)); templates[1].name = 'New class default';
  assert.deepEqual(store.reconcile({ organization: organization(), bots: templates }), records);
  assert.deepEqual(fs.readFileSync(path.join(dir, FILE_NAME)), before);
  const expanded = organization(); expanded.spaces.push({ id: 'space_c', name: 'C', leaderBotId: 'analyst',
    memberBotIds: ['analyst'], groupConversationId: 'group:space_c' });
  store.reconcile({ organization: expanded, bots: templates });
  assert.equal(store.revision, 2); assert.equal(store.get('space_c', 'analyst').profile.name, 'New class default');
  assert.equal(store.get('space_a', 'analyst').profile.name, 'Analyst');
});

test('reconcile validates the whole membership migration before any write', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir });
  assert.throws(() => store.reconcile({ organization: organization(), bots: [bot('owner')] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.equal(store.revision, 0); assert.deepEqual(store.list(), []); assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => store.reconcile({ organization: organization(), bots: [bot('owner'), bot(), bot()] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  let calls = 0; const executable = bot(); Object.defineProperty(executable, 'id', { get() { calls++; return 'analyst'; } });
  assert.throws(() => store.reconcile({ organization: organization(), bots: [bot('owner'), executable] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.equal(calls, 0); assert.deepEqual(fs.readdirSync(dir), []);
});

test('save requires a known instance and exact revision, preserving state on invalid edits', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }); ensure(store);
  const file = path.join(dir, FILE_NAME), before = fs.readFileSync(file);
  assert.throws(() => save(store, { name: 'stale' }, 0), { code: 'STALE_REVISION' });
  assert.throws(() => save(store, { name: 'not-created' }, 0, 'space_unknown'), { code: 'WORKSPACE_INSTANCE_NOT_FOUND' });
  assert.throws(() => save(store, { instanceId: 'another' }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => save(store, {}), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(store.revision, 1);
});

test('reopening preserves instance identity, independent settings and private file modes', t => {
  const dir = home(t), first = openWorkspaceBotInstances({ home: dir }); ensure(first);
  const changed = save(first, { name: 'Persistent', style: 'State sources.', tags: [{ type: 'style', label: 'Precise' }] });
  const next = openWorkspaceBotInstances({ home: dir }); assert.deepEqual(next.get('space_a', 'analyst'), changed);
  const read = next.get('space_a', 'analyst'); read.profile.tags[0].label = 'Only this returned object';
  assert.equal(next.get('space_a', 'analyst').profile.tags[0].label, 'Precise');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, FILE_NAME)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, FILE_NAME + '.bak')).mode & 0o777, 0o600);
});

test('explicit instance skills persist across restart, remain isolated and feed the existing context assembler', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }), template = bot();
  template.skills = [{ id: 'class-only', name: 'Class skill', desc: 'CLASS_SKILL_PRIVATE' }];
  ensure(store, 'space_a', template); ensure(store, 'space_b', template);
  assert.deepEqual(store.get('space_a', 'analyst').profile.skills, []);
  const explicit = [{ id: 'evidence-a', name: 'Evidence A', desc: 'SPACE_A_SKILL: state the data source.' }];
  const saved = save(store, { skills: explicit }); assert.deepEqual(saved.profile.skills, explicit);
  const reopened = openWorkspaceBotInstances({ home: dir });
  assert.deepEqual(reopened.get('space_a', 'analyst').profile.skills, explicit);
  assert.deepEqual(reopened.get('space_b', 'analyst').profile.skills, []);
  const read = snapshotBotSettings(reopened.get('space_a', 'analyst').profile, { includeSkills: true });
  assert.deepEqual(read.skills, explicit);
  const prompt = JSON.stringify(require('../src/context').assemble({ ...read, id: 'analyst', messages: [] }).messages);
  assert.match(prompt, /Evidence A/); assert.match(prompt, /SPACE_A_SKILL/); assert.doesNotMatch(prompt, /CLASS_SKILL_PRIVATE/);
  const otherPrompt = JSON.stringify(require('../src/context').assemble({ ...reopened.get('space_b', 'analyst').profile,
    id: 'analyst', messages: [] }).messages);
  assert.doesNotMatch(otherPrompt, /SPACE_A_SKILL|CLASS_SKILL_PRIVATE/);
  assert.deepEqual(template.skills, [{ id: 'class-only', name: 'Class skill', desc: 'CLASS_SKILL_PRIVATE' }]);
});

test('host lifecycle checks gate both reads and writes without bypassing the shared owner', t => {
  let closed = false;
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir, assertOpen() {
    if (closed) throw Object.assign(new Error('closed'), { code: 'APP_SHUTTING_DOWN' });
  } });
  ensure(store); const before = fs.readFileSync(path.join(dir, FILE_NAME)); closed = true;
  assert.throws(() => store.get('space_a', 'analyst'), { code: 'APP_SHUTTING_DOWN' });
  assert.throws(() => save(store, { persona: 'should not save' }), { code: 'APP_SHUTTING_DOWN' });
  assert.deepEqual(fs.readFileSync(path.join(dir, FILE_NAME)), before);
  const asyncCheck = openWorkspaceBotInstances({ home: home(t), assertOpen: async () => {} });
  assert.throws(() => asyncCheck.get('space_a', 'analyst'), { code: 'WORKSPACE_INSTANCE_INVALID' });
});

test('corrupt primary and missing primary with backup fail closed and never restore old settings', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }); ensure(store); save(store, { persona: 'Latest' });
  const file = path.join(dir, FILE_NAME), backup = fs.readFileSync(file + '.bak'); fs.writeFileSync(file, '{broken', { mode: 0o600 });
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken'); assert.deepEqual(fs.readFileSync(file + '.bak'), backup);
  fs.unlinkSync(file);
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.equal(fs.existsSync(file), false);
});

test('external primary or backup edits seal cached access instead of being overwritten', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }); ensure(store);
  const file = path.join(dir, FILE_NAME), changed = JSON.parse(fs.readFileSync(file)); changed.records[0].profile.persona = 'EXTERNAL_EDIT';
  fs.writeFileSync(file, JSON.stringify(changed), { mode: 0o600 });
  assert.throws(() => store.get('space_a', 'analyst'), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.throws(() => save(store, { name: 'never save' }), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.equal(JSON.parse(fs.readFileSync(file)).records[0].profile.persona, 'EXTERNAL_EDIT');
  const otherDir = home(t), other = openWorkspaceBotInstances({ home: otherDir }); ensure(other); save(other, { name: 'Second' });
  fs.appendFileSync(path.join(otherDir, FILE_NAME + '.bak'), ' ');
  assert.throws(() => other.list(), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
});

test('unconfirmed writes seal access and never publish a candidate result', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir, persist(file) { fs.writeFileSync(file, '{}', { mode: 0o600 }); } });
  assert.throws(() => ensure(store), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.throws(() => store.get('space_a', 'analyst'), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.throws(() => ensure(store), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  const lostDir = home(t), lost = openWorkspaceBotInstances({ home: lostDir, persist(file, value) {
    writeJson(file, value); const replaced = { ...value, records: value.records.map(item => ({ ...item, profile: { ...item.profile, name: 'Unexpected replacement' } })) };
    fs.writeFileSync(file, JSON.stringify(replaced), { mode: 0o600 });
  } });
  assert.throws(() => ensure(lost), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.throws(() => lost.list(), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
});

test('symlink, hardlink, public primary or backup and public home are rejected', t => {
  const dir = home(t), file = path.join(dir, FILE_NAME), target = path.join(dir, 'target'); fs.writeFileSync(target, '{}', { mode: 0o600 });
  fs.symlinkSync(target, file);
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_UNSAFE_FILE' });
  fs.unlinkSync(file); fs.linkSync(target, file);
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_UNSAFE_FILE' });
  fs.unlinkSync(file); fs.writeFileSync(file, '{}', { mode: 0o600 });
  // Creation mode is masked by the runner's umask. Set and verify the
  // deliberately public fixture without changing permissions process-wide.
  fs.chmodSync(file, 0o644);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_UNSAFE_FILE' });
  fs.unlinkSync(file); fs.symlinkSync(target, file + '.bak');
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_UNSAFE_FILE' });
  fs.unlinkSync(file + '.bak');
  fs.writeFileSync(file + '.bak', '{}', { mode: 0o600 });
  fs.chmodSync(file + '.bak', 0o644);
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_UNSAFE_FILE' });
  fs.unlinkSync(file + '.bak'); fs.chmodSync(dir, 0o755);
  assert.throws(() => openWorkspaceBotInstances({ home: dir }), { code: 'WORKSPACE_INSTANCE_UNSAFE_FILE' }); fs.chmodSync(dir, 0o700);
});

test('replacing the locked home with another directory seals later access', t => {
  const parent = home(t), dir = path.join(parent, 'org'); fs.mkdirSync(dir, { mode: 0o700 });
  const store = openWorkspaceBotInstances({ home: dir }); ensure(store);
  fs.renameSync(dir, path.join(parent, 'prior')); fs.mkdirSync(dir, { mode: 0o700 });
  assert.throws(() => store.get('space_a', 'analyst'), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
  assert.throws(() => ensure(store), { code: 'WORKSPACE_INSTANCE_RECOVERY_REQUIRED' });
});

test('document validation rejects reused instance IDs, duplicate memberships and malformed revisions', t => {
  const dir = home(t), store = openWorkspaceBotInstances({ home: dir }); const record = ensure(store);
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [record, record] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [record, { ...record, spaceId: 'space_b' }] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 0, records: [record] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [{ ...record, instanceId: 'analyst' }] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => normalizeDocument({ schema: SCHEMA, revision: 1, records: [{ ...record, authority: 'owner' }] }), { code: 'WORKSPACE_INSTANCE_INVALID' });
});
