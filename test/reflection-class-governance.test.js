'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { digest } = require('../src/bot-task-reflection');
const { prepareReflectionClassChange, reflectionSkillDigest } = require('../src/reflection-class-skill');

const initial = {
  knowledge: [{ id: 'units', title: 'Unit reference', text: 'Record original units.' }],
  skills: [
    { id: 'check-units', name: 'Check units', desc: 'Record the source unit.' },
    { id: 'proofread', name: 'Proofread', desc: 'Proofread the output.' }
  ]
};
const replacement = { ...initial.skills[0], desc: 'Record the source unit and verify the converted quantity.' };
const output = 'Checked the USD denomination and verified conversion.';
const reflectionId = 'reflection-method';

async function setup(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reflection-class-'));
  const bots = [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Worker', harness: 'legacy', executionLocation: 'local' }];
  const receipts = new Map();
  let adapterRecord;
  let org;
  const config = {
    home, getBots: () => bots, getPrimaryBotId: () => 'brain', runText: async () => ({ text: output }),
    resolveReflectionSource: () => adapterRecord,
    verifyReflectionEvidence(binding) {
      const receipt = receipts.get(binding.verification.receiptId);
      return Boolean(receipt && isDeepStrictEqual(receipt, binding));
    },
    ...options
  };
  org = await openOrgWorkspaceService(config);
  t.after(async () => { try { await org.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  const create = name => ({ spaceId: org.createSpace({ name, leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1).id, botId: 'worker' });
  const first = org.publishClassAssets({ botId: 'worker', expectedRevision: 0, ...initial });
  const a = create('Source');
  const b = create('Destination');
  const base = { botId: a.botId, version: first.version, revision: first.revision, digest: first.release.digest, ...initial };
  const plan = prepareReflectionClassChange({ base, change: {
    sourceRef: reflectionId, kind: 'update-skill', skill: replacement, expectedSkillDigest: reflectionSkillDigest(initial.skills[0])
  } });
  async function run() {
    const { runId } = org.send({ ...a, mode: 'private', text: 'Verify units', requestId: 'verify-units' });
    assert.equal((await org.wait(runId)).status, 'done');
    const { instanceId, revision: instanceRevision } = org.instance(a);
    return { ...a, runId, taskId: runId, instanceId, instanceRevision, outputDigest: digest([runId, instanceId, instanceRevision, output]) };
  }
  function proposal(source) {
    const verification = {
      kind: 'independent', status: 'passed', reviewerId: 'verifier-bot', receiptId: 'verifier-run-receipt',
      taskId: source.taskId, sourceRunId: source.runId, outputDigest: source.outputDigest, reflectionId,
      evidenceDigest: digest(['verified-receipt', source.taskId, source.outputDigest])
    };
    return { ...a, runId: source.runId, title: 'Check units', scope: 'Reports with conversions', criteria: 'Document the conversion check.',
      plan, reflectionId, sourceOutputDigest: source.outputDigest, verification };
  }
  function persistEvidence(source, proposal) {
    const { spaceId, botId, instanceId, instanceRevision, taskId, runId } = source;
    const { reflectionId, sourceOutputDigest, plan, verification } = proposal;
    receipts.set(verification.receiptId, structuredClone({ spaceId, botId, instanceId, instanceRevision,
      taskId, runId, reflectionId, sourceOutputDigest, planDigest: plan.planDigest, verification }));
  }
  return { get org() { return org; }, a, b, run, proposal, receipts, persistEvidence,
    async reopen() { await org.close(); org = await openOrgWorkspaceService(config); },
    setAdapter(record) { adapterRecord = record; }
  };
}
function review(fixture, item) {
  return fixture.org.experience({ action: 'review', ...fixture.a, candidateId: item.id,
    expectedRevision: item.revision, expectedDigest: item.digest, outputDigest: item.source.outputDigest,
    decision: 'accepted', note: 'Compared the fixed plan, source output and complete snapshot.' });
}
function publish(fixture, item, override) {
  return fixture.org.experience({ action: 'publish', ...fixture.a, candidateId: item.id,
    expectedRevision: item.revision, expectedDigest: item.digest, expectedClassRevision: 1, shareConfirmed: true, ...override });
}

test('independent proof and explicit approval publish an optional same-ID full snapshot, with adoption and rollback', async t => {
  const f = await setup(t), source = await f.run(), input = f.proposal(source);
  assert.throws(() => f.org.createReflectionExperience(input), { code: 'EXPERIENCE_INDEPENDENT_REVIEW_REQUIRED' });
  f.persistEvidence(source, input);
  assert.throws(() => f.org.experience({ action: 'createReflectionExperience', ...input }), { code: 'EXPERIENCE_INVALID' });
  assert.throws(() => f.org.createReflectionExperience({ ...input,
    verification: { ...input.verification, reviewerId: f.a.botId } }), { code: 'EXPERIENCE_INDEPENDENT_REVIEW_REQUIRED' });
  assert.throws(() => f.org.createReflectionExperience({ ...input,
    verification: { ...input.verification, kind: 'owner-confirmation' } }), { code: 'EXPERIENCE_INDEPENDENT_REVIEW_REQUIRED' });
  const draft = f.org.createReflectionExperience(input);
  assert.equal(f.org.createReflectionExperience(input).id, draft.id);
  assert.throws(() => f.org.createReflectionExperience({ ...input, criteria: 'Different criteria.' }),
    { code: 'EXPERIENCE_REFLECTION_CONFLICT' });
  assert.throws(() => f.org.experience({ action: 'update', ...f.a, candidateId: draft.id,
    expectedRevision: draft.revision, patch: { skills: [] } }), { code: 'EXPERIENCE_FROZEN' });
  assert.throws(() => publish(f, draft), { code: 'EXPERIENCE_REVIEW_REQUIRED' });
  assert.deepEqual(draft.reflection.priorSkill, initial.skills[0]);
  assert.equal(draft.reflection.plan.planDigest, input.plan.planDigest);
  const selected = f.org.experience({ action: 'source', ...f.a, runId: source.runId }).source;
  assert.equal(selected.outputDigest, draft.source.outputDigest);
  const accepted = review(f, draft);
  await f.reopen();
  assert.equal(f.org.createReflectionExperience(input).status, 'accepted');
  assert.throws(() => publish(f, accepted, { shareConfirmed: false }), { code: 'EXPERIENCE_SHARE_REQUIRED' });
  const saved = publish(f, accepted);
  assert.equal(saved.publication.version, 2);
  assert.equal(f.org.createReflectionExperience(input).status, 'published');
  const release = f.org.classAssetRelease({ botId: f.a.botId, version: 2 });
  assert.equal(release.optional, true);
  assert.equal(f.org.classAssetCatalog({ botId: f.a.botId }).defaultVersion, 1);
  assert.deepEqual(release.knowledge, initial.knowledge);
  assert.deepEqual(release.skills, [replacement, initial.skills[1]]);
  assert.doesNotMatch(JSON.stringify(release), /verifier-run-receipt|reflection-method/);
  assert.equal(f.org.instance(f.a).sharedAssets.version, 1);
  assert.equal(f.org.instance(f.b).sharedAssets.version, 1);
  f.org.bindClassAssets({ ...f.b, version: 2, expectedRevision: f.org.instance(f.b).revision });
  assert.equal(f.org.instance(f.b).sharedAssets.version, 2);
  f.org.bindClassAssets({ ...f.b, version: 1, expectedRevision: f.org.instance(f.b).revision });
  assert.equal(f.org.instance(f.b).sharedAssets.version, 1);
  assert.deepEqual(f.org.classAssetRelease({ botId: f.b.botId, version: 1 }).skills, initial.skills);
});

test('class revision drift and receipt withdrawal block publication before publishing intent', async t => {
  const f = await setup(t), source = await f.run(), input = f.proposal(source);
  f.persistEvidence(source, input);
  const accepted = review(f, f.org.createReflectionExperience(input));
  f.receipts.clear();
  assert.throws(() => publish(f, accepted), { code: 'EXPERIENCE_INDEPENDENT_REVIEW_REQUIRED' });
  assert.equal(f.org.experience({ action: 'list', ...f.a }).candidates[0].status, 'accepted');
  f.persistEvidence(source, input);
  f.org.bindClassAssets({ ...f.a, version: 0, expectedRevision: f.org.instance(f.a).revision });
  assert.throws(() => publish(f, accepted), { code: 'STALE_REVISION' });
  f.org.bindClassAssets({ ...f.a, version: 1, expectedRevision: f.org.instance(f.a).revision });
  f.org.publishOptionalClassAssets({ botId: f.a.botId, expectedRevision: 1, ...initial });
  assert.throws(() => publish(f, accepted, { expectedClassRevision: 2 }), { code: 'STALE_REVISION' });
  assert.equal(f.org.classAssetCatalog({ botId: f.a.botId }).latestVersion, 2);
  assert.equal(f.org.experience({ action: 'list', ...f.a }).candidates[0].status, 'accepted');
});

test('workspace and team adapters require the exact task, instance and bytes of the confirmed result', async t => {
  const f = await setup(t);
  const record = { ...f.a, runId: 'external-run', taskId: 'external-task', mode: 'unified', status: 'done',
    output, outputDigest: digest(output), instanceId: f.org.instance(f.a).instanceId, instanceRevision: f.org.instance(f.a).revision };
  f.setAdapter(record);
  const input = f.proposal(record);
  f.persistEvidence(record, input);
  assert.throws(() => f.org.createReflectionExperience({ ...input, ...f.b }), { code: 'EXPERIENCE_SOURCE_UNAVAILABLE' });
  f.setAdapter({ ...record, mode: 'team', status: 'failed' });
  assert.throws(() => f.org.createReflectionExperience(input), { code: 'EXPERIENCE_SOURCE_UNAVAILABLE' });
  f.setAdapter(record);
  assert.throws(() => f.org.createReflectionExperience({ ...input, sourceOutputDigest: digest('other output') }),
    { code: 'EXPERIENCE_SOURCE_CHANGED' });
  assert.throws(() => f.org.createReflectionExperience({ ...input, plan: { ...input.plan, knowledge: [] } }),
    { code: 'REFLECTION_CLASS_CHANGE_INVALID' });
  const accepted = review(f, f.org.createReflectionExperience(input));
  f.setAdapter({ ...record, output: 'Changed output' });
  assert.throws(() => publish(f, accepted), { code: 'EXPERIENCE_SOURCE_CHANGED' });
  f.setAdapter({ ...record, taskId: 'changed-task' });
  assert.throws(() => publish(f, accepted), { code: 'EXPERIENCE_SOURCE_CHANGED' });
  f.setAdapter(record);
  assert.equal(publish(f, accepted).status, 'published');
});
