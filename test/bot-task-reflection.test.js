'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applyTaskReflectionSetting, protectRendererBotSettings } = require('../src/bot-settings-state');
const { createBotTaskReflection, digest, POLICY } = require('../src/bot-task-reflection');

const DAY = 86_400_000;
const PLAN = ['Freeze the expected deliverables', 'Compare the saved output with that evidence'];
const criteria = ['Keep the original version available for rollback'];
const scope = { spaceId: 'personal', botId: 'alpha' };

function fixture(t, extras = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-reflection-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bots = new Map([['alpha', { id: 'alpha' }], ['beta', { id: 'beta' }]]);
  let clock = 1_900_000_000_000;
  const options = { home, getBot: id => bots.get(id), now: () => clock, ...extras };
  return { bots, home, fresh: () => createBotTaskReflection(options),
    service: createBotTaskReflection(options), later: days => { clock += days * DAY; }, time: () => clock };
}

function event(id, changes = {}) {
  return { ...scope, source: 'workspace', eventId: id, runId: id, taskId: id,
    outcome: 'completed', evidenceDigest: digest(id), title: 'Evidence before delivery',
    plan: PLAN, criteria, ...changes };
}

test('owner toggles one personal Bot, stale renderer snapshots cannot overwrite its choice and clones default on', () => {
  const original = { bots: [{ id: 'alpha', name: 'One' }, { id: 'beta', name: 'Two' }] };
  const result = applyTaskReflectionSetting(original, { botId: 'alpha', enabled: false, expectedRevision: 0 });
  assert.equal(result.revision, 1);
  assert.equal(result.state.bots[0].taskReflectionEnabled, false);
  assert.equal(result.state.bots[1].taskReflectionEnabled, undefined);
  const stale = { bots: [{ id: 'alpha', name: 'One', taskReflectionEnabled: true },
    { id: 'beta', name: 'Two' }, { id: 'gamma', name: 'Clone', taskReflectionEnabled: false }] };
  const loaded = protectRendererBotSettings(stale, result.state).state;
  assert.equal(loaded.bots[0].taskReflectionEnabled, false);
  assert.equal(loaded.bots[2].taskReflectionEnabled, undefined);
  assert.throws(() => applyTaskReflectionSetting(result.state, { botId: 'alpha', enabled: true, expectedRevision: 0 }),
    { code: 'STALE_REVISION' });
});

test('same-class workspace instances stay independent across restart and a personal override', t => {
  const f = fixture(t);
  const first = { spaceId: 'team_a', botId: 'alpha', instanceId: 'instance_a' };
  const second = { spaceId: 'team_b', botId: 'alpha', instanceId: 'instance_b' };
  f.bots.get('alpha').taskReflectionEnabled = false;
  assert.deepEqual(f.service.readInstancePolicy(first), { enabled: true, revision: 0 });
  assert.deepEqual(f.service.setInstancePolicy(first, { enabled: false, expectedRevision: 0 }), { enabled: false, revision: 1 });
  const reopened = f.fresh();
  assert.deepEqual(reopened.readInstancePolicy(first), { enabled: false, revision: 1 });
  assert.deepEqual(reopened.readInstancePolicy(second), { enabled: true, revision: 0 });
  assert.equal(reopened.record(event('first', first)).status, 'disabled');
  assert.equal(reopened.record(event('second', second)).status, 'observed');
  assert.equal(reopened.record(event('personal')).status, 'disabled');
  assert.throws(() => reopened.setInstancePolicy(first, { enabled: true, expectedRevision: 0 }), { code: 'STALE_REVISION' });
  f.later(1);
  reopened.setInstancePolicy(first, { enabled: true, expectedRevision: 1 });
  assert.equal(reopened.record(event('old_while_disabled', { ...first, settledAt: f.time() - DAY })).status, 'disabled');
});

test('frequency counts distinct tasks and keeps first and recent dates through replay and restart', t => {
  const f = fixture(t);
  const first = f.service.record(event('run_one', { taskId: 'task_one' }));
  assert.equal(first.status, 'observed');
  assert.equal(first.known, false);
  assert.equal(first.occurrences, 1);
  assert.deepEqual(f.service.list(scope), []);
  const retry = f.service.record(event('retry_one', { taskId: 'task_one' }));
  assert.equal(retry.occurrences, 1);
  assert.equal(retry.known, true);
  f.later(1);
  const next = f.service.record(event('run_two', { taskId: 'task_two' }));
  assert.equal(next.status, 'draft');
  assert.equal(next.methodId, first.methodId);
  assert.equal(next.recentOccurrences, POLICY.repeatThreshold);
  assert.equal(f.fresh().record(event('run_two', { taskId: 'task_two' })).status, 'duplicate');
  assert.equal(f.fresh().record(event('run_two', { taskId: 'task_two', evidenceDigest: digest('changed') })).status, 'conflict');
  const draft = f.fresh().list(scope)[0];
  assert.equal(draft.firstSeenAt, f.time() - DAY);
  assert.equal(draft.occurrences, 2);
  f.later(POLICY.reviewWindowDays + 1);
  assert.equal(f.fresh().list(scope)[0].recentOccurrences, 0);
});

