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
const defaultEvidence = path.resolve(root, '../../research/supervisor-project-watch-20261022',
  `native-${selectedApp ? 'candidate' : 'source'}-${stamp}-${process.pid}-${nonce}`);
const evidence = path.resolve(process.env.OPENBOT_PROJECT_UI_EVIDENCE || defaultEvidence);
const {validateProjectWatchCandidate}=require('./project-watch-candidate-helper');
if(selectedApp) assert(validateProjectWatchCandidate(selectedApp,evidence,root),'Only the exact frozen project-watch candidate is permitted');
if (fs.existsSync(evidence)) throw new Error('Evidence paths are immutable; choose a fresh attempt directory: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);
const profile = path.join(evidence, 'owned-profile');
const userHome = path.join(evidence, 'owned-user-home');
const recovery = profile + '.unified-recovery';
fs.mkdirSync(profile, { mode: 0o700 });
fs.mkdirSync(userHome, { mode: 0o700 });

const leadId = 'opc-native-lead';
const devId = 'opc-native-dev';
const qaId = 'opc-native-qa';
const botIds = [leadId, devId, qaId];
const liveFile = process.env.OPENBOT_WATCH_LIVE_PROVIDERS_FILE;
const liveProvider = liveFile ? JSON.parse(fs.readFileSync(liveFile, 'utf8')).find(p => p.id === (process.env.OPENBOT_WATCH_LIVE_PROVIDER || 'deepseek')) : null;
if (liveFile) { assert(liveProvider?.apiKey && liveProvider?.model); assert(!fs.realpathSync(liveFile).startsWith(root + path.sep)); }
const modelName = liveProvider?.model || 'owned-project-collab-model';
const modelKey = 'OWNED_PROJECT_COLLAB_LOOPBACK_KEY';
const nonceOp = label => `opc-native:${nonce}:${label}:${crypto.randomUUID()}`;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const hashFile = file => sha(fs.readFileSync(file));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.project-watch-native-e2e/1', ok: false, status: 'running',
  evidenceDirectory: evidence, evidenceType: selectedApp ? 'candidate-electron-native-ipc' : 'source-electron-native-ipc',
  targetApp: selectedApp || null, profile: { path: profile, isolated: true, recoveryPath: recovery, removed: false },
  source: { sourceSha256: sourceStart.sourceSha256, fileCount: Object.keys(sourceStart.files || {}).length, stable: null },
  sourceHashes: {}, checks: [], screenshots: [], modelRequests: [], modelRequestKinds: [], rendererHttpRequests: [],
  pageErrors: [], consoleErrors: [], exits: [], archiveReceipts: [], errors: [], startedAt: new Date().toISOString()
};
const reportPath = path.join(evidence, 'project-watch-native.json');
function saveReport() { fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); }
function check(name, evidenceValue) { report.checks.push({ name, ok: true, evidence: evidenceValue }); saveReport(); }
function failReply(value, label) {
  if (value?.rejected) throw new Error(label + ': ' + (value.message || 'preload IPC rejected'));
  if (value?.ok === false) throw new Error(label + ': ' + (value.code || value.message || JSON.stringify(value)));
  return value;
}

const makeBot = (id, name) => ({
  id, name, avatar: 'orbit', color: '#23684f', harness: 'legacy', providerId: '', model: modelName,
  temperature: 0.2, supervisionEnabled: true, toolsEnabled: true, containerEnabled: false, executionLocation: 'local', agent: null,
  persona: 'Owned native project-collaboration test identity. Give short synthetic review suggestions only.',
  messages: [{ role: 'user', text: `ORIGINAL_CHAT_${id}_MUST_REMAIN_UNCHANGED`, ts: 1761000000000 }],
  files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
});
const bots = [makeBot(leadId, '负责人 Bot'), makeBot(devId, '开发 Bot'), makeBot(qaId, '测试 Bot')];
assert.equal(new Store(profile).save({
  bots, activeId: leadId, primaryBotId: leadId, configOpen: false, botMode: 'all', activeSpaceId: '', view: 'chat',
  sidebarViews: ['bots', 'projects', 'files'], sidebarSwitchStyle: 'tabs', showProgress: true, showToolDetails: false,
  showBotInteractions: true, chatHistorySide: 'left', companionMode: 'quiet', boardLayout: 'grid', boardDrafts: {},
  shared: { files: [], skills: [] }
}).ok, true, 'the private test profile must contain exactly the three owned API Bots');
writeJson(path.join(profile, 'ui-appearance.json'), { schema: 1, theme: 'light', language: 'zh-CN' });

