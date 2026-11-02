'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createWorkspaceInstanceSettings } = require('../src/workspace-instance-settings');
const { snapshotBotSettings, normalizeBotSettings } = require('../src/workspace-bot-instance');

const copy = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const editable = ['name', 'persona', 'avatar', 'color', 'role', 'style', 'title', 'section', 'tags', 'skills',
  'model', 'providerId', 'temperature', 'harness', 'roleLabelOverrides'];
function templates() {
  return [{ id: 'brain', name: 'Brain' }, { id: 'analyst', name: 'Class analyst', persona: 'Class persona',
    providerId: 'main', model: 'class-model', harness: 'legacy', temperature: 0.3, toolsEnabled: true,
    containerEnabled: true, roleLabelOverrides: { member: { en: 'Analyst' } },
    skills: [{ id: 'private', name: 'Class skill', desc: 'PRIVATE_CLASS_SKILL' }],
    messages: [{ text: 'PRIVATE_CHAT' }], summary: { text: 'PRIVATE_SUMMARY' },
    memory: { profile: 'PRIVATE_MEMORY', journal: ['PRIVATE_JOURNAL'] },
    files: [{ name: 'private.txt', text: 'PRIVATE_FILE' }], apiKey: 'PRIVATE_KEY' },
  { id: 'reviewer', name: 'Reviewer', harness: 'legacy' }];
}
async function fixture(t, { hold = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-instance-settings-'));
  const host = { bots: templates(), providers: [{ id: 'main', name: 'Main', apiKey: 'PRIVATE_PROVIDER_KEY' }],
    calls: [], pending: [], open: true };
  const options = { home, getBots: () => host.bots, getPrimaryBotId: () => 'brain', runText(input) {
    host.calls.push(input);
    if (!hold) return Promise.resolve({ text: 'FIXTURE_REPLY' });
    return new Promise(resolve => host.pending.push({ input, resolve }));
  } };
  let organization;
  t.after(async () => {
    for (const gate of host.pending) gate.resolve({ text: 'CLEANUP' });
    await organization?.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  organization = await openOrgWorkspaceService(options);
  const deps = () => ({ organization, getBots: options.getBots, getProviders: () => host.providers,
    assertOpen() { if (!host.open) throw Object.assign(new Error('Host closed'), { code: 'HOST_CLOSED' }); } });
  let settings = createWorkspaceInstanceSettings(deps());
  return { home, host, deps, get organization() { return organization; }, get settings() { return settings; },
    async reopen() { await organization.close(); organization = await openOrgWorkspaceService(options); settings = createWorkspaceInstanceSettings(deps()); } };
}
// An explicit in-memory service double for host-failure/contract unit tests.
// It is never injected into the real-store tests or used to replace their lock.
function stubFixture() {
  const host = { bots: templates(), providers: [{ id: 'main', name: 'Main', apiKey: 'PRIVATE_PROVIDER_KEY' }], open: true };
  const spaces = [], records = [];
  const organization = {
    createSpace({ name, memberBotIds, leaderBotId }) {
      const space = { id: 'space_' + (spaces.length + 1), name, memberBotIds, leaderBotId };
      spaces.push(space);
      for (const botId of memberBotIds) records.push({ instanceId: 'instance_' + spaces.length + '_' + botId,
        spaceId: space.id, botId, revision: 1, profile: snapshotBotSettings(host.bots.find(bot => bot.id === botId)),
        execution: { kind: 'api', agentId: '', transport: '', nodeHostId: '' } });
      return organization.state();
    },
    state() { return { spaces: copy(spaces), instances: records.map(record => ({ instanceId: record.instanceId, unsupportedReason: '' })) }; },
    instance(input) { return copy(records.find(record => record.spaceId === input.spaceId && record.botId === input.botId)); },
    effectiveBot(spaceId, botId) { return { id: botId, ...organization.instance({ spaceId, botId }).profile }; },
    saveInstance(input) {
      const index = records.findIndex(record => record.spaceId === input.spaceId && record.botId === input.botId);
      const current = records[index];
      if (current.revision !== input.expectedRevision) throw Object.assign(new Error('Stale revision'), { code: 'STALE_REVISION' });
      records[index] = { ...current, revision: current.revision + 1,
        profile: normalizeBotSettings({ ...current.profile, ...normalizeBotSettings(input.patch, { partial: true }) }) };
      return copy(records[index]);
    }
  };
  const deps = () => ({ organization, getBots: () => host.bots, getProviders: () => host.providers,
    assertOpen() { if (!host.open) throw Object.assign(new Error('Host closed'), { code: 'HOST_CLOSED' }); } });
  return { host, organization, deps, settings: createWorkspaceInstanceSettings(deps()) };
}
function create(f, name = 'A', members = ['analyst', 'reviewer']) {
  return f.organization.createSpace({ name, leaderBotId: 'reviewer', memberBotIds: members }).spaces.at(-1);
}
function scope(space, botId = 'analyst') { return { spaceId: space.id, botId }; }
function update(f, target, patch, expectedRevision = f.settings.read(target).instance.revision) {
  return f.settings.save({ ...target, expectedRevision, patch });
}
function wrapped(f, overrides, depOverrides = {}) {
  return createWorkspaceInstanceSettings({ ...f.deps(), organization: { ...f.organization, ...overrides }, ...depOverrides });
}
function thrown(action) {
  try { action(); } catch (error) { return error; }
  assert.fail('Expected synchronous failure');
}

test('isolated real org: A/B settings, safe contract, unchanged class and durable restart', async t => {
  const f = await fixture(t), a = scope(create(f)), b = scope(create(f, 'B'));
  const originalClass = copy(f.host.bots), initialA = f.settings.read(a), initialB = f.settings.read(b);
  assert.notEqual(initialA.instance.instanceId, initialB.instance.instanceId);
  assert.deepEqual(Object.keys(initialA).sort(), ['changedFields', 'classDefaults', 'editableFields', 'execution', 'instance', 'providers']);
  assert.deepEqual(Object.keys(initialA.instance).sort(), ['botId', 'execution', 'instanceId', 'profile', 'revision', 'spaceId']);
  assert.deepEqual(initialA.editableFields, editable);
  assert.deepEqual(initialA.changedFields, []);
  assert.deepEqual(initialA.classDefaults.profile.skills, []);
  assert.equal(initialA.classDefaults.name, 'Class analyst');
  assert.equal(Object.hasOwn(initialA.instance.profile, 'toolsEnabled'), false);
  assert.equal(Object.hasOwn(initialA.instance.profile, 'containerEnabled'), false);
  assert.deepEqual(initialA.providers, [{ id: 'main', name: 'Main' }]);
  assert.deepEqual(initialA.execution, { kind: 'api', supported: true, reason: '' });
  assert.doesNotMatch(JSON.stringify(initialA), /PRIVATE_|messages|memory|files|apiKey|sharedAssets|workspaceBinding/);
  const patchA = { name: 'A analyst', persona: 'A persona', avatar: 'pal-peek', color: '#123456', role: 'A role',
    style: 'A style', title: 'A title', section: 'A section', tags: [{ type: 'custom', label: 'A' }],
    skills: [{ id: 'evidence-a', name: 'A evidence', desc: 'A explicit skill' }], model: 'a-model', providerId: '',
    temperature: 0.2, harness: 'pi', roleLabelOverrides: { member: { en: 'A member' } } };
  const savedA = update(f, a, patchA);
  const savedB = update(f, b, { name: 'B analyst', persona: 'B persona', harness: 'dsh' });
  assert.equal(savedA.committed, true); assert.equal(savedA.instance.revision, initialA.instance.revision + 1);
  for (const [key, value] of Object.entries(patchA)) assert.deepEqual(savedA.instance.profile[key], value);
  assert.equal(savedB.instance.profile.name, 'B analyst');
  assert.deepEqual(f.host.bots, originalClass);
  assert.deepEqual(f.organization.effectiveBot(a.spaceId, a.botId).skills, patchA.skills);
  assert.deepEqual(f.organization.effectiveBot(b.spaceId, b.botId).skills, []);
  assert.equal(f.organization.instance(a).profile.toolsEnabled, true);
  assert.equal(f.organization.instance(a).profile.containerEnabled, true);
  assert.ok(savedA.changedFields.includes('skills')); assert.ok(savedA.changedFields.includes('persona'));
  assert.ok(savedA.changedFields.includes('roleLabelOverrides'));
  savedA.instance.profile.skills[0].desc = 'MUTATED_RESPONSE'; savedA.editableFields.push('apiKey');
  assert.equal(f.settings.read(a).instance.profile.skills[0].desc, 'A explicit skill');
  assert.deepEqual(f.settings.read(a).editableFields, editable);
  const beforeRestart = f.settings.read(a);
  await f.reopen();
  assert.deepEqual(f.settings.read(a), beforeRestart);
  assert.equal(f.settings.read(b).instance.profile.name, 'B analyst');
  f.host.bots[1].persona = 'New class default';
  const changed = f.settings.read(a);
  assert.equal(changed.classDefaults.profile.persona, 'New class default');
  assert.equal(changed.instance.profile.persona, 'A persona');
  assert.deepEqual(changed.classDefaults.profile.skills, []);
});

test('scope membership is checked even when a valid instance exists in another space', async t => {
  const f = await fixture(t), a = scope(create(f)), outsider = scope(create(f, 'Without analyst', ['reviewer']));
  const original = f.settings.read(a);
  assert.throws(() => f.settings.read(outsider), { code: 'ORG_SCOPE_DENIED' });
  assert.throws(() => update(f, outsider, { name: 'Wrong scope' }, 1), { code: 'ORG_SCOPE_DENIED' });
  assert.throws(() => f.settings.read({ ...a, spaceId: 'missing' }), { code: 'ORG_SCOPE_DENIED' });
  assert.throws(() => f.settings.read({ ...a, botId: 'missing' }), { code: 'ORG_SCOPE_DENIED' });
  assert.deepEqual(f.settings.read(a), original);
});

test('real organization owns CAS; stale writes never retry or change a committed result', async t => {
  const f = await fixture(t), target = scope(create(f));
  const before = f.settings.read(target), saved = update(f, target, { persona: 'First writer' }, before.instance.revision);
  const error = thrown(() => update(f, target, { persona: 'Stale writer' }, before.instance.revision));
  assert.equal(error.code, 'STALE_REVISION'); assert.equal(Object.hasOwn(error, 'committed'), false);
  assert.equal(Object.hasOwn(error, 'commitUncertain'), false);
  assert.deepEqual(f.settings.read(target).instance, saved.instance);
});

test('strict top-level inputs, empty patches, nested payloads and forbidden mutations fail without writing', async t => {
  const f = await fixture(t), target = scope(create(f)), before = f.settings.read(target);
  for (const field of ['toolsEnabled', 'containerEnabled', 'execution', 'binding', 'workspaceBinding', 'sharedAssets',
    'paths', 'home', 'apiKey', 'messages', 'memory', 'files', 'id', 'revision', 'instanceId']) {
    assert.throws(() => update(f, target, { [field]: true }, 1), { code: 'WORKSPACE_INSTANCE_INVALID' }, field);
  }
  for (const patch of [{}, { name: '' }, { temperature: NaN }, { temperature: 2.1 }, { providerId: null },
    { harness: 'codex' }, { avatar: '/private/path' }, { skills: [{ id: 's', name: 'S', desc: 'x', path: '/secret' }] },
    { skills: [{ id: 's', name: 'S', desc: 'x', apiKey: 'PRIVATE_WRITE_KEY' }] }, { tags: [undefined] },
    Object.create({ name: 'Inherited' }), Object.assign({ name: 'x' }, { [Symbol('hidden')]: true })]) {
    assert.throws(() => update(f, target, patch, 1));
  }
  for (const input of [{ ...target, mode: 'private' }, { ...target, patch: {} }, Object.create(target),
    { ...target, [Symbol('hidden')]: 'x' }]) assert.throws(() => f.settings.read(input), { code: 'WORKSPACE_INSTANCE_INVALID' });
  for (const expectedRevision of [undefined, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => f.settings.save({ ...target, patch: { name: 'x' }, expectedRevision }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  }
  assert.throws(() => f.settings.save({ ...target, patch: { name: 'x' }, expectedRevision: 1, caller: 'brain' }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  let invoked = false;
  const getter = { get name() { invoked = true; return 'x'; } };
  assert.throws(() => update(f, target, getter, 1), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.equal(invoked, false);
  assert.deepEqual(f.settings.read(target), before);
});

test('provider catalog is refreshed per save, validates resulting provider, and empty default remains usable', async t => {
  const f = await fixture(t), target = scope(create(f));
  const revision = f.settings.read(target).instance.revision;
  f.host.providers = [];
  assert.throws(() => update(f, target, { name: 'Still uses deleted provider' }, revision), { code: 'WORKSPACE_INSTANCE_PROVIDER_UNAVAILABLE' });
  assert.throws(() => update(f, target, { providerId: 'missing' }, revision), { code: 'WORKSPACE_INSTANCE_PROVIDER_UNAVAILABLE' });
  assert.equal(f.organization.instance(target).revision, revision);
  assert.equal(update(f, target, { providerId: '' }, revision).instance.profile.providerId, '');
  f.host.providers = [{ id: 'new', name: 'New connection', token: 'PRIVATE_NEW_TOKEN' }];
  const saved = update(f, target, { providerId: 'new' });
  assert.deepEqual(saved.providers, [{ id: 'new', name: 'New connection' }]);
  assert.equal(saved.instance.profile.providerId, 'new');
});

test('read/write response projections remove private data even from an overbroad host record', async t => {
  const f = await fixture(t), target = scope(create(f));
  const adapter = wrapped(f, { instance(input) {
    const record = f.organization.instance(input);
    return { ...record, apiKey: 'PRIVATE_RECORD_KEY', paths: { home: '/private/PRIVATE_HOME' },
      profile: { ...record.profile, memory: 'PRIVATE_INSTANCE_MEMORY', messages: ['PRIVATE_INSTANCE_CHAT'],
        loginDirectory: '/private/PRIVATE_LOGIN', apiKey: 'PRIVATE_INSTANCE_KEY' },
      execution: { ...record.execution, loginDirectory: '/private/PRIVATE_LOGIN', token: 'PRIVATE_EXEC_TOKEN' } };
  }, effectiveBot(spaceId, botId) {
    return { ...f.organization.effectiveBot(spaceId, botId), memory: 'PRIVATE_EFFECTIVE_MEMORY', apiKey: 'PRIVATE_EFFECTIVE_KEY' };
  } });
  assert.doesNotMatch(JSON.stringify(adapter.read(target)), /PRIVATE_|loginDirectory|apiKey|token|messages|memory|paths/);
  const saved = adapter.save({ ...target, expectedRevision: 1, patch: { persona: 'Safe change' } });
  assert.equal(saved.committed, true);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|loginDirectory|apiKey|token|messages|memory|paths/);
});

test('API dsh/pi/legacy are supported; native/node remain safely editable without changing execution identity', async t => {
  const f = await fixture(t), api = scope(create(f));
  for (const harness of ['dsh', 'pi', 'legacy', '']) {
    const saved = update(f, api, { harness });
    assert.deepEqual(saved.execution, { kind: 'api', supported: true, reason: '' });
  }
  f.host.bots[1].agent = { id: 'codex', transport: 'acp', auth: 'PRIVATE_NATIVE_AUTH' };
  f.host.bots[1].workspaceBinding = { loginDirectory: '/private/PRIVATE_NATIVE_LOGIN' };
  const native = scope(create(f, 'Native')), nativeBefore = f.organization.instance(native).execution;
  assert.equal(f.settings.read(native).execution.supported, false);
  assert.equal(f.settings.read(native).execution.kind, 'native');
  const editedNative = update(f, native, { name: 'Safe native name' });
  assert.deepEqual(editedNative.instance.execution, nativeBefore); assert.equal(editedNative.execution.supported, false);
  assert.doesNotMatch(JSON.stringify(editedNative), /PRIVATE_|workspaceBinding|auth|loginDirectory/);
  f.host.bots[1].executionLocation = 'node'; f.host.bots[1].nodeHostId = 'node:test';
  const node = scope(create(f, 'Node')), nodeBefore = f.organization.instance(node).execution;
  const editedNode = update(f, node, { persona: 'Safe node persona' });
  assert.equal(editedNode.execution.kind, 'node'); assert.equal(editedNode.execution.supported, false);
  assert.ok(editedNode.execution.reason); assert.deepEqual(editedNode.instance.execution, nodeBefore);
  assert.equal(f.settings.read(api).execution.supported, true); // Frozen API origin survives class changes.
  assert.throws(() => f.organization.send({ ...native, mode: 'private', requestId: 'native', text: 'x' }), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  assert.throws(() => f.organization.send({ ...node, mode: 'private', requestId: 'node', text: 'x' }), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  assert.equal(f.host.calls.length, 0);
});

test('unavailable shared release and unknown default harness are reported consistently with org execution', async t => {
  const f = await fixture(t), target = scope(create(f));
  const reason = '引用的类共享版本已撤回或不可用';
  const adapter = wrapped(f, { effectiveBot(spaceId, botId) { return { ...f.organization.effectiveBot(spaceId, botId), unsupportedReason: reason }; } });
  assert.deepEqual(adapter.read(target).execution, { kind: 'api', supported: false, reason });
  const previous = process.env.OPENBOT_AGENT_ENGINE;
  process.env.OPENBOT_AGENT_ENGINE = 'unsupported-test-engine';
  try {
    const saved = update(f, target, { harness: '' });
    assert.equal(saved.execution.supported, false); assert.match(saved.execution.reason, /Harness/);
  } finally {
    if (previous === undefined) delete process.env.OPENBOT_AGENT_ENGINE; else process.env.OPENBOT_AGENT_ENGINE = previous;
  }
});

test('saving through adapter stops only the edited instance old turns and prevents stale output', async t => {
  const f = await fixture(t, { hold: true }), a = scope(create(f)), b = scope(create(f, 'B'));
  const send = (target, mode, requestId) => f.organization.send({ ...target, mode, requestId, text: requestId });
  const oldPrivate = send(a, 'private', 'a-private'), oldGroup = send(a, 'group', 'a-group');
  const elsewhere = send(b, 'private', 'b-private'), reviewer = send({ ...a, botId: 'reviewer' }, 'private', 'reviewer');
  await tick(); assert.equal(f.host.calls.length, 4);
  const saved = update(f, a, { persona: 'Next round only' }); assert.equal(saved.committed, true);
  for (const run of [oldPrivate, oldGroup]) {
    const input = f.host.calls.find(item => item.runId === run.runId);
    assert.equal(input.signal.aborted, true); assert.throws(() => input.beforeModel(), { code: 'ORG_CANCELLED' });
  }
  for (const run of [elsewhere, reviewer]) {
    const input = f.host.calls.find(item => item.runId === run.runId);
    assert.equal(input.signal.aborted, false); assert.doesNotThrow(() => input.beforeModel());
  }
  for (const gate of f.host.pending) gate.resolve({ text: [oldPrivate.runId, oldGroup.runId].includes(gate.input.runId) ? 'STALE_OUTPUT' : 'VALID_OUTPUT' });
  for (const run of [oldPrivate, oldGroup]) assert.equal((await f.organization.wait(run.runId)).status, 'cancelled');
  for (const run of [elsewhere, reviewer]) assert.equal((await f.organization.wait(run.runId)).status, 'done');
  assert.doesNotMatch(JSON.stringify(f.organization.view({ ...a, mode: 'private' })), /STALE_OUTPUT/);
  assert.match(JSON.stringify(f.organization.view({ ...b, mode: 'private' })), /VALID_OUTPUT/);
});

test('host lifecycle is checked on read, before commit and on readback', async t => {
  const f = await fixture(t), target = scope(create(f));
  f.host.open = false;
  assert.throws(() => f.settings.read(target), { code: 'HOST_CLOSED' });
  assert.throws(() => update(f, target, { name: 'No write' }, 1), { code: 'HOST_CLOSED' });
  f.host.open = true;
  const adapter = wrapped(f, {}, { getProviders() { f.host.open = false; return f.host.providers; } });
  assert.throws(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'No write' } }), { code: 'HOST_CLOSED' });
  assert.equal(f.organization.instance(target).revision, 1);
});

test('stub: unmarked post-commit host failure is rethrown with observed commit evidence and never retried', () => {
  const f = stubFixture(), target = scope(create(f));
  let calls = 0;
  const cause = Object.assign(new Error('post-commit notification failed'), { code: 'NOTIFY_FAILED' });
  const adapter = wrapped(f, { saveInstance(input) { calls++; f.organization.saveInstance(input); throw cause; } });
  const error = thrown(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'Persisted' } }));
  assert.equal(calls, 1); assert.equal(error.cause, cause); assert.equal(error.code, 'NOTIFY_FAILED');
  assert.equal(error.committed, true); assert.equal(error.readbackRequired, true); assert.equal(error.commitState, 'observed-on-disk');
  assert.equal(f.settings.read(target).instance.profile.name, 'Persisted');
});

test('stub: post-commit readback failure stays committed even when the read error has unrelated commit flags', () => {
  const f = stubFixture(), target = scope(create(f));
  let saved = false, calls = 0;
  const cause = Object.assign(new Error('readback unavailable'), { code: 'READ_FAILED', committed: false });
  const adapter = wrapped(f, { saveInstance(input) { calls++; const record = f.organization.saveInstance(input); saved = true; return record; },
    state() { if (saved) throw cause; return f.organization.state(); } });
  const error = thrown(() => adapter.save({ ...target, expectedRevision: 1, patch: { persona: 'Persisted' } }));
  assert.equal(calls, 1); assert.equal(error.cause, cause); assert.equal(error.code, 'READ_FAILED');
  assert.equal(error.committed, true); assert.equal(error.readbackRequired, true);
  assert.equal(f.organization.instance(target).revision, 2);
});

test('stub: authoritative committed/uncertain storage receipts survive propagation, including frozen errors', () => {
  const f = stubFixture(), target = scope(create(f));
  for (const flags of [{ committed: true, readbackRequired: true, commitState: 'observed-on-disk' },
    { commitUncertain: true, readbackRequired: true, commitState: 'unknown' },
    { committed: false, commitUncertain: true, readbackRequired: true }]) {
    const cause = Object.freeze(Object.assign(new Error('storage result'), { code: 'ORG_RECOVERY_REQUIRED', ...flags }));
    let calls = 0;
    const adapter = wrapped(f, { saveInstance() { calls++; throw cause; } });
    const error = thrown(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'Attempt' } }));
    assert.equal(calls, 1); assert.equal(error.cause, cause); assert.equal(error.code, cause.code);
    for (const [key, value] of Object.entries(flags)) assert.equal(error[key], value);
  }
});

