'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AUTOMATION_STATE, createProactiveAutomation } = require('../src/proactive-automation');

const NOW = 1_800_000_000_000;
const SECRET_TO_KEEP_OUT_OF_INTENT = 'event text is only data';
const RULE = { name: '看工程', kind: 'scan', botId: 'bot01', projectId: 'project01' };
const EVENT = { name: 'CI 跟进', kind: 'event', botId: 'bot01', topic: 'ci.failed', scope: 'acme/work', prompt: '确认检查结果。' };
const WAIT = { name: '等 PR', kind: 'pr-wait', botId: 'bot01', pr: 'acme/work#2',
  originTaskId: 'clitask_parent', deadline: NOW + 180_000, events: ['ci-failed'] };

function deferred() {
  let resolve;
  const promise = new Promise(ready => { resolve = ready; });
  return { promise, resolve };
}

function pr(revision = 'a', ci = 'failed') {
  return { key: WAIT.pr, revision, head: revision.repeat(40), state: 'open', ci, review: 'none', mergeState: 'clean' };
}

function suggestion(revision = '1') {
  return { key: 'task:1', revision, title: '有任务需要确认', reason: '当前运行等待人工复核。',
    evidence: { source: 'workspace', projectId: 'project01', taskId: 'task01', revision } };
}

function harness(context, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'proactive-'));
  const handles = new Set(), receipts = new Map(), attempts = [];
  let now = NOW, binding = { botId: 'bot01', route: 'native', cwd: '/workspace/one', dev: 1, ino: 2 };
  let facts = { suggestions: [suggestion()], pr: pr() };
  context.after(() => {
    for (const service of handles) service.close();
    fs.rmSync(home, { recursive: true });
  });
  function remember(run, status = 'queued') {
    const receipt = { id: 'clitask_' + run.requestId, requestId: run.requestId, botId: run.botId, status };
    receipts.set(run.requestId, receipt);
    return receipt;
  }
  function open(ports = {}) {
    const service = createProactiveAutomation({
      home, now: () => now, resolveBinding: () => binding, observe: async () => facts,
      prEvents: (old, current) => current.ci === 'failed' && old.ci !== 'failed' ? ['ci-failed'] : [],
      dispatch: ({ run }, check) => { check(); attempts.push(run); return remember(run); },
      lookup: id => receipts.get(id) ?? null, ...overrides, ...ports
    });
    handles.add(service);
    return service;
  }
  return {
    home, attempts, remember, open, setNow: value => { now = value; },
    setBinding: value => { binding = value; }, setFacts: value => { facts = value; }
  };
}

async function rule(service, fields, enable = true) {
  const { rule: created, approval } = await service.command({ action: 'create', ...fields });
  assert.equal(created.status, 'paused');
  if (!enable) return created;
  return (await service.command({ action: 'enable', ruleId: created.id, ...approval })).rule;
}

async function show(service, item) {
  return service.command({ action: 'show', ruleId: item.id });
}

function signal(service, key = 'delivery-1', input = {}) {
  return service.command({ action: 'signal', topic: EVENT.topic, scope: EVENT.scope, key, ...input });
}

test('cold listing and preview leave no ledger, and new rules require an opt-in', async t => {
  const h = harness(t);
  const service = h.open();
  assert.equal(service.needsTick(), false);
  assert.deepEqual(await service.command({ action: 'list' }), { rules: [] });
  const preview = await service.command({ action: 'preview', rule: RULE });
  assert.equal(preview.status, 'paused');
  assert.equal(preview.rule.accessMode, 'read-only');
  assert.equal(fs.existsSync(path.join(h.home, AUTOMATION_STATE)), false);
  const saved = await rule(service, EVENT, false);
  assert.equal(fs.statSync(path.join(h.home, AUTOMATION_STATE)).mode & 0o777, 0o600);
  assert.equal(service.needsTick(), false);
  const event = await signal(service);
  assert.equal(event.results[0].status, 'paused');
  assert.equal(h.attempts.length, 0);
  const { approval } = await show(service, saved);
  await assert.rejects(service.command({ action: 'enable', ruleId: saved.id, ...approval, expectedRevision: 100 }), {
    code: 'AUTOMATION_REVISION_CHANGED'
  });
  await assert.rejects(service.command({ action: 'create', ...EVENT, accessMode: 'workspace-write' }), {
    code: 'AUTOMATION_INVALID'
  });
});

