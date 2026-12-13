'use strict';

// Native Project Collaboration acceptance through the real Electron preload,
// IPC handlers, UnifiedWorkspaceService, TeamAsyncService and SQLite archive.
// The only model endpoint is a private loopback fixture owned by this run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { verifyArchive, readArchiveMetadata } = require('../src/unified-workspace-recovery');
const { more } = require('./ui-helpers');
const { gracefulClose } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const canonicalApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const selectedApp = process.env.OPENBOT_PROJECT_UI_APP ? path.resolve(process.env.OPENBOT_PROJECT_UI_APP) : '';
const executable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents/MacOS/OpenBot') : selectedApp);
if (selectedApp && (!fs.existsSync(executable) || selectedApp === canonicalApp ||
  (fs.existsSync(canonicalApp) && fs.realpathSync(executable) === fs.realpathSync(path.join(canonicalApp, 'Contents/MacOS/OpenBot'))))) {
  throw new Error('Use an owned candidate App, never the canonical installation: ' + selectedApp);
}
const nonce = crypto.randomBytes(8).toString('hex');
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const defaultEvidence = path.resolve(root, '../native-mainline-evidence/20261022-project-collaboration',
  `native-${selectedApp ? 'candidate' : 'source'}-${stamp}-${process.pid}-${nonce}`);
let evidence = path.resolve(process.env.OPENBOT_PROJECT_UI_EVIDENCE || defaultEvidence);
const {validateConsolidatedCandidate}=require('./consolidation-candidate-helper');
if(selectedApp) assert(validateConsolidatedCandidate(selectedApp,evidence,root),'Only the exact frozen consolidated candidate is permitted');
if (fs.existsSync(evidence)) throw new Error('Evidence paths are immutable; choose a fresh attempt directory: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);
evidence = fs.realpathSync(evidence);
const profile = path.join(evidence, 'owned-profile');
const userHome = path.join(evidence, 'owned-user-home');
const recovery = profile + '.unified-recovery';
fs.mkdirSync(profile, { mode: 0o700 });
fs.mkdirSync(userHome, { mode: 0o700 });

const leadId = 'opc-native-lead';
const devId = 'opc-native-dev';
const qaId = 'opc-native-qa';
const botIds = [leadId, devId, qaId];
const modelName = 'owned-project-collab-model';
const modelKey = 'OWNED_PROJECT_COLLAB_LOOPBACK_KEY';
const nonceOp = label => `opc-native:${nonce}:${label}:${crypto.randomUUID()}`;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const hashFile = file => sha(fs.readFileSync(file));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.project-collaboration-native-e2e/1', ok: false, status: 'running',
  evidenceDirectory: evidence, evidenceType: selectedApp ? 'candidate-electron-native-ipc' : 'source-electron-native-ipc',
  targetApp: selectedApp || null, profile: { path: profile, isolated: true, recoveryPath: recovery, removed: false },
  source: { sourceSha256: sourceStart.sourceSha256, fileCount: Object.keys(sourceStart.files || {}).length, stable: null },
  sourceHashes: {}, checks: [], screenshots: [], modelRequests: [], modelRequestKinds: [], rendererHttpRequests: [],
  pageErrors: [], consoleErrors: [], exits: [], archiveReceipts: [], errors: [], startedAt: new Date().toISOString()
};
const reportPath = path.join(evidence, 'project-collaboration-native.json');
function saveReport() { fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
function check(name, evidenceValue) { report.checks.push({ name, ok: true, evidence: evidenceValue }); saveReport(); }
function failReply(value, label) {
  if (value?.rejected) throw new Error(label + ': ' + (value.message || 'preload IPC rejected'));
  if (value?.ok === false) throw new Error(label + ': ' + (value.code || value.message || JSON.stringify(value)));
  return value;
}

const makeBot = (id, name) => ({
  id, name, avatar: 'orbit', color: '#23684f', harness: 'legacy', providerId: '', model: modelName,
  temperature: 0.2, toolsEnabled: false, containerEnabled: false, executionLocation: 'local', agent: null,
  persona: 'Owned native project-collaboration test identity. Give short synthetic review suggestions only.',
  messages: [{ role: 'user', text: `ORIGINAL_CHAT_${id}_MUST_REMAIN_UNCHANGED`, ts: 1761000000000 }],
  files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
});
const bots = [makeBot(leadId, '负责人 Bot'), makeBot(devId, '开发 Bot'), makeBot(qaId, '测试 Bot')];
assert.equal(new Store(profile).save({
  bots, activeId: leadId, primaryBotId: leadId, configOpen: false, botMode: 'all', activeSpaceId: '', view: 'chat',
  sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs', sidebarNavigationMode: 'views', showProgress: true, showToolDetails: false,
  showBotInteractions: true, chatHistorySide: 'left', companionMode: 'quiet', boardLayout: 'grid', boardDrafts: {},
  shared: { files: [], skills: [] }
}).ok, true, 'the private test profile must contain exactly the three owned API Bots');
writeJson(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });

const env = {
  HOME: userHome,
  OPENBOT_USERDATA: profile,
  CODEX_HOME: path.join(userHome, 'codex'),
  CODEX_CONFIG: path.join(userHome, 'codex', 'config.toml'),
  CLAUDE_CONFIG_DIR: path.join(userHome, 'claude'),
  KIMI_HOME: path.join(userHome, 'kimi'),
  XDG_CONFIG_HOME: path.join(userHome, 'config'),
  XDG_DATA_HOME: path.join(userHome, 'data'),
  XDG_CACHE_HOME: path.join(userHome, 'cache'),
  XDG_STATE_HOME: path.join(userHome, 'state'),
  TMPDIR: path.join(userHome, 'tmp'),
  PATH: '/usr/bin:/bin',
  LANG: 'zh_CN.UTF-8',
  TZ: 'Asia/Shanghai',
  OPENBOT_CODEX_HISTORY_SOURCES: '[]',
  OPENBOT_NO_FOREGROUND: process.env.OPENBOT_NO_FOREGROUND || '1'
};
for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'TMPDIR']) fs.mkdirSync(env[key], { recursive: true, mode: 0o700 });

let app = null;
let page = null;
let appExit = null;
let modelServer = null;
let fixtureErrors = [];
let seeded = null;
const modelEntries = [];
const expectedOrgMessages = new Map();
const originalBotMessages = new Map(bots.map(bot => [bot.id, JSON.stringify(bot.messages)]));
let configDigest = '';
let configViewBefore = null;
let teamTaskDigestBefore = '';