test('stub: unconfirmed save followed by sealed readback is uncertain, never reported as an uncommitted rollback', () => {
  const f = stubFixture(), target = scope(create(f));
  let attempted = false, calls = 0;
  const cause = Object.assign(new Error('organization write unconfirmed'), { code: 'ORG_RECOVERY_REQUIRED' });
  const adapter = wrapped(f, { saveInstance() { calls++; attempted = true; throw cause; }, instance(input) {
    if (attempted) throw Object.assign(new Error('sealed'), { code: 'ORG_RECOVERY_REQUIRED' });
    return f.organization.instance(input);
  } });
  const error = thrown(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'Attempt' } }));
  assert.equal(calls, 1); assert.equal(error.cause, cause); assert.equal(error.code, 'ORG_RECOVERY_REQUIRED');
  assert.equal(error.commitUncertain, true); assert.equal(error.readbackRequired, true);
  assert.equal(Object.hasOwn(error, 'committed'), false);
});

test('stub: readback of another revision/profile is insufficient evidence for claiming this save committed', () => {
  const f = stubFixture(), target = scope(create(f));
  const cause = Object.assign(new Error('save failed'), { code: 'HOST_WRITE_FAILED' });
  const adapter = wrapped(f, { saveInstance(input) {
    f.organization.saveInstance({ ...input, patch: { name: 'Different content' } }); throw cause;
  } });
  const error = thrown(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'Requested content' } }));
  assert.equal(error.commitUncertain, true); assert.equal(error.readbackRequired, true);
  assert.equal(Object.hasOwn(error, 'committed'), false);
});

