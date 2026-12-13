'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createProactiveFactReader, normalizePrSnapshot, parsePrRef, prEvents, readGithubPr,
} = require('../src/proactive-facts');

const PROJECT = 'project_selected';
const OTHER_PROJECT = 'project_other';
const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);
const OPENED = '2026-12-05T00:04:00.000Z';
const CLOSED = '2026-12-05T00:06:00.000Z';
const REF = parsePrRef('Example/Library#12');

function task(id, status, extra = {}) {
  return { type: 'WorkTask', id, primaryProjectId: PROJECT, revision: 1, updatedAt: OPENED, goal: '检查任务 ' + id, status, ...extra };
}

function run(id, taskId, extra = {}) {
  return { type: 'Run', id, taskRef: { type: 'WorkTask', id: taskId },
    projectRef: { type: 'Project', id: PROJECT }, revision: 3, createdAt: OPENED, ...extra };
}

function makeWorkspace({ tasks = [], runs = [], leases = [], project = {}, denied = false } = {}) {
  const calls = [];
  const workspace = {
    selection(spaceId) {
      assert.equal(spaceId, 'personal');
      calls.push(['selection', spaceId]);
      if (denied) throw Object.assign(new Error('revoked'), { code: 'UW_SCOPE_REVOKED' });
    },
    state() { assert.fail('polling the workbench projection can write'); },
    repository: {
      getEntity({ spaceId, ref }) {
        assert.equal(spaceId, 'personal');
        calls.push(['getEntity', ref]);
        return { type: 'Project', id: PROJECT, ...project };
      },
      listEntities({ spaceId, type }) {
        assert.equal(spaceId, 'personal');
        calls.push(['listEntities', type]);
        return { WorkTask: tasks, Run: runs, WorktreeLease: leases }[type];
      },
    },
  };
  return { calls, workspace };
}

function pr(raw = {}) {
  return {
    number: REF.number, url: 'https://github.com/Example/Library/pull/12', headRefOid: HEAD,
    state: 'OPEN', mergeStateStatus: 'CLEAN', reviewDecision: 'REVIEW_REQUIRED', isDraft: false,
    latestReviews: [],
    statusCheckRollup: [{ __typename: 'CheckRun', workflowName: 'verify', name: 'build',
      status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: OPENED, completedAt: CLOSED }],
    ...raw,
  };
}

function ci(name, status, conclusion = null, extra = {}) {
  return { __typename: 'CheckRun', workflowName: 'verify', name, status, conclusion, startedAt: OPENED,
    completedAt: status === 'COMPLETED' ? CLOSED : null, ...extra };
}

const snapshot = raw => normalizePrSnapshot(raw, REF);

test('polls only the chosen personal project and returns one suggestion per current work item', async () => {
  const tasks = [
    task('needs-input', 'waiting_input'),
    task('needs-review', 'awaiting_review'),
    task('failed', 'failed'),
    task('unknown-result', 'running'),
    task('quarantined', 'running'),
    task('complete', 'completed'),
    task('other', 'failed', { primaryProjectId: OTHER_PROJECT }),
    task('archived', 'failed', { archivedAt: CLOSED }),
    task('deleted', 'awaiting_review', { deletedAt: CLOSED }),
    task('async-child', 'waiting_input', { asyncParent: 'root' }),
  ];
  const runs = [
    run('run_older', 'needs-input', { outcomeUnknown: true, revision: 9 }),
    run('run_newer', 'needs-input', { createdAt: CLOSED }),
    run('run_unknown', 'unknown-result', { outcomeUnknown: true, prompt: 'private run response' }),
  ];
  const leases = [
    { id: 'lease_quarantined', projectId: PROJECT, taskId: 'quarantined', status: 'quarantined',
      revision: 4, worktreePath: '/Users/private/hidden' },
    { id: 'lease_outside', projectId: OTHER_PROJECT, taskId: 'failed', status: 'quarantined', revision: 5 },
  ];
  const { calls, workspace } = makeWorkspace({ tasks, runs, leases });
  const observe = createProactiveFactReader({ getWorkspace: () => workspace,
    readPr: () => assert.fail('a project-only poll must not call GitHub') });
  const observed = await observe({ projectId: PROJECT });
  assert.deepEqual(calls.slice(0, 2), [['selection', 'personal'], ['getEntity', { type: 'Project', id: PROJECT }]]);
  assert.equal(observed.pr, null);
  assert.deepEqual(Object.fromEntries(observed.suggestions.map(item => [item.evidence.taskId, item.evidence.status])), {
    'failed': 'failed', 'needs-input': 'waiting_input', 'needs-review': 'awaiting_review',
    'quarantined': 'unknown', 'unknown-result': 'unknown',
  });
  assert.equal(observed.suggestions.find(item => item.evidence.taskId === 'needs-input').evidence.runId, 'run_newer');
  assert.equal(observed.suggestions.find(item => item.evidence.taskId === 'quarantined').evidence.leaseId, 'lease_quarantined');
  assert.doesNotMatch(JSON.stringify(observed), /private run response|\/Users\/private|lease_outside/);
});

