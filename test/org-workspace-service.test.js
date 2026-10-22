'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService, FILE_NAME, SCHEMA, normalizeDocument } = require('../src/org-workspace-service');
const { openOrgMemoryStore } = require('../src/org-memory-store');

const copy = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function bots() {
  return [{ id: 'brain', name: 'HarvisBrain', persona: 'BRAIN_PRIVATE_PERSONA' },
    { id: 'worker', name: 'ScoutBot', persona: 'OWN_PERSONA', model: 'test-model', providerId: 'local-test', harness: 'legacy',
      messages: [{ role: 'user', text: 'LEGACY_CHAT_LEAK' }], summary: { text: 'LEGACY_SUMMARY_LEAK' },
      memory: { profile: 'LEGACY_MEMORY_LEAK', journal: ['LEGACY_JOURNAL_LEAK'] },
      files: [{ name: 'secret.txt', text: 'LEGACY_FILE_LEAK' }], skills: [{ name: 'secret', body: 'LEGACY_SKILL_LEAK' }] },
    { id: 'reviewer', name: 'VerifyBot', persona: 'REVIEWER_PRIVATE_PERSONA' }];
}
async function fixture(t, runText = async () => ({ text: 'OK' })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-org-workspaces-'));
  const host = { bots: bots(), primary: 'brain', calls: [], notifications: 0 };
  const options = { home, getBots: () => host.bots, getPrimaryBotId: () => host.primary,
    runText: async input => { host.calls.push(input); return runText(input); }, onChanged: () => host.notifications++ };
  let service = await openOrgWorkspaceService(options);
  const result = { home, host, get service() { return service; },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); return service; }, options };
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return result;
}
function create(service, name = '工程', memberBotIds = ['worker', 'reviewer']) {
  const state = service.createSpace({ name, leaderBotId: memberBotIds[0], memberBotIds });
  return state.spaces.at(-1);
}
function scene(space, mode = 'private', botId = 'worker') { return { spaceId: space.id, botId, mode }; }
function send(service, space, requestId, text = requestId, mode = 'private', botId = 'worker') {
  return service.send({ ...scene(space, mode, botId), requestId, text });
}
const content = input => input.messages.map(message => message.content).join('\n');
function remember(service, space, id, kind = 'bot-space', extra = {}, botId = 'worker') {
  return service.memory({ spaceId: space.id, botId,
    command: { type: 'remember', record: { id, kind, text: id + '_MEMORY', ...extra } } });
}

test('owner group messages persist trusted human source without starting a model and deduplicate across restart', async t => {
  const f = await fixture(t);
  const a = create(f.service, '团队 A'), b = create(f.service, '团队 B');
  const request = { spaceId: a.id, botId: 'worker', text: '<b>本人同步工作</b>', requestId: 'human-one' };
  const receipt = f.service.postMessage(request);
  assert.equal(f.host.calls.length, 0);
  const view = f.service.view(scene(a, 'group'));
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].role, 'user');
  assert.equal(view.messages[0].speakerBotId, null);
  assert.equal(view.messages[0].text, request.text);
  assert.equal(view.runs[0].kind, 'human-message');
  assert.deepEqual(f.service.view(scene(b, 'group')).messages, []);
  await f.reopen();
  assert.deepEqual(f.service.postMessage(request), { runId: receipt.runId, duplicate: true });
  assert.equal(f.host.calls.length, 0);
  assert.throws(() => f.service.send({ ...request, mode: 'group' }), { code: 'ORG_REQUEST_CONFLICT' });
  assert.throws(() => f.service.postMessage({ ...request, text: '另一条内容' }), { code: 'ORG_REQUEST_CONFLICT' });
  assert.throws(() => f.service.postMessage({ ...request, requestId: 'spoof', authorType: 'ai' }), { code: 'ORG_INVALID_INPUT' });
  const sent = send(f.service, a, 'real-answer', '请回复', 'group');
  await f.service.wait(sent.runId);
  assert.equal(f.host.calls.length, 1);
  assert.match(content(f.host.calls[0]), /本人同步工作/);
  const broken = JSON.parse(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'));
  broken.conversations[0].messages.push({ ...broken.conversations[0].messages[0], id: 'fake_ai', role: 'assistant', speakerBotId: 'worker' });
  assert.throws(() => normalizeDocument(broken), { code: 'ORG_RECOVERY_REQUIRED' });
});

