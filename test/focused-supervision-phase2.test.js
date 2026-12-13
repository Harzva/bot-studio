'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { SessionHandoffService } = require('../src/session-handoff-service');
const { BotCreationService } = require('../src/bot-creation-service');
const { createProjectCollaborationHost } = require('../src/project-collaboration-host');
const { createProjectWatchDesktop } = require('../src/project-watch-desktop');
const {
  SCENARIO_ID,
  L1_SUPERVISION_ACTIONS,
  SUPERVISOR_BOT_SCENARIO,
  getSupervisorBotScenarioPreset,
  buildSupervisorBotCreateRequest,
  buildPersonalProjectWatchDefaults,
} = require('../src/supervisor-bot-scenario');
const {
  WorktreeLifecycleService,
  SUPERVISION_ACTIONS,
  LEASE_STATUSES,
  AUTONOMY_LEVEL,
  evaluateSupervisionActionPolicy,
  assertL1Confirmation,
  sanitizeTaskSegment,
} = require('../src/worktree-lifecycle-service');

const scope = { spaceId: 'personal', scopeRevision: 1 };
const code = expected => error => error?.code === expected;

function listJsonFiles(rootDir) {
  const found = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'worktrees') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) found.push(path.relative(rootDir, full));
    }
  };
  walk(rootDir);
  return found.sort();
}

function createTempGitRepo(t, prefix = 'openbot-phase2-git-') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const repoPath = path.join(base, 'repo');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'app.js'), 'exports.value = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoPath, 'test', 'existing.test.js'), 'const assert = require("node:assert/strict");\nassert.equal(require("../src/app").value, 1);\n', 'utf8');

  const git = (...args) => execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.name', 'Test Owner');
  git('config', 'user.email', 'owner@example.invalid');
  git('add', '.');
  git('commit', '-m', 'initial commit');

  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  return {
    base,
    repoPath,
    git,
    commonDir: fs.realpathSync(path.join(repoPath, '.git')),
    headCommit: git('rev-parse', 'HEAD'),
  };
}

function createFakeCodexAppServer(t, baseDir, { scriptMode = 'edit-success' } = {}) {
  const codexHome = path.join(baseDir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const serverJs = path.join(baseDir, 'fake-codex-server.cjs');
  const binSh = path.join(baseDir, 'fake-codex-bin');

  fs.writeFileSync(serverJs, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const mode = process.env.FAKE_L1_MODE || ${JSON.stringify(scriptMode)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let attachedCwd = process.cwd();
let threadId = 'codex_thread_' + mode;
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ id: req.id, result: { userAgent: 'codex-cli/0.163.0' } });
    return;
  }
  if (req.method === 'thread/start') {
    attachedCwd = req.params?.cwd || process.cwd();
    threadId = 'codex_thread_' + Date.now();
    send({
      id: req.id,
      result: {
        thread: { id: threadId, cwd: attachedCwd },
        cwd: attachedCwd,
        model: 'verified-model',
        modelProvider: 'openai',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', networkAccess: false },
      },
    });
    return;
  }
  if (req.method === 'turn/start') {
    const turnId = 'turn_' + Date.now();
    if (mode === 'crash-unknown') {
      fs.writeFileSync(path.join(attachedCwd, 'src', 'partial-crash.js'), 'exports.partial = true;\\n', 'utf8');
      send({ id: req.id, result: { turn: { id: turnId, status: 'inProgress' } } });
      setTimeout(() => process.exit(1), 20);
      return;
    }
    const targetFile = path.join(attachedCwd, 'src', 'app.js');
    fs.writeFileSync(targetFile, 'exports.value = 42;\\nexports.fromCodex = true;\\n', 'utf8');
    send({ id: req.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: 'Updated src/app.js in isolated worktree.' } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' }, usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } } });
    }, 20);
    return;
  }
  if (req.method === 'turn/interrupt') {
    send({ id: req.id, result: {} });
    return;
  }
  if (req.id != null) {
    send({ id: req.id, result: {} });
  }
});
`, 'utf8');

  fs.writeFileSync(binSh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)} "$@"\n`, 'utf8');
  fs.chmodSync(binSh, 0o755);

  t.after(() => {
    try { fs.rmSync(codexHome, { recursive: true, force: true }); } catch (_) {}
  });

  return { bin: binSh, codexHome };
}

