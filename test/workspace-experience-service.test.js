'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createWorkspaceExperienceService } = require('../src/workspace-experience-service');
const { writeJson } = require('../src/persistence');
const throws = (fn, code) => assert.throws(fn, { code });
const content = { title: 'Check units', scope: 'Text reports with numeric units', criteria: 'The output states the source unit before converting.', knowledge: [{ id: 'units', title: 'Units', text: 'Check source units before converting.' }], skills: [{ id: 'check-unit', name: 'Check units', desc: 'Identify units and document conversion.' }] };
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-experience-'));
  let bots = [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Worker', harness: 'legacy', persona: 'baseline', executionLocation: 'local' }];
  const options = { home, getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: 'PRIVATE_REPORT: The source unit is USD; 100 cents = 1 USD.' }) };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  return { home, get service() { return service; }, removeBot() { bots = bots.filter(bot => bot.id !== 'worker'); },
    create(name) { return { spaceId: service.createSpace({ name, leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1).id, botId: 'worker' }; },
    async run(target) { const { runId } = service.send({ ...target, mode: 'private', text: 'Check units', requestId: 'request-' + Math.random() }); assert.equal((await service.wait(runId)).status, 'done'); return runId; },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); }
  };
}
const create = (service, target, runId) => service.experience({ action: 'create', ...target, runId, ...content });
const review = (service, target, candidate, decision = 'accepted') => service.experience({ action: 'review', ...target, candidateId: candidate.id, expectedRevision: candidate.revision, expectedDigest: candidate.digest, outputDigest: candidate.source.outputDigest, decision, note: 'I compared the exact output with the fixed criterion.' });
const publish = (service, target, candidate, extra = {}) => service.experience({ action: 'publish', ...target, candidateId: candidate.id, expectedRevision: candidate.revision, expectedDigest: candidate.digest, expectedClassRevision: 0, shareConfirmed: true, ...extra });

test('real run → explicit human review → optional class release → another instance explicit adoption, restart and withdrawal', async t => {
  const f = await fixture(t), a = f.create('Source'), b = f.create('Destination');
  const runId = await f.run(a);
  const listed = f.service.experience({ action: 'list', ...a });
  assert.equal(listed.sources.length, 1); assert.match(listed.sources[0].output, /PRIVATE_REPORT/);
  let item = create(f.service, a, runId);
  assert.equal(item.source.instanceId, f.service.instance(a).instanceId);
  assert.equal(item.source.instanceRevision, f.service.instance(a).revision);
  assert.equal(item.status, 'draft'); assert.equal(item.review, null);
  throws(() => publish(f.service, a, item), 'EXPERIENCE_REVIEW_REQUIRED');
  const bBefore = f.service.instance(b);
  f.service.saveInstance({ ...b, expectedRevision: bBefore.revision, patch: { persona: 'LOCAL_PERSONA', skills: [{ id: 'check-unit', name: 'Private override', desc: 'LOCAL_SKILL' }] } });
  const privateBefore = f.service.instance(b);
  item = review(f.service, a, item);
  assert.equal(item.review.kind, 'desktop-owner-human-review');
  throws(() => publish(f.service, a, item, { shareConfirmed: false }), 'EXPERIENCE_SHARE_REQUIRED');
  throws(() => publish(f.service, a, item, { expectedClassRevision: 8 }), 'STALE_REVISION');
  item = publish(f.service, a, item);
  assert.equal(item.status, 'published'); assert.equal(item.publication.version, 1);
  const catalog = f.service.classAssetCatalog({ botId: 'worker' });
  assert.equal(catalog.defaultVersion, 0); assert.equal(catalog.releases[0].optional, true);
  const release = f.service.classAssetRelease({ botId: 'worker', version: 1 });
  assert.deepEqual(release.knowledge, content.knowledge); assert.deepEqual(release.skills, content.skills);
  assert.doesNotMatch(JSON.stringify(release), /PRIVATE_REPORT|"source":|"criteria":|desktop-owner/);
  assert.equal(f.service.instance(b).sharedAssets.version, 0);
  assert.equal(f.service.instance(f.create('New after release')).sharedAssets.version, 0);
  f.service.bindClassAssets({ ...b, version: 1, expectedRevision: privateBefore.revision });
  assert.deepEqual(f.service.instance(b).profile, privateBefore.profile);
  assert.equal(f.service.instance(b).instanceId, privateBefore.instanceId);
  assert.equal(f.service.effectiveBot(b.spaceId, b.botId).skills[0].desc, 'LOCAL_SKILL');
  await f.reopen();
  assert.equal(f.service.experience({ action: 'list', ...a }).candidates[0].status, 'published');
  assert.equal(f.service.instance(b).sharedAssets.version, 1);
  throws(() => publish(f.service, a, item), 'EXPERIENCE_FROZEN');
  f.service.withdrawClassAssets({ botId: 'worker', version: 1, expectedRevision: catalog.revision });
  assert.match(f.service.effectiveBot(b.spaceId, b.botId).unsupportedReason, /撤回/);
  throws(() => f.service.bindClassAssets({ ...a, version: 1, expectedRevision: f.service.instance(a).revision }), 'CLASS_ASSETS_REVOKED');
});