test('initializes from actual identities without spaces or legacy Bot data, persists private files and deduplicates after restart', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.service.state().spaces, []);
  assert.deepEqual(f.service.state().bots.map(bot => bot.id), ['brain', 'worker', 'reviewer']);
  const space = create(f.service);
  const result = send(f.service, space, 'first', 'Hello @secret.txt');
  assert.equal(result.duplicate, false);
  assert.equal((await f.service.wait(result.runId)).status, 'done');
  const request = f.host.calls[0];
  assert.deepEqual(Object.keys(request.scope).sort(), ['botId', 'conversationId', 'mode', 'orgSpaceId']);
  assert.equal(request.scope.orgSpaceId, space.id);
  assert(request.messages.every(message => ['system', 'user', 'assistant'].includes(message.role) && typeof message.content === 'string'));
  assert.match(content(request), /OWN_PERSONA/);
  assert.doesNotMatch(content(request), /LEGACY_|BRAIN_PRIVATE_PERSONA|REVIEWER_PRIVATE_PERSONA/);
  assert.deepEqual(request.bot.messages, []);
  assert.equal(request.bot.summary, null);
  const before = f.service.view(scene(space));
  assert.deepEqual(before.messages.map(message => message.role), ['user', 'assistant']);
  assert.deepEqual(before.messages[0].readerBotIds, ['worker']);
  assert.equal(fs.statSync(f.home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(f.home, FILE_NAME)).mode & 0o777, 0o600);
  await f.reopen();
  assert.deepEqual(f.service.view(scene(space)).messages, before.messages);
  assert.deepEqual(send(f.service, space, 'first', 'Hello @secret.txt'), { runId: result.runId, duplicate: true });
  assert.equal(f.host.calls.length, 1);
  assert.throws(() => send(f.service, space, 'first', 'different'), { code: 'ORG_REQUEST_CONFLICT' });
});

test('two spaces execute concurrently and keep captured destinations, histories and returns', async t => {
  const pending = new Map();
  const f = await fixture(t, input => { const promise = deferred(); pending.set(input.scope.orgSpaceId, promise); return promise.promise; });
  const engineering = create(f.service, '工程'), dining = create(f.service, '餐厅');
  const first = send(f.service, engineering, 'engineering_one', 'ENGINEERING_ONLY');
  const second = send(f.service, dining, 'dining_one', 'DINING_ONLY');
  await tick();
  assert.equal(f.host.calls.length, 2);
  f.service.view(scene(dining));
  pending.get(dining.id).resolve({ text: 'DINING_RESULT' });
  pending.get(engineering.id).resolve({ text: 'ENGINEERING_RESULT' });
  assert.equal((await f.service.wait(first.runId)).status, 'done');
  assert.equal((await f.service.wait(second.runId)).status, 'done');
  assert.deepEqual(f.service.view(scene(engineering)).messages.map(message => message.text), ['ENGINEERING_ONLY', 'ENGINEERING_RESULT']);
  assert.deepEqual(f.service.view(scene(dining)).messages.map(message => message.text), ['DINING_ONLY', 'DINING_RESULT']);
  assert.doesNotMatch(content(f.host.calls.find(input => input.scope.orgSpaceId === engineering.id)), /DINING_ONLY/);
  assert.doesNotMatch(content(f.host.calls.find(input => input.scope.orgSpaceId === dining.id)), /ENGINEERING_ONLY/);
});