async function createPhase2WorkspaceFixture(t, repoPath, {
  registeredChecks = [],
  fakeCodexMode = 'edit-success',
  reviewerInvoke = null,
  timerMs = 20,
} = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-phase2-ws-')));
  const profileDir = path.join(home, 'profile');
  const worktreeRoot = path.join(home, 'worktrees');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(worktreeRoot, { recursive: true });

  let service = null;
  let desktop = null;
  let facade = null;
  let org = null;

  t.after(async () => {
    try { await desktop?.drain?.(); } catch (_) {}
    try { await facade?.close?.(); } catch (_) {}
    try { if (service && !service.closed) await service.close(); } catch (_) {}
    try { await org?.close?.(); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });

  const bots = [
    { id: 'supervisor-bot', name: '项目监督官', persona: '监督个人与项目进展', role: 'normal', memory: { profile: '', journal: [] }, skills: ['git-worktree'], files: [], model: 'fixture-model', providerId: 'fixture-provider', messages: [] },
    { id: 'worker-bot', name: '编码伙伴', persona: '执行隔离代码修改', role: 'normal', memory: { profile: '', journal: [] }, skills: ['codex'], files: [], model: 'fixture-model', providerId: 'fixture-provider', messages: [] },
    { id: 'jarvis', name: '贾维斯', persona: '独立交付审阅', role: 'jarvis', memory: { profile: '', journal: [] }, skills: [], files: [], model: 'fixture-model', providerId: 'fixture-provider', messages: [] },
  ];
  const state = {
    bots,
    modelProvider: 'fixture-provider',
    model: 'fixture-model',
    providers: { 'fixture-provider': { apiKey: 'sk-test-only', model: 'fixture-model', baseUrl: 'http://127.0.0.1:9/v1' } },
  };
  const fakeCodex = createFakeCodexAppServer(t, home, { scriptMode: fakeCodexMode });

  org = await openOrgWorkspaceService({
    home: path.join(home, 'org'),
    getBots: () => bots,
    getPrimaryBotId: () => 'jarvis',
    runText: async () => { throw new Error('unexpected org text'); },
  });

  const makeService = () => new UnifiedWorkspaceService({
    dir: profileDir,
    startupSpaceIds: ['personal'],
    getSnapshot: () => ({ bots: structuredClone(bots), spaces: [], instances: [], legacyTasks: [] }),
    getBot: ({ botId }) => structuredClone(bots.find(b => b.id === botId)),
    getLegacyMessages: () => [],
    describeExecution: () => ({
      adapterId: 'codex',
      hostId: 'local',
      transport: 'appserver',
      configIdentity: 'codex-fixture',
      requestedModel: 'fixture-model',
      resolvedModel: 'fixture-model',
      providerId: 'fixture-provider',
      spec: { appserver: {} },
    }),
    execute: async () => { throw new Error('expected codex-workspace-executor path'); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 },
  });

  service = makeService();
  await service.files.ready();
  service.state(scope);

  const project = service.command({
    ...scope,
    action: 'createProject',
    operationId: 'p2_proj_' + Date.now(),
    name: 'Focused Supervision Repo',
  }).entity;
  const root = service.bindRoot({
    ...scope,
    projectId: project.id,
    operationId: 'p2_root_' + Date.now(),
  }, repoPath).entity;
  for (const bot of bots) {
    service.command({
      ...scope,
      action: 'relate',
      operationId: 'p2_bot_proj_' + bot.id,
      subjectRef: service.botReference('personal', bot.id),
      predicate: bot.id === 'supervisor-bot' ? 'bot_owns_project' : 'bot_participates_project',
      objectRef: { type: 'Project', id: project.id },
    });
  }

  facade = createProjectCollaborationHost({
    getWorkspace: async () => service,
    getTeamAsync: async () => null,
    assertOpen: () => {},
  });

  const notifications = [];
  const reviewerCalls = [];
  desktop = createProjectWatchDesktop({
    getWorkspace: async () => service,
    getOrg: async () => org,
    getProjectCollaboration: () => facade,
    getTeamAsync: () => null,
    getState: () => state,
    getApi: () => ({ apiKey: 'fixture-api-key', model: 'fixture-model' }),
    assertOpen: () => {},
    notify: (watch, event) => notifications.push({ watch, event }),
    timerMs,
    allowPersonalWatch: true,
    worktreeRoot,
    registeredChecks,
    resolveCodexOptions: () => ({
      bin: fakeCodex.bin,
      env: { ...process.env, CODEX_HOME: fakeCodex.codexHome, FAKE_L1_MODE: fakeCodexMode },
      timeoutMs: 8000,
    }),
    getReviewer: () => ({ id: 'jarvis', identity: 'jarvis-reviewer-v1' }),
    invokeReviewer: reviewerInvoke || (async (_saved, messages) => {
      const payload = JSON.parse(messages[1].content);
      reviewerCalls.push(payload);
      return {
        finishReason: 'stop',
        tool_calls: [],
        text: JSON.stringify({
          decision: 'pass',
          reason: '独立审阅核验隔离分支与预登记检查通过。',
          quotes: [{ criterion: 0, quote: '独立验证结果：PASS' }],
        }),
      };
    }),
  });

  return {
    home,
    profileDir,
    worktreeRoot,
    bots,
    state,
    fakeCodex,
    org,
    facade,
    project,
    root,
    notifications,
    reviewerCalls,
    get service() { return service; },
    get desktop() { return desktop; },
    createTask(goal = '在隔离 worktree 修改 app.js', criteria = '通过预登记测试并由人工 L1 确认', ownerBotId = 'supervisor-bot') {
      return service.command({
        ...scope,
        action: 'createTask',
        operationId: 'p2_task_' + Math.random().toString(16).slice(2),
        primaryProjectId: project.id,
        goal,
        acceptanceCriteria: criteria,
        ownerBotRef: service.botReference('personal', ownerBotId),
      }).entity;
    },
    async restart({ newFakeMode = fakeCodexMode, newReviewerInvoke = reviewerInvoke } = {}) {
      await desktop.drain();
      await service.close();
      service = makeService();
      await service.files.ready();
      service.state(scope);
      desktop = createProjectWatchDesktop({
        getWorkspace: async () => service,
        getOrg: async () => org,
        getProjectCollaboration: () => facade,
        getTeamAsync: () => null,
        getState: () => state,
        getApi: () => ({ apiKey: 'fixture-api-key', model: 'fixture-model' }),
        assertOpen: () => {},
        notify: (watch, event) => notifications.push({ watch, event }),
        timerMs,
        allowPersonalWatch: true,
        worktreeRoot,
        registeredChecks,
        resolveCodexOptions: () => ({
          bin: fakeCodex.bin,
          env: { ...process.env, CODEX_HOME: fakeCodex.codexHome, FAKE_L1_MODE: newFakeMode },
          timeoutMs: 8000,
        }),
        getReviewer: () => ({ id: 'jarvis', identity: 'jarvis-reviewer-v1' }),
        invokeReviewer: newReviewerInvoke || reviewerInvoke,
      });
      const restoreResult = await desktop.restore();
      return { service, desktop, restoreResult };
    },
  };
}

async function waitUntil(predicate, timeoutMs = 8000, message = 'Timed out') {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(20);
  }
}

