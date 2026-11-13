'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { observationReviewScope, reviewPrompt, reviewVerdict } = require('../src/harvis-approval-review');

const worker = { id: 'worker', executionLocation: 'node', nodeHostId: 'mac-1', permissionRevision: 1 };
const host = { connected: true, hostId: 'mac-1', epoch: 2, bots: [{id:'worker',cuaPolicyDigest:'d'.repeat(64)}] };
const approval = {
  id: 'request', runId: 'run', remoteTaskId: 'task', sessionId: 'session', botId: 'worker', hostId: 'mac-1',
  screenDriverId: 'official-cua', kind: 'cua', name: 'cua_computer', screenshot: 'secret-value',
  args: { targetId: 'window-1', operation: 'observe', hostVerification: {
    application: 'Fixture', window: 'Test', operation: { operation: 'observe', targetId: 'window-1' },
  } },
};

test('only a verified workstation observation is eligible; unsafe, wrong or changed scope stays separate', () => {
  const project = (a = approval, w = worker, h = host) => observationReviewScope(a, w, h);
  const base = project();
  assert.equal(base.scope.authorityRevision, 1);
  assert.equal(base.scope.targetRevision, 2);
  assert.equal(project({ ...approval, args: { ...approval.args, operation: 'click' } }), null);
  assert.equal(project({ ...approval, args: { ...approval.args, targetId: 'different' } }), null);
  assert.equal(project(approval, { ...worker, nodeHostId: 'other' }), null);
  assert.equal(project(approval, worker, { ...host, connected: false }), null);
  assert.notEqual(project({ ...approval, sessionId: 'other-session' }).scope.operationDigest, base.scope.operationDigest);
  assert.notEqual(project({ ...approval, remoteTaskId: 'other-task' }).scope.operationDigest, base.scope.operationDigest);
  const messages = reviewPrompt(base.description);
  assert.doesNotMatch(JSON.stringify(messages), /secret-value|remoteTaskId|targetId|operationDigest/);
});

test('only exact no-tools decisions can advance; malformed answers escalate', () => {
  const r = (text, tool_calls = [], finishReason = 'stop') => reviewVerdict({ text, tool_calls, finishReason });
  assert.equal(r('{"decision":"allow"}'), 'allow');
  assert.equal(r('{"decision":"deny"}'), 'deny');
  assert.equal(r('{"decision":"escalate"}'), 'escalate');
  for (const text of ['allow', '{"decision":"allow","anything":true}', 'JSON: {"decision":"allow"}', '{}']) {
    assert.equal(r(text), 'escalate');
  }
  assert.equal(r('{"decision":"allow"}', [{ function: 'call' }]), 'escalate');
  assert.equal(r('{"decision":"allow"}', [], 'content_filter'), 'escalate');
  assert.equal(r('{"decision":"allow"}', [], null), 'escalate');
  assert.equal(r('{"decision":"deny","decision":"allow"}'), 'escalate');
});

test('saved modes apply only to the exact approved target, expire, and are revocable', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { modes } = require('../src/bot-approval-policy');
  const { createObservationSettings, matchesTarget, MAX_AGE } = require('../src/harvis-observation-settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-observation-modes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let at = 10;
  const settings = () => createObservationSettings(dir, () => at);
  const desc = observationReviewScope(approval, worker, host).description;
  assert.equal(settings().current(worker.id), null);
  const grant = settings().set(modes.AUTONOMOUS, desc, 'harvis', null);
  assert.equal(settings().current(worker.id).id, grant.id);
  assert.equal(matchesTarget(grant, desc), true);
  assert.equal(matchesTarget(grant, { ...desc, window: 'Another window' }), false);
  assert.equal(matchesTarget(grant, { ...desc, cuaPolicyDigest: 'e'.repeat(64) }), false);
  assert.equal(settings().current('other'), null);
  assert.throws(() => settings().set(modes.HARVIS, desc, 'harvis', null), /changed/);
  assert.equal(settings().set(modes.ASK, desc, '', grant.id), null);
  const auto = settings().set(modes.HARVIS, desc, 'harvis', null);
  assert.equal(auto.mode, modes.HARVIS);
  at += MAX_AGE;
  assert.equal(settings().current(worker.id), null);
});

test('chatOnce preserves the actual provider terminal state for review', async t => {
  const server = require('node:http').createServer((req, res) => {
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({ choices:[{ finish_reason:'content_filter', message:{ content:'{"decision":"allow"}' } }] }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const result = await require('../src/llm').chatOnce({ apiKey:'fixture', model:'fixture',
    baseUrl:'http://127.0.0.1:'+server.address().port+'/v1', messages:[{role:'user',content:'fixture'}] });
  assert.equal(result.finishReason,'content_filter');
  assert.equal(reviewVerdict(result),'escalate');
});