test('group/private histories and private/shared/space memory use separate audiences', async t => {
  const f = await fixture(t);
  const engineering = create(f.service), dining = create(f.service, '餐厅');
  remember(f.service, engineering, 'globalprivate', 'bot');
  remember(f.service, engineering, 'engineeringprivate');
  remember(f.service, dining, 'diningprivate');
  remember(f.service, engineering, 'spacewide', 'space');
  remember(f.service, engineering, 'limitedshared', 'shared', { readerBotIds: ['worker'] });
  remember(f.service, engineering, 'allshared', 'shared', { readerBotIds: ['worker', 'reviewer'] });
  const p = send(f.service, engineering, 'private_one', 'PRIVATE_ONLY'); await f.service.wait(p.runId);
  const g = send(f.service, engineering, 'group_one', 'GROUP_ONLY', 'group'); await f.service.wait(g.runId);
  const d = send(f.service, dining, 'dining_one', 'DINING_ONLY'); await f.service.wait(d.runId);
  const [privateRequest, groupRequest, diningRequest] = f.host.calls;
  assert.doesNotMatch(content(privateRequest), /globalprivate_MEMORY/);
  assert.match(content(privateRequest), /engineeringprivate_MEMORY/);
  assert.doesNotMatch(content(privateRequest), /diningprivate_MEMORY/);
  assert.match(content(groupRequest), /spacewide_MEMORY/);
  assert.match(content(groupRequest), /allshared_MEMORY/);
  assert.doesNotMatch(content(groupRequest), /globalprivate_MEMORY|engineeringprivate_MEMORY|limitedshared_MEMORY|PRIVATE_ONLY/);
  assert.doesNotMatch(content(diningRequest), /globalprivate_MEMORY/);
  assert.match(content(diningRequest), /diningprivate_MEMORY/);
  assert.doesNotMatch(content(diningRequest), /engineeringprivate_MEMORY|GROUP_ONLY|PRIVATE_ONLY|allshared_MEMORY/);
  const groupView = f.service.view(scene(engineering, 'group'));
  assert.deepEqual(groupView.memories.map(record => record.id).sort(), ['allshared', 'spacewide']);
  assert.deepEqual(groupView.messages[0].readerBotIds, ['worker', 'reviewer']);
  assert.notEqual(groupView.conversationId, f.service.view(scene(engineering)).conversationId);
});

test('group Bot peers receive public identity and shared conversation, never another Bot persona', async t => {
  const f = await fixture(t, async input => ({ text: input.bot.id + '_ANSWER' }));
  const space = create(f.service);
  await f.service.wait(send(f.service, space, 'worker_group', 'FIRST_QUESTION', 'group').runId);
  await f.service.wait(send(f.service, space, 'reviewer_group', 'SECOND_QUESTION', 'group', 'reviewer').runId);
  const second = f.host.calls[1];
  assert.match(content(second), /worker_ANSWER/);
  assert.match(content(second), /REVIEWER_PRIVATE_PERSONA/);
  assert.doesNotMatch(content(second), /OWN_PERSONA|BRAIN_PRIVATE_PERSONA|LEGACY_/);
  assert(second.messages.some(message => message.role === 'user' && message.content.includes('[worker] worker_ANSWER')));
});

test('memory revocation invalidates the captured revision and suppresses late model results', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  const space = create(f.service);
  remember(f.service, space, 'shared', 'shared', { readerBotIds: ['worker', 'reviewer'] });
  const result = send(f.service, space, 'before_revoke', 'QUESTION', 'group');
  await tick();
  assert.match(content(f.host.calls[0]), /shared_MEMORY/);
  f.service.memory({ spaceId: space.id, botId: 'worker', command: { type: 'set-access', id: 'shared', expectedVersion: 1,
    readerBotIds: ['worker'], writerBotIds: ['worker'], allowedOrgSpaceIds: [space.id] } });
  assert.throws(() => f.host.calls[0].beforeModel(), { code: 'ORG_CONTEXT_CHANGED' });
  pending.resolve({ text: 'LATE_SECRET_RESULT' });
  const final = await f.service.wait(result.runId);
  assert.equal(final.status, 'failed');
  assert.deepEqual(f.service.view(scene(space, 'group')).messages.map(message => message.text), ['QUESTION']);
  assert.deepEqual(f.service.view(scene(space, 'group')).memories, []);
});