test('supervisor bot scenario preset uses non-privileged normal Bot, L1 watch defaults, and zero DSH terms', async t => {
  const preset = getSupervisorBotScenarioPreset();
  assert.equal(preset.id, SCENARIO_ID);
  assert.equal(preset.roleKind, 'normal-bot');
  assert.equal(preset.privilegedHost, false);
  assert.equal(preset.hostPrivileges.supervisionEnabled, false);
  assert.equal(preset.hostPrivileges.toolsEnabled, false);
  assert.equal(preset.autonomyLevel, 'L1');
  assert.equal(preset.projectWatchConfig.mode, 'observe');
  assert.equal(preset.projectWatchConfig.executionSlot, 'personal_l1');
  assert.deepEqual(preset.projectWatchConfig.actionPolicy.actions, L1_SUPERVISION_ACTIONS);

  const rawJson = JSON.stringify(SUPERVISOR_BOT_SCENARIO);
  for (const forbiddenTerm of ['Mentor', 'Faculty', 'Matrix', 'Takeover']) {
    assert.equal(rawJson.includes(forbiddenTerm), false, `Forbidden DSH term leaked: ${forbiddenTerm}`);
  }

  const req = buildSupervisorBotCreateRequest({ name: '我的监督官' });
  assert.equal(Object.hasOwn(req, 'supervisionEnabled'), false);
  assert.ok(req.blueprintSource.skills.includes('project-watch-l1'));
  assert.throws(
    () => buildSupervisorBotCreateRequest({ supervisionEnabled: true }),
    code('SCENARIO_PRIVILEGE_FORBIDDEN')
  );

  let storeState = { bots: [], primaryBotId: null };
  const creator = new BotCreationService({
    getState: () => storeState,
    commitState: next => {
      storeState = next;
      return { ok: true };
    },
    ensureSpace: () => {},
    executorCatalog: {
      list: async () => [],
      preflight: async () => ({ id: 'dsh', transport: 'direct', model: 'auto', harness: 'dsh', codexHomeMode: 'default' }),
    },
  });
  const created = await creator.create(req);
  const createdBot = created.state.bots.find(b => b.id === created.botId);
  assert.ok(createdBot);
  assert.notEqual(createdBot.role, 'jarvis');
  assert.equal(createdBot.supervisionEnabled, false);
  assert.equal(createdBot.toolsEnabled, false);
  assert.equal(createdBot.containerEnabled, false);
  assert.ok(Array.isArray(createdBot.blueprintSource?.skills) && createdBot.blueprintSource.skills.includes('project-watch-l1'));

  const watchDefaults = buildPersonalProjectWatchDefaults({ projectId: 'proj_1', supervisorBotId: createdBot.id });
  assert.equal(watchDefaults.spaceId, 'personal');
  assert.equal(watchDefaults.executionSlot, 'personal_l1');
  assert.equal(watchDefaults.autonomyLevel, 'L1');
  assert.equal(watchDefaults.mode, 'observe');

  assert.throws(
    () => buildPersonalProjectWatchDefaults({ autonomyLevel: 'L2', projectId: 'proj_1', supervisorBotId: createdBot.id }),
    code('SCENARIO_L2_FORBIDDEN')
  );
});

