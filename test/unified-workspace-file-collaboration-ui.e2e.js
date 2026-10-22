#!/usr/bin/env node
'use strict';

// Source-Electron file-collaboration UI acceptance. All file roots and profile
// state are owned by this run. The real file service and preload/IPC handler run
// for every request; fixture overlays affect only the participant DTO used to
// exercise multi-avatar/status rendering. No model/provider Run is executed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');
const { gracefulClose, sleep } = require('./org-chart-fixtures');
const { more } = require('./ui-helpers');

const root = path.resolve(__dirname, '..');
const evidenceRoot = path.resolve(root, '../native-mainline-evidence/20261021-unified-workspace/ui');
const forbiddenApp = path.join(os.homedir(), 'Applications', 'OpenBot.app');
const selectedApp = process.env.OPENBOT_UNIFIED_UI_APP ? path.resolve(process.env.OPENBOT_UNIFIED_UI_APP) : '';
const selectedExecutable = selectedApp && path.join(selectedApp, 'Contents', 'MacOS', 'OpenBot');
if (selectedApp) {
  if (path.resolve(selectedApp) === path.resolve(forbiddenApp) ||
      (fs.existsSync(forbiddenApp) && fs.existsSync(selectedApp) && fs.realpathSync(selectedApp) === fs.realpathSync(forbiddenApp))) {
    throw new Error('Refusing the canonical OpenBot.app, including symlink aliases.');
  }
  if (path.extname(selectedApp).toLowerCase() !== '.app' || !fs.existsSync(selectedApp) || !fs.statSync(selectedApp).isDirectory()) {
    throw new Error('OPENBOT_UNIFIED_UI_APP must name an existing owned .app bundle.');
  }
  if (!fs.existsSync(selectedExecutable) || !fs.statSync(selectedExecutable).isFile()) {
    throw new Error('Candidate .app bundle has no Contents/MacOS/OpenBot executable.');
  }
}
const nonce = crypto.randomBytes(8).toString('hex');
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const evidence = path.join(evidenceRoot, 'file-collaboration-source-' + stamp + '-' + process.pid + '-' + nonce);
if (process.argv.includes('--preflight')) {
  console.log(JSON.stringify({ evidence, launchMode: selectedApp ? 'packaged-candidate' : 'source-electron',
    targetApp: selectedApp || null, canonicalAppRefused: forbiddenApp, profile: path.join(evidence, 'owned-profile') }, null, 2));
  process.exit(0);
}
if (fs.existsSync(evidence)) throw new Error('Evidence directory already exists; refusing to overwrite: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);

const profile = path.join(evidence, 'owned-profile');
const recovery = profile + '.unified-recovery';
const xdgData = path.join(evidence, 'xdg-data');
const xdgConfig = path.join(evidence, 'xdg-config');
const xdgCache = path.join(evidence, 'xdg-cache');
const folderA = path.join(evidence, 'authorized-space-a');
const folderB = path.join(evidence, 'authorized-space-b');
const botIds = Array.from({ length: 6 }, (_, index) => 'file-collab-owned-bot-' + (index + 1));
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.unified-workspace-file-collaboration-ui/1', ok: false, status: 'running',
  evidenceDirectory: evidence, evidenceType: selectedApp ? 'packaged-candidate' : 'source-electron', targetApp: selectedApp || null,
  sourceFingerprint: { scope: 'desktop', start: sourceStart.sourceSha256, end: null, stable: null },
  runtimeInfo: null, identity: null, packagedCandidate: null, spaces: null, roots: [], fixtureProjection: {
    scope: 'UI-only DTO fixtures; every fixture request awaits the real service IPC handler first',
    realModelOrRunExecuted: false, activeAndHistoryBotStatesAreFixtures: true, humanDeliverableConfirmationSource: 'real service attachArtifact/manual attestation'
  }, participationCalls: [], delayedResponses: [], pickerCalls: [], checks: [], screenshots: [], visualVariants: [],
  pageErrors: [], pageRequests: [], blockedRequests: [], exits: [], archives: [], errors: [], startedAt: new Date().toISOString()
};
const reportPath = path.join(evidence, 'file-collaboration-report.json');
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
const record = name => { report.checks.push({ name, ok: true }); console.log('PASS ' + name); writeReport(); };
const operationId = label => 'file-collaboration:' + label + ':' + nonce + ':' + crypto.randomUUID();
const spaceNames = new Map();

fs.mkdirSync(profile, { recursive: false, mode: 0o700 });
for (const directory of [xdgData, xdgConfig, xdgCache]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
fs.mkdirSync(folderA, { recursive: true, mode: 0o700 });
fs.mkdirSync(folderB, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(folderA, 'scope-a-unique-hit.txt'), 'SPACE_A_FILE_BODY_MARKER\nA selection marker remains visible.\n', { mode: 0o600 });
fs.writeFileSync(path.join(folderA, 'human-only-empty.txt'), '', { mode: 0o600 });
fs.writeFileSync(path.join(folderB, 'scope-b-unique-hit.txt'), 'SPACE_B_FILE_BODY_MARKER\nVISIBLE_SELECTION_MARKER keeps selection stable.\n', { mode: 0o600 });

const bots = botIds.map((id, index) => ({
  id, name: 'Owned collaboration BOT ' + (index + 1), avatar: ['orbit', 'sprout', 'fox', 'cat', 'robot', 'bird'][index],
  color: ['#075bff', '#99cd45', '#ff8a52', '#875ee8', '#dc4f83', '#1b9c8b'][index],
  model: 'owned-no-provider', harness: 'legacy', providerId: '', toolsEnabled: false, containerEnabled: false,
  persona: 'Isolated file collaboration UI fixture', messages: [], files: [], skills: [], channels: {},
  memory: { profile: '', journal: [] }, createdAt: index + 1
}));
assert.equal(new Store(profile).save({ bots, activeId: botIds[0], primaryBotId: botIds[0], configOpen: false, botMode: 'all', view: 'chat' }).ok, true,
  'isolated profile must contain only owned test BOTs');
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'en' }) + '\n', { mode: 0o600 });

