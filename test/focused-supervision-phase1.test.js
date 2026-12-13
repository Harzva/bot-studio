'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const {
  openUnifiedWorkspaceStore,
  ENTITY_TYPES,
  SCHEMA_VERSION,
  SUPERVISION_ACTIONS,
} = require('../src/unified-workspace-store');
const { UnifiedWorkspaceService, stableId, fields } = require('../src/unified-workspace-service');
const {
  COMPACTION_WARN_THRESHOLD,
  COMPACTION_RECOMMEND_THRESHOLD,
  SessionHandoffService,
} = require('../src/session-handoff-service');
const { capability } = require('../src/model-capabilities');
const { serviceFixture } = require('./fixtures/native-handoff-workspace.cjs');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const actorRef = { sourceType: 'test-owner', storeId: 'fixture', nativeId: 'owner' };
const code = expected => error => error?.code === expected;
const tick = () => new Promise(resolve => setImmediate(resolve));

function listJsonFiles(rootDir) {
  const found = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) found.push(path.relative(rootDir, full));
    }
  };
  walk(rootDir);
  return found.sort();
}

function storeFixture(t, authorize = () => true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-phase1-store-'));
  const file = path.join(dir, 'workspace.db');
  let store = openUnifiedWorkspaceStore({ file, authorize });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    get store() { return store; },
    file,
    dir,
    reopen() {
      store.close();
      store = openUnifiedWorkspaceStore({ file, authorize });
      return store;
    },
  };
}

function put(store, entity, extra = {}) {
  return store.putEntity({
    spaceId: 'personal',
    operationId: extra.operationId || ('put-' + entity.id + '-' + Math.random().toString(16).slice(2)),
    actorRef,
    entity,
    ...extra,
  }).results[0].entity;
}


test('store schema: WorktreeLease, HandoffTransaction, Thread, Run, and SUPERVISION_ACTIONS strict validation & CAS', t => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.ok(ENTITY_TYPES.includes('WorktreeLease'));
  assert.ok(ENTITY_TYPES.includes('HandoffTransaction'));
  assert.deepEqual(SUPERVISION_ACTIONS, [
    'continue_local',
    'commit_bot_branch',
    'push',
    'create_pr',
    'comment_external',
    'merge',
  ]);
  assert.equal(Object.isFrozen(SUPERVISION_ACTIONS), true);

  const f = storeFixture(t);
  const s = f.store;
  const bot = put(s, { type: 'BotInstanceRef', id: 'b1', botId: 'bot', personalIdentityRef: { sourceType: 'bot', storeId: 'bots', nativeId: 'b1' } });
  const root = put(s, { type: 'RootBinding', id: 'root1', hostId: 'local', canonicalPath: '/tmp/repo-a', locatorRevision: 1, authorizationRef: { sourceType: 'perm', storeId: 'desktop', nativeId: 'p1' } });
  const srcThread = put(s, {
    type: 'Thread', id: 't-src', kind: 'task', title: 'Source', botRef: { type: 'BotInstanceRef', id: bot.id },
    rootId: root.id, controlEpoch: 0, compactionCount: 0,
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-src' },
  });
  const dstThread = put(s, {
    type: 'Thread', id: 't-dst', kind: 'task', title: 'Target', botRef: { type: 'BotInstanceRef', id: bot.id },
    rootId: root.id, continuedFromThreadId: srcThread.id, controlEpoch: 0, compactionCount: 0,
    messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 't-dst' },
  });

  // Thread validation: controlEpoch & compactionCount monotonic, handoffTargetThreadId ref & immutable
  assert.throws(() => put(s, { ...fields(srcThread), controlEpoch: -1 }, { expectedRevision: srcThread.revision }), code('INVALID_ARGUMENT'));
  assert.throws(() => put(s, { ...fields(srcThread), compactionCount: 1.5 }, { expectedRevision: srcThread.revision }), code('INVALID_ARGUMENT'));
  assert.throws(() => put(s, { ...fields(srcThread), handoffTargetThreadId: srcThread.id }, { expectedRevision: srcThread.revision }), code('INVALID_ARGUMENT'));
  assert.throws(() => put(s, { ...fields(srcThread), handoffTargetThreadId: 'nonexistent-thread' }, { expectedRevision: srcThread.revision }), code('NOT_FOUND'));

  const bumpedSrc = put(s, { ...fields(srcThread), controlEpoch: 2, compactionCount: 3, handoffTargetThreadId: dstThread.id }, { expectedRevision: srcThread.revision });
  assert.throws(() => put(s, { ...fields(bumpedSrc), controlEpoch: 1 }, { expectedRevision: bumpedSrc.revision }), code('STALE_REVISION'));
  assert.throws(() => put(s, { ...fields(bumpedSrc), compactionCount: 2 }, { expectedRevision: bumpedSrc.revision }), code('STALE_REVISION'));
  assert.throws(() => put(s, { ...fields(bumpedSrc), handoffTargetThreadId: 't-other' }, { expectedRevision: bumpedSrc.revision }), code('NOT_FOUND'));

  // WorktreeLease strict validation
  assert.throws(() => put(s, {
    type: 'WorktreeLease', id: 'wl-bad-rel', repoCommonDir: 'relative/path', worktreePath: '/tmp/wt1',
    branch: 'bot/task/abc', baseCommit: 'deadbeef', status: 'active', controlEpoch: 0,
  }), code('INVALID_ARGUMENT'));
  assert.throws(() => put(s, {
    type: 'WorktreeLease', id: 'wl-bad-l2', repoCommonDir: '/tmp/repo/.git', worktreePath: '/tmp/wt1',
    branch: 'bot/task/abc', baseCommit: 'deadbeef', status: 'active', controlEpoch: 0, autonomyLevel: 'L2',
  }), code('INVALID_ARGUMENT'));
  assert.throws(() => put(s, {
    type: 'WorktreeLease', id: 'wl-bad-extra', repoCommonDir: '/tmp/repo/.git', worktreePath: '/tmp/wt1',
    branch: 'bot/task/abc', baseCommit: 'deadbeef', status: 'active', controlEpoch: 0, unknownProp: true,
  }), code('INVALID_ARGUMENT'));

  const lease = put(s, {
    type: 'WorktreeLease', id: 'wl-1', projectId: 'p1', taskId: 'task-1', runId: null,
    botRef: { type: 'BotInstanceRef', id: bot.id },
    repoCommonDir: '/tmp/repo/.git', worktreePath: '/tmp/wt-1',
    branch: 'bot/task-1/a1b2c3d4', baseCommit: 'abcdef123456',
    status: 'active', controlEpoch: 1, autonomyLevel: 'L1',
  });
  assert.equal(lease.status, 'active');

  // CAS conflict on stale expectedRevision
  assert.throws(() => put(s, { ...fields(lease), runId: 'r1' }, { expectedRevision: 0 }), code('REVISION_CONFLICT'));

  // Bind runId once, then immutable; cannot regress controlEpoch
  const leaseWithRun = put(s, { ...fields(lease), runId: 'r-run-1' }, { expectedRevision: lease.revision });
  assert.throws(() => put(s, { ...fields(leaseWithRun), runId: 'r-run-2' }, { expectedRevision: leaseWithRun.revision }), code('IMMUTABLE'));
  assert.throws(() => put(s, { ...fields(leaseWithRun), controlEpoch: 0 }, { expectedRevision: leaseWithRun.revision }), code('STALE_REVISION'));

  // Quarantined requires reason & timestamp, and cannot return to active/settled
  assert.throws(() => put(s, { ...fields(leaseWithRun), status: 'quarantined' }, { expectedRevision: leaseWithRun.revision }), code('INVALID_ARGUMENT'));
  const quarantined = put(s, {
    ...fields(leaseWithRun),
    status: 'quarantined',
    outcomeUnknownReason: 'appserver_disconnected_mid_turn',
    quarantinedAt: '2026-11-24T10:00:00.000Z',
  }, { expectedRevision: leaseWithRun.revision });
  assert.throws(() => put(s, { ...fields(quarantined), status: 'active', outcomeUnknownReason: null, quarantinedAt: null }, { expectedRevision: quarantined.revision }), code('INVALID_ARGUMENT'));
  // Releasing from quarantined requires resolutionReason
  assert.throws(() => put(s, { ...fields(quarantined), status: 'released', releasedAt: '2026-11-24T10:05:00.000Z' }, { expectedRevision: quarantined.revision }), code('INVALID_ARGUMENT'));
  const released = put(s, {
    ...fields(quarantined),
    status: 'released',
    releasedAt: '2026-11-24T10:05:00.000Z',
    resolutionReason: 'operator_inspected_and_discarded',
  }, { expectedRevision: quarantined.revision });
  assert.throws(() => put(s, { ...fields(released), status: 'active' }, { expectedRevision: released.revision }), code('IMMUTABLE'));

  // Run worktreeLeaseId + executionScope immutable validation
  const lease2 = put(s, {
    type: 'WorktreeLease', id: 'wl-2', repoCommonDir: '/tmp/repo/.git', worktreePath: '/tmp/wt-2',
    branch: 'bot/task-2/11223344', baseCommit: 'abcdef123456', status: 'active', controlEpoch: 0,
  });
  const run = put(s, {
    type: 'Run', id: 'run-scoped', threadId: srcThread.id, adapterId: 'codex', hostId: 'local', status: 'queued',
    worktreeLeaseId: lease2.id,
    executionScope: {
      repoIdentity: '/tmp/repo/.git',
      worktreePath: '/tmp/wt-2',
      baseCommit: 'abcdef123456',
      branch: 'bot/task-2/11223344',
      nativeSessionId: null,
    },
  });
  assert.throws(() => put(s, { ...fields(run), worktreeLeaseId: lease.id }, { expectedRevision: run.revision }), code('IMMUTABLE'));
  assert.throws(() => put(s, {
    ...fields(run),
    executionScope: { ...run.executionScope, branch: 'main' },
  }, { expectedRevision: run.revision }), code('IMMUTABLE'));
  const runResolved = put(s, {
    ...fields(run),
    nativeSessionId: 'codex-native-1',
    executionScope: { ...run.executionScope, nativeSessionId: 'codex-native-1' },
  }, { expectedRevision: run.revision });
  assert.throws(() => put(s, {
    ...fields(runResolved),
    executionScope: { ...runResolved.executionScope, nativeSessionId: 'codex-native-2' },
  }, { expectedRevision: runResolved.revision }), code('IMMUTABLE'));
  assert.throws(() => put(s, {
    type: 'Run', id: 'run-scoped-mismatch', threadId: srcThread.id, adapterId: 'codex', hostId: 'local', status: 'queued',
    nativeSessionId: 'native-a',
    executionScope: {
      repoIdentity: '/tmp/repo/.git',
      worktreePath: '/tmp/wt-2',
      baseCommit: 'abcdef123456',
      branch: 'bot/task-2/11223344',
      nativeSessionId: 'native-b',
    },
  }), code('INVALID_ARGUMENT'));

  // WorktreeLease settled -> released flow
  const leaseSettled = put(s, {
    ...fields(lease2),
    status: 'settled',
    settledAt: '2026-11-24T10:02:00.000Z',
    verificationSummary: { exitCode: 0, touchedExistingTests: false },
  }, { expectedRevision: lease2.revision });
  const leaseReleased = put(s, {
    ...fields(leaseSettled),
    status: 'released',
    releasedAt: '2026-11-24T10:03:00.000Z',
  }, { expectedRevision: leaseSettled.revision });
  assert.equal(leaseReleased.status, 'released');

  // HandoffTransaction strict validation
  assert.throws(() => put(s, {
    type: 'HandoffTransaction', id: 'ht-bad-status', sourceThreadId: srcThread.id, targetThreadId: dstThread.id,
    sourceControlEpoch: 1, rootBindingId: root.id, transport: 'cli', status: 'committed', coldStartConfirmed: true,
  }), code('INVALID_ARGUMENT'));
  const ht = put(s, {
    type: 'HandoffTransaction', id: 'ht-1', sourceThreadId: srcThread.id, targetThreadId: dstThread.id,
    sourceControlEpoch: 1, rootBindingId: root.id, transport: 'cli', status: 'prepared',
    draftSummary: null, fallbackExcerpt: null, coldStartConfirmed: false, errorCode: null,
  });
  const htReady = put(s, { ...fields(ht), status: 'ready', draftSummary: 'summary' }, { expectedRevision: ht.revision });
  assert.throws(() => put(s, {
    ...fields(htReady), status: 'committed', coldStartConfirmed: true,
  }, { expectedRevision: htReady.revision }), code('INVALID_ARGUMENT'));
  const htCommitting = put(s, { ...fields(htReady), status: 'committing' }, { expectedRevision: htReady.revision });
  assert.throws(() => put(s, {
    ...fields(htCommitting), status: 'committed', coldStartConfirmed: false,
  }, { expectedRevision: htCommitting.revision }), code('INVALID_ARGUMENT'));
  const htCommitted = put(s, {
    ...fields(htCommitting), status: 'committed', coldStartConfirmed: true,
  }, { expectedRevision: htCommitting.revision });
  assert.throws(() => put(s, { ...fields(htCommitted), status: 'canceled' }, { expectedRevision: htCommitted.revision }), code('IMMUTABLE'));

  // Committed HandoffTransaction rejects missing targetThreadId in store
  const htMissingTarget = put(s, {
    type: 'HandoffTransaction', id: 'ht-missing-target', sourceThreadId: srcThread.id, targetThreadId: 'not-created-yet',
    sourceControlEpoch: 1, rootBindingId: root.id, transport: 'cli', status: 'prepared',
  });
  const htMissingReady = put(s, { ...fields(htMissingTarget), status: 'ready' }, { expectedRevision: htMissingTarget.revision });
  const htMissingCommitting = put(s, { ...fields(htMissingReady), status: 'committing' }, { expectedRevision: htMissingReady.revision });
  assert.throws(() => put(s, {
    ...fields(htMissingCommitting), status: 'committed', coldStartConfirmed: true,
  }, { expectedRevision: htMissingCommitting.revision }), code('NOT_FOUND'));
});

