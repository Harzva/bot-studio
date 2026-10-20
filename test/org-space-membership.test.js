'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

async function fixture(t, runText = async () => ({ text: 'scoped result' })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-space-membership-'));
  const bots = [{ id: 'brain' }, { id: 'writer' }, { id: 'reviewer' }], calls = [];
  const options = { home, getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async input => { calls.push(input); return runText(input); } };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, bots, calls, get service() { return service; }, async reopen() { await service.close(); service = await openOrgWorkspaceService(options); } };
}
function space(service, name = '设计') { return service.createSpace({ name, leaderBotId: 'writer', memberBotIds: ['writer'] }).spaces.at(-1); }
function selection(s, botId = 'writer', mode = 'group') { return { spaceId: s.id, botId, mode }; }
async function send(service, s, requestId, text, botId = 'writer', mode = 'group') {
  return service.wait(service.send({ ...selection(s, botId, mode), requestId, text }).runId);
}

test('first-time membership uses organization CAS, persists one Bot in multiple spaces and cannot mutate on invalid input', async t => {
  const f = await fixture(t), s = space(f.service), other = space(f.service, '审阅');
  const before = f.service.state();
  const add = { spaceId: s.id, botId: 'reviewer', expectedOrganizationRevision: before.organizationRevision };
  for (const bad of [{ ...add, extra: true }, { ...add, botId: 'missing' }, { ...add, expectedOrganizationRevision: 0 }]) {
    assert.throws(() => f.service.addMember(bad));
    assert.deepEqual(f.service.state(), before);
  }
  const after = f.service.addMember(add);
  assert.equal(after.organizationRevision, before.organizationRevision + 1);
  assert.deepEqual(after.spaces[0].memberBotIds, ['writer', 'reviewer']);
  assert.deepEqual(f.service.addMember({ ...add, expectedOrganizationRevision: after.organizationRevision }), after);
  assert.throws(() => f.service.addMember(add), { code: 'STALE_REVISION' });
  f.service.addMember({ spaceId: other.id, botId: 'reviewer', expectedOrganizationRevision: after.organizationRevision });
  assert.equal(f.service.state().bots.filter(bot => bot.id === 'reviewer').length, 1);
  await f.reopen();
  assert(f.service.state().spaces.every(item => item.memberBotIds.includes('reviewer')));
});

test('a new group member receives neither earlier group history nor private conversation context', async t => {
  const f = await fixture(t), s = space(f.service);
  await send(f.service, s, 'old-group', 'OLD_GROUP_SECRET');
  await send(f.service, s, 'old-private', 'WRITER_PRIVATE_SECRET', 'writer', 'private');
  assert.equal(f.service.view(selection(s)).messages.length, 2);
  const revision = f.service.state().organizationRevision;
  f.service.addMember({ spaceId: s.id, botId: 'reviewer', expectedOrganizationRevision: revision });
  const joined = f.service.view(selection(s, 'reviewer'));
  assert.deepEqual(joined.messages, []); assert.deepEqual(joined.runs, []);
  assert.deepEqual(f.service.view(selection(s, 'reviewer', 'private')).messages, []);
  await send(f.service, s, 'new-group', 'NEW_GROUP_ONLY', 'reviewer');
  const input = JSON.stringify(f.calls.at(-1).messages);
  assert.match(input, /NEW_GROUP_ONLY/); assert.doesNotMatch(input, /OLD_GROUP_SECRET|WRITER_PRIVATE_SECRET/);
  assert.deepEqual(f.service.view(selection(s)).messages.map(message => message.role), ['user', 'assistant']);
  assert.equal(f.service.view(selection(s, 'writer', 'private')).messages[0].text, 'WRITER_PRIVATE_SECRET');
  await f.reopen();
  assert.doesNotMatch(JSON.stringify(f.service.view(selection(s, 'reviewer'))), /OLD_GROUP_SECRET|WRITER_PRIVATE_SECRET/);
});

test('membership edits keep a running group stop control available until its runner actually settles', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, () => pending), s = space(f.service);
  const run = f.service.send({ ...selection(s), requestId: 'in-flight', text: 'OLD_AUDIENCE' });
  await new Promise(resolve => setImmediate(resolve));
  const before = f.service.state();
  const add = { spaceId: s.id, botId: 'reviewer', expectedOrganizationRevision: before.organizationRevision };
  assert.throws(() => f.service.addMember(add), { code: 'ORG_CONVERSATION_BUSY' });
  assert.deepEqual(f.service.state(), before);
  assert.equal(f.service.view(selection(s)).runs[0].id, run.runId);
  f.service.stop({ runId: run.runId });
  assert.throws(() => f.service.addMember(add), { code: 'ORG_CONVERSATION_BUSY' });
  release({ text: 'OLD_AUDIENCE_RESULT' });
  assert.equal((await f.service.wait(run.runId)).status, 'cancelled');
  f.service.addMember(add);
  assert.deepEqual(f.service.view(selection(s, 'reviewer')).messages, []);
});