const env = { ...process.env };
const secretEnv = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER|CODEX_HOME/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || secretEnv.test(key) ||
    ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
}
Object.assign(env, {
  HOME: userHome, XDG_CONFIG_HOME: path.join(userHome, 'config'), XDG_DATA_HOME: path.join(userHome, 'data'),
  XDG_CACHE_HOME: path.join(userHome, 'cache'), TMPDIR: path.join(userHome, 'tmp'),
  OPENBOT_USERDATA: profile, OPENBOT_CODEX_HISTORY_SOURCES: '[]'
});
for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) fs.mkdirSync(env[key], { recursive: true, mode: 0o700 });

let app = null;
let page = null;
let appExit = null;
let modelServer = null;
let modelDelayMs = 0;
const modelKindDelays = new Map();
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
    request.on('end', async () => {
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
        if (/Return JSON only:.*action:wait/.test(system)) {
          kind = 'assessment'; text = JSON.stringify({ action: 'needs_user', message: '工程持续没有进展，请确认下一步。', evidenceRefs: [] });
        } else if (/Return only JSON:/.test(system)) {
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
        if (modelEntries.length >= 16) throw new Error('Synthetic model request budget exceeded; only two authorized batches are allowed.');
        const entry = { ordinal: requestNumber, kind, model: body.model, stream: body.stream === true, requestIdPresent: Boolean(body.requestId), completed: false };
        modelEntries.push(entry);
        report.modelRequestKinds = modelEntries.map(value => value.kind);
        report.modelRequests.push({ ...entry, userCharacterCount: userText.length, responseCharacterCount: text.length });
        writeJson(path.join(evidence, `model-request-${String(requestNumber).padStart(2, '0')}.json`), {
          kind, model: body.model, stream: body.stream === true, messages: body.messages
        });
        response.on('error', error => fixtureErrors.push({ type: 'model-response', message: error.message }));
        if (liveProvider) {
          const upstream = await fetch(liveProvider.baseUrl.replace(/\/$/, '') + '/chat/completions', {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + liveProvider.apiKey },
            body: JSON.stringify({ ...body, model: liveProvider.model, stream: false }), signal: AbortSignal.timeout(90000)
          });
          const raw = await upstream.text();
          entry.upstream = { origin: new URL(liveProvider.baseUrl).origin, status: upstream.status, responseSha256: sha(raw) };
          assert(upstream.ok, 'actual provider returned HTTP ' + upstream.status);
          const result = JSON.parse(raw); entry.usage = result.usage || null;
          assert(Array.isArray(result.choices) && result.choices.length > 0);
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          response.end(raw); entry.completed = true; return;
        }
        const responseDelayMs = modelKindDelays.get(kind) ?? modelDelayMs;
        if (responseDelayMs) await new Promise(resolve => setTimeout(resolve, responseDelayMs));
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
  report.actualProvider = liveProvider ? { id: liveProvider.id, model: liveProvider.model, origin: new URL(liveProvider.baseUrl).origin, requestCap: 16 } : null;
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
    if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, pollMs));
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
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 45000 });
  appExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal, label })));
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push({ message: error.message }));
  page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push(message.text()); });
  page.on('request', request => { if (/^https?:/i.test(request.url())) report.rendererHttpRequests.push(request.url()); });
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1440, 940); window.show(); });
  if (process.env.OPENBOT_WATCH_HIDE_TEST_WINDOW === '1') {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    report.windowMode = 'owned native window hidden; actual packaged renderer and IPC';
  }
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
  await app.evaluate(({ Notification }) => {
    const original = Notification.prototype.show;
    globalThis.__watchNativeNotices = [];
    globalThis.__watchNativeNoticeEvents = [];
    Notification.prototype.show = function (...args) {
      globalThis.__watchNativeNotices.push(this);
      const index = globalThis.__watchNativeNotices.length - 1;
      for (const event of ['show', 'click', 'close', 'failed']) this.on(event, (_event, error) => globalThis.__watchNativeNoticeEvents.push({ index, event, at: Date.now(), error: error ? String(error).slice(0, 300) : null }));
      return original.apply(this, args);
    };
  });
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
    new Promise(resolve => setTimeout(() => resolve('timeout'), 60000))
  ]);
  if (close !== 'closed') throw new Error('Timed out waiting for normal Electron close; owned profile remains for diagnostics.');
  const exit = await Promise.race([closingExit || Promise.resolve(null), new Promise(resolve => setTimeout(() => resolve(null), 7000))]);
  report.exits.push({ label, ...exit });
  if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Electron did not exit normally: ' + JSON.stringify(exit));
  try { report.exitDialogs = await closingApp.evaluate(() => globalThis.__opcExitDialogRecords || []); } catch (_) {}
  app = null; page = null; appExit = null;
  const archive = await waitForProfileArchive({ home: profile, timeoutMs: 90000 });
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  assert(marker.lastPostUpgradeArchive, 'normal close must publish the profile archive path');
  const archiveCheck = await verifyArchive({ archiveDirectory: marker.lastPostUpgradeArchive });
  const archivedTasks = await readArchiveMetadata({
    archiveDirectory: marker.lastPostUpgradeArchive, relativePath: 'data/profile/unified-workspace/workspace.db',
    spaceId: seeded.space.id, type: 'WorkTask', authorize: () => true
  });
  const taskRows = archivedTasks.filter(task => task.primaryProjectId === seeded.alpha.id && !task.parentWorkTaskId && !task.parentTaskId);
  const archivedAlpha = taskRows.find(task => task.id === seeded.leadTask.id);
  assert.equal(taskRows.length, 2, 'the profile archive must retain both top-level alpha tasks');
  assert(archivedAlpha, 'the original lead-owned root task must remain in the normal-exit archive');
  const receipt = {
    label, status: archive.status, exit, archiveDirectory: marker.lastPostUpgradeArchive,
    verified: archiveCheck.valid, archiveId: archiveCheck.archiveId, manifestSha256: archiveCheck.manifestSha256,
    archivedAlphaRootCount: taskRows.length, leadTaskStatus: archivedAlpha.status,
    leadAsyncPhase: archivedAlpha.asyncTeam?.phase, summaryDigest: archivedAlpha.asyncTeam?.acceptance?.summaryRef?.digest || archivedAlpha.asyncTeam?.summaryRef?.digest || null,
    totalSeededRootTasksAcrossProjects: archivedTasks.filter(task => seeded.projectIds.includes(task.primaryProjectId) && !task.parentWorkTaskId && !task.parentTaskId).length
  };
  const acceptanceWasVerified = (report.reviewedResults || []).some(item => item.taskId === seeded.leadTask.id) && report.checks.some(item => item.name === 'original-human-acceptance-triggers-next-approved-root-once');
  receipt.acceptanceWasVerified = acceptanceWasVerified;
  if (seeded) assert.equal(receipt.totalSeededRootTasksAcrossProjects, 5, 'the archive must preserve all five original root task records');
  if (acceptanceWasVerified) {
    assert.equal(receipt.leadTaskStatus, 'completed');
    assert.equal(receipt.leadAsyncPhase, 'completed');
  }
  report.archiveReceipts.push(receipt); report.profile.archivePath = marker.lastPostUpgradeArchive;
  saveReport();
  return receipt;
}