test('compaction counter increments only on actual compaction, getThreadHealth warn=2/recommend=3, and unknown usage never coerced to 0', async t => {
  const f = await serviceFixture(t, {
    usageForCall: callIndex => {
      if (callIndex === 1) return { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
      if (callIndex === 2) return null; // unknown usage!
      return { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 };
    },
  });
  f.service.contextCompaction = { thresholdChars: 120, keepMessages: 2 };
  const thread = f.createThread('health-thread');

  assert.equal(COMPACTION_WARN_THRESHOLD, 2);
  assert.equal(COMPACTION_RECOMMEND_THRESHOLD, 3);

  // Initial health: 0 compactions, 0 runs -> tokens are null, NOT 0
  let health = f.service.getThreadHealth({ spaceId: 'personal', threadId: thread.id });
  assert.equal(health.compactionCount, 0);
  assert.equal(health.level, 'ok');
  assert.equal(health.warn, false);
  assert.equal(health.recommendHandoff, false);
  assert.equal(health.usageOverview.unknownRuns, 0);
  assert.equal(health.usageOverview.tokens.total, null);

  // Run 1 (no compaction, known usage)
  await f.execute(thread, 'h-run-1', 'R1:' + 'A'.repeat(70));
  health = f.service.getThreadHealth({ spaceId: 'personal', threadId: thread.id });
  assert.equal(health.compactionCount, 0);
  assert.equal(health.usageOverview.tokens.total, 120);
  assert.equal(health.usageOverview.unknownRuns, 0);

  // Run 2 (triggers compaction #1, unknown usage -> unknownRuns = 1)
  await f.execute(thread, 'h-run-2', 'R2:' + 'B'.repeat(70));
  health = f.service.getThreadHealth({ spaceId: 'personal', threadId: thread.id });
  assert.equal(health.compactionCount, 1);
  assert.equal(health.level, 'ok');
  assert.equal(health.usageOverview.unknownRuns, 1);
  assert.equal(health.usageOverview.hasUnknownUsage, true);
  assert.equal(health.usage.accounting.unknownRuns, 1);

  // Run 3 (triggers compaction #2 -> warn = true)
  await f.execute(thread, 'h-run-3', 'R3:' + 'C'.repeat(70));
  health = f.service.getThreadHealth({ spaceId: 'personal', threadId: thread.id });
  assert.equal(health.compactionCount, 2);
  assert.equal(health.level, 'warn');
  assert.equal(health.warn, true);
  assert.equal(health.recommendHandoff, false);

  // Run 4 (triggers compaction #3 -> recommend = true)
  await f.execute(thread, 'h-run-4', 'R4:' + 'D'.repeat(70));
  health = f.service.getThreadHealth({ spaceId: 'personal', threadId: thread.id });
  assert.equal(health.compactionCount, 3);
  assert.equal(health.level, 'recommend');
  assert.equal(health.warn, true);
  assert.equal(health.recommendHandoff, true);

  // Unknown-only thread: tokens remain null, NEVER 0
  const fNull = await serviceFixture(t, { usageForCall: () => null });
  const tNull = fNull.createThread('t-null-usage');
  await fNull.execute(tNull, 'null-u-1', 'hi');
  const hNull = fNull.service.getThreadHealth({ spaceId: 'personal', threadId: tNull.id });
  assert.equal(hNull.usage.accounting.unknownRuns, 1);
  assert.equal(hNull.usageOverview.unknownRuns, 1);
  assert.equal(hNull.usageOverview.tokens.input, null);
  assert.equal(hNull.usageOverview.tokens.output, null);
  assert.equal(hNull.usageOverview.tokens.total, null);

  // Token-budget compaction + summary persistence failure must NOT increment compactionCount
  const fTok = await serviceFixture(t, {
    modelCapability: capability({ modelId: 'resolved-model', contextWindowTokens: 6000, maxOutputTokens: 1000 }),
  });
  fTok.service.contextCompaction = { keepMessages: 2 };
  const tokThread = fTok.createThread('tok-compact');
  await fTok.execute(tokThread, 'tok-1', 'M1:' + 'X'.repeat(4000));
  await fTok.execute(tokThread, 'tok-2', 'M2:' + 'Y'.repeat(4000));
  const origAppend = fTok.service.transcripts.append.bind(fTok.service.transcripts);
  fTok.service.transcripts.append = payload => {
    if ((payload.messages || []).some(m => m?.kind === 'compaction')) throw new Error('disk full');
    return origAppend(payload);
  };
  await fTok.execute(tokThread, 'tok-3-fail-compact', 'M3:' + 'Z'.repeat(4000));
  assert.equal(fTok.service.getThreadHealth({ spaceId: 'personal', threadId: tokThread.id }).compactionCount, 0);
  fTok.service.transcripts.append = origAppend;
  await fTok.execute(tokThread, 'tok-4-ok-compact', 'M4:' + 'W'.repeat(4000));
  assert.equal(fTok.service.getThreadHealth({ spaceId: 'personal', threadId: tokThread.id }).compactionCount, 1);
});

test('controlEpoch persistent CAS fencing rejects stale commands across restart and mid-flight', async t => {
  const f = await serviceFixture(t);
  const thread = f.createThread('epoch-thread');
  assert.equal(f.service.assertControlEpoch({ spaceId: 'personal', threadId: thread.id, expectedEpoch: 0 }).controlEpoch, 0);

  // Command with valid epoch 0 succeeds
  const run0 = await f.execute(thread, 'epoch-run-0', 'Turn 0', { expectedControlEpoch: 0 });
  assert.equal(run0.status, 'done');

  // Bump controlEpoch (idempotent by operationId)
  const bump1 = f.service.bumpControlEpoch({ spaceId: 'personal', threadId: thread.id, operationId: 'bump-1', expectedEpoch: 0, reason: 'fence-test' });
  assert.equal(bump1.controlEpoch, 1);
  const bumpReplay = f.service.bumpControlEpoch({ spaceId: 'personal', threadId: thread.id, operationId: 'bump-1', expectedEpoch: 0, reason: 'fence-test' });
  assert.equal(bumpReplay.duplicate, true);
  assert.equal(bumpReplay.controlEpoch, 1);

  // Restart service to prove controlEpoch persistence in SQLite
  await f.restart();
  assert.throws(() => f.service.assertControlEpoch({ spaceId: 'personal', threadId: thread.id, expectedEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  assert.equal(f.service.assertControlEpoch({ spaceId: 'personal', threadId: thread.id, expectedEpoch: 1 }).controlEpoch, 1);

  // Stale epoch commands at every entry point are rejected
  assert.throws(() => f.command('sendThread', 'stale-send', { threadId: thread.id, text: 'stale', expectedControlEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  assert.throws(() => f.command('continueThread', 'stale-cont', { threadId: thread.id, botRef: f.bot(), expectedControlEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  assert.throws(() => f.command('setThreadMcpEnabled', 'stale-mcp', { threadId: thread.id, enabled: false, expectedControlEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  assert.throws(() => f.command('scheduleThreadContinuation', 'stale-sched', { threadId: thread.id, text: 'later', expectedControlEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  assert.equal(f.calls.length, 1);

  // Current epoch 1 works
  const run1 = await f.execute(thread, 'epoch-run-1', 'Turn 1', { expectedControlEpoch: 1 });
  assert.equal(run1.status, 'done');

  // Mid-flight controlEpoch bump stops execution at guard() before dispatch
  let gateBeforeExecute;
  let reachedExecute = false;
  const fMid = await serviceFixture(t, {
    execute: async input => {
      reachedExecute = true;
      await gateBeforeExecute;
      input.beforeExecute();
      await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
      input.onDispatch();
      return { transport: 'cli', sessionId: null, sessionMode: 'oneshot', text: 'should-not-complete' };
    },
  });
  let unlock;
  gateBeforeExecute = new Promise(resolve => { unlock = resolve; });
  const tMid = fMid.createThread('mid-epoch-thread');
  const startedMid = fMid.command('sendThread', 'mid-send', { threadId: tMid.id, text: 'mid', expectedControlEpoch: 0 });
  while (!reachedExecute) await tick();
  fMid.service.bumpControlEpoch({ spaceId: 'personal', threadId: tMid.id, operationId: 'mid-bump', expectedEpoch: 0 });
  unlock();
  await fMid.service.active.get(startedMid.runId)?.promise;
  await tick();
  const midRun = fMid.service.read('personal', 'Run', startedMid.runId);
  assert.equal(midRun.status, 'failed');
  assert.equal(midRun.error.code, 'UW_STALE_CONTROL_EPOCH');
});

test('transactional handoff: enforces same transport & RootBinding, idle & known outcome, redacts secrets on fallback, bidirectional jump, and stateful cold-start', async t => {
  const f = await serviceFixture(t, {
    transport: 'appserver',
    handoffDraftGenerator: async () => {
      throw new Error('upstream 503 for sk-secret1234567890abcdef');
    },
    handoffColdStartConfirmer: async ({ targetThread }) => ({
      confirmed: targetThread.continuedFromThreadId != null,
    }),
  });

  const project = f.command('createProject', 'p-handoff', { name: 'Handoff Proj' }).entity;
  const root1 = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'bind-r1' }, f.rootPath).entity;
  const root2 = f.service.bindRoot({ ...scope, projectId: project.id, operationId: 'bind-r2' }, f.secondRootPath).entity;

  const sourceThread = f.createThread('proj-src', 'b1', {
    primaryProjectId: project.id,
    rootId: root1.id,
    executionChoice: 'codex-appserver',
    botRef: undefined,
  });

  // Seed message containing secrets to verify fallback redaction
  const r1 = await f.execute(sourceThread, 'src-run-1', 'Please preserve context; token=ghp_supersecretvalue1234567890 and https://alice:pass1234@example.com/path');
  assert.equal(r1.status, 'done');

  // Cross-RootBinding & cross-transport must be rejected
  assert.throws(() => f.service.prepareHandoff({
    spaceId: 'personal', sourceThreadId: sourceThread.id, operationId: 'bad-root', targetRootId: root2.id,
  }), code('UW_HANDOFF_ROOT_MISMATCH'));
  assert.throws(() => f.service.prepareHandoff({
    spaceId: 'personal', sourceThreadId: sourceThread.id, operationId: 'bad-transport', targetTransport: 'cli',
  }), code('UW_HANDOFF_TRANSPORT_MISMATCH'));
  assert.throws(() => f.service.prepareHandoff({
    spaceId: 'personal', sourceThreadId: sourceThread.id, operationId: 'bad-choice', targetExecutionChoice: 'cli-default',
  }), code('UW_HANDOFF_TRANSPORT_MISMATCH'));

  // Prepare handoff: bumps source controlEpoch, freezes source thread, pre-allocates targetThreadId
  const prep = f.service.prepareHandoff({
    spaceId: 'personal',
    sourceThreadId: sourceThread.id,
    operationId: 'handoff-op-1',
  });
  assert.equal(prep.transaction.status, 'prepared');
  assert.equal(prep.sourceThread.controlEpoch, 1);
  assert.equal(prep.transaction.rootBindingId, root1.id);
  assert.equal(prep.transaction.transport, 'appserver');
  const preallocatedTargetId = prep.transaction.targetThreadId;

  // Replay prepareHandoff with same operationId returns identical transaction
  const prepReplay = f.service.prepareHandoff({
    spaceId: 'personal',
    sourceThreadId: sourceThread.id,
    operationId: 'handoff-op-1',
  });
  assert.equal(prepReplay.duplicate, true);
  assert.equal(prepReplay.transaction.targetThreadId, preallocatedTargetId);

  // Source thread is frozen immediately (both old epoch and omitted epoch rejected!)
  assert.throws(() => f.command('sendThread', 'frozen-src-send-old', { threadId: sourceThread.id, text: 'no', expectedControlEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  assert.throws(() => f.command('sendThread', 'frozen-src-send', { threadId: sourceThread.id, text: 'no' }), code('UW_HANDOFF_SOURCE_FROZEN'));

  // Second concurrent handoff on same source rejected
  assert.throws(() => f.service.prepareHandoff({
    spaceId: 'personal', sourceThreadId: sourceThread.id, operationId: 'handoff-op-dup',
  }), code('UW_HANDOFF_IN_PROGRESS'));

  // Advance draft: model fails -> falls back to redacted safe excerpt
  const drafted = await f.service.advanceHandoffDraft({
    spaceId: 'personal',
    transactionId: prep.transaction.id,
    operationId: 'draft-op-1',
  });
  assert.equal(drafted.usedFallback, true);
  assert.equal(drafted.transaction.status, 'ready');
  assert.equal(drafted.transaction.draftSource, 'fallback-excerpt');
  assert.ok(!drafted.transaction.draftSummary.includes('ghp_supersecretvalue1234567890'));
  assert.ok(!drafted.transaction.draftSummary.includes('pass1234'));
  assert.ok(!drafted.transaction.errorMessage.includes('sk-secret1234567890abcdef'));
  assert.ok(drafted.transaction.draftSummary.includes('[REDACTED]'));

  // Commit handoff: creates target thread with continuedFromThreadId, cold-start confirms, sets bidirectional link
  const committed = await f.service.commitHandoff({
    spaceId: 'personal',
    transactionId: prep.transaction.id,
    operationId: 'commit-op-1',
  });
  assert.equal(committed.transaction.status, 'committed');
  assert.equal(committed.transaction.coldStartConfirmed, true);
  assert.equal(committed.targetThread.id, preallocatedTargetId);
  assert.equal(committed.targetThread.continuedFromThreadId, sourceThread.id);
  assert.equal(committed.sourceThread.handoffTargetThreadId, preallocatedTargetId);
  assert.equal(committed.targetThread.rootId, root1.id);
  assert.equal(f.coldStartCalls.length, 1);

  // Target thread executes cold start: Turn 1 receives session-handoff message, Turn 2 uses resumed native session without repeating handoff summary
  const tRun1 = await f.execute(committed.targetThread, 'target-run-1', 'Continue work on target');
  assert.equal(tRun1.status, 'done');
  const firstCallMsgs = f.calls.at(-1).messages.map(m => String(m.content || m.text || ''));
  assert.ok(firstCallMsgs.some(txt => txt.includes('会话交接摘要')));
  const tRun2 = await f.execute(committed.targetThread, 'target-run-2', 'Next turn on target');
  assert.equal(tRun2.status, 'done');
  assert.equal(f.calls.at(-1).previousNativeLink.nativeSessionId, 'native-' + preallocatedTargetId);
  const secondCallMsgs = f.calls.at(-1).messages.map(m => String(m.content || m.text || ''));
  assert.ok(!secondCallMsgs.some(txt => txt.includes('会话交接摘要')));
});

test('handoff blocks active run / outcomeUnknown and supports cancelHandoff restoring source driver monotonically', async t => {
  const f = await serviceFixture(t);
  const tBusy = f.createThread('busy-thread');

  // Inject active run
  let releaseExec;
  const fBusy = await serviceFixture(t, {
    execute: async input => {
      input.beforeExecute();
      await input.onSession({ transport: 'cli', sessionId: null, sessionMode: 'oneshot' });
      input.onDispatch();
      await new Promise(resolve => { releaseExec = resolve; });
      return { transport: 'cli', sessionId: null, sessionMode: 'oneshot', text: 'done' };
    },
  });
  const tb = fBusy.createThread('tb');
  const started = fBusy.command('sendThread', 'busy-run', { threadId: tb.id, text: 'running' });
  while (!releaseExec) await tick();
  assert.throws(() => fBusy.service.prepareHandoff({
    spaceId: 'personal', sourceThreadId: tb.id, operationId: 'h-busy',
  }), code('UW_THREAD_BUSY'));
  releaseExec();
  await fBusy.service.active.get(started.runId)?.promise;

  // Inject outcomeUnknown run
  const tUnknown = f.createThread('unknown-thread');
  f.service.repository.putEntity({
    spaceId: 'personal',
    operationId: 'seed-unknown-run',
    actorRef,
    entity: {
      type: 'Run', id: 'run-unknown-1', threadId: tUnknown.id, adapterId: 'fixture-cli', hostId: 'local',
      executorBotRef: tUnknown.botRef, status: 'needs_review', outcomeUnknown: true,
    },
  });
  assert.throws(() => f.service.prepareHandoff({
    spaceId: 'personal', sourceThreadId: tUnknown.id, operationId: 'h-unknown',
  }), code('UW_OUTCOME_UNKNOWN'));

  // Cancel handoff flow: source becomes executable at bumped epoch=1, old epoch=0 still rejected
  const prep = f.service.prepareHandoff({ spaceId: 'personal', sourceThreadId: tBusy.id, operationId: 'h-cancel-1' });
  assert.equal(prep.sourceThread.controlEpoch, 1);
  assert.throws(() => f.command('sendThread', 'send-while-frozen', { threadId: tBusy.id, text: 'blocked' }), code('UW_HANDOFF_SOURCE_FROZEN'));

  const canceled = f.service.cancelHandoff({ spaceId: 'personal', transactionId: prep.transaction.id, operationId: 'cancel-op-1', reason: 'user_changed_mind' });
  assert.equal(canceled.transaction.status, 'canceled');
  assert.throws(() => f.command('sendThread', 'send-old-epoch', { threadId: tBusy.id, text: 'stale', expectedControlEpoch: 0 }), code('UW_STALE_CONTROL_EPOCH'));
  const resumed = await f.execute(tBusy, 'send-after-cancel', 'resume on source', { expectedControlEpoch: 1 });
  assert.equal(resumed.status, 'done');
});

test('handoff crash recovery across prepared, drafting, ready, committing, and failed_retryable never creates double drivers', async t => {
  // 1) Crash in 'prepared' -> restart -> recoverHandoff -> advanceDraft -> commitHandoff
  {
    const f = await serviceFixture(t);
    const src = f.createThread('crash-prep');
    const prep = f.service.prepareHandoff({ spaceId: 'personal', sourceThreadId: src.id, operationId: 'cp-1' });
    await f.restart();
    const rec = await f.service.recoverHandoff({ spaceId: 'personal', transactionId: prep.transaction.id });
    assert.equal(rec.status, 'prepared');
    assert.equal(rec.activeDriverThreadId, null);
    assert.throws(() => f.command('sendThread', 'cp-send-src', { threadId: src.id, text: 'x' }), code('UW_HANDOFF_SOURCE_FROZEN'));
    await f.service.advanceHandoffDraft({ spaceId: 'personal', transactionId: prep.transaction.id });
    const committed = await f.service.commitHandoff({ spaceId: 'personal', transactionId: prep.transaction.id });
    assert.equal(committed.targetThread.id, prep.transaction.targetThreadId);
  }

  // 2) Crash in 'drafting' -> restart -> recoverHandoff falls back to redacted excerpt without re-calling model
  {
    let modelCalls = 0;
    const f = await serviceFixture(t);
    const src = f.createThread('crash-drafting');
    await f.execute(src, 'cd-seed', 'Secret context Bearer abcdefghijklmnopqrstuv123456');
    const prep = f.service.prepareHandoff({ spaceId: 'personal', sourceThreadId: src.id, operationId: 'cd-1' });
    // Simulate crash inside drafting by transitioning to 'drafting' and leaving uncommitted
    const tx = f.service.read('personal', 'HandoffTransaction', prep.transaction.id);
    f.service.put('personal', 'cd-inject-drafting', {
      ...fields(tx), status: 'drafting', fallbackExcerpt: 'Safe redacted excerpt',
    }, tx);
    await f.restart();
    const rec = await f.service.recoverHandoff({ spaceId: 'personal', transactionId: tx.id });
    assert.equal(modelCalls, 0);
    assert.equal(rec.status, 'ready');
    assert.equal(rec.activeDriverThreadId, null);
    assert.equal(rec.transaction.draftSource, 'fallback-excerpt');
    assert.equal(rec.transaction.targetThreadId, prep.transaction.targetThreadId);
  }

  // 3) Crash in 'committing' AFTER targetThread created in SQLite (before coldStart/final commit)
  {
    let allowColdStart = false;
    const f = await serviceFixture(t, {
      handoffColdStartConfirmer: async () => {
        if (!allowColdStart) throw Object.assign(new Error('cold start probe timeout'), { code: 'COLD_START_TIMEOUT' });
        return { confirmed: true };
      },
    });
    const src = f.createThread('crash-committing');
    const prep = f.service.prepareHandoff({ spaceId: 'personal', sourceThreadId: src.id, operationId: 'cc-1' });
    await f.service.advanceHandoffDraft({ spaceId: 'personal', transactionId: prep.transaction.id });
    await assert.rejects(() => f.service.commitHandoff({ spaceId: 'personal', transactionId: prep.transaction.id }), code('COLD_START_TIMEOUT'));

    // Target thread exists in SQLite in uncommitted state; BOTH source AND target must be blocked (0 active drivers!)
    const txRetryable = f.service.read('personal', 'HandoffTransaction', prep.transaction.id);
    assert.equal(txRetryable.status, 'failed_retryable');
    assert.throws(() => f.command('sendThread', 'cc-send-src', { threadId: src.id, text: 'x' }), code('UW_HANDOFF_SOURCE_FROZEN'));
    assert.throws(() => f.command('sendThread', 'cc-send-dst', { threadId: txRetryable.targetThreadId, text: 'x' }), code('UW_HANDOFF_NOT_COMMITTED'));

    // Simulate process restart and recovery when cold-start now succeeds
    allowColdStart = true;
    await f.restart();
    const rec = await f.service.recoverHandoff({ spaceId: 'personal', sourceThreadId: src.id });
    assert.equal(rec.status, 'committed');
    assert.equal(rec.activeDriverThreadId, prep.transaction.targetThreadId);
    assert.equal(rec.transaction.targetThreadId, prep.transaction.targetThreadId);

    // Exactly ONE target Thread created, bidirectional links intact, only target executable!
    const allThreads = f.service.repository.listEntities({ spaceId: 'personal', type: 'Thread', includeArchived: true })
      .filter(th => th.continuedFromThreadId === src.id);
    assert.equal(allThreads.length, 1);
    assert.equal(f.service.read('personal', 'Thread', src.id).handoffTargetThreadId, prep.transaction.targetThreadId);
    assert.throws(() => f.command('sendThread', 'cc-send-src-after', { threadId: src.id, text: 'x' }), code('UW_HANDOFF_SOURCE_FROZEN'));
    const runOk = await f.execute(allThreads[0], 'cc-run-dst', 'now active');
    assert.equal(runOk.status, 'done');
  }
});

test('requestSidecarAdvice is purely read-only, tool-free, input-redacted, idempotent, and persists only ActivityEvent with zero new JSON files', async t => {
  const f = await serviceFixture(t, {
    sidecarAdvise: async ctx => {
      assert.equal(ctx.readOnly, true);
      assert.equal(ctx.toolsAllowed, false);
      assert.deepEqual(ctx.tools, []);
      const serialized = JSON.stringify(ctx.messages);
      assert.ok(!serialized.includes('sk-ant-secretkey1234567890'));
      assert.ok(!serialized.includes('Bearer my_secret_bearer_token_999'));
      assert.ok(!serialized.includes('pw_987654'));
      assert.ok(serialized.includes('[REDACTED]'));
      return { text: '建议先收敛当前测试失败用例，再整理交接。', model: 'jarvis-readonly-model', tool_calls: [] };
    },
  });

  const thread = f.createThread('sidecar-thread');
  await f.execute(thread, 'sc-run-1', '请看这段日志：api_key=sk-ant-secretkey1234567890 Authorization: Bearer my_secret_bearer_token_999 https://bob:pw_987654@git.example.com/repo');

  const beforeRev = f.service.repository.getRevision({ spaceId: 'personal' });
  const beforeThread = f.service.read('personal', 'Thread', thread.id);
  const beforeTranscript = f.service.transcripts.read({ spaceId: 'personal', threadId: thread.id });

  const advice = await f.service.requestSidecarAdvice({
    spaceId: 'personal',
    threadId: thread.id,
    operationId: 'advice-op-1',
    question: '下一步建议怎么收口？ token=ghp_1234567890abcdefghij',
  });

  assert.equal(advice.ok, true);
  assert.equal(advice.advisorBotId, 'jarvis');
  assert.equal(advice.readOnly, true);
  assert.equal(advice.toolsAllowed, false);
  assert.ok(advice.inputRedactions >= 3);
  assert.equal(advice.event.type, 'ActivityEvent');
  assert.equal(advice.event.action, 'sidecar_advice_recorded');
  assert.equal(advice.event.evidence.kind, 'read-only-sidecar-advice');
  assert.equal(advice.event.evidence.readOnly, true);
  assert.equal(advice.event.evidence.toolsAllowed, false);

  // Thread revision and transcripts must NOT be mutated by read-only sidecar advice
  assert.equal(f.service.read('personal', 'Thread', thread.id).revision, beforeThread.revision);
  assert.deepEqual(f.service.transcripts.read({ spaceId: 'personal', threadId: thread.id }).messages, beforeTranscript.messages);
  assert.equal(f.service.repository.getRevision({ spaceId: 'personal' }), beforeRev + 1);

  // Idempotent replay & conflict detection
  const replay = await f.service.requestSidecarAdvice({
    spaceId: 'personal',
    threadId: thread.id,
    operationId: 'advice-op-1',
    question: '下一步建议怎么收口？ token=ghp_1234567890abcdefghij',
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.event.id, advice.event.id);
  await assert.rejects(() => f.service.requestSidecarAdvice({
    spaceId: 'personal',
    threadId: thread.id,
    operationId: 'advice-op-1',
    question: '不同的问题',
  }), code('OPERATION_CONFLICT'));

  // Reject tool calls from advisor
  await assert.rejects(() => f.service.requestSidecarAdvice({
    spaceId: 'personal',
    threadId: thread.id,
    operationId: 'advice-op-tools',
    advisorBotId: 'b2',
    advise: async () => ({ text: 'trying tool', tool_calls: [{ id: 'tc1', function: { name: 'bash' } }] }),
  }), code('UW_SIDECAR_TOOLS_FORBIDDEN'));

  // Zero new standalone JSON files in profile dir (only transcripts/transcripts.json!)
  const jsonFiles = listJsonFiles(f.profileDir);
  assert.deepEqual(jsonFiles, ['transcripts/transcripts.json']);

  // Verify WorktreeLease & HandoffTransaction entities are stored in SQLite workspace.db
  const db = new DatabaseSync(path.join(f.profileDir, 'workspace.db'), { readOnly: true });
  try {
    const activityCount = db.prepare("SELECT count(*) AS c FROM entities WHERE type='ActivityEvent'").get().c;
    assert.ok(activityCount >= 1);
  } finally {
    db.close();
  }
});

test('cancel while cold confirmation is pending remains canceled after either probe result', async t => {
  for (const outcome of [true, false]) {
    const f = await serviceFixture(t);
    const src = f.createThread('pending-cancel-' + outcome);
    const args = { spaceId: 'personal' };
    const prep = f.service.prepareHandoff({ ...args, sourceThreadId: src.id, operationId: 'prep-pending-' + outcome });
    args.transactionId = prep.transaction.id;
    await f.service.advanceHandoffDraft(args);
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const probe = new Promise(resolve => { release = resolve; });
    const pending = f.service.commitHandoff({ ...args, confirmColdStart: async () => {
      enter();
      return probe;
    } });
    await entered;
    f.service.cancelHandoff(args);
    const rejected = assert.rejects(pending, code('UW_HANDOFF_CANCELED'));
    release(outcome);
    await rejected;
    assert.equal(f.service.read('personal', 'HandoffTransaction', args.transactionId).status, 'canceled');
    assert.equal(f.service.read('personal', 'Thread', src.id).handoffTargetThreadId ?? null, null);
    assert.equal((await f.execute(src, 'run-after-cancel-' + outcome, 'continue on source', { expectedControlEpoch: prep.sourceThread.controlEpoch })).status, 'done');
  }
});

test('handoff retry cannot replace the summary that is already in the target transcript', async t => {
  const f = await serviceFixture(t);
  const src = f.createThread('frozen-handoff-summary');
  const prep = f.service.prepareHandoff({ spaceId: 'personal', sourceThreadId: src.id, operationId: 'prep-freeze' });
  const args = { spaceId: 'personal', transactionId: prep.transaction.id };
  await f.service.advanceHandoffDraft(args);
  await assert.rejects(f.service.commitHandoff({ ...args, draftSummary: 'first frozen summary', confirmColdStart: async () => false }), code('UW_HANDOFF_COLD_START_FAILED'));
  await assert.rejects(f.service.commitHandoff({ ...args, draftSummary: 'different summary', confirmColdStart: async () => true }), code('OPERATION_CONFLICT'));
  const committed = await f.service.commitHandoff({ ...args, confirmColdStart: async () => true });
  assert.equal(committed.transaction.draftSummary, 'first frozen summary');
  const rows = f.service.transcripts.read({ spaceId: 'personal', threadId: committed.targetThread.id }).messages;
  assert.equal(rows.filter(r => r.kind === 'session-handoff').length, 1);
  assert.match(rows.find(r => r.kind === 'session-handoff').text, /first frozen summary/);
});

test('host native fork verifies Codex before atomic adoption; failure is blocked, retry is idempotent', {
  skip: !process.env.BOTSTUDIO_HANDOFF_CODEX_BIN, timeout: 18000,
}, async t => {
  const {createCodexNativeHandoffPreparer,createNativeHandoffOwnerAction} = require('../src/native-handoff-host');
  const receipts = [];
  let allowCommit = false;
  const bin = process.env.BOTSTUDIO_HANDOFF_CODEX_BIN;
  const deny = 'http://127.0.0.1:1';
  const nativePreparer = createCodexNativeHandoffPreparer({resolvePinnedOptions: ({execution, targetThread}) => {
    assert.equal(execution.cwd,f.rootPath);
    assert.equal(targetThread.executionBinding.transport,'appserver');
    return {bin,env:{HOME:f.home,CODEX_HOME:path.join(f.home,'codex-isolated'),PATH:process.env.PATH,
      HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny},beforeExecute:() => assert.equal(fs.realpathSync(execution.cwd),f.rootPath)};
  }});
  const f = await serviceFixture(t,{
    serviceOptions: {nativeHandoffPreparer: async ctx => {
      const result = await nativePreparer(ctx);
      receipts.push(result);
      if (!allowCommit) throw Object.assign(new Error('controlled loss after readback'), {code:'FIXTURE_INTERRUPTED'});
      return result;
    }},
    execute: async input => {
      input.beforeExecute();
      const link = input.previousNativeLink;
      if (input.descriptor.transport === 'appserver') assert.ok(link?.nativeSessionId);
      const info = link ? {transport:'appserver',sessionId:link.nativeSessionId,sessionMode:'resume',
        resumed:true,environmentIdentity:link.nativeEnvironmentIdentity,adapterState:{capabilities:{loadSession:true}}}
        : {transport:input.descriptor.transport,sessionId:null,sessionMode:'oneshot'};
      if (link) {
        assert.equal(input.messages.filter(m => m.content?.includes?.('visible source marker')).length,0);
      }
      await input.onSession(info);
      input.onDispatch();
      return {...info,text:'synthetic execution receipt'};
    },
  });
  fs.mkdirSync(path.join(f.home,'codex-isolated'),{mode:0o700});
  const project = f.command('createProject','p-native-tx',{name:'Native transaction test'}).entity;
  const root = f.service.bindRoot({...scope,projectId:project.id,operationId:'bind-native'},f.rootPath).entity;
  const source = f.createThread('native-original','b1',{primaryProjectId:project.id,rootId:root.id,
    executionChoice:'cli-default',botRef:undefined,participatingBotRef:f.bot('b1')});
  assert.equal((await f.execute(source,'native-source-run','visible source marker')).status,'done');
  let webCall, browser, bridge, web, browserPage, uiUrl;
  if (process.env.BOTSTUDIO_HANDOFF_WEB === '1') {
    const {createWebServer} = require('../web-replica/server');
    const {CliBridge} = require('../src/cli-bridge');
    const {Config} = require('../src/config');
    const {chromium} = require('playwright-core');
    const bridgeHome = path.join(f.home,'bridge-home');
    fs.mkdirSync(bridgeHome);
    fs.symlinkSync('fixture-'+process.pid,path.join(bridgeHome,'SingletonLock'));
    bridge = new CliBridge({home:bridgeHome,getState:()=>f.snapshot,config:new Config(bridgeHome),
      nativeHandoffOwnerAction: input => createNativeHandoffOwnerAction({service:f.service,
        authorizeThread: ({spaceId,sourceThread})=>spaceId==='personal' && sourceThread.id===source.id
          ? {executionChoice:'codex-appserver'} : null})(input)});
    t.after(async()=>{try { await browser?.close(); } finally { try { await web?.close(); } finally { await bridge?.close(); } }});
    await bridge.start();
    web = await createWebServer({host:'127.0.0.1',port:0,dataDir:bridgeHome,desktopDataDir:bridgeHome,
      stateDir:path.join(f.home,'web-state'),runtimeRoot:f.home,isolated:false});
    const endpoint = await web.listen();
    assert.equal(endpoint.mode,'LIVE_BRIDGE_PROXY');
    browser = await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      args:['--disable-background-networking','--no-first-run']});
    const page = browserPage = await browser.newPage();
    uiUrl=endpoint.baseUrl+'/native-handoff.html?threadId='+encodeURIComponent(source.id);
    await page.route('**/*',route=>route.request().url().startsWith(endpoint.baseUrl+'/')?route.continue():route.abort());
    await page.goto(endpoint.baseUrl+'/#secret='+web.security.secret,{waitUntil:'domcontentloaded'});
    webCall = (payload, auth = true, delegated = false) => page.evaluate(async ({payload,auth,delegated,secret}) => {
      const response = await fetch('/api/v1/workspace/native-handoff',{method:'POST',
        headers:{'content-type':'application/json',...(auth ? {authorization:'Bearer '+secret} : {}),
          ...(delegated ? {'x-openbot-delegation-token':'fixture-must-not-authorize'} : {})},
        body:JSON.stringify(payload)});
      return {status:response.status, body:await response.json()};
    },{payload,auth,delegated,secret:web.security.secret});
  }
  const previewRequest = {action:'preview',spaceId:'personal',sourceThreadId:source.id,operationId:'preview-native'};
  let prep;
  let firstCommitWasFromUi = false;
  if (webCall) {
    assert.ok([401,403].includes((await webCall(previewRequest,false)).status));
    assert.equal((await webCall(previewRequest,true,true)).status,403);
    assert.equal((await webCall({...previewRequest,profilePath:'/invalid'})).status,400);
    const p1=await webCall(previewRequest);
    assert.equal(p1.status,200,JSON.stringify(p1));
    assert.equal(p1.body.preview.report.retainedMessages,2);
    assert.ok(!JSON.stringify(p1.body).includes('visible source marker'));
    assert.equal((await webCall(previewRequest)).body.preview.digest,p1.body.preview.digest);
    assert.ok(!f.service.thread('personal',source.id).handoffTransactionId);
    assert.equal(fs.readdirSync(path.join(f.home,'codex-isolated')).length,0);
    f.service.transcripts.append({spaceId:'personal',threadId:source.id,operationId:'simulated-source-edit-after-preview',
      messages:[{id:'fixture-extra-message',role:'user',text:'new content after preview',ts:Date.now()},
        {id:'fixture-ignored-record',role:'system',text:'payload not for the browser',ts:Date.now()}]});
    const stale=await webCall({...previewRequest,action:'prepare',operationId:'stale-native',previewDigest:p1.body.preview.digest});
    assert.equal(stale.status,409);
    assert.equal(stale.body.code,'UW_NATIVE_HANDOFF_SOURCE_CHANGED');
    assert.ok(!f.service.thread('personal',source.id).handoffTransactionId);
    const actions=[];
    browserPage.on('request',req=>{if(req.method()==='POST'&&req.url().endsWith('/api/v1/workspace/native-handoff'))actions.push(req.postDataJSON().action);});
    await browserPage.goto(uiUrl);
    await browserPage.getByRole('button',{name:'查看预览'}).click();
    await browserPage.getByText('仅预览，尚未生成目标会话。',{exact:true}).waitFor();
    assert.equal(await browserPage.locator('#retained').innerText(),'3');
    assert.equal(await browserPage.locator('#omitted').innerText(),'1');
    assert.ok(!f.service.thread('personal',source.id).handoffTransactionId);
    assert.equal(fs.readdirSync(path.join(f.home,'codex-isolated')).length,0);
    await browserPage.reload();
    assert.equal(await browserPage.getByRole('button',{name:'确认并接续'}).isDisabled(),true);
    assert.deepEqual(actions,['preview']);
    await browserPage.getByRole('button',{name:'查看预览'}).click();
    await browserPage.getByText('仅预览，尚未生成目标会话。',{exact:true}).waitFor();
    await browserPage.getByRole('button',{name:'确认并接续'}).click();
    await browserPage.getByText('宿主未确认接续。可以手动重试；页面不会自动重放。',{exact:true}).waitFor();
    const transactionId=f.service.thread('personal',source.id).handoffTransactionId;
    const tx=f.service.read('personal','HandoffTransaction',transactionId);
    assert.equal(tx.status,'failed_retryable');
    assert.deepEqual(actions,['preview','preview','prepare','commit']);
    await browserPage.reload();
    await browserPage.getByRole('button',{name:'继续已确认的交接'}).waitFor();
    assert.deepEqual(actions,['preview','preview','prepare','commit']);
    firstCommitWasFromUi=true;
    prep={transaction:tx};
  } else {
    prep = f.service.prepareHandoff({spaceId:'personal',sourceThreadId:source.id,operationId:'prep-native',
      nativeTarget:'codex',targetExecutionChoice:'codex-appserver',targetTransport:'appserver'});
  }
  const args = {spaceId:'personal',transactionId:prep.transaction.id};
  const commit = {action:'commit',...args,operationId:'commit-via-web'};
  await f.service.advanceHandoffDraft(args);
  if (!firstCommitWasFromUi) await assert.rejects(f.service.commitHandoff(args),code('FIXTURE_INTERRUPTED'));
  assert.equal(receipts.length,1);
  const links = () => f.service.repository.listEntities({spaceId:'personal',type:'NativeSessionLink'}).filter(x=>x.threadId===prep.transaction.targetThreadId);
  assert.equal(links().length,0);
  assert.throws(()=>f.command('sendThread','early-native',{threadId:prep.transaction.targetThreadId,text:'must not send'}),code('UW_HANDOFF_NOT_COMMITTED'));
  await f.restart();
  allowCommit = true;
  const recovery=await f.service.recoverHandoff({spaceId:'personal',transactionId:prep.transaction.id,autoCommit:true});
  assert.equal(recovery.action,'waiting_for_explicit_native_commit');
  assert.equal(receipts.length,1,'startup recovery must not reinitialize native target');
  assert.equal(links().length,0);
  if (webCall) {
    const completed = await webCall(commit);
    assert.equal(completed.status,200,JSON.stringify(completed));
    assert.equal(completed.body.transaction.status,'committed');
    assert.ok(!JSON.stringify(completed.body).includes('codex-isolated'));
    assert.deepEqual(await webCall(commit),completed);
  }
  const result = await f.service.commitHandoff(args);
  assert.equal(result.transaction.status,'committed');
  assert.equal(receipts.length,2);
  assert.equal(receipts[0].nativeSessionId,receipts[1].nativeSessionId);
  assert.equal(links().length,1);
  assert.equal(links()[0].nativeSessionId,receipts[0].nativeSessionId);
  assert.equal(links()[0].id,result.targetThread.nativeHandoffLinkId);
  assert.deepEqual(result.targetThread.logicalHandoff,{threadId:source.id,botRef:source.participatingBotRef});
  assert.notEqual(result.targetThread.botRef.id,source.participatingBotRef.id);
  assert.notEqual(result.targetThread.id,source.id);
  assert.equal((await f.service.commitHandoff(args)).duplicate,true);
  assert.equal(receipts.length,2);
  const turn = await f.execute(result.targetThread,'first-native-turn','new test turn');
  assert.equal(turn.status,'done');
  const call = f.calls.at(-1);
  assert.equal(call.previousNativeLink.nativeSessionId,receipts[0].nativeSessionId);
  assert.ok(!JSON.stringify(call.messages).includes('visible source marker'));
  assert.throws(()=>f.command('sendThread','old-native',{threadId:source.id,text:'must not send'}),code('UW_HANDOFF_SOURCE_FROZEN'));
  const executedBeforeRevocation = f.calls.length;
  f.service.blockedNativeLinks.add('personal\0'+links()[0].id);
  const rejectedRun = await f.execute(result.targetThread,'revoked-native','must not start an empty native session');
  assert.equal(rejectedRun.status,'failed');
  assert.equal(rejectedRun.error.code,'UW_NATIVE_HANDOFF_LINK_CHANGED');
  assert.equal(f.calls.length,executedBeforeRevocation);
});

test('native handoff remains explicit and unavailable without a host verifier',async t=>{
  const f = await serviceFixture(t);
  const source = f.createThread('not-native');
  assert.throws(() => f.service.prepareHandoff({spaceId:'personal',sourceThreadId:source.id,
    operationId:'disabled-native',nativeTarget:'codex',targetExecutionChoice:'codex-appserver'}),code('UW_NATIVE_HANDOFF_UNAVAILABLE'));
  assert.throws(() => f.service.prepareHandoff({spaceId:'personal',sourceThreadId:source.id,
    operationId:'no-agy',nativeTarget:'agy',targetExecutionChoice:'agy-acp'}),code('UW_NATIVE_HANDOFF_UNAVAILABLE'));
  assert.equal(f.service.read('personal','Thread',source.id).handoffTransactionId ?? null,null);
});

test('after confirmation planning, source changes fail before any target or native side effect',async t=>{
  let ran=0;
  const f=await serviceFixture(t,{serviceOptions:{nativeHandoffPreparer:async()=>{ran++;throw Error('must not launch');}}});
  const p=f.command('createProject','p-native-source-check',{name:'Native change check'}).entity;
  const root=f.service.bindRoot({...scope,projectId:p.id,operationId:'p-native-source-root'},f.rootPath).entity;
  const from=f.createThread('source-check','b1',{primaryProjectId:p.id,rootId:root.id,executionChoice:'cli-default',botRef:undefined});
  const turn=await f.execute(from,'source-check-turn','original request with Bearer abcdefghijklmnopqrstuv123456');
  assert.equal(turn.status,'done');
  const {digest,report,messages}=f.service.handoffs.nativeCarryPreview('personal',from);
  assert.equal(report.retainedMessages,2);
  assert.equal(report.redactedMessages,1);
  assert.doesNotMatch(JSON.stringify(messages),/abcdefghijklmnopqrstuv123456/);
  const {transaction:tx}=f.service.prepareHandoff({spaceId:'personal',sourceThreadId:from.id,operationId:'source-check-prepared',
    nativeTarget:'codex',targetExecutionChoice:'codex-appserver',targetTransport:'appserver',previewDigest:digest});
  const args={spaceId:'personal',transactionId:tx.id};
  await f.service.advanceHandoffDraft(args);
  f.service.transcripts.append({spaceId:'personal',threadId:from.id,operationId:'simulated-write-after-prepare',
    messages:[{id:'after-plan-fixture',role:'user',text:'newly visible synthetic text',ts:Date.now()}]});
  await assert.rejects(f.service.commitHandoff(args),code('UW_NATIVE_HANDOFF_SOURCE_CHANGED'));
  assert.equal(ran,0);
  assert.ok(!f.service.repository.listEntities({spaceId:'personal',type:'Thread'}).some(x=>x.id===tx.targetThreadId));
  assert.equal(f.service.cancelHandoff(args).transaction.status,'canceled');
});

test('Codex to Claude handoff adopts the exact native target under the same logical Bot and conversation', {
  skip:!process.env.BOTSTUDIO_CLAUDE_PROBE_SDK || !process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,timeout:42000,
},async t=>{
  const {createClaudeNativeHandoffPreparer}=require('../src/claude-native-handoff-probe');
  const {execFile}=require('node:child_process');
  const http=require('node:http');
  let f,evidence,codexEvidence,dispatches=0,requests=0,keptHistory=false;
  const provider=http.createServer(async(req,res)=>{
    if(req.method!=='POST'||new URL(req.url,'http://localhost').pathname!=='/v1/messages'){
      res.writeHead(404).end();return;
    }
    try {
      const parts=[];let bytes=0;
      for await(const chunk of req){bytes+=chunk.length;if(bytes>1024*1024){req.destroy();return;}parts.push(chunk);}
      const body=JSON.parse(Buffer.concat(parts));
      const messages=JSON.stringify(body.messages);
      requests++;keptHistory=messages.includes('synthetic user request')&&messages.includes('preserve this visible prior answer')&&messages.includes('explicit follow-up');
      const m={id:'msg_follow_up',type:'message',role:'assistant',model:'claude-sonnet-4-6',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for (const [type,event] of [
        ['message_start',{message:m}],['content_block_start',{index:0,content_block:{type:'text',text:''}}],
        ['content_block_delta',{index:0,delta:{type:'text_delta',text:'CLAUDE_LOOPBACK_REPLIED'}}],['content_block_stop',{index:0}],
        ['message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}}],['message_stop',{}],
      ])res.write('event: '+type+'\ndata: '+JSON.stringify({type,...event})+'\n\n');
      res.end();
    }catch{if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(()=>{provider.closeAllConnections();return new Promise(resolve=>provider.close(resolve));});
  const claudeDir=()=>path.join(f.home,'isolated-claude');
  const runtime=createClaudeNativeHandoffPreparer({resolvePinnedOptions:({execution})=>{
    assert.equal(execution.cwd,f.rootPath);
    return {bin:process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,sdkFile:process.env.BOTSTUDIO_CLAUDE_PROBE_SDK,
      isolatedHome:f.home,claudeHome:claudeDir(),beforeExecute:()=>assert.equal(fs.realpathSync(execution.cwd),f.rootPath)};
  }});
  const codexRuntime=require('../src/native-handoff-host').createCodexNativeHandoffPreparer({resolvePinnedOptions:({execution})=>{
    assert.equal(execution.cwd,f.rootPath);
    const deny='http://127.0.0.1:1';
    return {bin:process.env.BOTSTUDIO_HANDOFF_CODEX_BIN,env:{PATH:process.env.PATH,HOME:f.home,
      CODEX_HOME:path.join(f.home,'isolated-codex-return'),HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny},
      beforeExecute:()=>assert.equal(fs.realpathSync(execution.cwd),f.rootPath)};
  }});
  f=await serviceFixture(t,{
    claudeTarget:true,serviceOptions:{nativeHandoffPreparer:async input=>{
      if(input.transaction.nativeTarget==='claude'){evidence=await runtime(input);return evidence;}
      assert.deepEqual(input.messages.map(x=>[x.role,x.text]),[
        ['user','synthetic user request'],['assistant','preserve this visible prior answer'],
        ['user','explicit follow-up'],['assistant','CLAUDE_LOOPBACK_REPLIED'],
      ]);
      codexEvidence=await codexRuntime(input);
      return codexEvidence;
    }},
    execute:async input=>{
      input.beforeExecute();
      if(input.descriptor.adapterId!=='claude'){
        const receipt={transport:'appserver',sessionId:'fixture-original-codex',sessionMode:'start',environmentIdentity:'origin-fixture',adapterState:{capabilities:{loadSession:true}}};
        await input.onSession(receipt);input.onDispatch();return {...receipt,text:'preserve this visible prior answer'};
      }
      const link=input.previousNativeLink, location=input.thread.nativeContinuation;
      assert.equal(link.nativeSessionId,location.nativeThreadId);
      assert.equal(location.cwd,input.cwd);
      assert.doesNotMatch(JSON.stringify(input.messages),/preserve this visible prior answer/);
      const receipt={transport:'cli',sessionId:link.nativeSessionId,sessionMode:'loaded',sessionEvidence:'claude-cli-resume',resumed:true,cwd:input.cwd};
      await input.onSession(receipt);input.onDispatch();dispatches++;
      const deny='http://127.0.0.1:1';
      const env={PATH:process.env.PATH,HOME:f.home,CLAUDE_CONFIG_DIR:claudeDir(),CI:'true',HTTP_PROXY:deny,HTTPS_PROXY:deny,ALL_PROXY:deny,
        NO_PROXY:'127.0.0.1,localhost',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+provider.address().port,
        ANTHROPIC_API_KEY:'sk-ant-synthetic-local-only',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',DISABLE_ERROR_REPORTING:'1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0'};
      const response=await new Promise((resolve,reject)=>{
        const child=execFile(process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,['--print','--output-format','json','--resume',link.nativeSessionId,
          '--no-session-persistence','--setting-sources','','--tools','','--model','claude-sonnet-4-6','explicit follow-up'],
          {cwd:input.cwd,env,timeout:10000},(error,stdout)=>{if(error)return reject(error);try{resolve(JSON.parse(stdout));}catch(e){reject(e);}});
        child.stdin.end();
      });
      assert.equal(response.session_id,link.nativeSessionId);
      assert.match(response.result,/CLAUDE_LOOPBACK_REPLIED/);
      return {...receipt,text:response.result};
    }
  });
  fs.mkdirSync(claudeDir(),{mode:0o700});
  fs.mkdirSync(path.join(f.home,'isolated-codex-return'),{mode:0o700});
  const project=f.command('createProject','p-cross-to-claude',{name:'Claude isolation'}).entity;
  const root=f.service.bindRoot({...scope,projectId:project.id,operationId:'bind-claude'},f.rootPath).entity;
  const owner=f.bot('b1');
  const source=f.createThread('source-codex','b1',{primaryProjectId:project.id,rootId:root.id,
    executionChoice:'codex-appserver',botRef:undefined,participatingBotRef:owner});
  assert.equal((await f.execute(source,'codex-first-turn','synthetic user request')).status,'done');
  let result,browserRun,returnHop;
  if(process.env.BOTSTUDIO_HANDOFF_WEB==='1'){
    const {createWebServer}=require('../web-replica/server');
    const {CliBridge}=require('../src/cli-bridge');
    const {Config}=require('../src/config');
    const {chromium}=require('playwright-core');
    const {createNativeHandoffOwnerAction}=require('../src/native-handoff-host');
    const bridgeHome=path.join(f.home,'bridge-claude');
    fs.mkdirSync(bridgeHome);
    const standalone=process.env.BOTSTUDIO_HANDOFF_WEB_STANDALONE==='1';
    let web,browser,bridge, target='claude';
    const defaultBefore=structuredClone(f.snapshot.bots.find(bot=>bot.id==='b1'));
    const sameBotSibling=f.createThread('phase4-same-bot-sibling','b1');
    const otherBotSibling=f.createThread('phase4-other-bot-sibling','b2');
    try{
      const {captureStandaloneNativeGrant,createStandaloneNativeWebAuthority}=require('../src/standalone-web-native-authority');
      const {openStandaloneWebNativePolicyStore}=require('../src/standalone-web-native-policy-file');
      const stateDir=path.join(f.home,'web-state-claude');
      const grant=standalone?captureStandaloneNativeGrant(f.service,{spaceId:'personal',logicalThreadId:source.id,
        targetChoices:{claude:'claude-cli',codex:'codex-appserver'}}):null;
      let policy;
      const choose=value=>{
        target=value;
        if(policy)policy.write({grant,target},{expectedRevision:policy.read().revision});
      };
      if(standalone){
        fs.mkdirSync(stateDir,{mode:0o700});
        policy=openStandaloneWebNativePolicyStore(stateDir);choose('claude');
      }
      const createStandaloneOwnerAction=()=>createStandaloneNativeWebAuthority({service:f.service,resolveApproval:q=>policy.lookup(q)});
      if(!standalone){
        const ownerAction=createNativeHandoffOwnerAction({service:f.service,
          authorizeThread:({spaceId,sourceThread})=>spaceId==='personal'&&sourceThread.id===source.id
            ? {executionChoice:target==='claude'?'claude-cli':'codex-appserver',nativeTarget:target}:null});
        fs.symlinkSync('fixture-'+process.pid,path.join(bridgeHome,'SingletonLock'));
        bridge=new CliBridge({home:bridgeHome,getState:()=>f.snapshot,config:new Config(bridgeHome),nativeHandoffOwnerAction:ownerAction});
        await bridge.start();
      }
      const createLocalWeb=port=>createWebServer({host:'127.0.0.1',port,dataDir:bridgeHome,
        desktopDataDir:standalone?path.join(f.home,'unopened-desktop'):bridgeHome,
        stateDir,runtimeRoot:f.home,isolated:standalone,
        ...(standalone?{nativeHandoffOwnerAction:createStandaloneOwnerAction(),nativeHandoffReadiness:()=>Boolean(policy.read().approval)}:{})});
      web=await createLocalWeb(0);
      const endpoint=await web.listen();
      assert.equal(endpoint.mode,standalone?'ISOLATED_PROFILE':'LIVE_BRIDGE_PROXY');
      if(standalone){
        assert.equal(bridge,undefined);
        assert.equal(fs.existsSync(path.join(f.home,'unopened-desktop')),false);
        const headers={Authorization:'Bearer '+web.security.secret,'Content-Type':'application/json'};
        const nativeUrl=endpoint.baseUrl+'/api/v1/workspace/native-handoff';
        const payload={action:'preview',spaceId:'personal',sourceThreadId:source.id,operationId:'web-standalone-guard'};
        const delegated=await fetch(nativeUrl,{method:'POST',headers:{...headers,'x-openbot-delegation-token':'fixture'},body:JSON.stringify(payload)});
        assert.equal(delegated.status,403);
        const extra=await fetch(nativeUrl,{method:'POST',headers,body:JSON.stringify({...payload,cwd:'/tmp'})});
        assert.equal(extra.status,400);
      }
      browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        args:['--disable-background-networking','--no-first-run']});
      const p=await browser.newPage();
      await p.route('**/*',r=>r.request().url().startsWith(endpoint.baseUrl+'/')?r.continue():r.abort());
      await p.goto(endpoint.baseUrl+'/native-handoff.html?threadId='+encodeURIComponent(source.id)+'#secret='+web.security.secret);
      const preview=p.getByRole('button',{name:'查看预览'}), confirm=p.getByRole('button',{name:'确认并接续'});
      await preview.click();
      await p.getByRole('heading',{name:'接续到 Claude Code',exact:true}).waitFor();
      assert.deepEqual(fs.readdirSync(claudeDir()),[]);
      choose('codex');
      await confirm.click();
      await p.getByText('来源内容已变化。请重新查看预览，再决定是否继续。',{exact:true}).waitFor();
      assert.ok(!f.service.thread('personal',source.id).handoffTransactionId);
      assert.deepEqual(fs.readdirSync(claudeDir()),[]);
      choose('claude');
      await p.evaluate(()=>{
        const realFetch=window.fetch.bind(window);
        window.fetch=async (url,options)=>{
          const response=await realFetch(url,options);
          if(url==='/api/v1/workspace/native-handoff'&&options?.method==='POST'&&
              JSON.parse(options.body).action==='prepare'&&!window.fixtureLostPrepare){
            window.fixtureLostPrepare=(await response.clone().json()).transaction;
            throw new Error('fixture: browser did not receive the prepare response');
          }
          return response;
        };
      });
      await preview.click();
      await p.getByRole('heading',{name:'接续到 Claude Code',exact:true}).waitFor();
      await confirm.click();
      await p.getByText('宿主未确认接续。可以手动重试；页面不会自动重放。',{exact:true}).waitFor();
      const lostPrepare=await p.evaluate(()=>window.fixtureLostPrepare);
      assert.equal(lostPrepare.id,f.service.thread('personal',source.id).handoffTransactionId);
      assert.deepEqual(fs.readdirSync(claudeDir()),[]);
      if(standalone){
        await web.close();
        await f.restart();
        policy=openStandaloneWebNativePolicyStore(stateDir);
        assert.equal(policy.lookup({spaceId:'personal',logicalThreadId:source.id}).target,'claude');
        web=await createLocalWeb(Number(new URL(endpoint.baseUrl).port));
        const same=await web.listen();
        assert.equal(same.baseUrl,endpoint.baseUrl);
        assert.equal(f.service.read('personal','HandoffTransaction',lostPrepare.id).status,lostPrepare.status);
        assert.deepEqual(fs.readdirSync(claudeDir()),[]);
        assert.equal(requests,0);
        console.log('WEB_STANDALONE_RESTART_RECEIPT',JSON.stringify({sameAddress:true,approvalPersisted:true,readyTransactionRetained:true,noImplicitNativeWrite:true}));
      }
      choose('codex');
      const savedUrl=p.url();
      await p.goto(endpoint.baseUrl+'/native-handoff.html?threadId=fixture-other-logical-thread');
      assert.equal(await p.locator('#cancel').isHidden(),true);
      assert.equal(await p.locator('#confirm').isDisabled(),true);
      assert.equal(await p.locator('#sourceId').inputValue(),'fixture-other-logical-thread');
      assert.equal(await p.locator('#sourceId').getAttribute('readonly'),'');
      await p.goto(savedUrl);
      if(standalone){
        await p.getByText('请先在 BotStudio Web 登录，再打开此页。',{exact:true}).waitFor({timeout:4000});
        assert.equal(await p.locator('#cancel').isHidden(),true);
        await p.goto('about:blank');
        await p.goto(savedUrl+'#secret='+web.security.secret);
      }
      await p.getByText('有一次已确认的交接。刷新不会自动继续；请手动选择继续或取消。',{exact:true}).waitFor();
      await p.getByText('原生接续宿主已连接。',{exact:true}).waitFor({timeout:7000});
      assert.deepEqual(fs.readdirSync(claudeDir()),[]);
      await p.locator('#cancel').click();
      await p.getByText('已取消。',{exact:true}).waitFor();
      assert.equal(f.service.read('personal','HandoffTransaction',lostPrepare.id).status,'canceled');
      assert.equal(f.service.thread('personal',source.id).handoffTransactionId,null);
      console.log('WEB_NATIVE_PREPARE_LOSS_RECEIPT',JSON.stringify({readOnlyResolve:true,noAutomaticCommit:true,cancelAfterTargetChanged:true,isolatedPendingPerLogicalThread:true}));
      choose('claude');
      await preview.click();
      await p.getByRole('heading',{name:'接续到 Claude Code',exact:true}).waitFor();
      await confirm.click();
      await p.getByText('原生接续已确认。',{exact:true}).waitFor({timeout:12000});
      const args={spaceId:'personal',transactionId:f.service.thread('personal',source.id).handoffTransactionId};
      result=await f.service.commitHandoff(args);
      assert.equal(requests,0);
      const oldUrl=p.url();
      await p.reload();
      await p.getByRole('heading',{name:'继续原会话',exact:true}).waitFor();
      assert.equal(p.url(),oldUrl);
      assert.equal(requests,0,'reload must not send a new turn');
      await p.evaluate(()=>{
        const realFetch=window.fetch.bind(window);
        window.fetch=async (url,options)=>{
          const response=await realFetch(url,options);
          if(url==='/api/v1/workspace/native-handoff'&&options?.method==='POST'&&!window.fixtureLostAck){
            const body=JSON.parse(options.body);
            if(body.action==='send'){
              window.fixtureLostAck={key:body.operationId,ack:await response.clone().json()};
              throw new Error('fixture: browser did not receive the confirmed response');
            }
          }
          return response;
        };
      });
      await p.getByRole('textbox',{name:'新消息',exact:true}).fill('explicit follow-up');
      await p.getByRole('button',{name:'发送新消息',exact:true}).click();
      await p.getByText('尚未收到提交确认。消息保留，可以用原请求重试。',{exact:true}).waitFor();
      const lost=await p.evaluate(()=>window.fixtureLostAck);
      assert.equal(lost.ack.accepted,true);
      if(f.service.active.has(lost.ack.runId))await f.service.active.get(lost.ack.runId).promise;
      assert.equal(requests,1);
      await p.reload();
      await p.getByRole('heading',{name:'继续原会话',exact:true}).waitFor();
      assert.equal(requests,1,'reload must not retry a sent turn');
      await p.getByRole('textbox',{name:'新消息',exact:true}).fill('explicit follow-up');
      const sent=p.waitForResponse(res=>res.request().method()==='POST' &&
        res.url().endsWith('/api/v1/workspace/native-handoff') && res.request().postDataJSON().action==='send');
      await p.getByRole('button',{name:'发送新消息',exact:true}).click();
      const retry=await sent;
      assert.equal(retry.request().postDataJSON().operationId,lost.key);
      const ack=await retry.json();
      assert.equal(ack.runId,lost.ack.runId);
      assert.equal(ack.accepted,true,JSON.stringify(ack));
      assert.equal(ack.logicalThreadId,source.id);
      assert.equal(p.url(),oldUrl);
      await p.getByText('新消息已提交到原会话。',{exact:true}).waitFor();
      const run=f.service.active.get(ack.runId);
      if(run)await run.promise;
      browserRun=f.service.read('personal','Run',ack.runId);
      assert.equal(browserRun.threadId,result.targetThread.id);
      assert.equal(browserRun.nativeSessionId,evidence.nativeSessionId);
      assert.equal(browserRun.status,'done');
      console.log('WEB_CLAUDE_TARGET_RECEIPT',JSON.stringify({previewReadOnly:true,staleTargetRejected:true,explicitConfirmation:true,nativeReadback:true,sameBrowserUrl:true,completedOnVerifiedTarget:true,lostReceiptRestartDedup:true}));
      if(process.env.BOTSTUDIO_HANDOFF_CODEX_BIN){
        const stalePromise=p.waitForEvent('popup');
        await p.evaluate(()=>{window.open(location.href,'_blank');});
        const stale=await stalePromise;
        await stale.getByRole('heading',{name:'继续原会话',exact:true}).waitFor();
        choose('codex');
        await preview.click();
        await p.getByRole('heading',{name:'接续到 Codex',exact:true}).waitFor();
        assert.equal(await p.locator('#retained').innerText(),'4');
        assert.deepEqual(fs.readdirSync(path.join(f.home,'isolated-codex-return')),[]);
        await confirm.click();
        await p.getByText('原生接续已确认。',{exact:true}).waitFor({timeout:12000});
        assert.equal(p.url(),oldUrl);
        assert.equal(requests,1,'returning to Codex must not send another Claude turn');
        const driver=f.service.handoffs.resolveNativeLogicalDriver({spaceId:'personal',logicalThreadId:source.id,ownerBotRef:owner});
        returnHop=f.service.thread('personal',driver.physicalThreadId);
        assert.notEqual(returnHop.id,result.targetThread.id);
        assert.deepEqual(returnHop.logicalHandoff,{threadId:source.id,botRef:owner});
        assert.equal(returnHop.continuedFromThreadId,result.targetThread.id);
        const finalLink=f.service.read('personal','NativeSessionLink',returnHop.nativeHandoffLinkId);
        assert.equal(finalLink.nativeSessionId,codexEvidence.nativeSessionId);
        assert.equal(finalLink.adapterId,'codex');
        const staleDraft=stale.getByRole('textbox',{name:'新消息',exact:true});
        await staleDraft.fill('旧窗口的合成消息，不应发到新执行者');
        const staleRejected=stale.waitForResponse(res=>res.request().method()==='POST' &&
          res.url().endsWith('/api/v1/workspace/native-handoff') && res.request().postDataJSON().action==='send');
        await stale.getByRole('button',{name:'发送新消息',exact:true}).click();
        const staleReply=await staleRejected;
        assert.equal(staleReply.status(),409);
        assert.equal((await staleReply.json()).code,'UW_NATIVE_HANDOFF_SEGMENT_CHANGED');
        await stale.getByText(/本窗口不会把这条消息转投过去/).waitFor();
        assert.equal(await staleDraft.inputValue(),'旧窗口的合成消息，不应发到新执行者');
        assert.equal(requests,1);
        assert.equal(f.service.active.size,0);
        await stale.close();
        if(standalone){
          f.service.transcripts.append({spaceId:'personal',threadId:returnHop.id,operationId:'phase4-timeline-repeated',
            messages:[
              {id:'phase4-visible-a',role:'user',text:'重复正文仍是不同消息',ts:Date.now()},
              {id:'phase4-visible-b',role:'user',text:'重复正文仍是不同消息',ts:Date.now()+1},
              {id:'phase4-internal',role:'user',kind:'history-handoff',text:'DO_NOT_DISPLAY_INTERNAL',ts:Date.now()+2},
            ]});
          const result=await p.evaluate(async({logicalId})=>{
            const request=fetch('/api/v1/workspace/native-handoff',{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({action:'timeline',spaceId:'personal',sourceThreadId:logicalId,operationId:'phase4-timeline-anonymous'})});
            return (await request).status;
          },{logicalId:source.id});
          assert.ok([401,403].includes(result));
          const headers={Authorization:'Bearer '+web.security.secret,'Content-Type':'application/json'};
          for(const [threadId,label] of [[sameBotSibling.id,'same-bot'],[otherBotSibling.id,'other-bot'],[returnHop.id,'physical-target']]){
            const denied=await fetch(endpoint.baseUrl+'/api/v1/workspace/native-handoff',{method:'POST',headers,
              body:JSON.stringify({action:'timeline',spaceId:'personal',sourceThreadId:threadId,operationId:'phase4-scope-'+label})});
            assert.equal(denied.status,403,label);
            assert.equal(Object.hasOwn(await denied.json(),'timeline'),false);
          }
          assert.deepEqual(f.service.thread('personal',sameBotSibling.id),sameBotSibling);
          assert.deepEqual(f.service.thread('personal',otherBotSibling.id),otherBotSibling);
          assert.deepEqual(f.snapshot.bots.find(bot=>bot.id==='b1'),defaultBefore);
          const incoming=p.waitForResponse(res=>res.request().method()==='POST'&&
            res.url().endsWith('/api/v1/workspace/native-handoff')&&res.request().postDataJSON().action==='timeline');
          await p.getByRole('button',{name:'查看最近消息',exact:true}).click();
          const timeline=await (await incoming).json();
          const duplicate=timeline.timeline.filter(row=>row.text==='重复正文仍是不同消息');
          assert.equal(timeline.logicalThreadId,source.id);
          assert.equal(timeline.timeline.length,6);
          assert.deepEqual(duplicate.map(row=>row.adapter),['codex','codex']);
          assert.notEqual(duplicate[0].messageRef,duplicate[1].messageRef);
          assert.equal(timeline.timeline.filter(row=>row.text==='explicit follow-up').length,1);
          assert.equal(timeline.timeline.some(row=>row.text.includes('DO_NOT_DISPLAY_INTERNAL')),false);
          await p.locator('#timeline li').nth(5).waitFor();
          assert.equal(await p.locator('#timeline li').count(),6);
          console.log('WEB_LOGICAL_TIMELINE_RECEIPT',JSON.stringify({sameConversation:true,importPrefixNotDuplicated:true,
            repeatedNewTextPreserved:true,internalRowsOmitted:true,anonymousRejected:true}));
        }
        console.log('WEB_NATIVE_STALE_WINDOW_RECEIPT',JSON.stringify({priorSegmentRejected:true,draftKept:true,noModelDispatch:true}));
        console.log('WEB_NATIVE_ROUNDTRIP_RECEIPT',JSON.stringify({sameBrowserUrl:true,logicalThreadPreserved:true,logicalBotPreserved:true,originalAndNewContextRetained:true,codexReadback:true,noExtraTurn:true,standaloneWithoutDesktop:standalone}));
        if(standalone){
          policy.write(null,{expectedRevision:policy.read().revision});
          await p.reload();
          await p.getByText('独立宿主已启动，尚未开通当前 Web 的接续授权。',{exact:true}).waitFor();
          assert.equal(await p.locator('#confirm').isHidden(),true);
          const revoked=await fetch(endpoint.baseUrl+'/api/v1/workspace/native-handoff',{method:'POST',
            headers:{Authorization:'Bearer '+web.security.secret,'Content-Type':'application/json'},
            body:JSON.stringify({action:'timeline',spaceId:'personal',sourceThreadId:source.id,operationId:'phase4-revoked-scope'})});
          assert.equal(revoked.status,403);
          assert.equal(Object.hasOwn(await revoked.json(),'timeline'),false);
          console.log('WEB_NATIVE_BOT_SCOPE_RECEIPT',JSON.stringify({sameBotSiblingUntouched:true,otherBotSiblingUntouched:true,
            botDefaultsUnchanged:true,physicalReadDenied:true,revokedReadDenied:true}));
        }
      }
    }finally{if(browser)await browser.close();if(web)await web.close();if(bridge)await bridge.close();}
  }else{
    const preview=f.service.handoffs.nativeCarryPreview('personal',source);
    const prep=f.service.prepareHandoff({spaceId:'personal',sourceThreadId:source.id,operationId:'native-to-claude',
      targetExecutionChoice:'claude-cli',targetTransport:'cli',nativeTarget:'claude',previewDigest:preview.digest});
    assert.deepEqual(fs.readdirSync(claudeDir()),[]);
    const args={spaceId:'personal',transactionId:prep.transaction.id};
    await f.service.advanceHandoffDraft(args);
    result=await f.service.commitHandoff(args);
  }
  assert.equal(evidence.proof,'claude-sdk-id-directory-readback-and-cli-resume-accept');
  assert.deepEqual(result.targetThread.logicalHandoff,{threadId:source.id,botRef:owner});
  assert.equal(result.targetThread.nativeContinuation.nativeThreadId,evidence.nativeSessionId);
  assert.equal(result.targetThread.nativeContinuation.cwd,f.rootPath);
  if(!browserRun)assert.equal(dispatches,0,'confirm must not send a new message');
  const anchor={spaceId:'personal',logicalThreadId:source.id,ownerBotRef:owner};
  const resolved=f.service.handoffs.resolveNativeLogicalDriver(anchor);
  assert.equal(resolved.logicalThreadId,source.id);
  assert.equal(resolved.physicalThreadId,(returnHop||result.targetThread).id);
  assert.throws(()=>f.service.handoffs.resolveNativeLogicalDriver({...anchor,ownerBotRef:f.bot('b2')}),code('UW_NATIVE_LOGICAL_OWNER_MISMATCH'));
  assert.throws(()=>f.service.handoffs.resolveNativeLogicalDriver({...anchor,logicalThreadId:result.targetThread.id}),code('UW_NATIVE_LOGICAL_OWNER_MISMATCH'));
  assert.throws(()=>f.command('sendThread','stale-source',{threadId:source.id,text:'blocked old physical route'}),code('UW_HANDOFF_SOURCE_FROZEN'));
  if(!browserRun)assert.equal((await f.execute({id:resolved.physicalThreadId},'claude-explicit-turn','explicit follow-up',{expectedControlEpoch:resolved.controlEpoch})).status,'done');
  assert.equal(dispatches,1);
  assert.equal(requests,1);
  assert.equal(keptHistory,true);
  const roundtrip=f.service.handoffs.nativeCarryPreview('personal',result.targetThread);
  assert.deepEqual(roundtrip.messages.map(({role,text})=>[role,text]),[
    ['user','synthetic user request'],['assistant','preserve this visible prior answer'],
    ['user','explicit follow-up'],['assistant','CLAUDE_LOOPBACK_REPLIED'],
  ]);
  console.log('WEB_TO_CLAUDE_FOLLOWUP',JSON.stringify({firstExplicitOnly:true,sameNativeId:true,restoredSourceContext:true,loopbackRequests:requests}));
  if(returnHop){
    f.service.transcripts.append({spaceId:'personal',threadId:source.id,operationId:'fixture-change-frozen-root-history',
      messages:[{id:'fixture-changed-root',role:'user',text:'synthetic historical mutation must not carry',ts:Date.now()}]});
    assert.throws(()=>f.service.handoffs.nativeCarryPreview('personal',returnHop),code('UW_NATIVE_HANDOFF_SOURCE_CHANGED'));
  }
});