test('stop before execution prevents model call; stop during execution aborts and never commits late output or retries', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  const space = create(f.service);
  const first = send(f.service, space, 'cancel_before');
  f.service.stop({ runId: first.runId });
  assert.equal((await f.service.wait(first.runId)).status, 'cancelled');
  assert.equal(f.host.calls.length, 0);
  assert.equal(send(f.service, space, 'cancel_before').duplicate, true);
  const second = send(f.service, space, 'cancel_during');
  await tick();
  assert.throws(() => send(f.service, space, 'busy'), { code: 'ORG_CONVERSATION_BUSY' });
  f.service.stop({ runId: second.runId });
  assert.equal(f.host.calls[0].signal.aborted, true);
  assert.throws(() => send(f.service, space, 'busy_until_real_exit'), { code: 'ORG_CONVERSATION_BUSY' });
  pending.resolve({ text: 'IGNORED_AFTER_CANCEL' });
  assert.equal((await f.service.wait(second.runId)).status, 'cancelled');
  assert(f.service.view(scene(space)).messages.every(message => message.role === 'user'));
  await f.reopen();
  assert.equal(send(f.service, space, 'cancel_during').duplicate, true);
  assert.equal(f.host.calls.length, 1);
});

test('startup marks unfinished persisted runs interrupted and never replays model work', async t => {
  const f = await fixture(t);
  const space = create(f.service);
  const run = send(f.service, space, 'old_run'); await f.service.wait(run.runId);
  await f.service.close();
  const file = path.join(f.home, FILE_NAME), document = JSON.parse(fs.readFileSync(file, 'utf8'));
  document.runs[0].status = 'running'; document.runs[0].endedAt = 0;
  document.conversations[0].messages = document.conversations[0].messages.filter(message => message.role === 'user');
  fs.writeFileSync(file, JSON.stringify(document), { mode: 0o600 });
  await f.reopen();
  assert.equal((await f.service.wait(run.runId)).status, 'interrupted');
  assert.equal(send(f.service, space, 'old_run').duplicate, true);
  assert.equal(f.host.calls.length, 1);
});

test('new native, workspace-bound and Node instances are explicit unsupported paths, never an API fallback', async t => {
  const f = await fixture(t);
  const cases = [
    [{ agent: { id: 'codex', transport: 'cli' } }, 'native'],
    [{ workspaceBinding: { workspaceId: 'remote' } }, 'native'],
    [{ agentWorkspaceNeedsSetup: true }, 'native'],
    [{ executionLocation: 'node', nodeHostId: 'node-one' }, 'node'],
    [{ executionLocation: 'remote' }, 'node']
  ];
  for (const [index, [extra, kind]] of cases.entries()) {
    // Joining freezes execution declarations. A later class edit must not
    // retroactively change an already-created API instance into a native one.
    f.host.bots[1] = { ...bots()[1], ...extra };
    const space = create(f.service, 'unsupported-' + index);
    assert.equal(f.service.instance({ spaceId: space.id, botId: 'worker' }).execution.kind, kind);
    const effective = f.service.effectiveBot(space.id, 'worker');
    if (kind === 'native') assert(effective.agent.id);
    else assert.equal(effective.executionLocation, 'node');
    assert.throws(() => send(f.service, space, 'unsupported_' + index), { code: 'ORG_EXECUTOR_UNSUPPORTED' });
    assert.deepEqual(f.service.view(scene(space)).messages, []);
  }
  assert.equal(f.host.calls.length, 0);
});

