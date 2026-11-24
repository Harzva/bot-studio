'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { resolveCodexWorkspaceContext } = require('../src/codex-workspace-executor');
const { locateClaudeNativeSource, assertClaudeNativeSource } = require('../src/claude-native-session');
const { locateKimiNativeSource, assertKimiNativeSource } = require('../src/kimi-native-session');
const { admitSavedDesktopChat } = require('../src/bot-service-chat-admission');
const { createLocalBotServiceHost } = require('../src/bot-service-local-host');
const { BotServiceManager } = require('../src/bot-service-manager');
const { UnifiedWorkspaceBotServiceOwner } = require('../src/bot-service-unified-workspace-owner');
const { ROUTER_VERSION, resolveOwnerKind, createBudgetPolicy } = require('../src/bot-service-contract');
const { hasWorkspaceBinding, protectWorkspaceBindings, assertWorkspaceDispatch } = require('../src/agent-workspace-binding');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');
const { CliBridge } = require('../src/cli-bridge');
const { CodexBotHomeService } = require('../src/codex-bot-home-service');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');
const { sha } = require('../src/unified-provenance');
const { getActiveDelegationContext } = require('../src/delegation-guard');

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBinary(dir, name = 'codex') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return file;
}

// ============================================================================
// EX-1: ExecutorCatalog.preflight tolerates macOS APFS st.dev drift on
// persisted codexHomeIdentity while rejecting replaced dir & '0:0'
// ============================================================================
test('EX-1: ExecutorCatalog.preflight tolerates macOS APFS st.dev drift on codexHomeIdentity while rejecting inode change and 0:0', async t => {
  const root = makeTempDir(t, 'ex1-codex-home-');
  const homeDir = path.join(root, 'home-a');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  const binary = makeFakeBinary(root, 'codex');
  const stat = fs.statSync(homeDir);
  const homeId = 'a821c2d78413';
  const liveIdentity = `${stat.dev}:${stat.ino}`;
  const driftedDev = stat.dev + 2;
  const driftedIdentity = `${driftedDev}:${stat.ino}`;

  const runtime = {
    CATALOG: [{ id: 'codex', name: 'Codex', desc: 'Codex', bin: binary, cli: true, acp: false, appserver: true }],
    getSpec: id => id === 'codex' ? { id: 'codex', name: 'Codex', desc: 'Codex', bin: binary, cli: true, acp: false, appserver: true } : null,
    detectAgents: async ({ catalog }) => catalog.map(spec => ({ id: spec.id, installed: true, path: binary, version: '1.0.0' })),
    agentMcpStrategy: () => 'native-config',
  };

  const catalog = new ExecutorCatalog({
    runtime,
    env: { PATH: path.dirname(binary), OPENBOT_CODEX_APP_SERVER_BIN: binary },
    resolveCodexHome: async id => {
      const live = fs.statSync(homeDir);
      return { id, path: homeDir, identity: `${live.dev}:${live.ino}` };
    },
  });

  const makeBot = savedIdentity => ({
    id: 'bot_codex_ex1',
    name: 'Codex EX1',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', model: '', codexHomeId: homeId },
    executorBinding: {
      schema: 1,
      executorId: 'agent:codex',
      transport: 'appserver',
      model: '',
      codexHomeId: homeId,
      codexHomeIdentity: savedIdentity,
      revision: 1,
      generation: 0,
    },
  });

  if (process.platform === 'darwin') {
    const prepared = await catalog.preflight(
      { executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: homeId },
      { purpose: 'run', bot: makeBot(driftedIdentity) }
    );
    assert.equal(prepared.codexHome.id, homeId);
    assert.equal(prepared.codexHome.identity, liveIdentity);
  }

  // Forged '0:0' identity still rejected
  await assert.rejects(
    catalog.preflight(
      { executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: homeId },
      { purpose: 'run', bot: makeBot('0:0') }
    ),
    { code: 'CODEX_HOME_CHANGED' }
  );

  // Replaced directory (new inode) still rejected
  fs.renameSync(homeDir, homeDir + '-old');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  await assert.rejects(
    catalog.preflight(
      { executorId: 'agent:codex', transport: 'appserver', model: '', codexHomeId: homeId },
      { purpose: 'run', bot: makeBot(liveIdentity) }
    ),
    { code: 'CODEX_HOME_CHANGED' }
  );
});