test('WorktreeLifecycleService serializes git worktree creation, survives crash recovery into quarantined, and preserves scene', async t => {
  const repo = createTempGitRepo(t);
  const f = await createPhase2WorkspaceFixture(t, repo.repoPath);
  const task1 = f.createTask('Task Alpha');
  const task2 = f.createTask('Task Beta');

  const lifecycle = new WorktreeLifecycleService({
    workspace: f.service,
    repository: f.service.repository,
    worktreeRoot: f.worktreeRoot,
    worktreeLockRegistry: f.service.worktreeLockRegistry,
  });
  t.after(() => lifecycle.close());

  const [created1, created2] = await Promise.all([
    lifecycle.createWorktreeLease({
      spaceId: 'personal',
      projectId: f.project.id,
      taskId: task1.id,
      runId: 'run_alpha',
      botRef: f.service.botReference('personal', 'worker-bot'),
      repoPath: repo.repoPath,
      operationId: 'op_alpha',
    }),
    lifecycle.createWorktreeLease({
      spaceId: 'personal',
      projectId: f.project.id,
      taskId: task2.id,
      runId: 'run_beta',
      botRef: f.service.botReference('personal', 'worker-bot'),
      repoPath: repo.repoPath,
      operationId: 'op_beta',
    }),
  ]);

  assert.equal(created1.lease.status, 'active');
  assert.equal(created2.lease.status, 'active');
  assert.equal(created1.lease.autonomyLevel, 'L1');
  assert.ok(created1.lease.branch.startsWith(`bot/${sanitizeTaskSegment(task1.id)}/`));
  assert.ok(created2.lease.branch.startsWith(`bot/${sanitizeTaskSegment(task2.id)}/`));
  assert.notEqual(created1.lease.worktreePath, created2.lease.worktreePath);
  assert.equal(fs.existsSync(created1.lease.worktreePath), true);
  assert.equal(fs.existsSync(created2.lease.worktreePath), true);

  // Overlapping worktree checkout must be refused by WorktreeLockRegistry + persisted lease check.
  assert.throws(
    () => f.service.worktreeLockRegistry.acquire({ cwd: created2.lease.worktreePath, ownerId: 'rogue-task' }),
    code('UW_WORKTREE_BUSY')
  );

  // Settle task1 cleanly; leave task2 'active' to simulate crash before settlement.
  const settled1 = lifecycle.settleLease({
    spaceId: 'personal',
    leaseId: created1.lease.id,
    expectedRevision: created1.lease.revision,
    operationId: 'op_settle_alpha',
  });
  assert.equal(settled1.status, 'settled');
  assert.ok(settled1.settledAt);

  // Simulate process crash: close lifecycle & workspace without settling task2, then restart fresh.
  lifecycle.close();
  await f.desktop.drain();
  await f.service.close();

  const restarted = await f.restart();
  assert.equal(restarted.restoreResult.recoveredWorktrees.quarantined.length, 1);
  assert.equal(restarted.restoreResult.recoveredWorktrees.quarantined[0].id, created2.lease.id);
  const recovered = await restarted.desktop.recoverWorktrees();
  assert.equal(recovered.quarantined.length, 0);
  assert.equal(recovered.alreadyQuarantined.length, 1);
  assert.equal(recovered.alreadyQuarantined[0].id, created2.lease.id);
  assert.equal(recovered.alreadyQuarantined[0].status, 'quarantined');
  assert.equal(recovered.alreadyQuarantined[0].outcomeUnknownReason, 'interrupted_before_settlement');
  assert.equal(recovered.preservedSettled.length, 1);
  assert.equal(recovered.preservedSettled[0].id, created1.lease.id);

  // Quarantined worktree and branch MUST remain intact on disk (never auto-deleted or retried!).
  assert.equal(fs.existsSync(created2.lease.worktreePath), true);
  const branchesAfterCrash = repo.git('branch', '--list', 'bot/*');
  assert.ok(branchesAfterCrash.includes(created2.lease.branch));

  // New WorktreeLifecycleService after restart still refuses duplicate execution of quarantined task.
  const lifecycle2 = new WorktreeLifecycleService({
    workspace: restarted.service,
    repository: restarted.service.repository,
    worktreeRoot: f.worktreeRoot,
    worktreeLockRegistry: restarted.service.worktreeLockRegistry,
  });
  t.after(() => lifecycle2.close());

  await assert.rejects(
    () => lifecycle2.createWorktreeLease({
      spaceId: 'personal',
      projectId: f.project.id,
      taskId: task2.id,
      runId: 'run_beta_retry',
      botRef: restarted.service.botReference('personal', 'worker-bot'),
      repoPath: repo.repoPath,
    }),
    code('WT_TASK_BLOCKED_BY_LEASE')
  );

  assert.throws(
    () => lifecycle2.settleLease({ spaceId: 'personal', leaseId: created2.lease.id }),
    code('WT_LEASE_QUARANTINED')
  );
  await assert.rejects(
    () => lifecycle2.acceptLease({ spaceId: 'personal', leaseId: created2.lease.id, action: 'continue_local', humanConfirmed: true }),
    code('WT_LEASE_QUARANTINED')
  );

  // Only explicit human discard releases quarantined lease and removes branch/worktree.
  const discarded = await lifecycle2.discardLease({
    spaceId: 'personal',
    leaseId: created2.lease.id,
    humanConfirmed: true,
    requestedAutonomyLevel: 'L1',
    reason: 'owner_inspected_and_discarded',
  });
  assert.equal(discarded.lease.status, 'released');
  assert.equal(discarded.lease.resolutionReason, 'owner_inspected_and_discarded');
  assert.equal(fs.existsSync(created2.lease.worktreePath), false);
});