async function startModelFixture() {
  modelServer = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      try {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.headers.authorization, 'Bearer ' + modelKey);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(body.model, modelName);
        assert(Array.isArray(body.messages));
        const system = String(body.messages.find(message => message.role === 'system')?.content || '');
        const userText = String([...body.messages].reverse().find(message => message.role === 'user')?.content || '');
        const requestNumber = modelEntries.length + 1;
        const parsedUser = (() => { try { return JSON.parse(userText); } catch (_) { return null; } })();
        let kind, text;
        if (/Return only JSON:/.test(system)) {
          kind = 'plan';
          const allowed = Array.isArray(parsedUser?.allowedMembers) ? parsedUser.allowedMembers : [];
          assert(allowed.length >= 2, 'the real planner request must include at least two authorized member refs');
          text = JSON.stringify({ assignments: allowed.slice(0, 2).map((member, index) => ({
            memberId: member.id, goal: index === 0 ? '列出官网改版的实现建议，不修改文件。' : '列出验收风险和检查建议，不修改文件。'
          })) });
        } else if (/Summarize this one fixed batch once/.test(system)) {
          kind = 'summary';
          text = '合成团队摘要：两名成员分别给出官网改版建议与验收风险检查建议。原验收标准仍需负责人核对；未修改文件、未部署。';
        } else {
          kind = 'member';
          const assignment = String(parsedUser?.assignment || '已授权成员的有限检查');
          text = (requestNumber === 2 ? '开发建议' : '测试建议') + '：' + assignment + '；只给建议，没有改动工程文件。';
        }
        if (modelEntries.length >= 4) throw new Error('Synthetic model request budget exceeded; only plan + 2 members + summary are allowed.');
        const entry = { ordinal: requestNumber, kind, model: body.model, stream: body.stream === true, requestIdPresent: Boolean(body.requestId), completed: false };
        modelEntries.push(entry);
        report.modelRequestKinds = modelEntries.map(value => value.kind);
        report.modelRequests.push({ ...entry, userCharacterCount: userText.length, responseCharacterCount: text.length });
        writeJson(path.join(evidence, `model-request-${String(requestNumber).padStart(2, '0')}.json`), {
          kind, model: body.model, stream: body.stream === true, messages: body.messages
        });
        response.on('error', error => fixtureErrors.push({ type: 'model-response', message: error.message }));
        if (body.stream === true) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          response.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n');
          response.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } }) + '\n\n');
          response.end('data: [DONE]\n\n');
        } else {
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          response.end(JSON.stringify({ model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } }));
        }
        entry.completed = true;
      } catch (error) {
        fixtureErrors.push({ type: 'request', message: error.message });
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Owned synthetic model fixture rejected the request.' } }));
      }
    });
  });
  await new Promise((resolve, reject) => { modelServer.once('error', reject); modelServer.listen(0, '127.0.0.1', resolve); });
  const address = modelServer.address();
  assert(address && address.address === '127.0.0.1');
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
    apiKey: modelKey, baseUrl: `http://127.0.0.1:${address.port}/v1`, model: modelName, profiles: [], activeProfileId: ''
  }, null, 2) + '\n', { mode: 0o600 });
  configDigest = hashFile(path.join(profile, 'config.json'));
  report.modelEndpoint = { address: '127.0.0.1', port: address.port, path: '/v1/chat/completions', credential: 'owned synthetic key; value omitted' };
}

async function invoke(method, input) {
  if (!page) throw new Error('Electron page is not available for preload IPC: ' + method);
  return page.evaluate(async ({ method, input }) => {
    try { return await window.grokbot[method](input); }
    catch (error) { return { rejected: true, code: error.code || '', message: error.message || String(error) }; }
  }, { method, input });
}
async function runBridge(method, input, label = method) { return failReply(await invoke(method, input), label); }
async function waitForPage(predicate, label, timeoutMs = 15000, pollMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() < deadline) await page.waitForTimeout(pollMs);
  }
  throw new Error('Timed out waiting for ' + label + ' after ' + timeoutMs + 'ms');
}
async function setTheme(theme) {
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result?.ok, true, 'the owned profile theme should save through the real appearance IPC');
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await waitForPage(async () => {
    return page.evaluate(async () => ({
      effective: (await window.grokbot.getAppearance()).effective,
      prefersDark: window.matchMedia('(prefers-color-scheme: dark)').matches
    })).then(value => value.effective === theme && value.prefersDark === (theme === 'dark'));
  }, 'appearance ' + theme);
}
async function screenshot(name) {
  const file = path.join(evidence, name + '.png');
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push({ name, path: file, width: page.viewportSize()?.width || 980 });
  saveReport();
  return file;
}
async function currentScope() {
  const current = await page.evaluate(() => window.OpenBotOrgWorkspaces?.getSelection?.());
  if (!current?.spaceId) throw new Error('The real org-space selection is unavailable to the native E2E.');
  // scopeRevision is a renderer-side stale-response ticket, not host identity;
  // direct preload verification needs only a valid ticket while the module UI
  // itself exercises the exact current renderer scope.
  return { spaceId: String(current.spaceId), scopeRevision: 0 };
}
async function workspaceState(selection) { return runBridge('unifiedWorkspaceState', selection, 'real unified workspace state'); }
async function workspaceCommand(selection, action, input = {}) {
  return runBridge('unifiedWorkspaceCommand', { ...selection, operationId: nonceOp(action), action, ...input }, 'real unified workspace ' + action);
}
async function projectRead(projectId, botId = leadId) {
  const scope = await currentScope();
  return runBridge('projectCollaboration', {
    method: 'read', ...scope, projectId, botId
  }, 'real project-collaboration read').then(reply => reply.value);
}
async function setNativeWindowSize(width, height) {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size.width, size.height), { width, height });
  await page.setViewportSize({ width, height });
  await page.waitForFunction(({ width: w, height: h }) => window.innerWidth === w && window.innerHeight === h, { width, height });
}

async function launchApp(label) {
  require('./consolidation-candidate-helper').assertOfficeRegressionLaunch(selectedApp,evidence,root,process.env.OPENBOT_PROJECT_UI_APP);
  const launchArgs = [
    ...(executable ? [] : [root]),
    '--use-mock-keychain',
    '--disable-features=DeclarativePerformanceObserver'
  ];
  app = await _electron.launch({ executablePath: executable || require('electron'), args: launchArgs, cwd: root, env, timeout: 45000 });
  const startupStderr = [];
  app.process()?.stderr?.on('data', chunk => { if (startupStderr.length < 50) startupStderr.push(String(chunk)); });
  appExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal, label })));
  if (env.OPENBOT_NO_FOREGROUND === '1') {
    await app.evaluate(({ app, BrowserWindow }) => {
      if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('prohibited');
      if (typeof app.hide === 'function') app.hide();
      BrowserWindow.prototype.show = function () {};
      BrowserWindow.prototype.showInactive = function () {};
      BrowserWindow.prototype.focus = function () {};
      for (const w of BrowserWindow.getAllWindows()) { try { w.hide(); } catch (_) {} }
    }).catch(() => {});
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      page = app.windows().find(win => win.url().endsWith('/renderer/index.html')) || null;
      if (page) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!page) {
      const urls = (() => { try { return app.windows().map(w => w.url()); } catch (_) { return []; } })();
      throw new Error('Timed out waiting for hidden /renderer/index.html window; urls=' + JSON.stringify(urls) + '; stderr=' + startupStderr.join(''));
    }
  } else {
    page = await app.firstWindow();
  }
  page.setDefaultTimeout(15000);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push({ message: error.message }));
  page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push(message.text()); });
  page.on('request', request => { if (/^https?:/i.test(request.url())) report.rendererHttpRequests.push(request.url()); });
  await app.evaluate(({ BrowserWindow }, noFg) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) {
      window.setSize(1440, 940);
      if (!noFg) window.show();
    }
  }, env.OPENBOT_NO_FOREGROUND === '1');
  await page.locator('#chat-input').waitFor({ state: 'attached', timeout: 30000 });
  await page.waitForFunction(() => window.grokbot && typeof window.grokbot.projectCollaboration === 'function');
  try {
    await app.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox.bind(dialog);
      globalThis.__opcExitDialogRecords = [];
      dialog.showMessageBox = async (...args) => {
        const options = args.find(value => value && typeof value === 'object' && typeof value.title === 'string');
        if (options && /暂未退出|归档未完成/.test(options.title)) {
          globalThis.__opcExitDialogRecords.push({ title: options.title, message: options.message || '', detail: options.detail || '' });
          return { response: 0 };
        }
        return original(...args);
      };
    });
  } catch (_) {}
  report.lastLaunch = await app.evaluate(({ app, BrowserWindow }) => ({
    appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged,
    version: app.getVersion(), executable: process.execPath, pid: process.pid, windows: BrowserWindow.getAllWindows().length
  }));
  assert.equal(report.lastLaunch.userData, profile, 'Electron must use this test-owned userData path');
  assert.equal(report.lastLaunch.packaged, Boolean(executable), 'the run mode must match source vs candidate selection');
  if (executable) assert.equal(fs.realpathSync(report.lastLaunch.executable), fs.realpathSync(executable), 'the requested candidate executable must actually run');
  const runtimeInfo = await page.evaluate(() => window.grokbot.info());
  report.runtimeInfo = { version: runtimeInfo.runtime?.version, build: runtimeInfo.runtime?.build };
  assert.equal(runtimeInfo.runtime?.build?.sourceSha256, sourceStart.sourceSha256, 'renderer runtime must match the exact source tree fingerprint');
  report.launches = report.launches || [];
  report.launches.push({ label, ...report.lastLaunch, runtimeSourceSha256: runtimeInfo.runtime.build.sourceSha256 });
  saveReport();
}

