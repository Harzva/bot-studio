'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { environment } = require('./fixtures/project-async-crash-child');
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
function checkpoint(child) { return new Promise((resolve, reject) => {
  const timer = setTimeout(() => finish(new Error('Crash checkpoint timed out')), 18000);
  const message = value => value.type === 'checkpoint' ? finish(null, value) : value.type === 'failed' ? finish(new Error(value.error.message)) : null;
  const exit = (code, signal) => finish(new Error(`Child exited before checkpoint ${code}/${signal}`));
  function finish(error, value) { clearTimeout(timer); child.off('message', message); child.off('exit', exit); error ? reject(error) : resolve(value); }
  child.on('message', message); child.once('exit', exit);
}); }
for (const stage of ['dispatched', 'body-written']) test(`project async SIGKILL at ${stage} restores same real home without model replay`, { timeout: 30000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-project-async-crash-')));
  fs.chmodSync(home, 0o700);
  const child = fork(path.join(__dirname, 'fixtures/project-async-crash-child.js'), [home, stage], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let f, stderr = '';
  child.stderr.on('data', bytes => stderr = (stderr + bytes.toString()).slice(-4000));
  t.after(async () => { if (f) await f.close(); if (child.exitCode === null && child.signalCode === null) { const end = once(child, 'exit'); child.kill('SIGKILL'); await end; } fs.rmSync(home, { recursive: true, force: true }); });
  const before = await checkpoint(child);
  assert.equal(before.pid, child.pid); assert.equal(before.home, home);
  assert.equal(before.root.id, before.manifest.tasks[0][0].id);
  assert.ok(before.operation.steps.some(step => step.status === 'dispatched'));
  assert.equal(before.run.projectRef.id, before.manifest.projects[0].id);
  assert.equal(before.requests, stage === 'dispatched' ? 1 : 4);
  if (stage === 'body-written') { assert.equal(before.run.asyncAttempt.kind, 'summary'); assert.ok(before.run.asyncAttempt.preparedResult); assert.equal(before.run.asyncAttempt.resultRef, null); }
  const end = once(child, 'exit'), killedAt = new Date().toISOString();
  assert.equal(child.kill('SIGKILL'), true);
  const [exitCode, signal] = await end; assert.equal(exitCode, null); assert.equal(signal, 'SIGKILL');
  let replayRequests = 0;
  f = await environment({ home, seed: false, chatOnce: async () => { replayRequests++; throw Error('Unexpected recovery model invocation'); } });
  f.service.restore([before.manifest.spaceId]); await f.service.core.waitIdle();
  const ctx = f.service.ctx(before.manifest.spaceId, false, before.manifest.projects[0].id);
  const state = f.service.core.inspect(ctx, before.root.id), root = f.workspace.read(ctx.spaceId, 'WorkTask', before.root.id), run = f.workspace.read(ctx.spaceId, 'Run', before.run.id);
  assert.equal(replayRequests, 0); assert.equal(root.primaryProjectId, before.root.primaryProjectId); assert.deepEqual(root.creator, before.root.creator);
  assert.equal(run.projectRef.id, before.run.projectRef.id); assert.equal(run.taskRef.id, before.run.taskRef.id);
  const tasks = f.workspace.repository.listEntities({ spaceId: ctx.spaceId, type: 'WorkTask' });
  assert.equal(tasks.filter(task => !task.parentWorkTaskId).length, 6);
  for (const childTask of tasks.filter(task => task.parentWorkTaskId === root.id)) assert.equal(childTask.primaryProjectId, root.primaryProjectId);
  if (stage === 'dispatched') {
    assert.equal(state.hasUnknown, true); assert.equal(run.status, 'needs_review'); assert.equal(state.status, 'waiting_input'); assert.equal(state.summaryRef, null);
    await assert.rejects(() => f.service.command({ action: 'accept', spaceId: ctx.spaceId, projectId: root.primaryProjectId, rootId: root.id, requestId: 'false-accept', expected: { taskRevision: state.taskRevision, generation: state.generation, summaryDigest: '0'.repeat(64), criteriaSatisfied: true } }));
  } else {
    assert.equal(state.status, 'awaiting_review'); assert.equal(state.hasUnknown, false); assert.equal(run.status, 'done');
    const result = f.service.result(ctx, root.id, run.id); assert.equal(digest(result.text), before.run.asyncAttempt.preparedResult.digest); assert.equal(result.resultRef.digest, before.run.asyncAttempt.preparedResult.digest);
    assert.equal(root.status, 'awaiting_review'); // Metadata repair never accepts.
  }
  const evidenceDir = process.env.OPENBOT_PROJECT_ASYNC_CRASH_OUT || path.join(os.tmpdir(), 'openbot-project-async-crash-evidence');
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(evidenceDir, `project-async-${stage}.json`), JSON.stringify({ ok: true, stage, observedAt: new Date().toISOString(), evidence: 'new project-adoption coordinator + real org/team/SQLite/transcripts; deterministic loopback HTTP only',
    child: { pid: child.pid, exitCode, signal, killedAt, stderr }, originalHome: home, temporaryHomeRemovedAfterTest: true, before, recovered: { state, root, run }, recoveryRequests: replayRequests, parentTaskCount: 6 }, null, 2) + '\n', { mode: 0o600 });
});
