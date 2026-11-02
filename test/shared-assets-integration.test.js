'use strict';

// Exercise the real organization owner, persistent class releases, instance
// bindings and model-message assembly. The executor is an isolated local stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { FILE_NAME: INSTANCE_FILE } = require('../src/workspace-bot-instance');

const tick = () => new Promise(resolve => setImmediate(resolve));
const wire = input => input.messages.map(message => message.content).join('\n');
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function templates() {
  return [{ id: 'brain', name: 'Harvis', persona: 'BRAIN_PRIVATE_PERSONA' },
    { id: 'analyst', name: 'Data analyst', persona: 'ANALYST_CLASS_DEFAULT', model: 'fixture-model', harness: 'legacy',
      providerId: 'fixture-api', temperature: 0.2, executionLocation: 'local', agent: null,
      messages: [{ role: 'user', text: 'CLASS_PRIVATE_CHAT' }], summary: { text: 'CLASS_PRIVATE_SUMMARY' },
      memory: { profile: 'CLASS_PRIVATE_MEMORY', journal: ['CLASS_PRIVATE_JOURNAL'] },
      files: [{ name: 'class-private.txt', text: 'CLASS_PRIVATE_FILE' }],
      skills: [{ id: 'legacy-private-skill', name: 'Private class skill', desc: 'CLASS_PRIVATE_SKILL' }] },
    { id: 'reviewer', name: 'Reviewer', persona: 'REVIEWER_PRIVATE_PERSONA', model: 'fixture-model', harness: 'legacy' }];
}
async function fixture(t, executor = async () => ({ text: 'FIXTURE_OK' })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-shared-integration-'));
  fs.chmodSync(home, 0o700);
  const host = { bots: templates(), calls: [], pending: [], notifications: 0 };
  const options = { home, getBots: () => host.bots, getPrimaryBotId: () => 'brain', onChanged: () => host.notifications++,
    runText(input) { host.calls.push(input); return executor(input, host); } };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => {
    for (const gate of host.pending) gate.resolve({ text: 'FIXTURE_CLEANUP' });
    try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  return { home, host, get service() { return service; },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); } };
}
function hold(input, host) { const gate = deferred(); gate.input = input; host.pending.push(gate); return gate.promise; }
function create(f, name = 'A') {
  return f.service.createSpace({ name, leaderBotId: 'reviewer', memberBotIds: ['analyst', 'reviewer'] }).spaces.at(-1);
}
function scene(space, botId = 'analyst', mode = 'private') { return { spaceId: space.id, botId, mode }; }
function send(f, space, requestId, botId = 'analyst', mode = 'private') {
  return f.service.send({ ...scene(space, botId, mode), text: requestId, requestId });
}
async function completed(f, run) {
  const result = await f.service.wait(run.runId);
  assert.equal(result.status, 'done', result.error || 'Expected completed workspace run');
  return result;
}
function publication(f, marker = 'V1', extra = {}) {
  return f.service.publishClassAssets({ botId: 'analyst', expectedRevision: f.service.classAssetCatalog({ botId: 'analyst' }).revision,
    knowledge: [{ id: 'method', title: 'General analysis method', text: 'SHARED_KNOWLEDGE_' + marker }],
    skills: [{ id: 'quality', name: 'Quality checks', desc: 'SHARED_SKILL_' + marker }], ...extra });
}
function record(f, space, botId = 'analyst') { return f.service.instance({ spaceId: space.id, botId }); }
function bind(f, space, version, disabledSkillIds = [], extra = {}) {
  return f.service.bindClassAssets({ spaceId: space.id, botId: 'analyst', expectedRevision: record(f, space).revision,
    version, disabledSkillIds, ...extra });
}
function save(f, space, patch) {
  return f.service.saveInstance({ spaceId: space.id, botId: 'analyst', expectedRevision: record(f, space).revision, patch });
}
function profile(f, space, marker) {
  const previous = f.service.profile({ spaceId: space.id });
  previous.profile.goal = marker + '_WORKSPACE_GOAL';
  previous.profile.instructions = marker + '_WORKSPACE_AGREEMENT';
  previous.profile.roles = [{ id: 'analyst-role', name: 'Analyst', instructions: marker + '_WORKSPACE_ROLE' }];
  return f.service.saveProfile({ spaceId: space.id, expectedRevision: previous.revision, profile: previous.profile,
    bindings: { 'analyst-role': 'analyst' } });
}
function remember(f, space, id, kind = 'bot-space', extra = {}) {
  return f.service.memory({ spaceId: space.id, botId: 'analyst',
    command: { type: 'remember', record: { id, kind, text: id + '_MEMORY', ...extra } } });
}
function files(f, space, action, args = {}, botId = 'analyst', caller) {
  return f.service.instanceFiles({ spaceId: space.id, botId, action, ...args }, caller);
}