async function closeAndArchive(label) {
  if (!app) return null;
  const closingApp = app;
  const closingExit = appExit;
  const close = await Promise.race([
    closingApp.close().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 60000).unref?.())
  ]);
  if (close !== 'closed') throw new Error('Timed out waiting for normal Electron close; owned profile remains for diagnostics.');
  const exit = await Promise.race([closingExit || Promise.resolve(null), new Promise(resolve => setTimeout(() => resolve(null), 7000).unref?.())]);
  report.exits.push({ label, ...exit });
  if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Electron did not exit normally: ' + JSON.stringify(exit));
  try { report.exitDialogs = await closingApp.evaluate(() => globalThis.__opcExitDialogRecords || []); } catch (_) {}
  app = null; page = null; appExit = null;
  const archive = await waitForProfileArchive({ home: profile, timeoutMs: 90000 });
  if (!seeded) return { label, status: archive.status, exit };
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  assert(marker.lastPostUpgradeArchive, 'normal close must publish the profile archive path');
  const archiveCheck = await verifyArchive({ archiveDirectory: marker.lastPostUpgradeArchive });
  const archivedTasks = await readArchiveMetadata({
    archiveDirectory: marker.lastPostUpgradeArchive, relativePath: 'data/profile/unified-workspace/workspace.db',
    spaceId: seeded.space.id, type: 'WorkTask', authorize: () => true
  });
  const taskRows = archivedTasks.filter(task => task.primaryProjectId === seeded.alpha.id && !task.parentWorkTaskId && !task.parentTaskId);
  const archivedAlpha = taskRows.find(task => task.id === seeded.leadTask.id);
  assert.equal(taskRows.length, 3, 'the profile archive must retain all three top-level alpha tasks');
  assert(archivedAlpha, 'the original lead-owned root task must remain in the normal-exit archive');
  const receipt = {
    label, status: archive.status, exit, archiveDirectory: marker.lastPostUpgradeArchive,
    verified: archiveCheck.valid, archiveId: archiveCheck.archiveId, manifestSha256: archiveCheck.manifestSha256,
    archivedAlphaRootCount: taskRows.length, leadTaskStatus: archivedAlpha.status,
    leadAsyncPhase: archivedAlpha.asyncTeam?.phase, summaryDigest: archivedAlpha.asyncTeam?.acceptance?.summaryRef?.digest || archivedAlpha.asyncTeam?.summaryRef?.digest || null,
    totalSeededRootTasksAcrossProjects: archivedTasks.filter(task => seeded.projectIds.includes(task.primaryProjectId) && !task.parentWorkTaskId && !task.parentTaskId).length
  };
  const acceptanceWasVerified = report.checks.some(item => item.name === 'result-read-before-explicit-review-checkbox-and-host-acceptance');
  receipt.acceptanceWasVerified = acceptanceWasVerified;
  if (seeded) assert.equal(receipt.totalSeededRootTasksAcrossProjects, 6, 'the archive must preserve all six original root task records');
  if (acceptanceWasVerified) {
    assert.equal(receipt.leadTaskStatus, 'completed');
    assert.equal(receipt.leadAsyncPhase, 'completed');
  }
  report.archiveReceipts.push(receipt); report.profile.archivePath = marker.lastPostUpgradeArchive;
  saveReport();
  return receipt;
}

async function seedHostFacts() {
  const orgCreated = failReply(await invoke('orgWorkspaceCreate', {
    name: '研发空间', leaderBotId: leadId, memberBotIds: botIds
  }), 'real organization-space creation');
  const space = orgCreated.spaces?.at(-1);
  assert(space?.id, 'the real organization service must return the newly created space');
  for (const [id, name] of [[leadId, '负责人 Bot'], [devId, '开发 Bot'], [qaId, '测试 Bot']]) {
    const teamState = await runBridge('teamModeState', undefined, 'real team-mode state');
    const saved = failReply(await invoke('teamEmployeeSave', { botId: id, name, mode: 'ai', expectedRevision: teamState.revision }), 'AI employee save for ' + name);
    assert(saved.ok !== false, 'real team service must accept the owned API employee');
  }
  const scope = { spaceId: space.id, scopeRevision: 1 };
  const state = await workspaceState(scope);
  assert.equal(state.ok, true);
  const botRef = id => {
    const instance = state.bots.find(value => value.botId === id);
    assert(instance?.id, 'real unified workspace must project ' + id + ' as an authorized space member');
    return { type: 'BotInstanceRef', id: instance.id };
  };
  const refs = { [leadId]: botRef(leadId), [devId]: botRef(devId), [qaId]: botRef(qaId) };
  async function createProject(name, label) {
    const projectResult = await workspaceCommand(scope, 'createProject', { name, description: 'Owned synthetic native IPC acceptance project.' });
    assert(projectResult.entity?.id);
    const project = projectResult.entity;
    await workspaceCommand(scope, 'relate', { subjectRef: refs[leadId], predicate: 'bot_owns_project', objectRef: { type: 'Project', id: project.id } });
    for (const id of [devId, qaId]) await workspaceCommand(scope, 'relate', {
      subjectRef: refs[id], predicate: 'bot_participates_project', objectRef: { type: 'Project', id: project.id }
    });
    const taskGoal = label === 'alpha'
      ? ['负责人任务：协调官网改版建议并汇总可核对的验收风险。', '开发任务：列出官网改版实现建议。', '测试任务：列出官网改版验收风险。']
      : ['负责人任务：协调小程序优化建议。', '开发任务：列出小程序优化实现建议。', '测试任务：列出小程序优化检查建议。'];
    const owners = [leadId, devId, qaId];
    const tasks = [];
    for (let index = 0; index < taskGoal.length; index++) {
      const task = await workspaceCommand(scope, 'createTask', {
        ownerBotRef: refs[owners[index]], primaryProjectId: project.id, goal: taskGoal[index],
        acceptanceCriteria: index === 0 && label === 'alpha'
          ? '负责人核对两位成员的建议并判断标准是否满足；仅生成文字摘要，不改文件、不部署。'
          : '仅保存本任务的工作项；不执行外部动作。'
      });
      assert(task.entity?.id && !task.entity.parentWorkTaskId && !task.entity.parentTaskId);
      tasks.push(task.entity);
    }
    return { project, tasks };
  }
  const alpha = await createProject('官网改版', 'alpha');
  const beta = await createProject('小程序优化', 'beta');
  const persisted = await workspaceState(scope);
  assert.equal(persisted.projects.filter(project => [alpha.project.id, beta.project.id].includes(project.id)).length, 2);
  assert.equal(persisted.tasks.filter(task => [alpha.project.id, beta.project.id].includes(task.primaryProjectId) && !task.parentWorkTaskId && !task.parentTaskId).length, 6);
  const groupView = failReply(await invoke('orgWorkspaceView', { spaceId: space.id, botId: leadId, mode: 'group' }), 'read-only original team chat projection');
  expectedOrgMessages.set(space.id, JSON.stringify(groupView.messages || []));
  const teamState = await runBridge('teamModeState', undefined, 'team-mode read-only baseline');
  teamTaskDigestBefore = sha(JSON.stringify(teamState.tasks || []));
  seeded = { space, scope, refs, alpha: alpha.project, beta: beta.project,
    leadTask: alpha.tasks[0], devTask: alpha.tasks[1], qaTask: alpha.tasks[2],
    alphaTasks: alpha.tasks, betaTasks: beta.tasks, projectIds: [alpha.project.id, beta.project.id] };
  report.seed = { space: { id: space.id, name: space.name }, projects: [
    { id: alpha.project.id, name: alpha.project.name, ownerBotRef: alpha.project.ownerBotRef },
    { id: beta.project.id, name: beta.project.name, ownerBotRef: beta.project.ownerBotRef }
  ], bots: state.bots.map(bot => ({ id: bot.id, nativeBotId: bot.nativeBotId || bot.botId, name: bot.name })),
  taskIds: [...alpha.tasks, ...beta.tasks].map(task => task.id), rootTaskCount: 6,
  leadTask: { id: alpha.tasks[0].id, ownerBotRef: alpha.tasks[0].ownerBotRef, goal: alpha.tasks[0].goal }, teamEmployeeMode: 'ai' };
  saveReport();
  return seeded;
}

