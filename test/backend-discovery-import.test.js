'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const agents = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { resolveBuddyLaunch } = require('../src/buddy-launch');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { ProjectConversationService, buildHistoryDigest } = require('../src/project-conversation-service');
const { createAgentSettingsService } = require('../src/agent-settings-service');
const { SETTINGS_TOOL_NAMES, PERSONAL_SETTINGS_TOOL_NAMES, createSettingsTools } = require('../src/agent-settings-tools');

const SOURCE_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeExecutable(filePath, content = '#!/bin/sh\necho "fixture-1.0.0"\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createWorkspaceHarness(dir, bots = [
  { id: 'bot-alpha', name: 'Alpha Bot' },
  { id: 'bot-beta', name: 'Beta Bot' }
]) {
  return new UnifiedWorkspaceService({
    dir,
    getSnapshot: spaceId => ({ spaceId, name: spaceId === 'personal' ? '个人空间' : 'Team', bots }),
    getBot: (_spaceId, botId) => bots.find(b => b.id === botId) || null,
    getLegacyMessages: () => [],
    describeExecution: () => ({ ok: true }),
    bindThreadExecution: ({ executionChoice }) => ({
      schema: 1,
      kind: 'thread-execution',
      choiceId: executionChoice,
      executorId: executionChoice,
      hostId: 'local',
      adapterId: executionChoice.replace(/^agent:/, ''),
      label: executionChoice,
      providerSource: null,
      providerId: '',
      model: '',
      transport: 'cli',
      definitionDigest: 'a'.repeat(64),
      codexHomeId: null,
      codexHomeIdentity: null
    }),
    resolveThreadExecution: executionChoice => ({
      schema: 1,
      kind: 'thread-execution',
      choiceId: executionChoice,
      executorId: executionChoice,
      hostId: 'local',
      adapterId: executionChoice.replace(/^agent:/, ''),
      label: executionChoice,
      providerSource: null,
      providerId: '',
      model: '',
      transport: 'cli',
      definitionDigest: 'a'.repeat(64),
      codexHomeId: null,
      codexHomeIdentity: null
    }),
    execute: async () => ({ status: 'completed', text: 'ok' })
  });
}

function extractMainBindAndImportHandlers(workspaceService, dialogStub) {
  const mainSource = fs.readFileSync(path.join(SOURCE_ROOT, 'main.js'), 'utf8');
  const startMarker = "  handle('unified-workspace:bind-root'";
  const endMarker = "  handle('unified-workspace:relocate-root'";
  const start = mainSource.indexOf(startMarker);
  const end = mainSource.indexOf(endMarker, start);
  assert.notEqual(start, -1, 'main.js bind-root marker must exist');
  assert.notEqual(end, -1, 'main.js relocate-root marker must exist');

  const handlers = new Map();
  const handle = (channel, fn) => handlers.set(channel, fn);
  const unifiedReply = async (input, operation) => {
    try {
      if (!input || typeof input !== 'object' || typeof input.spaceId !== 'string' || !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0) {
        throw Object.assign(new Error('工作空间范围或版本无效'), { code: 'UW_INVALID_SCOPE' });
      }
      return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, ...await operation(workspaceService) };
    } catch (error) {
      return {
        ok: false,
        spaceId: input?.spaceId,
        scopeRevision: input?.scopeRevision,
        code: error.code || 'UW_FAILED',
        message: error.message || '工作空间操作失败'
      };
    }
  };

  const snippet = mainSource.slice(start, end);
  const register = new Function(
    'handle', 'unifiedReply', 'dialog', 'win', 'uiText', 'assertExecutionOpen', 'fs', 'path', 'crypto',
    snippet
  );
  register(handle, unifiedReply, dialogStub, {}, (zh, _en) => zh, () => {}, fs, path, crypto);
  return handlers;
}