test('class model edits leave a frozen instance running; its own model edit cancels old output and missing members invalidate their scope', async t => {
  const pending = [];
  const f = await fixture(t, input => { const gate = deferred(); pending.push({ ...gate, input }); return gate.promise; });
  const space = create(f.service);
  try {
    const original = f.service.instance({ spaceId: space.id, botId: 'worker' });
    const first = send(f.service, space, 'class_config_change'); await tick();
    assert.equal(f.host.calls[0].bot.model, 'test-model');
    f.host.bots[1].model = 'changed-class-model';
    assert.equal(f.host.calls[0].beforeModel(), true);
    assert.equal(f.host.calls[0].signal.aborted, false);
    assert.deepEqual(f.service.instance({ spaceId: space.id, botId: 'worker' }), original);
    pending[0].resolve({ text: 'FROZEN_MODEL_VALID_ANSWER' });
    assert.equal((await f.service.wait(first.runId)).status, 'done');

    const second = send(f.service, space, 'instance_config_change'); await tick();
    assert.equal(f.host.calls[1].bot.model, 'test-model');
    const saved = f.service.saveInstance({ spaceId: space.id, botId: 'worker', expectedRevision: original.revision,
      patch: { model: 'changed-instance-model' } });
    assert.equal(saved.revision, original.revision + 1);
    assert.equal(saved.instanceId, original.instanceId);
    assert.equal(f.host.calls[1].signal.aborted, true);
    assert.throws(() => f.host.calls[1].beforeModel(), { code: 'ORG_CANCELLED' });
    pending[1].resolve({ text: 'STALE_INSTANCE_ANSWER' });
    assert.equal((await f.service.wait(second.runId)).status, 'cancelled');
    assert.doesNotMatch(JSON.stringify(f.service.view(scene(space))), /STALE_INSTANCE_ANSWER/);

    const third = send(f.service, space, 'after_instance_change'); await tick();
    assert.equal(f.host.calls[2].bot.model, 'changed-instance-model');
    pending[2].resolve({ text: 'NEW_INSTANCE_VALID_ANSWER' });
    assert.equal((await f.service.wait(third.runId)).status, 'done');
    assert.match(JSON.stringify(f.service.view(scene(space))), /FROZEN_MODEL_VALID_ANSWER/);
    assert.match(JSON.stringify(f.service.view(scene(space))), /NEW_INSTANCE_VALID_ANSWER/);

    const group = send(f.service, space, 'before_member_removed', 'GROUP_BEFORE_REMOVAL', 'group'); await tick();
    f.host.bots = f.host.bots.filter(bot => bot.id !== 'reviewer');
    assert.throws(() => f.host.calls[3].beforeModel(), { code: 'ORG_SPACE_UNAVAILABLE' });
    pending[3].resolve({ text: 'REMOVED_MEMBER_LATE_ANSWER' });
    assert.equal((await f.service.wait(group.runId)).status, 'failed');
    assert.doesNotMatch(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'), /REMOVED_MEMBER_LATE_ANSWER/);
    assert.throws(() => send(f.service, space, 'missing_group', 'test', 'group'), { code: 'ORG_SPACE_UNAVAILABLE' });
    assert.throws(() => f.service.view(scene(space, 'private', 'reviewer')), { code: 'ORG_BOT_UNAVAILABLE' });
    assert.equal(f.host.calls.length, 4);
  } finally {
    // Failed assertions must not leave a non-cooperative executor pending in
    // fixture.close(), which deliberately waits for the real executor exit.
    for (const gate of pending) gate.resolve({ text: 'CLEANUP_ONLY' });
    await Promise.allSettled(pending.map(gate => f.service.wait(gate.input.runId)));
  }
});

test('new actual Bots appear in the read-only directory; primary drift seals the service', async t => {
  const f = await fixture(t);
  const space = create(f.service);
  f.host.bots.push({ id: 'artist', name: 'ArtistBot' });
  const organizationFile = path.join(f.home, 'organization-memory.json');
  const beforeSwitch = fs.readFileSync(organizationFile, 'utf8');
  f.service.view(scene(space));
  assert.equal(fs.readFileSync(organizationFile, 'utf8'), beforeSwitch);
  const state = f.service.state();
  assert(state.bots.some(bot => bot.id === 'artist'));
  assert.equal(fs.readFileSync(organizationFile, 'utf8'), beforeSwitch);
  assert.equal(state.spaces[0].id, space.id);
  f.host.primary = 'artist';
  assert.throws(() => f.service.state(), { code: 'ORG_PRIMARY_CHANGED' });
  assert.throws(() => f.service.view(scene(space)), { code: 'ORG_RECOVERY_REQUIRED' });
  await f.service.close();
  await assert.rejects(openOrgWorkspaceService(f.options), { code: 'ORG_PRIMARY_CHANGED' });
});

test('reading a newly discovered Bot preserves in-flight scope and organization bytes; explicit create can use it', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  const original = create(f.service);
  const submitted = send(f.service, original, 'inflight_directory_refresh', 'KEEP_ORIGINAL_SCOPE');
  await tick();
  const file = path.join(f.home, 'organization-memory.json');
  const before = fs.readFileSync(file, 'utf8'), beforeRevision = f.service.state().revision;
  f.host.bots.push({ id: 'artist', name: 'ArtistBot' });
  const refreshed = f.service.state();
  assert(refreshed.bots.some(bot => bot.id === 'artist'));
  assert.equal(refreshed.revision, beforeRevision);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, JSON.parse(before).revision);
  assert.equal(f.host.calls[0].beforeModel(), true);
  pending.resolve({ text: 'ORIGINAL_SCOPE_COMPLETED' });
  assert.equal((await f.service.wait(submitted.runId)).status, 'done');
  assert.equal(f.service.view(scene(original)).messages.at(-1).text, 'ORIGINAL_SCOPE_COMPLETED');
  const created = f.service.createSpace({ name: '设计', leaderBotId: 'artist', memberBotIds: ['artist', 'worker'] });
  const organization = JSON.parse(fs.readFileSync(file, 'utf8')).organization;
  assert(organization.botIds.includes('artist'));
  assert.equal(created.spaces.at(-1).leaderBotId, 'artist');
  assert.deepEqual(created.spaces.at(-1).memberBotIds, ['artist', 'worker']);
});

