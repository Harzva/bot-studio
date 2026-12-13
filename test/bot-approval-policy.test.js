'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBotApprovalPolicy, modes } = require('../src/bot-approval-policy');
const scope = Object.freeze({
  botId: 'worker', hostId: 'fixture-mac', runId: 'run-1', callId: 'call-1', operation: 'observe-window',
  operationDigest: 'a'.repeat(64), targetRevision: 1, authorityRevision: 7,
});
const harvis = { type: 'harvis', id: 'wave_brain' };
const owner = { type: 'owner', id: 'local-owner' };
const bot = { type: 'bot', id: 'worker' };
function fixture(opts) {
  let now = 100, current = scope;
  const receipts = [];
  const policy = createBotApprovalPolicy({
    getAuthority: ({ entry, actor }) => ({
      allowed: actor.type === 'owner' || actor.type === 'harvis' && entry.mode === modes.HARVIS || actor.type === 'bot',
      grantId: 'scoped-grant', revision: 7,
    }),
    readCurrentScope: () => current, writeReceipt: r => { receipts.push(r); return true; },
    clock: () => now, ttlMs: 10, ...opts,
  });
  const decide = (entry, actor, outcome = 'allow') => policy.decide({ id: entry.id, digest: entry.digest, actor, outcome });
  return { policy, decide, receipts, tick: ms => { now += ms; }, change: next => { current = { ...scope, ...next }; } };
}

test('Harvis approves one exact request, stores attributable evidence, and cannot repeat it', () => {
  const f = fixture();
  const req = f.policy.issue(scope, modes.HARVIS);
  assert.throws(() => f.policy.issue(scope), /already pending/);
  assert.equal(f.policy.decide({ id: req.id, digest: 'b'.repeat(64), actor: harvis, outcome: 'allow' }).reason, 'APPROVAL_DECISION_INVALID');
  assert.equal(f.decide(req, harvis).status, 'approved');
  assert.equal(f.decide(req, harvis).reason, 'APPROVAL_NOT_PENDING');
  assert.deepEqual(f.receipts.map(r => [r.actor, r.scope.hostId, r.grantId, r.outcome]), [[harvis, 'fixture-mac', 'scoped-grant', 'allow']]);
});

test('an explicit one-time delegation can review an ask-mode request without changing its mode', () => {
  const f = fixture({ getAuthority: ({ actor }) => ({ allowed: actor.id === harvis.id, grantId: 'one-time-owner-delegation', revision: 7 }) });
  const r = f.policy.issue(scope);
  assert.equal(f.decide(r, harvis, 'deny').status, 'denied');
  assert.equal(f.receipts[0].mode, modes.ASK);
  assert.equal(f.decide(r, owner).reason, 'APPROVAL_NOT_PENDING');
});

test('owner and autonomous actors are distinct; a Bot cannot exercise another Bot grant or self-review', () => {
  const f = fixture();
  let r = f.policy.issue(scope);
  assert.equal(f.decide(r, bot).reason, 'ACTOR_OUT_OF_SCOPE');
  assert.equal(f.decide(r, owner).status, 'approved');
  r = f.policy.issue(scope, modes.AUTONOMOUS);
  assert.equal(f.decide(r, { type: 'bot', id: 'other' }).reason, 'ACTOR_OUT_OF_SCOPE');
  assert.equal(f.decide(r, { type: 'harvis', id: scope.botId }).reason, 'SELF_APPROVAL');
  assert.equal(f.decide(r, bot).status, 'approved');
  assert.deepEqual(f.receipts.map(x => x.actor.type), ['owner', 'bot']);
});

test('revocation, changed target, expired time and cancellation prevent approval', () => {
  for (const change of [{ authorityRevision: 8 }, { targetRevision: 2 }, { hostId: 'another-mac' }]) {
    const f = fixture(), r = f.policy.issue(scope, modes.HARVIS);
    f.change(change);
    assert.equal(f.decide(r, harvis).reason, 'APPROVAL_STALE');
    assert.equal(f.receipts.length, 0);
  }
  const f = fixture(), r = f.policy.issue(scope);
  f.tick(10);
  assert.equal(f.decide(r, owner).reason, 'APPROVAL_EXPIRED');
  const q = f.policy.issue(scope);
  assert.equal(f.policy.cancel(q.id), true);
  assert.equal(f.decide(q, owner).reason, 'APPROVAL_NOT_PENDING');
});