const env = { ...process.env };
const secretEnv = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER|CODEX_HOME/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || secretEnv.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CLAUDE_CONFIG_DIR', 'KIMI_HOME'].includes(key)) delete env[key];
}
Object.assign(env, { XDG_DATA_HOME: xdgData, XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache,
  OPENBOT_USERDATA: profile, OPENBOT_CODEX_HISTORY_SOURCES: '[]' });

let app;
let page;
let exitPromise;
let wrapperInstalled = false;
let holdSequence = 0;

async function invoke(method, value) {
  return page.evaluate(async ({ method, value }) => {
    try { return await window.grokbot[method](value); }
    catch (error) { return { rejected: true, message: error && error.message || String(error) }; }
  }, { method, value });
}

async function chooseSpace(spaceId, initial) {
  if (initial) await more(page, '#btn-space-mode');
  else await page.locator('#space-mode-trigger').click();
  await page.locator('[data-space-mode-select="' + spaceId + '"]').click();
  await page.locator('#org-workspaces-inline').waitFor({ state: 'visible' });
  await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
  await page.waitForFunction(name => document.body.dataset.botMode === 'space' &&
    (document.querySelector('#space-mode-trigger')?.textContent || '').includes(name), spaceNames.get(spaceId) || spaceId, { timeout: 15000 });
}

async function selectWorkspaceView(view) {
  await page.locator('#ouw-view-' + view).click();
  await page.waitForFunction(expected => document.body.dataset.ouwView === expected, view, { timeout: 10000 });
}

async function waitForFiles(query) {
  await page.waitForFunction(expected => {
    const input = document.querySelector('.ouw-search-input');
    const box = document.querySelector('.ouw-search-results');
    return !!input && input.value === expected && !!box && box.dataset.searching === 'false' &&
      box.dataset.complete === 'true' && !!box.dataset.queryId;
  }, query, { timeout: 20000 });
  return page.locator('.ouw-search-results').evaluate(node => Array.from(node.querySelectorAll('.ouw-search-result')).map(row => ({
    text: row.textContent || '', title: row.querySelector('.ouw-row-title')?.textContent || ''
  })));
}

async function setNextPicker(folder) {
  await app.evaluate((_electron, selected) => { globalThis.__fileCollabUi.picker.next = selected; }, folder);
}

async function bindOwnedFolder(spaceId, folder, label) {
  await selectWorkspaceView('files');
  await page.locator('.ouw-small-action').filter({ hasText: 'Bind folder' }).click();
  await waitForRenderer(async ({ spaceId, folder }) => {
    const result = await window.grokbot.unifiedWorkspaceState({ spaceId, scopeRevision: 1 });
    return result.ok && result.roots.some(item => [item.canonicalPath, item.path, item.locator].includes(folder));
  }, { spaceId, folder }, label + ' folder binding', 15000);
  const state = await page.evaluate(id => window.grokbot.unifiedWorkspaceState({ spaceId: id, scopeRevision: 1 }), spaceId);
  const binding = state.roots.find(item => [item.canonicalPath, item.path, item.locator].includes(folder));
  assert(binding && binding.id, label + ' must bind through the native folder-picker IPC');
  assert.equal(binding.hostId, 'local');
  report.roots.push({ label, spaceId, rootId: binding.id, path: binding.canonicalPath || binding.path || binding.locator });
  await page.waitForFunction(async ({ spaceId, rootId }) => {
    const result = await window.grokbot.unifiedWorkspaceIndexStatus({ spaceId, rootId, scopeRevision: 1 });
    return result.ok && result.coverage && result.coverage.status === 'ready' && result.coverage.nameCovered >= 1;
  }, { spaceId, rootId: binding.id }, { timeout: 60000 });
  const rootButton = page.locator('.ouw-root-select').filter({ hasText: path.basename(folder) }).first();
  await rootButton.waitFor({ state: 'visible' });
  if (!await rootButton.evaluate(node => node.classList.contains('is-selected'))) await rootButton.click();
  return binding;
}

async function openFile(query, marker, expectEmpty) {
  await selectWorkspaceView('files');
  await page.locator('.ouw-search-input').fill(query);
  const rows = await waitForFiles(query);
  assert.equal(rows.length, 1, 'real scoped search should return one file: ' + query);
  await page.locator('.ouw-search-result').click();
  await page.locator('.ouw-file-content').waitFor({ state: 'visible' });
  if (expectEmpty) await page.waitForFunction(() => document.querySelector('.ouw-file-content')?.textContent === '');
  else await page.locator('.ouw-file-content').filter({ hasText: marker }).waitFor({ state: 'visible' });
  return page.locator('.ouw-file-content').evaluate(node => ({ text: node.textContent || '', fileKey: node.closest('[data-ouw-page]')?.dataset.pageKey || '' }));
}

async function setProjection(spaceId, mode, participants) {
  await app.evaluate((_electron, value) => {
    const state = globalThis.__fileCollabUi;
    state.projections[value.spaceId] = { mode: value.mode, participants: value.participants || [] };
  }, { spaceId, mode, participants: participants || [] });
}

