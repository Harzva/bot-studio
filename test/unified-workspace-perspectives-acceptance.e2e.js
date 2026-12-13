#!/usr/bin/env node
'use strict';

// Isolated EX12–EX16 acceptance for the linked-perspectives experiment.
// Owned profile, owned Codex home, owned workspace repository and one small
// owned file root. No model, executor, provider or external request is used.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { UnifiedWorkspaceService, stableId } = require('../src/unified-workspace-service');
const { openUnifiedThreadStore } = require('../src/unified-thread-store');
const { prepareUnifiedProfile, waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose, until } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const canonicalApps = [path.join(os.homedir(), 'Applications', 'OpenBot.app'), '/Users/mac/Applications/Bot Studio.app'].map(p => path.resolve(p));
const selectedApp = process.env.OPENBOT_PERSPECTIVES_UI_APP ? path.resolve(process.env.OPENBOT_PERSPECTIVES_UI_APP) : '';
if (selectedApp && canonicalApps.some(canonicalApp => selectedApp === canonicalApp || selectedApp.startsWith(canonicalApp + path.sep))) {
  throw new Error('Refusing to launch a canonical app from this fixture.');
}
const appExecutable = selectedApp && (selectedApp.endsWith('.app') ? (fs.existsSync(path.join(selectedApp, 'Contents', 'MacOS', 'Bot Studio')) ? path.join(selectedApp, 'Contents', 'MacOS', 'Bot Studio') : path.join(selectedApp, 'Contents', 'MacOS', 'OpenBot')) : selectedApp);
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const evidence = path.resolve(process.env.OPENBOT_PERSPECTIVES_UI_EVIDENCE ||
  path.join('/Volumes/SanDisk/OpenBot/workspace-perspectives-20261108/evidence', 'perspectives-acceptance-' + stamp + '-' + process.pid));
if (fs.existsSync(evidence) && fs.readdirSync(evidence).length) throw new Error('Evidence directory must be fresh: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);

const profile = path.join(evidence, 'owned-profile');
const recovery = profile + '.unified-recovery';
const codexHome = path.join(evidence, 'owned-codex-home');
const fixtureRoot = path.join(evidence, '产品说明');
const secondFixtureRoot = path.join(evidence, '交付资料');
const ownedHome = path.join(evidence, 'owned-home');
const tempDir = path.join(evidence, 'tmp');
for (const dir of [profile, codexHome, fixtureRoot, secondFixtureRoot, ownedHome, tempDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.chmodSync(codexHome, 0o700);
fs.chmodSync(fixtureRoot, 0o700);
const reportPath = path.join(evidence, 'perspectives-acceptance.json');
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.unified-workspace-perspectives-acceptance/1', ok: false,
  evidence, profile, codexHome, fixtureRoot, evidenceType: selectedApp ? 'candidate-app' : 'source-electron',
  targetApp: selectedApp || null,
  sourceFingerprint: { start: sourceStart.sourceSha256, end: null, stable: null },
  checks: [], screenshots: [], pageErrors: [], externalRequests: [], launches: [],
  exits: [], archives: [], startedAt: new Date().toISOString()
};
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
function pass(id, detail = {}) {
  report.checks.push({ id, ok: true, detail });
  console.log('PASS ' + id);
  writeReport();
}

const bots = [
  { id: 'fixture-bot-a', name: '工程负责人 A', avatar: 'orbit', color: '#075bff', model: 'fixture-no-provider', providerId: '', harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'Owned perspective fixture', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } },
  { id: 'fixture-bot-b', name: '协作 BOT B', avatar: 'sprout', color: '#99cd45', model: 'fixture-no-provider', providerId: '', harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'Owned perspective fixture', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } },
  { id: 'fixture-bot-c', name: '执行 BOT C', avatar: 'blob', color: '#ff7a45', model: 'fixture-no-provider', providerId: '', harness: 'legacy', toolsEnabled: false, containerEnabled: false, persona: 'Owned perspective fixture', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }
];
assert.equal(new Store(profile).save({
  bots, activeId: bots[0].id, primaryBotId: bots[0].id, configOpen: false, botMode: 'all', view: 'chat',
  workspacePerspectiveExperiment: true, sidebarNavigationMode: 'focused', sidebarViews: ['bots'],
  shared: { files: [], skills: [] }
}).ok, true);
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }) + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(fixtureRoot, '工程说明.txt'), 'Owned perspective fixture file.\n\n工程甲 · 交付说明\n\n目标   让工程成员从会话找到对应目录和文件。\n验收   检查两套入口打开同一文件版本。\n记录   相同文件路径使用同一文件引用。\n', { mode: 0o600 });
fs.writeFileSync(path.join(secondFixtureRoot, '交付计划.md'), 'Owned second project plan.\n\n# 工程乙 · 交付计划\n\n- 确认资料目录和文件清单\n- 对照会话中约定的验收条件\n- 记录本次交付及后续事项\n', { mode: 0o600 });