test('empty role overrides remove the instance override using original store semantics', async t => {
  const f = await fixture(t), target = scope(create(f));
  update(f, target, { roleLabelOverrides: { member: { en: 'Instance label' } } });
  const saved = update(f, target, { roleLabelOverrides: {} });
  assert.equal(Object.hasOwn(saved.instance.profile, 'roleLabelOverrides'), false);
  assert.equal(f.organization.effectiveBot(target.spaceId, target.botId).roleLabelOverrides.member.en, 'Analyst');
});

test('stub: safe JSON contract, all editable fields, fresh providers, strict scope/schema and CAS', () => {
  const f = stubFixture(), a = scope(create(f)), b = scope(create(f, 'B')), classBefore = copy(f.host.bots);
  const before = f.settings.read(a);
  assert.deepEqual(before.editableFields, editable); assert.deepEqual(before.changedFields, []);
  assert.deepEqual(before.classDefaults.profile.skills, []);
  assert.doesNotMatch(JSON.stringify(before), /PRIVATE_|apiKey|toolsEnabled|containerEnabled|memory|messages|workspaceBinding/);
  const patch = { name: 'Updated', persona: 'New persona', avatar: 'pal-peek', color: '#abcdef', role: 'Analyst', style: 'Concise',
    title: 'Title', section: 'Section', tags: [{ type: 'custom', label: 'Evidence' }],
    skills: [{ id: 'evidence', name: 'Evidence', desc: 'Explicit instance skill' }],
    model: 'selected-model', providerId: '', temperature: 0, harness: 'pi', roleLabelOverrides: { member: { zh: '分析员' } } };
  const saved = update(f, a, patch, 1);
  assert.equal(saved.committed, true); assert.equal(saved.instance.revision, 2);
  for (const [key, value] of Object.entries(patch)) assert.deepEqual(saved.instance.profile[key], value);
  assert.deepEqual(f.host.bots, classBefore); assert.deepEqual(f.settings.read(b).instance.profile, before.instance.profile);
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved);
  assert.throws(() => update(f, a, { name: 'Stale' }, 1), { code: 'STALE_REVISION' });
  for (const field of ['toolsEnabled', 'containerEnabled', 'execution', 'binding', 'paths', 'sharedAssets', 'apiKey']) {
    assert.throws(() => update(f, a, { [field]: true }, 2), { code: 'WORKSPACE_INSTANCE_INVALID' });
  }
  assert.throws(() => update(f, a, {}, 2), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => update(f, a, { skills: [{ id: 's', name: 'S', desc: 'x', path: '/private' }] }, 2), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => f.settings.read({ ...a, expectedRevision: 2 }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => f.settings.read({ ...a, botId: 'brain' }), { code: 'ORG_SCOPE_DENIED' });
  f.host.providers = [];
  assert.throws(() => update(f, b, { name: 'Missing provider' }, 1), { code: 'WORKSPACE_INSTANCE_PROVIDER_UNAVAILABLE' });
  assert.equal(update(f, b, { providerId: '' }, 1).committed, true);
  assert.throws(() => update(f, a, { providerId: 'main' }, 2), { code: 'WORKSPACE_INSTANCE_PROVIDER_UNAVAILABLE' });
  f.host.providers = [{ id: 'main', name: 'Returned connection', secret: 'PRIVATE_SECRET' }];
  assert.deepEqual(update(f, a, { providerId: 'main' }, 2).providers, [{ id: 'main', name: 'Returned connection' }]);
});