test('old approvals cannot arm a paused rule or authorize a workspace that changed after review', async t => {
  const h = harness(t);
  const service = h.open();
  const saved = await rule(service, EVENT, false);
  const original = (await show(service, saved)).approval;
  const other = await rule(service, { ...EVENT, topic: 'ci.passed' }, false);
  await assert.rejects(service.command({ action: 'enable', ruleId: other.id, ...original }), { code: 'AUTOMATION_BINDING_CHANGED' });
  await assert.rejects(service.command({ action: 'enable', ruleId: saved.id }), { code: 'AUTOMATION_APPROVAL_REQUIRED' });
  await service.command({ action: 'pause', ruleId: saved.id });
  await assert.rejects(service.command({ action: 'enable', ruleId: saved.id, ...original }), { code: 'AUTOMATION_REVISION_CHANGED' });
  const current = (await show(service, saved)).approval;
  h.setBinding({ botId: 'bot01', route: 'native', cwd: '/workspace/one', dev: 1, ino: 3 });
  await assert.rejects(service.command({ action: 'enable', ruleId: saved.id, ...current }), { code: 'AUTOMATION_BINDING_CHANGED' });
  assert.equal((await signal(service)).results[0].status, 'paused');
  assert.equal(h.attempts.length, 0);
  const checked = (await show(service, saved)).approval;
  await service.command({ action: 'enable', ruleId: saved.id, ...checked });
  await service.command({ action: 'pause', ruleId: saved.id });
  await assert.rejects(service.command({ action: 'enable', ruleId: saved.id, ...checked }), { code: 'AUTOMATION_REVISION_CHANGED' });
});

test('automation instructions reserve the existing runner limit for structured context', async t => {
  const service = harness(t).open();
  const prompt = '核'.repeat(4_000);
  const accepted = await service.command({ action: 'preview', ...EVENT, prompt });
  assert.equal(accepted.rule.prompt, prompt);
  await assert.rejects(service.command({ action: 'create', ...EVENT, prompt: prompt + '查' }), {
    code: 'AUTOMATION_INVALID'
  });
});

test('100 unchanged scans make one stable suggestion and no dispatch, and stale evidence requires a refresh', async t => {
  const h = harness(t);
  const service = h.open();
  const saved = await rule(service, RULE);
  const read = () => service.command({ action: 'scan', ruleId: saved.id });
  const first = (await read()).suggestions[0];
  for (let index = 1; index <= 100; index++) {
    h.setNow(NOW + index * 1000);
    assert.deepEqual((await read()).suggestions.map(item => ({ id: item.id, observedAt: item.observedAt })),
      [{ id: first.id, observedAt: first.observedAt }]);
  }
  assert.equal(h.attempts.length, 0);
  h.setFacts({ suggestions: [suggestion('2')] });
  const { approval } = await show(service, saved);
  await assert.rejects(service.command({ action: 'accept', ruleId: saved.id, suggestionId: first.id, ...approval }), {
    code: 'AUTOMATION_SUGGESTION_STALE'
  });
  const next = (await read()).suggestions[0];
  const adopt = () => service.command({ action: 'accept', ruleId: saved.id, suggestionId: next.id, ...approval });
  const adopted = await Promise.all([adopt(), adopt()]);
  assert.equal(adopted[0].run.requestId, adopted[1].run.requestId);
  assert.equal(h.attempts.length, 1);
  assert.equal(h.attempts[0].trigger.evidence.revision, '2');
  assert.equal((await show(service, saved)).suggestions[0].status, 'accepted');
  await service.command({ action: 'pause', ruleId: saved.id });
  assert.equal((await adopt()).run.requestId, adopted[0].run.requestId);
  assert.equal(h.attempts.length, 1);
});

test('dismissing a suggestion remains effective after the same facts leave and return', async t => {
  const h = harness(t);
  const service = h.open(), saved = await rule(service, RULE);
  const read = () => service.command({ action: 'scan', ruleId: saved.id });
  const first = (await read()).suggestions[0];
  await service.command({ action: 'dismiss', ruleId: saved.id, suggestionId: first.id });
  h.setFacts({ suggestions: [] });
  assert.deepEqual((await read()).suggestions, []);
  service.close();
  const reopened = h.open();
  h.setFacts({ suggestions: [suggestion()] });
  const repeated = (await reopened.command({ action: 'scan', ruleId: saved.id })).suggestions[0];
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.status, 'dismissed');
  assert.equal(h.attempts.length, 0);
});

