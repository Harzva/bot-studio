#!/usr/bin/env node
'use strict';
const { gracefulClose } = require('./org-chart-fixtures');

// Isolated Codex-history UI acceptance. The two Codex homes, Electron profile,
// and all history rows are owned fixtures under one temporary evidence folder.
// This script never reads or writes the user's Codex homes and sends no model
// requests. Source override support is supplied by the host environment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { fingerprint } = require('../src/build-fingerprint');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const selectedApp = process.env.OPENBOT_CODEX_HISTORY_UI_APP ? path.resolve(process.env.OPENBOT_CODEX_HISTORY_UI_APP) : '';
const canonicalApp = path.resolve(path.join(os.homedir(), 'Applications', 'OpenBot.app'));
if (selectedApp && (selectedApp === canonicalApp || selectedApp.startsWith(canonicalApp + path.sep) ||
    selectedApp === path.join(canonicalApp, 'Contents', 'MacOS', 'OpenBot'))) {
  throw new Error('Refusing to launch the canonical OpenBot.app from this fixture.');
}
const appExecutable = selectedApp && (selectedApp.endsWith('.app') ? path.join(selectedApp, 'Contents', 'MacOS', 'OpenBot') : selectedApp);
const nonce = `${process.pid}-${Date.now()}`;
const evidence = path.resolve(process.env.OPENBOT_CODEX_HISTORY_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-codex-history-ui-')));
if (fs.existsSync(evidence) && fs.readdirSync(evidence).length) throw new Error('Evidence directory must be fresh: ' + evidence);
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
fs.chmodSync(evidence, 0o700);
const profile = path.join(evidence, 'owned-profile');
const recovery = profile + '.unified-recovery';
const homes = [path.join(evidence, 'owned-codex-home-a'), path.join(evidence, 'owned-codex-home-b')];
const fixtureRootPath = path.join('/owned-fixture', ...Array.from({ length: 7 }, (_, index) => `long-folder-segment-${index + 1}`), 'repository');
const reportPath = path.join(evidence, 'unified-workspace-codex-history-ui.json');
const sourceStart = fingerprint(root);
const report = {
  schema: 'openbot.unified-workspace-codex-history-ui/1', ok: false,
  sourceFingerprint: { start: sourceStart.sourceSha256, end: null, stable: null },
  evidence, profile, codexHomes: homes, evidenceType: selectedApp ? 'candidate-app' : 'source-electron', targetApp: selectedApp || null,
  checks: [], pageErrors: [], externalRequests: [], exits: [], archives: [],
  screenshots: [], defaultOptInScreenshot: null,
  startedAt: new Date().toISOString()
};
const writeReport = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
function pass(id, detail) {
  report.checks.push({ id, ok: true, detail });
  console.log('PASS ' + id);
  writeReport();
}

function createCodexHome(home, suffix) {
  // The adapter canonicalizes source homes before validating that rollout
  // files stay inside the selected source. Store fixture paths in that same
  // canonical form (macOS temp paths may otherwise traverse /var -> /private).
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  home = fs.realpathSync(home);
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true, mode: 0o700 });
  const state = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER);
    INSERT INTO projects VALUES('shared-project','Shared fixture project',0);
    INSERT INTO project_roots VALUES('shared-project',0,'${fixtureRootPath.replaceAll("'", "''")}');`);
  const history = new DatabaseSync(path.join(home, 'thread_history_1.sqlite'));
  history.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
  const insertThread = state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const nowSeconds = Math.floor(Date.now() / 1000);
  function addThread(id, title, { projectId = 'shared-project', archived = 0, model = 'fixture-model' } = {}) {
    const rolloutPath = path.join(home, 'sessions', `rollout-${id}.jsonl`);
    const rollout = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n';
    fs.writeFileSync(rolloutPath, rollout, { mode: 0o600 });
    insertThread.run(id, rolloutPath, projectId, title, title, nowSeconds - 100, nowSeconds + 100 - id.length,
      model, 'fixture-provider', fixtureRootPath, 'cli', 'paginated', archived);
    return { id, rolloutPath, rollout };
  }

  const first = addThread(`thread-${suffix}-00`, 'Session 00 · fixture conversation');
  for (let index = 1; index < 31; index += 1) addThread(`thread-${suffix}-${String(index).padStart(2, '0')}`, `Session ${String(index).padStart(2, '0')} · fixture conversation`, { model: index % 2 ? 'fixture-model' : null });
  const archived = addThread(`thread-${suffix}-archived`, 'Archived fixture conversation', { archived: 1 });
  const projectless = addThread(`thread-${suffix}-projectless`, 'Explicitly projectless fixture conversation', { projectId: null });
  const unknown = addThread(`thread-${suffix}-unknown`, 'Unknown membership fixture conversation', { projectId: null });
  const archivedUnassigned = addThread(`thread-${suffix}-archived-unassigned`, 'Archived projectless fixture conversation', { projectId: null, archived: 1 });
  const desktopState = {
    'projectless-thread-ids': [projectless.id, archivedUnassigned.id],
    'irrelevant_secret': 'MUST_NOT_BE_EXPORTED'
  };
  fs.writeFileSync(path.join(home, '.codex-global-state.json'), JSON.stringify(desktopState), { mode: 0o600 });

  history.prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)').run(first.id, Buffer.byteLength(first.rollout), 3);
  const insertItem = history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)');
  insertItem.run(first.id, 'turn-fixture', 'item-user', 1, Date.now(), JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: `Human history fixture ${suffix}. <script>window.__codexFixtureScriptRan=true</script>` }] }), 'userMessage', 1);
  insertItem.run(first.id, 'turn-fixture', 'item-assistant', 2, Date.now() + 1, JSON.stringify({ type: 'agentMessage', text: `Assistant history fixture ${suffix}.` }), 'agentMessage', 2);
  state.close(); history.close();
  return { first, archived, projectless, unknown, archivedUnassigned };
}