async function crashOwnedApp(label) {
  const owned = app, child = owned?.process();
  assert(child && child.pid === report.lastLaunch.pid && child.pid !== process.pid);
  const identity = await owned.evaluate(({ app }) => ({ pid: process.pid, profile: app.getPath('userData'), executable: process.execPath }));
  assert.equal(identity.pid, child.pid); assert.equal(identity.profile, profile);
  assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(report.lastLaunch.executable));
  const exitPromise = appExit;
  assert.equal(child.kill('SIGKILL'), true, 'only the verified test-owned Electron process is killed');
  const exit = await Promise.race([exitPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('Owned crash exit timed out')), 10000))]);
  assert.equal(exit.code, null); assert.equal(exit.signal, 'SIGKILL');
  report.crashes = report.crashes || [];
  report.crashes.push({ label, ...identity, ...exit, fault: 'explicit test-owned process SIGKILL with real request in flight' });
  app = null; page = null; appExit = null; saveReport();
  return exit;
}

async function seedHostFacts() {
  configViewBefore = failReply(await invoke('getConfig'), 'baseline renderer-safe API config');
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
    const owners = label === 'alpha' ? [leadId, leadId] : [leadId, devId, qaId];
    if (label === 'alpha') taskGoal.pop();
    if (label === 'alpha' && liveProvider) {
      const brief = '这是完整的合成测试材料，不对应真实网站或文件：网站仅有首页、产品页、联系页；当前导航分别叫品牌体验、解决方案生态、与我们同行，计划改成首页、产品、联系。只讨论导航文案清晰度和人工点击检查，不涉及代码、图片或部署。没有其他材料，也未授权任何上下文或文件读取，不调用工具。规划者必须将这些事实及不调用工具的要求完整传给每个成员，成员仅据此输出文字建议。';
      taskGoal[0] = '负责人任务：根据以下完整材料，生成至少三条导航改名建议与对应人工验收方法，汇总成员风险。' + brief;
      taskGoal[1] = '开发任务：根据以下完整材料，独立生成三条实施顺序建议与对应人工验收方法；不读取前一任务或其他上下文。' + brief;
    }
    const tasks = [];
    for (let index = 0; index < taskGoal.length; index++) {
      const task = await workspaceCommand(scope, 'createTask', {
        ownerBotRef: refs[owners[index]], primaryProjectId: project.id, goal: taskGoal[index],
        acceptanceCriteria: liveProvider && label === 'alpha' ? '至少三条基于给定合成导航事实的建议，包含明确的检查或验收方法；只输出文字，不读取外部材料，不执行外部动作。' : index === 0 && label === 'alpha'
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
  assert.equal(persisted.tasks.filter(task => [alpha.project.id, beta.project.id].includes(task.primaryProjectId) && !task.parentWorkTaskId && !task.parentTaskId).length, 5);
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
  taskIds: [...alpha.tasks, ...beta.tasks].map(task => task.id), rootTaskCount: 5,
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
  assert.equal(stored.bots.length, 3);
  for (const bot of stored.bots) assert.equal(JSON.stringify(bot.messages), originalBotMessages.get(bot.id), 'original BOT chat history must remain byte-equivalent at the message level');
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

async function watchState(projectId = seeded.alpha.id) {
  return (await runBridge('projectWatchState', { ...(await currentScope()), projectId })).value;
}
async function ensureEngineering(projectId) {
  if (!await page.locator('#project-collaboration-engineering [data-opc-focus="refresh"]').isVisible()) await page.locator('#project-collaboration-entry').click();
  const enable = page.locator('#project-collaboration-engineering [data-opc-focus="enable-collaboration"]');
  if (await enable.isVisible()) await enable.click();
  await page.locator('#project-collaboration-engineering [data-opc-focus="refresh"]').waitFor({ state: 'visible' });
  if (await page.locator(`.opc-engineering[data-opc-selected-project-id="${projectId}"]`).count() === 0) {
    const sidebarProject = page.locator(`[data-ouw-collab-project="${projectId}"]`);
    if (await sidebarProject.isVisible()) await sidebarProject.click();
    else {
      const overviewBtn = page.locator('[data-ouw-collab-overview="true"]');
      if (await overviewBtn.isVisible()) await overviewBtn.click();
      const overviewLink = page.locator(`[data-opc-focus="overview-${projectId}"]`);
      await overviewLink.waitFor({ state: 'visible' });
      await overviewLink.click();
    }
  }
  await page.waitForFunction(id => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === id &&
    document.querySelector('.pw-root')?.dataset.pwProjectId === id, projectId);
}
async function acceptOriginalTask(task) {
  await ensureEngineering(seeded.alpha.id);
  await page.locator('[data-opc-focus="refresh"]').click();
  await page.locator(`[data-opc-focus="task-row-${task.id}"]`).click();
  const load = page.locator(`[data-opc-focus="load-result-${task.id}"]`);
  if (!await page.locator('.opc-result-text').isVisible()) await load.click();
  await page.locator('.opc-result-text').waitFor({ state: 'visible' });
  const resultText = await page.locator('.opc-result-text').innerText();
  assert(resultText.length > 10);
  if (liveProvider) {
    assert.match(resultText, /导航|首页|产品|联系/);
    assert.match(resultText, /检查|验收|验证|点击/);
  }
  report.reviewedResults = report.reviewedResults || [];
  report.reviewedResults.push({ taskId: task.id, source: 'actual original result panel before review checkbox', characters: resultText.length, sha256: sha(resultText), excerpt: resultText.slice(0, 1600), syntheticNavigationCriteriaChecked: Boolean(liveProvider) });
  assert.equal(await page.locator(`[data-opc-focus="accept-task-${task.id}"]`).isDisabled(), true);
  await page.locator(`[data-opc-focus="acceptance-check-${task.id}"]`).check();
  await page.locator(`[data-opc-focus="accept-task-${task.id}"]`).click({ noWaitAfter: true });
  await waitForPage(async () => (await projectRead(seeded.alpha.id)).tasks.find(t => t.id === task.id)?.business.code === 'accepted', 'original human acceptance', 30000);
}
async function runNativeAcceptance() {
  await startModelFixture(); await launchApp('initial-source-or-candidate');
  await seedHostFacts(); await chooseOwnedSpace(seeded.space.id); await enableFromEngineering();
  await page.locator(`[data-opc-focus="overview-${seeded.alpha.id}"]`).click();
  await page.locator('[data-pw-focus="open-watch-form"]').waitFor({ state: 'visible' });
  const options = await watchState();
  assert(options.bots.find(b => b.botId === leadId)?.supervisorEligible);
  assert.deepEqual(options.rootBudget, { modelRequests: 32, toolCalls: 64 });
  const forged = await invoke('projectWatchCommand', { ...(await currentScope()), projectId: seeded.alpha.id, action: 'create', grantRef: {} });
  assert.equal(forged.ok, false); assert.equal(forged.code, 'WATCH_INVALID_FIELD');
  check('host-options-real-permissions-and-renderer-cannot-forge-grant', { supervisorEligible: true, rejected: forged.code });
  await page.locator('[data-pw-focus="open-watch-form"]').click();
  await page.locator('[data-pw-focus="mode-advance"]').check();
  await page.locator('[data-pw-focus="supervisorBotId"]').selectOption(leadId);
  await page.locator('[data-pw-focus="objective"]').fill('按顺序完成两个既有任务的分析摘要；每一步由人核对验收。');
  for (const task of seeded.alphaTasks) await page.locator(`[data-pw-focus="task-${task.id}"]`).check();
  for (const id of [devId, qaId]) await page.locator(`[data-pw-focus="member-${id}"]`).check();
  await setNativeWindowSize(980, 720); await screenshot('watch-contract-light-980');
  await setTheme('dark'); await screenshot('watch-contract-dark-980'); await setTheme('light');
  await page.locator('[data-pw-focus="start-project-watch"]').click();
  const admitted = await waitForPage(async () => (await watchState()).watch, 'native create persisted watch', 30000);
  assert.equal(admitted.mode, 'advance'); assert.equal(admitted.steps.length, 2);
  report.watchId = admitted.id;
  check('native-ui-authorizes-existing-two-step-plan-and-frozen-budget', { watchId: admitted.id, steps: admitted.steps.map(s => s.taskId), budget: admitted.budget.rootLimits });
  await waitForPage(async () => (await projectRead(seeded.alpha.id)).tasks.find(t => t.id === seeded.leadTask.id)?.business.code === 'needsReview', 'A actual plan/member/summary', 120000, 250);
  let state = await watchState();
  const first = (await projectRead(seeded.alpha.id)).tasks.find(t => t.id === seeded.leadTask.id);
  const second = (await projectRead(seeded.alpha.id)).tasks.find(t => t.id === seeded.devTask.id);
  assert.equal(second.asyncTeam == null, true); if (!liveProvider) assert.equal(modelEntries.length, 4); else assert(modelEntries.length >= 3 && modelEntries.length <= 8);
  await page.locator('[data-opc-focus="refresh"]').click();
  await page.locator(`[data-opc-focus="task-row-${seeded.leadTask.id}"]`).click();
  await page.locator(`[data-opc-focus="load-result-${seeded.leadTask.id}"]`).click();
  await page.locator('.opc-result-text').waitFor({ state: 'visible' });
  await screenshot('watch-first-human-review-light-980'); await setTheme('dark'); await screenshot('watch-first-human-review-dark-980'); await setTheme('light');
  check('A-complete-waits-for-original-human-review-B-not-started', { calls: modelEntries.length, rootTaskId: first.id, nextTaskId: second.id });
  await acceptOriginalTask(seeded.leadTask);
  await waitForPage(async () => (await projectRead(seeded.alpha.id)).tasks.find(t => t.id === seeded.devTask.id)?.business.code === 'needsReview', 'accepted A automatically advances approved B', 120000, 250);
  state = await watchState(); assert.equal(Object.keys(state.watch.actions).length, 2); if (!liveProvider) assert.equal(modelEntries.length, 8); else assert(modelEntries.length >= 6 && modelEntries.length <= 16);
  check('original-human-acceptance-triggers-next-approved-root-once', { calls: modelEntries.length, actions: Object.values(state.watch.actions).map(a => ({ taskId: a.taskId, status: a.status })) });
  await acceptOriginalTask(seeded.devTask);
  await waitForPage(async () => (await watchState()).watch.status === 'completed', 'watch completes only after both human acceptances', 20000, 250);
  state = await watchState(); assert.equal(state.watch.budget.modelRequests, modelEntries.length);
  await page.locator('[data-opc-focus="refresh"]').click(); await screenshot('watch-completed-light-980');
  const requests = modelEntries.length;
  for (let n = 0; n < 3; n++) await watchState();
  assert.equal(modelEntries.length, requests);
  check('completion-budget-receipt-and-read-only-refresh-no-extra-model', { status: state.watch.status, budget: state.watch.budget, noticeReceipt: state.watch.noticeReceipt || null });
  const betaInput = { ...(await currentScope()), projectId: seeded.beta.id, action: 'create', supervisorBotId: leadId, mode: 'observe', objective: '只观察此工程，遇到需要决策时提醒。' };
  const observed = (await runBridge('projectWatchCommand', betaInput)).value;
  await ensureEngineering(seeded.beta.id);
  await page.locator('[data-pw-focus="pause-watch"]').click();
  await page.locator('[data-pw-focus="resume-watch"]').waitFor({ state: 'visible' });
  await screenshot('watch-paused-light-980');
  assert.equal((await watchState(seeded.beta.id)).watch.status, 'paused');
  await page.locator('[data-pw-focus="resume-watch"]').click();
  await page.locator('[data-pw-focus="pause-watch"]').waitFor({ state: 'visible' });
  check('native-observe-pause-resume-with-no-model-call', { modelRequests: modelEntries.length });
  await ensureEngineering(seeded.alpha.id);
  const betaTask = (await workspaceState(seeded.scope)).tasks.find(t => t.id === seeded.betaTasks[0].id);
  await workspaceCommand(seeded.scope, 'updateTask', { id: betaTask.id, expectedRevision: betaTask.revision, patch: { status: 'waiting_input' } });
  const notice = await waitForPage(async () => (await watchState(seeded.beta.id)).watch.noticeReceipt, 'other-project decision notification receipt', 25000, 250);
  const nativeNotices = await app.evaluate(() => globalThis.__watchNativeNotices.length);
  report.nativeNotificationEventsBeforeSyntheticClick = await app.evaluate(() => globalThis.__watchNativeNoticeEvents);
  assert.equal(notice.state, 'submitted', 'an unrelated foreground project must not swallow the beta decision notification');
  assert(nativeNotices >= 1);
  const systemClick = process.env.OPENBOT_WATCH_NATIVE_NOTIFICATION_UI === '1';
  if (systemClick) {
    writeJson(path.join(evidence, 'ui-notice-ready.json'), { at: new Date().toISOString(), projectId: seeded.beta.id, watchId: observed.id, receipt: notice });
    await page.waitForFunction(id => document.querySelector('.pw-root')?.dataset.pwWatchId === id, observed.id, { timeout: 60000 });
    report.nativeNotificationSystemEvents = await app.evaluate(() => globalThis.__watchNativeNoticeEvents);
    assert(report.nativeNotificationSystemEvents.some(e => e.event === 'click'), 'a real OS click event must be received');
  } else await app.evaluate(() => globalThis.__watchNativeNotices.at(-1).emit('click'));
  await page.waitForFunction(id => document.querySelector('.opc-engineering')?.dataset.opcSelectedProjectId === id, seeded.beta.id);
  await page.waitForFunction(id => document.querySelector('.pw-root')?.dataset.pwWatchId === id, observed.id);
  await screenshot('notification-click-opens-exact-beta-watch');
  const noticeAgain = (await watchState(seeded.beta.id)).watch.noticeReceipt;
  assert.deepEqual(noticeAgain, notice); assert.equal(modelEntries.length, requests);
  check('native-notification-submission-and-click-handler-return-to-exact-watch', { receipt: notice, nativeShowCalls: nativeNotices, clickEvent: systemClick ? 'actual system UI click; no synthetic emit' : 'emitted on actual Notification object; OS delivery visibility not asserted', projectId: seeded.beta.id, watchId: observed.id });
  await page.locator('[data-pw-focus="stop-watch"]').click();
  await waitForPage(async () => (await watchState(seeded.beta.id)).watch.status === 'stopped', 'native stop persists', 15000);
  const stopped = await watchState(seeded.beta.id); assert.equal(stopped.watch.status, 'stopped');
  check('observe-mode-stop-persists-without-dispatch', { watchId: observed.id, status: stopped.watch.status, actions: stopped.watch.actions });
  await closeAndArchive('normal-close-before-reopen'); await launchApp('normal-reopen-same-owned-profile');
  await chooseOwnedSpace(seeded.space.id);
  state = await watchState(); assert.equal(state.watch.id, admitted.id); assert.equal(state.watch.status, 'completed');
  assert.equal((await watchState(seeded.beta.id)).watch.status, 'stopped');
  assert.equal(state.watch.budget.modelRequests, modelEntries.length); assert.equal(modelEntries.length, requests);
  check('normal-restart-retains-terminal-watches-budget-and-does-not-replay', { watchId: state.watch.id, status: state.watch.status, calls: modelEntries.length });
}

async function runHarness(run = runNativeAcceptance, { expectedRequests = 8 } = {}) {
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
    await run();
    await verifyOriginalEntrypoints();
    assert.deepEqual(fixtureErrors, [], 'the private loopback model fixture must complete cleanly');
    assert.deepEqual(report.pageErrors, [], 'native renderer must have no uncaught page errors');
    assert.deepEqual(report.rendererHttpRequests, [], 'renderer must not make network requests');
    if (!liveProvider) assert.equal(modelEntries.length, expectedRequests, 'no extra provider requests are allowed'); else assert(modelEntries.length <= 16);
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
      try { await closeAndArchive('final-normal-close'); }
      catch (error) { report.status = 'archive-failed'; report.ok = false; report.errors.push({ message: 'normal close/archive: ' + error.message, stack: error.stack || '' }); }
    }
    if (modelServer) {
      await new Promise(resolve => modelServer.close(resolve));
      report.modelServerClosed = true;
    }
    if (report.ok && report.exits.length === 2 && report.archiveReceipts.length === 2 &&
      report.exits.every(exit => exit.code === 0 && exit.signal === null) && report.archiveReceipts.every(receipt => receipt.verified && receipt.totalSeededRootTasksAcrossProjects === 5)) {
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

}
module.exports = { runHarness, startModelFixture, launchApp, seedHostFacts, chooseOwnedSpace, enableFromEngineering,
  ensureEngineering, watchState, screenshot, setTheme, setNativeWindowSize, waitForPage, workspaceCommand, currentScope,
  closeAndArchive, crashOwnedApp, check, runBridge, invoke, get page() { return page; }, get app() { return app; },
  get seeded() { return seeded; }, get modelEntries() { return modelEntries; }, get report() { return report; },
  leadId, devId, qaId, setModelDelay(ms) { modelDelayMs = ms; },
  setModelKindDelay(kind, ms) {
    assert(['plan', 'member', 'summary', 'assessment'].includes(kind));
    assert(Number.isSafeInteger(ms) && ms >= 0 && ms <= 60000);
    modelKindDelays.set(kind, ms);
  } };
if (require.main === module) void runHarness();
