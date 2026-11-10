'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createAlgorithmLab,
  buildFirstWinAvailabilityIndex,
  routeForBaseline,
  routeForIndexed,
  createHabblaudProjector,
  selectNextTaskBaseline,
  selectNextTaskLinear,
  analyzeTaskDependencyGraph,
  locateHistoryBaseline,
  locateHistoryBisect,
  traceActiveConversationBranch,
  evaluateContextKnapsack,
  pruneTasksBaseline,
  pruneTasksTopK,
  PathSegmentTrie,
  queryMemoriesBaseline,
  queryMemoriesTopK,
  countRecentWindowBaseline,
  countRecentWindowBisect,
  locateCalendarBinBisect,
  quietUntilBaseline,
  quietUntilBisect,
  mergeTimeIntervals,
  analyzeBotCollaborationProvinces,
  matchFilesBaseline,
  matchFilesAhoCorasick,
  scanWindowTokenHashesBaseline,
  scanWindowTokenHashesDedup,
  LRUCache,
  selectOldestIdleLeaseBaseline,
  selectOldestIdleLeaseLinear
} = require('../src/algorithm-lab');
const habblaudProjection = require('../renderer/openbot-habblaud-projection');
const { TaskBoard, newTask, pruneTasks } = require('../src/tasks');
const { openUnifiedWorkspaceStore } = require('../src/unified-workspace-store');
const { ProjectWatchService } = require('../src/project-watch-service');
const { quietUntil } = require('../src/attention-policy');
const ContextEngine = require('../src/context');

test('Habblaud hash index preserves first-win duplicate IDs, bindingRevision checks, and credential redaction', () => {
  const availability = {
    bots: [
      {
        botId: 'bot-dup',
        bindingRevision: 1,
        harnessId: 'agent:codex',
        model: 'gpt-5.4',
        light: 'on',
        reason: 'ready'
      },
      {
        botId: 'bot-dup',
        bindingRevision: 1,
        harnessId: 'agent:claude',
        model: 'claude-4-sonnet',
        light: 'off',
        reason: 'duplicate_must_be_ignored'
      },
      {
        botId: 'bot-stale',
        bindingRevision: 1,
        harnessId: 'dsh',
        model: 'stale-model',
        light: 'on',
        reason: 'ready'
      },
      {
        botId: 'bot-secret',
        bindingRevision: 2,
        harnessId: 'agent:kimi',
        harnessName: 'token: secret123',
        model: 'sk-proj-secret123456',
        light: 'on',
        reason: 'ready'
      }
    ],
    harnesses: [
      { id: 'agent:codex', name: 'Codex First', kind: 'native', installed: 'yes', configured: 'yes' },
      { id: 'agent:codex', name: 'Codex Second', kind: 'native', installed: 'no', configured: 'no' },
      { id: 'agent:kimi', name: 'Kimi CLI', kind: 'native', installed: 'yes', configured: 'yes' }
    ]
  };

  const bots = [
    { id: 'bot-dup', name: 'Dup Bot', settingsRevision: 1, harness: 'agent:codex', model: 'fallback-model' },
    { id: 'bot-stale', name: 'Stale Bot', settingsRevision: 2, harness: 'dsh', model: 'live-model' },
    { id: 'bot-secret', name: 'Secret Bot', settingsRevision: 2, harness: 'agent:kimi', model: '/Users/mac/.ssh/id_rsa' },
    { id: 'bot-fallback', name: 'Fallback Bot', settingsRevision: 0, harness: 'agent:codex', model: 'gpt-5.4' }
  ];

  const index = buildFirstWinAvailabilityIndex(availability);
  for (const bot of bots) {
    const base = routeForBaseline(bot, availability);
    const opt = routeForIndexed(bot, index);
    assert.deepEqual(opt, base, `Route mismatch for ${bot.id}`);
  }

  // Verify specific edge semantics
  const dupRoute = routeForIndexed(bots[0], index);
  assert.equal(dupRoute.model, 'gpt-5.4');
  assert.equal(dupRoute.harnessName, 'Codex First');
  assert.equal(dupRoute.light, 'on');

  // Stale bindingRevision falls back to bot's own model and unknown light
  const staleRoute = routeForIndexed(bots[1], index);
  assert.equal(staleRoute.model, 'live-model');
  assert.equal(staleRoute.light, 'unknown');

  // Secret routeLabel redaction
  const secretRoute = routeForIndexed(bots[2], index);
  assert.equal(secretRoute.model, '');

  // Full state projection parity against renderer/openbot-habblaud-projection.js
  const startedAt = 1762420000000;
  const stateInput = {
    now: 1762420005000,
    bots,
    availability,
    presence: id => ({ status: id === 'bot-dup' ? 'working' : 'idle', label: 'ok', activeCount: 1 })
  };

  const projectorOff = createHabblaudProjector({ enabled: false, startedAt });
  const projectorOn = createHabblaudProjector({ enabled: true, startedAt });
  const outOff = projectorOff(stateInput);
  const outOn = projectorOn(stateInput);
  assert.deepEqual(outOn, outOff);

  // Also compare agent and room structures with renderer/openbot-habblaud-projection.js
  const rendererProjector = habblaudProjection.create();
  const rendererOut = rendererProjector(stateInput);
  assert.deepEqual(outOn.agents.map(a => ({ id: a.id, status: a.status, openbot: a.openbot })),
    rendererOut.agents.map(a => ({ id: a.id, status: a.status, openbot: a.openbot })));
});