test('a bound verification enriches one source task and stores the observed plan', t => {
  const f = fixture(t);
  f.service.record(event('run_one', { taskId: 'task_one' }));
  const checked = f.service.record(event('acceptance_receipt', { source: 'benchmark',
    taskId: 'task_one', runId: 'run_one', plan: [], criteria: [],
    review: { status: 'passed', kind: 'independent', receiptId: 'acceptance_receipt', reviewerId: 'beta',
      taskId: 'task_one', sourceRunId: 'run_one', outputDigest: digest('run_one') } }));
  assert.equal(checked.status, 'draft');
  assert.equal(checked.occurrences, 1);
  const draft = f.service.list(scope)[0];
  assert.equal(draft.review, 'passed');
  assert.equal(draft.reason, 'checked');
  assert.deepEqual(draft.plan, PLAN);
});

test('a verified class draft uses the exact source task when matching methods have different criteria', t => {
  const f = fixture(t);
  const instance = { spaceId: 'team_a', botId: 'alpha', instanceId: 'instance_a', instanceRevision: 2 };
  const first = f.service.record(event('method_a', { ...instance, title: 'Report one', criteria: ['Check the original units'] }));
  const second = f.service.record(event('method_b', { ...instance, title: 'Report two', criteria: ['Record observed sample dates'] }));
  assert.equal(first.methodId, second.methodId);
  const verification = { kind: 'independent', status: 'passed', reviewerId: 'beta', receiptId: 'method_b_review',
    taskId: 'method_b', sourceRunId: 'method_b', outputDigest: digest('method_b') };
  const checked = f.service.record(event('method_b_review', { ...instance, taskId: 'method_b', runId: 'method_b',
    title: '', plan: [], criteria: ['Record observed sample dates'], review: verification }));
  assert.equal(checked.occurrences, 2);
  const exact = f.service.verifiedDraft({ ...instance, reflectionId: first.methodId });
  assert.equal(exact.taskId, 'method_b');
  assert.equal(exact.title, 'Report two');
  assert.deepEqual(exact.criteria, ['Record observed sample dates']);
  assert.deepEqual(exact.plan, PLAN);
});

test('an incomplete plan, unknown outcome, or secret-like proposed step produces no candidate', t => {
  const f = fixture(t);
  assert.equal(f.service.record(event('unknown', { outcome: 'unknown' })).status, 'unconfirmed');
  assert.equal(f.service.record(event('trivial', { plan: [], criteria: [], planText: 'Pass. Everything is done.' })).status, 'no-candidate');
  assert.equal(f.service.record(event('unsafe', { plan: ['Set API_KEY=sk-' + 'a'.repeat(32)], criteria: [] })).status, 'no-candidate');
  assert.deepEqual(f.service.list(scope), []);
});

test('a verified observation links to existing knowledge and class skills without merging by title alone', t => {
  const match = { id: 'wiki_existing', revision: 4, kind: 'wiki' };
  const f = fixture(t, {
    getKnowledgeBinding: () => match,
    getClassBaseline: () => ({ version: 3, revision: 9, digest: digest('base'),
      skills: [{ id: 'existing', name: 'Evidence before delivery', desc: PLAN.join('\n') }] }),
  });
  const first = f.service.record(event('repeat_a'));
  const second = f.service.record(event('repeat_b'));
  assert.equal(first.methodId, second.methodId);
  assert.equal(f.service.list(scope)[0].classRecommendation.kind, 'update-skill');
  assert.deepEqual(f.service.list(scope)[0].knowledgeBinding, match);
  assert.equal(f.service.list(scope)[0].classRecommendation.classVersion, 3);
  const other = ['Restart the local renderer only', 'Read the restored visual layout'];
  f.service.record(event('other_a', { plan: other, criteria: [] }));
  f.service.record(event('other_b', { plan: other, criteria: [] }));
  assert.equal(f.service.list(scope)[0].classRecommendation.kind, 'needs-review');
  assert.equal(f.service.list(scope).length, 2);
});

test('a method already covered by its class accumulates evidence without creating a draft', t => {
  const exact = { id: 'existing', name: 'Evidence before delivery',
    desc: '## 执行步骤\n' + PLAN.map(line => '- ' + line).join('\n') + '\n\n' + criteria[0] };
  const f = fixture(t, { getClassBaseline: () => ({ version: 4, revision: 10, skills: [exact] }) });
  const first = f.service.record(event('covered_a'));
  const second = f.service.record(event('covered_b'));
  assert.equal(first.methodId, second.methodId);
  assert.equal(second.occurrences, 2);
  const [method] = f.service.list({ ...scope, includeObserved: true });
  assert.equal(method.classRecommendation.kind, 'covered');
  assert.equal(method.classRecommendation.skillId, exact.id);
  assert.equal(method.classRecommendation.classVersion, 4);
  assert.equal(method.draft, false);
});

test('authorized RsiBot aggregation groups methods but counts a known root task across Bots once', t => {
  const f = fixture(t);
  f.service.record(event('a1', { canonicalTaskId: 'shared_task' }));
  f.service.record(event('b1', { botId: 'beta', canonicalTaskId: 'shared_task' }));
  f.service.record(event('b2', { botId: 'beta', canonicalTaskId: 'other_task' }));
  f.service.record(event('org', { spaceId: 'team_a', instanceId: 'instance_a' }));
  const summary = f.fresh().summarize({ spaceId: 'personal', botIds: ['alpha', 'beta'] });
  assert.equal(summary.latest.length, 1);
  assert.equal(summary.latest[0].occurrences, 2);
  assert.equal(summary.latest[0].entries.length, 2);
  assert.ok(!JSON.stringify(summary).includes(PLAN[0]));
  assert.ok(!JSON.stringify(summary).includes('instance_a'));
  assert.deepEqual(f.service.summarize({ spaceId: 'team_a', botIds: ['alpha'], instances: [] }).latest, []);
});