test('stub: native/node and unsupported harness remain editable and never leak overbroad host fields', () => {
  const f = stubFixture(), target = scope(create(f));
  const originalInstance = f.organization.instance;
  for (const kind of ['native', 'node']) {
    const adapter = wrapped(f, { instance(input) {
      const record = originalInstance(input);
      return { ...record, apiKey: 'PRIVATE_RECORD_KEY', profile: { ...record.profile, memory: 'PRIVATE_MEMORY' },
        execution: { kind, agentId: kind === 'native' ? 'codex' : '', transport: kind === 'native' ? 'acp' : '',
          nodeHostId: kind === 'node' ? 'node:test' : '', loginDirectory: '/PRIVATE_LOGIN', token: 'PRIVATE_TOKEN' } };
    } });
    const read = adapter.read(target);
    assert.equal(read.execution.kind, kind); assert.equal(read.execution.supported, false); assert.ok(read.execution.reason);
    const saved = adapter.save({ ...target, expectedRevision: read.instance.revision, patch: { name: kind + ' safe edit' } });
    assert.equal(saved.committed, true); assert.equal(saved.execution.supported, false);
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|loginDirectory|apiKey|token|memory/);
  }
  const unsupported = wrapped(f, { effectiveBot(spaceId, botId) { return { ...f.organization.effectiveBot(spaceId, botId), harness: 'unknown' }; } });
  assert.equal(unsupported.read(target).execution.supported, false);
  const unavailable = wrapped(f, { state() {
    const state = f.organization.state(); state.instances[0].unsupportedReason = 'Class release unavailable'; return state;
  } });
  assert.equal(unavailable.read(target).execution.reason, 'Class release unavailable');
});

