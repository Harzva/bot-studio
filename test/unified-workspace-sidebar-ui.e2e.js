#!/usr/bin/env node
'use strict';

// Bounded desktop UI acceptance for sidebar view preferences and creator labels.
// All profile data belongs to this run. No model, executor, or external API is run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const http = require('node:http');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { prepareUnifiedProfile, waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose, sleep, until } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const evidenceBase = path.resolve(root, '../native-mainline-evidence/20261021-unified-workspace/ui');
const canonicalApp = '/Users/mac/Applications/OpenBot.app';
const protectedApps = [canonicalApp, '/Users/mac/Applications/Bot Studio.app'];
const selectedApp = process.env.OPENBOT_UNIFIED_UI_APP ? path.resolve(process.env.OPENBOT_UNIFIED_UI_APP) : '';
let selectedExecutable = '';
if (selectedApp) {
  if (path.extname(selectedApp).toLowerCase() !== '.app' || !fs.existsSync(selectedApp) || !fs.statSync(selectedApp).isDirectory()) {
    throw new Error('OPENBOT_UNIFIED_UI_APP must name an existing owned .app bundle.');
  }
  const realApp = fs.realpathSync(selectedApp);
  const canonicalMatch = protectedApps.some(appPath =>
    selectedApp === appPath || (fs.existsSync(appPath) && realApp === fs.realpathSync(appPath)));
  if (canonicalMatch) throw new Error('Refusing installed Bot Studio and OpenBot apps, including symlink aliases.');
  const executableName = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable',
    path.join(realApp, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
  if (!executableName || ['.', '..'].includes(executableName) || path.basename(executableName) !== executableName) {
    throw new Error('Candidate .app has an invalid executable name.');
  }
  selectedExecutable = path.join(realApp, 'Contents', 'MacOS', executableName);
  if (!fs.existsSync(selectedExecutable) || !fs.statSync(selectedExecutable).isFile()) {
    throw new Error('Candidate .app bundle has no declared executable.');
  }
}

const nonce = crypto.randomBytes(8).toString('hex');
const focusedGroups = process.env.OPENBOT_SIDEBAR_PANE_FOCUS_ONLY === '1';
const associationsCloseout = process.env.OPENBOT_BOT_ASSOCIATIONS_ONLY === '1';
const jarvisAttention = process.env.OPENBOT_JARVIS_ATTENTION_UI_ONLY === '1';
let groupProvider, groupProviderUrl;
const groupRequests = [];
const jarvisRequests = [];
async function startGroupProvider() {
  groupProvider = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions' ||
        request.headers.authorization !== 'Bearer ' + nonce) { response.writeHead(403).end(); return; }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 65536) { response.writeHead(413).end(); return; }
      }
      const payload = JSON.parse(body);
      assert.equal(payload.model, 'no-provider-ui-fixture');
      assert.equal(payload.tools, undefined);
      const input = JSON.parse(payload.messages.at(-1).content);
      if (jarvisAttention) {
        assert.equal(Array.isArray(input.criteria), true);
        assert.equal(input.output, '试运行安排已写明确认时间：周三上午十点。');
        jarvisRequests.push(input.title);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content:
          JSON.stringify({ decision: 'pass', reason: '交付原文给出可核对的试运行时间。',
            quotes: [{ criterion: 0, quote: '周三上午十点' }] }) } }] }));
        return;
      }
      const roster = input.bots;
      assert.deepEqual(roster.map(bot => bot.name), bots.map(bot => bot.name));
      groupRequests.push(roster.map(bot => bot.id));
      const groups = [{ name: '指挥组', botIds: [roster[0].id] }, { name: '产品设计', botIds: [roster[1].id] }];
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ groups }) } }] }));
    } catch (error) {
      report.errors.push({ stage: 'owned-loopback-model', message: error.message });
      response.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => { groupProvider.once('error', reject); groupProvider.listen(0, '127.0.0.1', resolve); });
  groupProviderUrl = 'http://127.0.0.1:' + groupProvider.address().port + '/v1';
  const config = { activeProfileId: 'test-local', profiles: [{ id: 'test-local', name: 'Fixture', baseUrl: groupProviderUrl, apiKey: nonce, model: 'no-provider-ui-fixture' }] };
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(config), { mode: 0o600 });
}
const defaultEvidence = path.join(evidenceBase, 'sidebar-ui-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + process.pid + '-' + nonce);
const evidence = process.env.OPENBOT_UNIFIED_UI_EVIDENCE ? path.resolve(process.env.OPENBOT_UNIFIED_UI_EVIDENCE) : defaultEvidence;
if (process.env.OPENBOT_UNIFIED_UI_EVIDENCE && !path.isAbsolute(process.env.OPENBOT_UNIFIED_UI_EVIDENCE)) {
  throw new Error('OPENBOT_UNIFIED_UI_EVIDENCE must be an absolute new directory.');
}
if (process.argv.includes('--preflight')) {
  console.log(JSON.stringify({ evidence, launchMode: selectedApp ? 'packaged-candidate' : 'source-electron',
    targetApp: selectedApp || null, canonicalAppRefused: canonicalApp, protectedApps, profile: path.join(evidence, 'owned-profile') }, null, 2));
  process.exit(0);
}
if (fs.existsSync(evidence)) throw new Error('Evidence directory already exists; refusing to overwrite: ' + evidence);
fs.mkdirSync(path.dirname(evidence), { recursive: true, mode: 0o700 });
fs.mkdirSync(evidence, { recursive: false, mode: 0o700 });
fs.chmodSync(evidence, 0o700);
const realEvidence = fs.realpathSync(evidence);

const profile = path.join(realEvidence, 'owned-profile');
const recovery = profile + '.unified-recovery';
const xdgData = path.join(realEvidence, 'xdg-data');
const xdgConfig = path.join(realEvidence, 'xdg-config');
const xdgCache = path.join(realEvidence, 'xdg-cache');
const tempDir = path.join(realEvidence, 'tmp');
for (const dir of [profile, xdgData, xdgConfig, xdgCache, tempDir]) fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.unified-workspace-sidebar-ui/1', ok: false, status: 'running',
  evidenceDirectory: evidence, evidenceType: selectedApp ? 'packaged-candidate' : 'source-electron',
  targetApp: selectedApp || null,
  sourceFingerprint: { scope: 'desktop', start: sourceStart.sourceSha256, end: null, stable: null },
  fixtureNotes: [
    'Two distinct persisted-human creator DTOs are inserted through the real UnifiedWorkspaceService repository before launch; this is a trusted repo fixture, not multi-user login evidence.',
    'Legacy Human/BOT/unknown creator cases come from isolated tasks.json dispatch provenance and the real service projection.',
    'The optional state:save error and delayed-response cases wrap the production IPC handler in-process and are labeled fixtures.',
    'The executor-review notice screenshot uses a bounded synthetic unknown receipt returned by a temporary executors:inspect IPC wrapper; it does not exercise an external executor or provider.'
  ],
  runtimeIdentities: [], checks: [], screenshots: [], visualVariants: [], pageErrors: [], pageRequests: [], blockedRequests: [],
  exits: [], archives: [], ipcFixture: { attempted: false, events: [] }, errors: [], startedAt: new Date().toISOString()
};
const reportPath = path.join(evidence, 'sidebar-ui-report.json');
function writeReport() { fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
function record(name, evidenceDetails = {}) { report.checks.push({ name, ok: true, evidence: evidenceDetails }); writeReport(); console.log('PASS ' + name); }
function operationId(label) { return 'sidebar-ui:' + label + ':' + nonce + ':' + crypto.randomUUID(); }
const botIds = ['sidebar-ui-bot-one', 'sidebar-ui-bot-two'];
const bots = botIds.map((id, index) => ({
  id, name: index ? '验收 BOT 乙' : '验收 BOT 甲', avatar: index ? 'sprout' : 'orbit', color: index ? '#99cd45' : '#075bff',
  model: 'no-provider-ui-fixture', providerId: '', harness: 'legacy', toolsEnabled: false, containerEnabled: false,
  persona: 'Owned sidebar UI fixture only', messages: [], files: [], skills: [], channels: {},
  memory: { profile: '', journal: [] }, createdAt: index + 1
}));
const legacyIds = { human: 'sidebar-ui-legacy-human', bot: 'sidebar-ui-legacy-bot', unknown: 'sidebar-ui-legacy-unknown' };
const legacyTasks = [
  { id: legacyIds.human, botId: botIds[0], status: 'done', title: '历史任务：人工派发', instruction: 'Owned UI fixture', dispatchSource: 'user', createdAt: 1, endedAt: 2 },
  { id: legacyIds.bot, botId: botIds[0], status: 'done', title: '历史任务：BOT 派发', instruction: 'Owned UI fixture', dispatchSource: 'bot', delegatorBotId: botIds[1], createdAt: 3, endedAt: 4 },
  { id: legacyIds.unknown, botId: botIds[0], status: 'done', title: '历史任务：来源未记录', instruction: 'Owned UI fixture', createdAt: 5, endedAt: 6 }
];
const initialState = {
  bots, activeId: botIds[0], primaryBotId: botIds[0], configOpen: false, botMode: jarvisAttention ? 'jarvis' : 'all', activeSpaceId: '', view: 'chat',
  sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs', showProgress: true, showToolDetails: false,
  showBotInteractions: true, chatHistorySide: 'left', companionMode: 'natural', boardLayout: 'grid', boardDrafts: {},
  shared: { files: [], skills: [] }
};
assert.equal(new Store(profile).save(initialState).ok, true, 'owned Store profile should be initialized');
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'tasks.json'), JSON.stringify({ version: 1, tasks: legacyTasks }, null, 2) + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }) + '\n', { mode: 0o600 });

const env = { ...process.env };
const secretEnv = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER|CODEX_HOME/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || secretEnv.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
}
const noForeground = associationsCloseout || jarvisAttention || process.env.OPENBOT_NO_FOREGROUND === '1';
Object.assign(env, { XDG_DATA_HOME: xdgData, XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache,
  TMPDIR: tempDir, OPENBOT_USERDATA: profile, OPENBOT_CODEX_HISTORY_SOURCES: '[]',
  ...(noForeground ? { OPENBOT_NO_FOREGROUND: '1' } : {}) });
if (associationsCloseout || jarvisAttention) Object.assign(env, {
  HOME: xdgData, USERPROFILE: xdgData, OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]'
});

let app = null;
let page = null;
let exitPromise = null;
let fixtureInstalled = false;
let executorReviewFixtureInstalled = false;
let humanProject = null;
let botPaneFixture = null;
const VIEW_ORDER = ['bots', 'projects', 'files'];
const CHECKBOX = { bots: '#set-sidebar-view-bots', projects: '#set-sidebar-view-projects', files: '#set-sidebar-view-files' };

async function seedCreatorRepositoryFixture() {
  const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
  const snapshot = { bots, spaces: [], instances: [], legacyTasks };
  const service = new UnifiedWorkspaceService({
    dir: path.join(profile, 'unified-workspace'), startupSpaceIds: ['personal'],
    getSnapshot: () => structuredClone(snapshot),
    getBot: ({ botId }) => structuredClone(bots.find(item => item.id === botId) || null),
    getLegacyMessages: () => [],
    describeExecution: () => jarvisAttention
      ? { adapterId: 'fixture-cli', hostId: 'local', transport: 'cli', configIdentity: 'fixture', requestedModel: 'fixture', spec: { cli: {} } }
      : { adapterId: 'fixture-only', hostId: 'local', transport: 'fixture', requestedModel: null, resolvedModel: null, providerId: null },
    execute: async input => {
      assert(jarvisAttention, 'only the isolated Jarvis fixture can produce completed execution evidence');
      input.beforeExecute(); input.onDispatch();
      return { text: '试运行安排已写明确认时间：周三上午十点。', transport: 'cli', sessionMode: 'oneshot' };
    },
    fileOptions: { watch: false, rescanIntervalMs: 60000 }
  });
  try {
    await service.files.ready();
    service.state({ spaceId: 'personal', scopeRevision: 1 });
    humanProject = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-project'), action: 'createProject',
      name: 'Sidebar 验收项目 ' + nonce.slice(0, 5), description: 'Persisted creator DTO display fixture.' }).entity;
    for (const [id, name] of [['recorded-human-a', '林予'], ['recorded-human-b', '周岚']]) {
      const taskId = 'sidebar-ui-' + id;
      const ownerBotRef = service.botReference('personal', botIds[0]);
      service.repository.putEntity({ spaceId: 'personal', operationId: operationId('fixture-' + id),
        actorRef: { sourceType: 'fixture-owner', storeId: 'trusted-repo-seed', nativeId: 'owner' },
        entity: { type: 'WorkTask', id: taskId, goal: '相同目标：' + id, acceptanceCriteria: '', ownerBotRef,
          primaryProjectId: humanProject.id, status: 'ready', creator: { kind: 'human', id, name, avatar: '', color: '',
            actorRef: { sourceType: 'fixture-user', storeId: 'trusted-source', nativeId: id }, evidence: { kind: 'fixture-recorded-creator' } } }
      });
      service.command({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-relate-' + id), action: 'relate',
        subjectRef: { type: 'WorkTask', id: taskId }, predicate: 'task_in_project', objectRef: { type: 'Project', id: humanProject.id } });
    }
    // The association pane uses the production UnifiedWorkspaceService scope.
    // Alpha has an additional same-title session; Bravo keeps its own
    // app-generated daily session. Both Bots own separate roots containing a
    // file with the same display path.
    const threadIds = {};
    const fileIds = {};
    const rootIds = {};
    const rootsHome = path.join(profile, 'fixture-bot-roots');
    fs.mkdirSync(rootsHome, { mode: 0o700 });
    if (jarvisAttention) {
      const scope = { spaceId: 'personal', scopeRevision: 1 };
      const worker = service.botReference('personal', botIds[1]);
      const task = service.command({ ...scope, action: 'createTask', operationId: operationId('fixture-jarvis-task'),
        goal: '请确认试运行时间', ownerBotRef: worker }).entity;
      const thread = service.command({ ...scope, action: 'createThread', operationId: operationId('fixture-jarvis-thread'),
        taskId: task.id, botRef: worker, title: '试运行协调' }).entity;
      const updated = service.command({ ...scope, action: 'updateTask', operationId: operationId('fixture-jarvis-input'),
        id: task.id, expectedRevision: task.revision, patch: { status: 'waiting_input' } });
      assert.equal(updated.ok, true);
      const summary = service.state(scope).sessionSummaries[thread.id];
      assert.equal(summary.attention.some(item => item.kind === 'waiting_input' && item.requiresUser), true);
      const delivered = [];
      for (const label of ['试运行安排', '上线交接']) {
        const item = service.command({ ...scope, action: 'createTask', operationId: operationId('fixture-jarvis-delivery'),
          goal: label, acceptanceCriteria: '交付明确提出试运行时间', ownerBotRef: worker }).entity;
        const conversation = service.command({ ...scope, action: 'createThread', operationId: operationId('fixture-jarvis-delivery-thread'),
          taskId: item.id, botRef: worker, title: label }).entity;
        const { runId } = service.command({ ...scope, action: 'sendThread', operationId: operationId('fixture-jarvis-delivery-run'),
          threadId: conversation.id, text: '准备试运行安排' });
        await service.active.get(runId)?.promise;
        const run = service.read(scope.spaceId, 'Run', runId);
        assert.equal(run.status, 'done');
        delivered.push({ taskId: item.id, runId, messageId: run.outputMessageId });
      }
      report.jarvisFixture = { taskId: task.id, threadId: thread.id, delivered };
    }
    const alphaRef = service.botReference('personal', botIds[0]);
    const alphaThread = service.command({ spaceId: 'personal', scopeRevision: 1,
      operationId: operationId('fixture-same-title-session-alpha'), action: 'createThread',
      botRef: alphaRef, title: '同名验收会话' }).entity;
    threadIds[botIds[0]] = alphaThread.id;
    service.relate({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-project-owner-alpha'),
      subjectRef: alphaRef, predicate: 'bot_owns_project', objectRef: { type: 'Project', id: humanProject.id } });
    let bravoProject, bravoRelation, projectSessions, projectRootLink;
    if (associationsCloseout) {
      bravoProject = service.command({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-project-bravo'),
        action: 'createProject', name: '验收工程乙' }).entity;
      const bravoRef = service.botReference('personal', botIds[1]);
      bravoRelation = service.relate({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-project-participant-bravo'),
        subjectRef: bravoRef, predicate: 'bot_participates_project', objectRef: { type: 'Project', id: bravoProject.id } });
    }
    for (const botId of botIds) {
      const botRef = service.botReference('personal', botId);
      const rootDir = path.join(rootsHome, botId);
      fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(rootDir, '同名资料.txt'), 'Owned fixture file metadata for ' + botId + '\n', { mode: 0o600 });
      const root = service.bindRoot({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-root-' + botId) }, rootDir).entity;
      rootIds[botId] = root.id;
      service.relate({ spaceId: 'personal', scopeRevision: 1, operationId: operationId('fixture-root-owner-' + botId),
        subjectRef: botRef, predicate: 'bot_owns_root', objectRef: { type: 'RootBinding', id: root.id } });
      const fileId = 'sidebar-ui-same-name-file-' + botId;
      service.ensure('personal', { type: 'FileRef', id: fileId, rootId: root.id, relativePath: '同名资料.txt', fileRevision: 'fixture-unverified' });
      fileIds[botId] = fileId;
    }
    if (associationsCloseout) {
      const scope = { spaceId: 'personal', scopeRevision: 1 };
      projectRootLink = service.relate({ ...scope, operationId: operationId('fixture-project-root-alpha'),
        subjectRef: { type: 'Project', id: humanProject.id }, predicate: 'project_binds_root',
        objectRef: { type: 'RootBinding', id: rootIds[botIds[0]] } });
      const task = { type: 'WorkTask', id: 'sidebar-ui-recorded-human-a' };
      projectSessions = [alphaThread];
      projectSessions.push(service.command({ ...scope, action: 'createThread', operationId: operationId('fixture-project-session-two'),
        botRef: alphaRef, taskId: task.id, title: '同名验收会话' }).entity);
      service.relate({ ...scope, operationId: operationId('fixture-task-thread-one'),
        subjectRef: task, predicate: 'task_uses_thread', objectRef: { type: 'Thread', id: alphaThread.id } });
    }
    botPaneFixture = { threadIds, fileIds, rootIds, sameTitle: '同名验收会话', samePath: '同名资料.txt' };
    if (associationsCloseout) Object.assign(botPaneFixture, { alphaRef, bravoRelation, bravoProject, projectSessions, projectRootLink });
    report.botPaneFixture = { kind: 'production-unified-workspace-service-repository-fixture', ...botPaneFixture,
      rootsAreSeparate: rootIds[botIds[0]] !== rootIds[botIds[1]], fileIdsAreSeparate: fileIds[botIds[0]] !== fileIds[botIds[1]],
      notes: 'Two private fixture directories contain same-name files. Alpha has one extra same-title thread; Bravo keeps its own app-generated daily thread. No model, provider, or external service is used.' };
    const view = service.state({ spaceId: 'personal', scopeRevision: 1 });
    assert.equal(view.tasks.filter(task => task.primaryProjectId === humanProject.id).length, 2);
    assert.deepEqual(new Set(view.tasks.filter(task => task.primaryProjectId === humanProject.id).map(task => task.creator.name)), new Set(['林予', '周岚']));
    const legacyView = view.tasks.filter(task => Object.values(legacyIds).includes(task.sourceRef?.nativeId));
    assert.deepEqual(legacyView.map(task => task.creator.kind).sort(), ['bot', 'human', 'unknown']);
    assert.equal(legacyView.find(task => task.sourceRef.nativeId === legacyIds.human).creator.id, null);
    assert.equal(legacyView.find(task => task.sourceRef.nativeId === legacyIds.bot).creator.id !== legacyView.find(task => task.sourceRef.nativeId === legacyIds.bot).ownerBotRef.id, true);
    report.creatorFixture = {
      kind: 'real-service-repository-init-fixture', projectName: humanProject.name,
      persistedHumanNames: ['林予', '周岚'], legacyEvidenceKinds: ['user-without-delegator', 'valid-bot-delegator-in-scope', 'missing-dispatch-source'],
      legacyCreators: legacyView.map(task => ({ title: task.goal, kind: task.creator.kind, evidenceKind: task.creator.evidence.kind }))
    };
  } finally {
    await service.close();
  }
}