test('approval fails closed after failed or non-synchronous receipt storage', () => {
  for (const writeReceipt of [() => false, () => { throw new Error('disk failure'); }, async () => true]) {
    const f = fixture({ writeReceipt });
    const r = f.policy.issue(scope);
    assert.equal(f.decide(r, owner).reason, 'APPROVAL_RECEIPT_NOT_SAVED');
    assert.equal(f.decide(r, owner).reason, 'APPROVAL_NOT_PENDING');
  }
});

test('unavailable authority does not allow the action and escalation is distinct from approval', () => {
  const f = fixture({ getAuthority: () => { throw new Error('offline'); } });
  const r = f.policy.issue(scope, modes.HARVIS);
  assert.deepEqual(f.decide(r, harvis), { status: 'needs-owner', reason: 'REVIEW_UNAVAILABLE' });
  assert.equal(f.receipts.length, 0);
  const g = fixture(), q = g.policy.issue(scope, modes.HARVIS);
  assert.equal(g.decide(q, harvis, 'escalate').status, 'needs-owner');
  assert.equal(g.receipts[0].outcome, 'escalate');
  assert.equal(g.decide(q, harvis).status, 'needs-owner');
  assert.equal(g.decide(q, owner).status, 'approved');
  assert.equal(g.decide(q, owner).reason, 'APPROVAL_NOT_PENDING');
});

test('an approval left pending is not actionable in another host process', () => {
  const f = fixture(), g = fixture(), r = f.policy.issue(scope);
  assert.equal(g.decide(r, owner).reason, 'APPROVAL_NOT_PENDING');
  assert.throws(() => f.policy.issue({ ...scope, extra: true }), /exact host approval scope/);
  assert.throws(() => f.policy.issue({ ...scope, operationDigest: 'not a digest' }), /Invalid host approval scope/);
});

test('a reentrant approval during audit persistence cannot execute twice', () => {
  let first, followup;
  const f = fixture({ writeReceipt: () => { followup = f.decide(first, owner); return true; } });
  first = f.policy.issue(scope);
  assert.equal(f.decide(first, owner).status, 'approved');
  assert.equal(followup.reason, 'APPROVAL_IN_PROGRESS');
});

test('audit persists actor and digests across restart, excludes tool payloads, and fails closed on disk errors', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { ToolHistory } = require('../src/tool-history');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-approval-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = new ToolHistory(root);
  const f = fixture({ writeReceipt: receipt => history.recordApprovalDecision({ ...receipt, rawPrompt: 'not-in-audit', args: { token: 'no-secrets' } }) });
  const r = f.policy.issue(scope, modes.HARVIS);
  assert.equal(f.decide(r, harvis).status, 'approved');
  const file = fs.readFileSync(history.file, 'utf8');
  assert.doesNotMatch(file, /not-in-audit|no-secrets/);
  const [event] = new ToolHistory(root).list({ botId: 'worker' }).events;
  assert.deepEqual([event.actorType, event.actorId, event.approvalId, event.approvalDigest, event.callId, event.decision],
    ['harvis', 'wave_brain', r.id, r.digest, 'call-1', 'allow']);
  const original = history.file;
  history.file = path.join(original, 'tool-history.json');
  f.change({ callId: 'call-2' });
  const another = f.policy.issue({ ...scope, callId: 'call-2' }, modes.HARVIS);
  assert.equal(f.decide(another, harvis).reason, 'APPROVAL_RECEIPT_NOT_SAVED');
  assert.equal(history.list().events.length, 1);
  assert.equal(fs.readFileSync(original, 'utf8'), file);
});

test('callbacks cannot reenter consumption or revive a cancellation made during scope recheck', () => {
  let request, inner;
  const f = fixture({
    getAuthority: () => { inner = f.decide(request, owner); return { allowed: true, grantId: 'owner', revision: 7 }; },
    readCurrentScope: () => { assert.equal(f.policy.cancel(request.id), true); return scope; },
  });
  request = f.policy.issue(scope);
  assert.equal(f.decide(request, owner).reason, 'APPROVAL_NOT_PENDING');
  assert.equal(inner.reason, 'APPROVAL_IN_PROGRESS');
  assert.equal(f.receipts.length, 0);
});

test('expiry is rechecked at the actual consumption boundary', () => {
  const f = fixture({ readCurrentScope: () => { f.tick(10); return scope; } });
  const r = f.policy.issue(scope);
  assert.equal(f.decide(r, owner).reason, 'APPROVAL_EXPIRED');
  assert.equal(f.receipts.length, 0);
});