test('the scheduled rule validates scope and advances only the latest elapsed slot', async t => {
  const h = harness(t);
  const service = h.open();
  const config = { name: '每分钟检查', kind: 'schedule', botId: 'bot01', at: NOW + 60_000,
    intervalMs: 60_000, prompt: '检查工作交付。' };
  const saved = await rule(service, config);
  await service.tick();
  h.setNow(NOW + 240_000);
  await Promise.all([service.tick(), service.tick()]);
  assert.equal(h.attempts.length, 1);
  assert.equal(h.attempts[0].trigger.scheduledAt, NOW + 240_000);
  service.close();
  const reopened = h.open();
  await reopened.tick();
  h.setNow(NOW + 180_000);
  await reopened.tick();
  assert.equal(h.attempts.length, 1);
  assert.equal((await show(reopened, saved)).runs.length, 1);
});

test('old failed PRs establish a baseline, and a later CI failure uses the original task and latest head', async t => {
  const h = harness(t);
  const service = h.open(), saved = await rule(service, WAIT);
  await service.tick();
  assert.equal(h.attempts.length, 0);
  h.setNow(NOW + 60_000);
  h.setFacts({ pr: pr('b', 'passed') });
  await service.tick();
  assert.equal(h.attempts.length, 0);
  h.setNow(NOW + 120_000);
  h.setFacts({ pr: pr('c', 'failed') });
  await service.tick();
  assert.equal(h.attempts.length, 1);
  const [run] = h.attempts;
  assert.equal(run.reason, 'pr-event');
  assert.equal(run.originTaskId, WAIT.originTaskId);
  assert.equal(run.trigger.pr.head, 'c'.repeat(40));
  assert.equal((await show(service, saved)).rule.status, 'consumed');
  h.setNow(NOW + 180_000);
  await service.tick();
  assert.equal(h.attempts.length, 1);
});

test('deadline and a concurrently observed PR event race through one persistent occurrence', async t => {
  const h = harness(t);
  const slow = deferred(), started = deferred();
  let pendingObservation = false;
  const service = h.open({ observe: async () => {
    if (pendingObservation) { started.resolve(); await slow.promise; return { pr: pr('b', 'failed') }; }
    return { pr: pr('a', 'passed') };
  } });
  const saved = await rule(service, WAIT);
  pendingObservation = true;
  h.setNow(NOW + 60_000);
  const pending = service.tick();
  await started.promise;
  h.setNow(WAIT.deadline);
  await h.open().tick();
  assert.equal(h.attempts.length, 1);
  assert.equal(h.attempts[0].reason, 'deadline');
  assert.deepEqual(h.attempts[0].trigger, { deadline: WAIT.deadline, prRef: WAIT.pr });
  slow.resolve();
  await pending;
  assert.equal(h.attempts.length, 1);
  assert.equal((await show(service, saved)).runs.length, 1);
});

test('a matching CI observation is blocked if the PR changes between reservation and admission', async t => {
  const h = harness(t);
  let reads = 0;
  const service = h.open({ observe: async () => ({
    pr: [pr('a', 'passed'), pr('b', 'failed'), pr('c', 'pending')][Math.min(reads++, 2)]
  }) });
  const saved = await rule(service, WAIT);
  h.setNow(NOW + 60_000);
  await service.tick();
  assert.equal(h.attempts.length, 0);
  const [run] = (await show(service, saved)).runs;
  assert.equal(run.status, 'blocked');
  assert.equal(run.problem.code, 'AUTOMATION_PR_CHANGED');
});

test('a queued PR task rechecks its triggering head at actual runner start', async t => {
  const h = harness(t);
  let permit;
  h.setFacts({ pr: pr('a', 'passed') });
  const service = h.open({ dispatch: ({ run }, check) => {
    check();
    permit = check;
    return h.remember(run);
  } });
  await rule(service, WAIT);
  h.setFacts({ pr: pr('b', 'failed') });
  h.setNow(NOW + 60_000);
  await service.tick();
  await permit.revalidate();
  h.setFacts({ pr: pr('c', 'pending') });
  await assert.rejects(permit.revalidate(), { code: 'AUTOMATION_PR_CHANGED' });
});

test('an idle event-only rule requires no polling until its receipt needs reconciliation', async t => {
  const h = harness(t);
  const service = h.open();
  await rule(service, EVENT);
  assert.equal(service.needsTick(), false);
  await signal(service);
  assert.equal(service.needsTick(), true);
});

