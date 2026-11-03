'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

async function fixture(t, runText = async () => ({ text: 'answer' })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'org-visit-'));
  const bots = [{ id: 'brain' }, { id: 'writer' }, { id: 'guest', name: 'Guest', model: 'deepseek-flash',
    messages: [{ text: 'PERSONAL_CHAT' }], memory: { profile: 'PERSONAL_MEMORY' }, files: [{ text: 'PERSONAL_FILE' }],
    skills: [{ id: 'private_skill', name: 'private', desc: 'PRIVATE_SKILL' }] }];
  const calls = [], options = { home, getBots: () => bots, getPrimaryBotId: () => 'brain',
    runText: async input => { calls.push(input); return runText(input); } };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => { await service.close(); fs.rmSync(home, { force: true, recursive: true }); });
  const space = service.createSpace({ name: 'Space', leaderBotId: 'writer', memberBotIds: ['writer'] }).spaces.at(-1);
  return { home, bots, space, calls, get service() { return service; },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); } };
}
const scope = (f, botId = 'guest', mode = 'group') => ({ spaceId: f.space.id, botId, mode });
const join = (f, sessionId = 'page_one') => f.service.joinTemporary({ spaceId: f.space.id, botId: 'guest', sessionId });
const send = (f, requestId, text, botId = 'guest', mode = 'group') => f.service.wait(f.service.send({ ...scope(f, botId, mode), requestId, text }).runId);

test('temporary visit never changes durable affiliation; duplicates and reopening do not resurrect it', async t => {
  const f = await fixture(t), original = f.service.organizationSnapshot();
  const after = join(f), instance = after.instances.find(item => item.botId === 'guest');
  assert.equal(instance.temporary, true);
  assert.deepEqual(after.spaces[0].temporaryBotIds, ['guest']);
  assert.deepEqual(f.service.organizationSnapshot(), original);
  assert.deepEqual(join(f), after);
  assert.throws(() => join(f, 'other_page'), { code: 'ORG_TEMPORARY_BUSY' });
  assert.deepEqual(f.service.leaveTemporary('wrong_page').removed, []);
  await f.reopen();
  assert.deepEqual(f.service.organizationSnapshot(), original);
  assert.deepEqual(f.service.state().spaces[0].memberBotIds, ['writer']);
  assert.throws(() => f.service.view(scope(f)), { code: 'ORG_SCOPE_DENIED' });
});

test('each visit has fresh private identity and cannot see previous group, private, personal or remembered context', async t => {
  const f = await fixture(t);
  await send(f, 'before', 'EARLIER_GROUP', 'writer');
  await send(f, 'private_before', 'WRITER_PRIVATE', 'writer', 'private');
  join(f);
  const firstInstance = f.service.effectiveBot(f.space.id, 'guest').workspaceInstanceId;
  assert.deepEqual(f.service.view(scope(f)).messages, []);
  assert.deepEqual(f.service.view(scope(f)).memories, []);
  assert.throws(() => f.service.memory({ ...scope(f), mode: undefined, command: {} }));
  assert.throws(() => f.service.memory({ spaceId: f.space.id, botId: 'guest', command: {} }), { code: 'ORG_SCOPE_DENIED' });
  await send(f, 'first_visit', 'FIRST_VISIT');
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1)), /EARLIER_GROUP|WRITER_PRIVATE|PERSONAL_CHAT|PERSONAL_MEMORY|PERSONAL_FILE|PRIVATE_SKILL/);
  await send(f, 'guest_private', 'GUEST_PRIVATE', 'guest', 'private');
  assert.equal(f.calls.at(-1).bot.temporaryContext, true);
  f.service.leaveTemporary('page_one');
  assert.match(JSON.stringify(f.service.view(scope(f, 'writer'))), /FIRST_VISIT|EARLIER_GROUP/);
  join(f, 'page_two');
  assert.notEqual(f.service.effectiveBot(f.space.id, 'guest').workspaceInstanceId, firstInstance);
  assert.deepEqual(f.service.view(scope(f)).messages, []);
  assert.deepEqual(f.service.view(scope(f, 'guest', 'private')).messages, []);
  await send(f, 'second_visit', 'SECOND_VISIT', 'writer');
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages), /FIRST_VISIT|GUEST_PRIVATE|EARLIER_GROUP|WRITER_PRIVATE/);
  await f.reopen();
  assert.match(JSON.stringify(f.service.view(scope(f, 'writer'))), /SECOND_VISIT/);
});