// ============================================================================
// EX-2 & EX-3: resolveCodexWorkspaceContext APFS drift tolerance, legacy hash
// compatibility, and coded ENOENT handling without host-path leaks
// ============================================================================
test('EX-2: resolveCodexWorkspaceContext tolerates APFS st.dev drift on continuation.homeIdentity and supports dev-free + legacy environmentIdentity on darwin', t => {
  const root = makeTempDir(t, 'ex2-codex-ctx-');
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  fs.mkdirSync(cwd, { mode: 0o700 });
  const bin = makeFakeBinary(root, 'codex');
  const homeStat = fs.statSync(homeDir);
  const binStat = fs.statSync(bin);
  const cwdStat = fs.statSync(cwd);
  const codexHome = { id: 'a821c2d78413', path: homeDir, identity: `${homeStat.dev}:${homeStat.ino}` };
  const driftedHomeIdentity = `${homeStat.dev + 2}:${homeStat.ino}`;

  if (process.platform === 'darwin') {
    const ctx = resolveCodexWorkspaceContext({
      bin,
      cwd,
      codexHome,
      continuation: { home: homeDir, homeIdentity: driftedHomeIdentity, mode: 'resume', nativeThreadId: 'thr_1' },
      env: { PATH: path.dirname(bin) },
    });
    assert.equal(ctx.home, homeDir);

    // Pre-upgrade legacy hash (with dev included) still matches and is preserved verbatim
    // so codex-home-runtime.js:148 and unified-workspace-service.js:4319 stay matched.
    const legacyHash = sha({
      home: homeDir,
      identity: [homeStat.dev, homeStat.ino],
      binary: bin,
      binaryIdentity: [binStat.dev, binStat.ino, binStat.size, binStat.mtimeMs],
      cwd,
      homeId: codexHome.id,
      cwdIdentity: [cwdStat.dev, cwdStat.ino],
      credentialStore: null,
    });
    assert.notEqual(ctx.environmentIdentity, legacyHash, 'new darwin environmentIdentity omits volatile st.dev');

    const resumedLegacy = resolveCodexWorkspaceContext({
      bin,
      cwd,
      codexHome,
      previousLink: { nativeSessionId: 'thr_legacy', nativeEnvironmentIdentity: legacyHash },
      env: { PATH: path.dirname(bin) },
    });
    assert.equal(resumedLegacy.environmentIdentity, legacyHash);
  }

  // Wrong previousLink environmentIdentity still fails closed
  assert.throws(
    () => resolveCodexWorkspaceContext({
      bin,
      cwd,
      codexHome,
      previousLink: { nativeSessionId: 'thr_bad', nativeEnvironmentIdentity: '0'.repeat(64) },
      env: { PATH: path.dirname(bin) },
    }),
    { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' }
  );

  // Replaced home directory (wrong inode) still fails closed
  assert.throws(
    () => resolveCodexWorkspaceContext({
      bin,
      cwd,
      codexHome,
      continuation: { home: homeDir, homeIdentity: `${homeStat.dev}:${homeStat.ino + 999999}`, mode: 'resume', nativeThreadId: 'thr_1' },
      env: { PATH: path.dirname(bin) },
    }),
    { code: 'CODEX_SOURCE_CHANGED' }
  );
});

test('EX-3: resolveCodexWorkspaceContext and guard() map missing home/bin/cwd to coded errors without leaking host paths', t => {
  const root = makeTempDir(t, 'ex3-codex-enoent-');
  const homeDir = path.join(root, 'secret-user-home');
  const cwd = path.join(root, 'secret-project-cwd');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  fs.mkdirSync(cwd, { mode: 0o700 });
  const bin = makeFakeBinary(root, 'codex');

  // Missing default CODEX_HOME -> coded CODEX_SOURCE_CHANGED, no host path in message
  const missingHome = path.join(root, 'missing-codex-home');
  assert.throws(
    () => resolveCodexWorkspaceContext({ bin, cwd, env: { PATH: path.dirname(bin), CODEX_HOME: missingHome } }),
    err => err.code === 'CODEX_SOURCE_CHANGED' && !err.message.includes(missingHome) && !err.message.includes(root)
  );

  // Missing cwd -> coded CODEX_CWD_INVALID, no host path in message
  const missingCwd = path.join(root, 'missing-worktree');
  assert.throws(
    () => resolveCodexWorkspaceContext({ bin, cwd: missingCwd, env: { PATH: path.dirname(bin), CODEX_HOME: homeDir } }),
    err => err.code === 'CODEX_CWD_INVALID' && !err.message.includes(missingCwd) && !err.message.includes(root)
  );

  // Mid-turn deletion before guard() -> coded CODEX_SOURCE_CHANGED, no host path in message
  const ctx = resolveCodexWorkspaceContext({ bin, cwd, env: { PATH: path.dirname(bin), CODEX_HOME: homeDir } });
  fs.rmdirSync(cwd);
  assert.throws(
    () => ctx.guard(),
    err => err.code === 'CODEX_SOURCE_CHANGED' && !err.message.includes(cwd) && !err.message.includes(root)
  );
});

// ============================================================================
// EX-4: Claude Code & Kimi Code native sessions tolerate APFS st.dev drift
// while keeping JSON serialization clean and rejecting inode replacement
// ============================================================================
test('EX-4: assertClaudeNativeSource and assertKimiNativeSource tolerate APFS st.dev drift without leaking BigIntStats', t => {
  const root = makeTempDir(t, 'ex4-native-');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });

  // --- Claude ---
  const claudeHome = path.join(root, 'claude-home');
  const claudeProject = path.join(claudeHome, 'projects', 'repo-key');
  fs.mkdirSync(claudeProject, { recursive: true, mode: 0o700 });
  const claudeUuid = '11111111-2222-4333-8444-555555555555';
  const claudeJsonl = path.join(claudeProject, `${claudeUuid}.jsonl`);
  fs.writeFileSync(claudeJsonl, JSON.stringify({ type: 'user', sessionId: claudeUuid, cwd }) + '\n', { mode: 0o600 });

  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  t.after(() => {
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
  });

  const claudeSourceId = 'claude-source-' + crypto.createHash('sha256').update(claudeHome).digest('hex').slice(0, 32);
  const claudeSource = locateClaudeNativeSource({
    home: claudeHome,
    sourceId: claudeSourceId,
    threadId: `${claudeSourceId}:thread:${claudeUuid}`,
  });
  assert.doesNotThrow(() => JSON.stringify(claudeSource));
  if (process.platform === 'darwin') {
    const [hDev, hIno] = claudeSource.homeIdentity.split(':');
    const [pDev, pIno] = claudeSource.projectDirIdentity.split(':');
    const driftedClaude = {
      ...claudeSource,
      homeIdentity: `${Number(hDev) + 2}:${hIno}`,
      projectDirIdentity: `${Number(pDev) + 2}:${pIno}`,
    };
    assert.equal(assertClaudeNativeSource(driftedClaude, { cwd }), driftedClaude);
  }
  assert.throws(
    () => assertClaudeNativeSource({ ...claudeSource, projectDirIdentity: '1:999999999999' }, { cwd }),
    { code: 'CLAUDE_NATIVE_SOURCE_MISMATCH' }
  );

  // --- Kimi ---
  const kimiHome = path.join(root, 'kimi-home');
  const kimiSessionId = 'session_6c3411af-a93f-4d97-9a8a-f9bc72ab6d8b';
  const workDirKey = 'wd_worktree_alg_1c50fb91d0a2';
  const kimiSessionDir = path.join(kimiHome, 'sessions', workDirKey, kimiSessionId);
  const kimiMain = path.join(kimiSessionDir, 'agents', 'main');
  fs.mkdirSync(kimiMain, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(kimiSessionDir, 'state.json'), JSON.stringify({
    id: kimiSessionId, cwd, agents: { main: {} }, archived: false,
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(kimiMain, 'wire.jsonl'), 'sentinel\n', { mode: 0o600 });

  const prevKimi = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = kimiHome;
  t.after(() => {
    if (prevKimi === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = prevKimi;
  });

  const kimiSourceId = 'kimi-source-' + crypto.createHash('sha256').update(kimiHome).digest('hex').slice(0, 32);
  const kimiSource = locateKimiNativeSource({
    home: kimiHome,
    sourceId: kimiSourceId,
    threadId: `${kimiSourceId}:thread:${kimiSessionId}`,
  });
  // Verify critical #79 caveat: no BigIntStats spread into source, JSON.stringify works, exact keys preserved
  assert.doesNotThrow(() => JSON.stringify(kimiSource));
  assert.equal('sessionDirStat' in kimiSource, false);
  if (process.platform === 'darwin') {
    const [hDev, hIno] = kimiSource.homeIdentity.split(':');
    const [sDev, sIno] = kimiSource.sessionDirectoryIdentity.split(':');
    const driftedKimi = {
      ...kimiSource,
      homeIdentity: `${Number(hDev) + 2}:${hIno}`,
      sessionDirectoryIdentity: `${Number(sDev) + 2}:${sIno}`,
    };
    assert.equal(assertKimiNativeSource(driftedKimi, { cwd }), driftedKimi);
  }
  assert.throws(
    () => assertKimiNativeSource({ ...kimiSource, sessionDirectoryIdentity: '1:999999999999' }, { cwd }),
    { code: 'KIMI_NATIVE_SOURCE_MISMATCH' }
  );
});

// ============================================================================
// EX-5: admitSavedDesktopChat uses per-admission wall/monotonic anchor so
// macOS sleep / NTP forward jumps never cause permanent BUDGET_EXPIRED
// ============================================================================
test('EX-5: admitSavedDesktopChat survives large wall-clock sleep jump without BUDGET_EXPIRED and still rejects expired/future messages', async t => {
  const realDateNow = Date.now;
  let wallOffset = 0;
  Date.now = () => realDateNow() + wallOffset;
  t.after(() => { Date.now = realDateNow; });

  const host = createLocalBotServiceHost();
  t.after(() => host.close());

  function makeHarness(sourceTs) {
    const records = new Map();
    const steering = {
      createBotServicePort() {
        return {
          async findAccepted(domain) {
            const rec = records.get(domain.idempotencyKey);
            return rec ? { integrity: 'verified', status: 'found', record: rec } : { integrity: 'verified', status: 'absent' };
          },
          async accept({ domain, ownerKind, requestDigest, planHash, botId, sourceMessageId, instructionHash, preferredStreamId, requestId, guard }) {
            guard('commit');
            const record = {
              botId,
              streamId: preferredStreamId || 'stream_1',
              requestId,
              sourceMessageId,
              instructionHash,
              status: 'running',
              revision: 0,
              acceptedCommand: {
                schema: 1,
                routerVersion: ROUTER_VERSION,
                ...domain,
                requestDigest,
                planHash,
                acceptedRunRef: { ownerKind, ownerRef: 'desktop-chat:owner', runId: preferredStreamId || 'stream_1', generation: 0, revision: 0 },
              },
            };
            records.set(domain.idempotencyKey, record);
            return { integrity: 'verified', status: 'accepted', record };
          },
          async getRun(runRef) {
            const rec = [...records.values()].find(r => r.streamId === runRef.runId);
            return rec ? { integrity: 'verified', status: 'found', record: rec } : { integrity: 'verified', status: 'absent' };
          },
          async getReceipt(runRef) {
            return { ok: true, streamId: runRef.runId };
          },
        };
      },
    };
    const scopeRef = 'personal:test-ex5';
    return {
      host,
      steering,
      ownerStore: { assertCurrent() {} },
      scopeRef,
      caller: { actorRef: 'desktop:owner', authorityRef: 'desktop:local', scopeRef },
      botId: 'bot_1',
      sourceMessageId: 'msg_1',
      streamId: 'stream_ex5',
      requestId: 'req_ex5_' + Math.random().toString(36).slice(2),
      timeoutMs: 60000,
      authorize: () => true,
      getSnapshot: () => ({
        bot: { id: 'bot_1', name: 'Bot 1' },
        source: { id: 'msg_1', text: 'hello after sleep', ts: sourceTs },
        binding: { executorId: 'dsh', transport: null, model: 'deepseek-chat' },
        cwdIdentity: 'cwd:1',
        authorityRevision: 1,
        configurationDigest: 'cfg:1',
      }),
      executor: async () => ({}),
    };
  }

  // Simulate 10-minute Mac sleep (+600,000 ms wall jump while hrtime barely moved!)
  wallOffset = 600_000;
  const afterSleepTs = Date.now();
  const admitted = await admitSavedDesktopChat(makeHarness(afterSleepTs));
  assert.equal(admitted.ok, true);
  assert.equal(admitted.streamId, 'stream_ex5');

  // Expired saved message (older than timeoutMs) still fails BUDGET_EXPIRED
  await assert.rejects(
    admitSavedDesktopChat(makeHarness(Date.now() - 120_000)),
    { code: 'BUDGET_EXPIRED' }
  );

  // Future-dated tampered message still fails BUDGET_EXPIRED (via wallMs < startedAtWallMs)
  await assert.rejects(
    admitSavedDesktopChat(makeHarness(Date.now() + 60_000)),
    { code: 'BUDGET_EXPIRED' }
  );
});

// ============================================================================
// EX-6: BotServiceManager direct web tool consumes dailyRequestLimit strictly
// once per call (not 3-4x), and concurrency RATE_LIMITED does not burn quota
// ============================================================================
test('EX-6: BotServiceManager direct webAccess charges dailyRequestLimit strictly once per call and probes do not burn quota', async t => {
  const home = makeTempDir(t, 'ex6-bsm-');
  const config = {
    effective: id => id === 'ds_web'
      ? { source: 'profile', profileId: 'ds_web', apiKey: 'sk-test-key', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }
      : { source: 'profile', profileId: 'p1', apiKey: 'sk-test-key', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    view: () => ({ profiles: [{ id: 'ds_web', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true }] }),
  };
  const state = {
    version: 6,
    bots: [{ id: 'bot_web', name: 'Web Bot', providerId: 'p1', model: 'deepseek-chat', harness: 'pi', executionLocation: 'local' }],
  };
  let fetchCalls = 0;
  const webFetch = async () => {
    fetchCalls += 1;
    const searchPayload = {
      results: [{ url: 'https://example.com/bot-studio', title: 'Bot Studio', snippet: 'result ok' }],
    };
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(searchPayload),
      json: async () => searchPayload,
    };
  };
  const manager = new BotServiceManager({
    home,
    getState: () => state,
    config,
    webFetch,
  });
  t.after(() => manager.close());

  const pubStatus = await manager.publish({ botId: 'bot_web' });
  const pubId = pubStatus.publications[0].id;
  await manager.setWebPolicy({
    publicationId: pubId,
    expectedRevision: 0,
    modelTools: [],
    directTools: ['web_search'],
    profileId: 'ds_web',
  });
  const granted = await manager.grant({
    publicationId: pubId,
    name: 'Direct Quota 1',
    directTools: ['web_search'],
    requestsPerMinute: 60,
    dailyRequestLimit: 1,
  });
  const access = {
    publicationId: pubId,
    grantId: granted.grantId,
    botId: 'bot_web',
    revision: 1,
    mode: 'direct',
    name: 'web_search',
  };

  // Multiple read-only probes (isWebToolAllowed / assertCurrent equivalent) burn 0 quota!
  manager.webAccess(access);
  manager.webAccess(access);
  assert.equal(manager.getTodayRequests(granted.grantId), 0);

  // Simulate concurrency saturation: RATE_LIMITED must NOT burn daily quota!
  const fakeControllers = Array.from({ length: 4 }, () => ({
    publicationId: pubId, grantId: granted.grantId, controller: new AbortController(),
  }));
  fakeControllers.forEach(c => manager.webActive.add(c));
  await assert.rejects(manager.invokeWeb(access, { query: 'busy' }), { code: 'RATE_LIMITED' });
  assert.equal(manager.getTodayRequests(granted.grantId), 0);
  fakeControllers.forEach(c => manager.webActive.delete(c));

  // Real invocation with dailyRequestLimit: 1 succeeds and consumes EXACTLY 1 (not 3-4!)
  const result = await manager.invokeWeb(access, { query: 'bot studio' });
  assert.ok(result);
  assert.equal(fetchCalls, 1);
  assert.equal(manager.getTodayRequests(granted.grantId), 1);

  // Post-response assertCurrent check still passes without burning quota #2
  manager.webAccess(access);
  assert.equal(manager.getTodayRequests(granted.grantId), 1);

  // 2nd real invocation hits dailyRequestLimit (429 DAILY_QUOTA_EXCEEDED) BEFORE calling fetch
  await assert.rejects(
    manager.invokeWeb(access, { query: 'second call' }),
    err => err.code === 'RATE_LIMITED' && err.quotaCode === 'DAILY_QUOTA_EXCEEDED'
  );
  assert.equal(fetchCalls, 1);
});

// ============================================================================
// EX-7: UnifiedWorkspaceBotServiceOwner.submit rethrows deterministic
// pre-commit rejections without bricking botServiceAcceptanceBlocked, while
// unknown/SQLite faults still latch botServiceAcceptanceBlocked = true
// ============================================================================
test('EX-7: UnifiedWorkspaceBotServiceOwner.submit does not latch botServiceAcceptanceBlocked on pre-commit UW_WORKTREE_BUSY, while storage faults still fail closed', async () => {
  const scopeRef = 'workspace:personal';
  const ownerKind = resolveOwnerKind({ schemaVersion: 1, routerVersion: ROUTER_VERSION, entrypoint: 'workspace', scopeRef, kind: 'submit' });
  const logicalTarget = 'workspace-thread:thr_1:bot-ref:botref_1';
  const ownerNamespace = 'unified-workspace';
  const intent = { text: 'run' };
  const budgetPolicy = createBudgetPolicy({
    startedAtWallMs: 1000, deadlineAtWallMs: 61000, monotonicStartMs: 10, clockKind: 'monotonic', epoch: 'ep:1',
  });
  const plan = {
    schemaVersion: 1, entrypoint: 'workspace', adapterId: 'agent:codex', runtimeKind: 'appserver',
    cwdIdentity: 'cwd:1', bindingSource: 'bot', resumePolicy: 'require-native-resume',
    contextPolicyRevision: 'v1', authorityRevision: 1, budgetPolicy, intent,
  };
  const { validateExecutionPlan } = require('../src/bot-service-contract');
  const validated = validateExecutionPlan(plan);

  let mode = 'worktree-busy';
  const service = {
    botServiceAcceptanceBlocked: false,
    findAcceptedBotService: () => null,
    startAdmittedBotService: () => {
      if (mode === 'worktree-busy') throw Object.assign(new Error('busy'), { code: 'UW_WORKTREE_BUSY' });
      if (mode === 'sqlite-fault') throw Object.assign(new Error('disk io'), { code: 'SQLITE_BEFORE' });
      return { duplicate: false, acceptedRunRef: { ownerKind, ownerRef: 'workspace:owner', runId: 'run_ok', generation: 0, revision: 0 }, operationId: 'op_ok' };
    },
  };

  const owner = new UnifiedWorkspaceBotServiceOwner({
    service, ownerKind, ownerRef: 'workspace:owner', scopeRef, logicalTarget, ownerNamespace,
    buildPlan: () => plan,
    prepareAdmission: () => ({ admission: {}, startInput: {}, planHash: validated.planHash }),
  });

  const payload = {
    envelope: {
      schemaVersion: 1, routerVersion: ROUTER_VERSION, entrypoint: 'workspace',
      requestId: 'req_1', idempotencyKey: 'key_1', scopeRef, logicalTarget, ownerNamespace,
      caller: { actorRef: 'owner', authorityRef: 'main', scopeRef },
      command: { kind: 'submit', planHash: validated.planHash, intent },
    },
    ownerKind, ownerRef: 'workspace:owner', plan: validated.plan, planHash: validated.planHash,
    requestDigest: 'a'.repeat(64), authority: { actorRef: 'owner', authorityRef: 'main', revision: 1 },
  };

  // Pre-commit UW_WORKTREE_BUSY rethrows original code and does NOT brick the service
  await assert.rejects(owner.submit(payload), { code: 'UW_WORKTREE_BUSY' });
  assert.equal(service.botServiceAcceptanceBlocked, false);

  // Subsequent normal submit succeeds!
  mode = 'ok';
  const ok = await owner.submit(payload);
  assert.equal(ok.status, 'accepted');
  assert.equal(service.botServiceAcceptanceBlocked, false);

  // Storage/SQLite unknown fault STILL latches botServiceAcceptanceBlocked = true & returns acceptance-unknown
  mode = 'sqlite-fault';
  const unknown = await owner.submit(payload);
  assert.equal(unknown.status, 'acceptance-unknown');
  assert.equal(unknown.code, 'WORKSPACE_ACCEPTANCE_UNKNOWN');
  assert.equal(service.botServiceAcceptanceBlocked, true);
});

// ============================================================================
// EX-8: Switching workspace-bound Codex CLI Bot to App Server retires
// workspaceBinding; stranded bots unbrick cleanly while tampered agent fails
// ============================================================================
test('EX-8: Codex App Server switch retires workspaceBinding, unbricks stranded bots, and still rejects tampered transport', async t => {
  const root = makeTempDir(t, 'ex8-ws-appserver-');
  const homeDir = path.join(root, 'codex-home');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  const binary = makeFakeBinary(root, 'codex');
  const stat = fs.statSync(homeDir);
  const homeId = '42c83a7e37b0';
  const wsBinding = {
    workspaceId: 'aw_ca71c5cd-f470-4428-a6b7-3593ed4e825a',
    botId: 'bot_codex_ws',
    agentInstanceId: 'agent_a359e09bedf737ee2254ac82',
    configRevision: 'da77affef665cec068ff57a3',
  };
  const portableProfile = {
    schema: 1, agentId: 'codex', model: null, reasoningEffort: null, specialties: ['代码实现'],
  };

  // 1) Live stranded bot (mirrors bot_3dce5a08419194daa2feae98): BOTH agent & executorBinding are appserver
  const stranded = {
    id: 'bot_codex_ws',
    name: 'Codex Bot',
    toolsEnabled: false,
    executionLocation: 'local',
    agent: { id: 'codex', name: 'Codex', transport: 'appserver', acpSupported: false, model: '', codexHomeId: homeId },
    executorBinding: {
      schema: 1, executorId: 'agent:codex', transport: 'appserver', model: '',
      codexHomeId: homeId, codexHomeIdentity: `${stat.dev}:${stat.ino}`, revision: 1, generation: 0,
    },
    workspaceBinding: { ...wsBinding },
    agentWorkspaceProfile: { ...portableProfile },
    agentWorkspaceNeedsSetup: false,
  };
  assert.equal(hasWorkspaceBinding(stranded), false);
  assert.doesNotThrow(() => assertWorkspaceDispatch(stranded));

  // protectWorkspaceBindings does NOT re-attach workspaceBinding or agentWorkspaceProfile onto stranded App Server bot
  const saved = protectWorkspaceBindings(
    { agentWorkspaceRevision: 0, bots: [{ id: stranded.id, name: 'Renamed', agent: stranded.agent, executorBinding: stranded.executorBinding }] },
    { agentWorkspaceRevision: 0, bots: [stranded] }
  );
  assert.equal(saved.bots[0].workspaceBinding, undefined);
  assert.equal(saved.bots[0].agentWorkspaceProfile, undefined);
  assert.equal(saved.bots[0].agentWorkspaceNeedsSetup, undefined);

  // 2) Security caveat (#79): tampered bot.agent.transport = 'appserver' WITHOUT matching host executorBinding STILL fails closed!
  const tampered = {
    ...stranded,
    executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'cli', model: '', revision: 1, generation: 0 },
  };
  assert.equal(hasWorkspaceBinding(tampered), true);
  assert.throws(() => assertWorkspaceDispatch(tampered), { code: 'AGENT_WORKSPACE_BINDING_CHANGED' });

  // 3) AgentWorkspaceService.snapshot() excludes stranded Codex App Server bot from needsSetup: true
  const wsDir = path.join(root, 'agent-ws');
  let hostState = { version: 6, agentWorkspaceRevision: 0, bots: [structuredClone(stranded)] };
  const runtime = {
    CATALOG: [{ id: 'codex', name: 'Codex', desc: 'Codex', bin: binary, cli: true, acp: false, appserver: true }],
    getSpec: id => id === 'codex' ? { id: 'codex', name: 'Codex', desc: 'Codex', bin: binary, cli: true, acp: false, appserver: true } : null,
    detectAgents: async ({ catalog }) => catalog.map(spec => ({ id: spec.id, installed: true, path: binary, version: '1.0.0' })),
    agentMcpStrategy: () => 'native-config',
  };
  const wsService = new AgentWorkspaceService({
    dir: wsDir,
    runtime,
    env: { PATH: path.dirname(binary) },
    getState: () => hostState,
    commitState: next => { hostState = next; return { ok: true }; },
    executeNative: async () => ({ text: 'ok' }),
    assertAllowed: () => true,
  });
  const snap = await wsService.snapshot({ scan: false });
  assert.equal(snap.bots.some(b => b.id === stranded.id && b.needsSetup === true), false);

  // 4) ExecutorService.switch() on a CLI workspace-bound Codex Bot retires workspaceBinding into executorOrigin
  let swState = {
    bots: [{
      id: 'bot_cli_to_appserver',
      name: 'CLI Codex',
      toolsEnabled: false,
      executionLocation: 'local',
      agent: { id: 'codex', name: 'Codex', transport: 'cli', acpSupported: false, model: '' },
      executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'cli', model: '', revision: 0, generation: 0 },
      workspaceBinding: { ...wsBinding, botId: 'bot_cli_to_appserver' },
      agentWorkspaceProfile: { ...portableProfile },
      agentWorkspaceNeedsSetup: false,
    }],
  };
  const catalog = new ExecutorCatalog({
    runtime,
    env: { PATH: path.dirname(binary), OPENBOT_CODEX_APP_SERVER_BIN: binary },
    resolveCodexHome: async id => ({ id, path: homeDir, identity: `${stat.dev}:${stat.ino}` }),
  });
  const executorService = new ExecutorService({
    catalog,
    getState: () => swState,
    commitState: next => { swState = next; return { ok: true }; },
    authorize: () => true,
    checkpoint: async () => ({ schema: 1 }),
    closeSessions: async () => {},
  });
  const switched = await executorService.switch({
    botId: 'bot_cli_to_appserver',
    executorId: 'agent:codex',
    transport: 'appserver',
    codexHomeId: homeId,
    expectedRevision: 0,
    requestId: 'req_switch_appserver',
  });
  assert.equal(switched.ok, true);
  const updatedBot = swState.bots[0];
  assert.equal(updatedBot.workspaceBinding, undefined);
  assert.equal(updatedBot.agentWorkspaceProfile, undefined);
  assert.equal(updatedBot.agentWorkspaceNeedsSetup, undefined);
  assert.deepEqual(updatedBot.executorOrigin, {
    workspaceBinding: { ...wsBinding, botId: 'bot_cli_to_appserver' },
    agentId: 'codex',
  });
  assert.equal(updatedBot.executorBinding.transport, 'appserver');
  assert.equal(updatedBot.executorBinding.codexHomeId, homeId);
});

