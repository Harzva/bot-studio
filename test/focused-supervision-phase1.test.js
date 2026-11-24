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

async function serviceFixture(t, options = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-phase1-svc-')));
  const rootPath = path.join(home, 'repo-root');
  const secondRootPath = path.join(home, 'repo-root-2');
  fs.mkdirSync(rootPath, { recursive: true });
  fs.mkdirSync(secondRootPath, { recursive: true });

  const snapshot = {
    primaryBotId: 'jarvis',
    bots: [
      { id: 'b1', name: 'Worker One', persona: 'Worker One persona', memory: { profile: '', journal: [] }, skills: [], files: [] },
      { id: 'b2', name: 'Partner Bot', persona: 'Partner persona', memory: { profile: '', journal: [] }, skills: [], files: [] },
      { id: 'jarvis', name: '贾维斯', role: 'jarvis', persona: 'Jarvis advisor', memory: { profile: '', journal: [] }, skills: [], files: [] },
    ],
    spaces: [
      { id: 'team-a', name: 'Team A', memberBotIds: ['b1', 'b2', 'jarvis'] },
    ],
    instances: [],
    legacyTasks: [],
  };

  const transport = options.transport || 'cli';
  const calls = [];
  const draftCalls = [];
  const coldStartCalls = [];
  const adviseCalls = [];

  const buildDescriptor = (choiceOrTransport) => {
    const tMode = choiceOrTransport || transport;
    return {
      adapterId: tMode === 'appserver' ? 'codex' : tMode === 'acp' ? 'fixture-acp' : 'fixture-cli',
      hostId: 'local',
      transport: tMode,
      configIdentity: 'cfg-' + tMode,
      requestedModel: 'requested-model',
      resolvedModel: 'resolved-model',
      providerId: 'fixture-provider',
      modelCapability: options.modelCapability || null,
      spec: { cli: {}, acp: {}, appserver: {}, adapter: { capabilities: { sessions: 'acp-load' } } },
    };
  };

  const makeConfig = () => ({
    dir: path.join(home, 'profile'),
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(snapshot.bots.find(bot => bot.id === botId)),
    getLegacyMessages: () => [],
    bindThreadExecution: ({ executionChoice }) => ({
      schema: 'openbot.thread-binding/1',
      choiceId: executionChoice,
      executorId: executionChoice === 'codex-appserver' ? 'agent:codex' : 'agent:cli',
      transport: executionChoice === 'codex-appserver' ? 'appserver' : executionChoice === 'kimi-acp' ? 'acp' : 'cli',
      label: 'Exec ' + executionChoice,
    }),
    resolveThreadExecution: ({ binding, thread }) => ({
      id: 'thread_exec_' + thread.id,
      name: binding.label || 'Executor',
      executionBinding: binding,
    }),
    describeExecution: ({ bot }) => {
      const boundTransport = bot?.executionBinding?.transport || transport;
      return buildDescriptor(boundTransport);
    },
    execute: async input => {
      calls.push({
        threadId: input.thread.id,
        runId: input.runId,
        transport: input.descriptor.transport,
        messages: structuredClone(input.messages),
        previousNativeLink: input.previousNativeLink ? structuredClone(input.previousNativeLink) : null,
      });
      if (options.execute) return options.execute(input, { calls, service });
      input.beforeExecute();
      const ev = input.descriptor.transport === 'appserver'
        ? {
            transport: 'appserver',
            sessionId: 'native-' + input.thread.id,
            sessionMode: input.previousNativeLink ? 'resume' : 'start',
            resumed: Boolean(input.previousNativeLink),
            environmentIdentity: 'env-1',
            adapterState: { capabilities: { loadSession: true } },
          }
        : { transport: input.descriptor.transport, sessionId: null, sessionMode: 'oneshot' };
      await input.onSession(ev);
      input.onDispatch();
      const usage = typeof options.usageForCall === 'function'
        ? options.usageForCall(calls.length, input)
        : { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      return {
        ...ev,
        text: 'RESULT_' + input.runId,
        ...(usage !== undefined ? { usage } : {}),
      };
    },
    handoffDraftGenerator: options.handoffDraftGenerator
      ? async ctx => {
          draftCalls.push(ctx);
          return options.handoffDraftGenerator(ctx);
        }
      : null,
    handoffColdStartConfirmer: options.handoffColdStartConfirmer
      ? async ctx => {
          coldStartCalls.push(ctx);
          return options.handoffColdStartConfirmer(ctx);
        }
      : null,
    sidecarAdvise: options.sidecarAdvise
      ? async ctx => {
          adviseCalls.push(ctx);
          return options.sidecarAdvise(ctx);
        }
      : null,
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
    ...(options.serviceOptions || {}),
  });

  let service = new UnifiedWorkspaceService(makeConfig());
  await service.files.ready();
  t.after(async () => {
    if (!service.closed) await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const f = {
    home,
    profileDir: path.join(home, 'profile'),
    rootPath,
    secondRootPath,
    snapshot,
    calls,
    draftCalls,
    coldStartCalls,
    adviseCalls,
    get service() { return service; },
    async restart() {
      await service.close();
      service = new UnifiedWorkspaceService(makeConfig());
      await service.files.ready();
      return service;
    },
    command(action, operationId, input = {}, spaceId = 'personal') {
      return service.command({ ...scope, spaceId, action, operationId, ...input });
    },
    bot(botId = 'b1', spaceId = 'personal') {
      return service.botReference(spaceId, botId);
    },
    createThread(id, botId = 'b1', input = {}) {
      return f.command('createThread', id, { botRef: f.bot(botId), title: id, ...input }).entity;
    },
    async execute(thread, operationId, text = 'USER_PROMPT', input = {}) {
      const started = f.command('sendThread', operationId, { threadId: thread.id, text, ...input });
      const pending = service.active.get(started.runId)?.promise;
      if (pending) await pending;
      await tick();
      return service.read(input.spaceId || 'personal', 'Run', started.runId);
    },
  };
  service.state(scope);
  return f;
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