test('memory edits enforce selected owner and never expose owner administration to model calls', async t => {
  const f = await fixture(t);
  const space = create(f.service);
  assert.throws(() => remember(f.service, space, 'wrongowner', 'bot', { ownerBotId: 'reviewer' }), { code: 'ORG_MEMORY_OWNER' });
  remember(f.service, space, 'owned', 'shared', { readerBotIds: ['worker', 'reviewer'] });
  assert.throws(() => f.service.memory({ spaceId: space.id, botId: 'reviewer',
    command: { type: 'remove', id: 'owned', expectedVersion: 1 } }), { code: 'ORG_MEMORY_OWNER' });
  await f.service.wait(send(f.service, space, 'owner_guard').runId);
  assert.equal(f.host.calls[0].scope.botId, 'worker');
  assert.equal(f.host.calls[0].scope.mode, 'private');
  assert(!Object.hasOwn(f.host.calls[0], 'ownerScope'));
  remember(f.service, space, 'not_readable_by_owner', 'shared', { readerBotIds: ['reviewer'], writerBotIds: [] });
  assert(!f.service.view(scene(space)).memories.some(record => record.id === 'not_readable_by_owner'));
  f.service.memory({ spaceId: space.id, botId: 'worker', command: { type: 'remove', id: 'not_readable_by_owner', expectedVersion: 1 } });
  assert(!f.service.view(scene(space, 'private', 'reviewer')).memories.some(record => record.id === 'not_readable_by_owner'));
  const other = create(f.service, '餐厅');
  assert.throws(() => f.service.memory({ spaceId: other.id, botId: 'worker', command: { type: 'remove', id: 'owned', expectedVersion: 1 } }),
    { code: 'ORG_MEMORY_SCENE' });
});