test('TaskBoard single-pass minimum selector matches sort baseline and preserves lane exclusivity & cancelled runner ownership', async () => {
  const tasks = [
    { id: 't-running', botId: 'bot-1', status: 'running', createdAt: 10 },
    { id: 't-b2-late', botId: 'bot-2', status: 'queued', createdAt: 300 },
    { id: 't-b1-blocked', botId: 'bot-1', status: 'queued', createdAt: 20 },
    { id: 't-b3-tie-first', botId: 'bot-3', status: 'queued', createdAt: 100 },
    { id: 't-b4-tie-second', botId: 'bot-4', status: 'queued', createdAt: 100 },
    { id: 't-b5-zero', botId: 'bot-5', status: 'queued', createdAt: 0 }
  ];
  const laneFn = t => ({ botId: t.botId, key: 'bot:' + t.botId, exclusive: true });
  const busy = [{ botId: 'bot-1', key: 'bot:bot-1', exclusive: true }];

  const basePick = selectNextTaskBaseline(tasks, busy, laneFn);
  const linearPick = selectNextTaskLinear(tasks, busy, laneFn);
  assert.equal(linearPick.id, 't-b5-zero');
  assert.equal(linearPick.id, basePick.id);

  // Without t-b5-zero, tie at createdAt=100 must pick the first in array order (t-b3-tie-first)
  const tiedTasks = tasks.slice(0, 5);
  assert.equal(selectNextTaskLinear(tiedTasks, busy, laneFn).id, 't-b3-tie-first');
  assert.equal(selectNextTaskBaseline(tiedTasks, busy, laneFn).id, 't-b3-tie-first');

  // Verify live TaskBoard integration with algorithmLab switch toggled on
  const lab = createAlgorithmLab({ initialSwitches: { taskMinSelect: true } });
  const startedOrder = [];
  const resolvers = new Map();

  const board = new TaskBoard({
    limits: { parallel: 2, keepPerBot: 30 },
    algorithmLab: lab,
    concurrencyKey: t => t.customLane || ('bot:' + t.botId),
    runner: (task, { signal }) => new Promise((resolve, reject) => {
      startedOrder.push(task.id);
      resolvers.set(task.id, { resolve, reject, signal });
    })
  });

  const t1 = newTask({ id: 'task-1', botId: 'alpha', title: 'Alpha 1' });
  t1.createdAt = 1000;
  const t2 = newTask({ id: 'task-2', botId: 'alpha', title: 'Alpha 2 (same bot, must wait)' });
  t2.createdAt = 1001;
  const t3 = newTask({ id: 'task-3', botId: 'beta', title: 'Beta 1 (tie first)' });
  t3.createdAt = 1005;
  const t4 = newTask({ id: 'task-4', botId: 'gamma', title: 'Gamma 1 (tie second)' });
  t4.createdAt = 1005;

  board.enqueue(t1);
  board.enqueue(t2);
  board.enqueue(t3);
  board.enqueue(t4);

  // Parallel limit is 2: task-1 (alpha, 1000) and task-3 (beta, 1005) should start;
  // task-2 is blocked by alpha exclusivity; task-4 waits for parallel slot.
  await new Promise(r => setImmediate(r));
  assert.deepEqual(startedOrder, ['task-1', 'task-3']);

  // Cancel task-1; while its runner process has not settled, it still owns its lane/parallel slot
  board.cancel('task-1');
  assert.equal(board.get('task-1').status, 'canceled');
  assert.equal(startedOrder.length, 2, 'Cancelled runner still owns slot until process settles');

  // Now settle task-1 runner; slot frees up and alpha lane frees up.
  // Remaining queued: task-2 (createdAt 1001) and task-4 (createdAt 1005) -> task-2 must start first!
  resolvers.get('task-1').resolve({ text: 'settled after cancel' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(startedOrder, ['task-1', 'task-3', 'task-2']);

  // Settle task-3 -> task-4 starts
  resolvers.get('task-3').resolve({ text: 'done' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(startedOrder, ['task-1', 'task-3', 'task-2', 'task-4']);

  resolvers.get('task-2').resolve({ text: 'done' });
  resolvers.get('task-4').resolve({ text: 'done' });
  await new Promise(r => setImmediate(r));
});

test('Task dependency graph (Kahn topological sort, cycle detection, parallel waves, and ProjectWatchService integration)', async t => {
  const steps = [
    { taskId: 'deploy', dependsOn: ['test-e2e', 'security-audit'] },
    { taskId: 'research', dependsOn: [] },
    { taskId: 'code', dependsOn: ['design'] },
    { taskId: 'design', dependsOn: ['research'] },
    { taskId: 'test-e2e', dependsOn: ['code'] },
    { taskId: 'security-audit', dependsOn: ['design'] }
  ];
  const tasks = [
    { id: 'research', status: 'completed', acceptanceSatisfied: true },
    { id: 'design', status: 'completed', acceptanceSatisfied: true },
    { id: 'code', status: 'failed' },
    { id: 'security-audit', status: 'ready' },
    { id: 'test-e2e', status: 'ready' },
    { id: 'deploy', status: 'ready' }
  ];

  const dag = analyzeTaskDependencyGraph(steps, tasks);
  assert.equal(dag.valid, true);
  assert.equal(dag.preSorted, false);
  assert.equal(dag.hasCycle, false);
  assert.deepEqual(dag.topologicalOrder, ['research', 'design', 'code', 'security-audit', 'test-e2e', 'deploy']);
  assert.deepEqual(dag.parallelLayers, [
    ['research'],
    ['design'],
    ['code', 'security-audit'],
    ['test-e2e'],
    ['deploy']
  ]);
  assert.deepEqual(dag.readyTaskIds, ['security-audit']);
  assert.deepEqual(dag.blockedByFailed, { code: ['test-e2e', 'deploy'] });

  // Cycle detection test
  const cyclic = analyzeTaskDependencyGraph([
    { taskId: 'step-root', dependsOn: [] },
    { taskId: 'step-a', dependsOn: ['step-root', 'step-c'] },
    { taskId: 'step-b', dependsOn: ['step-a'] },
    { taskId: 'step-c', dependsOn: ['step-b'] }
  ]);
  assert.equal(cyclic.valid, false);
  assert.equal(cyclic.hasCycle, true);
  assert.deepEqual(cyclic.cycleTaskIds, ['step-a', 'step-b', 'step-c']);
  assert.equal(cyclic.cyclePath[0], cyclic.cyclePath[cyclic.cyclePath.length - 1]);
  assert.ok(cyclic.cyclePath.length >= 4);

  // ProjectWatchService integration: out-of-order steps rejected when switch is off, normalized when switch is on
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alg-watch-'));
  const repository = openUnifiedWorkspaceStore({ file: path.join(dir, 'state.db'), authorize: () => true });
  t.after(() => {
    repository.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const at = Date.UTC(2026, 10, 6, 12);
  repository.putEntity({
    spaceId: 'personal',
    operationId: 'seed-p',
    actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' },
    entity: { type: 'Project', id: 'p1', name: 'Project 1' }
  });
  for (const id of ['step-1', 'step-2']) {
    repository.putEntity({
      spaceId: 'personal',
      operationId: 'seed-' + id,
      actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' },
      entity: { type: 'WorkTask', id, primaryProjectId: 'p1', goal: id, status: 'ready' }
    });
  }

  const lab = createAlgorithmLab({ initialSwitches: { taskDependencyGraph: false } });
  const host = {
    authorize: async () => true,
    observe: async () => ({ revisionKey: 'r1', planRevision: 1, tasks: [{ id: 'step-1', status: 'ready' }, { id: 'step-2', status: 'ready' }], occupancy: 'idle', progressKey: 'k1', completed: false }),
    assess: async () => ({ action: 'none' }),
    dispatch: async (_w, _s, a) => ({ status: 'admitted', rootId: a.rootId, requestId: a.requestId, admittedAt: at }),
    cancel: async () => ({ status: 'canceled' }),
    notify: async () => ({ status: 'submitted' })
  };

  const service = new ProjectWatchService({ repository, host, now: () => at, algorithmLab: lab });
  t.after(() => service.close());

  const outOfOrderInput = {
    spaceId: 'personal',
    projectId: 'p1',
    supervisorBotId: 'sup',
    ownerHostId: 'local',
    objective: 'Test topological order',
    mode: 'advance',
    steps: [
      { taskId: 'step-2', dependsOn: ['step-1'] },
      { taskId: 'step-1', dependsOn: [] }
    ],
    approvedPlanRevision: 1,
    rootBudget: { modelRequests: 2, toolCalls: 2 }
  };

  await assert.rejects(() => service.create(outOfOrderInput), { code: 'WATCH_INVALID' });

  // Enable taskDependencyGraph switch -> create succeeds and normalizes step order to ['step-1', 'step-2']
  lab.configure({ taskDependencyGraph: true });
  const created = await service.create(outOfOrderInput);
  assert.deepEqual(created.steps.map(s => s.taskId), ['step-1', 'step-2']);

  // Already-valid pre-sorted order [step-1, step-2 (depends on step-1), step-3 (independent)]
  // must preserve exact input order when taskDependencyGraph is enabled
  repository.putEntity({
    spaceId: 'personal',
    operationId: 'seed-p2',
    actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' },
    entity: { type: 'Project', id: 'p2', name: 'Project 2' }
  });
  for (const id of ['s-a', 's-b', 's-c']) {
    repository.putEntity({
      spaceId: 'personal',
      operationId: 'seed-' + id,
      actorRef: { sourceType: 'human', hostId: 'local', nativeId: 'owner' },
      entity: { type: 'WorkTask', id, primaryProjectId: 'p2', goal: id, status: 'ready' }
    });
  }
  const preSortedWatch = await service.create({
    ...outOfOrderInput,
    projectId: 'p2',
    steps: [
      { taskId: 's-a', dependsOn: [] },
      { taskId: 's-b', dependsOn: ['s-a'] },
      { taskId: 's-c', dependsOn: [] }
    ]
  });
  assert.deepEqual(preSortedWatch.steps.map(s => s.taskId), ['s-a', 's-b', 's-c']);
});

test('History timestamp binary search matches linear baseline on sorted data and safely falls back on unsorted data', () => {
  const sortedRecords = [];
  for (let i = 0; i < 200; i++) {
    sortedRecords.push({
      id: `msg-${i}`,
      timestamp: 1700000000000 + Math.floor(i / 3) * 1000 // includes duplicate timestamps
    });
  }

  for (const [targetMs, endMs] of [
    [1700000010000, 1700000025000],
    [1700000000000, null],
    [1700000999000, null],
    [1699999999000, 1700000000000]
  ]) {
    const base = locateHistoryBaseline(sortedRecords, targetMs, endMs);
    const bisect = locateHistoryBisect(sortedRecords, targetMs, endMs);
    assert.equal(bisect.strategy, 'binary-search');
    assert.equal(bisect.monotonic, true);
    assert.equal(bisect.startIndex, base.startIndex);
    assert.equal(bisect.count, base.count);
    assert.equal(bisect.firstId, base.firstId);
    assert.equal(bisect.lastId, base.lastId);
  }

  // Unsorted records must trigger automatic fallback without dropping matching records
  const unsorted = [
    { id: 'm1', timestamp: 5000 },
    { id: 'm2', timestamp: 1000 },
    { id: 'm3', timestamp: 3000 },
    { id: 'm4', timestamp: 2000 }
  ];
  const baseUnsorted = locateHistoryBaseline(unsorted, 2500, 5000);
  const bisectUnsorted = locateHistoryBisect(unsorted, 2500, 5000);
  assert.equal(bisectUnsorted.strategy, 'linear-scan');
  assert.equal(bisectUnsorted.monotonic, false);
  assert.equal(bisectUnsorted.count, baseUnsorted.count);
  assert.equal(bisectUnsorted.firstId, baseUnsorted.firstId);
  assert.equal(bisectUnsorted.lastId, baseUnsorted.lastId);

  // Conversation tree active branch tracing and cycle protection
  const treeEntries = [
    { id: 'root', parentId: null },
    { id: 'turn-1', parentId: 'root' },
    { id: 'branch-a', parentId: 'turn-1' },
    { id: 'branch-b', parentId: 'turn-1' },
    { id: 'leaf-b2', parentId: 'branch-b' }
  ];
  const trace = traceActiveConversationBranch(treeEntries, 'leaf-b2');
  assert.equal(trace.partial, false);
  assert.deepEqual(trace.branchIds, ['root', 'turn-1', 'branch-b', 'leaf-b2']);
  assert.equal(trace.depth, 4);

  const cyclicTree = [
    { id: 'n1', parentId: 'n2' },
    { id: 'n2', parentId: 'n1' }
  ];
  const cyclicTrace = traceActiveConversationBranch(cyclicTree, 'n2');
  assert.equal(cyclicTrace.partial, true);
});

test('Bounded 0/1 Knapsack context selector preserves mandatory items and never exceeds budget', () => {
  const candidates = [
    { id: 'sys-rules', chars: 300, score: 100, mandatory: true },
    { id: 'cur-user', chars: 250, score: 100, mandatory: true },
    { id: 'recent-tools', chars: 350, score: 100, mandatory: true },
    { id: 'opt-high-a', chars: 450, score: 90, mandatory: false },
    { id: 'opt-high-b', chars: 480, score: 88, mandatory: false },
    { id: 'opt-low-huge', chars: 950, score: 20, mandatory: false }
  ];

  // Budget = 1900 chars. Mandatory = 900 chars -> remaining = 1000 chars.
  // Recency greedy picks opt-low-huge (950 chars, last in array) leaving 50 chars (total optional score 20).
  // 0/1 Knapsack DP picks opt-high-a (450) + opt-high-b (480) = 930 chars <= 1000 (total optional score 178).
  const evaluation = evaluateContextKnapsack(candidates, 1900);
  assert.equal(evaluation.fitsMandatory, true);
  assert.equal(evaluation.mandatoryChars, 900);
  assert.ok(evaluation.knapsack.totalChars <= 1900, `DP totalChars ${evaluation.knapsack.totalChars} must not exceed 1900`);
  assert.deepEqual(evaluation.knapsack.selectedIds, ['sys-rules', 'cur-user', 'recent-tools', 'opt-high-a', 'opt-high-b']);
  assert.ok(evaluation.knapsack.totalScore > evaluation.baseline.totalScore);

  // Coarse bucket discretization (maxBuckets = 10 -> bucketStep = 100) must still pack slack and never score below greedy
  const coarseEval = evaluateContextKnapsack([
    { id: 'c1', chars: 401, score: 50, mandatory: false },
    { id: 'c2', chars: 501, score: 60, mandatory: false }
  ], 1000, { maxBuckets: 10 });
  assert.ok(coarseEval.knapsack.totalChars <= 1000);
  assert.ok(coarseEval.knapsack.totalScore >= coarseEval.baseline.totalScore);
  assert.deepEqual(coarseEval.knapsack.selectedIds, ['c1', 'c2']);
});

test('AlgorithmLab enforces private 0700/0600 storage, revision CAS, symlink protection, and benchmark suite parity', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'alg-lab-store-'));
  try {
    const lab = createAlgorithmLab({ home: tmpRoot });
    assert.equal(lab.isEnabled('habblaudIndex'), false);

    const updated = lab.configure({ habblaudIndex: true, taskMinSelect: true, expectedRevision: 0 });
    assert.equal(updated.revision, 1);
    assert.equal(updated.switches.habblaudIndex, true);
    assert.equal(updated.switches.taskMinSelect, true);

    const dirStat = fs.lstatSync(path.join(tmpRoot, 'algorithm-lab'));
    const fileStat = fs.lstatSync(path.join(tmpRoot, 'algorithm-lab', 'settings.json'));
    assert.equal(dirStat.mode & 0o077, 0);
    assert.equal(fileStat.mode & 0o077, 0);

    // Revision CAS mismatch
    assert.throws(() => lab.configure({ habblaudIndex: false, expectedRevision: 0 }), {
      code: 'ALGORITHM_LAB_STALE'
    });

    // Reload from disk preserves state
    const reloaded = createAlgorithmLab({ home: tmpRoot });
    assert.equal(reloaded.status().revision, 1);
    assert.equal(reloaded.isEnabled('habblaudIndex'), true);

    // Benchmark suite verifies dual-path parity across all 12 algorithms
    const bench = reloaded.benchmark({ scale: 40, iterations: 3 });
    assert.equal(bench.allParityPassed, true);
    assert.equal(bench.results.length, 12);
    for (const item of bench.results) {
      assert.equal(item.parityOk, true, `Benchmark parity failed for ${item.id}`);
      assert.ok(Number.isFinite(item.speedupRatio));
      assert.ok(Number.isFinite(item.savedPercent));
    }

    // Symlink attack on settings.json must fail closed
    const settingsFile = path.join(tmpRoot, 'algorithm-lab', 'settings.json');
    const outsideFile = path.join(tmpRoot, 'outside.json');
    fs.writeFileSync(outsideFile, JSON.stringify({ version: 1, revision: 9, updatedAt: 1, switches: updated.switches }));
    fs.unlinkSync(settingsFile);
    fs.symlinkSync(outsideFile, settingsFile);

    const compromised = createAlgorithmLab({ home: tmpRoot });
    assert.equal(compromised.isEnabled('habblaudIndex'), false);
    assert.throws(() => compromised.status(), { code: 'ALGORITHM_LAB_STORAGE_INVALID' });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('System-wide 7 additional LeetCode optimizations (Top-K Heap, Trie, Sliding Window Bisect, Quiet-Hours Bisect, Union-Find + LCA, Aho-Corasick, LRU Cache) maintain 100% parity across ON/OFF switch states', () => {
  const lab = createAlgorithmLab();
  assert.equal(lab.isEnabled('taskTopKPrune'), false);

  // 6. taskTopKPrune: Bounded Min-Heap + O(1) under-capacity bypass + stable tie-breaking
  const underCap = [
    { id: 'u1', botId: 'b1', status: 'done', createdAt: 100 },
    { id: 'u2', botId: 'b1', status: 'done', createdAt: 200 }
  ];
  assert.equal(pruneTasksTopK(underCap, 5), underCap, 'Must return exact array reference when nothing is dropped');
  assert.equal(pruneTasks(underCap, 5), underCap, 'Core pruneTasks (switch OFF) must return exact array reference when under cap');
  lab.toggle('taskTopKPrune', true);
  assert.equal(pruneTasks(underCap, 5), underCap, 'Core pruneTasks (switch ON) must return exact array reference when under cap');

  const overCap = [
    { id: 't-run', botId: 'b1', status: 'running', createdAt: 1 },
    { id: 't-pin', botId: 'b1', status: 'done', createdAt: 2 },
    { id: 't-tie-1', botId: 'b1', status: 'done', createdAt: 500 },
    { id: 't-tie-2', botId: 'b1', status: 'done', createdAt: 500 },
    { id: 't-tie-3', botId: 'b1', status: 'done', createdAt: 500 },
    { id: 't-old', botId: 'b1', status: 'done', createdAt: 100 },
    { id: 't-newest', botId: 'b1', status: 'done', createdAt: 900 }
  ];
  const pinned = new Set(['t-pin']);
  lab.toggle('taskTopKPrune', false);
  const corePrunedOff = pruneTasks(overCap, 3, null, pinned);
  lab.toggle('taskTopKPrune', true);
  const corePrunedOn = pruneTasks(overCap, 3, null, pinned);
  const basePruned = pruneTasksBaseline(overCap, 3, null, pinned);
  const topKPruned = pruneTasksTopK(overCap, 3, null, pinned);
  assert.deepEqual(topKPruned.map(t => t.id), basePruned.map(t => t.id));
  assert.deepEqual(corePrunedOn.map(t => t.id), corePrunedOff.map(t => t.id));
  assert.deepEqual(corePrunedOn.map(t => t.id), ['t-run', 't-pin', 't-tie-1', 't-tie-2', 't-newest']);

  // 7. memoryTrieTopK: PathSegmentTrie & Top-K memory query with tie-breaking
  const trie = new PathSegmentTrie();
  trie.insert('/Volumes/T7/Builds/project-a', 'proj-a');
  trie.insert('/Volumes/T7/Builds/project-a/packages/sub', 'proj-a-sub');
  assert.equal(trie.matchLongestPrefix('/Volumes/T7/Builds/project-a/src/index.js'), 'proj-a');
  assert.equal(trie.matchLongestPrefix('/Volumes/T7/Builds/project-a/packages/sub/file.js'), 'proj-a-sub');
  assert.equal(trie.matchLongestPrefix('/Volumes/SanDisk/other'), null);

  const memRecords = [
    { id: 'm-b', updatedAt: 200, text: 'OpenBot Alpha Beta' },
    { id: 'm-a', updatedAt: 200, text: 'openbot beta alpha' },
    { id: 'm-c', updatedAt: 300, text: 'OPENBOT alpha beta gamma' },
    { id: 'm-d', updatedAt: 100, text: 'openbot alpha beta' },
    { id: 'm-miss', updatedAt: 999, text: 'openbot alpha only' }
  ];
  assert.deepEqual(
    queryMemoriesTopK(memRecords, 'alpha beta openbot', 2).map(r => r.id),
    queryMemoriesBaseline(memRecords, 'alpha beta openbot', 2).map(r => r.id)
  );
  assert.deepEqual(queryMemoriesTopK(memRecords, 'alpha beta openbot', 2).map(r => r.id), ['m-c', 'm-a']);

  // 8. slidingWindowRate: 24h window upperBound bisect & calendar bin bisect
  const winTs = [100, 200, 300, 300, 500, 800];
  for (const cutoff of [50, 100, 250, 300, 799, 800, 900]) {
    assert.equal(countRecentWindowBisect(winTs, cutoff), countRecentWindowBaseline(winTs, cutoff));
  }
  const calBins = [
    { date: '2026-11-01', start: 1000, end: 2000 },
    { date: '2026-11-02', start: 2000, end: 3000 },
    { date: '2026-11-03', start: 3000, end: 4000 }
  ];
  assert.equal(locateCalendarBinBisect(calBins, 999), null);
  assert.equal(locateCalendarBinBisect(calBins, 1000).date, '2026-11-01');
  assert.equal(locateCalendarBinBisect(calBins, 2500).date, '2026-11-02');
  assert.equal(locateCalendarBinBisect(calBins, 4000), null);

  // 9. intervalScheduleSweep: quietUntil coarse-to-fine bisect & mergeTimeIntervals
  const qHours = { enabled: true, startHour: 22, endHour: 7, timeZone: 'Asia/Shanghai' };
  const withinUtc8 = (h, ts) => {
    const hour = new Date(ts + 8 * 3600000).getUTCHours();
    return h.startHour < h.endHour ? (hour >= h.startHour && hour < h.endHour) : (hour >= h.startHour || hour < h.endHour);
  };
  const probeAt = Date.UTC(2026, 10, 6, 14, 23, 45); // 22:23:45 UTC+8
  assert.equal(quietUntilBisect(qHours, probeAt, withinUtc8), quietUntilBaseline(qHours, probeAt, withinUtc8));
  assert.equal(quietUntil({ startHour: 22, endHour: 7, timeZone: 'Asia/Shanghai' }, probeAt), quietUntilBaseline(qHours, probeAt, withinUtc8));

  assert.deepEqual(
    mergeTimeIntervals([{ start: 10, end: 30 }, { start: 20, end: 50 }, { start: 60, end: 70 }]),
    [{ start: 10, end: 50 }, { start: 60, end: 70 }]
  );

  // 10. unionFindCommunities: DSU provinces, redundant cycle edge, and LCA
  const dsu = analyzeBotCollaborationProvinces(
    ['bot-1', 'bot-2', 'bot-3', 'bot-4'],
    [
      { from: 'bot-1', to: 'bot-2' },
      { from: 'bot-2', to: 'bot-3' },
      { from: 'bot-1', to: 'bot-3' } // redundant cycle edge
    ],
    [
      { id: 'root-task', parentTaskId: '' },
      { id: 'branch-1', parentTaskId: 'root-task' },
      { id: 'leaf-a', parentTaskId: 'branch-1' },
      { id: 'leaf-b', parentTaskId: 'branch-1' }
    ],
    { taskA: 'leaf-a', taskB: 'leaf-b' }
  );
  assert.equal(dsu.provinceCount, 2);
  assert.equal(dsu.redundantEdges.length, 1);
  assert.deepEqual(dsu.redundantEdges[0], { from: 'bot-1', to: 'bot-3' });
  assert.equal(dsu.lcaTaskId, 'branch-1');

  // 11. ahoCorasickMatch: multi-pattern file matcher & window hash deduplication
  const botWithManyFiles = {
    files: Array.from({ length: 12 }, (_, i) => ({ name: `ConfigModule${i}.ts` }))
  };
  const msg = 'Check @ConfigModule3 and ConfigModule9.ts for details';
  lab.toggle('ahoCorasickMatch', false);
  const filesOff = ContextEngine.matchFiles(botWithManyFiles, msg);
  lab.toggle('ahoCorasickMatch', true);
  const filesOn = ContextEngine.matchFiles(botWithManyFiles, msg);
  assert.deepEqual(matchFilesAhoCorasick(botWithManyFiles, msg), matchFilesBaseline(botWithManyFiles, msg));
  assert.deepEqual(filesOn, filesOff);
  lab.setAll(false);

  let hashCalls = 0;
  const dedupHashes = scanWindowTokenHashesDedup('aaaaabaaaaab', [6], s => { hashCalls++; return s; });
  const baseHashes = scanWindowTokenHashesBaseline('aaaaabaaaaab', [6], s => s);
  assert.deepEqual([...dedupHashes], [...baseHashes]);
  assert.ok(hashCalls < 7, 'Deduplication must skip repeated sliding window slices');

  // 12. lruResourceCache: O(1) Doubly-Linked List LRU & single-pass idle lease eviction
  const lru = new LRUCache(3);
  lru.put('a', 1);
  lru.put('b', 2);
  lru.put('c', 3);
  assert.equal(lru.get('a'), 1); // 'a' becomes newest, 'b' is now oldest
  const evicted = lru.put('d', 4);
  assert.deepEqual(evicted, { key: 'b', value: 2 });
  assert.deepEqual(lru.keysOldestFirst(), ['c', 'a', 'd']);

  const leases = [
    { botId: 'b1', active: false, lastUsed: 300 },
    { botId: 'b2', active: true, lastUsed: 50 },
    { botId: 'b3', active: false, lastUsed: 100 },
    { botId: 'b4', active: false, lastUsed: 100 }
  ];
  assert.equal(
    selectOldestIdleLeaseLinear(leases, l => !l.active).botId,
    selectOldestIdleLeaseBaseline(leases, l => !l.active).botId
  );
  assert.equal(selectOldestIdleLeaseLinear(leases, l => !l.active).botId, 'b3');
});