// ============================================================================
// EX-9: CliBridge sync jobs journal running state immediately, observe once
// inside delegation context, preserve outcomeUnknown, and drain in close()
// ============================================================================
test('EX-9: CliBridge journals running sync jobs, invokes observeExecution once inside delegation context, keeps outcomeUnknown, and cancels pending timers on close', async t => {
  const home = makeTempDir(t, 'ex9-cli-bridge-');
  const observed = [];
  let mode = 'ok';
  let execCount = 0;

  class ScriptedExecutor {
    async execute(opts) {
      execCount += 1;
      if (mode === 'unknown') {
        throw Object.assign(new Error('uncertain stream disconnect'), { code: 'EXECUTOR_FAILED', outcomeUnknown: true });
      }
      if (mode === 'hang') {
        return new Promise((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
        });
      }
      return { text: 'PRIVATE_RESULT_OK' };
    }
    async close() {}
  }

  const makeBridge = () => new CliBridge({
    home,
    getState: () => ({
      version: 6,
      bots: [{ id: 'bot_1', name: 'Lily', providerId: 'p', model: 'm', harness: 'dsh', executionLocation: 'local' }],
    }),
    config: { effective: () => ({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: () => '',
    loadExecutor: () => ScriptedExecutor,
    observeExecution: (opts, fn) => {
      observed.push({ id: opts.id, ctx: getActiveDelegationContext() });
      return fn();
    },
  });

  const bridge = makeBridge();
  await bridge.start();

  // 1) Normal sync dispatch: journals 'running' IMMEDIATELY (before setImmediate runs!)
  const job1 = await bridge.dispatch({ bot: 'Lily', text: 'PRIVATE_PROMPT_SECRET' });
  const journalBefore = fs.readFileSync(path.join(home, 'cli-bridge', 'jobs.jsonl'), 'utf8');
  assert.match(journalBefore, new RegExp(`"id":"${job1.id}".*"status":"running"`));
  assert.equal(journalBefore.includes('PRIVATE_PROMPT_SECRET'), false);

  // Wait for completion and verify observeExecution ran EXACTLY ONCE inside delegation context
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(bridge.task(job1.id).status, 'completed');
  const obs1 = observed.filter(row => row.id === job1.id);
  assert.equal(obs1.length, 1);
  assert.ok(obs1[0].ctx && obs1[0].ctx.originBotId === 'bot_1');

  // 2) Uncertain failure (outcomeUnknown: true) is recorded as 'unknown', NOT 'failed'/'canceled'
  mode = 'unknown';
  const job2 = await bridge.dispatch({ bot: 'Lily', text: 'uncertain' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(bridge.task(job2.id).status, 'unknown');

  // 3) Crash recovery: new bridge reading a journal with a 'running' job recovers CLI_RESTART_UNKNOWN
  // (using real dispatch -> running journal entry)
  mode = 'hang';
  const job3 = await bridge.dispatch({ bot: 'Lily', text: 'close race' });
  const execBeforeClose = execCount;
  // Close immediately BEFORE setImmediate fires: pending timer must be canceled cleanly without spawning executor!
  await bridge.close();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(execCount, execBeforeClose, 'setImmediate must not fire executor after close()');
  assert.equal(bridge.task(job3.id).status, 'canceled');
});

// ============================================================================
// EX-10: CodexBotHomeService._probePath returns 'unknown' (not cached 'expired')
// on transient initialize()/readAccount() failures while preserving revoked 'expired'
// ============================================================================
test('EX-10: CodexBotHomeService._probePath does not misclassify or cache transient probe errors as expired', async t => {
  const root = makeTempDir(t, 'ex10-probe-');
  const homeDir = path.join(root, 'pro-home');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  fs.writeFileSync(path.join(homeDir, 'auth.json'), '{"tokens":{}}', { mode: 0o600 });
  const bin = makeFakeBinary(root, 'codex');

  let phase = 'init-timeout';
  class FlakyClient {
    async initialize() {
      if (phase === 'init-timeout') throw Object.assign(new Error('timeout'), { code: 'CODEX_REQUEST_TIMEOUT' });
    }
    async readAccount() {
      if (phase === 'read-timeout') throw Object.assign(new Error('rpc timeout'), { code: 'CODEX_REQUEST_TIMEOUT' });
      if (phase === 'revoked') return { account: null };
      return { account: { type: 'chatgpt', email: 'ok@example.com', planType: 'pro' } };
    }
    async request(method) {
      if (phase === 'revoked' && method === 'account/rateLimits/read') {
        throw Object.assign(new Error('HTTP 401 token_revoked'), { rpcCode: -32603 });
      }
      if (method === 'account/rateLimits/read') {
        return { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 10, windowDurationMins: 300 } } };
      }
      return { data: [] };
    }
    async close() {}
  }

  const service = new CodexBotHomeService({
    userHome: root,
    env: { CODEX_HOME: homeDir },
    resolveBinary: () => bin,
    Client: FlakyClient,
  });

  // 1) initialize() timeout -> authState:'unknown' and NOT cached!
  const p1 = await service._probePath(homeDir, { force: true });
  assert.equal(p1.authState, 'unknown');
  assert.equal(service.probeCache.has(homeDir), false);

  // 2) readAccount() timeout -> authState:'unknown' and NOT cached!
  phase = 'read-timeout';
  const p2 = await service._probePath(homeDir, { force: false });
  assert.equal(p2.authState, 'unknown');
  assert.equal(service.probeCache.has(homeDir), false);

  // 3) Next probe succeeds (not blocked by bogus expired cache!) -> 'authenticated' and cached
  phase = 'healthy';
  const p3 = await service._probePath(homeDir, { force: false });
  assert.equal(p3.authState, 'authenticated');
  assert.equal(service.probeCache.has(homeDir), true);

  // 4) Genuine revoked token still reports 'expired' and caches it
  phase = 'revoked';
  const p4 = await service._probePath(homeDir, { force: true });
  assert.equal(p4.authState, 'expired');
  assert.equal(service.probeCache.get(homeDir).authState, 'expired');
});

// ============================================================================
// EX-11: ExecutorCatalog.describeBound catches resolveOpenCodeRuntime errors
// as available:false while preflight() still fails closed
// ============================================================================
test('EX-11: ExecutorCatalog.describeBound catches resolveOpenCodeRuntime integrity error while preflight stays fail-closed', async t => {
  const root = makeTempDir(t, 'ex11-opencode-');
  const systemBin = makeFakeBinary(root, 'opencode');
  let detectCalled = false;
  const runtime = {
    CATALOG: [{ id: 'opencode', name: 'OpenCode', desc: 'OpenCode', bin: systemBin, cli: true, acp: true }],
    getSpec: id => id === 'opencode' ? { id: 'opencode', name: 'OpenCode', desc: 'OpenCode', bin: systemBin, cli: true, acp: true } : null,
    detectAgents: async ({ catalog }) => {
      detectCalled = true;
      return catalog.map(spec => ({ id: spec.id, installed: true, path: systemBin, version: '1.0.0' }));
    },
    agentMcpStrategy: () => 'acp',
  };
  const catalog = new ExecutorCatalog({
    runtime,
    env: { PATH: path.dirname(systemBin) },
    resolveOpenCodeRuntime: () => {
      throw Object.assign(new Error('corrupt managed opencode'), { code: 'OPENCODE_RUNTIME_INTEGRITY' });
    },
  });

  // describeBound degrades cleanly to available: false WITHOUT falling back to systemBin
  const view = await catalog.describeBound({ executorId: 'agent:opencode', transport: 'acp' });
  assert.equal(view.available, false);
  assert.equal(detectCalled, false);

  // preflight() STILL fails closed with OPENCODE_RUNTIME_INTEGRITY
  await assert.rejects(
    catalog.preflight({ executorId: 'agent:opencode', transport: 'acp' }, { purpose: 'run' }),
    { code: 'OPENCODE_RUNTIME_INTEGRITY' }
  );
});

// ============================================================================
// EX-12: CodexThreadSessionPool releases global admission mutex before create()
// I/O and closeAll() prevents queued spawns & drains in-flight creations
// ============================================================================
test('EX-12: CodexThreadSessionPool does not serialize unrelated cold creates across homes and closeAll drains/blocks in-flight spawns', async () => {
  const pool = new CodexThreadSessionPool({ closeTimeoutMs: 500, reapIntervalMs: 60000 });

  let resolveHomeA;
  const homeAStarted = new Promise(resolve => { resolveHomeA = resolve; });
  let releaseHomeA;
  const homeAGate = new Promise(resolve => { releaseHomeA = resolve; });
  let closedA = false;
  let closedB = false;

  const warmA = pool.warm({
    key: 'key-a',
    homeId: 'home-a',
    visible: true,
    create: async () => {
      resolveHomeA();
      await homeAGate;
      return {
        client: { close: async () => { closedA = true; } },
        thread: { threadId: 'thr-a' },
        backend: 'direct',
      };
    },
  });

  await homeAStarted;

  // Home B MUST complete immediately even while Home A's create() is still pending!
  const warmB = await pool.warm({
    key: 'key-b',
    homeId: 'home-b',
    visible: true,
    create: async () => ({
      client: { close: async () => { closedB = true; } },
      thread: { threadId: 'thr-b' },
      backend: 'direct',
    }),
  });
  assert.equal(warmB.status, 'attached');

  // Now call closeAll() while warmA is STILL in-flight: closeAll() must wait for warmA to settle & close created client!
  const closing = pool.closeAll('app-quit');
  await new Promise(resolve => setTimeout(resolve, 20));
  releaseHomeA();
  await closing;
  await assert.rejects(warmA, { code: 'CODEX_WARM_UNAVAILABLE' });
  assert.equal(closedA, true, 'in-flight session created during closeAll must be closed before closeAll resolves');
  assert.equal(closedB, true);
  assert.equal(pool.sessions.size, 0);
});
