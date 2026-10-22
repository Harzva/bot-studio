'use strict';
// Real workspace persistence and RSI ports; deterministic execution fixtures,
// never provider-performance evidence or autonomous improvement claims.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const skill = { id: 'verify', name: 'Verify', desc: 'RSI_FIXTURE_VERIFY' };
const throws = (fn, code) => assert.throws(fn, { code });
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-rsi-workspace-'));
  let handler = () => ({ text: 'FIXTURE' });
  const options = { home, enableRsi: true,
    getBots: () => [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Worker', persona: 'baseline', model: 'fixture', harness: 'legacy', agent: null, executionLocation: 'local' }],
    getPrimaryBotId: () => 'brain', onChanged() {}, runText: input => handler(input) };
  let service = await openOrgWorkspaceService(options);
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  return { get service() { return service; },
    create(name) { return { spaceId: service.createSpace({ name, leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1).id, botId: 'worker' }; },
    async run(target, callback) {
      let callbackError;
      handler = async input => { try { return await callback(input); } catch (error) { callbackError = error; throw error; } };
      const { runId } = service.send({ ...target, mode: 'private', text: 'Deterministic RSI fixture', requestId: 'request-' + Math.random() });
      const result = await service.wait(runId);
      if (callbackError) throw callbackError; // Service catches executor failures; assertions must still fail this test.
      return { runId, result };
    },
    async reopen() { await service.close(); service = await openOrgWorkspaceService(options); },
  };
}
const adapt = (input, actionId, extra = {}) => input.rsi.invoke('rsi_adapt', { actionId, expectedRevision: input.rsi.invoke('rsi_inspect').revision, reason: 'Fixture task requires output verification', upsertSkills: [skill], ...extra });

test('workspace RSI adapts same-run context, freezes dispatches, requires host evidence and explicit cross-space approval', async t => {
  const f = await fixture(t), a = f.create('A'), b = f.create('B');
  let action;
  const first = await f.run(a, input => {
    assert.equal(typeof input.rsi.recordValidation, 'undefined');
    input.onModelDispatch();
    action = adapt(input, 'learn');
    const refreshed = input.rsi.refresh();
    assert.equal(refreshed.generation, 1);
    assert.match(JSON.stringify(refreshed.messages), /RSI_FIXTURE_VERIFY/);
    input.onModelDispatch();
    return { text: 'FIXTURE_VERIFIED_OUTPUT' };
  });
  assert.equal(first.result.status, 'done');
  const recorded = f.service.rsiRun(first.runId);
  assert.equal(recorded.dispatches.length, 2);
  assert.equal(recorded.dispatches[0].revision, action.before.revision);
  assert.equal(recorded.dispatches[1].configDigest, action.after.configDigest);
  const publication = { actionId: 'publish', sourceActionId: action.id, expectedClassRevision: 0, skillIds: ['verify'], taskFamilies: ['workspace-text'], reason: 'Offer fixture verification skill' };
  await f.run(a, input => {
    throws(() => input.rsi.invoke('rsi_publish', publication), 'RSI_APPROVAL_REQUIRED');
    input.rsi.preview('rsi_publish', publication);
    throws(() => input.rsi.invoke('rsi_publish', publication, { approvalId: 'fixture-host-grant' }), 'NO_POSITIVE_EVIDENCE');
    return { text: 'Done alone does not prove skill quality' };
  });
  const validation = { runId: first.runId, dispatchIndex: 0, actionId: action.id, status: 'passed', validator: 'fixture-output-check', cost: 0 };
  throws(() => f.service.recordRsiValidation(validation), 'EVIDENCE_MISMATCH');
  const failure = f.service.recordRsiValidation({ ...validation, dispatchIndex: 1, status: 'failed' });
  assert.equal(failure.outcome.sequence, 1);
  await f.run(a, input => {
    input.rsi.preview('rsi_publish', publication);
    throws(() => input.rsi.invoke('rsi_publish', publication, { approvalId: 'fixture-host-grant' }), 'NO_POSITIVE_EVIDENCE');
    return { text: 'Failed validation cannot publish' };
  });
  const observation = f.service.recordRsiValidation({ ...validation, dispatchIndex: 1 });
  assert.equal(observation.outcome.sequence, 2);
  assert.equal(observation.outcome.configDigest, action.after.configDigest);
  await f.run(a, input => {
    const preview = input.rsi.preview('rsi_publish', publication);
    assert.deepEqual(preview.args.skills, [skill]);
    input.rsi.invoke('rsi_publish', publication, { approvalId: 'fixture-explicit-approval' });
    return { text: 'Published' };
  });
  assert.equal(f.service.instance(b).sharedAssets.version, 0);
  const c = f.create('C after optional publication');
  assert.equal(f.service.instance(c).sharedAssets.version, 0);
  f.service.saveInstance({ ...b, expectedRevision: f.service.instance(b).revision, patch: { skills: [{ ...skill, desc: 'LOCAL_OVERRIDE' }] } });
  let adoption;
  await f.run(b, input => {
    const args = { actionId: 'adopt', releaseActionId: 'publish', expectedRevision: input.rsi.invoke('rsi_inspect').revision, reason: 'Explicitly adopt shared skill' };
    throws(() => input.rsi.invoke('rsi_adopt', args), 'RSI_APPROVAL_REQUIRED');
    input.rsi.preview('rsi_adopt', args);
    adoption = input.rsi.invoke('rsi_adopt', args, { approvalId: 'fixture-explicit-approval' });
    assert.match(JSON.stringify(input.rsi.refresh().messages), /LOCAL_OVERRIDE/);
    return { text: 'Adopted' };
  });
  await f.reopen();
  assert.equal(f.service.instance(b).sharedAssets.version, 1);
  assert.equal(f.service.instance(c).sharedAssets.version, 0);
  assert.equal(f.service.instance(f.create('D after restart')).sharedAssets.version, 0);
  await f.run(b, input => {
    const result = input.rsi.invoke('rsi_rollback', { actionId: 'undo-adopt', sourceActionId: adoption.id, expectedRevision: adoption.after.revision, reason: 'Restore prior binding' });
    assert.deepEqual(result.after.shared, adoption.before.shared);
    assert.deepEqual(result.after.profile, adoption.before.profile);
    return { text: 'Rolled back' };
  });
  assert.equal(f.service.instance(b).sharedAssets.version, 0);
});

test('workspace RSI has a durable three-change allowance and rejects injected task identity', async t => {
  const f = await fixture(t), a = f.create('Budget');
  const run = await f.run(a, input => {
    for (const injected of [{ target: a }, { changeLimit: 50 }, { rootTaskId: 'other' }]) throws(() => adapt(input, 'injected', injected), 'INVALID_ARGUMENT');
    for (let index = 0; index < 3; index++) adapt(input, 'change-' + index, { set: { persona: 'persona-' + index } });
    throws(() => adapt(input, 'fourth', { set: { persona: 'persona-4' } }), 'BUDGET_EXHAUSTED');
    return { text: 'Budget enforced' };
  });
  assert.equal(run.result.status, 'done');
  assert.equal(f.service.rsiRun(run.runId).actionIds.length, 3);
});

for (const mode of ['stop', 'settings']) test('workspace RSI refuses live operations after ' + mode, async t => {
  const f = await fixture(t), a = f.create(mode);
  const run = await f.run(a, input => {
    if (mode === 'stop') f.service.stop({ runId: input.runId });
    else f.service.saveInstance({ ...a, expectedRevision: f.service.instance(a).revision, patch: { persona: 'External settings change' } });
    throws(() => adapt(input, 'stale-' + mode), 'ORG_CANCELLED');
    throws(() => input.rsi.refresh(), 'ORG_CANCELLED');
    return { text: 'Must not commit' };
  });
  assert.notEqual(run.result.status, 'done');
  assert.equal(f.service.rsiRun(run.runId).actionIds.length, 0);
});