async function chooseOwnedSpace(spaceId) {
  await more(page, '#btn-space-mode');
  await page.locator(`[data-space-mode-select="${spaceId}"]`).click();
  await page.waitForFunction(id => document.body.dataset.botMode === 'space' &&
    window.OpenBotOrgWorkspaces?.getSelection?.()?.spaceId === id, spaceId, { timeout: 15000 });
  await page.locator('#org-workspaces-inline').waitFor({ state: 'visible' });
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').waitFor({ state: 'visible' });
  await page.locator('.ouw-switcher-tab[data-ouw-view="projects"]').click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'projects');
}

async function enableFromEngineering() {
  await page.locator('#project-collaboration-entry').click();
  await page.locator('#project-collaboration-engineering .opc-disabled-state').waitFor({ state: 'visible' });
  const enable = page.locator('#project-collaboration-engineering [data-opc-focus="enable-collaboration"]');
  assert.equal(await page.locator('#project-collaboration-chat-card').evaluate(node => node.childElementCount), 0,
    'disabled project summary must stay out of chat while Engineering exposes enablement');
  check('disabled-chat-summary-hidden-engineering-enable-remains', {
    chatCardChildCount: 0, engineeringEnableVisible: await enable.isVisible()
  });
  await enable.click();
  await page.locator('.opc-overview-table tbody tr').nth(1).waitFor({ state: 'visible' });
  await page.locator('.opc-overview-table [data-opc-focus^="overview-"]').first().waitFor({ state: 'visible' });
}