test('leaving revokes before async output, aborts runtime and keeps physical busy guard until settlement', async t => {
  let resolve; const pending = new Promise(r => { resolve = r; });
  const f = await fixture(t, () => pending); join(f);
  const run = f.service.send({ ...scope(f), requestId: 'pending', text: 'Current only' });
  await new Promise(r => setImmediate(r));
  const signal = f.calls[0].signal;
  assert.equal(signal.aborted, false);
  assert.deepEqual(f.service.leaveTemporary('page_one').removed, [{ spaceId: f.space.id, botId: 'guest' }]);
  assert.equal(signal.aborted, true);
  assert.throws(() => join(f, 'page_two'), { code: 'ORG_CONVERSATION_BUSY' });
  assert.throws(() => f.service.view(scope(f)), { code: 'ORG_SCOPE_DENIED' });
  resolve({ text: 'LATE_RESULT_MUST_NOT_APPEAR' });
  assert.equal((await f.service.wait(run.runId)).status, 'cancelled');
  assert.doesNotMatch(JSON.stringify(f.service.view(scope(f, 'writer'))), /LATE_RESULT_MUST_NOT_APPEAR/);
  join(f, 'page_two');
});

test('unavailable targets leave roster untouched and another space visit does not invalidate a live turn', async t => {
  let resolve; const pending = new Promise(r => { resolve = r; });
  const f = await fixture(t, () => pending);
  const before = f.service.state();
  for (const input of [{ spaceId: 'missing', botId: 'guest', sessionId: 'page' },
    { spaceId: f.space.id, botId: 'missing', sessionId: 'page' }]) assert.throws(() => f.service.joinTemporary(input));
  assert.deepEqual(f.service.state(), before);
  const other = f.service.createSpace({ name: 'Other', leaderBotId: 'writer', memberBotIds: ['writer'] }).spaces.at(-1);
  const run = f.service.send({ ...scope(f, 'writer'), requestId: 'unrelated', text: 'still valid' });
  await new Promise(r => setImmediate(r));
  f.service.joinTemporary({ spaceId: other.id, botId: 'guest', sessionId: 'other_page' });
  resolve({ text: 'unaffected' });
  assert.equal((await f.service.wait(run.runId)).status, 'done');
});

test('unified guest references change each visit and departure aborts only its affected runs', async t => {
  const f = await fixture(t);
  const workspace = Object.create(UnifiedWorkspaceService.prototype);
  workspace.getSnapshot = () => ({ ...f.service.state(), bots: f.bots });
  workspace.changed = () => {};
  join(f); const reference = workspace.botReference(f.space.id, 'guest');
  const own = new AbortController(), other = new AbortController();
  workspace.active = new Map([['one', { spaceId: f.space.id, bot: { id: 'guest' }, controller: own }],
    ['two', { spaceId: f.space.id, bot: { id: 'writer' }, controller: other }]]);
  f.service.leaveTemporary('page_one'); workspace.leaveTemporaryBots(f.space.id, ['guest']);
  assert.equal(own.signal.aborted, true); assert.equal(other.signal.aborted, false);
  assert.throws(() => workspace.botId(f.space.id, reference), { code: 'UW_BOT_REVOKED' });
  join(f, 'page_two');
  assert.notEqual(workspace.botReference(f.space.id, 'guest').id, reference.id);
  assert.throws(() => workspace.botId(f.space.id, reference), { code: 'UW_BOT_REVOKED' });
});