async function verifyJarvisPackage() {
  if (!selectedExecutable || !jarvisAttention) return;
  const asar = await import('@electron/asar');
  const { verifyPackagedApp } = require('../scripts/release-check');
  const build = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'));
  const archive = path.join(selectedApp, 'Contents', 'Resources', 'app.asar');
  assert.equal(build.sourceSha256, sourceStart.sourceSha256, 'sealed build must match the tested checkout');
  verifyPackagedApp(asar, archive, build, require('../package.json'), require('../package-lock.json'));
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', selectedApp]);
  report.packageProvenance = {
    app: selectedApp, sourceSha256: build.sourceSha256, signature: 'verified',
    asarSha256: crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),
    manifestBytes: asar.extractFile(archive, 'build-info.json').length,
  };
  writeReport();
}

async function launchApp() {
  const noForeground = env.OPENBOT_NO_FOREGROUND === '1';
  const args = selectedExecutable ? [] : [root];
  if (noForeground) args.push('--use-mock-keychain', '--disable-features=DeclarativePerformanceObserver');
  app = await _electron.launch({ executablePath: selectedExecutable || require('electron'), args, cwd: root, env, timeout: 45000 });
  exitPromise = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  if (noForeground) {
    await app.evaluate(({ app, BrowserWindow }) => {
      if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('prohibited');
      if (typeof app.hide === 'function') app.hide();
      BrowserWindow.prototype.show = function () {};
      BrowserWindow.prototype.showInactive = function () {};
      BrowserWindow.prototype.focus = function () {};
      for (const w of BrowserWindow.getAllWindows()) { try { w.hide(); } catch (_) {} }
    }).catch(() => {});
  }
  page = noForeground ? await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'isolated chat renderer', 30000) : await app.firstWindow();
  page.setDefaultTimeout(12000);
  // Let Electron's nativeTheme/themeSource drive matchMedia. A Playwright
  // default light override masks native dark-mode changes on this surface.
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  const launchIndex = report.runtimeIdentities.length;
  page.on('pageerror', error => report.pageErrors.push({ launch: launchIndex, message: error.message }));
  page.on('request', request => { if (/^https?:/i.test(request.url())) report.pageRequests.push({ launch: launchIndex, url: request.url() }); });
  const network = await app.evaluate(({ BrowserWindow, session }, input) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) { win.setSize(1440, 940); if (!input.noForeground) win.show(); }
    globalThis.__sidebarUiNetworkBlocks = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      if (input.fixtureEndpoint && details.method === 'POST' && details.url === input.fixtureEndpoint) { callback({}); return; }
      globalThis.__sidebarUiNetworkBlocks.push({ url: details.url, resourceType: details.resourceType });
      callback({ cancel: true });
    });
    return { installed: typeof session.defaultSession.webRequest.onBeforeRequest === 'function', session: 'defaultSession' };
  }, { fixtureEndpoint: groupProviderUrl ? groupProviderUrl + '/chat/completions' : '', noForeground });
  assert.equal(network.installed, true);
  report.networkEnforcement = { method: 'Electron defaultSession blocks HTTP/HTTPS except the optional owned loopback POST', loopbackModel: Boolean(groupProviderUrl), ...network };
  writeReport();
  await page.locator('#chat-input').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('#set-theme')?.disabled);
  const identity = await app.evaluate(({ app, BrowserWindow }) => ({
    appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged,
    version: app.getVersion(), pid: process.pid, executable: process.execPath,
    windowCount: BrowserWindow.getAllWindows().length
  }));
  assert.equal(identity.userData, profile, 'tested App must use the owned profile');
  assert.equal(identity.packaged, Boolean(selectedExecutable), 'tested process must match selected launch mode');
  const info = await page.evaluate(() => window.grokbot.info());
  const reportedBuild = info?.runtime?.build;
  if (report.packageProvenance && reportedBuild?.status === 'manifest-invalid' && report.packageProvenance.manifestBytes > 16 * 1024 * 1024) {
    assert.equal(fs.realpathSync(identity.appPath), fs.realpathSync(path.join(selectedApp, 'Contents', 'Resources', 'app.asar')));
    assert.equal(reportedBuild.sourceSha256, null);
    report.packageProvenance.runtimeReport = 'embedded manifest exceeds the existing runtime display limit';
  } else {
    assert.equal(reportedBuild?.sourceSha256, sourceStart.sourceSha256, 'runtime source fingerprint must match the source checkout');
  }
  if (selectedExecutable) assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(selectedExecutable), 'candidate executable must actually run');
  report.runtimeIdentities.push({ ...identity, runtimeInfo: info });
  await page.waitForFunction(() => {
    return document.querySelector('#bot-list .bot-item') && document.querySelector('#sidebar');
  });
  await page.waitForFunction(() => document.querySelector('#sidebar-footer-actions #ob-sidebar-account-trigger'));
  return page;
}