test('data-only request validation never invokes array or nested memory getters', async t => {
  const f = await fixture(t);
  let invoked = 0;
  const members = ['worker']; Object.defineProperty(members, '0', { get() { invoked++; return 'worker'; } });
  assert.throws(() => f.service.createSpace({ name: 'unsafe', leaderBotId: 'worker', memberBotIds: members }), { code: 'ORG_INVALID_INPUT' });
  const space = create(f.service);
  const command = { type: 'remember', record: { id: 'unsafe', kind: 'bot', get text() { invoked++; return 'secret'; } } };
  assert.throws(() => f.service.memory({ spaceId: space.id, botId: 'worker', command }), { code: 'ORG_INVALID_INPUT' });
  assert.equal(invoked, 0);
  assert.throws(() => f.service.send({ ...scene(space, 'group'), text: 'x', requestId: 'unsafe', readerBotIds: ['worker'] }), { code: 'ORG_INVALID_INPUT' });
  assert.deepEqual(f.service.view(scene(space)).memories, []);
});

test('corrupt or missing conversation main file never restores stale backups; unsafe files reject', async t => {
  const f = await fixture(t);
  const space = create(f.service); await f.service.wait(send(f.service, space, 'saved').runId);
  await f.service.close();
  const file = path.join(f.home, FILE_NAME);
  assert(fs.existsSync(file + '.bak'));
  fs.writeFileSync(file, '{broken');
  await assert.rejects(openOrgWorkspaceService(f.options), { code: 'ORG_RECOVERY_REQUIRED' });
  fs.unlinkSync(file);
  await assert.rejects(openOrgWorkspaceService(f.options), { code: 'ORG_RECOVERY_REQUIRED' });
  fs.copyFileSync(file + '.bak', file);
  fs.chmodSync(file, 0o644);
  await assert.rejects(openOrgWorkspaceService(f.options), { code: 'ORG_UNSAFE_FILE' });
});

test('a new group member cannot inherit earlier conversation history merely by joining', async t => {
  const f = await fixture(t);
  const space = create(f.service, '工程', ['worker']);
  await f.service.wait(send(f.service, space, 'original_group', 'OLD_MEMBER_ONLY', 'group').runId);
  await f.service.close();
  const store = await openOrgMemoryStore({ home: f.home });
  const snapshot = store.snapshot(); snapshot.organization.spaces[0].memberBotIds.push('reviewer');
  store.replaceOrganization(store.issueScope({ botId: 'brain', orgSpaceId: null, conversationId: 'owner-edit', mode: 'private' }),
    snapshot.organization, snapshot.revision);
  await store.close();
  await f.reopen();
  await f.service.wait(send(f.service, space, 'new_group', 'NEW_PUBLIC_QUESTION', 'group', 'reviewer').runId);
  assert.doesNotMatch(content(f.host.calls[1]), /OLD_MEMBER_ONLY/);
  assert.match(content(f.host.calls[1]), /NEW_PUBLIC_QUESTION/);
  // The main window now embeds this scoped view. Its audience boundary must
  // match modelMessages, even though the owner's on-disk archive is retained.
  const visible = f.service.view(scene(space, 'group'));
  assert.equal(visible.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(visible), /OLD_MEMBER_ONLY/);
});