async function verifyOriginalEntrypoints() {
  const stored = new Store(profile).load();
  const ownedBots = stored.bots.filter(bot => botIds.includes(bot.id));
  assert.equal(ownedBots.length, 3);
  for (const bot of ownedBots) assert.equal(JSON.stringify(bot.messages), originalBotMessages.get(bot.id), 'original BOT chat history must remain byte-equivalent at the message level');
  assert.equal(hashFile(path.join(profile, 'config.json')), configDigest, 'the owned API configuration must not change during project collaboration');
  const groupView = failReply(await invoke('orgWorkspaceView', { spaceId: seeded.space.id, botId: leadId, mode: 'group' }), 'read-only team chat check');
  assert.equal(JSON.stringify(groupView.messages || []), expectedOrgMessages.get(seeded.space.id), 'team group chat must remain read-only');
  const teamState = await runBridge('teamModeState', undefined, 'team-mode state after async work');
  assert.equal(sha(JSON.stringify(teamState.tasks || [])), teamTaskDigestBefore, 'project-collaboration must not create legacy team-mode task records');
  const config = failReply(await invoke('getConfig'), 'read-only API config entrypoint');
  assert.equal(config?.hasKey, configViewBefore?.hasKey, 'the actual API-key presence must remain unchanged without exposing its value');
  assert.equal(config?.baseUrl, configViewBefore?.baseUrl, 'the renderer-safe API base URL must remain unchanged');
  assert.equal(config?.model, configViewBefore?.model, 'the effective profile model view must remain unchanged');
  assert.equal(config?.summaryModel, configViewBefore?.summaryModel, 'the configured summary model view must remain unchanged');
  assert.equal(config?.hasKey, true);
  assert.match(config?.baseUrl || '', /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  const feishu = failReply(await invoke('feishuStatus'), 'read-only Feishu status entrypoint');
  assert(feishu && typeof feishu === 'object', 'read-only Feishu status should remain available');
  report.originalEntrypoints = {
    botMessageHistoriesUnchanged: true, teamGroupMessagesUnchanged: true, legacyTeamTaskDigestStable: true,
    apiConfigLoopbackOnly: true, apiConfigSafeView: { hasKey: config.hasKey, baseUrl: config.baseUrl, model: config.model, summaryModel: config.summaryModel },
    feishuStatusReadOnly: { ok: feishu.ok !== false, connected: feishu.connected ?? null },
    externalRendererRequests: report.rendererHttpRequests
  };
  check('original-chat-team-api-feishu-entrypoints-remain-read-only', report.originalEntrypoints);
}

async function runNativeAcceptance() {
  await startModelFixture();
  await launchApp('initial-source-or-candidate');
  assert.equal(await page.locator('#chat-input').count(), 1);
  configViewBefore = failReply(await invoke('getConfig'), 'capture original renderer-safe API config');
  assert.equal(configViewBefore.hasKey, true);
  assert.match(configViewBefore.baseUrl || '', /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  const initialState = failReply(await invoke('loadState'), 'read original native BOT state');
  const loadedOwnedIds = initialState.bots.map(bot => bot.id).filter(id => botIds.includes(id)).sort();
  assert.deepEqual(loadedOwnedIds, [...botIds].sort());
  await page.locator('#chat-input').fill('旧聊天草稿：工程协作验收期间保持原样');
  await seedHostFacts();
  await chooseOwnedSpace(seeded.space.id);
  report.spaceScope = await currentScope();
  assert.equal(report.spaceScope.spaceId, seeded.space.id);
  const disabledRead = await invoke('projectCollaboration', { method: 'read', ...report.spaceScope });
  assert.equal(disabledRead?.ok, false);
  assert.equal(disabledRead?.code, 'PC_DISABLED', 'native host must reject module reads until explicit user enablement');
  assert.equal(modelEntries.length, 0);
  check('feature-defaults-off-no-host-read-or-model-call', { disabledReadCode: disabledRead.code, modelRequests: modelEntries.length });
  const disabledChatMount = await page.locator('#project-collaboration-chat-card').evaluate(node => ({
    childCount: node.childElementCount
  }));
  assert.equal(disabledChatMount.childCount, 0, 'disabled project summary must stay out of chat');
  check('disabled-chat-summary-is-empty-before-entering-engineering', disabledChatMount);

  await setNativeWindowSize(1440, 940);
  await enableFromEngineering();
  const hostLayoutChecks = await page.evaluate(() => {
    const rightPane = document.getElementById('bot-right-pane');
    const entry = document.getElementById('project-collaboration-entry');
    const disableBtn = document.querySelector('#project-collaboration-engineering [data-opc-focus="disable"]');
    return {
      hostNavClass: document.querySelector('.opc-engineering')?.classList.contains('opc-host-nav') || false,
      overviewClass: document.querySelector('.opc-engineering')?.classList.contains('opc-is-overview') || false,
      innerProjectNavCount: document.querySelectorAll('#project-collaboration-engineering .opc-project-nav').length,
      innerProjectPickerCount: document.querySelectorAll('#project-collaboration-engineering [data-opc-focus="project-picker"]').length,
      rightPaneDisplay: rightPane ? getComputedStyle(rightPane).display : 'none',
      entryWidth: entry ? Math.round(entry.getBoundingClientRect().width) : 0,
      chatPanelWidth: document.getElementById('chat-panel') ? Math.round(document.getElementById('chat-panel').getBoundingClientRect().width) : 0,
      disableButtonClasses: disableBtn ? Array.from(disableBtn.classList) : []
    };
  });
  assert.equal(hostLayoutChecks.hostNavClass, true, 'native host must mount in hostManagedNav mode');
  assert.equal(hostLayoutChecks.overviewClass, true, 'overview mode must carry opc-is-overview');
  assert.equal(hostLayoutChecks.innerProjectNavCount, 0, 'native host must de-nest inner .opc-project-nav');
  assert.equal(hostLayoutChecks.innerProjectPickerCount, 0, 'native host must omit duplicate project-picker dropdown');
  assert.equal(hostLayoutChecks.rightPaneDisplay, 'none', 'native engineering mode must hide irrelevant #bot-right-pane');
  assert(hostLayoutChecks.entryWidth > 0 && hostLayoutChecks.entryWidth < hostLayoutChecks.chatPanelWidth * 0.6, 'compact entry button must not span full chat panel width');
  assert(hostLayoutChecks.disableButtonClasses.includes('opc-button') && !hostLayoutChecks.disableButtonClasses.includes('opc-link-button'), 'disable action must use restrained secondary button styling');
  const overview = await page.evaluate(() => Array.from(document.querySelectorAll('.opc-overview-table tbody tr')).map(row => ({
    text: row.innerText.trim(),
    project: row.querySelector('.opc-table-link')?.innerText.trim() || '',
    owner: row.children[1]?.innerText.trim() || '',
    counts: Array.from(row.querySelectorAll('.opc-overview-counts .opc-count')).map(item => ({
      label: item.querySelector('dt')?.innerText.trim() || '', value: item.querySelector('dd')?.innerText.trim() || ''
    }))
  })));
  assert.equal(overview.length, 2, 'the UI must show both projects from the selected real organization space');
  assert(overview.some(row => row.project === '官网改版') && overview.some(row => row.project === '小程序优化'));
  assert(overview.every(row => row.counts.find(item => item.label === '总任务')?.value === '3') &&
    overview.every(row => row.counts.find(item => item.label === '未开始')?.value === '3'),
    'each real project row must expose the same three-task total as the seeded host state');
  assert.equal(modelEntries.length, 0, 'explicit enable and reads must not start model work');
  check('explicit-enable-shows-two-real-projects-and-six-root-tasks', { overview, modelRequests: 0 });

  await setNativeWindowSize(980, 720);
  await setTheme('light');
  await screenshot('native-engineering-space-overview-light-980');
  const lightLayout = await page.evaluate(() => ({ width: innerWidth, height: innerHeight,
    shell: document.querySelector('.opc-native-engineering')?.getBoundingClientRect().width || document.querySelector('.opc-engineering')?.getBoundingClientRect().width || 0,
    bodyScrollWidth: document.body.scrollWidth }));
  await setTheme('dark');
  await screenshot('native-engineering-space-overview-dark-980');
  const darkLayout = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, bodyScrollWidth: document.body.scrollWidth }));
  assert.equal(lightLayout.width, 980); assert.equal(darkLayout.width, 980);
  assert(darkLayout.bodyScrollWidth <= 981, 'the actual engineering UI must not overflow horizontally at 980px');
  check('native-light-dark-980-screenshots', { light: lightLayout, dark: darkLayout });
  await setTheme('light');

  await page.locator(`[data-opc-focus="overview-${seeded.alpha.id}"]`).click();
  await page.locator('.opc-task-table tbody tr').nth(2).waitFor({ state: 'visible' });
  const chatBotPicker = page.locator('[data-opc-focus="chat-bot-picker"]');
  if (await chatBotPicker.inputValue() !== leadId) await chatBotPicker.selectOption(leadId);
  await page.waitForFunction(id => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === id,
    seeded.alpha.id);
  const alphaListing = await page.evaluate(() => ({
    rows: Array.from(document.querySelectorAll('.opc-task-table tbody tr')).map(row => row.innerText.trim()),
    total: document.querySelector('.opc-project-summary .opc-count:first-child dd')?.textContent,
    tableHeaders: Array.from(document.querySelectorAll('.opc-task-table thead th')).map(item => item.textContent.trim()),
    selectedBot: document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value,
    chatCard: (() => {
      const mount = document.querySelector('#project-collaboration-chat-card');
      const card = mount?.querySelector('.opc-chat-card');
      return card && { project: card.querySelector('h3')?.textContent || '', text: card.innerText,
        mountDisplay: getComputedStyle(mount).display,
        engineeringOpen: document.body.classList.contains('opc-native-engineering-open') };
    })()
  }));
  assert.equal(alphaListing.rows.length, 3, 'selected chat BOT must not filter the three authorized alpha tasks');
  assert.equal(Number(alphaListing.total), 3, 'engineering summary count must agree with its three task rows');
  assert.equal(alphaListing.selectedBot, leadId);
  assert(alphaListing.tableHeaders.includes('负责人 BOT') && alphaListing.tableHeaders.includes('业务状态') && alphaListing.tableHeaders.includes('BOT 运行') && alphaListing.tableHeaders.includes('交接状态'));
  assert(alphaListing.rows.some(row => row.includes('开发任务')) && alphaListing.rows.some(row => row.includes('测试任务')));
  assert.match(alphaListing.rows.find(row => row.includes('负责人任务')) || '', /负责人 Bot/);
  assert(alphaListing.chatCard && alphaListing.chatCard.project === '官网改版');
  assert.equal(alphaListing.chatCard.mountDisplay, 'none', 'the chat card mount must stay out of the engineering surface');
  assert.equal(alphaListing.chatCard.engineeringOpen, true);
  check('lead-chat-identity-keeps-all-alpha-member-tasks-and-shared-project-counts', alphaListing);

  await page.locator('#project-collaboration-entry').click();
  const chatCardLocator = page.locator('#chat-panel > #project-collaboration-chat-card .opc-chat-card');
  await chatCardLocator.waitFor({ state: 'visible' });
  const inlineCard = await chatCardLocator.evaluate(node => ({
    project: node.querySelector('h3')?.textContent || '',
    taskTitles: Array.from(node.querySelectorAll('.opc-card-task-list .opc-task-link')).map(item => item.textContent.trim()),
    text: node.innerText,
    display: getComputedStyle(node).display,
    engineeringOpen: document.body.classList.contains('opc-native-engineering-open'),
    inlineWorkspaceVisible: !!document.querySelector('#org-workspaces-inline') && getComputedStyle(document.querySelector('#org-workspaces-inline')).display !== 'none'
  }));
  assert.equal(inlineCard.project, '官网改版');
  assert(inlineCard.taskTitles.includes(seeded.leadTask.goal));
  assert(inlineCard.taskTitles.includes(seeded.devTask.goal));
  assert(inlineCard.taskTitles.includes(seeded.qaTask.goal));
  assert(inlineCard.text.includes('负责人 Bot'));
  assert.equal(inlineCard.display, 'flex');
  assert.equal(inlineCard.engineeringOpen, false);
  assert.equal(inlineCard.inlineWorkspaceVisible, true, 'the inline project card must render alongside the org workspace in space chat mode');
  report.chatCardVisibility = { visibleInSpaceChat: true, hiddenByEngineering: true, hiddenByNativeProjectDetail: true };
  await setNativeWindowSize(980, 720);
  await setTheme('light');
  await screenshot('native-project-chat-card-light-980');
  await setTheme('dark');
  await screenshot('native-project-chat-card-dark-980');
  await setTheme('light');
  check('space-chat-card-is-visible-and-shares-the-selected-project-task-facts', { card: inlineCard, visibility: report.chatCardVisibility });

  async function switchSpaceBotAndVerifyProject(botId, label) {
    await page.locator('#org-workspaces-bot').selectOption(botId);
    await page.waitForFunction(id => window.OpenBotOrgWorkspaces?.getSelection?.()?.botId === id, botId);
    await page.locator('#project-collaboration-entry').click();
    await page.waitForFunction(({ projectId, selectedBotId }) =>
      document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === projectId &&
      document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value === selectedBotId,
    { projectId: seeded.alpha.id, selectedBotId: botId });
    await page.waitForFunction(() => document.querySelectorAll('.opc-task-table tbody tr').length === 3);
    const listing = await page.evaluate(() => ({
      projectId: document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId || '',
      botId: document.querySelector('[data-opc-focus="chat-bot-picker"]')?.value,
      rows: Array.from(document.querySelectorAll('.opc-task-table tbody tr')).map(row => row.innerText.trim()),
      total: Number(document.querySelector('.opc-project-summary .opc-count:first-child dd')?.textContent || 0)
    }));
    assert.equal(listing.projectId, seeded.alpha.id, label + ' switch must preserve selected project');
    assert.equal(listing.botId, botId);
    assert.equal(listing.rows.length, 3, 'changing chat identity must not filter engineering tasks');
    assert.equal(listing.total, 3, 'engineering count must remain aligned with the full project task list');
    assert(listing.rows.some(row => row.includes('开发任务')) && listing.rows.some(row => row.includes('测试任务')));
    check('same-space-' + label + '-switch-preserves-alpha-and-all-authorized-tasks', listing);
    await page.locator('#project-collaboration-entry').click();
    await page.locator('#org-workspaces-bot').waitFor({ state: 'visible' });
  }
  await switchSpaceBotAndVerifyProject(devId, 'developer-bot');
  await switchSpaceBotAndVerifyProject(qaId, 'qa-bot');
  await switchSpaceBotAndVerifyProject(leadId, 'lead-bot');

  await page.locator('#project-collaboration-entry').click();
  await page.locator('.opc-task-table tbody tr').nth(2).waitFor({ state: 'visible' });

  const membersTab = page.locator('[data-opc-focus="tab-members"]');
  assert.equal(await membersTab.getAttribute('role'), 'tab');
  await membersTab.click();
  await page.locator('.opc-member-row').nth(2).waitFor({ state: 'visible' });
  const memberRows = await page.locator('.opc-member-row').allInnerTexts();
  assert.equal(memberRows.length, 3);
  assert(memberRows.every(row => row.includes('本空间统一工作记录')));
  const tasksTab = page.locator('[data-opc-focus="tab-tasks"]');
  assert.equal(await tasksTab.getAttribute('role'), 'tab');
  await tasksTab.click();
  await page.locator('#project-collaboration-engineering [data-opc-focus="open-create-task"]').click();
  await page.locator('.opc-create-form').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-opc-focus="create-task-goal"]').count(), 1);
  assert.equal(await page.locator('[data-opc-focus="task-message"]').count(), 1, 'create-task form and task conversation composer remain separate controls');
  await page.locator('#project-collaboration-engineering [data-opc-focus="cancel-new-task"]').click();
  await page.locator(`[data-opc-focus="task-row-${seeded.devTask.id}"]`).click();
  await page.locator('.opc-chat-composer').waitFor({ state: 'visible' });
  const taskComposerSubmit = page.locator('#project-collaboration-engineering .opc-chat-composer button[type="submit"]');
  assert(await taskComposerSubmit.isVisible());
  assert.equal(await taskComposerSubmit.innerText(), '启动任务并发送');
  assert.notEqual(await taskComposerSubmit.innerText(), '补充现任务');
  const devOwnerIdentity = await page.locator('.opc-chat-heading').innerText();
  assert.match(devOwnerIdentity, /负责人 BOT：开发 Bot/);
  assert.match(devOwnerIdentity, /当前聊天 BOT：负责人 Bot/);
  await page.locator(`[data-opc-focus="task-row-${seeded.leadTask.id}"]`).click();
  await page.locator(`[data-opc-focus="start-team-${seeded.leadTask.id}"]`).waitFor({ state: 'visible' });
  const preDispatchTeamControls = await page.locator(`[data-opc-focus^="team-member-${seeded.leadTask.id}-"]`).evaluateAll(nodes => nodes.map(node => ({ checked: node.checked, label: node.closest('label')?.innerText.trim() })));
  assert.equal(preDispatchTeamControls.length, 2, 'the lead task must offer its two authorized project members');
  assert(preDispatchTeamControls.every(value => value.checked));
  await page.locator(`#project-collaboration-engineering [data-opc-focus="start-team-${seeded.leadTask.id}"]`).click();
  report.dispatch = { action: 'startTeamTask', taskId: seeded.leadTask.id,
    ownerBotId: leadId, selectedMembers: preDispatchTeamControls.map(value => value.label) };
  check('actual-component-click-dispatches-existing-lead-owned-task-to-host-team-service', report.dispatch);

  const reviewView = await waitForPage(async () => {
    const result = await projectRead(seeded.alpha.id, leadId);
    const task = result.tasks.find(value => value.id === seeded.leadTask.id);
    if (task?.business.code === 'needsReview' && task.asyncTeam?.phase === 'awaiting_review') return { result, task };
    return null;
  }, 'real async plan, two member runs and summary', 120000, 500);
  assert.equal(modelEntries.length, 4, 'the team execution must use exactly plan + 2 member calls + one summary call');
  assert.equal(modelEntries.filter(value => value.kind === 'plan').length, 1);
  assert.equal(modelEntries.filter(value => value.kind === 'member').length, 2);
  assert.equal(modelEntries.filter(value => value.kind === 'summary').length, 1);
  assert.deepEqual(modelEntries.map(value => value.kind), ['plan', 'member', 'member', 'summary']);
  assert.equal(reviewView.task.ownerBotRef.id, seeded.refs[leadId].id, 'the original lead owner must remain the task owner after team work');
  assert.equal(reviewView.task.asyncTeam.resultCoverage, 'complete');
  check('host-async-team-completes-with-four-loopback-requests', {
    modelRequestKinds: modelEntries.map(value => value.kind), phase: reviewView.task.asyncTeam.phase,
    business: reviewView.task.business, ownerBotRef: reviewView.task.ownerBotRef, summaryRef: reviewView.task.asyncTeam.summaryRef
  });

  await page.locator('#project-collaboration-engineering [data-opc-focus="refresh"]').click();
  if (!await page.locator('.opc-result-text').isVisible()) await page.locator(`#project-collaboration-engineering [data-opc-focus="load-result-${seeded.leadTask.id}"]`).click();
  const visibleResult = page.locator('.opc-result-text');
  await visibleResult.waitFor({ state: 'visible', timeout: 15000 });
  const renderedResultText = await visibleResult.innerText();
  assert.match(renderedResultText, /合成团队摘要/);
  const reviewScope = await currentScope();
  const reviewed = failReply(await invoke('projectCollaboration', {
    method: 'result', ...reviewScope, projectId: seeded.alpha.id, botId: leadId,
    input: { taskId: seeded.leadTask.id }
  }), 'read the original async result and digest through native module IPC').value;
  assert.equal(reviewed.evidence, 'team-async-committed-result');
  assert.equal(reviewed.ref.taskId, seeded.leadTask.id);
  assert.equal(reviewed.ref.runId, reviewView.task.asyncTeam.summaryRef.runId);
  assert.equal(reviewed.digest, reviewView.task.asyncTeam.summaryRef.digest);
  assert.match(reviewed.digest, /^[a-f0-9]{64}$/);
  assert.equal(reviewed.text, renderedResultText, 'the UI must display the same source-verified result before acceptance');
  assert(await page.locator(`[data-opc-focus="acceptance-check-${seeded.leadTask.id}"]`).isVisible());
  assert.equal(await page.locator(`[data-opc-focus="accept-task-${seeded.leadTask.id}"]`).isDisabled(), true,
    'acceptance must stay disabled until the reviewer checks the explicit confirmation');
  report.review = { taskId: seeded.leadTask.id, expectedRevision: reviewView.task.revision,
    expectedRunId: reviewed.ref.runId, summaryDigest: reviewed.digest, criteriaSatisfied: true,
    resultText: reviewed.text, evidence: reviewed.evidence };
  await setNativeWindowSize(980, 720);
  await setTheme('light');
  await screenshot('native-existing-lead-task-result-review-light-980');
  await setTheme('dark');
  await screenshot('native-existing-lead-task-result-review-dark-980');
  await setTheme('light');

  const acceptanceCheck = page.locator(`[data-opc-focus="acceptance-check-${seeded.leadTask.id}"]`);
  await acceptanceCheck.check();
  assert.equal(await page.locator(`[data-opc-focus="accept-task-${seeded.leadTask.id}"]`).isEnabled(), true);
  await page.locator(`#project-collaboration-engineering [data-opc-focus="accept-task-${seeded.leadTask.id}"]`).click();
  const acceptedView = await waitForPage(async () => {
    const value = await projectRead(seeded.alpha.id, leadId);
    const task = value.tasks.find(item => item.id === seeded.leadTask.id);
    return task?.business.code === 'accepted' && task.asyncTeam?.phase === 'completed' ? { value, task } : null;
  }, 'explicit result-backed host acceptance', 30000, 350);
  assert.equal(acceptedView.task.asyncTeam.summaryRef.digest, reviewed.digest);
  const originalTask = failReply(await invoke('unifiedWorkspaceDetail', { ...reviewScope, ref: { type: 'WorkTask', id: seeded.leadTask.id } }), 'read original workspace lead task after acceptance');
  assert.equal(originalTask.entity.status, 'completed');
  assert.equal(originalTask.entity.asyncTeam.phase, 'completed');
  assert.equal(originalTask.entity.asyncTeam.acceptance.criteriaSatisfied, true);
  assert.equal(originalTask.entity.asyncTeam.acceptance.summaryRef.runId, reviewed.ref.runId);
  assert.equal(originalTask.entity.asyncTeam.acceptance.summaryRef.digest, reviewed.digest);
  report.acceptance = { status: 'accepted', taskId: seeded.leadTask.id,
    expectedRevisionFromRead: report.review.expectedRevision, expectedRunId: reviewed.ref.runId,
    summaryDigest: reviewed.digest, criteriaSatisfied: true,
    hostAcceptance: originalTask.entity.asyncTeam.acceptance };
  check('result-read-before-explicit-review-checkbox-and-host-acceptance', report.acceptance);

  const conversation = await page.locator('.opc-message-list').innerText();
  assert.match(conversation, /合成团队摘要/);
  const projectDetail = failReply(await invoke('unifiedWorkspaceDetail', { ...reviewScope, ref: { type: 'Project', id: seeded.alpha.id } }), 'read original unified workspace project detail');
  assert.equal(projectDetail.entity.id, seeded.alpha.id);
  assert(projectDetail.relations.some(relation => !relation.endedAt && relation.predicate === 'bot_owns_project' && relation.subjectRef.id === seeded.refs[leadId].id));
  const card = await page.locator('#project-collaboration-chat-card .opc-chat-card').evaluate(node => ({
    project: node.querySelector('h3')?.textContent || '',
    taskTitles: Array.from(node.querySelectorAll('.opc-card-task-list .opc-task-link')).map(item => item.textContent.trim()),
    text: node.innerText,
    display: getComputedStyle(node).display,
    engineeringOpen: document.body.classList.contains('opc-native-engineering-open')
  }));
  assert.equal(card.project, projectDetail.entity.name);
  assert.deepEqual(card.taskTitles.slice().sort(), seeded.alphaTasks.map(task => task.goal).sort(),
    'the compact card should show the three top-level project tasks and leave generated team subtasks in the detailed task view');
  assert(card.text.includes('负责人 Bot'));
  await page.locator('#project-collaboration-entry').click();
  await page.locator('#chat-panel > #project-collaboration-chat-card .opc-chat-card').waitFor({ state: 'visible' });
  const visibleCardBeforeNavigation = page.locator('#chat-panel > #project-collaboration-chat-card .opc-chat-card');
  assert.equal(await visibleCardBeforeNavigation.evaluate(node => getComputedStyle(node).display), 'flex');
  assert.equal(await visibleCardBeforeNavigation.locator('[data-opc-focus="card-open-bot"]').count(), 0,
    'the compact summary must not duplicate current-BOT navigation');
  const visibleCardTasks = await visibleCardBeforeNavigation.locator('.opc-card-task-list .opc-task-link').allTextContents();
  assert.deepEqual(visibleCardTasks.map(value => value.trim()).sort(), seeded.alphaTasks.map(task => task.goal).sort());
  await visibleCardBeforeNavigation.locator('[data-opc-focus="open-project"]').click();
  await page.waitForFunction(id => document.querySelector('.ouw-page:not([hidden])')?.dataset.ouwPage === 'Project:' + id, seeded.alpha.id);
  assert.equal(await page.locator('#chat-panel > #project-collaboration-chat-card').evaluate(node => getComputedStyle(node).display), 'none',
    'the project card must be hidden while the original native Project detail is open');
  const nativeProjectDetail = await page.locator('.ouw-page:not([hidden])').innerText();
  assert.match(nativeProjectDetail, /官网改版/);
  await page.locator('.ouw-close-button').click();
  await page.locator('#chat-panel > #project-collaboration-chat-card .opc-chat-card').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#chat-panel > #project-collaboration-chat-card .opc-chat-card').evaluate(node => getComputedStyle(node).display), 'flex');
  await page.locator('#project-collaboration-entry').click();
  await page.locator('.opc-task-table').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#chat-panel > #project-collaboration-chat-card').evaluate(node => getComputedStyle(node).display), 'none',
    'the module engineering surface must suppress the inline project card');
  assert.equal(await page.locator('#chat-panel > #org-workspaces-inline').evaluate(node => getComputedStyle(node).display).catch(() => 'none'), 'none',
    'the module engineering surface must suppress the host org inline surface');
  check('original-unified-project-detail-and-chat-card-project-task-identities-match-module-source', {
    projectId: projectDetail.entity.id, projectName: projectDetail.entity.name, taskId: seeded.leadTask.id,
    chatCard: card, nativeProjectDetailContainsProject: nativeProjectDetail.includes('官网改版')
  });

  const currentDraft = await page.locator('#chat-input').evaluate(node => node.value);
  assert.equal(currentDraft, '', 'the session-only personal composer is unbound while the app is in space mode');

  await page.locator('#project-collaboration-engineering [data-opc-focus="load-context"]').click();
  await page.locator('.opc-context').waitFor({ state: 'visible' });
  assert.equal(modelEntries.length, 4, 'context and refresh must remain read-only and must not call the model');
  await page.locator('#project-collaboration-engineering [data-opc-focus="refresh"]').click();
  await page.locator('.opc-task-table tbody tr').nth(2).waitFor({ state: 'visible' });
  assert.equal(modelEntries.length, 4);
  await page.locator('#project-collaboration-engineering [data-opc-focus="disable"]').click();
  await page.locator('#project-collaboration-engineering .opc-disabled-state').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.opc-result-text').count(), 0, 'disabling must immediately clear private result content');
  assert.equal(await page.locator('.opc-message-text').filter({ hasText: '合成团队摘要' }).count(), 0, 'disabling must clear private conversation content');
  const retainedAfterDisable = failReply(await invoke('unifiedWorkspaceState', seeded.scope), 'confirm original workspace records survive feature disable');
  assert.equal(retainedAfterDisable.tasks.filter(task => seeded.projectIds.includes(task.primaryProjectId) && !task.parentWorkTaskId && !task.parentTaskId).length, 6);
  await page.locator('#project-collaboration-engineering [data-opc-focus="enable-collaboration"]').click();
  await page.locator('#project-collaboration-engineering .opc-task-table tbody tr').nth(2).waitFor({ state: 'visible' });
  await page.waitForFunction(id => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === id, seeded.alpha.id);
  const afterReenable = await projectRead(seeded.alpha.id, leadId);
  assert.equal(afterReenable.tasks.find(task => task.id === seeded.leadTask.id).business.code, 'accepted');
  assert.equal(modelEntries.length, 4);
  check('disable-enable-clears-rendered-private-data-but-retains-six-host-tasks', {
    rootTaskCountAfterDisable: retainedAfterDisable.tasks.filter(task => seeded.projectIds.includes(task.primaryProjectId) && !task.parentWorkTaskId && !task.parentTaskId).length,
    acceptedTaskAfterReenable: afterReenable.tasks.find(task => task.id === seeded.leadTask.id).business.code,
    modelRequests: modelEntries.length
  });
  await verifyOriginalEntrypoints();

  await page.locator('#project-collaboration-engineering [data-opc-focus="disable"]').click();
  await page.locator('#project-collaboration-engineering .opc-disabled-state').waitFor({ state: 'visible' });
  await page.locator('#project-collaboration-entry').click();
  await page.locator('#space-mode-trigger').click();
  await page.locator('[data-space-mode-all]').click();
  await page.waitForFunction(() => document.body.dataset.botMode === 'all');
  await page.waitForFunction(text => document.querySelector('#chat-input')?.value === text,
    '旧聊天草稿：工程协作验收期间保持原样');
  const restoredDraft = await page.locator('#chat-input').evaluate(node => node.value);
  report.originalChatDraft = { preserved: true, restoredAfterReturningToPersonalChat: true, text: restoredDraft };
  check('session-chat-draft-restores-after-returning-from-space-mode', report.originalChatDraft);

  await closeAndArchive('first-normal-close-before-reopen');
  await launchApp('normal-reopen-same-owned-profile');
  assert.equal(await page.locator('body').evaluate(node => node.classList.contains('opc-native-engineering-open')), false);
  await chooseOwnedSpace(seeded.space.id);
  await page.locator('#project-collaboration-entry').click();
  await page.locator('.opc-disabled-state').waitFor({ state: 'visible' });
  await page.locator('#project-collaboration-engineering [data-opc-focus="enable-collaboration"]').click();
  await page.locator('.opc-overview-table tbody tr').nth(1).waitFor({ state: 'visible' });
  await page.locator(`[data-opc-focus="overview-${seeded.alpha.id}"]`).click();
  await page.locator(`[data-opc-focus="task-row-${seeded.leadTask.id}"]`).click();
  await page.waitForFunction(text => document.querySelector('.opc-message-list')?.innerText.includes(text),
    '合成团队摘要', { timeout: 15000 });
  await page.locator(`#project-collaboration-engineering [data-opc-focus="load-result-${seeded.leadTask.id}"]`).click();
  await page.locator('.opc-result-text').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.opc-result-text').innerText(), reviewed.text);
  const reopenedResult = failReply(await invoke('projectCollaboration', {
    method: 'result', ...(await currentScope()), projectId: seeded.alpha.id, botId: leadId, input: { taskId: seeded.leadTask.id }
  }), 'read persistent original result after process restart').value;
  assert.equal(reopenedResult.digest, reviewed.digest);
  assert.equal(reopenedResult.ref.runId, reviewed.ref.runId);
  assert.equal(modelEntries.length, 4, 'refresh, read, disable, enable and process reopen must not replay model work');
  check('normal-process-reopen-restores-original-task-conversation-result-and-acceptance-without-model-replay', {
    conversationContainsSummary: true, resultDigest: reopenedResult.digest, runId: reopenedResult.ref.runId,
    business: (await projectRead(seeded.alpha.id, leadId)).tasks.find(task => task.id === seeded.leadTask.id).business.code,
    modelRequests: modelEntries.length
  });
  await verifyOriginalEntrypoints();
}