async function currentPrefs() {
  return page.evaluate(async () => {
    const state = await window.grokbot.loadState();
    return { sidebarViews: state.sidebarViews, sidebarSwitchStyle: state.sidebarSwitchStyle,
      sidebarNavigationMode: state.sidebarNavigationMode,
      settingsPreferencesRevision: state.settingsPreferencesRevision };
  });
}
async function waitNavigationMode(mode, timeout = 10000) {
  await page.waitForFunction(expected => {
    const sidebar = document.querySelector('#sidebar');
    return window.grokbot.loadState().then(state => state.sidebarNavigationMode === expected && sidebar?.dataset.navigationMode === expected);
  }, mode, { timeout });
}
async function setNavigationMode(mode) {
  assert(['focused', 'views'].includes(mode));
  await page.locator(mode === 'focused' ? '#set-sidebar-navigation-focused' : '#set-sidebar-navigation-views').check();
  await waitNavigationMode(mode);
}
async function waitPrefs(views, style, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const prefs = await currentPrefs();
    if (JSON.stringify(prefs.sidebarViews) === JSON.stringify(views) && prefs.sidebarSwitchStyle === style) {
      const rendered = await page.evaluate(expected => {
        const switcher = document.querySelector('.ouw-switcher');
        if (!switcher || switcher.dataset.style !== expected.style) return false;
        const actual = expected.style === 'tabs'
          ? Array.from(switcher.querySelectorAll('.ouw-switcher-tab')).map(node => node.dataset.ouwView)
          : Array.from(switcher.querySelectorAll('.ouw-switcher-select option')).map(node => node.value);
        return JSON.stringify(actual) === JSON.stringify(expected.views);
      }, { views, style });
      if (rendered) return prefs;
    }
    await sleep(80);
  }
  throw new Error('Timed out waiting for real Store/renderer sidebar preferences: ' + JSON.stringify({ views, style, actual: await currentPrefs() }));
}
async function waitForEval(predicate, arg, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await page.evaluate(predicate, arg);
    if (value) return value;
    await sleep(80);
  }
  throw new Error('Timed out waiting for ' + label);
}
async function openSettings() {
  if (!(await page.locator('#set-mask').isVisible())) {
    if (!(await page.locator('#btn-settings').isVisible())) await page.locator('#ob-sidebar-account-trigger').click();
    await page.locator('#btn-settings').click();
  }
  await page.locator('#set-mask').waitFor({ state: 'visible' });
  await page.locator('#set-panel-general #set-sidebar-views-heading').waitFor({ state: 'visible' });
}
async function closeSettings() {
  if (await page.locator('#set-mask').isVisible()) {
    await page.locator('#set-close').click();
    await page.locator('#set-mask').waitFor({ state: 'hidden' });
  }
}
async function setViews(targetViews, style = null) {
  const normalized = VIEW_ORDER.filter(view => targetViews.includes(view));
  assert(normalized.length > 0, 'at least one view must stay enabled');
  let actual = (await currentPrefs()).sidebarViews;
  // Add first, then remove. This exercises real checkbox input while never
  // asking the UI to uncheck the final selected view.
  for (const view of normalized) {
    if (!actual.includes(view)) {
      await page.locator(CHECKBOX[view]).check();
      actual = (await waitPrefs([...actual, view].sort((a, b) => VIEW_ORDER.indexOf(a) - VIEW_ORDER.indexOf(b)), (await currentPrefs()).sidebarSwitchStyle)).sidebarViews;
    }
  }
  for (const view of VIEW_ORDER) {
    actual = (await currentPrefs()).sidebarViews;
    if (actual.includes(view) && !normalized.includes(view)) {
      assert(actual.length > 1, 'harness must preserve the final checked view');
      await page.locator(CHECKBOX[view]).uncheck();
      const next = actual.filter(item => item !== view);
      await waitPrefs(next, (await currentPrefs()).sidebarSwitchStyle);
    }
  }
  if (style && (await currentPrefs()).sidebarSwitchStyle !== style) {
    await page.locator(style === 'tabs' ? '#set-sidebar-switch-style-tabs' : '#set-sidebar-switch-style-dropdown').check();
    await waitPrefs(normalized, style);
  }
  await waitPrefs(normalized, style || (await currentPrefs()).sidebarSwitchStyle);
}
async function switcherState() {
  return page.evaluate(() => {
    const switcher = document.querySelector('.ouw-switcher');
    const tabs = Array.from(document.querySelectorAll('.ouw-switcher-tab')).map(node => ({ view: node.dataset.ouwView, selected: node.getAttribute('aria-selected') === 'true' }));
    const select = document.querySelector('.ouw-switcher-select');
    return { style: switcher?.dataset.style || '', tabs, options: select ? Array.from(select.options).map(option => option.value) : [],
      selectedOption: select?.value || '', activeView: document.body.dataset.ouwView || '' };
  });
}
async function waitView(view) { await page.waitForFunction(expected => document.body.dataset.ouwView === expected, view); }
async function waitBotPane(mode, botId, timeout = 12000) {
  await page.waitForFunction(({ mode, botId }) => {
    const pane = document.querySelector('#bot-right-pane');
    const panel = document.querySelector('#bot-associations-panel');
    return pane && !pane.hidden && pane.dataset.activeTab === mode && panel && !panel.hidden &&
      panel.dataset.mode === mode && panel.dataset.botId === botId && ['ready', 'empty'].includes(panel.dataset.state);
  }, { mode, botId }, { timeout });
}
async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => window.grokbot[method](value), { method, value });
}
async function scopedState(spaceId = 'personal') {
  for (let revision = 0; revision < 12; revision++) {
    const result = await invoke('unifiedWorkspaceState', { spaceId, scopeRevision: revision });
    if (result?.ok) return result;
  }
  throw new Error('Real unified-workspace:state IPC did not return for ' + spaceId);
}
async function capture(name, theme, locale, width, expectedTitle = humanProject.name) {
  await page.setViewportSize({ width, height: width === 980 ? 720 : 800 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await page.evaluate(() => {
    const sidebar = document.querySelector('#sidebar');
    const content = document.querySelector('.ouw-content');
    const view = document.body.dataset.ouwView || '';
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    return { locale: document.documentElement.lang, theme: dark ? 'dark' : 'light',
      view, width: innerWidth, sidebar: sidebar ? { clientWidth: sidebar.clientWidth, scrollWidth: sidebar.scrollWidth } : null,
      content: content ? { clientWidth: content.clientWidth, scrollWidth: content.scrollWidth, background: getComputedStyle(content).backgroundColor } : null,
      switcher: document.querySelector('.ouw-switcher')?.dataset.style || '', title: document.querySelector('[data-ouw-title]')?.textContent || '' };
  });
  assert.equal(layout.locale, locale);
  assert.equal(layout.theme, theme);
  assert.equal(layout.view, 'projects');
  assert(layout.title.includes(expectedTitle), 'expected project detail should remain visible during capture');
  assert(layout.sidebar && layout.content);
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  report.screenshots.push({ name: name + '.png', theme, locale, viewport: width });
  report.visualVariants.push({ name, theme, locale, ...layout });
  writeReport();
}
async function captureSettings(name, theme, locale, width) {
  await openSettings();
  await page.setViewportSize({ width, height: width === 980 ? 720 : 800 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const view = await page.evaluate(() => {
    const section = document.querySelector('[data-setting="侧边栏视角"]');
    const text = selector => section?.querySelector(selector)?.textContent.trim() || '';
    const checks = ['bots', 'projects', 'files'].map(name => ({
      name, label: text('#set-sidebar-view-' + name + '-label'), note: text('#set-sidebar-view-' + name + '-note'),
      checked: !!section?.querySelector('#set-sidebar-view-' + name)?.checked,
      disabled: !!section?.querySelector('#set-sidebar-view-' + name)?.disabled
    }));
    const styleLabel = text('#set-sidebar-switch-style-label');
    const styleOptions = Array.from(section?.querySelectorAll('.sidebar-switch-option') || []).map(node => node.innerText.trim());
    return { locale: document.documentElement.lang, dark: matchMedia('(prefers-color-scheme: dark)').matches,
      heading: text('#set-sidebar-views-heading'), intro: text('.sidebar-views-intro'), checks, styleLabel, styleOptions,
      previews: Array.from(section?.querySelectorAll('.sidebar-view-preview') || []).map(node => node.innerText.trim()),
      bounds: section ? { width: section.getBoundingClientRect().width, scrollWidth: section.scrollWidth, clientWidth: section.clientWidth } : null };
  });
  assert.equal(view.locale, locale);
  assert.equal(view.dark, theme === 'dark');
  assert(view.heading && view.intro && view.styleLabel && view.styleOptions.length === 2);
  assert.equal(view.checks.length, 3);
  assert(view.checks.every(item => item.label && item.note));
  assert(view.previews.length === 2 && view.previews.every(Boolean));
  await page.screenshot({ path: path.join(evidence, name + '.png'), animations: 'disabled' });
  report.screenshots.push({ name: name + '.png', theme, locale, viewport: width, surface: 'sidebar-settings' });
  report.visualVariants.push({ name, theme, locale, surface: 'sidebar-settings', ...view });
  writeReport();
  await closeSettings();
}
async function captureBotPane(name, width) {
  await page.setViewportSize({ width, height: width === 980 ? 720 : 820 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await page.evaluate(() => {
    const rect = node => {
      if (!node) return null;
      const value = node.getBoundingClientRect();
      return { x:value.x, y:value.y, width:value.width, height:value.height, right:value.right, bottom:value.bottom };
    };
    const visible = selector => {
      const node = document.querySelector(selector);
      return !!node && !node.hidden && getComputedStyle(node).display !== 'none' && node.getBoundingClientRect().width > 0;
    };
    const shortcuts = ['#btn-bot-sessions', '#btn-bot-files'].map(selector => {
      const node = document.querySelector(selector);
      return { selector, visible:visible(selector), rect:rect(node), text:node?.textContent.trim() || '', pressed:node?.getAttribute('aria-pressed'), expanded:node?.getAttribute('aria-expanded') };
    });
    const tabs = ['#bot-pane-tab-sessions', '#bot-pane-tab-files', '#bot-pane-tab-profile'].map(selector => {
      const node = document.querySelector(selector);
      return { selector, visible:visible(selector), rect:rect(node), text:node?.textContent.trim() || '', selected:node?.getAttribute('aria-selected'), tabIndex:node?.tabIndex };
    });
    const pane = document.querySelector('#bot-right-pane');
    const header = document.querySelector('#bot-header');
    const panel = document.querySelector('#bot-associations-panel');
    const sections = Array.from(panel?.querySelectorAll('[data-bot-related-section]') || []).map(node => ({
      mode:node.dataset.botRelatedSection, visible:getComputedStyle(node).display !== 'none', text:node.innerText.trim(),
      refs:Array.from(node.querySelectorAll('[data-bot-related-ref]')).map(item => item.dataset.botRelatedRef)
    }));
    const headerRect=rect(header),shortcutRects=shortcuts.map(item=>item.rect);
    return { locale:document.documentElement.lang, theme:matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light', width:innerWidth,
      paneHidden:!!pane?.hidden, paneMode:pane?.dataset.activeTab || '', panelMode:panel?.dataset.mode || '', panelState:panel?.dataset.state || '',
      botId:panel?.dataset.botId || '', shortcuts, tabs, sections,
      headerShortcutSetVisible:shortcuts.some(item=>item.visible), tabSetVisible:tabs.some(item=>item.visible),
      simultaneousSetsVisible:shortcuts.some(item=>item.visible)&&tabs.some(item=>item.visible),
      headerRect, shortcutPairFitsHeader:shortcutRects.every(item=>item&&headerRect&&item.x>=headerRect.x-1&&item.right<=headerRect.right+1),
      footerIcons:Array.from(document.querySelectorAll('#sidebar-footer-actions > #btn-new-bot,#sidebar-footer-actions > #btn-human-team,#sidebar-footer-actions > #ob-sidebar-account')).map(rect) };
  });
  await page.screenshot({ path:path.join(evidence, name + '.png'), animations:'disabled' });
  report.screenshots.push({ name:name+'.png', viewport:width, locale:layout.locale, theme:layout.theme, surface:'bot-associations-pane' });
  report.visualVariants.push({ name, ...layout });
  writeReport();
  return layout;
}
async function captureLongSpaceHeader(width, spaceName, projectTitle) {
  await page.setViewportSize({ width, height: width === 980 ? 720 : 800 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const metrics = await page.evaluate(expectedName => {
    const rect = node => {
      if (!node) return null;
      const value = node.getBoundingClientRect();
      return { x: value.x, y: value.y, left: value.left, right: value.right, top: value.top, bottom: value.bottom,
        width: value.width, height: value.height, visible: value.width > 0 && value.height > 0,
        disabled: !!node.disabled, text: node.textContent.trim(), title: node.title || '' };
    };
    const space = document.querySelector('#space-mode-trigger');
    const board = document.querySelector('.view-tab[data-view="board"]');
    const spaceTab = document.querySelector('.view-tab[data-view="space"]');
    const a = space?.getBoundingClientRect();
    const b = board?.getBoundingClientRect();
    const overlap = !!(a && b && a.width && a.height && b.width && b.height &&
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);
    return { width: innerWidth, documentWidth: document.documentElement.scrollWidth,
      mode: document.body.dataset.botMode, spaceName: expectedName, space: rect(space), board: rect(board), spaceViewTab: rect(spaceTab), overlap };
  }, spaceName);
  await page.screenshot({ path: path.join(evidence, 'team-space-header-' + width + '.png'), animations: 'disabled' });
  report.screenshots.push({ name: 'team-space-header-' + width + '.png', viewport: width, surface: 'long-space-header' });
  report.visualVariants.push({ name: 'team-space-header-' + width, locale: await page.evaluate(() => document.documentElement.lang), ...metrics });
  writeReport();
  assert.equal(metrics.width, width);
  assert.equal(metrics.mode, 'space');
  assert(metrics.space?.visible && !metrics.space.disabled && metrics.space.text.includes(spaceName));
  assert(metrics.board?.visible && !metrics.board.disabled);
  assert.equal(metrics.overlap, false, 'long Space control and Board view control must not overlap');
  assert(metrics.documentWidth <= width + 1, 'long Space header must not overflow the viewport');
  record('long-name Space control and Board tab are visually separate at ' + width, metrics);

  // Exercise the long-name Space mode control in its actual mode.
  await page.locator('#space-mode-trigger').click();
  await page.locator('#space-mode-menu').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#space-mode-trigger').getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await page.locator('#space-mode-menu').waitFor({ state: 'hidden' });

  // The product intentionally pins chat while a team Space is selected;
  // verify that the Board target receives the click without claiming a view
  // change that this mode does not permit.
  await page.locator('.view-tab[data-view="board"]').evaluate(node => {
    window.__sidebarUiHeaderClick = null;
    if (window.__sidebarUiHeaderClickListener) document.removeEventListener('click', window.__sidebarUiHeaderClickListener, true);
    window.__sidebarUiHeaderClickListener = event => {
      if (!event.target.closest('.view-tab[data-view="board"]')) return;
      window.__sidebarUiHeaderClick = { trusted: event.isTrusted };
      document.removeEventListener('click', window.__sidebarUiHeaderClickListener, true);
    };
    document.addEventListener('click', window.__sidebarUiHeaderClickListener, true);
  });
  await page.locator('.view-tab[data-view="board"]').click();
  const boardInSpaceMode = await page.evaluate(() => ({ click: window.__sidebarUiHeaderClick, view: document.body.dataset.view,
    pressed: document.querySelector('.view-tab[data-view="board"]')?.getAttribute('aria-pressed') }));
  assert.deepEqual(boardInSpaceMode, { click: { trusted: true }, view: 'chat', pressed: 'false' });
  record('long-name Space control opens and Board tab receives a real click at ' + width, { metrics, boardInSpaceMode });
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await waitView('projects');
  await page.locator('.ouw-project-title').filter({ hasText: projectTitle }).click();
  await page.locator('[data-ouw-title]').filter({ hasText: projectTitle }).waitFor({ state: 'visible' });
}
async function setTheme(theme) {
  const result = await invoke('setAppearance', theme);
  assert.equal(result?.ok, true, 'appearance must use the actual local setting IPC');
  const preference = await page.evaluate(async () => window.grokbot.getAppearance());
  assert.equal(preference.effective, theme);
  await page.waitForFunction(value => window.matchMedia('(prefers-color-scheme: dark)').matches === (value === 'dark'), theme);
}
async function setLanguage(language) {
  const result = await invoke('setLanguage', language);
  assert.equal(result?.ok, true, 'language must use actual local setting IPC');
  const preference = await page.evaluate(async () => window.grokbot.getAppearance());
  assert.equal(preference.language, language);
}
async function installIpcFixture() {
  const result = await app.evaluate(({ ipcMain }) => {
    const channel = 'state:save';
    const registry = ipcMain._invokeHandlers;
    const original = registry instanceof Map ? registry.get(channel) : null;
    if (typeof original !== 'function') return { installed: false, reason: 'production state:save handler unavailable' };
    globalThis.__sidebarUiIpc = { channel, original, failNext: false, holdNext: false, held: null, events: [] };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const fixture = globalThis.__sidebarUiIpc;
      if (fixture.failNext) {
        fixture.failNext = false;
        fixture.events.push({ kind: 'write-error-fixture', productionHandlerCalled: false, at: Date.now() });
        return { ok: false, code: 'SIDEBAR_UI_FIXTURE_WRITE_FAILED', message: 'bounded UI fixture write failure' };
      }
      fixture.events.push({ kind: 'production-save-request', productionHandlerCalled: true, at: Date.now() });
      const response = await fixture.original(...args);
      if (fixture.holdNext) {
        fixture.holdNext = false;
        fixture.held = { response, release: null };
        fixture.events.push({ kind: 'delayed-real-response-fixture', productionHandlerCalled: true, actualResponseOk: response?.ok === true, at: Date.now() });
        await new Promise(resolve => { fixture.held.release = resolve; });
        fixture.held = null;
      }
      return response;
    });
    return { installed: true };
  });
  report.ipcFixture.attempted = true;
  report.ipcFixture.installed = result.installed;
  report.ipcFixture.installReason = result.reason || null;
  fixtureInstalled = result.installed;
  return result;
}
async function installExecutorReviewFixture() {
  const result = await app.evaluate(({ ipcMain }) => {
    const channel = 'executors:inspect';
    const registry = ipcMain._invokeHandlers;
    const original = registry instanceof Map ? registry.get(channel) : null;
    if (typeof original !== 'function') return { installed: false, reason: 'production executors:inspect handler unavailable' };
    globalThis.__sidebarUiExecutorReview = { channel, original, calls: [] };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (_event, botId) => {
      globalThis.__sidebarUiExecutorReview.calls.push(String(botId || ''));
      return { ok: true, botId: String(botId || ''), state: { status: 'unknown', runId: 'fixture-unresolved-run', reason: 'EXECUTOR_RESULT_UNCONFIRMED', effectMayHaveStarted: true } };
    });
    return { installed: true, kind: 'synthetic-ui-only-unknown-receipt', runId: 'fixture-unresolved-run' };
  });
  executorReviewFixtureInstalled = result.installed;
  report.executorReviewFixture = { attempted: true, ...result };
  return result;
}
async function restoreExecutorReviewFixture() {
  if (!executorReviewFixtureInstalled || !app) return;
  const restored = await app.evaluate(({ ipcMain }) => {
    const fixture = globalThis.__sidebarUiExecutorReview;
    if (!fixture) return { restored: false, reason: 'fixture missing' };
    ipcMain.removeHandler(fixture.channel);
    ipcMain.handle(fixture.channel, fixture.original);
    return { restored: true, calls: fixture.calls };
  });
  report.executorReviewFixture = { ...(report.executorReviewFixture || {}), ...restored };
  executorReviewFixtureInstalled = false;
}
async function closeApp() {
  if (!app) return;
  await restoreExecutorReviewFixture();
  const closing = app;
  if (fixtureInstalled) {
    const restored = await app.evaluate(({ ipcMain }) => {
      const fixture = globalThis.__sidebarUiIpc;
      if (!fixture) return { restored: false, reason: 'fixture missing' };
      if (fixture.held?.release) fixture.held.release();
      ipcMain.removeHandler(fixture.channel);
      ipcMain.handle(fixture.channel, fixture.original);
      return { restored: true, events: fixture.events };
    });
    report.ipcFixture.events = restored.events || report.ipcFixture.events;
    fixtureInstalled = false;
  }
  try {
    const blocked = await app.evaluate(() => globalThis.__sidebarUiNetworkBlocks || []);
    report.blockedRequests.push(...blocked.map(item => ({ ...item, launch: report.runtimeIdentities.length - 1 })));
  } catch (error) { report.errors.push({ stage: 'network-evidence', message: error.message }); }
  const proof = await gracefulClose(closing, evidence, { timeoutMs: 90000 });
  app = null; page = null;
  const exit = await Promise.race([exitPromise || Promise.resolve(null), new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  report.exits.push({ ...exit, graceful: proof.graceful, processSignalSent: proof.processSignalSent, lifecycle: proof.lifecycle });
  assert(exit && exit.code === 0 && exit.signal === null, 'Electron must exit through normal app.quit: ' + JSON.stringify(exit));
  const archive = await waitForProfileArchive({ home: profile, archiveRoot: recovery, timeoutMs: 120000 });
  assert.equal(archive.status, 'complete', 'profile archive must complete after normal exit');
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  assert(marker.lastPostUpgradeArchive, 'profile marker must include post-upgrade archive');
  report.archives.push({ status: archive.status, archiveDirectory: archive.archiveDirectory || archive.destination || marker.lastPostUpgradeArchive,
    markerArchive: marker.lastPostUpgradeArchive, normalExit: proof.exitCode === 0 && proof.signalCode === null });
  writeReport();
}

async function verifyBotAssociationsCloseout() {
  const panel = page.locator('#bot-associations-panel');
  const [alpha, bravo] = botIds;
  const { alphaRef, bravoRelation, bravoProject, fileIds } = botPaneFixture;
  const bot = id => page.locator('#bot-list .bot-item[data-id="' + id + '"] .bot-select');
  const project = id => panel.locator('[data-bot-related-project="' + id + '"]');
  const file = id => panel.locator('[data-bot-related-file="' + fileIds[id] + '"]');
  const tab = mode => page.locator('#bot-pane-tab-' + mode);
  const editor = page.locator('#chat-input');
  const focusedShell = async () => {
    await waitView('bots');
    assert(await page.locator('#bot-list').isVisible());
    assert.equal(await page.locator('#btn-workspace-perspective').isVisible(), false);
  };

  await focusedShell();
  await editor.fill('只属于甲 Bot 的验收草稿');
  await tab('files').click();
  await waitBotPane('files', alpha);
  await tab('files').press('ArrowLeft');
  await waitBotPane('sessions', alpha);
  assert(await tab('sessions').evaluate(el => el === document.activeElement && el.getAttribute('aria-selected') === 'true'));
  assert.equal(await panel.getAttribute('aria-labelledby'), 'bot-pane-tab-sessions');
  assert.equal(await editor.inputValue(), '只属于甲 Bot 的验收草稿');
  assert.equal(await project(humanProject.id).count(), 1);
  assert.equal(await project(bravoProject.id).count(), 0);
  assert.equal(await panel.locator('[data-bot-related-file]').count(), 0);
  await page.screenshot({path: path.join(evidence, 'alpha-projects.png')});
  await project(humanProject.id).click();
  const projectPage = page.locator('[data-ouw-page-ref="Project:' + humanProject.id + '"]');
  await projectPage.waitFor({state:'visible'});
  const projectFiles = projectPage.locator('[data-ouw-project-section="files"]');
  const projectSessions = projectPage.locator('[data-ouw-project-section="sessions"]');
  const projectRoot = id => projectFiles.locator('[data-ouw-project-root="' + id + '"]');
  const [threadA, threadB] = botPaneFixture.projectSessions;
  await projectRoot(botPaneFixture.rootIds[alpha]).waitFor();
  assert.equal(await projectRoot(botPaneFixture.rootIds[bravo]).count(), 0);
  assert.equal(await projectSessions.locator('[data-ouw-project-thread]').count(), 2);
  assert.equal(await projectPage.locator('[data-ouw-relation-predicate="project_binds_root"]').count(), 0);
  await page.screenshot({path: path.join(evidence, 'project-sessions-and-files.png')});
  for (const thread of [threadA, threadB, threadA]) {
    await projectSessions.locator('[data-ouw-project-thread="' + thread.id + '"]').click();
    await page.locator('[data-ouw-page-ref="Thread:' + thread.id + '"]').waitFor({state:'visible'});
    await project(humanProject.id).click();
    await projectPage.waitFor({state:'visible'});
  }
  await projectRoot(botPaneFixture.rootIds[alpha]).click();
  await page.locator('[data-ouw-page-ref="RootBinding:' + botPaneFixture.rootIds[alpha] + '"]').waitFor({state:'visible'});
  await project(humanProject.id).click();
  await projectPage.waitFor({state:'visible'});
  await projectFiles.getByRole('button', { name: /^解除目录关联：/ }).click();
  await projectFiles.getByText('此工程尚未绑定文件夹。', { exact: true }).waitFor();
  assert.equal(await projectRoot(botPaneFixture.rootIds[alpha]).count(), 0);
  assert.equal(await projectSessions.locator('[data-ouw-project-thread]').count(), 2);
  record('Project sessions open A → B → A by exact thread IDs and the single scoped folder link disappears on unlink');
  await focusedShell();
  await bot(bravo).click();
  await waitBotPane('sessions', bravo);
  assert.equal(await project(humanProject.id).count(), 0);
  assert.equal(await project(bravoProject.id).count(), 1);
  assert.equal(await editor.inputValue(), '');
  assert.equal(await projectPage.isVisible(), false);
  record('Current Bot sessions tab opens its exact project, returns to the new Bot, and preserves the left Bot view and private drafts');

  await page.locator('#bot-pane-close').click();
  await page.locator('#btn-more').click();
  await page.locator('#menu-bot-sessions').click();
  await waitBotPane('sessions', bravo);
  assert.equal(await project(bravoProject.id).count(), 1);
  await page.locator('#project-collaboration-entry').click();
  await page.waitForFunction(() => document.body.classList.contains('opc-native-engineering-open'));
  await bot(alpha).click();
  await waitBotPane('sessions', alpha);
  assert.equal(await page.locator('#project-collaboration-engineering').isVisible(), false);
  assert.equal(await editor.inputValue(), '只属于甲 Bot 的验收草稿');
  await bot(bravo).click();
  await waitBotPane('projects', bravo);
  record('Projects stays reachable after closing the rail; a Bot switch also closes the standalone Engineering screen');

  // Hold one authentic Alpha detail reply while Bravo's newer read completes.
  // The response payload and scope validation are unchanged.
  await app.evaluate(({ipcMain}, expectedId) => {
    const channel = 'unified-workspace:detail';
    const original = ipcMain._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw Error('Missing production detail handler');
    globalThis.__associationDelay = { original, channel, expectedId, held: false, release: null, returned: false };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const fixture = globalThis.__associationDelay;
      const response = await original(...args);
      const ref = args[1]?.ref;
      if (!fixture.held && ref?.type === 'BotInstanceRef' && ref.id === expectedId) {
        if (!response?.ok || response.entity?.id !== expectedId) throw Error('Expected authentic Alpha detail');
        fixture.held = true;
        await new Promise(resolve => { fixture.release = resolve; });
        fixture.returned = true;
      }
      return response;
    });
  }, alphaRef.id);
  try {
    await bot(alpha).click();
    for (let index = 0; index < 100 && !await app.evaluate(() => !!globalThis.__associationDelay.release); index++) await sleep(25);
    assert.equal(await app.evaluate(() => !!globalThis.__associationDelay.release), true);
    assert.equal(await panel.getAttribute('data-state'), 'loading');
    assert.equal(await project(bravoProject.id).count(), 0, 'Previous Bot is cleared while loading');
    await bot(bravo).click();
    await waitBotPane('projects', bravo);
    assert.equal(await project(bravoProject.id).count(), 1);
    await tab('files').click();
    await waitBotPane('files', bravo);
    await app.evaluate(() => globalThis.__associationDelay.release());
    await sleep(100);
    assert.equal(await app.evaluate(() => globalThis.__associationDelay.returned), true);
    assert.equal(await panel.getAttribute('data-bot-id'), bravo);
    assert.equal(await file(alpha).count(), 0);
    assert.equal(await file(bravo).textContent(), botPaneFixture.samePath);
    await tab('projects').click();
    await waitBotPane('projects', bravo);
    assert.equal(await project(bravoProject.id).count(), 1);
    assert.equal(await project(humanProject.id).count(), 0);
    await focusedShell();
    record('Delayed genuine Alpha reply cannot overwrite Bravo projects or its distinct same-name FileRef');
  } finally {
    await app.evaluate(({ipcMain}) => {
      const fixture = globalThis.__associationDelay;
      fixture.release?.();
      ipcMain.removeHandler(fixture.channel);
      ipcMain.handle(fixture.channel, fixture.original);
      delete globalThis.__associationDelay;
    });
  }
  await bot(alpha).click();
  await tab('files').click();
  await waitBotPane('files', alpha);
  assert.equal(await file(alpha).textContent(), botPaneFixture.samePath);
  assert.equal(await file(bravo).count(), 0);
  assert.equal(await editor.inputValue(), '只属于甲 Bot 的验收草稿');
  await bot(bravo).click();
  await tab('projects').click();
  await waitBotPane('projects', bravo);
  const scope = await scopedState();
  const ended = await invoke('unifiedWorkspaceCommand', { spaceId:'personal', scopeRevision:scope.scopeRevision,
    operationId:operationId('closeout-unlink-bravo'), action:'endRelation', relationId:bravoRelation.id });
  assert.equal(ended?.ok, true, JSON.stringify(ended));
  await page.waitForFunction(() => document.querySelector('#bot-associations-panel')?.textContent.includes('此 Bot 暂无关联工程。'));
  assert.equal(await panel.locator('[data-bot-related-project]').count(), 0);
  assert.equal(await panel.getAttribute('tabindex'), '0', 'Keyboard users can enter a panel with no actionable rows');
  await (await app.browserWindow(page)).evaluate(win => win.setSize(980, 880));
  await setTheme('dark');
  await waitBotPane('projects', bravo);
  await page.screenshot({path:path.join(evidence, 'bravo-empty-projects-dark-980.png')});
  await tab('files').click();
  await waitBotPane('files', bravo);
  assert.equal(await file(bravo).count(), 1);
  assert.equal(await file(alpha).count(), 0);
  await focusedShell();
  await page.screenshot({path:path.join(evidence, 'bravo-files-dark-980.png')});
  record('Ending the only project link shows a focusable empty state; files stay independently bound in the narrow dark window');
}

async function verifyJarvisAttention() {
  const { taskId } = report.jarvisFixture;
  const entry = page.locator('#btn-jarvis-attention');
  const badge = entry.locator('[data-jarvis-attention-count]');
  const dialog = page.getByRole('dialog', { name: '需我处理' });
  await page.waitForFunction(() => document.body.dataset.jarvisMode === 'true');
  await page.locator('#sidebar').waitFor({ state: 'hidden' });
  await badge.waitFor({ state: 'visible' });
  assert.equal(await badge.innerText(), '3');
  await entry.click();
  await dialog.waitFor();
  await dialog.locator('[data-jarvis-review-start]:enabled').waitFor();
  assert.match(await dialog.locator('[data-jarvis-review-start]').innerText(), /一键帮我审阅.*2/);
  const item = dialog.locator('[data-jarvis-attention-target="' + taskId + '"]');
  assert.match(await item.innerText(), /请确认试运行时间/);
  assert.match(await item.innerText(), /验收 BOT 乙/);
  for (const theme of ['light', 'dark']) {
    await setTheme(theme);
    const name = 'jarvis-attention-native-' + theme + '.png';
    await page.screenshot({ path: path.join(evidence, name), animations: 'disabled' });
    report.screenshots.push({ name, surface: 'Jarvis workspace attention dialog' });
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.id === 'btn-jarvis-attention' &&
    document.activeElement.getAttribute('aria-expanded') === 'false');
  record('Jarvis rail lists the current worker action without completed legacy history and returns focus on Escape');
  await entry.click();
  await item.click();
  await page.locator('[data-ouw-page-ref="WorkTask:' + taskId + '"]').waitFor({ state: 'visible' });
  record('Jarvis opens the original worker WorkTask from the authorized workspace');
  const scope = await scopedState();
  const task = scope.tasks.find(task => task.id === taskId);
  const updated = await invoke('unifiedWorkspaceCommand', { spaceId: 'personal', scopeRevision: scope.scopeRevision,
    action: 'updateTask', operationId: operationId('fixture-jarvis-resolved'), id: taskId, expectedRevision: task.revision,
    patch: { status: 'ready' } });
  assert.equal(updated?.ok, true, JSON.stringify(updated));
  await page.waitForFunction(() => document.querySelector('[data-jarvis-attention-count]')?.textContent === '2');
  await entry.click();
  await dialog.locator('[data-jarvis-review-start]:enabled').click();
  const resultSummary = dialog.locator('[data-jarvis-review-results]');
  await page.waitForFunction(() => /审阅记录.*2/.test(document.querySelector('[data-jarvis-review-results]')?.textContent || ''));
  assert.equal(jarvisRequests.length, 2);
  const [first, second] = report.jarvisFixture.delivered;
  const checkTask = async id => (await scopedState()).tasks.find(row => row.id === id);
  assert.equal((await checkTask(first.taskId)).status, 'awaiting_review');
  assert.equal((await checkTask(second.taskId)).status, 'awaiting_review');
  await resultSummary.click();
  assert.match(await dialog.locator('[data-review-run="' + first.runId + '"]').innerText(), /建议通过/);
  await dialog.locator('[data-review-run="' + first.runId + '"]').click();
  await page.locator('[data-ouw-page-ref="Run:' + first.runId + '"]').waitFor({ state: 'visible' });
  record('One click uses the configured primary Bot and creates two advisory receipts, each opening the exact original Run');

  const latest = await checkTask(first.taskId);
  const amended = await invoke('unifiedWorkspaceCommand', { spaceId: 'personal', scopeRevision: (await scopedState()).scopeRevision,
    action: 'updateTask', operationId: operationId('fixture-review-revised'), id: latest.id, expectedRevision: latest.revision,
    patch: { goal: '试运行安排（更新后）' } });
  assert.equal(amended?.ok, true, JSON.stringify(amended));
  await entry.click();
  const settings = dialog.locator('[data-jarvis-review-settings]');
  await settings.click();
  const consent = dialog.locator('[data-jarvis-review-consent]');
  assert.match(await consent.innerText(), /当前 Vault 的个人空间/);
  await page.screenshot({ path: path.join(evidence, 'jarvis-hosting-consent-dark.png'), animations: 'disabled' });
  await consent.locator('[data-jarvis-review-cancel]').click();
  await consent.waitFor({ state: 'hidden' });
  assert.equal(jarvisRequests.length, 2);
  await settings.click();
  await consent.locator('[data-jarvis-review-confirm]').click();
  await until(async () => (await checkTask(first.taskId))?.status === 'completed', 'hosted acceptance of the newest verified delivery', 12000);
  assert.equal(jarvisRequests.length, 3);
  assert.equal((await checkTask(second.taskId)).status, 'awaiting_review');
  await page.waitForFunction(() => document.querySelector('[data-jarvis-attention-count]')?.textContent === '1');
  await page.waitForFunction(() => /审阅记录.*3/.test(document.querySelector('[data-jarvis-review-results]')?.textContent || ''));
  await resultSummary.click();
  assert.match(await dialog.locator('[data-review-run="' + first.runId + '"]').first().innerText(), /已托管验收/);
  await page.screenshot({ path: path.join(evidence, 'jarvis-hosting-receipts-dark.png'), animations: 'disabled' });
  await settings.click();
  await consent.locator('[data-jarvis-review-confirm]').click();
  await page.waitForFunction(() => document.querySelector('[data-jarvis-review-settings]')?.textContent === '托管');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  record('Hosting requires explicit consent, completes only an eligible revised delivery, records it, and can be stopped');
  report.jarvisRequests = jarvisRequests.slice();
}

(async () => {
  try {
    if (focusedGroups || jarvisAttention) await startGroupProvider();
    await seedCreatorRepositoryFixture();
    if (associationsCloseout || jarvisAttention) {
      report.profilePreparation = await prepareUnifiedProfile({ home:profile, archiveRoot:recovery, upgradeOwnerStores:true, isBoundaryHeld:() => !app });
      writeReport();
    }
    await verifyJarvisPackage();
    await launchApp();
    if (jarvisAttention) {
      await verifyJarvisAttention();
      assert.deepEqual(report.pageErrors, []);
      await closeApp();
      assert.equal(fingerprint(root).sourceSha256, report.sourceFingerprint.start);
      report.focusedRunOnly = 'native Jarvis attention rail, original worker WorkTask, and live status update';
      report.ok = true;
      report.status = 'passed';
      return;
    }
    if (associationsCloseout) {
      await verifyBotAssociationsCloseout();
      assert.deepEqual(report.pageErrors, []);
      await closeApp();
      assert.equal(fingerprint(root).sourceSha256, report.sourceFingerprint.start);
      report.focusedRunOnly = 'fixed Bot view, related projects and files, stale replies and no-project state';
      report.ok = true;
      report.status = 'passed';
      return;
    }
    const initial = await currentPrefs();
    assert.deepEqual(initial.sidebarViews, VIEW_ORDER);
    assert.equal(initial.sidebarSwitchStyle, 'tabs');
    assert.equal(initial.sidebarNavigationMode, 'focused', 'missing mode in an old saved snapshot should migrate to focused');
    await waitView('bots');
    await page.locator('#sidebar-footer-actions #ob-sidebar-account-trigger').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const pane = document.querySelector('#bot-right-pane');
      return pane && !pane.hidden && ['ready', 'empty'].includes(document.querySelector('#bot-associations-panel')?.dataset.state);
    });
    const focusedShell = await page.evaluate(() => {
      const rect = node => { const r = node.getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height }; };
      const sidebar = document.querySelector('#sidebar'), footer = document.querySelector('#sidebar-footer-actions');
      const actions = ['#ob-sidebar-account-trigger'].map(selector => document.querySelector(selector));
      return {
        mode: sidebar.dataset.navigationMode,
        sidebarWidth: sidebar.getBoundingClientRect().width,
        tabsHidden: getComputedStyle(document.querySelector('.ouw-switcher')).display === 'none',
        contextHidden: getComputedStyle(document.querySelector('.ouw-context')).display === 'none',
        footerCount: footer?.querySelectorAll(':scope > #btn-new-bot,:scope > #btn-human-team,:scope > #ob-sidebar-account').length || 0,
        footerRects: actions.map(rect),
        chrome: {
          footerOrder: [...footer.children].filter(n => n.matches('#ob-sidebar-account,#btn-new-bot,#btn-human-team')).map(n => n.id),
          account: rect(document.querySelector('#app-rail .ob-account-avatar')),
          firstBotY: rect(document.querySelector('#bot-list .bot-item')).y - rect(sidebar).y,
          railX: rect(document.querySelector('#app-rail')).x,
          brandOrVersion: !!sidebar.querySelector('.ob-sidebar-brand,#app-ver'),
          listLabel: document.querySelector('#bot-list').getAttribute('aria-label'),
          visibleHeading: sidebar.innerText.split('\n').some(line => ['机器人','Bots','OpenBot'].includes(line.trim()))
        },
        avatarCount: document.querySelectorAll('#app-rail .ob-account-avatar').length,
        accountWordsHidden: !document.querySelector('#ob-sidebar-account .ob-account-words')?.getClientRects().length,
        paneVisible: !document.querySelector('#bot-right-pane').hidden,
        paneState: document.querySelector('#bot-associations-panel').dataset.state,
        paneBotId: document.querySelector('#bot-associations-panel').dataset.botId || ''
      };
    });
    assert.equal(focusedShell.mode, 'focused');
    assert(focusedShell.sidebarWidth >= 240 && focusedShell.sidebarWidth <= 256, 'default focused width should be compact around 248px');
    assert.equal(focusedShell.tabsHidden, true);
    assert.equal(focusedShell.contextHidden, true);
    assert.equal(focusedShell.chrome.brandOrVersion, false);
    assert.equal(focusedShell.chrome.visibleHeading, false);
    assert(focusedShell.chrome.listLabel, 'Bot navigation keeps its accessible name');
    assert(focusedShell.chrome.firstBotY <= 60 && focusedShell.chrome.firstBotY >= 20, 'First Bot starts directly below the traffic-light drag region');
    assert.deepEqual(focusedShell.chrome.footerOrder, ['ob-sidebar-account']);
    assert(focusedShell.chrome.account.x - focusedShell.chrome.railX <= 24 && focusedShell.chrome.account.width >= 28, 'Account avatar visibly anchors the bottom left');
    const accountButton = page.locator('#ob-sidebar-account-trigger');
    await accountButton.focus(); await page.keyboard.press('Enter');
    await page.locator('#ob-sidebar-account-menu').waitFor({state:'visible'});
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.id === 'ob-sidebar-account-trigger' && document.querySelector('#ob-sidebar-account-menu').hidden);
    record('Lean top, leftmost account avatar and keyboard-accessible account menu', focusedShell.chrome);
    assert.equal(focusedShell.footerCount, 1, 'only the account avatar belongs in the footer');
    assert.equal(focusedShell.avatarCount, 1);
    assert.equal(focusedShell.accountWordsHidden, true);
    assert(focusedShell.footerRects.every(item => Math.abs(item.y - focusedShell.footerRects[0].y) < 2), 'footer controls should share one row');
    assert.equal(focusedShell.paneVisible, true);
    await waitBotPane('sessions', botIds[0]);
    const alphaSessionRef = botPaneFixture.threadIds[botIds[0]];
    const alphaFileRef = botPaneFixture.fileIds[botIds[0]];
    const bravoFileRef = botPaneFixture.fileIds[botIds[1]];
    const sessionRow = page.locator('#bot-associations-panel [data-bot-related-thread="' + alphaSessionRef + '"]');
    await sessionRow.waitFor({ state:'visible' });
    assert.equal((await sessionRow.textContent()).trim(), botPaneFixture.sameTitle);
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-file]').count(), 0, 'Sessions mode should not include file rows');
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-section="projects"]').count(), 0,
      'Sessions mode is separate from the Projects tab');
    assert.equal(await page.locator('#btn-bot-sessions').isVisible(), false, 'the header shortcuts yield while the pane tabs are visible');
    const sessionPaneShot = await captureBotPane('bot-pane-sessions-alpha-zh-light-1280', 1280);
    assert.equal(sessionPaneShot.panelMode, 'sessions');
    assert.equal(sessionPaneShot.simultaneousSetsVisible, false, 'only the in-pane selector should appear while the pane is open');

    await page.locator('#bot-pane-tab-files').click();
    await waitBotPane('files', botIds[0]);
    const alphaFileRow = page.locator('#bot-associations-panel [data-bot-related-file="' + alphaFileRef + '"]');
    await alphaFileRow.waitFor({ state:'visible' });
    assert.equal((await alphaFileRow.textContent()).trim(), botPaneFixture.samePath);
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-thread]').count(), 0, 'Files mode should not include session rows');
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-section="projects"]').count(), 0, 'Files mode should show only files and folders');
    const filePaneShot = await captureBotPane('bot-pane-files-alpha-zh-light-1280', 1280);
    assert.equal(filePaneShot.panelMode, 'files');
    assert.equal(filePaneShot.simultaneousSetsVisible, false);

    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden);
    await page.waitForFunction(() => document.activeElement?.id === 'btn-bot-files');
    const closedShortcutShot = await captureBotPane('bot-pane-shortcuts-closed-zh-light-1280', 1280);
    assert.deepEqual(closedShortcutShot.shortcuts.map(item => item.visible), [true, true]);
    assert.equal(closedShortcutShot.tabSetVisible, false, 'closed pane should leave the header shortcuts as the sole entry pair');
    assert.equal(closedShortcutShot.simultaneousSetsVisible, false);
    const [sessionsRect, filesRect] = closedShortcutShot.shortcuts.map(item => item.rect);
    assert(sessionsRect && filesRect && Math.abs(sessionsRect.y - filesRect.y) < 2, 'the two header buttons should share one row');
    assert(sessionsRect.right <= filesRect.x + 2 || filesRect.right <= sessionsRect.x + 2, 'the two header buttons should not overlap');
    const narrowShortcutShot = await captureBotPane('bot-pane-shortcuts-closed-zh-light-980', 980);
    assert.deepEqual(narrowShortcutShot.shortcuts.map(item => item.visible), [true, true], 'both direct shortcuts remain visible at the narrow acceptance width');
    assert(narrowShortcutShot.shortcutPairFitsHeader, 'the two narrow-width shortcuts remain within the header bounds');
    const [narrowSessionsRect, narrowFilesRect] = narrowShortcutShot.shortcuts.map(item => item.rect);
    assert(narrowSessionsRect && narrowFilesRect && Math.abs(narrowSessionsRect.y - narrowFilesRect.y) < 2, 'narrow shortcuts should share one row');
    await page.setViewportSize({ width:1440, height:940 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    await page.locator('#btn-more').click();
    await page.locator('#menu-bot-sessions').waitFor({ state:'visible' });
    await page.locator('#menu-bot-files').waitFor({ state:'visible' });
    await page.locator('#menu-bot-files').click();
    await waitBotPane('files', botIds[0]);
    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden && document.activeElement?.id === 'btn-more');

    await page.locator('#btn-bot-sessions').focus();
    await page.keyboard.press('Enter');
    await waitBotPane('sessions', botIds[0]);
    await page.waitForFunction(() => document.activeElement?.id === 'bot-pane-tab-sessions', null, { timeout:5000 });
    await page.keyboard.press('ArrowRight');
    await waitBotPane('files', botIds[0]);
    await page.waitForFunction(() => document.activeElement?.id === 'bot-pane-tab-files' && document.querySelector('#bot-pane-tab-files').getAttribute('aria-selected') === 'true');
    await page.keyboard.press('End');
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').dataset.activeTab === 'profile' &&
      document.activeElement?.id === 'bot-pane-tab-profile' && document.querySelector('#bot-associations-panel').hidden);
    await page.keyboard.press('Home');
    await waitBotPane('sessions', botIds[0]);
    await page.waitForFunction(() => document.activeElement?.id === 'bot-pane-tab-sessions');
    await page.locator('#bot-pane-close').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden && document.activeElement?.id === 'btn-bot-sessions');
    record('header shortcuts and right-pane tabs expose distinct Sessions/Files projections with roving keyboard focus and close restoration', {
      fixture:report.botPaneFixture, screenshots:['bot-pane-sessions-alpha-zh-light-1280.png','bot-pane-files-alpha-zh-light-1280.png',
        'bot-pane-shortcuts-closed-zh-light-1280.png','bot-pane-shortcuts-closed-zh-light-980.png']
    });

    await page.locator('#btn-bot-files').click();
    await waitBotPane('files', botIds[0]);
    await page.locator('#bot-list .bot-item').nth(1).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[1]);
    await waitBotPane('files', botIds[1]);
    assert.equal(await page.locator('#bot-associations-panel').getAttribute('data-bot-id'), botIds[1]);
    const bravoFileRow = page.locator('#bot-associations-panel [data-bot-related-file="' + bravoFileRef + '"]');
    await bravoFileRow.waitFor({ state:'visible' });
    assert.equal((await bravoFileRow.textContent()).trim(), botPaneFixture.samePath, 'A and B have the same visible filename');
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-file="' + alphaFileRef + '"]').count(), 0,
      'Bravo must not inherit Alpha’s same-name FileRef');
    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden);
    const bravoItem = page.locator('#bot-list .bot-item[data-id="' + botIds[1] + '"]');
    const bravoRelationsTrigger = bravoItem.locator('[data-ouw-bot-relations-menu-id="' + botIds[1] + '"]');
    // The row's ⋯ control is revealed on row hover/focus; move over its real
    // Bot selector first so the subsequent click is a normal pointer action.
    await bravoItem.locator('.bot-select').hover();
    await bravoRelationsTrigger.waitFor({ state:'visible' });
    await bravoRelationsTrigger.click();
    const bravoRelationsMenu = bravoItem.locator('.bot-relations-menu');
    await bravoRelationsMenu.waitFor({ state:'visible' });
    await bravoRelationsMenu.locator('[data-bot-pane-mode="files"]').click();
    await waitBotPane('files', botIds[1]);
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-file="' + bravoFileRef + '"]').count(), 1,
      'the Bravo row menu opens its own Files projection');
    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(id => document.querySelector('#bot-right-pane').hidden &&
      document.activeElement?.matches('[data-ouw-bot-relations-menu-id="' + id + '"]'), botIds[1]);
    await page.locator('#btn-bot-sessions').click();
    await waitBotPane('sessions', botIds[1]);
    const bravoSessionsShot = await captureBotPane('bot-pane-sessions-bravo-zh-light-980', 980);
    const bravoSessionProbe = await page.evaluate(() => {
      const pane = document.querySelector('#bot-right-pane');
      const panel = document.querySelector('#bot-associations-panel');
      return { activeTab:pane?.dataset.activeTab || '', mode:panel?.dataset.mode || '', state:panel?.dataset.state || '',
        botId:panel?.dataset.botId || '', sections:Array.from(panel?.querySelectorAll('[data-bot-related-section]') || []).map(section => ({
          name:section.dataset.botRelatedSection, visible:getComputedStyle(section).display !== 'none', text:section.innerText.trim(),
          refs:Array.from(section.querySelectorAll('[data-bot-related-ref]')).map(node => ({ type:node.dataset.botRelatedType || '', ref:node.dataset.botRelatedRef || '' }))
        })) };
    });
    report.bravoSessionProbe = bravoSessionProbe;
    writeReport();
    assert.equal(bravoSessionsShot.panelMode, 'sessions');
    assert.equal(bravoSessionsShot.botId, botIds[1]);
    assert.equal(bravoSessionsShot.simultaneousSetsVisible, false);
    assert.equal(bravoSessionProbe.activeTab, 'sessions', JSON.stringify(bravoSessionProbe));
    assert.equal(bravoSessionProbe.mode, 'sessions', JSON.stringify(bravoSessionProbe));
    assert.equal(bravoSessionProbe.botId, botIds[1], JSON.stringify(bravoSessionProbe));
    const bravoSessionSection = bravoSessionProbe.sections.find(section => section.name === 'sessions');
    assert(bravoSessionSection, 'the Bravo Sessions section should be present: ' + JSON.stringify(bravoSessionProbe));
    assert(bravoSessionSection.refs.length > 0, 'Bravo keeps its own default daily session: ' + JSON.stringify(bravoSessionProbe));
    assert(bravoSessionSection.refs.every(item => item.type === 'Thread'), 'Bravo Sessions must only contain threads');
    assert(bravoSessionSection.text.includes('验收 BOT 乙'), 'Bravo should show its own daily session, not an empty state');
    assert.equal(bravoSessionSection.refs.some(item => item.ref === 'Thread:' + alphaSessionRef), false,
      'Bravo must not show Alpha’s same-scope thread: ' + JSON.stringify(bravoSessionProbe));
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-thread="' + alphaSessionRef + '"]').count(), 0,
      'Bravo Sessions must not show Alpha’s same-scope thread');
    await page.locator('#bot-list .bot-item').nth(0).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[0]);
    await waitBotPane('sessions', botIds[0]);
    await page.locator('#bot-pane-tab-files').click();
    await waitBotPane('files', botIds[0]);
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-file="' + alphaFileRef + '"]').count(), 1);
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-file="' + bravoFileRef + '"]').count(), 0);
    record('same-name file references and Sessions projections stay scoped across Alpha/Bravo', {
      alphaBotId:botIds[0], bravoBotId:botIds[1], alphaFileRef, bravoFileRef, alphaSessionRef,
      sameFilename:botPaneFixture.samePath, bravoSessionRefs:bravoSessionSection.refs, bravoSessionText:bravoSessionSection.text,
      screenshot:'bot-pane-sessions-bravo-zh-light-980.png'
    });
    await page.setViewportSize({ width:1440, height:940 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.locator('#bot-pane-tab-sessions').click();
    await waitBotPane('sessions', botIds[0]);
    await page.locator('#bot-list .bot-item').nth(1).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[1]);
    await page.locator('#bot-list .bot-item').nth(0).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[0]);
    const teamEntry = await page.evaluate(() => {
      const original = window.OpenBotHumanTeam.open;
      window.__sidebarTeamOpenCount = 0;
      window.OpenBotHumanTeam.open = function (options) { window.__sidebarTeamOpenCount += 1; return original.call(this, options); };
      return { count: document.querySelectorAll('#btn-human-team').length,
        inFooter: !!document.querySelector('#sidebar-footer-actions #btn-human-team'),
        footerControls: document.querySelectorAll('#sidebar-footer-actions > #btn-new-bot,#sidebar-footer-actions > #btn-human-team,#sidebar-footer-actions > #ob-sidebar-account').length };
    });
    assert.deepEqual(teamEntry, { count: 1, inFooter: false, footerControls: 1 }, 'repeated header renders must not duplicate the static team trigger');
    const emptyListFooter = await page.evaluate(() => {
      const list = document.querySelector('#bot-list'), rows = Array.from(list.children);
      rows.forEach(row => { row.hidden = true; });
      const result = { rowCount: Array.from(list.children).filter(row => !row.hidden).length,
        buttonCount: document.querySelectorAll('#sidebar-footer-actions button').length,
        buttonVisible: document.querySelector('#ob-sidebar-account-trigger').getBoundingClientRect().width > 0 };
      rows.forEach(row => { row.hidden = false; });
      return result;
    });
    assert.deepEqual(emptyListFooter, { rowCount: 0, buttonCount: 1, buttonVisible: true }, 'an empty list still leaves the account reachable');
    await page.locator('#ob-sidebar-account-trigger').click();
    await page.locator('#ob-sidebar-account-menu #btn-human-team').click();
    await page.locator('#human-team-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.__sidebarTeamOpenCount), 1, 'the account menu opens the team dialog exactly once');
    await page.locator('#human-team-dialog .ht-close').click();
    await page.waitForFunction(() => document.activeElement?.id === 'ob-sidebar-account-trigger');
    await page.locator('#composer-focus').evaluate(node => node.click());
    await page.waitForFunction(() => document.body.dataset.chatFocus === 'true');
    assert.equal(await page.locator('#bot-right-pane').evaluate(node => getComputedStyle(node).display), 'none', 'focus-chat mode should hide the full right-pane wrapper');
    await page.locator('#composer-focus').evaluate(node => node.click());
    await page.waitForFunction(() => document.body.dataset.chatFocus !== 'true' && !document.querySelector('#bot-right-pane').hidden);
    assert.equal(await page.locator('#bot-right-pane').getAttribute('data-active-tab'), 'sessions', 'leaving focus-chat mode should restore the selected Sessions pane');
    await page.screenshot({ path: path.join(evidence, 'focused-default-1440.png'), animations: 'disabled' });
    report.screenshots.push({ name: 'focused-default-1440.png', viewport: 1440, surface: 'focused-bot-chat' });

    // Reproduce a real external-navigation click while the persistent
    // personal composer owns a non-collapsed selection. Establish the range
    // with keyboard input, then observe the unfocused DOM without focusing or
    // rewriting the textarea after navigation.
    const composer = page.locator('#chat-input');
    const alphaDraft = 'ALPHA-draft-start-END-' + nonce;
    const bravoDraft = 'BRAVO-different-draft-' + nonce;
    const composerProbe = () => composer.evaluate(input => ({
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      activeElementId: input.ownerDocument.activeElement?.id || '',
      focused: input.ownerDocument.activeElement === input
    }));
    const waitTwoFrames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await composer.fill(alphaDraft);
    await composer.press('Home');
    for (let index = 0; index < 7; index++) await composer.press('ArrowRight');
    for (let index = 0; index < 12; index++) await composer.press('Shift+ArrowRight');
    const alphaSetup = await composerProbe();
    assert.equal(alphaSetup.value, alphaDraft);
    assert.equal(alphaSetup.start, 7);
    assert.equal(alphaSetup.end, 19);
    assert.equal(alphaSetup.focused, true, 'the Alpha selection is established in the real Chromium textarea');

    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden);
    await page.locator('#btn-bot-files').click();
    await waitBotPane('files', botIds[0]);
    await waitTwoFrames();
    const alphaAfterHeaderFiles = await composerProbe();
    assert.equal(alphaAfterHeaderFiles.value, alphaDraft);
    assert.equal(alphaAfterHeaderFiles.start, 7);
    assert.equal(alphaAfterHeaderFiles.end, 19, 'the direct Files shortcut preserves the unfocused composer selection');
    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden);
    await page.locator('#btn-bot-sessions').click();
    await waitBotPane('sessions', botIds[0]);
    await waitTwoFrames();
    const alphaAfterHeaderSessions = await composerProbe();
    assert.equal(alphaAfterHeaderSessions.value, alphaDraft);
    assert.equal(alphaAfterHeaderSessions.start, 7);
    assert.equal(alphaAfterHeaderSessions.end, 19, 'the direct Sessions shortcut preserves the unfocused composer selection');
    await page.locator('#bot-pane-tab-files').click();
    await waitBotPane('files', botIds[0]);
    await page.locator('#bot-pane-tab-sessions').click();
    await waitBotPane('sessions', botIds[0]);
    const alphaAfterModeTabs = await composerProbe();
    assert.equal(alphaAfterModeTabs.start, 7);
    assert.equal(alphaAfterModeTabs.end, 19, 'both pane projections preserve the selected composer range');

    await page.locator('#bot-list .bot-item').nth(1).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[1]);
    await page.locator('#bot-pane-tab-profile').click();
    await page.locator('#bot-pane-tab-files').click();
    await waitBotPane('files', botIds[1]);
    await page.locator('#bot-pane-tab-sessions').click();
    await waitBotPane('sessions', botIds[1]);
    await composer.fill(bravoDraft);
    assert.equal(await composer.inputValue(), bravoDraft, 'Bravo receives a distinct real textarea draft');
    await page.locator('#bot-pane-tab-profile').click();
    await page.locator('#bot-list .bot-item').nth(0).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[0]);
    await page.locator('#bot-pane-tab-files').click();
    await waitBotPane('files', botIds[0]);
    await page.locator('#bot-pane-tab-sessions').click();
    await waitBotPane('sessions', botIds[0]);
    await page.waitForFunction(() => document.activeElement?.id === 'bot-pane-tab-sessions');
    const alphaAtTabFocus = await composerProbe();
    assert.equal(alphaAtTabFocus.value, alphaDraft);
    assert.equal(alphaAtTabFocus.focused, false);
    // Native focus can settle before Chromium's default caret clamp and the
    // composer's scheduled frame repair. Sample the range after that frame.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    const alphaAfterRelatedClick = await composerProbe();
    assert.equal(alphaAfterRelatedClick.activeElementId, 'bot-pane-tab-sessions', 'the Sessions tab stays focused after the click');
    assert.equal(alphaAfterRelatedClick.focused, false, 'selection is observed without refocusing the composer');
    assert.equal(alphaAfterRelatedClick.value, alphaDraft);
    assert.equal(alphaAfterRelatedClick.start, 7);
    assert.equal(alphaAfterRelatedClick.end, 19);
    await waitTwoFrames();
    const alphaAfterRelatedClickFrames = await composerProbe();
    assert.equal(alphaAfterRelatedClickFrames.activeElementId, 'bot-pane-tab-sessions');
    assert.equal(alphaAfterRelatedClickFrames.value, alphaDraft);
    assert.equal(alphaAfterRelatedClickFrames.start, 7);
    assert.equal(alphaAfterRelatedClickFrames.end, 19, 'the selection remains 7–19 after two animation frames');

    // A pointer held across two frames exercises the default click action
    // arriving after the first scheduled layout restoration.
    await page.locator('#bot-pane-tab-profile').click();
    const sessionsBox = await page.locator('#bot-pane-tab-sessions').boundingBox();
    assert(sessionsBox, 'the Sessions tab remains available for a real held pointer click');
    const sessionsPoint = { x: sessionsBox.x + sessionsBox.width / 2, y: sessionsBox.y + sessionsBox.height / 2 };
    await page.mouse.move(sessionsPoint.x, sessionsPoint.y);
    await page.mouse.down();
    await waitTwoFrames();
    await page.mouse.up();
    await page.waitForFunction(() => document.activeElement?.id === 'bot-pane-tab-sessions');
    await waitTwoFrames();
    const alphaAfterHeldClick = await composerProbe();
    assert.equal(alphaAfterHeldClick.activeElementId, 'bot-pane-tab-sessions');
    assert.equal(alphaAfterHeldClick.focused, false);
    assert.equal(alphaAfterHeldClick.value, alphaDraft);
    assert.equal(alphaAfterHeldClick.start, 7);
    assert.equal(alphaAfterHeldClick.end, 19, 'a real click held over two frames must retain selection after its default action');
    record('Header and Sessions/Files pane navigation preserve the unfocused personal draft and 7–19 selection', {
      alphaSetup, alphaAfterHeaderFiles, alphaAfterHeaderSessions, alphaAfterModeTabs, bravoDraft, alphaAtTabFocus, alphaAfterRelatedClick, alphaAfterRelatedClickFrames, alphaAfterHeldClick,
      clickTargets: ['header Files shortcut', 'header Sessions shortcut', 'Bravo Bot row', 'Files/Sessions pane tabs', 'Alpha Bot row', 'Sessions pane tab'], holdFrames: 2
    });
    await page.locator('#bot-list .bot-item').nth(1).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[1]);
    assert.equal(await composer.inputValue(), bravoDraft, 'the separate Bravo draft remains scoped to Bravo');
    await composer.click();
    await composer.press('Meta+A');
    await composer.press('Backspace');
    await waitTwoFrames();
    assert.equal(await composer.inputValue(), '', 'the fixture clears the Bravo draft through real keyboard input');
    await page.locator('#bot-list .bot-item').nth(0).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[0]);
    assert.equal(await composer.inputValue(), alphaDraft, 'the separate Alpha draft remains scoped to Alpha');
    await composer.click();
    await composer.press('Meta+A');
    await composer.press('Backspace');
    await waitTwoFrames();
    assert.equal(await composer.inputValue(), '', 'the fixture restores the pre-existing empty Alpha composer through real keyboard input');

    if (process.env.OPENBOT_SIDEBAR_PANE_FOCUS_ONLY === '1') {
      const bravoRow = page.locator('#bot-list .bot-item[data-id="'+botIds[1]+'"]');
      const pinnedList = page.locator('#sidebar-pinned-bots');
      const pinnedStyle = await pinnedList.evaluate(section => {
        const tile=section.querySelector('.sidebar-pinned-bot');
        return {avatar:tile.querySelector('.bot-avatar-stack').getBoundingClientRect().width,
          name:parseFloat(getComputedStyle(tile.querySelector('.bname')).fontSize),
          divider:parseFloat(getComputedStyle(section).borderBottomWidth)};
      });
      assert(pinnedStyle.avatar >= 52 && pinnedStyle.name >= 12, 'pinned identity is visibly larger than an ordinary row');
      assert.equal(pinnedStyle.divider, 0, 'space alone separates pinned Bots and list groups');
      assert.equal(await pinnedList.locator('.bot-item[data-id="'+botIds[0]+'"]').count(), 1);
      async function chooseBravoAction(action) {
        await bravoRow.hover();
        await bravoRow.locator('.bot-association-menu-trigger').click();
        await bravoRow.locator('[data-sidebar-action="'+action+'"]').click();
      }
      await chooseBravoAction('group');
      const groupDialog = page.locator('#sidebar-bot-group-editor');
      await groupDialog.locator('select').selectOption('new');
      await groupDialog.locator('#sidebar-group-name').fill('产品设计');
      await groupDialog.locator('button[type="submit"]').click();
      const group = page.locator('.bot-list-group').filter({has:page.locator('.bot-list-group-heading', {hasText:'产品设计'})});
      await group.locator('[data-id="'+botIds[1]+'"]').waitFor();
      await chooseBravoAction('pin');
      assert.deepEqual(await pinnedList.locator('.bot-item').evaluateAll(rows=>rows.map(row=>row.dataset.id)), botIds);
      await chooseBravoAction('pin');
      await group.locator('[data-id="'+botIds[1]+'"]').waitFor();
      await page.locator('#btn-search-bots').click();
      await page.locator('#sidebar-bot-search').fill('产品设计');
      assert.deepEqual(await page.locator('#bot-list .bot-item').evaluateAll(rows=>rows.map(row=>row.dataset.id)), [botIds[1]]);
      await page.locator('#sidebar-bot-search').press('Escape');
      await page.locator('#btn-sidebar-create').click();
      await page.locator('#sidebar-create-menu [data-sidebar-create="group"]').waitFor({state:'visible'});
      await page.keyboard.press('Escape');
      await page.locator('#sidebar').screenshot({path:path.join(evidence,'organization-sidebar.png'),animations:'disabled'});
      report.screenshots.push({name:'organization-sidebar.png',surface:'pinned Bot and named group'});
      record('Pinned Bots, saved group, scoped search, create menu and preserved footer work in the running desktop', {pinnedDefault:botIds[0],groupedBot:botIds[1]});
      // Exercise the packaged preload, IPC sender guard, resolver and actual HTTP
      // transport. Only the two-Bot provider reply is synthetic and loopback-only.
      const savedGroups = () => page.evaluate(() => JSON.parse(localStorage.getItem('openbot.sidebar.organization.v1')));
      await group.locator('[data-edit-sidebar-group]').click();
      const layoutMenu = page.locator('#sidebar-layout-menu');
      await layoutMenu.getByRole('menuitem', {name:'置顶分组',exact:true}).click();
      await layoutMenu.waitFor({state:'hidden'});
      const disclosure = group.locator('[data-collapse-sidebar-group]');
      await disclosure.click();
      assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
      assert.equal(await group.locator('.bot-group-pin').count(), 1);
      assert.deepEqual(await page.locator('#bot-list .bot-item').evaluateAll(rows => rows.map(row => row.dataset.id)), [botIds[0]]);
      const filter = page.locator('#sidebar-group-filter');
      await page.locator('#btn-sidebar-filter').click();
      await filter.getByRole('checkbox', { name: '产品设计', exact: true }).uncheck();
      await page.locator('#sidebar').screenshot({ path: path.join(evidence, 'smart-groups-filter.png'), animations: 'disabled' });
      report.screenshots.push({ name: 'smart-groups-filter.png', surface: 'group filter and always-visible personal pin' });
      await filter.getByRole('checkbox', { name: '产品设计', exact: true }).press('Escape');
      assert.equal(await group.count(), 0);
      assert.equal(await pinnedList.locator('.bot-item').count(), 1);
      const before = await savedGroups();
      const preview = page.locator('#sidebar-group-preview');
      async function previewGroups() {
        await page.locator('#btn-sidebar-suggest').click();
        await preview.locator('[data-sg-apply]:enabled, [data-sg-retry]:visible').first().waitFor();
        assert.equal(await preview.locator('[data-sg-apply]').isEnabled(), true, await preview.locator('[data-sg-status]').innerText());
        assert.match(await preview.locator('[data-sg-status]').innerText(), /验收 BOT 甲/);
        assert.deepEqual(await preview.locator('[data-sg-list] li').allTextContents(), bots.map(bot => bot.name));
      }
      await previewGroups();
      await preview.screenshot({ path: path.join(evidence, 'smart-groups-preview.png'), animations: 'disabled' });
      report.screenshots.push({ name: 'smart-groups-preview.png', surface: 'suggested group assignments before confirmation' });
      await preview.locator('[data-sg-cancel]').click();
      assert.deepEqual(await savedGroups(), before);
      await previewGroups();
      await preview.locator('[data-sg-apply]').click();
      await preview.waitFor({ state: 'hidden' });
      const after = await savedGroups();
      assert.equal(groupRequests.length, 2, 'two generations, no model call on confirmation');
      assert.deepEqual(after.groups.find(g => g.name === '指挥组').botIds, [botIds[0]]);
      const kept = after.groups.find(g => g.name === '产品设计');
      assert.deepEqual(kept.botIds, [botIds[1]]);
      assert.equal(kept.pinned, true);
      assert.equal(kept.collapsed, true);
      assert.deepEqual(after.hiddenGroups, before.hiddenGroups);
      assert.deepEqual(after.pins, before.pins);
      await page.locator('#btn-sidebar-filter').click();
      await filter.locator('[data-show-all-groups]').click();
      await filter.getByRole('checkbox', { name: '产品设计', exact: true }).press('Escape');
      assert.equal(await group.locator('[data-collapse-sidebar-group]').getAttribute('aria-expanded'), 'false');
      assert.equal(await page.locator('#bot-list .bot-list-group').first().getAttribute('data-group-id'), kept.id);
      await group.locator('[data-collapse-sidebar-group]').click();
      assert.equal(await bravoRow.count(), 1);
      record('Actual desktop suggestion preview, cancel, confirm, pinned group, filtering and folding with two owned loopback model calls', { modelCalls: groupRequests.length, pinnedBot: botIds[0], retainedGroupId: kept.id });
      const otherId = await page.locator('#bot-list .bot-item.active').getAttribute('data-id');
      const select = bravoRow.locator('.bot-select');
      const menu = bravoRow.getByRole('menu');
      await select.click({ button: 'right', position: { x: 12, y: 12 } });
      await menu.waitFor();
      assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['会话','文件','置顶到侧栏','组内置顶','移入分组…']);
      assert.equal(await page.locator('#bot-list .bot-item.active').getAttribute('data-id'),otherId);
      await menu.screenshot({path:path.join(evidence,'bot-context-actions.png')});
      report.screenshots.push({name:'bot-context-actions.png',surface:'context menu opened from a Bot row'});
      await page.keyboard.press('Escape');
      assert.equal(await select.evaluate(el=>el===document.activeElement),true);
      await select.press('Shift+F10');
      await menu.getByRole('menuitem',{name:'文件',exact:true}).click();
      await page.waitForFunction(id=>document.querySelector('#bot-list .bot-item.active')?.dataset.id===id,botIds[1]);
      assert.equal(await page.locator('#bot-pane-tab-files').getAttribute('aria-selected'),'true');
      const name = await bravoRow.locator('.bot-name-text').boundingBox();
      assert(name);
      await page.mouse.move(name.x+name.width/2,name.y+name.height/2);
      await page.mouse.down();
      await page.mouse.move(name.x+name.width/2+12,name.y+name.height/2,{steps:4});
      await page.waitForFunction(()=>document.querySelector('#bot-list').dataset.sidebarDragIntent==='sort');
      const target = await pinnedList.locator('.bot-item').first().boundingBox();
      await page.mouse.move(target.x+target.width*.80,target.y+target.height*.50,{steps:10});
      await page.mouse.up();
      await page.waitForFunction(id=>document.querySelector('#sidebar-pinned-bots [data-id="'+id+'"]'),botIds[1]);
      const reordered=await savedGroups();
      assert.deepEqual(reordered.pins,botIds);
      assert.deepEqual(reordered.groups.find(g=>g.id===kept.id).botIds,[botIds[1]]);
      await pinnedList.locator('.bot-item').last().locator('.bot-select').click({button:'right',position:{x:10,y:10}});
      await pinnedList.getByRole('menuitem',{name:'取消置顶',exact:true}).click();
      assert.equal(await group.locator('.bot-item').count(),1);
      await page.locator('#btn-sidebar-create').click();
      await page.locator('#sidebar-create-menu [data-sidebar-create="group-chat"]').waitFor();
      await page.locator('#sidebar-create-menu').screenshot({path:path.join(evidence,'new-group-chat-menu.png')});
      report.screenshots.push({name:'new-group-chat-menu.png',surface:'personal sidebar create group chat entry'});
      await page.keyboard.press('Escape');
      record('Direct Bot context actions, pinned drag and create-chat entry work together', { keyboard:'Shift+F10',rightClickTarget:botIds[1],pinsAfterDrop:reordered.pins });

      await closeApp();
      report.sourceFingerprint.end = fingerprint(root).sourceSha256;
      report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
      assert.equal(report.sourceFingerprint.stable, true, 'source must remain frozen during focused pane acceptance');
      report.focusedRunOnly = 'bot-pane shortcuts, panes, projections, keyboard, Bot scope, and composer selection';
      report.ok = true;
      report.status = 'passed';
      report.finishedAt = new Date().toISOString();
      fs.rmSync(profile, { recursive:true, force:true });
      for (const dir of [xdgData, xdgConfig, xdgCache, tempDir]) fs.rmSync(dir, { recursive:true, force:true });
      report.profileRemoved = !fs.existsSync(profile);
      report.recoveryDirectoryRetained = fs.existsSync(recovery);
      return;
    }

    const resizeHandle = page.locator('#sidebar-resize-handle');
    await resizeHandle.focus();
    for (let index = 0; index < 16; index++) await page.keyboard.press('ArrowLeft');
    const narrowFooter = await page.evaluate(() => ({
      width: document.querySelector('#sidebar').getBoundingClientRect().width,
      buttons: ['#ob-sidebar-account-trigger'].map(selector => {
        const node = document.querySelector(selector), rect = node.getBoundingClientRect();
        return { visible: rect.width > 0 && rect.height > 0, y: rect.y, left: rect.left, right: rect.right };
      })
    }));
    assert.equal(Math.round(narrowFooter.width), 60);
    assert(narrowFooter.buttons.every(item => item.visible), 'the account control must remain visible at the minimum width');
    assert(narrowFooter.buttons.every(item => Math.abs(item.y - narrowFooter.buttons[0].y) < 2), 'minimum-width footer must remain one row');
    await resizeHandle.press('Home');
    assert.equal(Math.round(await page.locator('#sidebar').evaluate(node => node.getBoundingClientRect().width)), 248);
    const reviewFixture = await installExecutorReviewFixture();
    assert.equal(reviewFixture.installed, true, 'synthetic unknown-receipt fixture should wrap the real inspect IPC handler');
    await page.locator('#bot-list .bot-item').nth(1).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[1]);
    await page.locator('#bot-list .bot-item').nth(0).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[0]);
    await page.locator('#executor-review-notice').waitFor({ state: 'visible' });
    const reviewNotice = await page.evaluate(() => {
      const notice = document.querySelector('#executor-review-notice'), button = document.querySelector('#executor-review-open');
      const style = getComputedStyle(notice), buttonStyle = getComputedStyle(button);
      return { botId:notice.dataset.botId, runId:notice.dataset.runId, text:notice.innerText.trim(),
        noticeDisplay:style.display, noticeBackground:style.backgroundColor, buttonDisplay:buttonStyle.display,
        buttonMinHeight:buttonStyle.minHeight };
    });
    assert.equal(reviewNotice.botId, botIds[0]);
    assert.equal(reviewNotice.runId, 'fixture-unresolved-run');
    assert(reviewNotice.text.includes('核查上一轮'));
    await page.screenshot({ path: path.join(evidence, 'executor-review-synthetic-unknown.png'), animations: 'disabled' });
    report.screenshots.push({ name: 'executor-review-synthetic-unknown.png', viewport: 1440, surface: 'synthetic-unknown-receipt-notice' });
    await setTheme('dark');
    await page.screenshot({ path: path.join(evidence, 'executor-review-synthetic-unknown-dark.png'), animations: 'disabled' });
    report.screenshots.push({ name: 'executor-review-synthetic-unknown-dark.png', viewport: 1440, theme: 'dark', surface: 'synthetic-unknown-receipt-notice' });
    await setTheme('light');
    await page.locator('#executor-review-open').focus();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'executor-review-open', 'the review action must receive keyboard focus');
    await page.keyboard.press('Enter');
    await page.locator('#ob-executor-switch-overlay').waitFor({ state: 'visible' });
    await page.locator('#ob-executor-switch-overlay .ob-executor-switch-close').click();
    await restoreExecutorReviewFixture();
    await page.locator('#bot-list .bot-item').nth(1).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[1]);
    await page.locator('#bot-list .bot-item').nth(0).locator('.bot-select').click();
    await page.waitForFunction(id => document.querySelector('#bot-list .bot-item.active')?.dataset.id === id, botIds[0]);
    await page.waitForFunction(() => document.querySelector('#executor-review-notice')?.hidden === true);
    record('synthetic unresolved receipt shows a compact, keyboard-reachable review action and opens the existing executor review surface', { reviewNotice, fixture: report.executorReviewFixture });
    await page.setViewportSize({ width: 980, height: 720 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(evidence, 'focused-default-980.png'), animations: 'disabled' });
    report.screenshots.push({ name: 'focused-default-980.png', viewport: 980, surface: 'focused-bot-chat' });
    await page.setViewportSize({ width: 1440, height: 940 });
    await openSettings();
    assert.equal(await page.locator('#set-sidebar-navigation-focused').isChecked(), true);
    assert.equal(await page.locator('#sidebar-views-advanced').isVisible(), false, 'three-view controls should be hidden until opted in');
    await captureSettings('focused-settings-light-1440', 'light', 'zh-CN', 1440);
    const initialSwitcher = await switcherState();
    await openSettings();
    assert.equal(await page.locator('#set-sidebar-navigation-focused').isChecked(), true);
    assert.equal(await page.locator('.ouw-switcher').isVisible(), false, 'focused mode should hide the three perspective tabs');
    record('legacy three-view snapshot defaults to focused layout with compact sidebar, related Bot pane and one-row footer', { persisted: initial, layout: focusedShell, switcher: initialSwitcher });

    await setNavigationMode('views');
    assert.equal(await page.locator('#sidebar-views-advanced').isVisible(), true);
    await closeSettings();
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const optedSwitcher = await switcherState();
    assert.deepEqual(optedSwitcher.tabs.map(item => item.view), VIEW_ORDER);
    record('Settings radio opts into the preserved three-view sidebar', { prefs: await currentPrefs(), switcher: optedSwitcher });
    const viewsFooter = await page.evaluate(() => {
      const footer = document.querySelector('#sidebar-footer-actions');
      const controls = ['#ob-sidebar-account-trigger'].map(selector => document.querySelector(selector));
      const rect = node => { const value = node.getBoundingClientRect(); return { x:value.x, y:value.y, width:value.width, height:value.height }; };
            return {
        mode: document.querySelector('#sidebar')?.dataset.navigationMode || '',
        ids: Array.from(footer?.children || []).map(node => node.id),
        rects: controls.map(rect),
        avatarCount: document.querySelectorAll('#app-rail .ob-account-avatar').length,
        accountWordsDisplay: document.querySelector('#ob-sidebar-account .ob-account-words')?.getClientRects().length ? 'visible' : 'none',
        accountArrowDisplay: document.querySelector('#ob-sidebar-account .ob-account-arrow')?.getClientRects().length ? 'visible' : 'none',
        menuActionsReachable: ['#btn-human-team', '#btn-cloud', '#btn-agents', '#btn-settings'].every(selector => !!document.querySelector('#ob-sidebar-account-menu ' + selector))
      };
    });
    assert.equal(viewsFooter.mode, 'views');
    assert.deepEqual(viewsFooter.ids, ['ob-sidebar-account'], 'views mode keeps the account avatar in the footer');
    assert(viewsFooter.rects.every(item => item.width > 0 && item.height > 0), 'the account control remain visible in views mode');
    assert(viewsFooter.rects.every(item => Math.abs(item.y - viewsFooter.rects[0].y) < 2), 'views-mode footer controls stay on one row');
    assert(viewsFooter.rects.slice(0, 2).every(item => item.width <= 34), 'new Bot and group actions remain compact icon controls');
    assert.equal(viewsFooter.avatarCount, 1, 'views mode shows exactly one avatar');
    assert.equal(viewsFooter.accountWordsDisplay, 'none', 'account name and status stay out of the footer');
    assert.equal(viewsFooter.accountArrowDisplay, 'none');
    assert.equal(viewsFooter.menuActionsReachable, true, 'account, cloud, agents and settings actions remain in the avatar menu');
    await page.screenshot({ path: path.join(evidence, 'views-footer-1440.png'), animations: 'disabled' });
    report.screenshots.push({ name: 'views-footer-1440.png', viewport: 1440, surface: 'three-view-mode-compact-footer' });
    record('three-view mode keeps a single account avatar in the footer', viewsFooter);

    await openSettings();
    for (let mask = 1; mask <= 7; mask++) {
      const target = VIEW_ORDER.filter((_, index) => mask & (1 << index));
      await setViews(target, 'tabs');
      const state = await switcherState();
      assert.deepEqual(state.tabs.map(item => item.view), target, 'only selected views should render as tabs for mask ' + mask);
      if (target.length === 1) {
        const selected = CHECKBOX[target[0]];
        assert.equal(await page.locator(selected).isChecked(), true);
        assert.equal(await page.locator(selected).isDisabled(), true, 'last selected view should be disabled');
      }
      record('real checkbox combination ' + target.join('+') + ' keeps selected tabs and protects the last view', { target, state });
    }
    await setViews(['bots', 'files'], 'tabs');
    await closeSettings();
    await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').focus();
    await page.keyboard.press('ArrowRight'); await waitView('files');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.ouwView), 'files');
    await page.keyboard.press('Home'); await waitView('bots');
    await page.keyboard.press('ArrowLeft'); await waitView('files');
    assert.deepEqual((await switcherState()).tabs.map(item => item.view), ['bots', 'files']);
    record('tab keyboard traverses only visible views', { path: ['bots', 'files', 'bots', 'files'], visible: ['bots', 'files'] });

    await openSettings();
    await page.locator('#set-sidebar-switch-style-dropdown').check();
    await waitPrefs(['bots', 'files'], 'dropdown');
    await closeSettings();
    let dropdown = await switcherState();
    assert.deepEqual(dropdown.options, ['bots', 'files']);
    await page.locator('.ouw-switcher-select').selectOption('bots'); await waitView('bots');
    assert.deepEqual((await switcherState()).options, ['bots', 'files']);
    if (process.env.OPENBOT_UNIFIED_UI_NATIVE_CUA === '1') {
      await page.evaluate(() => {
        const select = document.querySelector('.ouw-switcher-select');
        if (!select) throw new Error('Native dropdown select is missing.');
        window.__sidebarNativeDropdownChanges = [];
        select.addEventListener('change', event => {
          window.__sidebarNativeDropdownChanges.push({ isTrusted: event.isTrusted === true,
            value: select.value, activeView: document.body.dataset.ouwView || '', at: Date.now() });
        });
      });
      const before = await page.evaluate(() => {
        const select = document.querySelector('.ouw-switcher-select');
        const rect = select.getBoundingClientRect();
        return { viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
          options: Array.from(select.options).map(option => option.value), value: select.value,
          activeView: document.body.dataset.ouwView || '',
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height,
            left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } };
      });
      assert.deepEqual(before.options, ['bots', 'files']);
      assert.equal(before.value, 'bots');
      assert.equal(before.activeView, 'bots');
      const identity = report.runtimeIdentities[report.runtimeIdentities.length - 1] || {};
      const ready = { status: 'ready', targetApp: selectedApp || null,
        identity: { pid: identity.pid || null, executable: identity.executable || null,
          appPath: identity.appPath || null, userData: identity.userData || null, packaged: identity.packaged === true },
        ...before };
      report.nativeDropdownCua = ready;
      fs.writeFileSync(path.join(evidence, 'native-dropdown-keyboard-ready.json'), JSON.stringify(ready, null, 2) + '\n', { mode: 0o600 });
      await page.screenshot({ path: path.join(evidence, 'native-dropdown-keyboard-ready.png'), animations: 'disabled' });
      writeReport();
      console.log('READY_NATIVE_DROPDOWN_CUA ' + JSON.stringify(ready));
      const timeoutMs = Number(process.env.OPENBOT_UNIFIED_UI_NATIVE_CUA_TIMEOUT_MS) || 60000;
      try {
        await page.waitForFunction(() => {
          const select = document.querySelector('.ouw-switcher-select');
          return select?.value === 'files' && document.body.dataset.ouwView === 'files' &&
            (window.__sidebarNativeDropdownChanges || []).some(change => change.isTrusted &&
              change.value === 'files' && change.activeView === 'files');
        }, null, { timeout: timeoutMs });
      } catch (error) {
        report.nativeDropdownCua = { ...ready, status: 'timed-out', timeoutMs, message: error.message };
        writeReport();
        throw error;
      }
      const after = await page.evaluate(() => ({ viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
        value: document.querySelector('.ouw-switcher-select')?.value || '', activeView: document.body.dataset.ouwView || '',
        changes: window.__sidebarNativeDropdownChanges || [] }));
      const trustedChange = after.changes.find(change => change.isTrusted && change.value === 'files' && change.activeView === 'files');
      assert(trustedChange, 'CUA must cause a trusted native select change to Files.');
      assert.equal(after.value, 'files');
      assert.equal(after.activeView, 'files');
      report.nativeDropdownCua = { status: 'passed', targetApp: selectedApp || null, identity: ready.identity,
        before, after, trustedChange };
      fs.writeFileSync(path.join(evidence, 'native-dropdown-keyboard-result.json'), JSON.stringify(report.nativeDropdownCua, null, 2) + '\n', { mode: 0o600 });
      await page.screenshot({ path: path.join(evidence, 'native-dropdown-keyboard-result.png'), animations: 'disabled' });
      writeReport();
      record('native CUA keyboard changes the dropdown to Files through a trusted event', report.nativeDropdownCua);
    } else {
      await page.locator('.ouw-switcher-select').selectOption('files'); await waitView('files');
      report.pendingChecks = (report.pendingChecks || []).concat(['SV02-dropdown-keyboard traversal: native select keyboard input requires separate foreground-system verification; Playwright ArrowDown did not move its value.']);
    }
    assert.deepEqual((await switcherState()).options, ['bots', 'files']);
    record('dropdown native selection exposes and switches only visible views', { options: dropdown.options, selection: await switcherState() });

    await openSettings();
    await installIpcFixture();
    if (fixtureInstalled) {
      await setViews(VIEW_ORDER, 'tabs');
      await app.evaluate(() => { globalThis.__sidebarUiIpc.failNext = true; });
      await page.locator(CHECKBOX.files).click();
      await page.waitForFunction(() => /失败|fail/i.test(document.querySelector('#set-sidebar-views-status')?.textContent || ''));
      assert.deepEqual((await currentPrefs()).sidebarViews, VIEW_ORDER, 'failed state:save must retain actual stored preferences');
      assert.equal(await page.locator(CHECKBOX.files).isChecked(), true, 'failed state:save should restore the checkbox from persisted preferences');
      assert.deepEqual((await switcherState()).tabs.map(item => item.view), VIEW_ORDER);
      record('bounded write-error fixture returns the real Store value without falsely accepting the change', { status: await page.locator('#set-sidebar-views-status').textContent() });

      await app.evaluate(() => { globalThis.__sidebarUiIpc.holdNext = true; });
      await page.locator(CHECKBOX.projects).uncheck();
      const held = await app.evaluate(async () => {
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          if (globalThis.__sidebarUiIpc?.held) return true;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return false;
      });
      assert.equal(held, true, 'the real production handler should reach the bounded response hold');
      const busyState = await page.evaluate(() => ({
        checkboxes: ['bots', 'projects', 'files'].map(name => document.querySelector('#set-sidebar-view-' + name)?.disabled),
        styles: ['tabs', 'dropdown'].map(name => document.querySelector('#set-sidebar-switch-style-' + name)?.disabled),
        reset: document.querySelector('#set-sidebar-views-reset')?.disabled
      }));
      assert.deepEqual(busyState, { checkboxes: [true, true, true], styles: [true, true], reset: true },
        'all preference controls should be disabled while the real save response is pending');
      const eventCountWhileHeld = await app.evaluate(() => globalThis.__sidebarUiIpc.events.length);
      await page.locator('#set-sidebar-view-bots').evaluate(node => node.click());
      await page.locator('#set-sidebar-switch-style-tabs').evaluate(node => node.click());
      await page.locator('#set-sidebar-views-reset').evaluate(node => node.click());
      assert.equal(await app.evaluate(() => globalThis.__sidebarUiIpc.events.length), eventCountWhileHeld,
        'disabled quick interactions must not issue additional state:save IPC calls');
      assert.deepEqual((await currentPrefs()).sidebarViews, ['bots', 'files']);
      const latestSave = await page.evaluate(async () => {
        const latest = await window.grokbot.loadState();
        latest.sidebarSwitchStyle = 'dropdown';
        return window.grokbot.saveState(latest);
      });
      assert.equal(latestSave?.ok, true, 'concurrent latest state must use the real state:save production handler');
      await app.evaluate(() => { globalThis.__sidebarUiIpc.held?.release?.(); });
      await waitPrefs(['bots', 'files'], 'dropdown');
      assert.deepEqual((await switcherState()).options, ['bots', 'files']);
      report.ipcFixture.events = await app.evaluate(() => globalThis.__sidebarUiIpc?.events || []);
      record('delayed production save response rereads the newer persisted preference authority', { latest: await currentPrefs(), fixtureEvents: report.ipcFixture.events });
    } else {
      report.ipcFixture.skipped = 'production state:save handler unavailable; no write-error or stale-response claim';
      report.pendingChecks = (report.pendingChecks || []).concat(['SV03-write-error-and-delayed-real-response-fixture']);
    }

    // Return to a reviewable state, then use actual UI clicks and IPC to preserve
    // project/task/thread records and both composers while the current view hides.
    await setViews(VIEW_ORDER, 'tabs');
    await closeSettings();
    await page.locator('#chat-input').fill('旧聊天草稿：跨工作视角保留');
    const personalState = await scopedState('personal');
    assert(personalState.bots.length >= 2);
    const botRef = personalState.bots.find(item => item.botId === botIds[0]) || personalState.bots[0];
    const taskResult = await invoke('unifiedWorkspaceCommand', { spaceId: 'personal', scopeRevision: 1, operationId: operationId('ipc-task'),
      action: 'createTask', ownerBotRef: { type: 'BotInstanceRef', id: botRef.id }, primaryProjectId: humanProject.id,
      goal: '实际 IPC 创建的侧栏任务 ' + nonce.slice(0, 5), acceptanceCriteria: 'Only metadata, no task run.' });
    assert.equal(taskResult.ok, true);
    const threadResult = await invoke('unifiedWorkspaceCommand', { spaceId: 'personal', scopeRevision: 1, operationId: operationId('ipc-thread'),
      action: 'createThread', botRef: { type: 'BotInstanceRef', id: botRef.id }, taskId: taskResult.entity.id,
      title: '实际 IPC 创建的侧栏会话 ' + nonce.slice(0, 5) });
    assert.equal(threadResult.ok, true);
    const projectState = await scopedState('personal');
    assert(projectState.projects.some(item => item.id === humanProject.id));
    assert(projectState.tasks.some(item => item.id === taskResult.entity.id && item.creator.kind === 'human' && item.creator.id));
    assert(projectState.threads.some(item => item.id === threadResult.entity.id && item.creator.kind === 'human' && item.creator.id));
    const threadDraft = '统一工作空间会话草稿：跨工作视角保留';
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click(); await waitView('projects');
    await page.locator('.ouw-project-title').filter({ hasText: humanProject.name }).click();
    await page.locator('.ouw-related-entity-row').first().waitFor({ state: 'visible' });
    const persistedHumanRows = await page.locator('.ouw-related-entity-row .ouw-creator-avatar[data-creator-kind="human"][data-creator-evidence-kind="fixture-recorded-creator"]').count();
    assert.equal(persistedHumanRows, 2, 'both trusted persisted-human DTO records must be visible');
    const newHumanRow = await page.locator('.ouw-related-entity-row .ouw-creator-avatar[data-creator-kind="human"]').evaluateAll(nodes => nodes.map(node => node.dataset.creatorEvidenceKind));
    assert(newHumanRow.includes('desktop-owner-command'), 'new owner-created item must display the evidence kind supplied by its real DTO');
    record('real creator DTOs render two distinct recorded humans and the new desktop-owner Human', { persistedHumanRows, evidenceKinds: newHumanRow });

    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click(); await waitView('projects');
    const expectedKinds = { [legacyIds.human]: 'human', [legacyIds.bot]: 'bot', [legacyIds.unknown]: 'unknown' };
    const legacyRows = {};
    for (const [legacyId, expectedKind] of Object.entries(expectedKinds)) {
      const row = page.locator('.ouw-task-row').filter({ hasText: legacyTasks.find(item => item.id === legacyId).title }).first();
      await row.waitFor({ state: 'visible' });
      const avatar = await row.locator('.ouw-creator-avatar').evaluate(node => ({ kind: node.dataset.creatorKind, evidence: node.dataset.creatorEvidenceKind }));
      assert.equal(avatar.kind, expectedKind);
      legacyRows[legacyId] = avatar;
    }
    assert.equal(legacyRows[legacyIds.human].evidence, 'recorded-human-role');
    assert(legacyRows[legacyIds.bot].evidence && /dispatch/.test(legacyRows[legacyIds.bot].evidence));
    record('legacy creator avatars follow recorded dispatch provenance, including unknown', { rows: legacyRows });

    const threadRow = page.locator('.ouw-thread-row').filter({ hasText: threadResult.entity.title }).first();
    await threadRow.waitFor({ state: 'visible' });
    await threadRow.click();
    await page.locator('.ouw-composer-input').waitFor({ state: 'visible' });
    await page.locator('.ouw-composer-input').fill(threadDraft);
    await waitForEval(async id => {
      const result = await window.grokbot.unifiedWorkspaceDetail({ spaceId: 'personal', scopeRevision: 1, ref: { type: 'Thread', id } });
      return result?.ok && result.draft?.text === '统一工作空间会话草稿：跨工作视角保留';
    }, threadResult.entity.id, 'real unified-thread draft persistence');
    const currentTitle = await page.locator('[data-ouw-title]').textContent();
    assert(currentTitle.includes(threadResult.entity.title));
    const modeStateBefore = await page.evaluate(async () => { const state = await window.grokbot.loadState(); return { activeId: state.activeId, view: document.body.dataset.ouwView || '', title: document.querySelector('[data-ouw-title]')?.textContent || '' }; });
    await openSettings(); await setNavigationMode('focused'); await closeSettings();
    await page.waitForFunction(() => document.body.dataset.ouwView === 'bots');
    const modeStateFocused = await page.evaluate(async () => { const state = await window.grokbot.loadState(); return { activeId: state.activeId, view: document.body.dataset.ouwView || '', title: document.querySelector('[data-ouw-title]')?.textContent || '' }; });
    assert.equal(modeStateFocused.activeId, modeStateBefore.activeId, 'switching modes must keep the selected Bot');
    assert.equal(modeStateFocused.title, modeStateBefore.title, 'switching modes must keep the exact open thread');
    assert.equal(modeStateFocused.view, 'bots', 'focused navigation should return the left sidebar to its Bot list projection');
    assert.equal(await page.locator('.ouw-composer-input').inputValue(), threadDraft);
    assert.equal(await page.locator('#chat-input').inputValue(), '旧聊天草稿：跨工作视角保留');
    await openSettings(); await setNavigationMode('views'); await closeSettings();
    await page.waitForFunction(expected => document.body.dataset.ouwView === expected, modeStateBefore.view);
    assert.equal(await page.evaluate(() => document.body.dataset.ouwView || ''), modeStateBefore.view, 'opting back into three-view navigation should restore its previously selected view');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), currentTitle);
    assert.equal(await page.locator('.ouw-composer-input').inputValue(), threadDraft);
    assert.equal(await page.locator('#chat-input').inputValue(), '旧聊天草稿：跨工作视角保留');
    record('focused/views mode toggles preserve selected Bot, active thread and both composer drafts', { modeStateBefore, modeStateFocused, threadDraft });
    await openSettings();
    await setViews(['bots', 'files'], 'tabs');
    await closeSettings();
    await waitView('bots');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), currentTitle, 'hidden active view should keep selected thread detail open');
    assert.equal(await page.locator('.ouw-composer-input').inputValue(), threadDraft);
    assert.equal(await page.locator('#chat-input').inputValue(), '旧聊天草稿：跨工作视角保留');
    const hiddenState = await scopedState('personal');
    assert(hiddenState.projects.some(item => item.id === humanProject.id));
    assert(hiddenState.tasks.some(item => item.id === taskResult.entity.id));
    assert(hiddenState.threads.some(item => item.id === threadResult.entity.id));
    await openSettings(); await setViews(VIEW_ORDER, 'tabs'); await closeSettings();
    await waitView('bots');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), currentTitle);
    assert.equal(await page.locator('.ouw-composer-input').inputValue(), threadDraft);
    assert.equal(await page.locator('#chat-input').inputValue(), '旧聊天草稿：跨工作视角保留');
    record('hiding and restoring the active view retains selected project/task/thread records and both drafts', {
      fallbackView: 'bots', retainedTitle: currentTitle, retainedTask: taskResult.entity.goal, retainedThread: threadResult.entity.title,
      unifiedDraft: threadDraft, legacyDraft: '旧聊天草稿：跨工作视角保留', recordCounts: { projects: hiddenState.projects.length, tasks: hiddenState.tasks.length, threads: hiddenState.threads.length }
    });

    // Actual Electron DOM + real service navigation; no execution request.
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click(); await waitView('projects');
    const taskLink = page.locator('.ouw-context-link[data-ouw-context-ref="WorkTask:' + taskResult.entity.id + '"]');
    await taskLink.waitFor(); await taskLink.focus(); await page.keyboard.press('Enter');
    await page.locator('[data-ouw-title]').filter({hasText: taskResult.entity.goal}).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.hasAttribute('data-ouw-title')), true);
    await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + threadResult.entity.id + '"]').click();
    await page.locator('.ouw-composer-input:visible').waitFor();
    assert.equal(await page.locator('.ouw-composer-input:visible').inputValue(), threadDraft);
    await page.locator('.ouw-switcher-tab[data-ouw-view="bots"]').click(); await waitView('bots');
    await page.locator('.ouw-context-link[data-ouw-context-ref="BotInstanceRef:' + botRef.id + '"]').click();
    await page.locator('.ouw-bot-related-thread').first().waitFor();
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click(); await waitView('projects');
    await page.locator('.ouw-context-link[data-ouw-context-ref="Thread:' + threadResult.entity.id + '"]').click();
    await page.locator('.ouw-composer-input:visible').waitFor();
    assert.equal(await page.locator('.ouw-composer-input:visible').inputValue(), threadDraft);
    await page.screenshot({path:path.join(evidence,'native-context-roundtrip.png')});
    record('actual context links reach task and BOT then return to exact thread with draft and heading focus', {threadId: threadResult.entity.id, taskId:taskResult.entity.id});

    const retainedFileQuery = 'sidebar-query-retained-' + nonce.slice(0, 4);
    await page.locator('.ouw-switcher-tab[data-ouw-view="files"]').click(); await waitView('files');
    await page.locator('.ouw-search-input').fill(retainedFileQuery);
    await waitForEval(async query => {
      const result = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return result?.ok && result.preferences?.queries?.text === query;
    }, retainedFileQuery, 'real Files search query preference save');
    await openSettings(); await setViews(['bots', 'projects'], 'dropdown'); await closeSettings(); await waitView('bots');
    await openSettings(); await setViews(VIEW_ORDER, 'dropdown'); await closeSettings();
    await page.locator('.ouw-switcher-select').selectOption('files'); await waitView('files');
    assert.equal(await page.locator('.ouw-search-input').inputValue(), retainedFileQuery);
    const queryState = await scopedState('personal');
    assert.equal(queryState.preferences.queries.text, retainedFileQuery);
    record('Files query survives switching style and hiding/restoring the Files view', {
      query: retainedFileQuery, style: (await currentPrefs()).sidebarSwitchStyle, visibleViews: (await switcherState()).options
    });
    await openSettings(); await setViews(VIEW_ORDER, 'tabs'); await closeSettings();

    // Cross-space preference is global; the currently selected team content stays open.
    const teamSpaceName = '侧栏偏好空间：长期协作与团队任务展示布局验收测试专用空间名称 ' + nonce.slice(0, 5);
    const createdSpace = await invoke('orgWorkspaceCreate', { name: teamSpaceName, leaderBotId: botIds[0], memberBotIds: botIds });
    assert.equal(createdSpace.rejected, undefined);
    const space = createdSpace.spaces.at(-1);
    assert(space?.id);
    // IPC fixture creation broadcasts an asynchronous header refresh. Settle
    // that projection before exercising the visible menu, as a user would.
    await page.evaluate(() => window.OpenBotOrgWorkspaces.refresh());
    await page.waitForTimeout(1500);
    await more(page, '#btn-space-mode');
    await page.locator('#space-mode-menu').waitFor({state:'visible'});
    await page.locator('[data-space-mode-select="' + space.id + '"]').focus();
    const pickerFocus=await page.evaluate(() => document.activeElement.dataset.spaceModeSelect);
    const sameNavigationState=await page.evaluate(() => window.grokbot.loadState());
    await page.locator('#space-mode-menu').evaluate(node => {window.__pickerBeforeRefresh=node;});
    await app.evaluate(({BrowserWindow},next) => {BrowserWindow.getAllWindows()[0].webContents.send('state:changed',next);},sameNavigationState);
    await page.waitForFunction(() => !window.__pickerBeforeRefresh.isConnected);
    assert.equal(await page.locator('#space-mode-menu').isVisible(),true);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.spaceModeSelect),pickerFocus);
    assert.equal(await page.locator('#btn-more').getAttribute('aria-expanded'),'true');
    record('open space picker and exact keyboard target survive same-context native state event refresh', {spaceId:space.id});
    await page.locator('[data-space-mode-select="' + space.id + '"]').click();
    await page.waitForFunction(id => document.body.dataset.botMode === 'space' &&
      (document.querySelector('#space-mode-trigger')?.textContent || '').includes('侧栏偏好空间'), space.id);
    const teamState = await scopedState(space.id);
    const teamBot = teamState.bots.find(item => item.botId === botIds[0]) || teamState.bots[0];
    const teamProject = await invoke('unifiedWorkspaceCommand', { spaceId: space.id, scopeRevision: 1, operationId: operationId('team-project'),
      action: 'createProject', name: '空间内容保留项目 ' + nonce.slice(0, 5), description: 'Current content retention.' });
    assert.equal(teamProject.ok, true);
    const teamTask = await invoke('unifiedWorkspaceCommand', { spaceId: space.id, scopeRevision: 1, operationId: operationId('team-task'),
      action: 'createTask', ownerBotRef: { type: 'BotInstanceRef', id: teamBot.id }, primaryProjectId: teamProject.entity.id, goal: '空间任务保留' });
    assert.equal(teamTask.ok, true);
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click(); await waitView('projects');
    await page.locator('.ouw-project-title').filter({ hasText: teamProject.entity.name }).click();
    await page.locator('[data-ouw-title]').filter({ hasText: teamProject.entity.name }).waitFor({ state: 'visible' });
    const teamTitle = await page.locator('[data-ouw-title]').textContent();
    await waitForEval(async spaceId => {
      const state = await window.grokbot.loadState();
      return state.botMode === 'space' && state.activeSpaceId === spaceId;
    }, space.id, 'team-space navigation persistence before the restore-defaults comparison');
    for (const width of [980, 1280]) await captureLongSpaceHeader(width, teamSpaceName, teamProject.entity.name);
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await openSettings();
    await setViews(['bots', 'projects'], 'dropdown');
    const appearanceBeforeReset = await page.evaluate(async () => window.grokbot.getAppearance());
    const stateBeforeReset = await currentPrefs();
    assert.deepEqual(stateBeforeReset.sidebarViews, ['bots', 'projects']);
    assert.equal(stateBeforeReset.sidebarSwitchStyle, 'dropdown');
    const broadBeforeReset = await page.evaluate(async () => {
      const state = await window.grokbot.loadState();
      return { activeId: state.activeId, primaryBotId: state.primaryBotId, botMode: state.botMode, activeSpaceId: state.activeSpaceId, view: state.view };
    });
    await page.locator('#set-sidebar-views-reset').click();
    await waitNavigationMode('focused');
    await setNavigationMode('views');
    await waitPrefs(VIEW_ORDER, 'tabs');
    const broadAfterReset = await page.evaluate(async () => {
      const state = await window.grokbot.loadState();
      return { activeId: state.activeId, primaryBotId: state.primaryBotId, botMode: state.botMode, activeSpaceId: state.activeSpaceId, view: state.view };
    });
    const appearanceAfterReset = await page.evaluate(async () => window.grokbot.getAppearance());
    assert.deepEqual(broadAfterReset, broadBeforeReset, 'restore defaults must not change current Bot/space/chat navigation state');
    assert.equal(appearanceAfterReset.theme, appearanceBeforeReset.theme);
    assert.equal(appearanceAfterReset.language, appearanceBeforeReset.language);
    await closeSettings();
    await waitView('projects');
    assert.equal(await page.locator('[data-ouw-title]').textContent(), teamTitle);
    const teamAfterReset = await scopedState(space.id);
    assert(teamAfterReset.projects.some(item => item.id === teamProject.entity.id));
    assert(teamAfterReset.tasks.some(item => item.id === teamTask.entity.id));
    record('global view reset in a team space changes only view preferences and retains current content/theme/language', {
      beforePrefs: stateBeforeReset, afterPrefs: await currentPrefs(), appearanceBeforeReset, appearanceAfterReset, broadBeforeReset, broadAfterReset,
      retainedTeamTitle: teamTitle, retainedProject: teamProject.entity.name, retainedTask: teamTask.entity.goal
    });

    // Language takes effect on the next normal launch, so capture Chinese now.
    if (await page.locator('#space-mode-trigger').isVisible()) {
      await page.locator('#space-mode-trigger').click();
      await page.locator('[data-space-mode-all]').click();
      await page.waitForFunction(() => document.body.dataset.botMode === 'all');
    }
    await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click(); await waitView('projects');
    await page.locator('.ouw-project-title').filter({ hasText: humanProject.name }).click();
    await page.locator('[data-ouw-title]').filter({ hasText: humanProject.name }).waitFor({ state: 'visible' });
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      for (const width of [980, 1280]) await capture('zh-CN-' + theme + '-' + width, theme, 'zh-CN', width);
    }
    await setTheme('light');
    await captureSettings('zh-CN-settings-light-980', 'light', 'zh-CN', 980);
    await setTheme('dark');
    await captureSettings('zh-CN-settings-dark-1280', 'dark', 'zh-CN', 1280);
    await setTheme('light');

    // Normal restart proves the global setting, appearance, creator DTOs, and
    // workspace metadata survive the real profile close/reopen cycle.
    await openSettings();
    await setViews(['bots', 'files'], 'dropdown');
    await closeSettings();
    await setLanguage('en');
    await setTheme('light');
    await closeApp();
    await launchApp();
    const restarted = await currentPrefs();
    assert.deepEqual(restarted.sidebarViews, ['bots', 'files']);
    assert.equal(restarted.sidebarSwitchStyle, 'dropdown');
    const appearance = await page.evaluate(async () => window.grokbot.getAppearance());
    assert.equal(appearance.language, 'en');
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
    assert.equal((await switcherState()).style, 'dropdown');
    assert.deepEqual((await switcherState()).options, ['bots', 'files']);
    const restartedState = await scopedState('personal');
    assert(restartedState.projects.some(item => item.id === humanProject.id));
    assert(restartedState.tasks.some(item => item.id === taskResult.entity.id));
    assert(restartedState.threads.some(item => item.id === threadResult.entity.id));
    assert.equal(restartedState.tasks.find(item => item.id === 'sidebar-ui-recorded-human-a').creator.name, '林予');
    assert.equal(restartedState.tasks.find(item => item.id === 'sidebar-ui-recorded-human-b').creator.name, '周岚');
    record('normal restart persists view preferences, language, project/task/thread and recorded creators', { restarted, appearance,
      entityCounts: { projects: restartedState.projects.length, tasks: restartedState.tasks.length, threads: restartedState.threads.length } });

    if (await page.locator('#btn-bot-sessions').isVisible()) await page.locator('#btn-bot-sessions').click();
    else if (await page.locator('#bot-pane-tab-sessions').isVisible()) await page.locator('#bot-pane-tab-sessions').click();
    else throw new Error('English restart must expose a Sessions entry point');
    await waitBotPane('sessions', botIds[0]);
    assert.equal((await page.locator('#bot-pane-tab-sessions').textContent()).trim(), 'Sessions');
    assert.equal((await page.locator('#bot-pane-tab-files').textContent()).trim(), 'Files');
    await page.locator('#bot-pane-tab-files').click();
    await waitBotPane('files', botIds[0]);
    assert.equal(await page.locator('#bot-associations-panel [data-bot-related-file="' + botPaneFixture.fileIds[botIds[0]] + '"]').count(), 1);
    const englishFilesShot = await captureBotPane('bot-pane-files-alpha-en-light-1280', 1280);
    assert.equal(englishFilesShot.locale, 'en');
    await page.locator('#bot-pane-close').click();
    await page.waitForFunction(() => document.querySelector('#bot-right-pane').hidden && document.activeElement?.id === 'btn-bot-files');
    const englishShortcutsShot = await captureBotPane('bot-pane-shortcuts-closed-en-light-1280', 1280);
    assert.deepEqual(englishShortcutsShot.shortcuts.map(item => item.text), ['Sessions', 'Files']);
    assert.deepEqual(englishShortcutsShot.shortcuts.map(item => item.visible), [true, true]);
    record('English Sessions/Files labels and separated shortcut/pane states remain visible after profile restart', {
      paneScreenshot:'bot-pane-files-alpha-en-light-1280.png', shortcutScreenshot:'bot-pane-shortcuts-closed-en-light-1280.png'
    });

    // Reopen the same team space through real UI, assert its content still loads.
    await more(page, '#btn-space-mode');
    await page.locator('[data-space-mode-select="' + space.id + '"]').click();
    await page.waitForFunction(id => document.body.dataset.botMode === 'space' &&
      (document.querySelector('#space-mode-trigger')?.textContent || '').includes('侧栏偏好空间'), space.id);
    const restartedTeam = await scopedState(space.id);
    assert(restartedTeam.projects.some(item => item.id === teamProject.entity.id));
    assert(restartedTeam.tasks.some(item => item.id === teamTask.entity.id));
    record('team space current content survives normal restart', { teamProject: teamProject.entity.name, teamTask: teamTask.entity.goal });

    // English is active after restart; inspect the same real content in both themes.
    await openSettings(); await setViews(VIEW_ORDER, 'dropdown'); await closeSettings();
    await page.locator('.ouw-switcher-select').selectOption('projects'); await waitView('projects');
    await page.locator('.ouw-project-title').filter({ hasText: teamProject.entity.name }).click();
    await page.locator('[data-ouw-title]').filter({ hasText: teamProject.entity.name }).waitFor({ state: 'visible' });
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      for (const width of [980, 1280]) await capture('en-' + theme + '-' + width, theme, 'en', width, teamProject.entity.name);
    }
    await setTheme('light');
    await captureSettings('en-settings-light-980', 'light', 'en', 980);
    await setTheme('dark');
    await captureSettings('en-settings-dark-1280', 'dark', 'en', 1280);
    await setTheme('light');
    record('actual engineering and settings UI screenshots captured in Chinese and English, light and dark, at 980 and 1280 px', { variants: report.visualVariants.map(item => item.name) });

    const finalState = await page.evaluate(async () => window.grokbot.loadState());
    assert.deepEqual(finalState.sidebarViews, VIEW_ORDER);
    assert.equal(finalState.sidebarSwitchStyle, 'dropdown');
    assert.equal(finalState.sidebarNavigationMode, 'views');
    await closeApp();
    report.sourceFingerprint.end = fingerprint(root).sourceSha256;
    report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
    assert.equal(report.sourceFingerprint.stable, true, 'source must remain frozen during the run');
    report.ok = !(report.pendingChecks && report.pendingChecks.length);
    report.status = report.ok ? 'passed' : 'passed-with-pending';
    report.finishedAt = new Date().toISOString();
    fs.rmSync(profile, { recursive: true, force: true });
    for (const dir of [xdgData, xdgConfig, xdgCache, tempDir]) fs.rmSync(dir, { recursive: true, force: true });
    report.profileRemoved = !fs.existsSync(profile);
    report.recoveryDirectoryRetained = fs.existsSync(recovery);
  } catch (error) {
    report.ok = false; report.status = 'failed';
    report.errors.push({ message: error.message, stack: error.stack });
    if (app) {
      try { await closeApp(); } catch (closeError) { report.errors.push({ stage: 'normal-exit-and-archive', message: closeError.message, stack: closeError.stack }); }
    }
    report.preservedDiagnostics = { profile, recovery };
  } finally {
    if (groupProvider?.listening) {
      groupProvider.closeAllConnections();
      await new Promise(resolve => groupProvider.close(resolve));
    }
    try {
      report.sourceFingerprint.end = fingerprint(root).sourceSha256;
      report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
    } catch (error) { report.errors.push({ stage: 'source-fingerprint-end', message: error.message }); }
    report.finishedAt = new Date().toISOString();
    writeReport();
    console.log(JSON.stringify({ ok: report.ok, evidence, checks: report.checks.map(item => item.name), error: report.errors[0] || null }, null, 2));
    if (!report.ok) process.exitCode = 1;
  }
})();