test('class releases are explicit: old instances stay unbound, new instances pin latest and withdrawn latest does not roll back', async t => {
  const f = await fixture(t), a = create(f, 'Existing A');
  assert.deepEqual(record(f, a).sharedAssets, { version: 0, disabledSkillIds: [] });
  const first = publication(f);
  assert.equal(first.version, 1); assert.equal(record(f, a).sharedAssets.version, 0);
  const b = create(f, 'New B'); assert.equal(record(f, b).sharedAssets.version, 1);
  publication(f, 'V2');
  assert.equal(record(f, a).sharedAssets.version, 0); assert.equal(record(f, b).sharedAssets.version, 1);
  const c = create(f, 'New C'); assert.equal(record(f, c).sharedAssets.version, 2);
  f.service.withdrawClassAssets({ botId: 'analyst', expectedRevision: 2, version: 2 });
  assert.equal(record(f, b).sharedAssets.version, 1);
  assert.match(f.service.effectiveBot(c.id, 'analyst').unsupportedReason, /撤回|不可用/);
  assert.throws(() => send(f, c, 'withdrawn_c'), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  const d = create(f, 'After latest withdrawn');
  assert.equal(record(f, d).sharedAssets.version, 0);
  const afterWithdrawal = f.service.state().instances.find(item => item.instanceId === record(f, b).instanceId);
  assert.equal(afterWithdrawal.sharedAssetsLatestVersion, 2);
  assert.equal(afterWithdrawal.sharedAssetsCatalogRevision, 3);
  assert.equal(afterWithdrawal.sharedAssetsUpdateAvailable, false, 'a withdrawn latest version must not be offered as an upgrade');
  assert.equal(f.service.classAssetCatalog({ botId: 'analyst' }).latestVersion, 2);
  assert.equal(f.service.classAssetRelease({ botId: 'analyst', version: 1 }).version, 1);
  assert.deepEqual(f.host.bots[1].skills, templates()[1].skills);
});

test('actual model messages compose fixed class references, own workspace agreements and private instance context without class or cross-space leaks', async t => {
  const f = await fixture(t); const published = publication(f); const a = create(f, 'A'), b = create(f, 'B');
  profile(f, a, 'ALPHA'); profile(f, b, 'BETA');
  save(f, a, { persona: 'ALPHA_INSTANCE_PERSONA', role: 'ALPHA_INSTANCE_ROLE', style: 'ALPHA_INSTANCE_STYLE',
    skills: [{ id: 'a-custom', name: 'A custom', desc: 'ALPHA_INSTANCE_SKILL' }] });
  save(f, b, { persona: 'BETA_INSTANCE_PERSONA', skills: [{ id: 'b-custom', name: 'B custom', desc: 'BETA_INSTANCE_SKILL' }] });
  remember(f, a, 'ALPHA_PRIVATE'); remember(f, b, 'BETA_PRIVATE'); remember(f, a, 'CLASS_GLOBAL_PRIVATE', 'bot');
  remember(f, a, 'ALPHA_SPACE', 'space', { readerBotIds: ['analyst', 'reviewer'], writerBotIds: ['analyst'] });
  files(f, a, 'write', { name: 'plan.txt', content: 'ALPHA_PRIVATE_FILE', expectedRevision: 0 });
  files(f, b, 'write', { name: 'plan.txt', content: 'BETA_PRIVATE_FILE', expectedRevision: 0 });
  for (const [space, included, excluded] of [[a, 'ALPHA', 'BETA'], [b, 'BETA', 'ALPHA']]) {
    await completed(f, send(f, space, 'compose_' + included));
    const input = f.host.calls.at(-1), text = wire(input);
    assert.match(text, /SHARED_KNOWLEDGE_V1/); assert.match(text, /SHARED_SKILL_V1/);
    assert.match(text, new RegExp(included + '_WORKSPACE_GOAL')); assert.match(text, new RegExp(included + '_WORKSPACE_AGREEMENT'));
    assert.match(text, new RegExp(included + '_WORKSPACE_ROLE')); assert.match(text, new RegExp(included + '_INSTANCE_PERSONA'));
    assert.match(text, new RegExp(included + '_INSTANCE_SKILL')); assert.match(text, new RegExp(included + '_PRIVATE_MEMORY'));
    assert.doesNotMatch(text, new RegExp(excluded + '_(?:WORKSPACE|INSTANCE|PRIVATE|SPACE)'));
    assert.doesNotMatch(text, /CLASS_PRIVATE_|CLASS_GLOBAL_PRIVATE|BRAIN_PRIVATE_PERSONA|REVIEWER_PRIVATE_PERSONA/);
    assert.doesNotMatch(text, /ALPHA_PRIVATE_FILE|BETA_PRIVATE_FILE/); // Files require an explicit private-scoped read.
    const sharedMessage = input.messages.find(message => message.content.includes('明确引用的类共享资料'));
    assert(sharedMessage); assert.match(sharedMessage.content, /"version":1/); assert(sharedMessage.content.includes(published.release.digest));
    assert.equal(input.bot.sharedAssets.version, 1); assert.equal(input.bot.workspaceInstanceId, record(f, space).instanceId);
    assert.deepEqual(input.bot.files, []); assert.deepEqual(input.bot.memory, { profile: '', journal: [] });
  }
  await completed(f, send(f, a, 'shared_group', 'analyst', 'group'));
  const group = wire(f.host.calls.at(-1));
  assert.match(group, /SHARED_KNOWLEDGE_V1|SHARED_SKILL_V1/); assert.match(group, /ALPHA_SPACE_MEMORY/);
  assert.doesNotMatch(group, /ALPHA_PRIVATE_MEMORY|BETA_PRIVATE|PRIVATE_FILE|CLASS_PRIVATE_/);
});

test('instance skills override shared IDs, explicit disabled IDs are enforced and unbinding retains private skills', async t => {
  const f = await fixture(t);
  publication(f, 'V1', { skills: [{ id: 'quality', name: 'Shared quality', desc: 'SHARED_OVERRIDE_ME' },
    { id: 'statistics', name: 'Statistics', desc: 'SHARED_DISABLE_ME' }, { id: 'sources', name: 'Sources', desc: 'SHARED_KEEP_ME' }] });
  const a = create(f, 'A');
  save(f, a, { skills: [{ id: 'quality', name: 'Instance quality', desc: 'INSTANCE_OVERRIDE' },
    { id: 'custom', name: 'Custom', desc: 'INSTANCE_CUSTOM' }] });
  const before = record(f, a);
  assert.throws(() => bind(f, a, 1, ['not-in-release']), { code: 'ORG_INVALID_INPUT' });
  assert.deepEqual(record(f, a), before);
  bind(f, a, 1, ['statistics']);
  assert.deepEqual(f.service.effectiveBot(a.id, 'analyst').skills.map(skill => [skill.id, skill.desc]),
    [['sources', 'SHARED_KEEP_ME'], ['quality', 'INSTANCE_OVERRIDE'], ['custom', 'INSTANCE_CUSTOM']]);
  await completed(f, send(f, a, 'effective_skill_selection'));
  const text = wire(f.host.calls.at(-1));
  assert.match(text, /SHARED_KEEP_ME|INSTANCE_OVERRIDE|INSTANCE_CUSTOM/);
  assert.doesNotMatch(text, /SHARED_OVERRIDE_ME|SHARED_DISABLE_ME|CLASS_PRIVATE_SKILL/);
  const unbound = bind(f, a, 0);
  assert.deepEqual(unbound.sharedAssets, { version: 0, disabledSkillIds: [] });
  assert.deepEqual(f.service.effectiveBot(a.id, 'analyst').skills, unbound.profile.skills);
  await completed(f, send(f, a, 'unbound_skill_selection'));
  assert.doesNotMatch(wire(f.host.calls.at(-1)), /SHARED_KEEP_ME|SHARED_KNOWLEDGE_V1/);
});

test('catalog exposes an available upgrade without applying it; CAS upgrade preserves identity, settings, files, memories and history', async t => {
  const f = await fixture(t); publication(f); const a = create(f, 'A'), b = create(f, 'B');
  save(f, a, { name: 'A custom name', persona: 'A_PRIVATE_PERSONA', model: 'a-private-model', skills: [{ id: 'a', name: 'A', desc: 'A_PRIVATE_SKILL' }] });
  remember(f, a, 'A_PRIVATE'); files(f, a, 'write', { name: 'private.txt', content: 'A_PRIVATE_FILE', expectedRevision: 0 });
  await completed(f, send(f, a, 'old_reference_run'));
  const before = record(f, a), beforeFiles = files(f, a, 'list'), beforeView = f.service.view(scene(a)), beforeClass = JSON.stringify(f.host.bots);
  const oldRelease = f.service.classAssetRelease({ botId: 'analyst', version: 1 });
  publication(f, 'V2');
  const ui = f.service.sharedAssets({ action: 'catalog', spaceId: a.id, botId: 'analyst' });
  assert.equal(ui.binding.version, 1); assert.equal(ui.binding.instanceRevision, before.revision);
  assert.equal(ui.catalog.latestVersion, 2); assert.equal(ui.currentRelease.digest, oldRelease.digest);
  assert.equal(record(f, a).sharedAssets.version, 1); assert.equal(record(f, b).sharedAssets.version, 1);
  const pending = f.service.state().instances.find(item => item.instanceId === before.instanceId);
  assert.equal(pending.sharedAssetsUpdateAvailable, true);
  assert.equal(pending.sharedAssetsLatestVersion, 2);
  assert.equal(pending.sharedAssetsCatalogRevision, 2);
  const upgraded = bind(f, a, 2);
  assert.equal(upgraded.revision, before.revision + 1); assert.equal(upgraded.instanceId, before.instanceId);
  assert.deepEqual(upgraded.profile, before.profile); assert.deepEqual(upgraded.execution, before.execution);
  assert.equal(record(f, b).sharedAssets.version, 1);
  const afterUpgrade = f.service.state().instances;
  assert.equal(afterUpgrade.find(item => item.instanceId === before.instanceId).sharedAssetsUpdateAvailable, false);
  assert.equal(afterUpgrade.find(item => item.instanceId === before.instanceId).sharedAssetsLatestVersion, 2);
  assert.equal(afterUpgrade.find(item => item.instanceId === before.instanceId).sharedAssetsCatalogRevision, 2);
  assert.equal(afterUpgrade.find(item => item.instanceId === record(f, b).instanceId).sharedAssetsUpdateAvailable, true);
  assert.throws(() => bind(f, a, 1, [], { expectedRevision: before.revision }), { code: 'STALE_REVISION' });
  assert.deepEqual(files(f, a, 'list'), beforeFiles); assert.equal(files(f, a, 'read', { name: 'private.txt' }).content, 'A_PRIVATE_FILE');
  assert.deepEqual(f.service.view(scene(a)), beforeView); assert.equal(JSON.stringify(f.host.bots), beforeClass);
  assert.deepEqual(f.service.classAssetRelease({ botId: 'analyst', version: 1 }), oldRelease);
  await completed(f, send(f, a, 'upgraded_reference_run'));
  const latest = f.host.calls.at(-1), shared = latest.messages.find(message => message.content.includes('明确引用的类共享资料'));
  assert.match(shared.content, /SHARED_KNOWLEDGE_V2/); assert.doesNotMatch(shared.content, /SHARED_KNOWLEDGE_V1/);
  assert.equal(latest.bot.model, 'a-private-model'); assert.match(wire(latest), /A_PRIVATE_PERSONA|A_PRIVATE_SKILL|A_PRIVATE_MEMORY/);
});

test('publishing a newer release leaves an active old-version model turn valid', async t => {
  const f = await fixture(t, hold); publication(f); const a = create(f, 'A');
  const run = send(f, a, 'held_v1'); await tick(); const request = f.host.calls.at(-1);
  assert.equal(request.bot.sharedAssets.version, 1); publication(f, 'V2');
  assert.equal(request.signal.aborted, false); assert.doesNotThrow(() => request.beforeModel());
  f.host.pending[0].resolve({ text: 'V1_VALID_COMPLETION' }); await completed(f, run);
  assert.equal(record(f, a).sharedAssets.version, 1);
  assert(f.service.view(scene(a)).messages.some(message => message.text === 'V1_VALID_COMPLETION'));
});

test('binding a new reference cancels only that instance old private/group turns and rejects late results', async t => {
  const f = await fixture(t, hold); publication(f); const a = create(f, 'A'), b = create(f, 'B'); publication(f, 'V2');
  const oldPrivate = send(f, a, 'a_private'), oldGroup = send(f, a, 'a_group', 'analyst', 'group');
  const otherSpace = send(f, b, 'b_private'), otherBot = send(f, a, 'reviewer_private', 'reviewer');
  await tick(); assert.equal(f.host.calls.length, 4);
  bind(f, a, 2);
  for (const [run, cancelled] of [[oldPrivate, true], [oldGroup, true], [otherSpace, false], [otherBot, false]]) {
    const input = f.host.calls.find(item => item.runId === run.runId);
    assert.equal(input.signal.aborted, cancelled);
    if (cancelled) assert.throws(() => input.beforeModel(), { code: 'ORG_CANCELLED' });
    else assert.doesNotThrow(() => input.beforeModel());
  }
  for (const gate of f.host.pending) gate.resolve({ text: [oldPrivate.runId, oldGroup.runId].includes(gate.input.runId) ? 'STALE_BIND_RESULT' : 'OTHER_INSTANCE_VALID' });
  assert.equal((await f.service.wait(oldPrivate.runId)).status, 'cancelled'); assert.equal((await f.service.wait(oldGroup.runId)).status, 'cancelled');
  await completed(f, otherSpace); await completed(f, otherBot);
  assert(!f.service.view(scene(a)).messages.some(message => message.text === 'STALE_BIND_RESULT'));
  assert(!f.service.view(scene(a, 'analyst', 'group')).messages.some(message => message.text === 'STALE_BIND_RESULT'));
});

test('withdrawing a version stops every bound old turn, preserves other releases and permits explicit recovery by unbinding', async t => {
  const f = await fixture(t, hold); publication(f); const a = create(f, 'A'), b = create(f, 'B');
  publication(f, 'V2'); const c = create(f, 'C');
  const oldA = send(f, a, 'withdraw_a'), oldB = send(f, b, 'withdraw_b'), currentC = send(f, c, 'keep_c');
  const reviewer = send(f, a, 'keep_reviewer', 'reviewer'); await tick();
  f.service.withdrawClassAssets({ botId: 'analyst', expectedRevision: 2, version: 1 });
  for (const [run, expected] of [[oldA, true], [oldB, true], [currentC, false], [reviewer, false]]) {
    const request = f.host.calls.find(input => input.runId === run.runId); assert.equal(request.signal.aborted, expected);
    if (!expected) assert.doesNotThrow(() => request.beforeModel());
  }
  for (const gate of f.host.pending) gate.resolve({ text: [oldA.runId, oldB.runId].includes(gate.input.runId) ? 'WITHDRAWN_LATE_RESULT' : 'CURRENT_RELEASE_VALID' });
  assert.equal((await f.service.wait(oldA.runId)).status, 'cancelled'); assert.equal((await f.service.wait(oldB.runId)).status, 'cancelled');
  await completed(f, currentC); await completed(f, reviewer);
  assert.throws(() => send(f, a, 'blocked_withdrawn'), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
  assert(!f.service.view(scene(a)).messages.some(message => message.text === 'WITHDRAWN_LATE_RESULT'));
  const ui = f.service.sharedAssets({ action: 'catalog', spaceId: a.id, botId: 'analyst' });
  assert.equal(ui.bindingError, 'CLASS_ASSETS_REVOKED'); assert.equal(ui.currentRelease, null);
  bind(f, a, 0); const recovered = send(f, a, 'explicit_unbound_recovery'); await tick();
  assert.equal(f.host.calls.at(-1).bot.sharedAssets.version, 0);
  f.host.pending.at(-1).resolve({ text: 'EXPLICIT_RECOVERY_VALID' }); await completed(f, recovered);
});

test('reference and private file/memory contents survive restart while old record migration stays unbound', async t => {
  const f = await fixture(t); const a = create(f, 'Legacy A');
  remember(f, a, 'A_PERSISTED'); files(f, a, 'write', { name: 'notes.txt', content: 'A_PERSISTED_FILE', expectedRevision: 0 });
  publication(f);
  const aId = record(f, a).instanceId;
  await f.service.close();
  const saved = JSON.parse(fs.readFileSync(path.join(f.home, INSTANCE_FILE), 'utf8'));
  for (const item of saved.records) delete item.sharedAssets;
  fs.writeFileSync(path.join(f.home, INSTANCE_FILE), JSON.stringify(saved), { mode: 0o600 });
  await f.reopen();
  assert.equal(record(f, a).instanceId, aId); assert.deepEqual(record(f, a).sharedAssets, { version: 0, disabledSkillIds: [] });
  assert.equal(files(f, a, 'read', { name: 'notes.txt' }).content, 'A_PERSISTED_FILE');
  assert(f.service.view(scene(a)).memories.some(item => item.id === 'A_PERSISTED'));
  const b = create(f, 'Fresh B'); assert.equal(record(f, b).sharedAssets.version, 1);
  bind(f, a, 1); const before = record(f, a);
  await f.reopen(); assert.deepEqual(record(f, a), before);
  assert.equal(f.service.classAssetRelease({ botId: 'analyst', version: 1 }).knowledge[0].text, 'SHARED_KNOWLEDGE_V1');
  await completed(f, send(f, a, 'persisted_shared_context'));
  assert.match(wire(f.host.calls.at(-1)), /SHARED_KNOWLEDGE_V1|A_PERSISTED_MEMORY/);
});

test('managed files are instance-private, never seed from class files and retain independent same-name contents after upgrade/restart', async t => {
  const f = await fixture(t); publication(f); const a = create(f, 'A'), b = create(f, 'B');
  assert.deepEqual(files(f, a, 'list').files, []); assert.deepEqual(files(f, b, 'list').files, []);
  const aRecord = record(f, a), bRecord = record(f, b); assert.notEqual(aRecord.instanceId, bRecord.instanceId);
  files(f, a, 'write', { name: 'result.txt', content: 'A_RESULT_FILE', expectedRevision: 0 });
  assert.throws(() => files(f, b, 'read', { name: 'result.txt' }), { code: 'INSTANCE_FILES_NOT_FOUND' });
  assert.throws(() => files(f, a, 'read', { name: 'result.txt' }, 'reviewer'), { code: 'INSTANCE_FILES_NOT_FOUND' });
  files(f, b, 'write', { name: 'result.txt', content: 'B_RESULT_FILE', expectedRevision: 0 });
  assert.equal(files(f, a, 'read', { name: 'result.txt' }).content, 'A_RESULT_FILE');
  assert.equal(files(f, b, 'read', { name: 'result.txt' }).content, 'B_RESULT_FILE');
  assert.equal(record(f, a).revision, aRecord.revision); // Files have their own revision.
  const metadata = files(f, a, 'list'); assert.equal(metadata.files[0].name, 'result.txt');
  assert.doesNotMatch(JSON.stringify(metadata), /A_RESULT_FILE|B_RESULT_FILE|CLASS_PRIVATE_FILE|\.blob|filesDir|rootDir/);
  publication(f, 'V2'); bind(f, a, 2); await f.reopen();
  assert.equal(files(f, a, 'read', { name: 'result.txt' }).content, 'A_RESULT_FILE');
  assert.equal(files(f, b, 'read', { name: 'result.txt' }).content, 'B_RESULT_FILE');
  assert.deepEqual(f.host.bots[1].files, templates()[1].files);
});

test('private file writes stop only private turns of that instance, leave group context unchanged and reject old content results', async t => {
  const f = await fixture(t, hold); publication(f); const a = create(f, 'A'), b = create(f, 'B');
  const own = send(f, a, 'own_file_turn'), group = send(f, a, 'group_file_turn', 'analyst', 'group');
  const cross = send(f, b, 'cross_file_turn'), reviewer = send(f, a, 'reviewer_file_turn', 'reviewer'); await tick();
  files(f, a, 'write', { name: 'local.txt', content: 'ONLY_A_PRIVATE_FILE', expectedRevision: 0 });
  for (const [run, aborted] of [[own, true], [group, false], [cross, false], [reviewer, false]]) {
    const request = f.host.calls.find(input => input.runId === run.runId); assert.equal(request.signal.aborted, aborted);
    if (!aborted) assert.doesNotThrow(() => request.beforeModel());
  }
  for (const gate of f.host.pending) gate.resolve({ text: gate.input.runId === own.runId ? 'STALE_FILE_RESULT' : 'UNRELATED_TURN_VALID' });
  assert.equal((await f.service.wait(own.runId)).status, 'cancelled'); await completed(f, group); await completed(f, cross); await completed(f, reviewer);
  assert(!f.service.view(scene(a)).messages.some(message => message.text === 'STALE_FILE_RESULT'));
  assert.doesNotMatch(wire(f.host.calls.find(input => input.runId === group.runId)), /ONLY_A_PRIVATE_FILE/);
});

test('unknown versions, nonmembers and file path arguments fail without changing reference or publishing private state', async t => {
  const f = await fixture(t); publication(f); const a = create(f, 'A'), before = record(f, a);
  assert.throws(() => bind(f, a, 99), { code: 'CLASS_ASSETS_NOT_FOUND' }); assert.deepEqual(record(f, a), before);
  assert.throws(() => f.service.sharedAssets({ action: 'catalog', spaceId: a.id, botId: 'brain' }), { code: 'ORG_SCOPE_DENIED' });
  assert.throws(() => files(f, a, 'write', { name: '../private.txt', content: 'PRIVATE', expectedRevision: 0 }), { code: 'INSTANCE_FILES_INVALID' });
  assert.throws(() => files(f, a, 'read', { name: 'class-private.txt' }), { code: 'INSTANCE_FILES_NOT_FOUND' });
  assert.deepEqual(files(f, a, 'list').files, []);
  assert.doesNotMatch(JSON.stringify(f.service.classAssetRelease({ botId: 'analyst', version: 1 })), /CLASS_PRIVATE_/);
});

test('bounded shared-knowledge context reports omissions without mixing private memories into the release', async t => {
  const f = await fixture(t);
  publication(f, 'large', { knowledge: Array.from({ length: 3 }, (_, index) => ({ id: 'reference_' + index,
    title: 'Reference ' + index, text: 'REFERENCE_' + index + '_' + 'x'.repeat(6900) })), skills: [] });
  const a = create(f, 'A'); remember(f, a, 'A_NOT_PUBLISHED');
  await completed(f, send(f, a, 'bounded_knowledge'));
  const shared = f.host.calls.at(-1).messages.find(message => message.content.includes('明确引用的类共享资料'));
  assert(shared); assert.match(shared.content, /REFERENCE_0_|REFERENCE_1_/); assert.doesNotMatch(shared.content, /REFERENCE_2_/);
  assert.match(shared.content, /"omittedKnowledge":1/);
  const full = f.service.classAssetRelease({ botId: 'analyst', version: 1 }); assert.equal(full.knowledge.length, 3);
  assert.doesNotMatch(JSON.stringify(full), /A_NOT_PUBLISHED/);
  assert.match(wire(f.host.calls.at(-1)), /A_NOT_PUBLISHED_MEMORY/);
});

for (const operation of ['files', 'bind', 'withdraw']) {
  test(operation + ': a failed conversation receipt preserves the already committed mutation and requires readback', async t => {
    const f = await fixture(t, hold); publication(f); const a = create(f, 'Receipt failure');
    const before = record(f, a);
    if (operation === 'bind') publication(f, 'V2');
    const run = send(f, a, 'receipt_failure_' + operation);
    const settled = f.service.wait(run.runId).then(value => ({ value }), error => ({ error }));
    await tick();
    assert.equal(f.host.pending.length, 1, 'the real executor is suspended inside this caller run');
    assert.equal(f.host.pending[0].input.runId, run.runId);
    const conversationsFile = fs.realpathSync(path.join(f.home, 'conversations.json'));
    const conversationsBefore = fs.readFileSync(conversationsFile), rename = fs.renameSync;
    let injected = 0, caught;
    // This synchronous window affects only the final conversation receipt.
    // Class releases, bindings, blobs and manifests keep their normal writes.
    fs.renameSync = function (source, destination) {
      if (destination === conversationsFile) {
        injected++;
        throw Object.assign(new Error('fixture conversation rename failed'), { code: 'EIO' });
      }
      return rename.apply(fs, arguments);
    };
    try {
      if (operation === 'files') {
        files(f, a, 'write', { name: 'committed.txt', content: 'ALREADY_COMMITTED_FILE', expectedRevision: 0 }, 'analyst', { runId: run.runId });
      } else if (operation === 'bind') {
        f.service.bindClassAssets({ spaceId: a.id, botId: 'analyst', expectedRevision: before.revision, version: 2 }, { runId: run.runId });
      } else {
        f.service.withdrawClassAssets({ botId: 'analyst', expectedRevision: 1, version: 1 }, { runId: run.runId });
      }
    } catch (error) { caught = error; }
    finally { fs.renameSync = rename; }
    assert.equal(injected, 1, 'only acknowledgeConfiguration attempted the failing conversation rename');
    assert.deepEqual(fs.readFileSync(conversationsFile), conversationsBefore, 'the conversation receipt was not committed');
    if (operation === 'files') {
      const dir = path.join(f.home, 'instance-files', before.instanceId);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      const entry = manifest.files.find(item => item.name === 'committed.txt');
      assert(entry); assert.equal(entry.revision, 1); assert.equal(entry.deleted, false);
      assert.equal(fs.readFileSync(path.join(dir, 'files', entry.blob), 'utf8'), 'ALREADY_COMMITTED_FILE');
    } else if (operation === 'bind') {
      const saved = JSON.parse(fs.readFileSync(path.join(f.home, INSTANCE_FILE), 'utf8'));
      const instance = saved.records.find(item => item.instanceId === before.instanceId);
      assert.equal(instance.sharedAssets.version, 2); assert.equal(instance.revision, before.revision + 1);
      assert.deepEqual(instance.profile, before.profile);
    } else {
      const saved = JSON.parse(fs.readFileSync(path.join(f.home, 'bot-class-assets.json'), 'utf8'));
      const bot = saved.records.find(item => item.botId === 'analyst');
      assert.equal(bot.revision, 2); assert.equal(bot.releases[0].revoked, true);
      assert.equal(bot.releases[0].knowledge[0].text, 'SHARED_KNOWLEDGE_V1', 'withdrawal retains the immutable release content');
    }
    assert(caught, 'the owner must report the failed conversation receipt');
    assert.equal(caught.code, 'ORG_RECOVERY_REQUIRED');
    assert.equal(caught.committed, true, 'failure to write the conversation must not erase the durable asset commit');
    assert.equal(caught.readbackRequired, true);
    assert.equal(f.host.pending[0].input.signal.aborted, true);
    assert.throws(() => f.service.state(), { code: 'ORG_RECOVERY_REQUIRED' });
    f.host.pending[0].resolve({ text: 'RECEIPT_FAILURE_LATE_RESULT' });
    await settled;
    await f.reopen();
    if (operation === 'files') assert.equal(files(f, a, 'read', { name: 'committed.txt' }).content, 'ALREADY_COMMITTED_FILE');
    else if (operation === 'bind') assert.equal(record(f, a).sharedAssets.version, 2);
    else assert.throws(() => f.service.classAssetRelease({ botId: 'analyst', version: 1 }), { code: 'CLASS_ASSETS_REVOKED' });
    assert(!f.service.view(scene(a)).messages.some(message => message.text === 'RECEIPT_FAILURE_LATE_RESULT'));
  });
}