test('CAS, exact output and candidate digest, edits reset review, explicit failure states, cross-space sources denied', async t => {
  const f = await fixture(t), a = f.create('A'), b = f.create('B'), runId = await f.run(a);
  throws(() => create(f.service, b, runId), 'EXPERIENCE_SOURCE_UNAVAILABLE');
  let item = create(f.service, a, runId);
  throws(() => review(f.service, b, item), 'EXPERIENCE_NOT_FOUND');
  throws(() => review(f.service, a, { ...item, digest: 'forged' }), 'STALE_REVISION');
  throws(() => review(f.service, a, { ...item, source: { ...item.source, outputDigest: 'forged' } }), 'EXPERIENCE_REVIEW_INVALID');
  throws(() => f.service.experience({ action: 'create', ...a, runId, ...content, passed: true }), 'EXPERIENCE_INVALID');
  item = review(f.service, a, item);
  const accepted = item;
  item = f.service.experience({ action: 'update', ...a, candidateId: item.id, expectedRevision: item.revision, patch: { criteria: 'New criterion requires re-review.' } });
  assert.equal(item.status, 'draft'); assert.equal(item.review, null); assert.notEqual(item.digest, accepted.digest);
  throws(() => publish(f.service, a, accepted), 'STALE_REVISION');
  for (const decision of ['failed', 'rejected', 'cancelled']) {
    item = review(f.service, a, item, decision); assert.equal(item.status, decision);
    throws(() => publish(f.service, a, item), 'EXPERIENCE_REVIEW_REQUIRED');
  }
  await f.reopen();
  assert.equal(f.service.experience({ action: 'list', ...a }).candidates[0].status, 'cancelled');
  f.removeBot();
  assert.throws(() => f.service.experience({ action: 'list', ...a }));
  assert.throws(() => review(f.service, a, item));
});

test('historical run without trusted instance binding is not retroactively attested', async t => {
  const f = await fixture(t), a = f.create('A'), runId = await f.run(a);
  await f.service.close();
  const file = path.join(f.home, 'conversations.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const run of data.runs) { delete run.instanceId; delete run.instanceRevision; }
  writeJson(file, data);
  await f.reopen();
  assert.deepEqual(f.service.experience({ action: 'list', ...a }).sources, []);
  throws(() => create(f.service, a, runId), 'EXPERIENCE_SOURCE_UNAVAILABLE');
});

test('an existing candidate can read its exact older source after it leaves the recent twenty, without crossing spaces', async t => {
  const f = await fixture(t), a = f.create('Old source'), b = f.create('Other space');
  const runId = await f.run(a), candidate = create(f.service, a, runId);
  for (let index = 0; index < 20; index++) await f.run(a);
  const list = f.service.experience({ action: 'list', ...a });
  assert.equal(list.sources.length, 20);
  assert.equal(list.sources.some(source => source.runId === runId), false);
  const { source } = f.service.experience({ action: 'source', ...a, runId });
  assert.equal(source.outputDigest, candidate.source.outputDigest);
  assert.equal(source.instanceId, candidate.source.instanceId);
  assert.match(source.output, /PRIVATE_REPORT/);
  throws(() => f.service.experience({ action: 'source', ...b, runId }), 'EXPERIENCE_SOURCE_UNAVAILABLE');
  await f.reopen();
  assert.equal(f.service.experience({ action: 'source', ...a, runId }).source.outputDigest, source.outputDigest);
});

function isolatedPort() {
  let calls = 0;
  const source = { spaceId: 'space', botId: 'worker', runId: 'run', instanceId: 'instance', instanceRevision: 1, status: 'done', mode: 'private', output: 'Exact output' };
  return { get calls() { return calls; }, assertOpen() {}, instance: () => ({ instanceId: 'instance' }), sources: () => ['run'], source: () => ({ ...source }), catalog: () => ({ revision: 0 }), publish() { calls++; throw Object.assign(new Error('uncertain'), { code: 'CLASS_ASSETS_RECOVERY_REQUIRED' }); } };
}
test('publication failure remains frozen across restart; persisted intent cannot replay', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-experience-fault-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const port = isolatedPort(); let s = createWorkspaceExperienceService({ home, port });
  const facade = { experience: input => s.invoke(input) }, target = { spaceId: 'space', botId: 'worker' };
  let item = review(facade, target, create(facade, target, 'run'));
  throws(() => publish(facade, target, item), 'CLASS_ASSETS_RECOVERY_REQUIRED');
  item = s.invoke({ action: 'list', ...target }).candidates[0];
  assert.equal(item.status, 'publish_unknown'); assert.equal(port.calls, 1);
  s = createWorkspaceExperienceService({ home, port });
  throws(() => publish(facade, target, item), 'EXPERIENCE_FROZEN'); assert.equal(port.calls, 1);
});

test('external replacement and uncertain experience persistence fail closed', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-experience-corrupt-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let s = createWorkspaceExperienceService({ home, port: isolatedPort() });
  let facade = { experience: input => s.invoke(input) }, target = { spaceId: 'space', botId: 'worker' };
  create(facade, target, 'run');
  const file = path.join(home, 'workspace-experience.json');
  fs.appendFileSync(file, '\n');
  throws(() => s.invoke({ action: 'list', ...target }), 'EXPERIENCE_RECOVERY_REQUIRED');
  s = createWorkspaceExperienceService({ home, port: isolatedPort(), persist(file, value) { writeJson(file, value); throw new Error('after rename'); } });
  throws(() => create(facade, target, 'run'), 'EXPERIENCE_RECOVERY_REQUIRED');
  throws(() => s.invoke({ action: 'list', ...target }), 'EXPERIENCE_RECOVERY_REQUIRED');
});
