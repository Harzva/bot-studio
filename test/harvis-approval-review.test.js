'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { observationReviewScope, reviewPrompt, reviewVerdict } = require('../src/harvis-approval-review');

const worker = { id: 'worker', executionLocation: 'node', nodeHostId: 'mac-1', permissionRevision: 1 };
const host = { connected: true, hostId: 'mac-1', epoch: 2 };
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
  const r = (text, tool_calls = []) => reviewVerdict({ text, tool_calls });
  assert.equal(r('{"decision":"allow"}'), 'allow');
  assert.equal(r('{"decision":"deny"}'), 'deny');
  assert.equal(r('{"decision":"escalate"}'), 'escalate');
  for (const text of ['allow', '{"decision":"allow","anything":true}', 'JSON: {"decision":"allow"}', '{}']) {
    assert.equal(r(text), 'escalate');
  }
  assert.equal(r('{"decision":"allow"}', [{ function: 'call' }]), 'escalate');
});