(async () => {
  try {
    report.sourceHashes = {
      test: hashFile(__filename), main: hashFile(path.join(root, 'main.js')), preload: hashFile(path.join(root, 'preload.js')),
      rendererIndex: hashFile(path.join(root, 'renderer/index.html')),
      componentJs: hashFile(path.join(root, 'renderer/openbot-project-collaboration.js')),
      componentCss: hashFile(path.join(root, 'renderer/openbot-project-collaboration.css')),
      modulePackage: hashFile(path.resolve(path.dirname(require.resolve('@openbot/project-collaboration')), '..', 'package.json'))
    };
    report.modulePath = fs.realpathSync(path.dirname(require.resolve('@openbot/project-collaboration')));
    report.sourceHashes.capturedAt = new Date().toISOString();
    saveReport();
    await runNativeAcceptance();
    assert.deepEqual(fixtureErrors, [], 'the private loopback model fixture must complete cleanly');
    assert.deepEqual(report.pageErrors, [], 'native renderer must have no uncaught page errors');
    assert.deepEqual(report.rendererHttpRequests, [], 'renderer must not make network requests');
    assert.equal(modelEntries.length, 4, 'no extra provider requests are allowed');
    assert(modelEntries.every(entry => entry.completed));
    const sourceEnd = fingerprint(root);
    report.source.endSha256 = sourceEnd.sourceSha256;
    report.source.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    assert.equal(report.source.stable, true, 'the source runtime must remain frozen throughout actual Electron acceptance');
    report.fixtureErrors = fixtureErrors;
    report.ok = true; report.status = 'passed';
  } catch (error) {
    report.ok = false; report.status = 'failed'; report.errors.push({ message: error.message, stack: error.stack || '' });
    report.failedAt = new Date().toISOString();
    try { if(page) report.failureDom = await page.evaluate(() => ({
      engineering: document.querySelector('#project-collaboration-engineering')?.innerText,
      focusKeys: Array.from(document.querySelectorAll('#project-collaboration-engineering [data-opc-focus]')).map(n => ({key:n.dataset.opcFocus,text:n.innerText,pressed:n.getAttribute('aria-pressed')})),
      scope: typeof unifiedWorkspaceScope === 'function' ? unifiedWorkspaceScope() : null
    })); } catch (diagnosticError) { report.diagnosticError=diagnosticError.message; }
    saveReport(); // Preserve launch failures before any asynchronous teardown.
    try { if (page) await screenshot('failure'); } catch (screenshotError) { report.errors.push({ message: 'failure screenshot: ' + screenshotError.message }); }
  } finally {
    if (app) {
      try {
        await Promise.race([
          closeAndArchive('final-normal-close'),
          new Promise((_, reject) => setTimeout(() => reject(new Error('closeAndArchive timed out in finally')), 30000).unref?.())
        ]);
      } catch (error) {
        report.status = 'archive-failed'; report.ok = false; report.errors.push({ message: 'normal close/archive: ' + error.message, stack: error.stack || '' });
        try { const proc = app?.process?.(); if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); } catch (_) {}
      }
    }
    if (modelServer) {
      modelServer.closeAllConnections?.();
      await new Promise(resolve => modelServer.close(resolve));
      report.modelServerClosed = true;
    }
    if (report.ok && report.exits.length === 2 && report.archiveReceipts.length === 2 &&
      report.exits.every(exit => exit.code === 0 && exit.signal === null) && report.archiveReceipts.every(receipt => receipt.verified && receipt.totalSeededRootTasksAcrossProjects === 6)) {
      fs.rmSync(profile, { recursive: true, force: true });
      fs.rmSync(userHome, { recursive: true, force: true });
      report.profile.removed = !fs.existsSync(profile);
      report.profile.userHomeRemoved = !fs.existsSync(userHome);
      report.profile.recoveryPreserved = fs.existsSync(recovery);
    } else {
      report.profile.preservedForDiagnostics = { profile, userHome, recovery };
    }
    report.fixtureErrors = fixtureErrors;
    report.modelRequests = modelEntries;
    report.finishedAt = new Date().toISOString();
    try {
      const sourceEnd = fingerprint(root);
      report.source.endSha256 = sourceEnd.sourceSha256;
      report.source.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    } catch (error) { report.errors.push({ message: 'source end fingerprint: ' + error.message }); report.ok = false; }
    if (!report.ok) process.exitCode = 1;
    saveReport();
    process.stdout.write(JSON.stringify({ ok: report.ok, status: report.status, evidence, reportPath,
      checks: report.checks.map(item => item.name), modelRequestKinds: report.modelRequestKinds,
      screenshots: report.screenshots.map(item => item.path), exits: report.exits, errors: report.errors }, null, 2) + '\n');
  }
})();