async function installParticipationWrapper() {
  const result = await app.evaluate(({ ipcMain }) => {
    const channel = 'unified-workspace:file-participation';
    const original = ipcMain._invokeHandlers instanceof Map && ipcMain._invokeHandlers.get(channel);
    if (typeof original !== 'function') throw new Error('Production file-participation IPC handler is unavailable');
    globalThis.__fileCollabUi = { channel, original, picker: { next: null, calls: [] },
      blockedRequests: globalThis.__fileCollabBlockedRequests || [],
      projections: Object.create(null), calls: [], holds: Object.create(null), installed: true };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const state = globalThis.__fileCollabUi;
      const input = args[1] || {};
      const actual = await state.original(...args);
      const call = { spaceId: input.spaceId || null, scopeRevision: input.scopeRevision ?? null, rootId: input.rootId || null,
        fileId: input.fileId || null, expectedRevision: input.expectedRevision ?? null, actualOk: actual?.ok === true,
        actualParticipantCount: Array.isArray(actual?.participants) ? actual.participants.length : null,
        actualRecordCount: Array.isArray(actual?.records) ? actual.records.length : null, projection: 'passthrough', at: new Date().toISOString() };
      state.calls.push(call);
      const hold = state.holdNext;
      if (hold && (!hold.spaceId || hold.spaceId === input.spaceId) && (!hold.rootId || hold.rootId === input.rootId) &&
          (!hold.fileId || hold.fileId === input.fileId) && hold.armed) {
        hold.armed = false; hold.pending = true; hold.call = call;
        await new Promise(resolve => { hold.release = resolve; });
        hold.pending = false; hold.released = true;
      }
      const projection = state.projections[input.spaceId] || { mode: 'passthrough', participants: [] };
      call.projection = projection.mode;
      if (projection.mode === 'error') return { ...actual, ok: false, code: 'FILE_COLLAB_UI_FIXTURE_ERROR', message: 'fixture participation read failed' };
      if (projection.mode === 'passthrough' || actual?.ok !== true) return actual;
      const entries = Array.isArray(projection.participants) ? projection.participants : [];
      const records = entries.map((item, index) => ({
        id: 'fixture-file-record-' + input.spaceId + '-' + index,
        actorRef: { type: 'BotInstanceRef', id: item.id }, actorKind: 'bot', actorName: item.name,
        action: 'context_submitted', occurredAt: new Date(Date.now() - index * 1000).toISOString(),
        runRef: { type: 'Run', id: 'fixture-run-' + input.spaceId + '-' + index },
        taskRef: { type: 'WorkTask', id: 'fixture-task-' + input.spaceId + '-' + index },
        adapterId: index === 0 ? 'codex' : null, modelEvidence: null,
        sourceRevision: actual.revision, evidenceKind: 'e2e-participation-projection-fixture'
      }));
      const participants = entries.map((item, index) => ({
        key: item.id, kind: 'bot', actorRef: { type: 'BotInstanceRef', id: item.id }, botId: item.botId,
        name: item.name, status: projection.mode === 'working' && index === 0 ? 'working_with_context' : 'history',
        adapterIds: index === 0 ? ['codex'] : [], recordCount: 1, lastAt: records[index].occurredAt
      }));
      return { ...actual, participants, records: records.concat(Array.isArray(actual.records) ? actual.records : []),
        totalRecords: records.length + Number(actual.totalRecords || 0), fixtureProjection: true };
    });
    return { installed: true, channel, wrapsProductionHandler: true, awaitsProductionHandlerFirst: true,
      passThroughAvailable: true, fixtureChangesAreDTOOnly: true };
  });
  assert.equal(result.wrapsProductionHandler, true);
  wrapperInstalled = true;
  return result;
}

async function armHold(spaceId, rootId, fileId, label) {
  const id = 'file-collab-hold-' + (++holdSequence);
  const result = await app.evaluate((_electron, value) => {
    const hold = { id: value.id, label: value.label, spaceId: value.spaceId, rootId: value.rootId, fileId: value.fileId,
      armed: true, pending: false, released: false };
    globalThis.__fileCollabUi.holdNext = hold;
    return { id: hold.id, channel: globalThis.__fileCollabUi.channel, wrapsProductionHandler: true,
      holdsAfterRealServiceResponse: true, label: hold.label };
  }, { id, label, spaceId, rootId, fileId });
  report.delayedResponses.push(result);
  writeReport();
  return id;
}

async function holdStatus(id) {
  return app.evaluate((_electron, target) => {
    const hold = globalThis.__fileCollabUi.holdNext;
    return hold && hold.id === target ? { pending: hold.pending, armed: hold.armed, released: hold.released,
      actualOk: hold.call?.actualOk, spaceId: hold.call?.spaceId, rootId: hold.call?.rootId, fileId: hold.call?.fileId } : null;
  }, id);
}

async function waitForHold(id, label) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const status = await holdStatus(id);
    if (status?.pending) return status;
    if (status && !status.armed) throw new Error(label + ' response gate completed before observed');
    await sleep(30);
  }
  throw new Error('Timed out waiting for real IPC response gate: ' + label);
}

async function releaseHold(id) {
  if (!app) return;
  await app.evaluate((_electron, target) => {
    const hold = globalThis.__fileCollabUi.holdNext;
    if (hold && hold.id === target && hold.pending && typeof hold.release === 'function') hold.release();
  }, id);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const status = await holdStatus(id);
    if (!status || !status.pending) {
      const record = report.delayedResponses.find(item => item.id === id);
      if (record) Object.assign(record, { actualProductionResponseOk: status?.actualOk, actualSpaceId: status?.spaceId,
        actualRootId: status?.rootId, actualFileId: status?.fileId, released: status?.released === true });
      writeReport();
      return;
    }
    await sleep(25);
  }
  throw new Error('Timed out releasing real IPC response gate: ' + id);
}

async function restoreParticipationWrapper() {
  if (!app || !wrapperInstalled) return;
  await app.evaluate(({ ipcMain }) => {
    const state = globalThis.__fileCollabUi;
    if (!state || !state.installed) return;
    if (state.holdNext?.pending && typeof state.holdNext.release === 'function') state.holdNext.release();
    ipcMain.removeHandler(state.channel);
    ipcMain.handle(state.channel, state.original);
    state.installed = false;
  });
  wrapperInstalled = false;
}

async function readParticipationCalls() {
  return app.evaluate(() => globalThis.__fileCollabUi?.calls || []);
}

async function waitForCallCount(expected, label) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const calls = await readParticipationCalls();
    if (calls.length >= expected) return calls;
    await sleep(30);
  }
  throw new Error('Timed out waiting for ' + label + ' (wanted at least ' + expected + ' participation IPC calls)');
}

async function waitForRenderer(predicate, arg, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  while (Date.now() < deadline) {
    if (await page.evaluate(predicate, arg)) return true;
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function triggerWorkspaceChange(spaceId, action, payload) {
  const result = await invoke('unifiedWorkspaceCommand', { spaceId, scopeRevision: 1,
    operationId: operationId(action), action, ...(payload || {}) });
  assert.equal(result.rejected, undefined, 'real workspace IPC command should resolve');
  assert.equal(result.ok, true, 'real workspace service action should succeed: ' + JSON.stringify(result));
  return result;
}

async function selectMarkerText(marker) {
  return page.evaluate(expected => {
    const host = document.querySelector('.ouw-file-content');
    if (!host || !host.textContent.includes(expected)) return { selected: '', activeTag: '' };
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.nodeValue.indexOf(expected);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start); range.setEnd(node, start + expected.length);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      return { selected: selection.toString(), activeTag: document.activeElement?.tagName || '' };
    }
    return { selected: '', activeTag: document.activeElement?.tagName || '' };
  }, marker);
}