test('close aborts real execution and waits for the executor to actually end before releasing its lock', async t => {
  const exited = deferred(); let observedAbort = false;
  const f = await fixture(t, input => new Promise(resolve => {
    input.signal.addEventListener('abort', () => { observedAbort = true; exited.promise.then(() => resolve({ text: 'TOO_LATE' })); });
  }));
  const space = create(f.service); send(f.service, space, 'close_running'); await tick();
  let closed = false;
  const closing = f.service.close().then(() => { closed = true; });
  await tick();
  assert.equal(observedAbort, true); assert.equal(closed, false);
  await assert.rejects(openOrgWorkspaceService(f.options));
  exited.resolve(); await closing;
  assert.equal(closed, true);
  await f.reopen();
  assert.equal(f.service.view(scene(space)).runs[0].status, 'cancelled');
  assert(f.service.view(scene(space)).messages.every(message => message.role === 'user'));
});

test('document validation rejects messages linked to another conversation run', () => {
  const run = (suffix, conversationId) => ({ id: 'run_' + suffix, runId: 'run_' + suffix, requestId: suffix, requestDigest: 'a'.repeat(64),
    spaceId: suffix, botId: 'worker', mode: 'private', conversationId, status: 'done', error: '', startedAt: 1, endedAt: 2 });
  const document = { schema: SCHEMA, revision: 1, conversations: [
    { id: 'private:first:worker', spaceId: 'first', mode: 'private', botId: 'worker', messages: [
      { id: 'message_first', role: 'user', speakerBotId: null, text: 'cross-room', at: 1, readerBotIds: ['worker'], runId: 'run_second' }] },
    { id: 'private:second:worker', spaceId: 'second', mode: 'private', botId: 'worker', messages: [] }],
  runs: [run('first', 'private:first:worker'), run('second', 'private:second:worker')] };
  assert.throws(() => normalizeDocument(copy(document)), { code: 'ORG_RECOVERY_REQUIRED' });
});

test('uncertain organization writes seal the workspace and abort already-running execution', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  const space = create(f.service);
  send(f.service, space, 'pending_before_disk_error'); await tick();
  const backup = path.join(f.home, 'organization-memory.json.bak');
  fs.unlinkSync(backup);
  fs.symlinkSync(path.join(f.home, 'organization-memory.json'), backup);
  assert.throws(() => remember(f.service, space, 'not_saved'), { code: 'ORG_RECOVERY_REQUIRED' });
  assert.equal(f.host.calls[0].signal.aborted, true);
  assert.throws(() => f.service.state(), { code: 'ORG_RECOVERY_REQUIRED' });
  pending.resolve({ text: 'DISCARD_AFTER_DISK_ERROR' }); await tick();
  await f.service.close();
  const document = JSON.parse(fs.readFileSync(path.join(f.home, FILE_NAME), 'utf8'));
  assert.equal(document.runs[0].status, 'running'); // recovery is explicit on next safe open
  assert(document.conversations[0].messages.every(message => message.role === 'user'));
});

test('records compatible provider token usage as bounded numeric counters', async t => {
  const f = await fixture(t, async () => ({ text: 'OK', usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16,
    ignored: 'secret', invalid: Number.POSITIVE_INFINITY } }));
  const space = create(f.service);
  const result = await f.service.wait(send(f.service, space, 'usage').runId);
  assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 9, totalTokens: 16 });
});

test('close timeout rejects and retains the lock until a later close confirms actual execution exit', async t => {
  const pending = deferred();
  const f = await fixture(t, () => pending.promise);
  const space = create(f.service); send(f.service, space, 'unresponsive_executor'); await tick();
  try {
    await assert.rejects(f.service.close(), { code: 'ORG_CLOSE_PENDING' });
    assert.equal(f.host.calls[0].signal.aborted, true);
    await assert.rejects(openOrgWorkspaceService(f.options));
    assert.throws(() => f.service.state(), { code: 'ORG_CLOSED' });
  } finally {
    pending.resolve({ text: 'IGNORED' });
    await f.service.close();
  }
  await f.reopen();
  assert.equal(f.service.view(scene(space)).runs[0].status, 'cancelled');
});