test('unavailable automatic authority leaves the same request exclusively with the owner', () => {
  let unavailable = true;
  const f = fixture({ getAuthority: () => {
    if (unavailable) throw new Error('offline');
    return { allowed: true, grantId: 'scoped-grant', revision: 7 };
  } });
  const r = f.policy.issue(scope, modes.HARVIS);
  assert.equal(f.decide(r, harvis).status, 'needs-owner');
  unavailable = false;
  assert.equal(f.decide(r, harvis).status, 'needs-owner');
  assert.equal(f.decide(r, owner).status, 'approved');
  assert.equal(f.receipts[0].actor.type, 'owner');
});

test('a new request cannot reuse a consumed single grant or completed call after history reopen', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { ToolHistory } = require('../src/tool-history');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-approval-once-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const create = (grantId, callId) => {
    const history = new ToolHistory(root);
    return fixture({ readCurrentScope: () => ({ ...scope, callId }),
      getAuthority: () => ({ allowed: true, grantId, revision: 7, oneTime: true, expiresAt: 110 }),
      writeReceipt: receipt => history.recordApprovalDecision(receipt) });
  };
  const attempt = (grant, callId) => {
    const f = create(grant, callId);
    return f.decide(f.policy.issue({ ...scope, callId }, modes.HARVIS), harvis);
  };
  assert.equal(attempt('single-delegation', 'call-1').status, 'approved');
  assert.equal(attempt('single-delegation', 'another-call').status, 'rejected');
  assert.equal(attempt('new-delegation', 'call-1').status, 'rejected');
  assert.equal(new ToolHistory(root).list().events.length, 1);
});

test('escalation keeps the original scope reserved and an owner can settle it once', () => {
  let duplicate;
  const f = fixture({ writeReceipt: receipt => {
    if (receipt.outcome === 'escalate') assert.throws(() => { duplicate = f.policy.issue(scope, modes.HARVIS); }, /already pending/);
    return true;
  } });
  const r = f.policy.issue(scope, modes.HARVIS);
  assert.equal(f.decide(r, harvis, 'escalate').status, 'needs-owner');
  assert.equal(duplicate, undefined);
  assert.equal(f.decide(r, owner).status, 'approved');
});

test('a saved decision does not authorize execution if expiry, revocation or cancellation intervenes during persistence', () => {
  for (const event of ['expiry', 'revision', 'cancel']) {
    let req;
    const f = fixture({ writeReceipt: () => {
      if (event === 'expiry') f.tick(11);
      else if (event === 'revision') f.change({ authorityRevision: 8 });
      else f.policy.cancel(req.id);
      return true;
    } });
    req = f.policy.issue(scope, modes.HARVIS);
    const result = f.decide(req, harvis);
    assert.equal(result.status, 'rejected');
    assert.equal(result.executionAuthorized, false);
    assert.equal(result.receipt.outcome, 'allow');
    assert.equal(f.decide(req, owner).reason, 'APPROVAL_NOT_PENDING');
  }
});

test('a stale history instance or clock rollback cannot reopen a consumed grant', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { ToolHistory } = require('../src/tool-history');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-approval-clock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = new ToolHistory(root), stale = new ToolHistory(root);
  const attempt = (writer, now, callId, grantId) => {
    const current = { ...scope, callId };
    const f = fixture({ clock: () => now, readCurrentScope: () => current,
      getAuthority: () => ({ allowed: true, grantId, revision: 7, oneTime: true, expiresAt: now + 10 }),
      writeReceipt: receipt => writer.recordApprovalDecision(receipt) });
    return f.decide(f.policy.issue(current, modes.HARVIS), harvis);
  };
  assert.equal(attempt(history, 100, 'call-1', 'old-grant').status, 'approved');
  assert.equal(attempt(stale, 101, 'call-1', 'old-grant').status, 'rejected');
  assert.throws(() => stale.record({ type: 'result', name: 'stale-writer' }), /changed outside this owner/);
  assert.equal(attempt(new ToolHistory(root), 101, 'call-1', 'old-grant').status, 'rejected');
  assert.equal(attempt(history, 120101, 'call-2', 'fresh-grant').status, 'approved');
  assert.equal(attempt(history, 101, 'call-1', 'old-grant').status, 'rejected');
  assert.equal(new ToolHistory(root).list().events.length, 2);
});