test('an already admitted request with a lost reply is restored by original ID and never reissued', async t => {
  const h = harness(t);
  const service = h.open({ dispatch: ({ run }, check) => {
    check();
    h.attempts.push(run);
    h.remember(run, 'completed');
    throw new Error('lost reply');
  } });
  const saved = await rule(service, EVENT);
  const wrong = await signal(service, 'delivery-1', { scope: 'acme/other' });
  assert.equal(wrong.matched, 0);
  const first = await signal(service, 'delivery-1', { detail: { comment: SECRET_TO_KEEP_OUT_OF_INTENT } });
  const [original] = first.results;
  assert.equal(original.run.status, 'unknown');
  service.close();
  const reopened = h.open();
  const duplicate = (await signal(reopened, 'delivery-1', { detail: { comment: 'different replay' } })).results[0];
  assert.equal(duplicate.replay, true);
  assert.equal(duplicate.run.requestId, original.run.requestId);
  assert.equal(duplicate.run.status, 'completed');
  assert.deepEqual(duplicate.run.trigger.detail, { comment: SECRET_TO_KEEP_OUT_OF_INTENT });
  assert.equal(h.attempts.length, 1);
  assert.equal((await show(reopened, saved)).runs.length, 1);
});

test('crash while awaiting dispatch leaves an unknown original request when no receipt exists', async t => {
  const h = harness(t);
  const gate = deferred(), claimed = deferred();
  const service = h.open({ dispatch: async ({ run }, check) => {
    check();
    claimed.resolve(run.requestId);
    await gate.promise;
    return null;
  } });
  const saved = await rule(service, EVENT);
  const pending = signal(service);
  const requestId = await claimed.promise;
  assert.equal((await show(service, saved)).runs[0].status, 'dispatching');
  service.close();
  const reopened = h.open();
  await reopened.tick();
  const recovered = await reopened.command({ action: 'reconcile', requestId });
  assert.equal(recovered.run.status, 'unknown');
  assert.equal((await signal(reopened)).results[0].run.requestId, requestId);
  assert.equal(h.attempts.length, 0);
  gate.resolve();
  await pending;
});

test('pausing a rule revokes an in-process admission permit and drift blocks future requests', async t => {
  const h = harness(t);
  const gate = deferred(), claimed = deferred();
  const service = h.open({ dispatch: async ({ run }, check) => {
    claimed.resolve();
    await gate.promise;
    check();
    h.attempts.push(run);
    return h.remember(run);
  } });
  const saved = await rule(service, EVENT);
  const pending = signal(service);
  await claimed.promise;
  await service.command({ action: 'pause', ruleId: saved.id });
  gate.resolve();
  await pending;
  assert.equal(h.attempts.length, 0);
  await service.command({ action: 'enable', ruleId: saved.id, ...(await show(service, saved)).approval });
  h.setBinding({ botId: 'bot01', route: 'dsh', cwd: '/workspace/one', dev: 1, ino: 2 });
  assert.equal((await signal(service, 'delivery-2')).results[0].status, 'blocked');
  assert.equal((await show(service, saved)).rule.problem.code, 'AUTOMATION_BINDING_CHANGED');
  assert.equal(h.attempts.length, 0);
});

test('a consumed one-shot preserves its process permit until pause or restart', async t => {
  const h = harness(t);
  let permit;
  const service = h.open({ dispatch: ({ run }, check) => {
    check();
    permit = check;
    return h.remember(run);
  } });
  const saved = await rule(service, WAIT);
  h.setNow(WAIT.deadline);
  await service.tick();
  assert.equal((await show(service, saved)).rule.status, 'consumed');
  permit();
  await permit.revalidate();
  service.close();
  assert.throws(() => permit(), { code: 'AUTOMATION_CLOSED' });
  const reopened = h.open();
  const { approval } = await show(reopened, saved);
  await assert.rejects(reopened.command({ action: 'enable', ruleId: saved.id, ...approval }), { code: 'AUTOMATION_ALREADY_TRIGGERED' });
});

test('a trusted pre-admission capacity refusal retries the same ID', async t => {
  const h = harness(t);
  const requests = [];
  const service = h.open({ dispatch: ({ run }, check) => {
    check();
    requests.push(run.requestId);
    if (requests.length === 1) throw Object.assign(new Error('queue full'), { code: 'CLI_BUSY' });
    return h.remember(run);
  } });
  const saved = await rule(service, EVENT);
  assert.equal((await signal(service)).results[0].run.status, 'busy');
  await service.tick();
  assert.equal(requests.length, 1);
  h.setNow(NOW + 5000);
  await service.tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.equal((await show(service, saved)).runs[0].status, 'submitted');
});

test('a replaced or symlinked ledger seals live authorization', async t => {
  const h = harness(t);
  const service = h.open();
  await rule(service, EVENT);
  const state = path.join(h.home, AUTOMATION_STATE);
  const before = state + '.original';
  fs.renameSync(state, before);
  fs.symlinkSync(before, state);
  await assert.rejects(signal(service), { code: 'AUTOMATION_STORAGE_UNSAFE' });
  assert.equal(h.attempts.length, 0);
});
