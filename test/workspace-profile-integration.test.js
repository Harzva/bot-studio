'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

async function fixture(t, executor = async () => ({ text: 'OK' })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-profile-integration-'));
  const bots = [{ id: 'owner', name: 'Owner', persona: 'GLOBAL_OWNER' },
    { id: 'analyst', name: 'Analyst', persona: 'GLOBAL_ANALYST' }];
  const before = JSON.stringify(bots), calls = [];
  const options = { home, getBots: () => bots, getPrimaryBotId: () => 'owner',
    runText: input => { calls.push(input); return executor(input); } };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => { await service.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, bots, before, calls, get service() { return service; },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); } };
}
function create(f, name) {
  return f.service.createSpace({ name, leaderBotId: 'owner', memberBotIds: ['owner', 'analyst'] }).spaces.at(-1);
}
function scene(space) { return { spaceId: space.id, botId: 'analyst', mode: 'private' }; }
function configure(f, space, goal) {
  const previous = f.service.profile({ spaceId: space.id });
  previous.profile.goal = goal;
  previous.profile.roles = [{ id: 'analyst-role', name: '分析师', instructions: 'ROLE_' + goal }];
  return f.service.saveProfile({ spaceId: space.id, expectedRevision: previous.revision,
    profile: previous.profile, bindings: { 'analyst-role': 'analyst' } });
}

test('saved workspace profile reaches actual executor, same Bot stays isolated across spaces and restart', async t => {
  const f = await fixture(t), a = create(f, 'A'), b = create(f, 'B');
  const saved = configure(f, a, 'ALPHA_ONLY');
  configure(f, b, 'BETA_ONLY');
  for (const [space, expected, excluded] of [[a, 'ALPHA_ONLY', 'BETA_ONLY'], [b, 'BETA_ONLY', 'ALPHA_ONLY']]) {
    const run = f.service.send({ ...scene(space), text: 'Research', requestId: 'request_' + space.name });
    assert.equal((await f.service.wait(run.runId)).status, 'done');
    const wire = JSON.stringify(f.calls.at(-1).messages);
    assert(wire.includes('WORKSPACE_PROFILE'));
    assert(wire.includes(expected)); assert(wire.includes('ROLE_' + expected));
    assert(!wire.includes(excluded)); assert(wire.includes('GLOBAL_ANALYST'));
    assert(!wire.includes('GLOBAL_OWNER'));
  }
  assert.equal(JSON.stringify(f.bots), f.before);
  await f.reopen();
  assert.deepEqual(f.service.profile({ spaceId: a.id }), saved);
  const portable = f.service.exportProfile({ spaceId: a.id });
  assert.equal(portable.schema, 'openbot.workspace-meta-profile/1');
  assert(!JSON.stringify(portable).includes('profile_'));
  assert(!Object.hasOwn(portable, 'bindings'));
  assert.throws(() => f.service.saveProfile({ spaceId: a.id, expectedRevision: 0,
    profile: portable, bindings: {} }), { code: 'STALE_REVISION' });
  assert.throws(() => f.service.saveProfile({ spaceId: a.id, expectedRevision: saved.revision,
    profile: portable, bindings: { 'analyst-role': 'not-member' } }));
  assert.deepEqual(f.service.profile({ spaceId: a.id }), saved);
  assert.throws(() => f.service.profile({ spaceId: 'not-a-space' }));
});

test('profile change aborts active work and a late executor result cannot publish under the old profile', async t => {
  let resolve, started;
  const began = new Promise(r => { started = r; });
  const f = await fixture(t, input => new Promise(r => { resolve = r; started(input); }));
  const a = create(f, 'A'), b = create(f, 'B');
  configure(f, a, 'OLD_GOAL');
  const run = f.service.send({ ...scene(a), text: 'Wait', requestId: 'pending_profile' });
  const input = await began;
  configure(f, b, 'OTHER_SPACE');
  assert.equal(input.signal.aborted, false);
  configure(f, a, 'NEW_GOAL');
  assert.equal(input.signal.aborted, true);
  resolve({ text: 'STALE_RESULT' });
  assert.equal((await f.service.wait(run.runId)).status, 'cancelled');
  assert(!f.service.view(scene(a)).messages.some(message => message.text === 'STALE_RESULT'));
});

test('malformed saved profiles prevent execution after reopening instead of silently discarding the profile', async t => {
  const f = await fixture(t), space = create(f, 'A');
  configure(f, space, 'PERSISTED');
  await f.service.close();
  fs.writeFileSync(path.join(f.home, 'workspace-profiles.json'), 'invalid owned fixture', { mode: 0o600 });
  await assert.rejects(f.reopen(), /Profile|profile|配置|记录|读取|恢复/);
  assert.equal(f.calls.length, 0);
});