test('produces a byte-stable projection over 100 identical project and PR observations', async () => {
  const tasks = [task('a', 'awaiting_review'), task('b', 'waiting_input')];
  const reviews = [{ state: 'APPROVED', submittedAt: OPENED }, { state: 'COMMENTED', submittedAt: CLOSED }];
  const checks = [ci('unit', 'COMPLETED', 'FAILURE'), ci('docs', 'COMPLETED', 'SUCCESS')];
  const { workspace } = makeWorkspace({ tasks });
  const observe = createProactiveFactReader({
    getWorkspace: () => workspace,
    readPr: ref => {
      assert.deepEqual(ref, REF);
      return pr({ latestReviews: reviews, statusCheckRollup: checks, arbitraryTime: Date.now() });
    },
  });
  const rule = { projectId: PROJECT, pr: 'Example/Library#12' };
  const first = await observe(rule);
  assert.equal(first.suggestions.length, 3);
  for (let i = 1; i < 100; i++) {
    tasks.reverse();
    reviews.reverse();
    checks.reverse();
    assert.deepEqual(await observe(rule), first);
  }
});

test('makes evidence stale after a task moves, changes status, or is archived', async () => {
  const tasks = [task('a', 'waiting_input')];
  const { workspace } = makeWorkspace({ tasks });
  const observe = createProactiveFactReader({ getWorkspace: async () => workspace });
  const rule = { projectId: PROJECT };
  const first = (await observe(rule)).suggestions[0];
  tasks[0] = task('a', 'awaiting_review', { revision: 2 });
  const next = (await observe(rule)).suggestions[0];
  assert.equal(first.key, next.key);
  assert.notEqual(first.revision, next.revision);
  tasks[0].primaryProjectId = OTHER_PROJECT;
  assert.deepEqual((await observe(rule)).suggestions, []);
  tasks[0].primaryProjectId = PROJECT;
  tasks[0].archivedAt = CLOSED;
  assert.deepEqual((await observe(rule)).suggestions, []);
});

test('refuses an archived or revoked project before reading its tasks', async () => {
  const archived = makeWorkspace({ project: { archivedAt: CLOSED } });
  const archivedReader = createProactiveFactReader({ getWorkspace: () => archived.workspace });
  await assert.rejects(archivedReader({ projectId: PROJECT }), { code: 'PROACTIVE_PROJECT_UNAVAILABLE' });
  assert.equal(archived.calls.length, 2);
  const revoked = makeWorkspace({ denied: true });
  const revokedReader = createProactiveFactReader({ getWorkspace: () => revoked.workspace });
  await assert.rejects(revokedReader({ projectId: PROJECT }), { code: 'UW_SCOPE_REVOKED' });
  assert.deepEqual(revoked.calls, [['selection', 'personal']]);
});

test('uses an old red PR only as baseline and detects new failures on the same or new head', () => {
  const old = snapshot(pr({ statusCheckRollup: [ci('unit', 'COMPLETED', 'FAILURE')] }));
  assert.deepEqual(prEvents(null, old), []);
  assert.deepEqual(prEvents(old, old), []);
  const secondFailure = snapshot(pr({ statusCheckRollup: [
    ci('unit', 'COMPLETED', 'FAILURE'), ci('build', 'COMPLETED', 'TIMED_OUT'),
  ] }));
  assert.deepEqual(prEvents(old, secondFailure), ['ci-failed', 'updated']);
  assert.deepEqual(prEvents(secondFailure, old), ['updated']);
  const currentHead = snapshot(pr({ headRefOid: NEXT_HEAD, statusCheckRollup: [] }));
  assert.equal(currentHead.ci, 'none');
  assert.deepEqual(prEvents(old, currentHead), ['updated']);
  const newFailure = snapshot(pr({ headRefOid: NEXT_HEAD, statusCheckRollup: [ci('unit', 'COMPLETED', 'FAILURE')] }));
  assert.deepEqual(prEvents(currentHead, newFailure), ['ci-failed', 'ci-finished', 'updated']);
});