function createCodexHome() {
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true, mode: 0o700 });
  const state = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);`);
  const history = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  history.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
  const now = Math.floor(Date.now() / 1000);
  const projects = [
    { id: 'fixture-project-alpha', name: '原生工程甲' },
    { id: 'fixture-project-beta', name: '原生工程乙' }
  ];
  projects.forEach((project, index) => {
    state.prepare('INSERT INTO projects VALUES(?,?,?)').run(project.id, project.name, index);
    state.prepare('INSERT INTO project_roots VALUES(?,?,?)').run(project.id, 0, fs.realpathSync(fixtureRoot));
  });
  const insertThread = state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const insertItem = history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  const threads = [
    { id: 'native-thread-1', title: '同名会话', projectId: 'fixture-project-alpha' },
    { id: 'native-thread-2', title: '同名会话', projectId: 'fixture-project-alpha' },
    { id: 'native-thread-3', title: '同名会话', projectId: 'fixture-project-beta' }
  ];
  threads.forEach((thread, index) => {
    const rolloutPath = path.join(codexHome, 'sessions', 'rollout-' + thread.id + '.jsonl');
    fs.writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: thread.id } }) + '\n', { mode: 0o600 });
    insertThread.run(thread.id, rolloutPath, thread.projectId, thread.title, thread.title,
      now - 300 + index, now + index, 'fixture-model', 'fixture-provider', fs.realpathSync(fixtureRoot),
      'cli', 'paginated', 0);
  });
  for (const thread of threads.slice(0, 2)) {
    insertItem.run(thread.id, 'fixture-turn', 'fixture-user', 1, Date.now(),
      JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: thread === threads[0] ? '原生任务会话的只读问题。' : '请核对这条会话的来源。' }] }), 'userMessage', 1);
    insertItem.run(thread.id, 'fixture-turn', 'fixture-assistant', 2, Date.now() + 1,
      JSON.stringify({ type: 'agentMessage', text: thread === threads[0] ? '原生任务会话的只读答复。' : '已按原生历史记录核对。' }), 'agentMessage', 2);
  }
  state.close(); history.close();
  return 'codex-source-' + crypto.createHash('sha256').update(fs.realpathSync(codexHome)).digest('hex').slice(0, 32);
}
const nativeSourceId = createCodexHome();
const nativeThreadId = name => nativeSourceId + ':thread:' + name;

async function seedWorkspace() {
  const snapshot = { bots, spaces: [], instances: [], legacyTasks: [] };
  const service = new UnifiedWorkspaceService({
    dir: path.join(profile, 'unified-workspace'), startupSpaceIds: ['personal'],
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(bots.find(bot => bot.id === botId) || null),
    getLegacyMessages: () => [],
    describeExecution: () => ({ adapterId: 'fixture-executor', hostId: 'local', transport: 'fixture', requestedModel: null, resolvedModel: null, providerId: null }),
    execute: async () => { throw new Error('The perspective acceptance fixture must never execute a task'); },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  try {
    await service.files.ready();
    service.state({ spaceId: 'personal', scopeRevision: 1 });
    const project = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-project-perspectives',
      action: 'createProject', name: '工程甲', description: 'Perspective role fixture' }).entity;
    const secondProject = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-project-second',
      action: 'createProject', name: '工程乙', description: 'Second perspective folder fixture' }).entity;
    const projectWithoutFolder = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-project-awaiting-folder',
      action: 'createProject', name: '待绑定目录的工程' }).entity;
    const firstTask = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-task-alpha',
      action: 'createTask', ownerBotRef: service.botReference('personal', bots[2].id), goal: '同名会话',
      primaryProjectId: project.id }).entity;
    const secondTask = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-task-beta',
      action: 'createTask', ownerBotRef: service.botReference('personal', bots[1].id), goal: '同名会话',
      primaryProjectId: project.id }).entity;
    const actorRef = { sourceType: 'fixture-owner', storeId: 'trusted-repo-seed', nativeId: 'owner' };
    const put = (operationId, entity) => service.repository.putEntity({
      spaceId: 'personal', operationId, actorRef, entity, expectedRevision: 0
    }).results[0].entity;
    const ref = entity => ({ type: entity.type, id: entity.id });
    const botRef = id => service.botReference('personal', id);
    const continuation = thread => ({ sourceId: nativeSourceId, sourceThreadId: nativeThreadId(thread),
      nativeThreadId: thread, cwd: fs.realpathSync(fixtureRoot), home: fs.realpathSync(codexHome),
      homeIdentity: 'owned-fixture', model: 'fixture-model', mode: 'fork',
      selectionEvidence: { kind: 'explicit-owner-selection', operationId: 'fixture-native-' + thread } });
    const firstThread = put('fixture-thread-alpha', {
      type: 'Thread', id: 'fixture-task-thread-alpha', kind: 'task', title: '同名会话',
      botRef: botRef(bots[2].id), participatingBotRef: botRef(bots[1].id),
      primaryTaskId: firstTask.id, primaryProjectId: project.id,
      messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 'fixture-task-thread-alpha' },
      creator: { kind: 'human', id: 'human:fixture-owner', name: '验收用户', avatar: '', color: '',
        actorRef, evidence: { kind: 'fixture-recorded-creator' } },
      nativeContinuation: continuation('native-thread-1')
    });
    const virtualExecutorId = stableId('threadexec', 'personal', 'fixture-task-thread-beta');
    put('fixture-virtual-executor', {
      type: 'BotInstanceRef', id: virtualExecutorId, botId: 'thread_exec_fixture-task-thread-beta',
      instanceId: 'thread_exec_fixture-task-thread-beta', name: '会话执行器',
      executionThreadId: 'fixture-task-thread-beta', identityStatus: 'resolved'
    });
    put('fixture-thread-beta', {
      type: 'Thread', id: 'fixture-task-thread-beta', kind: 'task', title: '同名会话',
      botRef: { type: 'BotInstanceRef', id: virtualExecutorId },
      participatingBotRef: botRef(bots[1].id), primaryTaskId: secondTask.id, primaryProjectId: project.id,
      messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 'fixture-task-thread-beta' }
    });
    put('fixture-thread-empty', {
      type: 'Thread', id: 'fixture-task-thread-empty', kind: 'task', title: '无 BOT 会话',
      messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 'fixture-task-thread-empty' }
    });
    put('fixture-thread-legacy', {
      type: 'Thread', id: 'fixture-legacy-thread', kind: 'legacy-task', title: '历史任务记录甲',
      botRef: botRef(bots[1].id), primaryTaskId: secondTask.id,
      messageSourceRef: { sourceType: 'unified-thread', storeId: 'personal', nativeId: 'fixture-legacy-thread' }
    });
    put('fixture-run-alpha-1', {
      type: 'Run', id: 'fixture-run-alpha-1', threadId: firstThread.id, taskRef: ref(firstTask),
      projectRef: ref(project), executorBotRef: botRef(bots[2].id), adapterId: 'fixture-executor-c',
      hostId: 'local', status: 'running', startedAt: new Date().toISOString()
    });
    put('fixture-run-alpha-2', {
      type: 'Run', id: 'fixture-run-alpha-2', threadId: firstThread.id, taskRef: ref(firstTask),
      projectRef: ref(project), executorBotRef: botRef(bots[2].id), adapterId: 'fixture-executor-c2',
      hostId: 'local', status: 'done', startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString()
    });
    const state = service.state({ spaceId: 'personal', scopeRevision: 1 });
    const dailyB = state.threads.find(thread => thread.kind === 'daily' && thread.botRef?.id === botRef(bots[1].id).id);
    assert.ok(dailyB, 'daily B thread must be projected before attaching the native identity');
    const strip = entity => {
      const { spaceId, schemaVersion, revision, createdAt, updatedAt, archivedAt, deletedAt, ...rest } = entity;
      return rest;
    };
    service.repository.putEntity({ spaceId: 'personal', operationId: 'fixture-daily-native', actorRef,
      entity: { ...strip(dailyB), nativeContinuation: continuation('native-thread-3') },
      expectedRevision: dailyB.revision });
    put('fixture-run-daily-b', {
      type: 'Run', id: 'fixture-run-daily-b', threadId: dailyB.id,
      executorBotRef: botRef(bots[1].id), adapterId: 'fixture-daily-executor',
      hostId: 'local', status: 'done', startedAt: new Date().toISOString(), endedAt: new Date().toISOString()
    });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-task-daily',
      action: 'relate', subjectRef: ref(firstTask), predicate: 'task_uses_thread', objectRef: ref(dailyB) });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-task-thread',
      action: 'relate', subjectRef: ref(firstTask), predicate: 'task_uses_thread', objectRef: ref(firstThread) });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-owner-a',
      action: 'relate', subjectRef: botRef(bots[0].id), predicate: 'bot_owns_project', objectRef: ref(project) });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-collab-b',
      action: 'relate', subjectRef: botRef(bots[1].id), predicate: 'bot_participates_project', objectRef: ref(project) });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-participant-b',
      action: 'relate', subjectRef: botRef(bots[1].id), predicate: 'bot_participates_thread', objectRef: ref(firstThread) });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-owner-a-second',
      action: 'relate', subjectRef: botRef(bots[0].id), predicate: 'bot_owns_project', objectRef: ref(secondProject) });
    service.command({ spaceId: 'personal', scopeRevision: 1, operationId: 'fixture-relate-b-awaiting-folder',
      action: 'relate', subjectRef: botRef(bots[1].id), predicate: 'bot_owns_project', objectRef: ref(projectWithoutFolder) });
    const bound = service.bindRoot({ spaceId: 'personal', scopeRevision: 1,
      operationId: 'fixture-root-perspectives', projectId: project.id }, fixtureRoot).entity;
    const boundSecond = service.bindRoot({ spaceId: 'personal', scopeRevision: 1,
      operationId: 'fixture-root-perspectives-second', projectId: secondProject.id }, secondFixtureRoot).entity;
    await service.files.startIndex({ spaceId: 'personal', rootId: bound.id, scopeRevision: 1 });
    const tree = await service.files.tree({ spaceId: 'personal', rootId: bound.id, scopeRevision: 1, limit: 20 });
    assert.ok(tree.items.some(item => item.name === '工程说明.txt'));
    return { projectId: project.id, firstThreadId: firstThread.id, secondThreadId: 'fixture-task-thread-beta',
      emptyThreadId: 'fixture-task-thread-empty', legacyThreadId: 'fixture-legacy-thread',
      firstTaskId: firstTask.id, rootId: bound.id, secondProjectId: secondProject.id, secondRootId: boundSecond.id,
      projectWithoutFolderId: projectWithoutFolder.id };
  } finally {
    await service.close();
  }
}
(async () => {
const fixture = await seedWorkspace();

const prefs = openUnifiedThreadStore({ dir: path.join(profile, 'unified-workspace', 'transcripts'), authorize: () => true });
const seeded = prefs.savePreferences({ spaceId: 'personal', operationId: 'fixture-enable-history',
  patch: { codexHistoryEnabled: true, agentHistoryEnabled: false, experimentalMainPerspective: 'bots' } });
assert.equal(seeded.ok, true);

const env = { ...process.env };
const sensitive = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || sensitive.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME'].includes(key)) delete env[key];
}
Object.assign(env, {
  OPENBOT_USERDATA: profile,
  OPENBOT_ACCOUNT_URL: '',
  HOME: ownedHome, USERPROFILE: ownedHome, TMPDIR: tempDir, PATH: '/usr/bin:/bin',
  OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
  OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify([codexHome]),
  OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify([{ runtime: 'codex', path: codexHome, label: 'Codex · owned' }])
});

let app, page, processExit;
async function launchOwnedApp() {
  app = await _electron.launch({ executablePath: appExecutable || require('electron'), args: [
    ...(appExecutable ? [] : [root]), '--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver'],
    cwd: root, env, timeout: 45000 });
  processExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await until(() => app.windows().find(candidate => candidate.url().endsWith('/renderer/index.html')), 'isolated main Electron renderer', 30000);
  page.setDefaultTimeout(15000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
  await page.locator('#chat-input').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#btn-workspace-perspective')?.hidden === false);
  const identity = await app.evaluate(({ app, BrowserWindow }) => ({
    userData: app.getPath('userData'), appPath: app.getAppPath(), pid: process.pid,
    packaged: app.isPackaged, windowCount: BrowserWindow.getAllWindows().length
  }));
  assert.equal(identity.userData, profile);
  assert.equal(identity.packaged, Boolean(selectedApp));
  if (selectedApp) assert.ok(identity.appPath.startsWith(path.join(selectedApp, 'Contents', 'Resources')));
  else assert.equal(identity.appPath, root);
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setSize(1440, 940); win.show(); });
  report.launches.push(identity);
}

async function closeApp() {
  if (!app) return;
  const closing = app;
  const proof = await gracefulClose(closing, evidence, { timeoutMs: 45000 });
  report.closeProofs = (report.closeProofs || []).concat(proof);
  const exit = await Promise.race([processExit, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  report.exits.push(exit);
  if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Electron did not exit normally: ' + JSON.stringify(exit));
  app = null;
  report.archives.push(await waitForProfileArchive({ home: profile, archiveRoot: recovery, timeoutMs: 60000 }));
}

async function currentView() {
  return page.evaluate(() => document.body.dataset.ouwView || '');
}
async function clickPerspective() {
  const button = page.locator('#btn-workspace-perspective');
  await button.click();
  await page.waitForTimeout(120);
}
async function goTo(view) {
  for (let index = 0; index < 4; index += 1) {
    if (await currentView() === view) return;
    await clickPerspective();
  }
  throw new Error('Unable to reach perspective ' + view);
}
async function assertPerspectiveIcon(expected) {
  const visible = await page.locator('#btn-workspace-perspective [data-perspective-icon]').evaluateAll(nodes =>
    nodes.filter(node => node.getClientRects().length > 0).map(node => node.dataset.perspectiveIcon));
  assert.deepEqual(visible, [expected], 'only the current perspective glyph occupies the rail');
}
async function workspaceState() {
  for (let revision = 0; revision < 16; revision += 1) {
    const state = await page.evaluate(async ({ spaceId, scopeRevision }) =>
      window.grokbot.unifiedWorkspaceState({ spaceId, scopeRevision }), { spaceId: 'personal', scopeRevision: revision });
    if (state?.ok) return state;
  }
  throw new Error('Real unified-workspace state did not return');
}
async function workspaceDetail(ref) {
  const state = await workspaceState();
  const detail = await page.evaluate(async input => window.grokbot.unifiedWorkspaceDetail(input),
    { spaceId: 'personal', scopeRevision: state.scopeRevision, ref });
  assert.equal(detail.ok, true, JSON.stringify(detail));
  return detail;
}
async function settle() {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function screenshot(name) {
  const file = path.join(evidence, name + '.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push(file);
}

async function waitNativeRows(minimum) {
  await page.waitForFunction(count => {
    const section = document.querySelector('[data-ouw-task-session-list]');
    if (!section) return false;
    return section.querySelectorAll('[data-ouw-experiment-native-task]').length >= count;
  }, minimum, { timeout: 20000 });
}
async function taskRows() {
  return page.evaluate(() => Array.from(document.querySelectorAll('[data-ouw-experiment-task-thread]'))
    .map(node => ({ id: node.dataset.ouwExperimentTaskThread, text: String(node.innerText || '') })));
}

try {
  await prepareUnifiedProfile({ home: profile, archiveRoot: recovery, upgradeOwnerStores: true, isBoundaryHeld: () => !app });
  await launchOwnedApp();
  assert.equal(await page.evaluate(() => document.body.dataset.workspacePerspectiveExperiment), 'true');
  const sidebar = page.locator('#sidebar');
  const sidebarWidth = () => sidebar.evaluate(node => Math.round(node.getBoundingClientRect().width));
  const sidebarToggle = page.locator('#btn-toggle-sidebar');
  const resizeHandle = page.locator('#sidebar-resize-handle');
  const collapseShortcut = process.platform === 'darwin' ? 'Shift+Meta+s' : 'Control+Shift+s';
  await goTo('bots');
  await assertPerspectiveIcon('bots');
  await page.keyboard.press(collapseShortcut);
  assert.equal(await sidebarWidth(), 60);
  await goTo('projects');
  await assertPerspectiveIcon('projects');
  assert.ok(await sidebarWidth() >= 248, 'linked Session expands a saved 60px sidebar');
  assert.equal(await sidebarToggle.isVisible(), false);
  const linkedWidth = await sidebarWidth();
  await page.keyboard.press(collapseShortcut);
  await resizeHandle.press('Shift+ArrowLeft');
  assert.ok(await sidebarWidth() >= 248, 'keyboard resizing cannot make linked Session compact');
  assert.equal(await page.evaluate(() => localStorage.getItem('openbot.sidebar.width.v1')), '60');
  await goTo('files');
  await assertPerspectiveIcon('files');
  assert.equal(await sidebarWidth(), 60, 'leaving Session restores the saved sidebar preference');
  assert.equal(await page.locator('#ouw-list-panel').isVisible(), false);
  await goTo('projects');
  assert.equal(await sidebarWidth(), linkedWidth);
  pass('Linked Session keeps a readable sidebar and restores the other views', { linkedWidth, otherViewWidth: 60 });
  pass('Perspective rail shows one glyph for each active view');
  await waitNativeRows(2);
  await settle();

  const rows = await taskRows();
  const byId = new Map(rows.map(row => [row.id, row]));
  assert.ok(byId.has(fixture.firstThreadId));
  assert.ok(byId.has(fixture.secondThreadId));
  assert.ok(byId.has(fixture.emptyThreadId));
  assert.equal(rows.filter(row => row.text.includes('同名会话')).length >= 2, true, 'same-title task identities stay separate');
  assert.ok(byId.has(fixture.legacyThreadId), 'historical task sessions remain accessible in the flat list');
  const stateBeforeNative = await workspaceState();
  assert.equal(stateBeforeNative.threads.some(thread => thread.kind === 'daily' && rows.some(row => row.id === thread.id)), false,
    'daily chats must never enter the task-session list');
  assert.match(byId.get(fixture.firstThreadId).text, /Codex/);
  assert.match(byId.get(fixture.secondThreadId).text, /协作 BOT B/);
  assert.doesNotMatch(byId.get(fixture.secondThreadId).text, /threadexec_/);
  const mergedSession = page.locator('[data-ouw-experiment-task-thread="' + fixture.firstThreadId + '"]');
  const botSession = page.locator('[data-ouw-experiment-task-thread="' + fixture.secondThreadId + '"]');
  const unknownSession = page.locator('[data-ouw-experiment-task-thread="' + fixture.emptyThreadId + '"]');
  assert.equal(await mergedSession.locator('.ouw-session-source-avatar img[src$="agent-logos/codex.svg"]').count(), 1);
  const mergedLabel = await mergedSession.locator('.ouw-thread-row').getAttribute('aria-label');
  assert.match(mergedLabel, /Codex/);
  assert.match(mergedLabel, /会话参与 · 协作 BOT B/);
  assert.match(mergedLabel, /归属 · 执行 BOT C/);
  assert.equal(await botSession.locator('.ouw-session-source-avatar [data-avatar="sprout"]').count(), 1,
    'the session uses its participating Bot’s configured avatar');
  assert.match(await botSession.locator('.ouw-thread-row').getAttribute('aria-label'), /协作 BOT B/);
  assert.equal(await unknownSession.locator('.ouw-creator-avatar[data-creator-kind="unknown"]').count(), 1);
  const flatSessions = page.locator('[data-ouw-task-session-list]');
  const legacySession = flatSessions.locator('[data-ouw-experiment-task-thread="' + fixture.legacyThreadId + '"] .ouw-thread-row');
  assert.match(await legacySession.getAttribute('aria-label'), /, 历史记录(?:,|$)/);
  assert.equal(await page.locator('.ouw-experiment-project-group,.ouw-experiment-history,.ouw-experiment-native-tasks').count(), 0);
  assert.equal(await flatSessions.locator(':scope > .ouw-task-session-item').count(), rows.length + 2);
  const sortControl = page.locator('select[data-ouw-session-sort]');
  assert.equal(await sortControl.inputValue(), 'agent');
  const flatItems = flatSessions.locator(':scope > .ouw-task-session-item');
  const agentKeys = await flatItems.evaluateAll(items => items.map(row => row.dataset.ouwSessionAgent));
  assert.ok(new Set(agentKeys.filter(Boolean)).size >= 2, 'the list recognizes different originating identities');
  const bands = agentKeys.filter((key, index) => !index || agentKeys[index - 1] !== key);
  assert.equal(new Set(bands).size, bands.length, 'matching Agent rows appear contiguously');
  await mergedSession.evaluate(node => { window.__ownedSessionRow = node; });
  await sortControl.focus();
  await sortControl.selectOption('project');
  assert.equal(await sortControl.evaluate(node => node === document.activeElement), true);
  assert.equal(await mergedSession.evaluate(node => node === window.__ownedSessionRow), true, 'sorting reuses existing rows');
  const projectKeys = await flatItems.evaluateAll(items => items.map(row => row.dataset.ouwSessionProject || ''));
  const firstUnassigned = projectKeys.indexOf('');
  assert.ok(firstUnassigned > 0 && projectKeys.slice(firstUnassigned).every(key => key === ''), 'projectless sessions stay at the end');
  assert.match(await unknownSession.innerText(), /未归工程/);
  await screenshot('task-sessions-by-project-1440');
  await sortControl.selectOption('agent');
  await sortControl.blur();
  await screenshot('task-sessions-by-agent-1440');
  pass('EX12 task/daily/native classification', { rows: rows.map(row => ({ id: row.id, text: row.text })) });
  pass('Flat task sessions keep Agent and Project order with the same rows and keyboard focus');

  const nativeRows = await page.evaluate(() => Array.from(document.querySelectorAll('[data-ouw-experiment-native-task]'))
    .map(node => ({ id: node.dataset.ouwExperimentNativeTask, source: node.dataset.ouwNativeSource, text: String(node.innerText || '') })));
  assert.deepEqual(nativeRows.map(row => row.id).sort(), [nativeThreadId('native-thread-2'), nativeThreadId('native-thread-3')].sort());
  assert.equal(nativeRows.every(row => row.source === nativeSourceId), true);
  const projectJump = page.locator('[data-ouw-session-project-jump]');
  await projectJump.selectOption(fixture.projectId);
  const projectMembers = page.locator('.ouw-page:not([hidden]) .ouw-project-members .ouw-project-member-avatar');
  const projectRuns = page.locator('.ouw-page:not([hidden]) .ouw-project-runs .ouw-project-run-chip');
  await projectMembers.first().waitFor({ state: 'visible' });
  assert.ok((await projectMembers.evaluateAll(items => items.map(item => item.title))).some(title => /负责 BOT.*工程负责人 A/.test(title)));
  assert.ok((await projectMembers.evaluateAll(items => items.map(item => item.title))).some(title => /参与 BOT.*协作 BOT B/.test(title)));
  assert.ok((await projectRuns.evaluateAll(items => items.map(item => item.title))).some(title => title.includes('fixture-run-alpha-1')));
  pass('Project navigation reuses the existing collaboration and run evidence');
  pass('EX13 verified native identity merge and daily non-promotion', { nativeRows, sourceId: nativeSourceId });

  const threadCountBefore = stateBeforeNative.threads.length;
  const nativeSession = page.locator('[data-ouw-experiment-native-task="' + nativeThreadId('native-thread-2') + '"]');
  const sameTitleSession = page.locator('[data-ouw-experiment-native-task="' + nativeThreadId('native-thread-3') + '"]');
  await nativeSession.click();
  await page.locator('.ouw-codex-continuation').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.body.dataset.ouwPageKind === 'codex' ||
    !!document.querySelector('.ouw-codex-message-list') || !!document.querySelector('.ouw-codex-readonly-note'));
  const threadCountAfter = (await workspaceState()).threads.length;
  assert.equal(threadCountAfter, threadCountBefore, 'opening a native session must not synthesize a unified Thread');
  const unavailable = await page.waitForFunction(() => {
    const panel = document.querySelector('#bot-associations-panel');
    if (!panel || panel.dataset.mode !== 'experiment') return false;
    const sections = Array.from(panel.querySelectorAll('[data-ouw-assoc-section]'));
    return sections.length === 2 && sections.every(section => section.dataset.state === 'error') &&
      panel.querySelectorAll('[data-ouw-assoc-unavailable]').length === 1;
  }, null, { timeout: 15000 });
  assert.ok(unavailable);
  assert.ok(await page.locator('[data-ouw-codex-continuation-mode]').count());
  assert.ok(await page.locator('[data-ouw-codex-continuation-project]').count());
  const nativeTranscript = page.locator('.ouw-page:not([hidden]) .ouw-codex-message-list');
  const humanTurn = nativeTranscript.locator('.ouw-codex-message.is-user');
  const agentTurn = nativeTranscript.locator('.ouw-codex-message:not(.is-user)');
  await humanTurn.locator('[data-local-account-avatar]').waitFor({ state: 'visible' });
  assert.match(await humanTurn.innerText(), /用户.*[\s\S]*请核对这条会话的来源。/);
  const sourceIcon = 'img[src$="agent-logos/codex.svg"]';
  for (const row of [nativeSession, sameTitleSession, agentTurn]) {
    await row.locator(sourceIcon).waitFor({ state: 'visible' });
    assert.ok(await row.locator(sourceIcon).evaluate(img => img.complete && img.naturalWidth > 0));
    assert.match(await row.innerText(), /Codex/);
  }
  assert.match(await nativeSession.getAttribute('title'), /Codex · owned-codex-home/);
  assert.doesNotMatch(await nativeSession.innerText(), /owned-codex-home/, 'the sidebar keeps the account name in the details');
  assert.match(await nativeSession.getAttribute('title'), /原生工程甲/);
  assert.match(await sameTitleSession.getAttribute('title'), /原生工程乙/);
  assert.equal(await nativeSession.getAttribute('aria-current'), 'true');
  assert.equal(await sameTitleSession.getAttribute('aria-current'), null);
  await sortControl.selectOption('project');
  assert.equal(await nativeSession.getAttribute('aria-current'), 'true', 'sorting preserves the open native session');
  await sortControl.selectOption('agent');
  assert.match(await agentTurn.innerText(), /已按原生历史记录核对。/);
  const provenance = page.locator('.ouw-page:not([hidden]) .ouw-history-disclosure').filter({ hasText:'来源详情' });
  const continuation = page.locator('.ouw-page:not([hidden]) .ouw-codex-continuation');
  assert.equal(await provenance.evaluate(node => node.open), false);
  assert.equal(await continuation.evaluate(node => node.open), false);
  await provenance.locator('summary').press('Enter');
  assert.match(await provenance.innerText(), /native-thread-2/);
  await provenance.locator('summary').press('Enter');
  await continuation.locator('summary').press('Enter');
  const continuingProject = continuation.locator('[data-ouw-codex-continuation-project]');
  await continuingProject.selectOption(fixture.projectId);
  const refreshHistory = page.locator('.ouw-page:not([hidden]) [data-ouw-history-focus="refresh"]');
  await refreshHistory.press('Enter');
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) [data-ouw-history-focus="refresh"]')?.getAttribute('aria-disabled') === 'false');
  assert.equal(await continuingProject.inputValue(), fixture.projectId);
  assert.equal(await continuation.evaluate(node => node.open), true);
  assert.equal(await refreshHistory.evaluate(node => node === document.activeElement), true);
  await screenshot('session-continuation-expanded-1440');
  await continuation.locator('summary').press('Enter');
  await page.locator('.ouw-page:not([hidden]) .ouw-history-origin').click();
  await page.mouse.move(10, 20);
  await screenshot('session-native-light-1440');
  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('dark'))).effective, 'dark');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 760));
  await page.waitForFunction(() => innerWidth <= 980 && matchMedia('(prefers-color-scheme: dark)').matches);
  const narrowWidth = await sidebarWidth();
  assert.ok(narrowWidth >= 248);
  assert.ok(await nativeSession.locator('.ouw-row-title').evaluate(node => node.clientWidth > 120 && getComputedStyle(node).whiteSpace === 'nowrap'));
  const handleBox = await resizeHandle.boundingBox();
  const handleY = handleBox.y + handleBox.height / 2;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleY);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - narrowWidth + 60, handleY);
  await page.mouse.up();
  assert.ok(await sidebarWidth() >= 248, 'dragging cannot narrow the sidebar into compact mode');
  assert.ok(await nativeSession.locator('.ouw-native-session-project').evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.ok(await unknownSession.locator('.ouw-native-session-project').evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.ok(await sortControl.evaluate(node => {
    const toolbar = node.closest('.ouw-list-heading-row');
    return toolbar.scrollWidth <= toolbar.clientWidth;
  }), 'the complete session toolbar fits within the minimum sidebar width');
  await page.mouse.move(10, 20);
  await agentTurn.scrollIntoViewIfNeeded();
  const rightPane = page.locator('#bot-right-pane');
  const associationsToggle = page.locator('#btn-workspace-associations');
  await rightPane.waitFor({state:'hidden'});
  const contentWidth = await page.locator('#chat-panel').evaluate(node => node.clientWidth);
  await screenshot('session-native-dark-980');
  await associationsToggle.press('Enter');
  await rightPane.waitFor({state:'visible'});
  assert.equal(await page.locator('#chat-panel').evaluate(node => node.clientWidth), contentWidth);
  assert.equal(await page.locator('#bot-pane-close').evaluate(node => node === document.activeElement), true);
  await screenshot('session-right-overlay-dark-980');
  await page.locator('#bot-pane-close').press('Escape');
  await rightPane.waitFor({state:'hidden'});
  assert.equal(await associationsToggle.evaluate(node => node === document.activeElement), true);
  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('light'))).effective, 'light');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 940));
  if (!(await rightPane.isVisible())) await associationsToggle.click();
  await sameTitleSession.press('Enter');
  assert.equal(await sameTitleSession.getAttribute('aria-current'), 'true');
  assert.equal(await nativeSession.getAttribute('aria-current'), null);
  pass('EX12/EX13 native read-only identity and unavailable associations', {
    threadCountBefore, threadCountAfter, narrowWidth, nativeAgentAndHumanAvatars: true, sameTitleIdentity: true
  });

  await resizeHandle.press('Home');
  await page.locator('[data-ouw-experiment-task-thread="' + fixture.firstThreadId + '"]').click();
  await page.waitForFunction(() => /同名会话/.test(String(document.querySelector('[data-ouw-title]')?.textContent || '')));
  await page.waitForTimeout(200);
  const messageStateBefore = await workspaceState();
  const detailBefore = await workspaceDetail({ type: 'Thread', id: fixture.firstThreadId });
  const before = { botMessages: messageStateBefore.botMessages.length,
    threads: messageStateBefore.threads.length, tasks: messageStateBefore.tasks.length,
    deliveries: detailBefore.messages.filter(message => message.kind === 'bot-message').length };
  const activeThread = page.locator('[data-ouw-page-ref="Thread:' + fixture.firstThreadId + '"]');
  await activeThread.locator('[data-ouw-project-continue]').press('Enter');
  assert.equal(await page.locator('.ouw-composer-input').evaluate(node => node === document.activeElement), true);
  assert.equal(await activeThread.getByRole('button', { name: /发消息给参与 BOT/ }).count(), 0);
  assert.equal((await workspaceState()).botMessages.length, before.botMessages,
    'the human project composer must not impersonate a Bot or deliver on focus');
  // The scoped Bot relay still exists at the host, separate from human UI.
  const relay = await page.evaluate(input => window.grokbot.unifiedWorkspaceCommand(input), {
    spaceId: 'personal', scopeRevision: messageStateBefore.scopeRevision, operationId: 'fixture-perspective-relay',
    action: 'sendBotMessage', threadId: fixture.firstThreadId, text: '请核对执行中的结果', expectsReply: true,
    fromBotRef: { type: 'BotInstanceRef', id: messageStateBefore.bots.find(bot => bot.botId === bots[0].id).id },
    toBotRef: detailBefore.entity.participatingBotRef
  });
  assert.equal(relay.ok, true, JSON.stringify(relay));
  const afterSend = await workspaceState();
  assert.equal(afterSend.botMessages.length, before.botMessages + 1, 'one explicit send must create exactly one BotMessage');
  const detailAfter = await workspaceDetail({ type: 'Thread', id: fixture.firstThreadId });
  assert.equal(detailAfter.messages.filter(message => message.kind === 'bot-message').length, before.deliveries + 1,
    'one explicit send must append exactly one delivery to the target transcript');
  assert.equal(afterSend.threads.length, before.threads, 'sending a message must not create a Thread');
  assert.equal(afterSend.tasks.length, before.tasks, 'sending a message must not create a WorkTask');
  assert.equal(afterSend.botWaits.filter(wait => wait.threadId === fixture.firstThreadId).length, 1,
    'expectsReply must register exactly one continuation wait');
  const draft = '返回工程会话后保留这条未发送草稿。';
  const composer = page.locator('.ouw-composer-input');
  await composer.fill(draft);
  await composer.evaluate(node => node.setSelectionRange(2, 6));
  await page.waitForFunction(async ({ id, scopeRevision, draft }) => {
    const detail = await window.grokbot.unifiedWorkspaceDetail({ spaceId:'personal', scopeRevision, ref:{type:'Thread',id} });
    return detail.draft?.text === draft;
  }, {id:fixture.firstThreadId, scopeRevision:messageStateBefore.scopeRevision, draft});
  pass('EX16 human project composer stays separate from one explicit cross-BOT host delivery', { before, after: { botMessages: afterSend.botMessages.length,
    threads: afterSend.threads.length, tasks: afterSend.tasks.length, waits: afterSend.botWaits.length } });

  for (let index = 0; index < 6; index += 1) {
    await clickPerspective();
    await settle();
  }
  await goTo('files');
  const leftFolders = page.locator('#ouw-list-panel');
  const folderGroup = (surface, projectId) => surface.locator('[data-ouw-project-folder-group="' + projectId + '"]');
  const openFolder = async (surface, projectId, dirId) => {
    const group = folderGroup(surface, projectId);
    const folder = group.locator('.ouw-project-folder-root[data-ouw-root-id="' + dirId + '"]');
    if (!(await group.evaluate(node => node.open))) await group.locator(':scope > summary').press('Enter');
    if (!(await folder.evaluate(node => node.open))) await folder.locator(':scope > summary').press('Enter');
    const file = folder.locator('[data-ouw-tree-item-kind="file"]').first();
    await file.waitFor({state:'visible'});
    return file;
  };
  await folderGroup(leftFolders, fixture.projectId).waitFor({state:'visible'});
  await folderGroup(leftFolders, fixture.secondProjectId).waitFor({state:'visible'});
  const firstFile = await openFolder(leftFolders, fixture.projectId, fixture.rootId);
  const secondFile = await openFolder(leftFolders, fixture.secondProjectId, fixture.secondRootId);
  const firstFileRef = await firstFile.getAttribute('data-ouw-row-ref');
  const secondFileRef = await secondFile.getAttribute('data-ouw-row-ref');
  assert.notEqual(firstFileRef, secondFileRef);
  await firstFile.click();
  await page.waitForFunction(() => /工程说明\.txt/.test(String(document.querySelector('[data-ouw-title]')?.textContent || '')));
  const afterBrowse = await workspaceState();
  const detailBrowse = await workspaceDetail({ type: 'Thread', id: fixture.firstThreadId });
  assert.equal(afterBrowse.botMessages.length, before.botMessages + 1);
  assert.equal(afterBrowse.threads.length, before.threads);
  assert.equal(afterBrowse.tasks.length, before.tasks);
  assert.equal(detailBrowse.messages.filter(message => message.kind === 'bot-message').length, before.deliveries + 1);
  assert.equal(afterBrowse.botWaits.filter(wait => wait.threadId === fixture.firstThreadId).length, 1);
  const filePreview = page.locator('.ouw-page:not([hidden]) .ouw-file-content');
  const right = page.locator('#bot-associations-panel');
  await filePreview.waitFor({ state:'visible' });
  assert.match(await filePreview.innerText(), /Owned perspective fixture file/);
  await page.waitForFunction(() => {
    const panel = document.querySelector('#bot-associations-panel');
    return panel?.dataset.state === 'ready' && panel.querySelectorAll('[data-ouw-assoc-section][data-state=empty]').length === 2;
  });
  const geometry = () => page.locator('.ouw-files-list').evaluate(list => {
    const nodes = Array.from(list.querySelectorAll(':scope > .ouw-list-heading-row, :scope > .ouw-search-form, :scope > .ouw-project-folder-group'));
    const boxes = nodes.map(node => node.getBoundingClientRect());
    const outer = list.getBoundingClientRect();
    return nodes.length === 4 && boxes.every((rect,i) => rect.width >= outer.width - 5 && (!i || rect.top >= boxes[i - 1].bottom - 1));
  });
  assert.equal(await geometry(), true, 'folder heading, search and directory groups each take a separate row');
  assert.equal(await page.locator('.ouw-composer-host').isVisible(), false);
  const picker = page.locator('.ouw-file-deliverable');
  const confirm = picker.getByRole('button', {name:'确认关联交付文件'});
  assert.equal(await confirm.isVisible(), false);
  assert.equal(await right.locator('.is-error').count(), 0);
  await screenshot('file-view-normal-1440');
  await picker.locator('summary').click();
  assert.equal(await confirm.isDisabled(), true);
  await picker.locator('select').selectOption(fixture.firstTaskId);
  assert.equal(await confirm.isEnabled(), true);
  await screenshot('file-view-associate-1440');
  await picker.locator('summary').click();
  assert.equal(await confirm.isVisible(), false);
  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('dark'))).effective, 'dark');
  await page.emulateMedia({ colorScheme:'dark', reducedMotion:'reduce' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 760));
  await page.waitForFunction(() => innerWidth <= 980 && matchMedia('(prefers-color-scheme: dark)').matches);
  assert.equal(await geometry(), true);
  assert.equal(await page.locator('.ouw-composer-host').isVisible(), false);
  assert.equal(await confirm.isVisible(), false);
  if (await rightPane.isVisible()) await page.locator('#bot-pane-close').click();
  await rightPane.waitFor({state:'hidden'});
  await screenshot('file-view-normal-dark-980');
  assert.equal((await page.evaluate(() => window.grokbot.setAppearance('light'))).effective, 'light');
  await page.emulateMedia({ colorScheme:'light', reducedMotion:'reduce' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 940));
  if (!(await rightPane.isVisible())) await associationsToggle.click();
  await page.locator('.ouw-back-button').click();
  await activeThread.waitFor({state:'visible'});
  assert.deepEqual(await composer.evaluate(node=>[node.value,node.selectionStart,node.selectionEnd]), [draft,2,6]);
  await firstFile.click();
  await filePreview.waitFor({state:'visible'});
  pass('EX14 perspective and file browsing preserve collaboration counts', { finalView: await currentView(),
    botMessages: afterBrowse.botMessages.length, waits: afterBrowse.botWaits.length, fileUi:'normal and collapsed picker, light and dark' });

  // A real IPC reply with an injected revision mismatch must fail closed. Use
  // the existing service for every other lookup; browsing still reads the file.
  await app.evaluate(({app}) => {
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json');
    const prototype = load('./src/unified-workspace-service.js').UnifiedWorkspaceService.prototype;
    const original = prototype.fileParticipation;
    prototype.fileParticipation = async function (input) {
      const result = await original.call(this, input);
      return globalThis.__ownedFileLinksMismatch ? {...result, revision:'synthetic-wrong-revision'} : result;
    };
    globalThis.__ownedFileLinksMismatch = true;
  });
  const beforeMismatch = await workspaceState();
  const changed = await page.evaluate(({scopeRevision, beforeMismatchOwner}) => window.grokbot.unifiedWorkspaceCommand({
    spaceId:'personal', scopeRevision, action:'createTask', operationId:'file-link-revision-fixture-task', goal:'关联版本验收',
    ownerBotRef:beforeMismatchOwner
  }), {scopeRevision:beforeMismatch.scopeRevision, beforeMismatchOwner: {type:'BotInstanceRef',id:beforeMismatch.bots.find(x=>x.botId===bots[0].id).id}});
  assert.equal(changed.ok, true, JSON.stringify(changed));
  await goTo('bots');
  await goTo('files');
  await firstFile.click();
  await right.locator('.ouw-file-links-unavailable').waitFor({state:'visible'});
  assert.equal(await right.locator('.ouw-exp-assoc-status.is-error').count(), 1);
  assert.equal(await right.locator('[data-ouw-assoc-ref]').count(), 0);
  assert.equal(await right.locator('[data-ouw-assoc-retry]').count(), 1);
  await filePreview.waitFor({state:'visible'});
  await screenshot('file-view-stale-links-1440');
  await app.evaluate(() => { globalThis.__ownedFileLinksMismatch = false; });
  await right.locator('[data-ouw-assoc-retry=file]').click();
  await right.locator('.ouw-file-links-unavailable').waitFor({state:'hidden'});
  await page.waitForFunction(() => document.querySelectorAll('#bot-associations-panel [data-ouw-assoc-section][data-state=empty]').length === 2);
  pass('File association revision mismatch shows one notice and retry restores current links');

  await picker.locator('summary').click();
  await picker.locator('select').selectOption(fixture.firstTaskId);
  await confirm.click();
  await page.locator('[data-ouw-page-ref="WorkTask:' + fixture.firstTaskId + '"]').waitFor({state:'visible'});
  const attached = await workspaceDetail({type:'WorkTask', id:fixture.firstTaskId});
  const deliveries = attached.relations.filter(row => row.predicate === 'file_produced_by_task');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].evidence.kind, 'manual_attestation');
  await page.locator('.ouw-back-button').click();
  await filePreview.waitFor({state:'visible'});
  await right.locator('[data-ouw-assoc-ref="Thread:' + fixture.firstThreadId + '"]').waitFor({state:'visible'});
  await screenshot('file-view-linked-task-1440');
  pass('One confirmed deliverable returns a current task-session link for the same file revision');

  await goTo('bots');
  await page.waitForFunction(() => {
    const panel = document.querySelector('#bot-associations-panel');
    return panel?.dataset.mode === 'experiment' &&
      panel.querySelectorAll('[data-ouw-assoc-section]').length === 2;
  }, null, { timeout: 15000 });
  const complementary = await page.evaluate(() => Array.from(
    document.querySelectorAll('#bot-associations-panel [data-ouw-assoc-section]')
  ).map(section => section.dataset.ouwAssocSection));
  assert.deepEqual(complementary, ['tasks', 'files'], 'BOT view complements the right rail with tasks and files');
  assert.equal(await page.locator('#bot-right-pane').isVisible(), true);
  await page.locator('#btn-workspace-associations').click();
  await page.locator('#bot-right-pane').waitFor({ state: 'hidden' });
  await page.locator('#btn-workspace-associations').click();
  await page.locator('#bot-right-pane').waitFor({ state: 'visible' });
  const taskSection = page.locator('[data-ouw-assoc-toggle="tasks"]');
  await taskSection.click();
  await page.waitForFunction(() => document.querySelector('#ouw-exp-assoc-body-tasks')?.hidden === true);
  let collapsedPersisted = false;
  for (let index = 0; index < 20; index += 1) {
    const state = await workspaceState();
    if (state?.preferences?.experimentalCollapsedSections?.tasks === true) { collapsedPersisted = true; break; }
    await page.waitForTimeout(100);
  }
  assert.equal(collapsedPersisted, true, 'right-section collapse is written to space preferences');
  await goTo('files');
  await goTo('bots');
  await page.waitForFunction(() => document.querySelector('#ouw-exp-assoc-body-tasks')?.hidden === true);
  assert.equal(await page.locator('[data-ouw-assoc-toggle="tasks"]').getAttribute('aria-expanded'), 'false',
    'right-section collapse survives perspective rotation');
  await page.locator('[data-ouw-assoc-toggle="tasks"]').click();
  await page.waitForFunction(() => document.querySelector('#ouw-exp-assoc-body-tasks')?.hidden === false);
  pass('EX17 right rail complements the active view and keeps its own collapse state', {
    complementary, collapsedPersisted, paneToggle:'hidden-visible', persistedAcrossViews:true
  });

  await page.locator('#btn-settings').click();
  await page.locator('#set-tab-general').click();
  await page.locator('#set-workspace-perspective-experiment').uncheck();
  await page.locator('#set-close').click();
  await page.waitForFunction(() => document.body.dataset.workspacePerspectiveExperiment === 'false');
  const filesTab = page.locator('#bot-pane-tab-files');
  if (!(await filesTab.isVisible())) await page.locator('#btn-bot-files').click();
  else await filesTab.click();
  const rightFirstFile = await openFolder(right, fixture.projectId, fixture.rootId);
  const rightSecondFile = await openFolder(right, fixture.secondProjectId, fixture.secondRootId);
  assert.equal(await rightFirstFile.getAttribute('data-ouw-row-ref'), firstFileRef);
  assert.equal(await rightSecondFile.getAttribute('data-ouw-row-ref'), secondFileRef);
  await rightSecondFile.press('Enter');
  await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-file-content')?.textContent.includes('Owned second project plan.'));
  assert.equal(await rightSecondFile.getAttribute('aria-current'), 'true');
  await screenshot('single-view-project-files-1440');
  const otherBot = page.locator('#bot-list [data-id="' + bots[1].id + '"] .bot-select');
  await otherBot.click();
  if (!(await filesTab.isVisible())) await page.locator('#btn-bot-files').click();
  else await filesTab.click();
  await folderGroup(right, fixture.projectId).waitFor({state:'visible'});
  assert.equal(await folderGroup(right, fixture.secondProjectId).count(),0);
  const unbound = folderGroup(right, fixture.projectWithoutFolderId);
  const bindFolder = unbound.getByRole('button', {name:'绑定工程目录…'});
  await bindFolder.waitFor({state:'visible'});
  assert.match(await bindFolder.getAttribute('title'), /选择本机目录/);
  assert.equal((await workspaceState()).roots.length, 2, 'rendering a project awaiting a folder creates no grant');
  await page.locator('#bot-pane-tab-sessions').click();
  await right.locator('.ouw-association-link[data-bot-related-thread]').first().waitFor({state:'visible'});
  assert.match(await right.innerText(), /日常会话|Daily chat/);
  await screenshot('single-view-sessions-1440');
  pass('Single Files and linked File share exact file refs and stay scoped to the active Bot');

  assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(report.externalRequests, []);
  await closeApp();
  report.sourceFingerprint.end = fingerprint(root).sourceSha256;
  report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
  report.ok = true;
  report.finishedAt = new Date().toISOString();
  writeReport();
  console.log('PERSPECTIVES ACCEPTANCE PASS ' + evidence);
} catch (error) {
  report.error = { message: error.message, stack: error.stack };
  writeReport();
  try { await screenshot('failure'); } catch (_) {}
  try { await closeApp(); } catch (closeError) { report.closeError = closeError.message; writeReport(); }
  throw error;
}
})();