async function selectedText() { return page.evaluate(() => window.getSelection()?.toString() || ''); }

async function setTestTheme(theme) {
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result.ok, true, 'theme preference should save to the owned profile');
  await waitForRenderer(async expected => {
    const appearance = await window.grokbot.getAppearance();
    return appearance.effective === expected && window.matchMedia('(prefers-color-scheme: dark)').matches === (expected === 'dark');
  }, theme, 'theme ' + theme, 10000);
}

async function screenshot(name) {
  const file = name + '.png';
  await page.screenshot({ path: path.join(evidence, file), animations: 'disabled' });
  report.screenshots.push(file);
  writeReport();
}

async function captureMatrix(locale) {
  for (const theme of ['light', 'dark']) {
    await setTestTheme(theme);
    for (const width of [980, 1280]) {
      await page.setViewportSize({ width, height: width === 980 ? 760 : 840 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const metrics = await page.evaluate(expectedLocale => {
        const collaboration = document.querySelector('.ouw-file-collaboration');
        const sidebar = document.querySelector('#sidebar');
        const content = document.querySelector('.ouw-file-content');
        const viewportWidth = document.documentElement.clientWidth;
        return { locale: document.documentElement.lang, view: document.body.dataset.ouwView, viewportWidth,
          documentScrollWidth: document.documentElement.scrollWidth,
          collaboration: collaboration && { client: collaboration.clientWidth, scroll: collaboration.scrollWidth },
          sidebar: sidebar && { client: sidebar.clientWidth, scroll: sidebar.scrollWidth },
          content: content && { client: content.clientWidth, scroll: content.scrollWidth },
          avatarCount: document.querySelectorAll('.ouw-file-collab-person:not(.is-viewer)').length,
          expanded: document.querySelector('.ouw-file-collab-detail')?.hidden === false,
          expectedLocale };
      }, locale);
      assert.equal(metrics.locale, locale, 'launch language should match screenshot locale');
      assert.equal(metrics.view, 'files');
      assert(metrics.collaboration && metrics.sidebar && metrics.content, 'file preview and collaboration must be rendered');
      assert(metrics.documentScrollWidth <= metrics.viewportWidth + 1, 'document must not overflow horizontally: ' + JSON.stringify(metrics));
      assert(metrics.collaboration.scroll <= metrics.collaboration.client + 1, 'collaboration row must not overflow: ' + JSON.stringify(metrics));
      assert(metrics.sidebar.scroll <= metrics.sidebar.client + 1, 'workspace sidebar must not overflow: ' + JSON.stringify(metrics));
      assert(metrics.avatarCount <= 5, 'at most five BOT avatars should be shown before opening the participant detail');
      assert(metrics.expanded, 'collaboration detail should remain open for visual evidence');
      const file = 'file-collaboration-' + locale + '-' + theme + '-' + width;
      await screenshot(file);
      report.visualVariants.push({ name: file, locale, theme, width, metrics });
    }
  }
}

async function launchSourceApp() {
  app = await _electron.launch({ executablePath: selectedApp ? selectedExecutable : require('electron'),
    args: selectedApp ? [] : [root], cwd: root, env, timeout: 45000 });
  exitPromise = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/i.test(request.url())) report.pageRequests.push(request.url()); });
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setSize(1440, 940); win.show(); });
  await page.locator('#chat-input').waitFor({ state: 'attached' });
  const identity = await app.evaluate(({ app }) => ({ appPath: app.getAppPath(), userData: app.getPath('userData'), packaged: app.isPackaged,
    executable: process.execPath, pid: process.pid }));
  assert.equal(identity.userData, profile, 'Electron must use the isolated profile');
  assert.equal(identity.packaged, Boolean(selectedApp), 'runtime must match explicit source/candidate selection');
  if (selectedApp) assert.equal(fs.realpathSync(identity.executable), fs.realpathSync(selectedExecutable), 'candidate executable must actually run');
  else assert.equal(fs.realpathSync(identity.appPath), fs.realpathSync(root), 'Electron must load the source checkout');
  report.identity = identity;
  report.runtimeInfo = await page.evaluate(() => window.grokbot.info());
  if (!selectedApp) assert.equal(report.runtimeInfo.runtime.build.sourceSha256, sourceStart.sourceSha256,
    'source Electron fingerprint must match the tested checkout');
  if (selectedApp) {
    const asarPath = path.join(selectedApp, 'Contents', 'Resources', 'app.asar');
    if (fs.existsSync(asarPath)) assert.equal(fs.realpathSync(identity.appPath), fs.realpathSync(asarPath),
      'packaged runtime appPath must resolve to this candidate bundle ASAR');
    const asarSha256 = fs.existsSync(asarPath)
      ? await new Promise((resolve, reject) => {
          const hash = crypto.createHash('sha256');
          const stream = fs.createReadStream(asarPath);
          stream.on('data', chunk => hash.update(chunk));
          stream.on('error', reject);
          stream.on('end', () => resolve(hash.digest('hex')));
        }) : null;
    report.packagedCandidate = { selectedApp, executable: identity.executable, runtimeAppPath: identity.appPath,
      runtimeSourceSha256: report.runtimeInfo.runtime?.build?.sourceSha256 || null,
      asarPath: fs.existsSync(asarPath) ? asarPath : null, asarSha256 };
  }
  await app.evaluate(({ dialog, ipcMain, session }, paths) => {
    globalThis.__fileCollabUiBootstrap = { ownedA: paths.a, ownedB: paths.b };
    const originalPicker = dialog.showOpenDialog.bind(dialog);
    globalThis.__fileCollabPickerCalls = [];
    dialog.showOpenDialog = async (...args) => {
      const options = args.find(value => value && typeof value === 'object' && Array.isArray(value.properties));
      if (options && options.properties.includes('openDirectory')) {
        const state = globalThis.__fileCollabUi;
        const chosen = state?.picker?.next;
        if (![paths.a, paths.b].includes(chosen)) throw new Error('Folder picker accepts only the two test-owned directories');
        state.picker.next = null;
        state.picker.calls.push({ title: options.title || '', chosen, at: new Date().toISOString() });
        globalThis.__fileCollabPickerCalls = state.picker.calls;
        return { canceled: false, filePaths: [chosen] };
      }
      return originalPicker(...args);
    };
    const registry = ipcMain._invokeHandlers;
    if (!(registry instanceof Map) || typeof registry.get('unified-workspace:file-participation') !== 'function') {
      throw new Error('Source production file-participation IPC handler is missing');
    }
    globalThis.__fileCollabBlockedRequests = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      globalThis.__fileCollabBlockedRequests.push({ url: details.url, resourceType: details.resourceType });
      if (globalThis.__fileCollabUi) globalThis.__fileCollabUi.blockedRequests = globalThis.__fileCollabBlockedRequests;
      callback({ cancel: true });
    });
    return { appPath: process.resourcesPath, sourceIpcPresent: true, networkBlocked: true };
  }, { a: folderA, b: folderB });
  await installParticipationWrapper();
  return page;
}