test('WorktreeLifecycleService Verifier uses shell:false, tracks diff & touchedExistingTests, and all 6 actions require L1 human confirmation', async t => {
  const repo = createTempGitRepo(t);
  const f = await createPhase2WorkspaceFixture(t, repo.repoPath);
  const task = f.createTask('Verify & Policy');

  const checkScriptPass = path.join(f.home, 'check-pass.js');
  const checkScriptFail = path.join(f.home, 'check-fail.js');
  fs.writeFileSync(checkScriptPass, 'console.log("CHECK_PASS secret=sk-proj-1234567890abcdef1234"); process.exit(0);\n', 'utf8');
  fs.writeFileSync(checkScriptFail, 'console.error("CHECK_FAIL detail"); process.exit(2);\n', 'utf8');

  const lifecycle = new WorktreeLifecycleService({
    workspace: f.service,
    repository: f.service.repository,
    worktreeRoot: f.worktreeRoot,
    worktreeLockRegistry: f.service.worktreeLockRegistry,
    registeredChecks: [
      { id: 'unit', label: 'Unit Check', command: process.execPath, args: [checkScriptPass], required: true },
      { id: 'failing', label: 'Failing Check', command: process.execPath, args: [checkScriptFail], required: true },
    ],
  });
  t.after(() => lifecycle.close());

  assert.deepEqual(LEASE_STATUSES, ['active', 'settled', 'quarantined', 'released']);
  assert.equal(AUTONOMY_LEVEL, 'L1');
  assert.equal(SUPERVISION_ACTIONS.length, 6);

  // Create thread so we can also test Phase 1 controlEpoch binding & bumping.
  const thread = f.service.command({
    ...scope,
    action: 'createThread',
    operationId: 'p2_epoch_thread',
    botRef: f.service.botReference('personal', 'worker-bot'),
    title: 'Epoch Bound Thread',
    primaryTaskId: task.id,
  }).entity;

  const { lease } = await lifecycle.createWorktreeLease({
    spaceId: 'personal',
    projectId: f.project.id,
    taskId: task.id,
    runId: 'run_policy',
    botRef: f.service.botReference('personal', 'worker-bot'),
    repoPath: repo.repoPath,
    threadId: thread.id,
    controlEpoch: 0,
  });

  // Unregistered shell command must fail.
  await assert.rejects(
    () => lifecycle.verifyWorktree({ spaceId: 'personal', leaseId: lease.id, checkIds: ['rm -rf /'] }),
    code('WT_VERIFIER_UNREGISTERED_COMMAND')
  );

  // Edit only src/app.js -> touchedExistingTests MUST be false.
  fs.writeFileSync(path.join(lease.worktreePath, 'src', 'app.js'), 'exports.value = 99;\nexports.extra = 1;\n', 'utf8');
  const receiptClean = await lifecycle.verifyWorktree({
    spaceId: 'personal',
    leaseId: lease.id,
    checkIds: ['unit'],
  });
  assert.equal(receiptClean.ok, true);
  assert.equal(receiptClean.exitCode, 0);
  assert.equal(receiptClean.touchedExistingTests, false);
  assert.deepEqual(receiptClean.touchedExistingTestFiles, []);
  assert.ok(receiptClean.diffStats.filesChanged >= 1);
  assert.ok(receiptClean.diffStats.insertions >= 1);
  assert.doesNotMatch(receiptClean.logSummary, /sk-proj-1234567890abcdef/);
  assert.equal(receiptClean.l2AllowlistSeam.autonomyLevel, 'L1');
  assert.equal(receiptClean.l2AllowlistSeam.autoAdvanceAllowed, false);
  assert.equal(receiptClean.l2AllowlistSeam.eligibleIfL2Enabled, true);

  // Now touch existing test file -> touchedExistingTests MUST flip to true!
  fs.appendFileSync(path.join(lease.worktreePath, 'test', 'existing.test.js'), '// modified existing test\n', 'utf8');
  const receiptTouchedTest = await lifecycle.verifyWorktree({
    spaceId: 'personal',
    leaseId: lease.id,
    checkIds: ['unit'],
  });
  assert.equal(receiptTouchedTest.ok, true);
  assert.equal(receiptTouchedTest.touchedExistingTests, true);
  assert.deepEqual(receiptTouchedTest.touchedExistingTestFiles, ['test/existing.test.js']);
  assert.equal(receiptTouchedTest.l2AllowlistSeam.autoAdvanceAllowed, false);
  assert.equal(receiptTouchedTest.l2AllowlistSeam.eligibleIfL2Enabled, false);

  // Failing check captures non-zero exit code and blocks check-required action.
  const receiptFail = await lifecycle.verifyWorktree({
    spaceId: 'personal',
    leaseId: lease.id,
    checkIds: ['failing'],
  });
  assert.equal(receiptFail.ok, false);
  assert.equal(receiptFail.exitCode, 2);
  assert.throws(
    () => assertL1Confirmation('commit_bot_branch', { humanConfirmed: true, lease, verifierReceipt: receiptFail }),
    code('WT_VERIFICATION_REQUIRED')
  );

  // ALL 6 supervision actions enforce L1 human confirmation and reject L2.
  for (const action of SUPERVISION_ACTIONS) {
    const policy = evaluateSupervisionActionPolicy(action, { requestedAutonomyLevel: 'L1', humanConfirmed: false });
    assert.equal(policy.autonomyLevel, 'L1');
    assert.equal(policy.autoAdvanceAllowed, false);
    assert.equal(policy.requiresHumanConfirmation, true);
    assert.throws(
      () => assertL1Confirmation(action, { humanConfirmed: false, lease, verifierReceipt: receiptClean }),
      code('WT_HUMAN_CONFIRMATION_REQUIRED')
    );
    assert.throws(
      () => assertL1Confirmation(action, { humanConfirmed: true, requestedAutonomyLevel: 'L2', lease, verifierReceipt: receiptClean }),
      code('WT_L2_DISABLED')
    );
  }

  // ControlEpoch integration with Phase 1 SessionHandoffService: bump epoch -> old epoch lease rejects settle/accept!
  const settledLease = lifecycle.settleLease({
    spaceId: 'personal',
    leaseId: lease.id,
    threadId: thread.id,
    expectedControlEpoch: 0,
    verifierReceipt: receiptClean,
  });
  const handoff = new SessionHandoffService({ service: f.service });
  handoff.bumpControlEpoch({
    spaceId: 'personal',
    threadId: thread.id,
    operationId: 'op_bump_epoch_1',
    expectedEpoch: 0,
    reason: 'test-epoch-fence',
  });
  await assert.rejects(
    () => lifecycle.acceptLease({
      spaceId: 'personal',
      leaseId: settledLease.id,
      action: 'continue_local',
      humanConfirmed: true,
      threadId: thread.id,
    }),
    code('UW_STALE_CONTROL_EPOCH')
  );

  // Human cleanup still works on discarded old-epoch lease when expectedControlEpoch omitted.
  const cleaned = await lifecycle.discardLease({
    spaceId: 'personal',
    leaseId: settledLease.id,
    humanConfirmed: true,
  });
  assert.equal(cleaned.lease.status, 'released');
});