fs.mkdirSync(profile, { recursive: false, mode: 0o700 });
const fixtureThreads = homes.map((home, index) => createCodexHome(home, `home${index + 1}`));
const seedBot = {
  id: 'codex-history-fixture-bot', name: 'History fixture BOT', avatar: 'orbit', color: '#075bff',
  model: 'fixture-no-provider', harness: 'legacy', toolsEnabled: false, containerEnabled: false,
  persona: 'Owned Codex history UI fixture', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] }
};
assert.equal(new Store(profile).save({ bots: [seedBot], activeId: seedBot.id, primaryBotId: seedBot.id, configOpen: false, botMode: 'all', view: 'chat' }).ok, true);
fs.writeFileSync(path.join(profile, 'config.json'), '{}\n', { mode: 0o600 });
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'dark', language: 'en' }) + '\n', { mode: 0o600 });

const env = { ...process.env };
const sensitive = /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD|OPENAI|ANTHROPIC|GEMINI|XAI|GROQ|DEEPSEEK|MOONSHOT|KIMI|CLAUDE|MODEL_PROVIDER/i;
for (const key of Object.keys(env)) {
  if (/^(OPENBOT_|GROKBOT_)/.test(key) || sensitive.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME'].includes(key)) delete env[key];
}
Object.assign(env, {
  OPENBOT_USERDATA: profile,
  OPENBOT_CODEX_HISTORY_SOURCES: JSON.stringify(homes),
    OPENBOT_AGENT_HISTORY_SOURCES: JSON.stringify(homes.map(home => ({runtime:'codex',path:home,label:'Codex · '+path.basename(home)})))
});

let app;
let page;
let processExit;
let raceCommandSequence = 0;
let corruptSourceBackup = null;

async function installHistoryProbe() {
  const result = await app.evaluate(({ ipcMain }) => {
    const channel = 'unified-workspace:agent-history';
    const handlers = ipcMain && ipcMain._invokeHandlers;
    const original = handlers && handlers.get(channel);
    if (!handlers || typeof handlers.set !== 'function' || typeof original !== 'function') return { ok: false, error: 'history IPC handler map is unavailable' };
    const probe = { calls: [], holdNextSources: false, held: [] };
    globalThis.__openbotCodexHistoryProbe = probe;
    handlers.set(channel, async function(event, input) {
      const request = input && typeof input === 'object' ? input : {};
      probe.calls.push({ action: String(request.action || ''), spaceId: String(request.spaceId || ''), scopeRevision: String(request.scopeRevision || '') });
      const value = await original.call(this, event, input);
      if (request.action === 'sources' && probe.holdNextSources) {
        probe.holdNextSources = false;
        return await new Promise(resolve => probe.held.push(() => resolve(value)));
      }
      return value;
    });
    return { ok: handlers.get(channel) !== original };
  });
  assert.equal(result.ok, true, 'test must observe the real Codex-history IPC boundary: ' + String(result.error || ''));
}

async function installOptOutRaceProbe() {
  const result = await app.evaluate(({ ipcMain }) => {
    const handlers = ipcMain && ipcMain._invokeHandlers;
    if (!handlers || typeof handlers.get !== 'function' || typeof handlers.set !== 'function') return { ok: false, error: 'invoke handler map is unavailable' };
    const probe = { holdNextState: false, holdNextOptOutSave: false, heldState: [], heldSave: [], calls: [] };
    globalThis.__openbotCodexOptOutRace = probe;
    for (const [channel, kind] of [['unified-workspace:state', 'state'], ['unified-workspace:command', 'save']]) {
      const original = handlers.get(channel);
      if (typeof original !== 'function') return { ok: false, error: 'missing production handler ' + channel };
      handlers.set(channel, async function(event, input) {
        const value = await original.call(this, event, input);
        const request = input && typeof input === 'object' ? input : {};
        probe.calls.push({ kind, action: String(request.action || ''), enabled: request.patch && request.patch.codexHistoryEnabled });
        const stateHit = kind === 'state' && probe.holdNextState && value && value.ok === true &&
          String(value.spaceId) === 'personal' && value.preferences && value.preferences.codexHistoryEnabled === true;
        const saveHit = kind === 'save' && probe.holdNextOptOutSave && request.action === 'savePreferences' &&
          request.patch && request.patch.codexHistoryEnabled === false;
        if (stateHit || saveHit) {
          if (stateHit) probe.holdNextState = false;
          if (saveHit) probe.holdNextOptOutSave = false;
          const entry = { pending: true, actual: { ok: value.ok === true, codexHistoryEnabled: stateHit ? value.preferences.codexHistoryEnabled : request.patch.codexHistoryEnabled }, release: null };
          const list = stateHit ? probe.heldState : probe.heldSave;
          list.push(entry);
          await new Promise(resolve => { entry.release = resolve; });
          entry.pending = false;
        }
        return value;
      });
    }
    return { ok: true };
  });
  assert.equal(result.ok, true, 'test must wrap real state and savePreferences handlers: ' + String(result.error || ''));
}

async function waitForOptOutRaceHeld(kind) {
  const key = kind === 'state' ? 'heldState' : 'heldSave';
  const deadline = Date.now() + 10000;
  while (Date.now() <= deadline) {
    const value = await app.evaluate((_electron, name) => {
      const probe = globalThis.__openbotCodexOptOutRace;
      const entries = probe && probe[name];
      return { actual: Array.isArray(entries) ? entries.find(entry => entry.pending)?.actual || null : null,
        probeKeys: probe && typeof probe === 'object' ? Object.keys(probe) : [], requestedKey: name };
    }, key);
    if (!value.probeKeys.includes(key)) throw new Error('Opt-out race IPC probe lost ' + key + ': ' + JSON.stringify(value));
    if (value.actual) return value.actual;
    await page.waitForTimeout(40);
  }
  throw new Error('Timed out waiting for held real ' + kind + ' response');
}

async function releaseOptOutRace(kind) {
  const key = kind === 'state' ? 'heldState' : 'heldSave';
  await app.evaluate((_electron, name) => {
    const entry = globalThis.__openbotCodexOptOutRace[name].find(item => item.pending);
    if (entry && entry.release) entry.release();
  }, key);
}

async function triggerOptOutRaceStateRefresh(label) {
  const result = await page.evaluate(async input => window.grokbot.unifiedWorkspaceCommand(input), {
    spaceId: 'personal', scopeRevision: 1, action: 'createProject',
    operationId: 'codex-history-opt-out-race-' + process.pid + '-' + (++raceCommandSequence),
    name: 'Codex history opt-out race refresh ' + label
  });
  assert.equal(result.ok, true, 'real workspace command should emit a state refresh event: ' + JSON.stringify(result));
}

async function waitForPagePredicate(predicate, arg, options = {}) {
  const timeout = options.timeout || 10000;
  const interval = options.interval || 50;
  const deadline = Date.now() + timeout;
  while (Date.now() <= deadline) {
    const result = await page.evaluate(predicate, arg);
    if (result) return result;
    if (Date.now() < deadline) await page.waitForTimeout(interval);
  }
  throw new Error(options.message || 'Timed out waiting for page predicate after ' + timeout + ' ms');
}

async function settleFrames() {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function setTestTheme(theme) {
  const result = await page.evaluate(value => window.grokbot.setAppearance(value), theme);
  assert.equal(result.ok, true, 'appearance preference should be saved in the owned profile');
  await waitForPagePredicate(async value => {
    const appearance = await window.grokbot.getAppearance();
    return appearance.effective === value && window.matchMedia('(prefers-color-scheme: dark)').matches === (value === 'dark');
  }, theme, { timeout: 10000 });
}

async function launchOwnedApp() {
  app = await _electron.launch({ executablePath: appExecutable || require('electron'), args: appExecutable ? [] : [root], cwd: root, env, timeout: 45000 });
  processExit = new Promise(resolve => app.process().once('exit', (code, signal) => resolve({ code, signal })));
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  await page.emulateMedia({ colorScheme: null, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
  await installHistoryProbe();
  await installOptOutRaceProbe();
  await page.locator('#chat-input').waitFor();
  await page.waitForFunction(() => !document.querySelector('#set-theme').disabled);
  const identity = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), appPath: app.getAppPath(), pid: process.pid, packaged: app.isPackaged }));
  assert.equal(identity.userData, profile, 'every restart must use the owned isolated profile');
  assert.equal(identity.packaged, !!selectedApp, 'runtime packaging must match the explicit app target');
  if (selectedApp) assert.ok(identity.appPath.startsWith(path.join(selectedApp, 'Contents', 'Resources')), 'candidate package path must stay inside the selected app bundle');
  else assert.equal(identity.appPath, root, 'source run must load this exact workspace');
  report.launches = (report.launches || []).concat(identity);
}