test('stub: host switch and post-commit provider readback failure are surfaced correctly', () => {
  const f = stubFixture(), target = scope(create(f));
  f.host.open = false;
  assert.throws(() => f.settings.read(target), { code: 'HOST_CLOSED' });
  assert.throws(() => update(f, target, { name: 'Closed' }, 1), { code: 'HOST_CLOSED' });
  f.host.open = true;
  const closing = wrapped(f, {}, { getProviders() { f.host.open = false; return f.host.providers; } });
  assert.throws(() => closing.save({ ...target, expectedRevision: 1, patch: { name: 'Closed before commit' } }), { code: 'HOST_CLOSED' });
  assert.equal(f.organization.instance(target).revision, 1); f.host.open = true;
  let committed = false;
  const cause = Object.assign(new Error('catalog unavailable after save'), { code: 'CATALOG_FAILED' });
  const adapter = wrapped(f, { saveInstance(input) { const saved = f.organization.saveInstance(input); committed = true; return saved; } },
    { getProviders() { if (committed) throw cause; return f.host.providers; } });
  const error = thrown(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'Persisted' } }));
  assert.equal(error.committed, true); assert.equal(error.readbackRequired, true); assert.equal(error.cause, cause);
});

test('stub: supported API harnesses and the current host default follow actual driver selection', () => {
  const f = stubFixture(), target = scope(create(f));
  const previous = process.env.OPENBOT_AGENT_ENGINE;
  try {
    process.env.OPENBOT_AGENT_ENGINE = 'dsh';
    for (const harness of ['dsh', 'pi', 'legacy', '']) {
      assert.deepEqual(update(f, target, { harness }).execution, { kind: 'api', supported: true, reason: '' });
    }
    process.env.OPENBOT_AGENT_ENGINE = 'unknown-test-engine';
    const unsupported = f.settings.read(target);
    assert.equal(unsupported.execution.supported, false); assert.match(unsupported.execution.reason, /Harness/);
    assert.equal(update(f, target, { name: 'Safe edit despite unsupported default' }).committed, true);
    assert.throws(() => update(f, target, { harness: 'unknown' }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  } finally {
    if (previous === undefined) delete process.env.OPENBOT_AGENT_ENGINE; else process.env.OPENBOT_AGENT_ENGINE = previous;
  }
});

test('stub: executable input descriptors and asynchronous host switches cannot reach persistence', () => {
  const f = stubFixture(), target = scope(create(f));
  let called = false;
  const patch = { get name() { called = true; return 'Unexpected'; } };
  assert.throws(() => update(f, target, patch, 1), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.throws(() => f.settings.read({ ...target, get botId() { called = true; return 'analyst'; } }), { code: 'WORKSPACE_INSTANCE_INVALID' });
  assert.equal(called, false);
  const adapter = wrapped(f, {}, { assertOpen: async () => {} });
  assert.throws(() => adapter.read(target), { code: 'WORKSPACE_INSTANCE_INVALID_HOST' });
  assert.throws(() => adapter.save({ ...target, expectedRevision: 1, patch: { name: 'Unexpected' } }), { code: 'WORKSPACE_INSTANCE_INVALID_HOST' });
  assert.equal(f.organization.instance(target).revision, 1);
});