test('personal space ProjectWatch unlocks personal_l1 -> Codex App Server -> Verifier -> independent Jarvis Review -> awaiting_review -> L1 human accept', async t => {
  const repo = createTempGitRepo(t);
  const checkScript = path.join(repo.base, 'verify-app.js');
  fs.writeFileSync(checkScript, 'const path = require("node:path"); const app = require(path.join(process.cwd(), "src", "app")); if (app.value !== 42) process.exit(3); console.log("APP_VERIFIED=42");\n', 'utf8');

  const f = await createPhase2WorkspaceFixture(t, repo.repoPath, {
    fakeCodexMode: 'edit-success',
    registeredChecks: [
      { id: 'app-check', label: 'App Value Check', command: process.execPath, args: [checkScript], required: true },
    ],
  });

  // Legacy desktop WITHOUT allowPersonalWatch / executionSlot opt-in must retain TA_SPACE_REQUIRED guard!
  const legacyDesktop = createProjectWatchDesktop({
    getWorkspace: async () => f.service,
    getOrg: async () => f.org,
    getProjectCollaboration: () => f.facade,
    getTeamAsync: () => null,
    getState: () => f.state,
    getApi: () => ({ apiKey: 'fixture-api-key', model: 'fixture-model' }),
    assertOpen: () => {},
  });
  t.after(async () => { await legacyDesktop.drain(); });
  await f.facade.enable(true);
  const legacyState = await legacyDesktop.state({ spaceId: 'personal', scopeRevision: 0, projectId: f.project.id });
  assert.equal(legacyState.unavailableReason, '持续关注（Supervisor Watch）仅在团队空间可用。');

  // Opted-in personal watch options and L2 rejection.
  const personalState = await f.desktop.state({ spaceId: 'personal', scopeRevision: 0, projectId: f.project.id });
  assert.equal(personalState.unavailableReason, undefined);
  assert.ok(personalState.bots.some(b => (b.botId || b.id) === 'supervisor-bot'));

  const task = f.createTask('通过 Codex 修改 src/app.js 返回 42', '独立验证结果：PASS');

  await assert.rejects(
    () => f.desktop.command({
      action: 'create',
      spaceId: 'personal',
      scopeRevision: 0,
      projectId: f.project.id,
      supervisorBotId: 'supervisor-bot',
      workerBotId: 'worker-bot',
      objective: '个人工程 L1 编码跟进',
      criteria: '独立验证通过并停在人工验收',
      mode: 'advance',
      executionSlot: 'personal_l1',
      autonomyLevel: 'L2',
      taskIds: [task.id],
    }),
    code('PW_L2_FORBIDDEN')
  );

  // Create personal ProjectWatch in L1 advance mode targeting personal_l1 slot.
  const createdWatch = await f.desktop.command({
    action: 'create',
    spaceId: 'personal',
    scopeRevision: 0,
    projectId: f.project.id,
    supervisorBotId: 'supervisor-bot',
    workerBotId: 'worker-bot',
    objective: '个人工程 L1 编码跟进',
    criteria: '通过 app-check 并由人工 L1 确认',
    mode: 'advance',
    executionSlot: 'personal_l1',
    autonomyLevel: 'L1',
    taskIds: [task.id],
    intervalMs: 25,
    stalledAfterMs: 120000,
    expiresAt: Date.now() + 60000,
  });
  assert.equal(createdWatch.spaceId, 'personal');
  assert.equal(createdWatch.executionSlot, 'personal_l1');
  assert.equal(createdWatch.autonomyLevel, 'L1');
  assert.equal(createdWatch.status, 'active');

  // Wait for watch loop -> Codex App Server -> Verifier -> independent Jarvis Review -> awaiting_review!
  await waitUntil(() => {
    const tFresh = f.service.read('personal', 'WorkTask', task.id);
    const wFresh = f.service.repository.getEntity({ spaceId: 'personal', ref: { type: 'ProjectWatch', id: createdWatch.id } });
    return tFresh.status === 'awaiting_review' && wFresh.status === 'needs_user';
  }, 8000, 'Expected personal L1 pipeline + watch to pause at awaiting_review / needs_user');

  // Main repo working tree MUST stay untouched!
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(repo.repoPath, 'src', 'app.js'), 'utf8'), 'exports.value = 1;\n');

  const statusSnapshot = await f.desktop.personalL1Status({ spaceId: 'personal', projectId: f.project.id, taskId: task.id });
  assert.equal(statusSnapshot.autonomyLevel, 'L1');
  assert.equal(statusSnapshot.autoAdvanceAllowed, false);
  assert.equal(statusSnapshot.deliveries.length, 1);

  const delivery = statusSnapshot.deliveries[0];
  assert.equal(delivery.task.status, 'awaiting_review');
  assert.equal(delivery.lease.status, 'settled');
  assert.equal(delivery.lease.autonomyLevel, 'L1');
  assert.equal(delivery.run.worktreeLeaseId, delivery.lease.id);
  assert.ok(delivery.run.executionScope?.nativeSessionId, 'Codex App Server sessionId persisted on Run');
  assert.equal(delivery.run.executionScope.worktreePath, delivery.lease.worktreePath);
  assert.equal(delivery.verifierReceipt.ok, true);
  assert.equal(delivery.verifierReceipt.checksCount, 1);
  assert.equal(delivery.verifierReceipt.exitCode, 0);
  assert.equal(delivery.verifierReceipt.touchedExistingTests, false);
  assert.equal(delivery.reviewerReceipt.status, 'pass');
  assert.equal(delivery.reviewerReceipt.reviewerId, 'jarvis');
  assert.equal(f.reviewerCalls.length, 1);

  // Confirm ZERO new standalone JSON state files were created (only built-in transcripts store + workspace.db).
  assert.deepEqual(listJsonFiles(f.profileDir).filter(file => !file.startsWith('transcripts/')), []);

  // Human L1 accept with commit_bot_branch -> commits isolated branch, cleans worktree dir, completes WorkTask!
  await assert.rejects(
    () => f.desktop.personalL1Accept({
      spaceId: 'personal',
      projectId: f.project.id,
      leaseId: delivery.lease.id,
      action: 'commit_bot_branch',
      humanConfirmed: false,
    }),
    code('WT_HUMAN_CONFIRMATION_REQUIRED')
  );

  // The project host does not implement Git merge. Never acknowledge one or
  // complete the task/clean the worktree just because L1 approval was given.
  await assert.rejects(
    () => f.desktop.personalL1Accept({
      spaceId: 'personal',
      projectId: f.project.id,
      leaseId: delivery.lease.id,
      action: 'merge',
      humanConfirmed: true,
      expectedRevision: delivery.lease.revision,
      expectedControlEpoch: delivery.lease.controlEpoch,
      cleanupWorktree: true,
    }),
    code('WT_MERGE_NOT_IMPLEMENTED')
  );
  assert.equal(repo.git('rev-parse', 'HEAD'), repo.headCommit);
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.equal(f.service.read('personal', 'WorkTask', task.id).status, 'awaiting_review');
  const afterRejectedMerge = await f.desktop.personalL1Status({ spaceId: 'personal', projectId: f.project.id, taskId: task.id });
  assert.equal(afterRejectedMerge.deliveries[0].lease.revision, delivery.lease.revision);
  assert.equal(fs.readFileSync(path.join(delivery.lease.worktreePath, 'src', 'app.js'), 'utf8').includes('exports.value = 42'), true);

  const accepted = await f.desktop.personalL1Accept({
    spaceId: 'personal',
    projectId: f.project.id,
    leaseId: delivery.lease.id,
    action: 'commit_bot_branch',
    humanConfirmed: true,
    requestedAutonomyLevel: 'L1',
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.task.status, 'completed');
  assert.equal(accepted.lease.status, 'released');
  assert.ok(accepted.commitSha);
  assert.notEqual(accepted.commitSha, repo.headCommit);
  assert.equal(fs.existsSync(delivery.lease.worktreePath), false);

  const committedContent = repo.git('show', `${delivery.lease.branch}:src/app.js`);
  assert.ok(committedContent.includes('exports.value = 42'));

  // Wait for watch tick to resolve Review decision and complete watch cleanly.
  await waitUntil(() => {
    const wFresh = f.service.repository.getEntity({ spaceId: 'personal', ref: { type: 'ProjectWatch', id: createdWatch.id } });
    return wFresh.status === 'completed';
  }, 5000, 'Expected ProjectWatch to complete after human L1 acceptance');

  // Direct personalL1Dispatch without slot-level registeredChecks/checkIds must inherit host registeredChecks!
  const directDispatch = await f.desktop.personalL1Dispatch({
    spaceId: 'personal',
    projectId: f.project.id,
    workerBotId: 'worker-bot',
    goal: '直接派单验证继承宿主预登记检查',
    acceptanceCriteria: '命中 app-check（独立验证结果：PASS）',
  });
  assert.equal(directDispatch.ok, true);
  assert.equal(directDispatch.status, 'awaiting_review');
  assert.equal(directDispatch.verifierReceipt.ok, true);
  assert.ok(directDispatch.verifierReceipt.checksCount >= 1);
  assert.equal(directDispatch.verifierReceipt.checks[0].id, 'app-check');
  assert.equal(directDispatch.lease.verificationSummary.checksCount, 1);
});