async function closeAndWaitForArchive() {
  if (!app) return;
  const closing = app;
  try {
    const proof = await gracefulClose(closing, evidence, { timeoutMs: 45000 });
    (report.closeProofs ||= []).push(proof);
  } catch (error) {
    if (error.quitProof) (report.closeProofs ||= []).push(error.quitProof);
    throw error;
  }
  const exit = await Promise.race([processExit, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  report.exits.push(exit);
  if (!exit || exit.code !== 0 || exit.signal !== null) throw new Error('Electron did not exit normally: ' + JSON.stringify(exit));
  app = null;
  const archive = await waitForProfileArchive({ home: profile, timeoutMs: 60000 });
  report.archives.push(archive);
  const marker = JSON.parse(fs.readFileSync(path.join(profile, '.unified-workspace-profile.json'), 'utf8'));
  if (!marker.lastPostUpgradeArchive) throw new Error('Post-exit archive was not recorded.');
  report.archivePath = marker.lastPostUpgradeArchive;
}

async function enterProjects() {
  const tab = page.locator('.ouw-switcher-tab[data-ouw-view="projects"]');
  if (await tab.getAttribute('aria-selected') !== 'true') await tab.click();
  await page.waitForFunction(() => document.body.dataset.ouwView === 'projects');
}

async function captureHistoryVisualMatrix(locale) {
  const variants = [];
  for (const theme of ['light', 'dark']) {
    await setTestTheme(theme);
    for (const viewport of [{ width: 980, height: 720 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => {
        const list = document.querySelector('.ouw-sidebar-list');
        if (list) list.scrollTop = list.scrollHeight;
      });
      await settleFrames();
      const visual = await page.evaluate(() => {
        const labels = Array.from(document.querySelectorAll('.ouw-codex-source-group .ouw-codex-source-label'));
        const list = document.querySelector('.ouw-sidebar-list');
        const listRect = list && list.getBoundingClientRect();
        return {
          language: document.documentElement.lang,
          viewport: [innerWidth, innerHeight],
          labels: labels.map(node => {
            const rect = node.getBoundingClientRect();
            return { text: node.textContent, top: rect.top, bottom: rect.bottom, fits: node.scrollWidth <= node.clientWidth + 1, visibleInList: !!listRect && rect.top >= listRect.top && rect.bottom <= listRect.bottom };
          })
        };
      });
      assert.equal(visual.language, locale === 'zh-CN' ? 'zh-CN' : 'en');
      assert.deepEqual(visual.viewport, [viewport.width, viewport.height]);
      assert.equal(visual.labels.length, 2, 'both selected Codex sources should be visible in the navigation');
      assert.equal(new Set(visual.labels.map(item => item.text)).size, 2, 'visible source names must distinguish the two homes');
      assert.ok(visual.labels.every(item => item.fits), 'the distinguishing suffix must fit without CSS truncation');
      assert.ok(visual.labels.every(item => item.visibleInList), 'both source labels should be inside the visible sidebar viewport');
      const screenshot = path.join(evidence, `codex-history-${locale}-${theme}-${viewport.width}.png`);
      await page.screenshot({ path: screenshot, fullPage: false });
      report.screenshots.push(screenshot);
      variants.push({ locale, theme, ...visual, screenshot });
    }
  }
  report.visualVariants = (report.visualVariants || []).concat(variants);
  return variants;
}

async function historyCalls() {
  return app.evaluate(() => globalThis.__openbotCodexHistoryProbe.calls.map(item => ({ ...item })));
}

async function holdNextHistorySources() {
  await app.evaluate(() => { globalThis.__openbotCodexHistoryProbe.holdNextSources = true; });
}

async function releaseHeldHistoryResponses() {
  await app.evaluate(() => {
    const held = globalThis.__openbotCodexHistoryProbe.held.splice(0);
    held.forEach(release => release());
  });
}

async function waitForHistoryCalls(predicate, options = {}) {
  const deadline = Date.now() + (options.timeout || 10000);
  while (Date.now() <= deadline) {
    const calls = await historyCalls();
    if (predicate(calls)) return calls;
    if (Date.now() < deadline) await page.waitForTimeout(options.interval || 50);
  }
  throw new Error(options.message || 'Timed out waiting for Codex-history IPC activity');
}

(async () => {
  try {
    await launchOwnedApp();
    report.identity = await app.evaluate(({ app, BrowserWindow }) => ({
      userData: app.getPath('userData'), appPath: app.getAppPath(), pid: process.pid,
      packaged: app.isPackaged, windowCount: BrowserWindow.getAllWindows().length
    }));
    assert.equal(report.identity.userData, profile, 'Electron must use only the owned profile');
    assert.equal(report.identity.packaged, !!selectedApp, 'packaged/source evidence must match the requested candidate');
    report.runtimeInfo = await page.evaluate(() => window.grokbot.info());
    assert.match(report.runtimeInfo.runtime.build.sourceSha256, /^[a-f0-9]{64}$/, 'runtime should report a concrete source fingerprint');
    if (!selectedApp) assert.equal(report.runtimeInfo.runtime.build.sourceSha256, sourceStart.sourceSha256, 'source renderer must match the source fingerprint at fixture start');
    const expandLegacyHistory = async () => {
      const legacyDisclosure = page.locator('.ouw-legacy-history-section .ouw-disclosure');
      await legacyDisclosure.waitFor();
      if ((await page.locator('.ouw-legacy-history-mount .ouw-codex-history-section').count()) === 0) await legacyDisclosure.click();
    };
    const enterProjectsWithLegacyHistory = async () => {
      await enterProjects();
      await expandLegacyHistory();
    };
    await enterProjectsWithLegacyHistory();
    assert.deepEqual(await historyCalls(), [], 'default projects navigation must make zero Codex-history IPC requests');
    const defaultOptInButton = page.getByRole('button', { name: 'Connect agent histories' });
    await defaultOptInButton.waitFor();
    assert.equal(await page.locator('.ouw-codex-source-group').count(), 0, 'default opt-in view must not expose Codex sources');
    await page.setViewportSize({ width: 1280, height: 800 });
    await settleFrames();
    report.defaultOptInScreenshot = path.join(evidence, 'codex-history-default-opt-in-en.png');
    await page.screenshot({ path: report.defaultOptInScreenshot, fullPage: false });
    report.screenshots.push(report.defaultOptInScreenshot);
    report.defaultOptInState = { historyCallsBeforeOptIn: 0, visibleHistorySources: 0, action: 'Connect agent histories', viewport: [1280, 800] };
    writeReport();
    pass('CH07-history-is-explicit-opt-in', { historyCallsBeforeOptIn: 0, visibleHistorySources: 0,
      defaultAction: 'Connect agent histories', screenshot: report.defaultOptInScreenshot });

    await holdNextHistorySources();
    await page.getByRole('button', { name: 'Connect agent histories' }).click();
    await waitForHistoryCalls(calls => calls.filter(item => item.action === 'sources').length === 1);
    await page.getByRole('button', { name: 'Hide agent histories' }).waitFor();
    await page.getByRole('button', { name: 'Hide agent histories' }).click();
    await page.getByRole('button', { name: 'Connect agent histories' }).waitFor();
    const optedOutState = await page.evaluate(async () => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.preferences?.codexHistoryEnabled === false;
    });
    assert.equal(optedOutState, true, 'hiding history must persist codexHistoryEnabled=false');
    await releaseHeldHistoryResponses();
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.ouw-codex-source-group').count(), 0, 'a delayed history result must not repaint after opt-out');
    assert.equal((await historyCalls()).filter(item => item.action === 'projects').length, 0, 'a stale source result must not start project reads');
    assert.deepEqual((await historyCalls()).map(item => item.action), ['sources'], 'the delayed response is the only request before reopening');

    await page.getByRole('button', { name: 'Connect agent histories' }).click();
    await waitForPagePredicate(() => document.querySelectorAll('.ouw-codex-source-group').length === 2 && document.querySelectorAll('.ouw-codex-project-open').length === 2);
    const sourceReadsBeforeOptOutRace = (await historyCalls()).filter(item => item.action === 'sources').length;
    await app.evaluate(() => {
      globalThis.__openbotCodexOptOutRace.holdNextState = true;
      globalThis.__openbotCodexOptOutRace.holdNextOptOutSave = true;
    });
    await triggerOptOutRaceStateRefresh('before-save-ack');
    const staleState = await waitForOptOutRaceHeld('state');
    assert.equal(staleState.codexHistoryEnabled, true, 'the delayed state response must carry the old opted-in value');
    await page.getByRole('button', { name: 'Hide agent histories' }).click();
    await waitForOptOutRaceHeld('save');
    await releaseOptOutRace('state');
    await page.waitForTimeout(500);
    assert.equal((await historyCalls()).filter(item => item.action === 'sources').length, sourceReadsBeforeOptOutRace,
      'a delayed old opted-in state must not reopen history reads while opt-out persistence is pending');
    await releaseOptOutRace('save');
    await page.getByRole('button', { name: 'Connect agent histories' }).waitFor();
    await page.waitForTimeout(250);
    assert.equal((await historyCalls()).filter(item => item.action === 'sources').length, sourceReadsBeforeOptOutRace,
      'a stale state response must not reopen history reads after the opt-out save finishes');
    const optOutRaceSaved = await page.evaluate(async () => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.preferences?.codexHistoryEnabled === false;
    });
    assert.equal(optOutRaceSaved, true, 'the raced opt-out should persist false');
    pass('CH11-stale-opted-in-state-during-pending-opt-out', { staleStateValue: true, additionalHistoryReads: 0, persistedOptOut: true });
    await page.getByRole('button', { name: 'Connect agent histories' }).click();
    await waitForPagePredicate(() => document.querySelectorAll('.ouw-codex-source-group').length === 2 && document.querySelectorAll('.ouw-codex-project-open').length === 2);
    const sourceReadsBeforeAckFirstRace = (await historyCalls()).filter(item => item.action === 'sources').length;
    await app.evaluate(() => {
      globalThis.__openbotCodexOptOutRace.holdNextState = true;
      globalThis.__openbotCodexOptOutRace.holdNextOptOutSave = true;
    });
    await triggerOptOutRaceStateRefresh('after-save-ack');
    const staleStateAfterAck = await waitForOptOutRaceHeld('state');
    assert.equal(staleStateAfterAck.codexHistoryEnabled, true);
    await page.getByRole('button', { name: 'Hide agent histories' }).click();
    await waitForOptOutRaceHeld('save');
    await releaseOptOutRace('save');
    await page.getByRole('button', { name: 'Connect agent histories' }).waitFor();
    await releaseOptOutRace('state');
    await page.waitForTimeout(500);
    assert.equal((await historyCalls()).filter(item => item.action === 'sources').length, sourceReadsBeforeAckFirstRace,
      'an old opted-in state arriving after the opt-out acknowledgement must be discarded');
    const optOutAfterLateState = await page.evaluate(async () => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.preferences?.codexHistoryEnabled === false;
    });
    assert.equal(optOutAfterLateState, true);
    pass('CH12-stale-opted-in-state-after-opt-out-ack', { staleStateValue: true, additionalHistoryReads: 0, persistedOptOut: true });
    await page.getByRole('button', { name: 'Connect agent histories' }).click();
    await waitForPagePredicate(() => document.querySelectorAll('.ouw-codex-source-group').length === 2 && document.querySelectorAll('.ouw-codex-project-open').length === 2);
    const initialSources = await page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(node => ({
      id: node.dataset.ouwCodexSource,
      label: node.querySelector('.ouw-codex-source-label')?.textContent || '',
      fullLabel: node.querySelector('.ouw-codex-source-label')?.getAttribute('aria-label') || ''
    })));
    assert.equal(new Set(initialSources.map(source => source.id)).size, 2, 'two fixture homes must remain separate source identities');
    assert.equal(new Set(initialSources.map(source => source.label)).size, 2, 'visible compact labels must distinguish the source homes');
    assert.ok(initialSources.every(source => source.fullLabel.includes('owned-codex-home-')), 'accessible labels should retain each complete fixture basename');
    assert.equal(await page.locator('.ouw-codex-project-open').count(), 2, 'same-named native Codex projects from separate homes must not merge');
    assert.equal(await page.locator('.ouw-project-member-avatar,.ouw-project-run-chip').count(), 0, 'Codex source cards must not invent BOT or Run evidence');
    const englishVisualVariants = await captureHistoryVisualMatrix('en');
    pass('CH08-close-pending-reopen-source-labels-and-en-matrix', {
      initialSources,
      staleResponseDidNotRepaint: true,
      EnglishScreenshots: englishVisualVariants.map(item => item.screenshot)
    });

    const chinesePreference = await page.evaluate(() => window.grokbot.setLanguage('zh-CN'));
    assert.equal(chinesePreference.ok, true);
    assert.equal(chinesePreference.requiresRestart, true, 'language selection should apply on restart');
    await closeAndWaitForArchive();
    await launchOwnedApp();
    await enterProjectsWithLegacyHistory();
    await waitForPagePredicate(() => document.querySelectorAll('.ouw-codex-source-group').length === 2 && document.querySelectorAll('.ouw-codex-project-open').length === 2);
    assert.equal(await page.getByRole('button', { name: '关闭智能体历史展示' }).count(), 1, 'saved opt-in should restore history after restart');
    const chineseVisualVariants = await captureHistoryVisualMatrix('zh-CN');
    pass('CH09-enabled-preference-restart-and-zh-matrix', { historyVisibleAfterRestart: true, chineseScreenshots: chineseVisualVariants.map(item => item.screenshot) });

    const englishPreference = await page.evaluate(() => window.grokbot.setLanguage('en'));
    assert.equal(englishPreference.ok, true);
    assert.equal(englishPreference.requiresRestart, true);
    await closeAndWaitForArchive();
    await launchOwnedApp();
    await enterProjectsWithLegacyHistory();
    await waitForPagePredicate(() => document.querySelectorAll('.ouw-codex-source-group').length === 2 && document.querySelectorAll('.ouw-codex-project-open').length === 2);
    const sources = await page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(node => ({
      id: node.dataset.ouwCodexSource,
      label: node.querySelector('.ouw-codex-source-label')?.textContent || '',
      fullLabel: node.querySelector('.ouw-codex-source-label')?.getAttribute('aria-label') || ''
    })));
    assert.equal(new Set(sources.map(source => source.id)).size, 2, 'two fixture homes must remain separate source identities');
    assert.equal(new Set(sources.map(source => source.label)).size, 2, 'shortened source labels must remain distinguishable');
    assert.ok(sources.every(source => source.fullLabel.includes('owned-codex-home-')), 'source accessible names should identify the fixture home');
    assert.equal(await page.locator('.ouw-codex-project-open').count(), 2, 'same-named native Codex projects from separate homes must not merge');
    assert.equal(await page.locator('.ouw-project-member-avatar,.ouw-project-run-chip').count(), 0, 'Codex source cards must not invent BOT or Run evidence');
    pass('CH01-source-separation', { sources, sameNameProjectsRemainSeparate: true, noSyntheticBotOrRunEvidence: true });

    const legacyDraft = 'Unsent legacy composer draft stays untouched';
    await page.locator('#chat-input').fill(legacyDraft);
    await page.locator('#chat-input').evaluate(node => node.setSelectionRange(4, 12));
    const firstProject = page.locator('.ouw-codex-project-open').first();
    await firstProject.click();
    await page.waitForFunction(() => document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length === 30);
    assert.ok((await page.locator('.ouw-page:not([hidden])').textContent()).includes(fixtureRootPath), 'project details should show the full source-only root path');
    assert.match(await page.locator('.ouw-page:not([hidden])').innerText(), /not bound or indexed/i);
    assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-inline-action').filter({ hasText: 'Bind' }).count(), 0, 'source roots must not expose binding controls');
    assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').count(), 30, 'thread pages must be bounded');
    const projectScreenshot = path.join(evidence, 'codex-project-history.png');
    await page.screenshot({ path: projectScreenshot, fullPage: false });
    report.screenshots.push(projectScreenshot);
    const longPathScreenshot = path.join(evidence, 'codex-history-long-root-path.png');
    await page.screenshot({ path: longPathScreenshot, fullPage: false });
    report.screenshots.push(longPathScreenshot);
    await page.getByRole('button', { name: 'Load more sessions' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length === 31);
    const paginationScreenshot = path.join(evidence, 'codex-history-expanded-page.png');
    await page.screenshot({ path: paginationScreenshot, fullPage: false });
    report.screenshots.push(paginationScreenshot);
    const search = page.locator('.ouw-page:not([hidden]) .ouw-codex-search-input');
    await search.fill('Session 00');
    await page.waitForFunction(() => {
      const pageNode = document.querySelector('.ouw-page:not([hidden])');
      return pageNode && pageNode.querySelectorAll('.ouw-codex-thread-row').length === 1 && pageNode.querySelector('.ouw-codex-thread-title')?.textContent.includes('Session 00');
    });
    await search.fill('');
    // Search changes reset pagination so a new query never carries a cursor
    // bound to the previous query. The first page remains bounded at 30.
    await page.waitForFunction(() => document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length === 30);
    await page.getByRole('checkbox', { name: 'Show archived sessions' }).check();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-title')).some(node => node.textContent.includes('Archived fixture conversation')));
    await page.getByRole('checkbox', { name: 'Show archived sessions' }).uncheck();
    await page.waitForFunction(() => document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length === 30);
    const ime = await page.context().newCDPSession(page);
    const searchInput = page.locator('.ouw-page:not([hidden]) .ouw-codex-search-input');
    await searchInput.evaluate(node => { window.__codexHistorySearchNode = node; node.focus(); });
    await ime.send('Input.imeSetComposition', { text: 'Session 02', selectionStart: 10, selectionEnd: 10 });
    await page.waitForFunction(() => {
      const input = document.querySelector('.ouw-page:not([hidden]) .ouw-codex-search-input');
      return input && document.activeElement === input && input.value === 'Session 02';
    });
    assert.equal(await page.evaluate(() => window.__codexHistorySearchNode === document.querySelector('.ouw-page:not([hidden]) .ouw-codex-search-input')), true, 'IME pre-edit must not replace the focused search input');
    assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').count(), 30, 'IME pre-edit must not issue a partial title query');
    await ime.send('Input.insertText', { text: 'Session 02' });
    await page.waitForFunction(() => {
      const pageNode = document.querySelector('.ouw-page:not([hidden])');
      return pageNode && pageNode.querySelectorAll('.ouw-codex-thread-row').length === 1 && pageNode.querySelector('.ouw-codex-thread-title')?.textContent.includes('Session 02');
    });
    await ime.detach();
    await searchInput.fill('');
    await page.waitForFunction(() => document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-thread-row').length === 30);
    pass('CH02-project-browse-search-archive-pagination-ime', { activePageSize: 30, afterCursor: 31, titleQuery: 'Session 00', archivedFilter: true, imePath: 'CDP Input.imeSetComposition + Input.insertText', preeditDidNotQuery: true, rootDisplayOnly: true });

    await page.locator('.ouw-page:not([hidden]) .ouw-codex-thread-row').filter({ hasText: 'Session 00' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.ouw-page:not([hidden]) .ouw-codex-message').length === 2);
    const transcript = await page.locator('.ouw-page:not([hidden])').innerText();
    assert.match(transcript, /Original session ID: thread-home1-00/);
    assert.match(transcript, /Recorded model: fixture-model/);
    assert.match(transcript, /Source history is in sync/);
    assert.match(transcript, /2 messages loaded/);
    assert.match(transcript, /Human history fixture home1/);
    assert.match(transcript, /Assistant history fixture home1/);
    assert.equal(await page.locator('.ouw-composer-host').isHidden(), true, 'history thread page must not expose a composer');
    assert.equal(await page.locator('.ouw-page:not([hidden])').getByRole('button', { name: /send|resume|run/i }).count(), 0, 'history detail must not expose send, resume, or run controls');
    assert.equal(await page.evaluate(() => window.__codexFixtureScriptRan === true), false, 'historical message text must remain inert text');
    const threadScreenshot = path.join(evidence, 'codex-thread-history.png');
    await page.screenshot({ path: threadScreenshot, fullPage: false });
    report.screenshots.push(threadScreenshot);
    pass('CH03-readonly-thread-model-and-raw-messages', { nativeId: 'thread-home1-00', modelEvidence: 'thread-metadata', coverage: 'complete', composerHidden: true, htmlInert: true });

    await page.locator('.ouw-back-button').click();
    await page.waitForFunction(() => document.querySelector('.ouw-page:not([hidden]) .ouw-codex-search-input'));
    await page.locator('.ouw-close-button').click();
    await page.waitForFunction(() => !document.body.classList.contains('ouw-detail-open'));
    assert.equal(await page.locator('#chat-input').inputValue(), legacyDraft, 'closing a history view must leave the original unsent composer untouched');
    assert.deepEqual(await page.locator('#chat-input').evaluate(node => [node.selectionStart, node.selectionEnd]), [4, 12]);
    pass('CH04-return-preserves-unsent-draft', { text: legacyDraft, selection: [4, 12] });

    await page.locator('.ouw-codex-unassigned').first().click();
    await page.waitForFunction(() => {
      const pageNode = document.querySelector('.ouw-page:not([hidden])');
      return pageNode && pageNode.querySelector('.ouw-codex-membership-heading')?.textContent.includes('No project assigned') &&
        Array.from(pageNode.querySelectorAll('.ouw-codex-membership-heading')).some(node => node.textContent.includes('Membership not recorded'));
    });
    pass('CH05-projectless-distinct-from-unknown', { explicitProjectless: 'separate group', unknownMembership: 'separate group' });

    await page.locator('.ouw-close-button').click();
    const secondProject = page.locator('.ouw-codex-project-open').nth(1);
    await secondProject.click();
    await page.waitForFunction(rootPath => document.querySelector('.ouw-page:not([hidden]) .ouw-codex-root-path')?.textContent.includes(rootPath), fixtureRootPath);
    assert.equal(await page.locator('.ouw-page:not([hidden]) .ouw-project-member-avatar,.ouw-page:not([hidden]) .ouw-project-run-chip').count(), 0);
    pass('CH06-same-title-other-home-remains-distinct', { sourceId: sources[1].id, sameNativeProjectName: true, independentPage: true });

    await page.locator('.ouw-close-button').click();
    await page.waitForFunction(() => !document.body.classList.contains('ouw-detail-open'));
    const historyRequestCountBeforeHide = (await historyCalls()).length;
    await page.getByRole('button', { name: 'Hide agent histories' }).click();
    await page.getByRole('button', { name: 'Connect agent histories' }).waitFor();
    assert.equal(await page.locator('.ouw-codex-source-group').count(), 0, 'opting out should immediately remove historical sources from view');
    assert.equal((await historyCalls()).length, historyRequestCountBeforeHide, 'opting out should not issue more history reads');
    await closeAndWaitForArchive();
    await launchOwnedApp();
    await enterProjects();
    await page.getByRole('button', { name: 'Connect agent histories' }).waitFor();
    assert.deepEqual(await historyCalls(), [], 'saved opt-out must survive restart without discovering or reading history');
    const finalPreference = await page.evaluate(async () => {
      const state = await window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 1 });
      return state.preferences?.codexHistoryEnabled === false;
    });
    assert.equal(finalPreference, true);
    pass('CH10-opt-out-restart-has-no-history-reads', { persistedOptOut: true, historyCallsAfterRestart: 0, visibleHistorySources: 0 });

    // Damage one owned fixture only, then exercise discovery through the real
    // source-refresh control and restore the exact original bytes afterward.
    await page.getByRole('button', { name: 'Connect agent histories' }).click();
    await waitForPagePredicate(() => document.querySelectorAll('.ouw-codex-source-group').length === 2 && document.querySelectorAll('.ouw-codex-project-open').length === 2);
    const damagedHomeSource = sources.find(source => source.fullLabel.includes('owned-codex-home-a'));
    assert(damagedHomeSource, 'the first owned Codex home should remain identifiable by its accessible source label');
    const damagedStatePath = path.join(homes[0], 'state_5.sqlite');
    const otherStatePath = path.join(homes[1], 'state_5.sqlite');
    const originalDamagedState = fs.readFileSync(damagedStatePath);
    const untouchedOtherState = fs.readFileSync(otherStatePath);
    corruptSourceBackup = { path: damagedStatePath, bytes: originalDamagedState };
    fs.writeFileSync(damagedStatePath, Buffer.from('owned corrupted SQLite fixture; not a database\n'), { mode: 0o600 });
    await page.getByRole('button', { name: 'Refresh sources' }).click();
    try {
      await waitForPagePredicate(sourceId => {
        const groups = Array.from(document.querySelectorAll('.ouw-codex-source-group'));
        const damaged = groups.find(node => node.dataset.ouwCodexSource === sourceId);
        const healthy = groups.find(node => node.dataset.ouwCodexSource !== sourceId);
        const message = damaged?.querySelector('.ouw-subtle-empty')?.textContent || '';
        return groups.length === 2 && damaged?.querySelector('.ouw-codex-status')?.textContent === 'History data is damaged' &&
          /cannot be read/i.test(message) && /original data was not modified/i.test(message) && /repair the source, then refresh/i.test(message) &&
          healthy?.querySelector('.ouw-codex-status')?.textContent === 'Available' && healthy.querySelectorAll('.ouw-codex-project-open').length === 1;
      }, damagedHomeSource.id, { timeout: 15000 });
    } catch (error) {
      const diagnostics = {
        groups: await page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(node => ({
          id: node.dataset.ouwCodexSource,
          status: node.querySelector('.ouw-codex-status')?.textContent || '',
          message: node.querySelector('.ouw-subtle-empty')?.textContent || '',
          projectCount: node.querySelectorAll('.ouw-codex-project-open').length,
          text: node.innerText
        }))),
        sectionText: await page.locator('.ouw-codex-history-section').innerText().catch(() => ''),
        historyCalls: await historyCalls(),
        directSources: await page.evaluate(async () => window.grokbot.unifiedWorkspaceCodexHistory({
          spaceId: 'personal', scopeRevision: 1, action: 'sources'
        }))
      };
      throw new Error(error.message + '; corrupt refresh diagnostics: ' + JSON.stringify(diagnostics));
    }
    const corruptSourceStates = await page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(node => ({
      id: node.dataset.ouwCodexSource,
      label: node.querySelector('.ouw-codex-source-label')?.textContent || '',
      status: node.querySelector('.ouw-codex-status')?.textContent || '',
      message: node.querySelector('.ouw-subtle-empty')?.textContent || '',
      projectCount: node.querySelectorAll('.ouw-codex-project-open').length
    })));
    const damagedState = corruptSourceStates.find(source => source.id === damagedHomeSource.id);
    const healthyState = corruptSourceStates.find(source => source.id !== damagedHomeSource.id);
    assert.equal(damagedState.status, 'History data is damaged', 'corrupt SQLite status should be distinct from unsupported and unavailable: ' + JSON.stringify(corruptSourceStates));
    assert.match(damagedState.message, /cannot be read/i);
    assert.match(damagedState.message, /original data was not modified/i);
    assert.match(damagedState.message, /repair the source, then refresh/i);
    assert(healthyState && healthyState.status === 'Available' && healthyState.projectCount === 1,
      'the other owned history source must remain available and readable');
    await page.locator('.ouw-sidebar-list').evaluate(node => { node.scrollTop = node.scrollHeight; });
    await settleFrames();
    report.corruptSourceScreenshot = path.join(evidence, 'codex-history-corrupt-source.png');
    await page.screenshot({ path: report.corruptSourceScreenshot, fullPage: false });
    report.screenshots.push(report.corruptSourceScreenshot);

    fs.writeFileSync(damagedStatePath, originalDamagedState, { mode: 0o600 });
    await page.getByRole('button', { name: 'Refresh sources' }).click();
    try {
      await waitForPagePredicate(() => {
        const groups = Array.from(document.querySelectorAll('.ouw-codex-source-group'));
        return groups.length === 2 && groups.every(node => node.querySelector('.ouw-codex-status')?.textContent === 'Available' &&
          node.querySelectorAll('.ouw-codex-project-open').length === 1);
      }, null, { timeout: 15000 });
    } catch (error) {
      const diagnostics = await page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(node => ({
        id: node.dataset.ouwCodexSource, status: node.querySelector('.ouw-codex-status')?.textContent || '',
        message: node.querySelector('.ouw-subtle-empty')?.textContent || '', projectCount: node.querySelectorAll('.ouw-codex-project-open').length,
        text: node.innerText
      })));
      throw new Error(error.message + '; restored refresh diagnostics: ' + JSON.stringify(diagnostics));
    }
    assert.deepEqual(fs.readFileSync(damagedStatePath), originalDamagedState, 'the damaged fixture must be restored byte-for-byte before it is read again');
    assert.deepEqual(fs.readFileSync(otherStatePath), untouchedOtherState, 'the second owned history source must remain byte-for-byte unchanged');
    const recoveredSourceStates = await page.locator('.ouw-codex-source-group').evaluateAll(nodes => nodes.map(node => ({
      id: node.dataset.ouwCodexSource,
      status: node.querySelector('.ouw-codex-status')?.textContent || '',
      projectCount: node.querySelectorAll('.ouw-codex-project-open').length
    })));
    assert.equal(recoveredSourceStates.length, 2);
    assert(recoveredSourceStates.every(source => source.status === 'Available' && source.projectCount === 1),
      'both fixture sources should be readable again after restoring the original database');
    corruptSourceBackup = null;
    await page.locator('.ouw-sidebar-list').evaluate(node => { node.scrollTop = node.scrollHeight; });
    await settleFrames();
    report.recoveredSourceScreenshot = path.join(evidence, 'codex-history-recovered-source.png');
    await page.screenshot({ path: report.recoveredSourceScreenshot, fullPage: false });
    report.screenshots.push(report.recoveredSourceScreenshot);
    pass('CH13-corrupt-source-refresh-repair', {
      damagedSourceId: damagedHomeSource.id, damagedStatus: damagedState.status,
      healthySourceStatus: healthyState.status, restoredStatus: 'Available',
      corruptScreenshot: report.corruptSourceScreenshot, recoveredScreenshot: report.recoveredSourceScreenshot,
      modifiedSource: 'owned-codex-home-a/state_5.sqlite only', otherHomeUnchanged: true,
      originalDatabaseRestoredByteForByte: true
    });

    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.externalRequests, [], 'history fixture must not contact external services');
    assert.ok(!JSON.stringify(report).includes('MUST_NOT_BE_EXPORTED'), 'unrelated global-state fields must not enter the report');
    const sourceEnd = fingerprint(root);
    report.sourceFingerprint.end = sourceEnd.sourceSha256;
    report.sourceFingerprint.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    assert.equal(sourceEnd.sourceSha256, sourceStart.sourceSha256, 'source files must remain unchanged during the fixture run');
    report.ok = true;
  } catch (error) {
    report.error = error.stack || error.message || String(error);
    report.failedAt = new Date().toISOString();
    process.exitCode = 1;
    if (page) {
      try { report.failureScreenshot = path.join(evidence, 'failure.png'); await page.screenshot({ path: report.failureScreenshot }); } catch (_) {}
    }
  } finally {
    if (corruptSourceBackup) {
      try {
        fs.writeFileSync(corruptSourceBackup.path, corruptSourceBackup.bytes, { mode: 0o600 });
        report.corruptFixtureRestoredInFinally = true;
        corruptSourceBackup = null;
      } catch (error) {
        report.corruptFixtureRestoreError = error.stack || error.message || String(error);
        process.exitCode = 1;
      }
    }
    if (!report.sourceFingerprint.end) {
      const sourceEnd = fingerprint(root);
      report.sourceFingerprint.end = sourceEnd.sourceSha256;
      report.sourceFingerprint.stable = sourceEnd.sourceSha256 === sourceStart.sourceSha256;
    }
    if (app) {
      try { await releaseOptOutRace('state'); await releaseOptOutRace('save'); } catch (_) {}
      try { await closeAndWaitForArchive(); report.appClosed = true; }
      catch (error) { report.closeError = error.stack || error.message || String(error); process.exitCode = 1; }
    }
    if (report.ok && report.appClosed && report.exits.every(exit => exit && exit.code === 0 && exit.signal === null)) {
      fs.rmSync(profile, { recursive: true, force: true });
      fs.rmSync(recovery, { recursive: true, force: true });
      homes.forEach(home => fs.rmSync(home, { recursive: true, force: true }));
      report.fixtureCleanup = { profileRemoved: !fs.existsSync(profile), recoveryRemoved: !fs.existsSync(recovery), codexHomesRemoved: homes.every(home => !fs.existsSync(home)) };
    } else {
      report.preservedDiagnostics = { profile, recovery, homes };
    }
    writeReport();
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks, error: report.error || report.closeError || null, evidence }, null, 2));
  }
})();