async function closeSourceApp() {
  if (!app) return;
  const closing = app;
  const sessionEvidence = await app.evaluate(() => ({
    participationCalls: globalThis.__fileCollabUi?.calls || [],
    pickerCalls: globalThis.__fileCollabUi?.picker?.calls || [],
    blockedRequests: globalThis.__fileCollabUi?.blockedRequests || []
  }));
  report.participationCalls.push(...sessionEvidence.participationCalls);
  report.pickerCalls.push(...sessionEvidence.pickerCalls);
  report.blockedRequests.push(...sessionEvidence.blockedRequests);
  await restoreParticipationWrapper();
  const proof = await gracefulClose(closing, evidence);
  app = null; page = null; wrapperInstalled = false;
  const exit = await Promise.race([exitPromise || Promise.resolve(null), new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  report.exits.push(exit);
  assert(exit && exit.code === 0 && exit.signal === null, 'source Electron must exit normally: ' + JSON.stringify(exit));
  const archive = await waitForProfileArchive({ home: profile, archiveRoot: recovery, timeoutMs: 120000 });
  assert.equal(archive.status, 'complete', 'isolated profile archive must complete after normal exit');
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  assert(marker.lastPostUpgradeArchive, 'profile marker must record completed archive');
  report.archives.push({ ...archive, normalExit: proof?.exitCode === 0 && proof?.signalCode === null,
    markerArchive: marker.lastPostUpgradeArchive });
  writeReport();
}

(async () => {
  try {
    await launchSourceApp();
    const runtimeAppearance = await page.evaluate(() => window.grokbot.getAppearance());
    assert.equal(runtimeAppearance.language, 'en', 'first visual pass uses English');
    const aCreated = await invoke('orgWorkspaceCreate', { name: 'File collaboration owned scope A', leaderBotId: botIds[0], memberBotIds: botIds });
    assert.equal(aCreated.rejected, undefined); assert(aCreated.spaces?.length);
    const spaceA = aCreated.spaces.at(-1);
    const bCreated = await invoke('orgWorkspaceCreate', { name: 'File collaboration owned scope B', leaderBotId: botIds[0], memberBotIds: botIds });
    assert.equal(bCreated.rejected, undefined); assert(bCreated.spaces?.length);
    const spaceB = bCreated.spaces.at(-1);
    spaceNames.set(spaceA.id, spaceA.name); spaceNames.set(spaceB.id, spaceB.name);
    report.spaces = { a: { id: spaceA.id, name: spaceA.name }, b: { id: spaceB.id, name: spaceB.name } };
    await setProjection(spaceA.id, 'passthrough', []);

    await chooseSpace(spaceA.id, true);
    await page.locator('#org-workspaces-bot').selectOption(botIds[0]);
    await page.locator('#org-workspaces-mode-private').click();
    await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
    await setNextPicker(folderA);
    const rootA = await bindOwnedFolder(spaceA.id, folderA, 'space-a');
    await openFile('human-only-empty.txt', '', true);
    await page.locator('[data-file-collab-key="viewer"]').waitFor({ state: 'visible' });
    await waitForCallCount(1, 'unmodified production response for the empty file');
    const emptyProjection = await page.locator('.ouw-file-collaboration').evaluate(node => ({
      botAvatars: node.querySelectorAll('.ouw-file-collab-person:not(.is-viewer)').length,
      viewer: !!node.querySelector('[data-file-collab-key="viewer"]'), status: node.querySelector('.ouw-file-collab-status')?.textContent || ''
    }));
    assert.equal(emptyProjection.botAvatars, 0);
    assert.equal(emptyProjection.viewer, true, 'the local Human viewer is the only participant on the empty file');
    assert.match(emptyProjection.status, /viewing|查看/);
    const emptyCall = (await readParticipationCalls())[0];
    assert.equal(emptyCall.actualOk, true); assert.equal(emptyCall.actualParticipantCount, 0); assert.equal(emptyCall.actualRecordCount, 0);
    assert.equal(emptyCall.projection, 'passthrough', 'empty-file check returns the unmodified production DTO');
    record('empty-file preview renders only the local Human viewer from the unmodified production participation response');

    await chooseSpace(spaceB.id);
    await page.locator('#org-workspaces-bot').selectOption(botIds[0]);
    await page.locator('#org-workspaces-mode-private').click();
    await page.locator('#org-workspaces-composer-input').waitFor({ state: 'visible' });
    await setNextPicker(folderB);
    const rootB = await bindOwnedFolder(spaceB.id, folderB, 'space-b');
    const stateB = await page.evaluate(id => window.grokbot.unifiedWorkspaceState({ spaceId: id, scopeRevision: 1 }), spaceB.id);
    assert.equal(stateB.ok, true);
    const participantFixture = stateB.bots.slice(0, 6).map((item, index) => ({ id: item.id, botId: item.botId, name: bots[index].name }));
    assert.equal(participantFixture.length, 6, 'scope B provides six real scoped BOT refs for DTO-only UI fixtures');
    const taskOwner = stateB.bots.find(item => item.botId === botIds[0]);
    const taskResult = await triggerWorkspaceChange(spaceB.id, 'createTask', { ownerBotRef: { type: 'BotInstanceRef', id: taskOwner.id },
      goal: 'Local Human confirms the selected authorized file as a deliverable', acceptanceCriteria: 'The real local file reference is retained.' });
    const taskId = taskResult.entity.id;
    await setProjection(spaceA.id, 'working', (await page.evaluate(id => window.grokbot.unifiedWorkspaceState({ spaceId: id, scopeRevision: 1 }), spaceA.id)).bots.slice(0, 6)
      .map((item, index) => ({ id: item.id, botId: item.botId, name: bots[index].name })));
    await setProjection(spaceB.id, 'working', participantFixture);

    // Hold a real A response after the service resolves it, switch the actual
    // selected workspace to B, then release the stale response.
    await chooseSpace(spaceA.id);
    await page.locator('#org-workspaces-bot').selectOption(botIds[0]);
    await page.locator('#org-workspaces-mode-private').click();
    const delayedAId = 'scope-a-unique-hit.txt';
    await selectWorkspaceView('files');
    const aInput = page.locator('.ouw-search-input');
    await aInput.fill(delayedAId);
    const aRows = await waitForFiles(delayedAId); assert.equal(aRows.length, 1);
    await page.locator('.ouw-search-result').click();
    await page.locator('.ouw-file-content').filter({ hasText: 'SPACE_A_FILE_BODY_MARKER' }).waitFor({ state: 'visible' });
    const aIdentity = await page.locator('.ouw-file-collaboration').getAttribute('data-file-key');
    assert(aIdentity && aIdentity.includes(spaceA.id), 'file collaboration must be keyed by actual space A identity');
    // Re-arm against the actual file id recovered from the IPC call list.
    const callsAfterAOpen = await waitForCallCount(2, 'real scope A participation');
    const lastARequest = callsAfterAOpen.findLast(call => call.spaceId === spaceA.id);
    assert(lastARequest && lastARequest.rootId === rootA.id);
    // The initial A preview may have already completed. Trigger a real service
    // change to force a fresh request and hold that response across the scope switch.
    const aGate = await armHold(spaceA.id, rootA.id, lastARequest.fileId, 'late scope A participation after selecting workspace B');
    await triggerWorkspaceChange(spaceA.id, 'createProject', { name: 'Scope A response gate trigger' });
    const heldA = await waitForHold(aGate, 'scope A participation response');
    assert.equal(heldA.actualOk, true, 'A gate must hold the real service response');
    await chooseSpace(spaceB.id);
    await page.locator('#org-workspaces-bot').selectOption(botIds[0]);
    await page.locator('#org-workspaces-mode-private').click();
    await openFile('scope-b-unique-hit.txt', 'SPACE_B_FILE_BODY_MARKER', false);
    await page.locator('.ouw-file-collaboration .ouw-file-collab-person:not(.is-viewer)').first().waitFor({ state: 'visible' });
    const bKeyBeforeLate = await page.locator('.ouw-file-collaboration').getAttribute('data-file-key');
    assert(bKeyBeforeLate && bKeyBeforeLate.includes(spaceB.id));
    await releaseHold(aGate);
    await page.waitForTimeout(250);
    const bKeyAfterLate = await page.locator('.ouw-file-collaboration').getAttribute('data-file-key');
    assert.equal(bKeyAfterLate, bKeyBeforeLate, 'late A response must not overwrite current B FileRef collaboration');
    assert.doesNotMatch(await page.locator('.ouw-file-collaboration').innerText(), /Scope A response gate trigger/);
    record('real workspace scope change to B discards a late A participation IPC response');

    await page.setViewportSize({ width: 1280, height: 840 });
    const workingPreviewEvidence = await page.evaluate(() => {
      const collaboration = document.querySelector('.ouw-file-collaboration');
      const detail = collaboration && collaboration.querySelector('.ouw-file-collab-detail');
      const content = document.querySelector('.ouw-file-content');
      const marker = 'SPACE_B_FILE_BODY_MARKER';
      const rect = content && content.getBoundingClientRect();
      const range = document.createRange();
      if (content) {
        const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const index = node.nodeValue.indexOf(marker);
          if (index >= 0) { range.setStart(node, index); range.setEnd(node, index + marker.length); break; }
        }
      }
      const markerRect = range.getBoundingClientRect();
      return { detailCollapsed: !!detail && detail.hidden,
        activeStatus: collaboration && Array.from(collaboration.querySelectorAll('.ouw-file-collab-person-status')).some(node => /Working with context/.test(node.textContent || '')),
        markerText: content && content.textContent.includes(marker),
        markerVisible: markerRect.width > 0 && markerRect.height > 0 && markerRect.top >= 0 && markerRect.bottom <= innerHeight,
        contentRect: rect && { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right } };
    });
    assert.equal(workingPreviewEvidence.detailCollapsed, true, 'preview screenshot must show the compact row with details collapsed');
    assert.equal(workingPreviewEvidence.activeStatus, true, 'the screenshot must include the explicitly UI-fixture working status');
    assert.equal(workingPreviewEvidence.markerText, true);
    assert.equal(workingPreviewEvidence.markerVisible, true, 'the first-line preview marker must be visibly inside the screenshot viewport');
    const previewScreenshot = 'file-collaboration-en-light-1280-preview-visible-working-fixture';
    await screenshot(previewScreenshot);
    report.visualVariants.push({ name: previewScreenshot, locale: 'en', theme: 'light', width: 1280,
      projection: 'UI-only working fixture', detailCollapsed: true, previewMarkerVisible: true, metrics: workingPreviewEvidence });
    writeReport();
    record('collapsed collaboration details expose the file preview while a working BOT UI fixture is visible');

    const botButtons = page.locator('.ouw-file-collab-person:not(.is-viewer)');
    await botButtons.first().waitFor({ state: 'visible' });
    assert.equal(await botButtons.count(), 5, 'only five of six BOT avatars fit in the compact row');
    const moreButton = page.locator('[data-file-collab-key="participants"]');
    await moreButton.waitFor({ state: 'visible' });
    await moreButton.click();
    assert.equal(await page.locator('.ouw-file-collab-detail .ouw-file-collab-record').count(), 6,
      'expanded participant detail must show all six fixture participants');
    await page.locator('[data-file-collab-key="participants"]').click();

    // Exercise keyboard activation, then retain focused/expanded avatar and
    // file text selection through the real Human deliverable write and a
    // held same-file refresh response.
    const firstBot = botButtons.first();
    const firstBotKey = await firstBot.getAttribute('data-file-collab-key');
    await firstBot.focus(); await firstBot.press('Enter');
    assert.equal(await firstBot.getAttribute('aria-expanded'), 'true', 'keyboard activation opens avatar detail');
    assert(await page.locator('.ouw-file-collab-detail').evaluate(node => !node.hidden));
    const adapterBadge = page.locator('.ouw-file-collab-person[data-file-collab-key^="bot:"] .ouw-file-collab-adapter-badge img').first();
    await adapterBadge.waitFor({ state: 'visible' });
    assert.match(await adapterBadge.getAttribute('src'), /codex\.svg$/);
    assert.equal(await page.locator('.ouw-file-collab-executor-logo').count() > 0, true,
      'executor logo is present beside its BOT avatar and in expanded detail');
    const selectionBefore = await selectMarkerText('VISIBLE_SELECTION_MARKER');
    assert.equal(selectionBefore.selected, 'VISIBLE_SELECTION_MARKER', 'test selects file text before refresh');
    const stableContentBefore = await page.locator('.ouw-file-content').evaluate(node => { window.__fileCollabContentNode = node; return node.textContent; });
    await setProjection(spaceB.id, 'history', participantFixture);
    const bSearch = await page.evaluate(({ spaceId, rootId }) => window.grokbot.unifiedWorkspaceSearch({ spaceId, rootIds: [rootId],
      queryId: 'file-collaboration-direct-b-' + Date.now(), scopeRevision: 1, query: 'scope-b-unique-hit.txt', kind: 'name', limit: 10 }),
    { spaceId: spaceB.id, rootId: rootB.id });
    assert.equal(bSearch.ok, true); assert.equal(bSearch.items.length, 1);
    const fileRef = bSearch.items[0].fileRef || bSearch.items[0].ref;
    const callsBeforeHuman = (await readParticipationCalls()).length;
    const bGate = await armHold(spaceB.id, rootB.id, fileRef.fileId || fileRef.id, 'same-file refresh while Human confirmation updates history');
    const humanTask = await page.evaluate(async ({ spaceId, taskId, rootId, fileRef }) => window.grokbot.unifiedWorkspaceCommand({
      spaceId, scopeRevision: 1, operationId: 'file-collaboration-human-confirm-' + Date.now(), action: 'attachArtifact',
      taskId, rootId, fileId: fileRef.fileId || fileRef.id, revision: fileRef.revision, runId: null
    }), { spaceId: spaceB.id, taskId, rootId: rootB.id, fileRef });
    assert.equal(humanTask.ok, true, 'actual service must record the Human deliverable confirmation');
    // attachArtifact emitted the real workspace change; wait for its request
    // to be held, then emit another change while it is still in flight.
    const heldB = await waitForHold(bGate, 'same-file B refresh');
    assert.equal(heldB.actualOk, true);
    await waitForCallCount(callsBeforeHuman + 1, 'same-file Human confirmation response gate');
    const callsBeforeRefresh = (await readParticipationCalls()).length;
    await triggerWorkspaceChange(spaceB.id, 'createProject', { name: 'Force refresh during held same-file response' });
    await releaseHold(bGate);
    const afterRefreshCalls = await waitForCallCount(callsBeforeRefresh + 1, 'forced same-file refresh after held response');
    await waitForRenderer(() => {
      const section = document.querySelector('.ouw-file-collaboration');
      return !!section && !Array.from(section.querySelectorAll('.ouw-file-collab-status')).some(node => /Reading participation|正在读取/.test(node.textContent || '')) &&
        section.querySelector('.ouw-file-collab-person:not(.is-viewer)');
    }, null, 'same-file refresh settles', 20000);
    assert(afterRefreshCalls.filter(call => call.spaceId === spaceB.id && call.fileId === (fileRef.fileId || fileRef.id)).length >= 3,
      'held response plus forced refreshes must invoke production IPC more than once');
    const changedFocus = await page.evaluate(key => ({
      activeKey: document.activeElement?.dataset?.fileCollabKey || '',
      expanded: document.querySelector('[data-file-collab-key="' + key + '"]')?.getAttribute('aria-expanded') || '',
      contentSame: document.querySelector('.ouw-file-content') === window.__fileCollabContentNode,
      selected: window.getSelection()?.toString() || ''
    }), firstBotKey);
    assert.equal(changedFocus.activeKey, firstBotKey, 'focused avatar should survive participation data update');
    assert.equal(changedFocus.expanded, 'true', 'expanded avatar detail should survive changed participation data');
    assert.equal(changedFocus.contentSame, true, 'participation refresh must not replace the file preview node');
    assert.equal(changedFocus.selected, 'VISIBLE_SELECTION_MARKER', 'file text selection should survive participation refresh');
    await waitForRenderer(() => {
      const first = document.querySelector('.ouw-file-collab-person:not(.is-viewer)');
      return !!first && !/Working with context|正在处理/.test(first.getAttribute('aria-label') || '');
    }, null, 'working BOT fixture transitions to history after the same-file refresh', 20000);
    record('real Human deliverable confirmation changes the same-file projection; gated refresh preserves keyboard focus, detail state, preview node, and file text selection');

    await page.locator('[data-file-collab-key="history"]').click();
    await page.locator('.ouw-file-collab-detail').getByText(/Human confirmed this deliverable|用户确认交付文件/).waitFor({ state: 'visible' });
    const humanRecord = await page.locator('.ouw-file-collab-detail').innerText();
    assert.match(humanRecord, /Human confirmed this deliverable|用户确认交付文件/);
    record('actual local Human attachArtifact is shown as deliverable_confirmed in file history');

    // A real workspace event forces the wrapper to return a failure DTO after
    // the service succeeds. Verify BOT state clears without disturbing viewer
    // focus or the selected file text.
    await setProjection(spaceB.id, 'error', participantFixture);
    await page.locator('[data-file-collab-key="viewer"]').focus();
    const failureSelection = await selectMarkerText('VISIBLE_SELECTION_MARKER');
    assert.equal(failureSelection.selected, 'VISIBLE_SELECTION_MARKER');
    const bCallBeforeError = (await readParticipationCalls()).length;
    await triggerWorkspaceChange(spaceB.id, 'createProject', { name: 'Trigger fixture participation failure' });
    await waitForCallCount(bCallBeforeError + 1, 'fixture failure response');
    await page.locator('.ouw-file-collab-status.is-error').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.ouw-file-collab-person:not(.is-viewer)').count(), 0, 'failed read must clear stale BOT participants');
    const failureState = await page.evaluate(() => ({
      focusedViewer: document.activeElement?.dataset?.fileCollabKey === 'viewer',
      selected: window.getSelection()?.toString() || '',
      contentSame: document.querySelector('.ouw-file-content') === window.__fileCollabContentNode,
      error: document.querySelector('.ouw-file-collab-status.is-error')?.textContent || ''
    }));
    assert.equal(failureState.focusedViewer, true, 'viewer focus should remain after failure update');
    assert.equal(failureState.selected, 'VISIBLE_SELECTION_MARKER', 'file text selection should remain after failure update');
    assert.equal(failureState.contentSame, true, 'failure update must not rerender the file preview');
    assert.match(failureState.error, /fixture participation read failed/);
    record('participation failure clears stale BOTs while preserving viewer focus, file selection, and preview node');

    await setProjection(spaceB.id, 'history', participantFixture);
    await triggerWorkspaceChange(spaceB.id, 'createProject', { name: 'Restore fixture projection for visual evidence' });
    await waitForRenderer(() => !!document.querySelector('.ouw-file-collaboration .ouw-file-collab-person:not(.is-viewer)'), null,
      'fixture avatars restored for screenshots', 20000);
    if (await page.locator('[data-file-collab-key="history"]').getAttribute('aria-expanded') !== 'true') {
      await page.locator('[data-file-collab-key="history"]').click();
    }
    await page.locator('.ouw-file-collab-detail').getByText(/Human confirmed this deliverable|用户确认交付文件/).waitFor({ state: 'visible' });
    const detailRecords = await page.locator('.ouw-file-collab-detail .ouw-file-collab-record').count();
    assert(detailRecords >= 7, 'history detail includes six UI-only BOT records and the real Human record');
    await captureMatrix('en');

    const languageResult = await page.evaluate(() => window.grokbot.setLanguage('zh-CN'));
    assert.equal(languageResult.ok, true);
    assert.equal(languageResult.requiresRestart, true, 'language change is applied at normal app restart');
    await closeSourceApp();
    await launchSourceApp();
    const zhAppearance = await page.evaluate(() => window.grokbot.getAppearance());
    assert.equal(zhAppearance.language, 'zh-CN');
    await chooseSpace(spaceB.id, true);
    await page.locator('#org-workspaces-bot').selectOption(botIds[0]);
    await page.locator('#org-workspaces-mode-private').click();
    await setProjection(spaceB.id, 'history', participantFixture);
    await openFile('scope-b-unique-hit.txt', 'SPACE_B_FILE_BODY_MARKER', false);
    await waitForRenderer(() => !!document.querySelector('.ouw-file-collaboration .ouw-file-collab-person:not(.is-viewer)'), null,
      'Chinese participant projection restored after normal restart', 20000);
    await page.locator('[data-file-collab-key="history"]').click();
    await page.locator('.ouw-file-collab-detail').getByText(/用户确认交付文件/).waitFor({ state: 'visible' });
    await captureMatrix('zh-CN');

    assert.deepEqual(report.pageRequests, [], 'renderer must not send HTTP requests');
    if (selectedApp) {
      report.packagedCandidate = { ...report.packagedCandidate, executable: report.identity.executable,
        runtimeAppPath: report.identity.appPath, runtimeSourceSha256: report.runtimeInfo.runtime?.build?.sourceSha256 || null };
    }
    report.sourceFingerprint.end = fingerprint(root).sourceSha256;
    report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
    assert.equal(report.sourceFingerprint.stable, true, 'tested source must remain frozen through evidence capture');
    report.ok = true; report.status = 'passed'; report.finishedAt = new Date().toISOString();
    await closeSourceApp();
    assert.equal(report.pickerCalls.length, 2, 'only the two owned folders should pass through the real native picker');
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(xdgData, { recursive: true, force: true });
    fs.rmSync(xdgConfig, { recursive: true, force: true });
    fs.rmSync(xdgCache, { recursive: true, force: true });
    fs.rmSync(folderA, { recursive: true, force: true });
    fs.rmSync(folderB, { recursive: true, force: true });
    report.profileRemoved = !fs.existsSync(profile);
  } catch (error) {
    report.ok = false; report.status = 'failed';
    report.errors.push({ message: error.message, stack: error.stack });
    if (app) {
      try { await restoreParticipationWrapper(); } catch (restoreError) { report.errors.push({ message: 'handler restore: ' + restoreError.message }); }
      try { await closeSourceApp(); } catch (closeError) { report.errors.push({ message: 'normal close/archive: ' + closeError.message }); }
    }
  } finally {
    try {
      report.sourceFingerprint.end = fingerprint(root).sourceSha256;
      report.sourceFingerprint.stable = report.sourceFingerprint.start === report.sourceFingerprint.end;
    } catch (error) { report.errors.push({ message: 'source fingerprint end: ' + error.message }); }
    report.finishedAt = new Date().toISOString();
    writeReport();
    if (!report.ok) process.exitCode = 1;
  }
})();
