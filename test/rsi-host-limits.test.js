'use strict';

// The real OpenBot service and core ledger enforce host limits before intent.
// Model execution and trusted validation are deterministic local fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

const skill = (id, extra = {}) => ({ id, name: id, desc: 'Fixture method', ...extra });
async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-rsi-limits-'));
  fs.chmodSync(home, 0o700);
  let handler, service;
  service = await openOrgWorkspaceService({ home, enableRsi: true,
    getBots: () => [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Worker', persona: 'baseline', model: 'fixture', harness: 'legacy', agent: null, executionLocation: 'local' }],
    getPrimaryBotId: () => 'brain', runText: input => handler(input) });
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  const spaceId = service.createSpace({ name: 'Limits fixture', leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1).id;
  return { service, target: { spaceId, botId: 'worker' },
    ledger() {
      const file = path.join(home, 'rsi', 'actions.json');
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { actions: {}, roots: {} };
    },
    async run(callback) {
      let callbackError;
      handler = async input => { try { return await callback(input); } catch (error) { callbackError = error; throw error; } };
      const sent = service.send({ spaceId, botId: 'worker', mode: 'private', text: 'Host limits fixture', requestId: 'limits-' + Math.random() });
      const result = await service.wait(sent.runId);
      if (callbackError) throw callbackError;
      assert.equal(result.status, 'done', result.error);
      return sent;
    }
  };
}
function adapt(input, actionId, patch) {
  return input.rsi.invoke('rsi_adapt', { actionId, expectedRevision: input.rsi.invoke('rsi_inspect', {}).revision,
    reason: 'Deterministic host limits fixture', ...patch });
}
function rejected(fn, codes = ['WORKSPACE_INSTANCE_INVALID', 'RSI_INVALID_PROFILE', 'INVALID_ARGUMENT']) {
  assert.throws(fn, error => {
    assert(codes.includes(error.code), 'Expected preflight error, got ' + error.code);
    return true;
  });
}
function cleanLedger(f) {
  const state = f.ledger();
  assert(!Object.values(state.actions).some(action => ['pending', 'uncertain'].includes(action.status)));
  return state;
}

test('oversized or host-normalized adaptations reject before intent or budget, and valid adaptations remain available', async t => {
  const f = await fixture(t);
  const run = await f.run(input => {
    const initial = input.rsi.invoke('rsi_inspect', {});
    const cases = [
      { set: { persona: 'x'.repeat(8001) } },
      { upsertSkills: [skill('long-desc', { desc: 'x'.repeat(8001) })] },
      { upsertSkills: Array.from({ length: 33 }, (_, index) => skill('skill-' + index)) },
      { upsertSkills: [skill('long-name', { name: 'x'.repeat(121) })] },
      { upsertSkills: [skill('trimmed-name', { name: ' Method ' })] },
      { set: { persona: 'nul\0persona' } },
      { upsertSkills: [skill('nul-desc', { desc: 'nul\0description' })] },
      { upsertSkills: [skill('host:invalid')] }
    ];
    for (let index = 0; index < cases.length; index++) {
      rejected(() => adapt(input, 'invalid-' + index, cases[index]));
      assert.equal(input.rsi.invoke('rsi_inspect', {}).revision, initial.revision);
      assert.deepEqual(cleanLedger(f), { actions: {}, roots: {} }, 'rejection must not create a ledger or consume allowance');
    }
    for (let index = 0; index < 3; index++) {
      const action = adapt(input, 'valid-' + index, { set: { persona: 'valid persona ' + index } });
      assert.equal(action.status, 'applied');
    }
    assert.throws(() => adapt(input, 'exhausted', { set: { persona: 'fourth persona' } }), { code: 'BUDGET_EXHAUSTED' });
    return { text: 'Host rejections did not exhaust the three valid changes' };
  });
  const state = cleanLedger(f);
  assert.equal(state.roots[run.runId].used, 3);
  assert.equal(Object.keys(state.actions).length, 3);
});

test('merged local skills reject the thirty-third item before intent, while replacing an existing item succeeds', async t => {
  const f = await fixture(t), initial = f.service.instance(f.target);
  const skills = Array.from({ length: 32 }, (_, index) => skill('local-' + index));
  f.service.saveInstance({ ...f.target, expectedRevision: initial.revision, patch: { skills } });
  const run = await f.run(input => {
    rejected(() => adapt(input, 'overflow', { upsertSkills: [skill('new-thirty-third')] }));
    assert.deepEqual(cleanLedger(f), { actions: {}, roots: {} });
    assert.equal(input.rsi.invoke('rsi_inspect', {}).profile.skills.length, 32);
    const result = adapt(input, 'replace-existing', { upsertSkills: [skill('local-0', { desc: 'Replacement body' })] });
    assert.equal(result.status, 'applied');
    assert.equal(result.after.profile.skills.length, 32);
    return { text: 'Merged local list stays bounded' };
  });
  assert.equal(cleanLedger(f).roots[run.runId].used, 1);
});

test('publication preview rejects a merged thirty-third class skill before approval or intent and preserves the ledger', async t => {
  const f = await fixture(t);
  let source;
  const first = await f.run(input => {
    source = adapt(input, 'source-skill', { upsertSkills: [skill('new-class-skill')] });
    input.onModelDispatch();
    return { text: 'Trusted fixture output' };
  });
  f.service.recordRsiValidation({ runId: first.runId, dispatchIndex: 0, actionId: source.id,
    status: 'passed', validator: 'fixture-output-validator', cost: 0 });
  // Existing host class declarations exercise the real merged-content limit.
  // This test only covers preflight, not provenance approval of manual assets.
  f.service.publishOptionalClassAssets({ botId: 'worker', expectedRevision: 0, knowledge: [],
    skills: Array.from({ length: 32 }, (_, index) => skill('class-' + index)) });
  const before = f.ledger();
  const second = await f.run(input => {
    const args = { actionId: 'publish-overflow', sourceActionId: source.id, expectedClassRevision: 1,
      skillIds: ['new-class-skill'], taskFamilies: ['workspace-text'], reason: 'Fixture merged class capacity' };
    rejected(() => input.rsi.preview('rsi_publish', args), ['CLASS_ASSETS_INVALID', 'RSI_INVALID_PROFILE']);
    rejected(() => input.rsi.invoke('rsi_publish', args, { approvalId: 'cannot-bypass-preflight' }), ['CLASS_ASSETS_INVALID', 'RSI_INVALID_PROFILE']);
    assert.deepEqual(cleanLedger(f), before);
    assert.equal(f.service.classAssetCatalog({ botId: 'worker' }).revision, 1);
    assert.equal(adapt(input, 'valid-after-publish-rejection', { set: { persona: 'Still usable' } }).status, 'applied');
    return { text: 'Publication overflow rejected without locking the global ledger' };
  });
  const state = cleanLedger(f);
  assert.equal(state.roots[second.runId].used, 1);
  assert.equal(Object.keys(state.actions).length, 2);
});
