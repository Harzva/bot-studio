'use strict';

// Real persistent workspace/RSI services; execution and validation below are
// deterministic fixtures, not evidence of model quality improvements.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');

const bots = () => [{ id: 'brain', name: 'Brain' }, { id: 'worker', name: 'Worker', persona: 'baseline', model: 'fixture', harness: 'legacy', agent: null, executionLocation: 'local' }];
function temporary(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-rsi-evidence-status-'));
  fs.chmodSync(home, 0o700);
  return home;
}
async function fixture(t) {
  const home = temporary(t), file = path.join(home, 'rsi', 'executions.json');
  let handler = () => ({ text: 'FIXTURE' }), service;
  const open = () => openOrgWorkspaceService({ home, enableRsi: true, getBots: bots, getPrimaryBotId: () => 'brain', runText: input => handler(input) });
  service = await open();
  t.after(async () => { try { await service.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  return { home, file, get service() { return service; },
    create() { return { spaceId: service.createSpace({ name: 'Evidence status', leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1).id, botId: 'worker' }; },
    start(target, callback) {
      handler = callback;
      return service.send({ ...target, mode: 'private', text: 'Deterministic status fixture', requestId: 'status-request' });
    },
    async reopen() { await service.close(); service = await open(); }
  };
}
function adapted(input) {
  const current = input.rsi.invoke('rsi_inspect', {});
  return input.rsi.invoke('rsi_adapt', { actionId: 'status-adaptation', expectedRevision: current.revision,
    reason: 'Fixture needs a reusable output check', upsertSkills: [{ id: 'verify', name: 'Verify', desc: 'FIXTURE_VERIFICATION' }] });
}
const validation = (runId, actionId) => ({ runId, actionId, dispatchIndex: 0, status: 'passed', validator: 'fixture-output-check', cost: 0 });
function sidecar(f, runId) { return JSON.parse(fs.readFileSync(f.file, 'utf8')).runs[runId]; }
function noStatus(f, runId) { assert.equal(Object.hasOwn(sidecar(f, runId), 'status'), false, 'the evidence sidecar must not own a second status'); }

test('done reads authority directly, performs no second evidence write, and remains valid after reopen', async t => {
  const f = await fixture(t), target = f.create();
  let action, beforeFinish;
  const sent = f.start(target, input => {
    action = adapted(input);
    input.onModelDispatch();
    beforeFinish = fs.readFileSync(f.file);
    return { text: 'FIXTURE_DONE' };
  });
  const result = await f.service.wait(sent.runId);
  assert.equal(result.status, 'done');
  assert.deepEqual(fs.readFileSync(f.file), beforeFinish, 'finishing must not write evidence after the conversation commit');
  assert.equal(f.service.rsiRun(sent.runId).status, 'done'); noStatus(f, sent.runId);
  await f.reopen();
  assert.equal((await f.service.wait(sent.runId)).status, 'done');
  assert.equal(f.service.rsiRun(sent.runId).status, 'done'); noStatus(f, sent.runId);
  const observation = f.service.recordRsiValidation(validation(sent.runId, action.id));
  assert.equal(observation.outcome.status, 'passed');
  assert.equal(observation.outcome.configDigest, action.after.configDigest);
});

test('explicit stop reads cancelled authority immediately and after reopening, and cannot validate as a completed run', async t => {
  const f = await fixture(t), target = f.create();
  let action, beforeStop;
  const sent = f.start(target, input => {
    action = adapted(input); input.onModelDispatch();
    beforeStop = fs.readFileSync(f.file);
    f.service.stop({ runId: input.runId });
    return { text: 'LATE_FIXTURE_RESULT' };
  });
  assert.equal((await f.service.wait(sent.runId)).status, 'cancelled');
  assert.deepEqual(fs.readFileSync(f.file), beforeStop);
  assert.equal(f.service.rsiRun(sent.runId).status, 'cancelled'); noStatus(f, sent.runId);
  assert.throws(() => f.service.recordRsiValidation(validation(sent.runId, action.id)), { code: 'EVIDENCE_MISMATCH' });
  await f.reopen();
  assert.equal(f.service.rsiRun(sent.runId).status, 'cancelled');
  assert.equal((await f.service.wait(sent.runId)).status, 'cancelled'); noStatus(f, sent.runId);
});

test('normal close cancels the active run without a second evidence terminal commit and reopening uses that authority', async t => {
  const f = await fixture(t), target = f.create();
  let begin, action, beforeClose;
  const started = new Promise(resolve => { begin = resolve; });
  const sent = f.start(target, input => {
    action = adapted(input); input.onModelDispatch();
    beforeClose = fs.readFileSync(f.file);
    begin();
    return new Promise(resolve => input.signal.addEventListener('abort', () => resolve({ text: 'LATE_ON_CLOSE' }), { once: true }));
  });
  await started;
  assert.equal(f.service.rsiRun(sent.runId).status, 'running');
  await f.service.close();
  assert.deepEqual(fs.readFileSync(f.file), beforeClose); noStatus(f, sent.runId);
  await f.reopen();
  assert.equal((await f.service.wait(sent.runId)).status, 'cancelled');
  assert.equal(f.service.rsiRun(sent.runId).status, 'cancelled');
  assert.throws(() => f.service.recordRsiValidation(validation(sent.runId, action.id)), { code: 'EVIDENCE_MISMATCH' });
});

test('a busy evidence journal after real dispatch cannot tear authoritative completion and validation works after unlocking', async t => {
  const f = await fixture(t), target = f.create(), lock = f.file + '.lock';
  let action, beforeFinish;
  const sent = f.start(target, input => {
    action = adapted(input); input.onModelDispatch();
    beforeFinish = fs.readFileSync(f.file);
    fs.mkdirSync(lock, { mode: 0o700 });
    return { text: 'FIXTURE_DONE_WITH_BUSY_EVIDENCE' };
  });
  assert.equal((await f.service.wait(sent.runId)).status, 'done');
  assert.deepEqual(fs.readFileSync(f.file), beforeFinish);
  assert.throws(() => f.service.rsiRun(sent.runId), { code: 'JOURNAL_BUSY' });
  fs.rmdirSync(lock);
  const run = f.service.rsiRun(sent.runId);
  assert.equal(run.status, 'done');
  assert.equal(run.dispatches.length, 1);
  assert.equal(run.dispatches[0].configDigest, action.after.configDigest);
  noStatus(f, sent.runId);
  const observation = f.service.recordRsiValidation(validation(sent.runId, action.id));
  assert.equal(observation.outcome.status, 'passed');
  await f.reopen();
  assert.equal(f.service.rsiRun(sent.runId).status, 'done');
});

test('abrupt process exit leaves no invented terminal status and startup maps RSI status to interrupted conversation authority', async t => {
  const home = temporary(t);
  let service;
  t.after(async () => { try { await service?.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  const script = `
    const fs = require('node:fs');
    const { openOrgWorkspaceService } = require(${JSON.stringify(require.resolve('../src/org-workspace-service'))});
    (async () => {
      const service = await openOrgWorkspaceService({ home: process.argv[1], enableRsi: true,
        getBots: ${bots.toString()}, getPrimaryBotId: () => 'brain', runText(input) {
          const current = input.rsi.invoke('rsi_inspect', {});
          const action = input.rsi.invoke('rsi_adapt', { actionId: 'crash-adaptation', expectedRevision: current.revision,
            reason: 'Crash fixture', set: { persona: 'crash fixture persona' } });
          input.onModelDispatch();
          fs.writeSync(1, JSON.stringify({ runId: input.runId, actionId: action.id }));
          process.exit(0); // Deliberately bypass service.close and task completion.
        } });
      const space = service.createSpace({ name: 'Crash fixture', leaderBotId: 'worker', memberBotIds: ['worker'] }).spaces.at(-1);
      service.send({ spaceId: space.id, botId: 'worker', mode: 'private', text: 'Crash fixture', requestId: 'crash-fixture' });
    })().catch(error => { console.error(error); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', script, home], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const { runId, actionId } = JSON.parse(child.stdout);
  service = await openOrgWorkspaceService({ home, enableRsi: true, getBots: bots, getPrimaryBotId: () => 'brain', runText: () => { throw new Error('Recovery must not automatically execute'); } });
  assert.equal((await service.wait(runId)).status, 'interrupted');
  assert.equal(service.rsiRun(runId).status, 'interrupted');
  assert.equal(service.rsiRun(runId).dispatches.length, 1);
  assert.throws(() => service.recordRsiValidation(validation(runId, actionId)), { code: 'EVIDENCE_MISMATCH' });
  noStatus({ file: path.join(home, 'rsi', 'executions.json') }, runId);
});