test('Finder minimal PATH enrichment discovers user/nvm binaries while keeping explicit empty or custom pathEnv isolated', async () => {
  const fakeHome = makeTempDir('openbot-path-');
  try {
    const localBin = path.join(fakeHome, '.local', 'bin');
    const nvmOld = path.join(fakeHome, '.nvm', 'versions', 'node', 'v18.19.0', 'bin');
    const nvmNew = path.join(fakeHome, '.nvm', 'versions', 'node', 'v22.11.0', 'bin');
    const voltaBin = path.join(fakeHome, '.volta', 'bin');
    writeExecutable(path.join(localBin, 'claude'), '#!/bin/sh\necho "2.1.0"\n');
    const pkgRoot = path.join(fakeHome, 'codebuddy-pkg');
    fs.mkdirSync(path.join(pkgRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: '1.2.3' }));
    fs.writeFileSync(path.join(pkgRoot, 'product.json'), JSON.stringify({ productName: 'CodeBuddy', dataFolderName: '.codebuddy' }));
    fs.writeFileSync(path.join(pkgRoot, 'dist', 'codebuddy.js'), 'bundle');
    writeExecutable(path.join(pkgRoot, 'bin', 'codebuddy'), '#!/usr/bin/env node\nconsole.log("1.2.3");\n');
    fs.symlinkSync(path.join(pkgRoot, 'bin', 'codebuddy'), path.join(localBin, 'codebuddy'));
    writeExecutable(path.join(localBin, 'node'), '#!/bin/sh\necho "v22.11.0"\n');
    writeExecutable(path.join(nvmOld, 'customtool'), '#!/bin/sh\necho "old"\n');
    writeExecutable(path.join(nvmNew, 'customtool'), '#!/bin/sh\necho "new"\n');
    fs.mkdirSync(voltaBin, { recursive: true });

    const dirs = agents.standardUserBinDirs(fakeHome);
    const idxNew = dirs.indexOf(nvmNew);
    const idxOld = dirs.indexOf(nvmOld);
    assert.ok(idxNew !== -1 && idxOld !== -1 && idxNew < idxOld, 'newest nvm node version must precede older versions');
    assert.ok(dirs.includes(localBin));
    assert.ok(dirs.includes(voltaBin));

    // Explicit pathEnv isolation: empty, delimiter-only, or explicit dir must NEVER fall back to user bins.
    assert.equal(agents.findBin('claude', ''), '');
    assert.equal(agents.findBin('claude', path.delimiter), '');
    assert.equal(agents.findBin('claude', '/nonexistent-openbot-path'), '');
    const isolatedEmptyCatalog = new ExecutorCatalog({ env: {}, runtime: agents });
    const isolatedList = await isolatedEmptyCatalog.list();
    assert.equal(isolatedList.executors.find(row => row.id === 'agent:claude')?.available, false);

    // Enriched default Finder minimal PATH inside detectAgents & ExecutorCatalog.
    const finderEnv = { HOME: fakeHome, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
    const enrichedPath = agents.enrichPathEnv(finderEnv.PATH, fakeHome);
    assert.equal(agents.findBin('customtool', enrichedPath), path.join(nvmNew, 'customtool'));

    const detected = await agents.detectAgents({ pathEnv: finderEnv.PATH, env: finderEnv });
    const claudeDetected = detected.find(row => row.id === 'claude');
    assert.equal(claudeDetected?.installed, true);
    assert.equal(claudeDetected?.path, path.join(localBin, 'claude'));

    const catalog = new ExecutorCatalog({ env: finderEnv, runtime: agents });
    const catalogList = await catalog.list();
    assert.equal(catalogList.executors.find(row => row.id === 'agent:claude')?.available, true);

    // Explicit STRICT opt-out preserves pure system PATH.
    const strictDetected = await agents.detectAgents({
      pathEnv: '/nonexistent-strict-only',
      env: { ...finderEnv, PATH: '/nonexistent-strict-only', OPENBOT_STRICT_PATH: '1' }
    });
    assert.equal(strictDetected.find(row => row.id === 'claude')?.installed, false);

    // resolveBuddyLaunch resolves official standalone codebuddy plus node in enriched PATH.
    const buddy = resolveBuddyLaunch('codebuddy', { env: { ...finderEnv, PATH: enrichedPath }, pathEnv: enrichedPath });
    assert.ok(buddy);
    assert.equal(buddy.product, 'codebuddy');
    assert.equal(buddy.path, path.join(pkgRoot, 'bin', 'codebuddy'));
    assert.equal(buddy.command, path.join(localBin, 'node'));
    assert.equal(buddy.version, '1.2.3');

    // Preload bridge exposes unifiedWorkspaceImportSessionProject.
    const preloadSource = fs.readFileSync(path.join(SOURCE_ROOT, 'preload.js'), 'utf8');
    assert.match(preloadSource, /unifiedWorkspaceImportSessionProject:\s*input\s*=>\s*ipcRenderer\.invoke\('unified-workspace:import-session-project',\s*input\)/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('unified-workspace:bind-root forwards valid defaultPath and import-session-project validates, creates, reuses, and attaches Bots', async () => {
  const root = makeTempDir('openbot-import-ipc-');
  const wsDir = path.join(root, 'ws');
  const projDir = path.join(root, 'my-session-repo');
  const filePath = path.join(root, 'plain.txt');
  const symlinkDir = path.join(root, 'repo-symlink');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(filePath, 'hello');
  fs.symlinkSync(projDir, symlinkDir);

  const workspace = createWorkspaceHarness(wsDir);
  const dialogCalls = [];
  const dialogStub = {
    showOpenDialog: async (_win, opts) => {
      dialogCalls.push(opts);
      return { canceled: true, filePaths: [] };
    }
  };
  const handlers = extractMainBindAndImportHandlers(workspace, dialogStub);
  const bindRoot = handlers.get('unified-workspace:bind-root');
  const importSessionProject = handlers.get('unified-workspace:import-session-project');

  try {
    await bindRoot({}, { spaceId: 'personal', scopeRevision: 1, projectId: 'proj_missing', defaultPath: projDir });
    await bindRoot({}, { spaceId: 'personal', scopeRevision: 1, projectId: 'proj_missing', defaultPath: symlinkDir });
    await bindRoot({}, { spaceId: 'personal', scopeRevision: 1, projectId: 'proj_missing', defaultPath: filePath });
    assert.equal(dialogCalls[0].defaultPath, projDir);
    assert.equal(dialogCalls[1].defaultPath, undefined);
    assert.equal(dialogCalls[2].defaultPath, undefined);

    // Rejects invalid cwd values (relative, missing, regular file, symlink) and invalid botId.
    const relRes = await importSessionProject({}, { spaceId: 'personal', scopeRevision: 1, cwd: 'relative/path' });
    assert.equal(relRes.ok, false);
    assert.equal(relRes.code, 'UW_INVALID_INPUT');

    const missRes = await importSessionProject({}, { spaceId: 'personal', scopeRevision: 1, cwd: path.join(root, 'does-not-exist') });
    assert.equal(missRes.ok, false);
    assert.equal(missRes.code, 'UW_ROOT_NOT_FOUND');

    const fileRes = await importSessionProject({}, { spaceId: 'personal', scopeRevision: 1, cwd: filePath });
    assert.equal(fileRes.ok, false);
    assert.equal(fileRes.code, 'UW_ROOT_NOT_DIRECTORY');

    const linkRes = await importSessionProject({}, { spaceId: 'personal', scopeRevision: 1, cwd: symlinkDir });
    assert.equal(linkRes.ok, false);
    assert.equal(linkRes.code, 'UW_ROOT_SYMLINK_REJECTED');

    const badBotRes = await importSessionProject({}, { spaceId: 'personal', scopeRevision: 1, cwd: projDir, botId: 'bot-unknown' });
    assert.equal(badBotRes.ok, false);
    assert.equal(badBotRes.code, 'UW_BOT_REVOKED');

    // First import creates Project + RootBinding and attaches requested Bot.
    const first = await importSessionProject({}, {
      spaceId: 'personal',
      scopeRevision: 1,
      operationId: 'op-import-1',
      cwd: projDir,
      botId: 'bot-alpha'
    });
    assert.equal(first.ok, true);
    assert.equal(first.spaceId, 'personal');
    assert.equal(first.scopeRevision, 1);
    assert.equal(first.reused, false);
    assert.equal(first.project.name, 'my-session-repo');
    assert.equal(first.root.canonicalPath, projDir);
    assert.equal(first.attachedBotId, 'bot-alpha');

    // Second import with trailing slash reuses the exact Project + RootBinding and attaches second Bot cleanly.
    const second = await importSessionProject({}, {
      spaceId: 'personal',
      scopeRevision: 1,
      operationId: 'op-import-2',
      cwd: projDir + path.sep,
      botId: 'bot-beta'
    });
    assert.equal(second.ok, true);
    assert.equal(second.reused, true);
    assert.equal(second.project.id, first.project.id);
    assert.equal(second.root.id, first.root.id);
    assert.equal(second.attachedBotId, 'bot-beta');

    const state = workspace.state({ spaceId: 'personal', scopeRevision: 1 });
    assert.equal(state.projects.filter(p => p.id === first.project.id).length, 1);
    const alphaRef = workspace.botReference('personal', 'bot-alpha');
    const alphaRels = workspace.repository.queryRelations({ spaceId: 'personal', ref: alphaRef });
    assert.ok(alphaRels.some(r => r.predicate === 'bot_participates_project' && r.objectRef.id === first.project.id));
    assert.ok(alphaRels.some(r => r.predicate === 'bot_links_project_root' && r.objectRef.id === first.root.id));
  } finally {
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('previewProjects lists live Bots before workspace.state() and 1-step importProjects attaches selected Bot', async () => {
  const root = makeTempDir('openbot-dpi-1step-');
  const wsDir = path.join(root, 'ws');
  const hostDir = path.join(root, 'host');
  const scanDir = path.join(root, 'workspace-scan');
  const gitRepoDir = path.join(scanDir, 'alpha-service');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(hostDir, { recursive: true });
  fs.mkdirSync(gitRepoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: gitRepoDir });
  fs.writeFileSync(path.join(gitRepoDir, 'README.md'), '# Alpha\n');

  const workspace = createWorkspaceHarness(wsDir);
  const host = new LocalDiscoveryHost({
    dir: hostDir,
    authorize: scope => scope?.spaceId === 'personal',
    getBots: () => [{ id: 'bot-alpha', name: 'Alpha Bot' }]
  });
  const scope = { spaceId: 'personal', scopeRevision: 1 };

  try {
    await host.chooseRoots(scope, [scanDir]);
    await host.scan(scope, []);
    await host.job;
    // Note: workspace.state() has NOT been called yet (BotInstanceRef entities unprojected).
    assert.equal(workspace.repository.listEntities({ spaceId: 'personal', type: 'BotInstanceRef' }).length, 0);

    const preview = host.previewProjects(scope, workspace);
    assert.equal(preview.projects.length, 1);
    assert.equal(preview.projects[0].name, 'Alpha');
    assert.equal(preview.bots.length, 2, 'visible bots must be shown without pre-projecting BotInstanceRef');

    const chosenBot = preview.bots.find(b => b.name === 'Alpha Bot');
    assert.ok(chosenBot);

    const receipt = await host.importProjects(scope, workspace, {
      scanId: preview.scanId,
      operationId: 'op-1step-import',
      projects: [{
        projectId: preview.projects[0].id,
        rootPaths: preview.projects[0].roots.map(r => r.path),
        botRef: chosenBot.ref
      }]
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.projects.length, 1);
    assert.equal(receipt.projects[0].botId, 'bot-alpha');
  } finally {
    await host.close();
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildHistoryDigest and continueHistory emit Tier-1 structured digest, preserve untrusted contracts, and link imported session project + participatingBotId', async () => {
  const root = makeTempDir('openbot-digest-');
  const wsDir = path.join(root, 'ws');
  const repoDir = path.join(root, 'target-app');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const digest = buildHistoryDigest({
    runtime: 'claude',
    cwd: repoDir,
    title: 'Fix auth middleware',
    readCoverage: { status: 'complete', pagesRead: 1, messagesIncluded: 5, charactersIncluded: 400, hasMore: false, reason: null },
    messages: [
      { role: 'user', text: 'Inspect src/auth/session.js and check https://example.com/docs/ignore.js plus application/json headers.' },
      { role: 'assistant', text: 'Found token expiry bug in src/auth/session.js and updated test/auth.test.js.' },
      { role: 'user', text: 'Also verify src/auth/session.js edge cases in main.js and preload.js.' },
      { role: 'assistant', text: 'Added refresh lock inside src/auth/session.js and verified all tests pass.' },
      { role: 'user', text: 'Now add audit log output in src/audit/log.js.' }
    ]
  });
  assert.equal(digest.sourceRuntime, 'claude');
  assert.equal(digest.sourceLabel, 'Claude Code');
  assert.equal(digest.cwd, repoDir);
  assert.equal(digest.messageCount, 5);
  assert.match(digest.firstUserGoal, /Inspect src\/auth\/session\.js/);
  assert.equal(digest.recentUserTurns.length, 3);
  assert.equal(digest.recentAssistantTurns.length, 2);
  assert.ok(digest.touchedPaths.includes('src/auth/session.js'));
  assert.ok(digest.touchedPaths.includes('test/auth.test.js'));
  assert.ok(digest.touchedPaths.includes('src/audit/log.js'));
  assert.ok(!digest.touchedPaths.some(p => p.includes('example.com')));
  assert.ok(!digest.touchedPaths.includes('application/json'));
  assert.match(digest.summaryMarkdown, /原会话目标/);
  assert.match(digest.summaryMarkdown, /原工作目录/);
  assert.match(digest.summaryMarkdown, /最近进展与关键结论/);
  assert.match(digest.summaryMarkdown, /涉及文件/);
  assert.match(digest.summaryMarkdown, /待续事项/);

  const workspace = createWorkspaceHarness(wsDir);
  workspace.readAgentHistory = async ({ sourceId, threadId }) => ({
    readOnly: true,
    thread: {
      id: threadId,
      sourceId,
      sourceType: 'claude',
      cwd: repoDir,
      title: 'Line1\nLine2 fix token refresh'
    },
    coverage: { status: 'complete' },
    nextCursor: null,
    items: [
      { id: 'm1', kind: 'user', text: 'Refactor src/worker.js to stop leaking handles', timestamp: 1700000001000 },
      { id: 'm2', kind: 'assistant', text: 'Updated src/worker.js cleanup hook and test/worker.test.js', timestamp: 1700000002000 }
    ]
  });

  const handlers = extractMainBindAndImportHandlers(workspace, { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) });
  const importSessionProject = handlers.get('unified-workspace:import-session-project');
  const imported = await importSessionProject({}, {
    spaceId: 'personal',
    scopeRevision: 1,
    operationId: 'op-import-exec',
    cwd: repoDir,
    botId: 'bot-beta'
  });
  assert.equal(imported.ok, true);

  const pcs = new ProjectConversationService({
    workspace,
    authorizeScope: async () => true,
    getConversationBot: async () => workspace.botReference('personal', 'bot-alpha')
  });

  try {
    // 1. Default excerpt takeover emits digest on entity, message, payload JSON, and reply(), with participatingBotId.
    const excerptReply = await pcs.continueHistory({
      spaceId: 'personal',
      scopeRevision: 1,
      projectId: imported.project.id,
      operationId: 'op-excerpt-1',
      sourceId: 'claude-source-main',
      sourceThreadId: 'session-123',
      explicitSelection: true,
      participatingBotId: 'bot-beta',
      title: 'Multiline\nsession title'
    });
    assert.equal(excerptReply.ok, true);
    assert.equal(excerptReply.mode, 'history-handoff');
    assert.equal(excerptReply.nativeResume, false);
    assert.equal(excerptReply.entity.title, 'Multiline session title');
    assert.equal(excerptReply.entity.participatingBotRef.id, workspace.botReference('personal', 'bot-beta').id);
    assert.equal(excerptReply.handoffDigest.sourceRuntime, 'claude');
    assert.equal(excerptReply.handoffDigest.cwd, repoDir);
    assert.ok(excerptReply.handoffDigest.touchedPaths.includes('src/worker.js'));
    assert.deepEqual(excerptReply.entity.historyHandoff.digest, excerptReply.handoffDigest);

    const msgs = workspace.transcripts.read({ spaceId: 'personal', threadId: excerptReply.threadId }).messages;
    assert.equal(msgs[0].role, 'user');
    assert.equal(msgs[0].untrusted, true);
    assert.match(msgs[0].text, /不可信引用/);
    const jsonLine = msgs[0].text.slice(msgs[0].text.indexOf('\n') + 1);
    const parsedPayload = JSON.parse(jsonLine);
    assert.deepEqual(parsedPayload.digest, excerptReply.handoffDigest);
    assert.deepEqual(msgs[0].historyHandoff.digest, excerptReply.handoffDigest);

    // 2. Execute takeover succeeds seamlessly with the project imported by import-session-project.
    const execReply = await pcs.continueHistory({
      spaceId: 'personal',
      scopeRevision: 1,
      projectId: imported.project.id,
      operationId: 'op-exec-1',
      sourceId: 'claude-source-main',
      sourceThreadId: 'session-123',
      explicitSelection: true,
      mode: 'execute',
      executionChoice: 'agent:claude',
      participatingBotId: 'bot-beta',
      title: 'Continue\nin Studio'
    });
    assert.equal(execReply.ok, true);
    assert.equal(execReply.mode, 'history-execution-pending');
    assert.equal(execReply.nativeResume, false);
    assert.equal(execReply.entity.participatingBotRef.id, workspace.botReference('personal', 'bot-beta').id);
    assert.equal(execReply.handoffDigest.cwd, repoDir);
    assert.match(execReply.handoffDigest.summaryMarkdown, /src\/worker\.js/);

    // 3. Verify main.js local-discovery:action passes participatingBotId forward.
    const mainSource = fs.readFileSync(path.join(SOURCE_ROOT, 'main.js'), 'utf8');
    assert.match(mainSource, /participatingBotId:\s*input\.participatingBotId/);
  } finally {
    await workspace.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('personal 1-on-1 settings scope messaging clarifies private chat vs org group chat and excludes space-instance memory/files tools', async () => {
  const { snapshotBotSettings } = require('../src/workspace-bot-instance');
  const { defaultProfile } = require('../src/workspace-meta-profile');
  const state = {
    primaryBotId: 'owner',
    bots: [
      { id: 'owner', name: 'Owner', persona: 'p', memory: {}, messages: [], files: [] },
      { id: 'lead', name: 'Lead', persona: 'p', memory: {}, messages: [], files: [] }
    ]
  };
  const organization = {
    primaryBotId: 'owner',
    botIds: ['owner', 'lead'],
    spaces: [{ id: 'A', name: 'Alpha', leaderBotId: 'lead', memberBotIds: ['lead', 'owner'], groupConversationId: 'group:A' }]
  };
  const settingsService = createAgentSettingsService({
    getState: () => state,
    getOrganization: () => organization,
    readClass: botId => ({ revision: 0, profile: snapshotBotSettings(state.bots.find(b => b.id === botId)) }),
    updateClass: () => ({ revision: 1, profile: {} }),
    readInstance: req => ({ spaceId: req.spaceId, botId: req.botId, instanceId: 'inst-1', revision: 1, profile: {} }),
    updateInstance: () => ({ revision: 2, profile: {} }),
    listInstances: () => [],
    readWorkspace: () => ({ revision: 0, profile: defaultProfile('Alpha'), bindings: {} }),
    updateWorkspace: () => ({ revision: 1, profile: {}, bindings: {} }),
    readPreferences: () => ({ revision: 0, showProgress: true }),
    updatePreferences: () => ({ revision: 1, showProgress: true }),
    loadSource: async () => ({ kind: 'bot-settings', profile: {}, source: { kind: 'json', sha256: 'a'.repeat(64) }, ignoredFields: [] }),
    approve: async () => true,
    audit: async () => {},
    plugins: { getCatalog: () => [], list: () => ({ packages: [] }), inspect: () => ({ revision: 0, plugins: [] }) },
    readMemory: () => [],
    writeMemory: () => ({ ok: true }),
    instanceFiles: async () => ({ items: [] })
  });

  // 1. Personal 1-on-1 private chat (spaceId: null, mode: 'private'): never mislabels as group chat.
  const personalDeps = settingsService.depsFor({ botId: 'lead', spaceId: null, mode: 'private' });
  await assert.rejects(
    () => personalDeps.settingsMemory({ action: 'read' }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message) && /并非群聊/.test(err.message)
  );
  await assert.rejects(
    () => personalDeps.settingsFiles({ action: 'list' }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /个人 1 对 1 私聊/.test(err.message) && /并非群聊/.test(err.message)
  );
  const personalMemDescribe = await personalDeps.settingsDescribe({ actionId: 'memory.read' });
  assert.equal(personalMemDescribe.items[0].status, 'denied');
  assert.match(personalMemDescribe.items[0].reason, /个人 1 对 1 私聊/);
  assert.match(personalMemDescribe.items[0].reason, /并非群聊/);

  // 2. Actual org group chat (spaceId: 'A', mode: 'group'): explicitly reports group chat restriction.
  const groupDeps = settingsService.depsFor({ botId: 'lead', spaceId: 'A', mode: 'group' });
  await assert.rejects(
    () => groupDeps.settingsMemory({ action: 'read' }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /群聊/.test(err.message) && !/并非群聊/.test(err.message)
  );
  await assert.rejects(
    () => groupDeps.settingsFiles({ action: 'list' }),
    err => err.code === 'SETTINGS_SCOPE_DENIED' && /群聊/.test(err.message) && !/并非群聊/.test(err.message)
  );
  const groupMemDescribe = await groupDeps.settingsDescribe({ actionId: 'memory.read' });
  assert.equal(groupMemDescribe.items[0].status, 'denied');
  assert.match(groupMemDescribe.items[0].reason, /群聊/);
  assert.doesNotMatch(groupMemDescribe.items[0].reason, /并非群聊/);

  // 3. Tool definitions and personal allowedTools exposure.
  assert.equal(SETTINGS_TOOL_NAMES.length, 10);
  assert.equal(PERSONAL_SETTINGS_TOOL_NAMES.includes('settings_memory'), false);
  assert.equal(PERSONAL_SETTINGS_TOOL_NAMES.includes('settings_files'), false);
  assert.equal(PERSONAL_SETTINGS_TOOL_NAMES.length, 8);
  const defs = createSettingsTools({ RISK: { safe: 'safe', confirm: 'confirm' }, failure: (m, c) => Object.assign(new Error(m), { code: c }) });
  const memDef = defs.find(d => d.name === 'settings_memory');
  const fileDef = defs.find(d => d.name === 'settings_files');
  assert.match(memDef.desc, /spaceId !== null/);
  assert.match(fileDef.desc, /spaceId !== null/);

  const mainSource = fs.readFileSync(path.join(SOURCE_ROOT, 'main.js'), 'utf8');
  assert.match(mainSource, /allowedTools:\s*\[\.\.\.PERSONAL_SETTINGS_TOOL_NAMES,/);
  assert.doesNotMatch(mainSource, /allowedTools:\s*\[\.\.\.SETTINGS_TOOL_NAMES,/);
});