test('personal L1 slot quarantines on outcomeUnknown crash without retry/delete, catches same-bot reviewer, and supports human discard', async t => {
  const repo = createTempGitRepo(t);
  const f = await createPhase2WorkspaceFixture(t, repo.repoPath, {
    fakeCodexMode: 'crash-unknown',
  });

  const task = f.createTask('触发未确认结果（崩溃）场景');
  const watch = await f.desktop.command({
    action: 'create',
    spaceId: 'personal',
    scopeRevision: 0,
    projectId: f.project.id,
    supervisorBotId: 'supervisor-bot',
    workerBotId: 'worker-bot',
    objective: '验证 outcomeUnknown 隔离保留',
    criteria: '隔离工作树等待人工核查',
    mode: 'advance',
    executionSlot: 'personal_l1',
    autonomyLevel: 'L1',
    taskIds: [task.id],
    intervalMs: 25,
    stalledAfterMs: 120000,
    expiresAt: Date.now() + 60000,
  });

  await waitUntil(() => {
    const wFresh = f.service.repository.getEntity({ spaceId: 'personal', ref: { type: 'ProjectWatch', id: watch.id } });
    const tFresh = f.service.read('personal', 'WorkTask', task.id);
    return wFresh.status === 'needs_user' && tFresh.status === 'waiting_input';
  }, 8000, 'Expected watch to stop in needs_user and task in waiting_input after Codex crash');

  const status = await f.desktop.personalL1Status({ spaceId: 'personal', projectId: f.project.id, taskId: task.id });
  assert.equal(status.deliveries.length, 1);
  const crashedDelivery = status.deliveries[0];
  assert.equal(crashedDelivery.lease.status, 'quarantined');
  assert.equal(crashedDelivery.run.outcomeUnknown, true);
  assert.ok(Array.isArray(crashedDelivery.remediationOptions) && crashedDelivery.remediationOptions.length >= 2);

  // Scene MUST stay intact on disk for inspection!
  assert.equal(fs.existsSync(crashedDelivery.lease.worktreePath), true);
  assert.equal(fs.existsSync(path.join(crashedDelivery.lease.worktreePath, 'src', 'partial-crash.js')), true);

  // Watch action is marked unknown and never auto-retried even after polling.
  await delay(100);
  const wPolled = f.service.repository.getEntity({ spaceId: 'personal', ref: { type: 'ProjectWatch', id: watch.id } });
  const actions = Object.values(wPolled.actions);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].status, 'unknown');

  // Same-bot worker and reviewer check: self-review stays decoupled / requires human!
  const taskSelf = f.createTask('自审隔离校验');
  const selfResult = await f.desktop.personalL1Dispatch({
    spaceId: 'personal',
    projectId: f.project.id,
    taskId: taskSelf.id,
    workerBotId: 'jarvis',
    reviewerBotId: 'jarvis',
    awaitCompletion: true,
    codexOptions: {
      env: { ...process.env, CODEX_HOME: f.fakeCodex.codexHome, FAKE_L1_MODE: 'edit-success' },
    },
  });
  assert.equal(selfResult.ok, true);
  assert.equal(selfResult.status, 'awaiting_review');
  assert.equal(selfResult.lease.status, 'settled');
  assert.equal(selfResult.reviewerReceipt.status, 'needs_user');
  assert.match(selfResult.reviewerReceipt.reason, /不能为同一 Bot/);
  assert.equal(f.reviewerCalls.length, 0);

  // Human discard cleanly removes quarantined worktree & branch and cancels task.
  const discarded = await f.desktop.personalL1Discard({
    spaceId: 'personal',
    projectId: f.project.id,
    leaseId: crashedDelivery.lease.id,
    humanConfirmed: true,
    reason: 'inspected_partial_crash_and_discarded',
  });
  assert.equal(discarded.ok, true);
  assert.equal(discarded.lease.status, 'released');
  assert.equal(discarded.task.status, 'canceled');
  assert.equal(fs.existsSync(crashedDelivery.lease.worktreePath), false);
});