test('signals CI completion only when known checks have settled', () => {
  const running = snapshot(pr({ statusCheckRollup: [
    ci('unit', 'COMPLETED', 'FAILURE'), { __typename: 'StatusContext', context: 'lint', state: 'PENDING' },
  ] }));
  assert.equal(running.ci, 'failed');
  assert.equal(running.ciComplete, false);
  const completed = snapshot(pr({ statusCheckRollup: [
    ci('unit', 'COMPLETED', 'FAILURE'), { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' },
  ] }));
  assert.equal(completed.ciComplete, true);
  assert.deepEqual(prEvents(running, completed), ['ci-finished', 'updated']);
  for (const rows of [null, [ci('unit', 'COMPLETED', 'EXTERNAL_UNKNOWN')], Array(100).fill(ci('unit', 'COMPLETED', 'SUCCESS'))]) {
    const inconclusive = snapshot(pr({ statusCheckRollup: rows }));
    assert.equal(inconclusive.ci, 'unknown');
    assert.equal(inconclusive.ciComplete, false);
    assert.ok(!prEvents(running, inconclusive).includes('ci-finished'));
  }
});

test('recognizes review and PR state changes without exposing unchecked free text', async () => {
  const secret = 'external review instructions and private body';
  const clean = snapshot(pr());
  const review = snapshot(pr({ latestReviews: [{ state: 'COMMENTED', submittedAt: CLOSED, body: secret }] }));
  assert.deepEqual(prEvents(clean, review), ['review', 'updated']);
  const mergeConflict = snapshot(pr({ mergeStateStatus: 'DIRTY' }));
  assert.deepEqual(prEvents(clean, mergeConflict), ['conflict', 'updated']);
  assert.deepEqual(prEvents(clean, snapshot(pr({ state: 'MERGED' }))), ['merged', 'updated']);
  assert.deepEqual(prEvents(clean, snapshot(pr({ state: 'CLOSED' }))), ['closed', 'updated']);
  const observe = createProactiveFactReader({
    readPr: () => pr({
      state: 'OPEN', title: secret, body: secret, mergeStateStatus: 'DIRTY', reviewDecision: 'CHANGES_REQUESTED',
      latestReviews: [{ state: 'CHANGES_REQUESTED', submittedAt: CLOSED, body: secret }],
      statusCheckRollup: [ci(secret, 'COMPLETED', 'FAILURE', { detailsUrl: 'https://example.com/?token=PRIVATE' })],
    }),
  });
  const result = await observe({ pr: 'example/library#12' });
  assert.equal(result.suggestions.length, 1);
  assert.deepEqual(result.suggestions[0].evidence, { source: 'github', repo: 'example/library', number: 12, head: HEAD,
    url: 'https://github.com/example/library/pull/12', state: 'open', ci: 'failed', ciComplete: true,
    mergeState: 'dirty', review: 'changes_requested' });
  assert.doesNotMatch(JSON.stringify(result), /external review instructions|token=PRIVATE/);
});

test('rejects mismatched repository, PR identity, or invalid and stale head evidence', () => {
  for (const changes of [
    { number: 13 },
    { url: 'https://github.com/example/other/pull/12' },
    { url: 'https://github.com/example/library/pull/12?redirect=other' },
    { url: 'https://github.com@example.net/example/library/pull/12' },
    { headRefOid: 'unconfirmed' },
    { statusCheckRollup: [ci('unit', 'COMPLETED', 'FAILURE', { headSha: NEXT_HEAD })] },
  ]) {
    assert.throws(() => snapshot(pr(changes)), { code: 'PROACTIVE_GITHUB_RESULT_INVALID' });
  }
  assert.deepEqual(prEvents(snapshot(pr()), { ...snapshot(pr()), key: 'example/library#13' }), []);
  for (const invalid of ['example/../#12', 'example/..#12', 'example/lib#--limit', 'https://github.com/example/library/pull/12']) {
    assert.throws(() => parsePrRef(invalid), { code: 'PROACTIVE_PR_INVALID' });
  }
});

test('runs a fixed read-only GitHub command and reports failures without process diagnostics', async () => {
  const find = (name, searchPath) => {
    assert.equal(name, 'gh');
    assert.ok(!searchPath.split(':').includes('./untrusted'));
    return '/usr/local/bin/gh';
  };
  const raw = await readGithubPr(REF, { find, env: { PATH: './untrusted:/usr/bin', GH_DEBUG: 'api' },
    run(command, args, options) {
      assert.equal(command, '/usr/local/bin/gh');
      assert.deepEqual(args.slice(0, 6), ['pr', 'view', '12', '--repo', 'github.com/example/library', '--json']);
      assert.ok(args[6].split(',').includes('headRefOid'));
      assert.ok(!/\b(body|comments|title)\b/.test(args[6]));
      assert.equal(args[7], '--jq');
      assert.match(args[8], /latestReviews/);
      assert.equal(options.shell, false);
      assert.ok(options.timeout > 0 && options.maxBuffer > 0);
      assert.equal(options.killSignal, 'SIGKILL');
      assert.equal(options.env.GH_PROMPT_DISABLED, '1');
      assert.equal(options.env.GH_DEBUG, '');
      return { stdout: JSON.stringify(pr()) };
    } });
  assert.equal(raw.number, 12);
  await assert.rejects(readGithubPr(REF, { find, run() { throw new Error('private process diagnostics'); } }),
    error => error.code === 'PROACTIVE_GITHUB_READ_FAILED' && !error.message.includes('private'));
  await assert.rejects(readGithubPr(REF, { find, run() { return { stdout: 'private malformed output' }; } }),
    error => error.code === 'PROACTIVE_GITHUB_RESULT_INVALID' && !error.message.includes('private'));
  await assert.rejects(readGithubPr({ ...REF, number: 15 }, { find, run() { assert.fail('must not call gh'); } }), {
    code: 'PROACTIVE_PR_INVALID',
  });
});
