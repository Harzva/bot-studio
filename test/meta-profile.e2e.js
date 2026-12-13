#!/usr/bin/env node
'use strict';

// Actual isolated Electron/settings/preload/filesystem migration. Native dialog
// answers and one queued TaskBoard row are explicitly automated test fixtures.
// No browser, model request, channel connection or real user home is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { _electron } = require('playwright-core');
const { appAction } = require('./ui-helpers');
const { fingerprint } = require('../src/build-fingerprint');
const root = path.resolve(__dirname, '..');
const selected = process.env.OPENBOT_E2E_APP && path.resolve(process.env.OPENBOT_E2E_APP);
const executable = selected && (selected.endsWith('.app') ? path.join(selected, 'Contents/MacOS/OpenBot') : selected);
const output = path.resolve(process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meta-profile-evidence-')));
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-meta-profile-owned-'));
const sourceHome = path.join(owned, 'source'), targetHome = path.join(owned, 'target');
const ids = { brain: 'migration_brain', worker: 'migration_worker', orphan: 'migration_orphan', local: 'local_worker' };
const checks = [], screenshots = [], identities = [], dialogs = [], errors = [], expectedBlockedErrors = [], networkRequests = [], processLogs = [], teardown = [];
const privateText = { sourceKey: 'OWNED_PRIVATE_SOURCE_API', targetKey: 'OWNED_PRIVATE_TARGET_API',
  sourceMemory: 'OWNED_PRIVATE_SOURCE_MEMORY', sourceHistory: 'OWNED_PRIVATE_SOURCE_HISTORY',
  sourceFile: 'OWNED_PRIVATE_SOURCE_FILE', sourceSecret: 'OWNED_PRIVATE_SOURCE_CHANNEL',
  targetMemory: 'OWNED_PRIVATE_TARGET_MEMORY', targetHistory: 'OWNED_PRIVATE_TARGET_HISTORY',
  targetFile: 'OWNED_PRIVATE_TARGET_FILE', targetSecret: 'OWNED_PRIVATE_TARGET_CHANNEL',
  targetLegacy: 'OWNED_PRIVATE_TARGET_LEGACY' };
let app, page, failure, exportPath, uncheckedReport, finalSnapshot, expectedPrimary, recoveryBlocking = false;
fs.mkdirSync(output, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); };
const record = (name, detail) => { checks.push({ name, ok: true, ...(detail ? { detail } : {}) }); console.log('PASS ' + name); };
async function until(fn, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await sleep(50); }
  throw new Error('Timeout: ' + label);
}
function fixtureBot(id, name, extra = {}) {
  return { id, name, title: '迁移验收', section: '研究组', color: '#5b8cff', avatar: 'orbit',
    persona: '只用于配置迁移验收。', model: 'owned-migration-model', providerId: 'migration_api', harness: 'legacy',
    temperature: 0.4, agent: null, toolsEnabled: false, containerEnabled: false, permissionRevision: 7,
    skills: [{ id: 'research', name: '调研', desc: '引用证据' }], channels: { telegram: { connected: false } },
    messages: [], files: [], memory: { profile: '', journal: [] }, summary: null,
    executionLocation: 'local', createdAt: 100, ...extra };
}
function state(bots, extra = {}) {
  return { version: 6, bots, activeId: bots[0].id, primaryBotId: bots[0].id, orgMinimal: false,
    showProgress: true, showToolDetails: false, showBotInteractions: true, chatHistorySide: 'left',
    companionMode: 'natural', configOpen: false, view: 'chat', boardLayout: 'grid',
    shared: { skills: [{ id: 'shared_research', name: '共享调研', desc: '整理结果' }], files: [] }, ...extra };
}
function seed() {
  const source = state([
    fixtureBot(ids.brain, '迁移主脑', { persona: '我是源实例主脑，负责拆解与汇总。',
      messages: [{ role: 'user', text: privateText.sourceHistory, ts: 100 }, { role: 'bot', text: '这条源记录应原样保留。', ts: 101 }],
      memory: { profile: privateText.sourceMemory, journal: [{ text: 'OWNED_PRIVATE_SOURCE_JOURNAL', ts: 99 }] },
      summary: { text: 'OWNED_PRIVATE_SOURCE_SUMMARY', upTo: 1 },
      files: [{ id: 'source_file', name: 'source-private.txt', size: privateText.sourceFile.length, ts: 102 }],
      channels: { telegram: { connected: false, token: privateText.sourceSecret }, weixin: { connected: false, session: 'OWNED_PRIVATE_WECHAT_SESSION' } } }),
    fixtureBot(ids.worker, '调研伙伴', { providerId: '', toolsEnabled: true, containerEnabled: true,
      executionLocation: 'node', nodeHostId: 'source_cloud_node',
      originHost: { hostId: 'reported_windows', name: '已报告 Windows 电脑', platform: 'win32', token: 'OWNED_PRIVATE_HOST_TOKEN' } }),
    fixtureBot(ids.orphan, '编码伙伴', { harness: 'future-harness', agent: { id: 'codex', name: 'Codex', transport: 'cli', model: 'owned-cli-model', command: 'OWNED_PRIVATE_COMMAND', installed: true } })
  ], { showProgress: false, showToolDetails: true, showBotInteractions: false, chatHistorySide: 'right', companionMode: 'quiet',
    boardDrafts: { [ids.brain]: 'OWNED_PRIVATE_BOARD_DRAFT' }, shared: { skills: [{ id: 'shared_research', name: '共享调研', desc: '整理结果' }], files: [{ name: 'OWNED_PRIVATE_SHARED_FILE' }] } });
  const target = state([
    fixtureBot(ids.brain, '本机主脑', { providerId: '', messages: [{ role: 'user', text: privateText.targetHistory, ts: 90 }],
      memory: { profile: privateText.targetMemory, journal: [{ text: 'OWNED_PRIVATE_TARGET_JOURNAL', ts: 89 }] },
      summary: { text: 'OWNED_PRIVATE_TARGET_SUMMARY', upTo: 1 },
      files: [{ id: 'target_file', name: 'target-private.txt', size: privateText.targetFile.length, ts: 91 }] }),
    fixtureBot(ids.local, '本机伙伴', { toolsEnabled: true, containerEnabled: false })
  ], { shared: { skills: [{ id: 'shared_research', name: '本机共享技能', desc: '保留' }], files: [{ id: 'local_shared', name: 'local-shared.txt', content: 'OWNED_PRIVATE_TARGET_SHARED' }] } });
  write(path.join(sourceHome, 'bots.json'), source);
  write(path.join(sourceHome, 'config.json'), { activeProfileId: 'migration_api', apiKey: 'OWNED_PRIVATE_SOURCE_LEGACY',
    profiles: [{ id: 'migration_api', name: '源模型', baseUrl: 'https://owned-model.invalid/v1', model: 'source-api-model', apiKey: privateText.sourceKey },
      { id: 'unused_profile', name: '备用模型', baseUrl: 'https://owned-unused.invalid/v1', model: 'unused-model', apiKey: 'OWNED_PRIVATE_UNUSED_API' }] });
  write(path.join(sourceHome, 'secrets.json'), { unrelated_source: { telegram: privateText.sourceSecret } });
  write(path.join(targetHome, 'bots.json'), target);
  write(path.join(targetHome, 'config.json'), { activeProfileId: '', apiKey: privateText.targetLegacy, baseUrl: 'https://owned-legacy.invalid/v1',
    profiles: [{ id: 'migration_api', name: '本机模型', baseUrl: 'https://owned-model.invalid/v1', model: 'target-api-model', apiKey: privateText.targetKey }] });
  write(path.join(targetHome, 'secrets.json'), { [ids.orphan]: { telegram: privateText.targetSecret } });
  for (const [home, id, name, text] of [[sourceHome, ids.brain, 'source-private.txt', privateText.sourceFile],
    [targetHome, ids.brain, 'target-private.txt', privateText.targetFile],
    [targetHome, ids.worker, 'orphan-private.txt', 'OWNED_PRIVATE_ORPHAN_FILE']]) {
    const file = path.join(home, 'spaces', id, 'files', name); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, text, { mode: 0o600 });
  }
}
const current = () => page.evaluate(() => window.grokbot.loadState());
function protectedBytes(home) {
  return Object.fromEntries(['bots.json', 'config.json', 'secrets.json'].map(name => [name, digest(fs.readFileSync(path.join(home, name)))]));
}
async function settle() { await sleep(850); }
async function capture(name) {
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(output, name + '.png') }); screenshots.push(name + '.png');
}
async function settingsData() {
  if (!await page.locator('#set-tab-data').isVisible()) await appAction(page, '#btn-settings');
  await page.locator('#set-tab-data').click(); await page.locator('#set-fleet-export').waitFor({ state: 'visible' });
}
async function close() {
  if (!app) return;
  const closing = app, child = closing.process();
  // Restore only this test's injected native-answer/busy fixtures before normal
  // product cleanup; pending migration confirmation must cancel rather than commit.
  await closing.evaluate(() => {
    if (global.__metaE2E?.pending) { global.__metaE2E.pending({ response: 0, checkboxChecked: true }); global.__metaE2E.pending = null; }
    if (global.__metaE2E?.restoreBusy) global.__metaE2E.restoreBusy();
  }).catch(() => {});
  app = null; page = null;
  const startedAt = Date.now();
  const lifecycleFile = path.join(output, 'quit-' + child.pid + '.jsonl');
  const entry = { pid: child.pid, graceful: false, method: 'scheduled-app-quit-and-detached-test-debuggers',
    lifecycleFile: path.basename(lifecycleFile), processSignalSent: false };
  teardown.push(entry);
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let timer;
  try {
    // Playwright 1.62.1 waits for its Runtime.evaluate(app.quit()) reply before
    // closing the Node debugger and leaves Chromium's debugger attached. With
    // Electron 44 the App can emit quit yet the owned process stays alive at
    // "Debugger ending". After ACK, detach the test Node client, close its
    // inspector server from the scheduled callback, and request normal quit.
    // Detach Chromium only after the real quit event. Never signal/app.exit.
    // This private compatibility seam is deliberately pinned and shape-checked.
    const playwrightVersion = require('playwright-core/package.json').version;
    const implementation = closing._connection?.toImpl?.(closing);
    const nodeSocket = implementation?._nodeConnection?._transport?._ws;
    const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
    if (playwrightVersion !== '1.62.1' || typeof nodeSocket?.terminate !== 'function' || typeof browserSocket?.terminate !== 'function') {
      throw new Error('Playwright teardown transport changed; review the pinned Electron debugger detach adapter');
    }
    entry.playwrightVersion = playwrightVersion;
    entry.quitRequest = await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs');
      const inspector = process.getBuiltinModule('node:inspector');
      const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, at: Date.now(), ...(code == null ? {} : { code }) }) + '\n');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
      setTimeout(() => {
        // Closing inspector with its own live client can block. The parent
        // detaches that client after this evaluation's ACK and before this timer.
        record('node-inspector-server-close-start');
        inspector.close();
        if (inspector.url() !== undefined) throw new Error('Owned inspector server did not close');
        record('node-inspector-server-closed');
        record('scheduled-app-quit'); app.quit();
      }, 500);
      return { scheduled: true, delayMs: 500, closesTestInspectorServer: true };
    }, lifecycleFile);
    assert.equal(entry.quitRequest.scheduled, true);
    nodeSocket.terminate();
    entry.testDebuggerSocketsDetached = ['node'];
    // Chromium must stay attached until the normal product quit event: dropping
    // both sockets before before-quit runs can race Electron's own teardown.
    // The file is written by the actual App lifecycle, not a fabricated flag.
    await until(() => {
      if (!fs.existsSync(lifecycleFile)) return false;
      return fs.readFileSync(lifecycleFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(event => event.event === 'quit');
    }, 'normal App quit before Chromium debugger detach', 45000);
    entry.appQuitObservedBeforeChromiumDetach = true;
    browserSocket.terminate();
    entry.testDebuggerSocketsDetached.push('chromium');
    const outcome = await Promise.race([exited, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 45000); timer.unref();
    })]).finally(() => clearTimeout(timer));
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    if (!outcome) throw new Error('Owned isolated Electron failed graceful shutdown after debugger detach');
    assert.equal(outcome.code, 0, 'owned App must actually exit successfully');
    assert.equal(outcome.signal, null, 'owned App exit must not be caused by a process signal');
    assert(entry.lifecycle.some(event => event.event === 'node-inspector-server-closed'), 'the owned Node inspector server must be closed before quit');
    assert(entry.lifecycle.some(event => event.event === 'before-quit'), 'normal product before-quit cleanup must run');
    assert(entry.lifecycle.some(event => event.event === 'will-quit'), 'normal product cleanup must reach will-quit');
    assert(entry.lifecycle.some(event => event.event === 'quit'), 'normal product cleanup must reach quit');
    // Process exit is already proved. Public cleanup now only releases the
    // collocated Playwright context; it cannot be mistaken for exit evidence.
    await closing.close();
    entry.playwrightContextClosedAfterExit = true;
    entry.graceful = true;
  } catch (error) {
    entry.error = error.message;
    entry.exitCode = child.exitCode; entry.signalCode = child.signalCode;
    entry.durationMs = Date.now() - startedAt;
    entry.lifecycle = fs.existsSync(lifecycleFile) ? fs.readFileSync(lifecycleFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    // Failure cleanup is limited to this launch's owned fixture process. It is
    // always recorded as failed, never converted to a successful graceful quit.
    if (child.exitCode === null && child.signalCode === null) {
      entry.forcedFailureCleanup = true; entry.processSignalSent = true; child.kill('SIGKILL');
      await exited;
      entry.failureCleanupExitCode = child.exitCode; entry.failureCleanupSignalCode = child.signalCode;
    }
    throw error;
  }
}
async function launch(home, label) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD/.test(key) || ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key];
  env.OPENBOT_USERDATA = home;
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 35000 });
  app.process().stdout?.on('data', bytes => processLogs.push({ label, stream: 'stdout', text: bytes.toString() }));
  app.process().stderr?.on('data', bytes => processLogs.push({ label, stream: 'stderr', text: bytes.toString() }));
  page = await app.firstWindow(); page.setDefaultTimeout(8000);
  page.on('pageerror', error => {
    const entry = { label, message: error.message, source: 'renderer-pageerror' };
    if (recoveryBlocking && /Error invoking remote method '(?:state:save|config:profile-upsert|llm:chat|screen:open)'[\s\S]*配置恢复尚未完成/.test(error.message)) expectedBlockedErrors.push(entry);
    else errors.push(entry);
  });
  page.on('request', request => { if (/^https?:/.test(request.url())) networkRequests.push({ label, url: request.url() }); });
  await page.locator('#chat-input').waitFor();
  await (await app.browserWindow(page)).evaluate(win => win.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light' });
  const identity = await app.evaluate(({ app, BrowserWindow, dialog, shell, session }) => {
    global.__metaE2E = { dialogs: [], openFiles: [], revealed: [], nativeAnswer: { response: 0, checkboxChecked: true }, networkRequests: [] };
    shell.showItemInFolder = file => global.__metaE2E.revealed.push(file);
    dialog.showOpenDialog = async (_window, options) => {
      global.__metaE2E.openFiles.push(options);
      return { canceled: !global.__metaE2E.file, filePaths: global.__metaE2E.file ? [global.__metaE2E.file] : [] };
    };
    dialog.showMessageBox = async (_window, options) => {
      global.__metaE2E.dialogs.push(options);
      if (global.__metaE2E.hold) return new Promise(resolve => { global.__metaE2E.pending = resolve; });
      return global.__metaE2E.nativeAnswer;
    };
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
      global.__metaE2E.networkRequests.push(details.url); done({ cancel: true });
    });
    return { version: app.getVersion(), packaged: app.isPackaged, executable: process.execPath,
      appPath: app.getAppPath(), userData: app.getPath('userData'), windowCount: BrowserWindow.getAllWindows().length };
  });
  const info = await page.evaluate(() => window.grokbot.info()); identity.sourceSha256 = info.runtime.build.sourceSha256; identity.label = label;
  assert.equal(identity.userData, home); assert.equal(identity.packaged, Boolean(executable)); assert.equal(identity.windowCount, 1);
  if (executable) {
    assert.equal(identity.version, read(path.join(root, 'package.json')).version);
    assert.equal(identity.sourceSha256, fingerprint().sourceSha256, 'actual packaged source fingerprint must match this checkout');
  }
  identities.push(identity); await settle();
}
async function native(options = {}) {
  await app.evaluate((_electron, value) => {
    global.__metaE2E.hold = value.hold === true;
    global.__metaE2E.nativeAnswer = { response: value.response === undefined ? 1 : value.response,
      checkboxChecked: value.checkboxChecked === undefined ? true : value.checkboxChecked };
    global.__metaE2E.file = value.file || null;
  }, options);
}
async function importPath() { return page.evaluate(file => window.grokbot.importMetaProfile({ path: file }), exportPath); }
async function dialogCount() { return app.evaluate(() => global.__metaE2E.dialogs.length); }
async function heldImport() {
  await native({ hold: true }); const count = await dialogCount();
  await page.evaluate(file => { window.__metaImportPending = window.grokbot.importMetaProfile({ path: file }); }, exportPath);
  await until(async () => await dialogCount() === count + 1, 'native confirmation is pending');
}
async function releaseNative() {
  await app.evaluate(() => { global.__metaE2E.hold = false; const resolve = global.__metaE2E.pending;
    global.__metaE2E.pending = null; resolve({ response: 1, checkboxChecked: true }); });
  return page.evaluate(() => window.__metaImportPending);
}
async function captureDialogs(label) {
  const captured = await app.evaluate(() => ({ dialogs: global.__metaE2E.dialogs, openFiles: global.__metaE2E.openFiles,
    revealed: global.__metaE2E.revealed, networkRequests: global.__metaE2E.networkRequests }));
  dialogs.push({ label, ...captured });
  assert.deepEqual(captured.networkRequests, []);
}
function assertImportedPrivateEmpty(bot) {
  assert.deepEqual(bot.messages, []); assert.deepEqual(bot.files, []);
  assert.deepEqual(bot.memory, { profile: '', journal: [] }); assert.equal(bot.summary, null);
  assert.equal(bot.permissionRevision, 0); assert.equal(bot.executionLocation, 'local'); assert.equal(bot.nodeHostId, '');
  assert(Object.values(bot.channels).every(channel => channel.connected === false && !channel.token && !channel.session));
  assert.equal(bot.bindingHint, undefined);
}

(async () => {
  seed(); await launch(sourceHome, 'source');
  const initial = await current(); const initialConfig = fs.readFileSync(path.join(sourceHome, 'config.json'));
  await settingsData();
  const scopedExport = await page.evaluate(() => typeof window.grokbot.profilePackage === 'function');
  assert.match(await page.locator('#set-panel-data').innerText(),
    scopedExport ? /选择当前 Vault、工作空间或 Bot/ : /不含聊天、文件及连接密钥字段/);
  assert.equal(await page.locator('#set-fleet-export').getAttribute('aria-label'), scopedExport ? '导出 Profile' : '导出 Meta Profile');
  assert.equal(await page.locator('#set-fleet-import').getAttribute('aria-label'), '导入配置');
  await capture('01-source-settings-idle'); record('Existing Settings → Data exposes the concise configuration migration controls');
  if (scopedExport) {
    const legacy = await page.evaluate(() => window.grokbot.exportMetaProfile());
    assert.equal(legacy.ok, true, legacy.message);
  } else {
    await page.locator('#set-fleet-export').click();
    await until(async () => /已导出 3 个 Bot、2 个模型连接/.test(await page.locator('#meta-profile-status').innerText()), 'actual export status');
  }
  const exports = fs.readdirSync(path.join(sourceHome, 'exports')).filter(name => name.endsWith('.json'));
  assert.equal(exports.length, 1); exportPath = path.join(sourceHome, 'exports', exports[0]);
  const profileBytes = fs.readFileSync(exportPath), profile = JSON.parse(profileBytes);
  assert.equal(profile.schema, 'openbot.meta-profile/1'); assert.equal(profile.bots.length, 3); assert.equal(profile.profiles.length, 2);
  assert.equal(profile.primaryBotId, ids.brain); assert.equal(profile.bots.find(bot => bot.id === ids.worker).providerId, 'migration_api');
  assert.equal(profileBytes.includes('OWNED_PRIVATE_'), false);
  assert.equal(fs.statSync(exportPath).mode & 0o777, 0o600);
  assert.deepEqual((await current()).bots, initial.bots);
  assert.deepEqual(fs.readFileSync(path.join(sourceHome, 'config.json')), initialConfig);
  assert.equal(fs.readFileSync(path.join(sourceHome, 'spaces', ids.brain, 'files', 'source-private.txt'), 'utf8'), privateText.sourceFile);
  assert.equal(await page.locator('#set-fleet-export').isEnabled(), true);
  assert.equal(await page.locator('#meta-profile-status').getAttribute('aria-live'), 'polite');
  fs.copyFileSync(exportPath, path.join(output, 'exported-meta-profile.json'));
  await capture('02-source-settings-exported');
  record('The legacy export writes a mode-0600 keyless profile without history, learned memory or file metadata, preserving source data', { bots: 3, profiles: 2, bytes: profileBytes.length, sha256: digest(profileBytes) });
  await captureDialogs('source'); await close();

  await launch(targetHome, 'target'); const baseline = await current(); const original = baseline.bots.find(bot => bot.id === ids.brain);
  const originalSecrets = fs.readFileSync(path.join(targetHome, 'secrets.json'));
  const beforeCancel = protectedBytes(targetHome); await native({ response: 0 });
  const cancel = await importPath(); assert.equal(cancel.ok, false); assert.equal(cancel.canceled, true); await settle();
  assert.deepEqual(protectedBytes(targetHome), beforeCancel);
  const question = await app.evaluate(() => global.__metaE2E.dialogs.at(-1));
  assert.equal(question.defaultId, 0); assert.equal(question.cancelId, 0); assert.deepEqual(question.buttons, ['取消', '导入']);
  assert.equal(question.checkboxChecked, true); assert.match(question.checkboxLabel, /迁移主脑.*组织管理、屏幕及容器/);
  assert.match(question.detail, /3 个 Bot、2 个模型连接/); assert.match(question.detail, /重新配置/); assert.match(question.detail, /不会自动连接/);
  record('Native confirmation defaults to cancel and explicitly describes primary authority, counts, keys and inactive machine bindings; cancel changes no files');

  const countBeforeBusy = await dialogCount();
  await app.evaluate(({ app }) => {
    const appRequire = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/main.js');
    const tasks = appRequire('./src/tasks.js');
    const list = tasks.TaskBoard.prototype.list;
    global.__metaE2E.restoreBusy = () => { tasks.TaskBoard.prototype.list = list; global.__metaE2E.restoreBusy = null; };
    tasks.TaskBoard.prototype.list = function (...args) { return list.apply(this, args).concat({ id: 'owned_busy_guard_fixture', botId: 'migration_brain', status: 'queued' }); };
  });
  let busy;
  try { busy = await importPath(); } finally { await app.evaluate(() => global.__metaE2E.restoreBusy()); }
  assert.equal(busy.ok, false); assert.match(busy.message, /先停止任务/); assert.equal(await dialogCount(), countBeforeBusy);
  assert.deepEqual(protectedBytes(targetHome), beforeCancel);
  record('Busy import is rejected before confirmation or disk mutation', { fixture: 'One queued TaskBoard.list row; no task or executor was dispatched' });

  await heldImport();
  const configChanged = await page.evaluate(() => window.grokbot.profileUpsert({ id: 'migration_api', name: '本机连接（预览期间更新）', baseUrl: 'https://owned-model.invalid/v1', model: 'target-api-model' }));
  assert.equal(configChanged.ok, true);
  const staleConfig = await releaseNative(); assert.equal(staleConfig.ok, false); assert.match(staleConfig.message, /预览期间配置或任务已变化/);
  assert.equal((await current()).bots.length, 2); assert.equal(read(path.join(targetHome, 'config.json')).profiles[0].apiKey, privateText.targetKey);
  record('Changing an actual API profile during confirmation rejects the stale preview and preserves its existing Key');

  await heldImport();
  const toggled = await page.evaluate(async () => { const snapshot = await window.grokbot.loadState(); snapshot.showBotInteractions = !snapshot.showBotInteractions; return window.grokbot.saveState(snapshot); });
  assert.equal(toggled.ok, true);
  const staleState = await releaseNative(); assert.equal(staleState.ok, false); assert.match(staleState.message, /预览期间配置或任务已变化/);
  assert.equal((await current()).bots.length, 2);
  record('Changing actual Bot/display state during confirmation also rejects the stale preview');

  await native({ checkboxChecked: false });
  const unchecked = await importPath(); assert.equal(unchecked.ok, true); uncheckedReport = unchecked.report;
  assert.equal(unchecked.state.primaryBotId, ids.brain); assert.equal(unchecked.report.primaryChanged, false);
  assert.equal(unchecked.report.botIdMap[ids.brain], ids.brain + '-2');
  assert.equal(unchecked.report.botIdMap[ids.worker], ids.worker + '-2');
  assert.equal(unchecked.report.botIdMap[ids.orphan], ids.orphan + '-2');
  assert.equal(unchecked.report.providerIdMap.migration_api, 'migration_api-2');
  for (const added of unchecked.report.added) assertImportedPrivateEmpty(unchecked.state.bots.find(bot => bot.id === added.id));
  const noPrimary = unchecked.state.bots.find(bot => bot.id === unchecked.report.botIdMap[ids.brain]);
  assert.equal(noPrimary.toolsEnabled, false); assert.equal(noPrimary.containerEnabled, false);
  assert.equal(unchecked.report.counts.screenEnabled, 1); assert.equal(unchecked.report.counts.containerEnabled, 1);
  assert(unchecked.report.bindingHints.some(hint => hint.botId === ids.worker + '-2' && hint.executionLocation === 'node' && hint.active === false));
  assert(unchecked.report.harnessesRequired.some(hint => hint.id === 'future-harness' && hint.known === false));
  await settle();
  record('Unchecked primary preserves the local role; collisions and reserved file/secret identities create fresh Bots and explicit keyless model mappings', { botIdMap: unchecked.report.botIdMap, providerIdMap: unchecked.report.providerIdMap });

  await native({ file: exportPath, checkboxChecked: true }); await settingsData(); await page.locator('#set-fleet-import').click();
  const destination = page.locator('#studio-vault-import-submit');
  if (await destination.isVisible()) await destination.click();
  await until(async () => /已导入 3 个 Bot/.test(await page.locator('#meta-profile-status').innerText()), 'visible import success');
  await settle(); finalSnapshot = await current(); expectedPrimary = ids.brain + '-3';
  assert.equal(finalSnapshot.bots.length, 8); assert.equal(finalSnapshot.primaryBotId, expectedPrimary); assert.equal(finalSnapshot.activeId, expectedPrimary);
  assert.equal(finalSnapshot.showBotInteractions, false); assert.equal(finalSnapshot.chatHistorySide, 'right');
  assert.equal(finalSnapshot.showToolDetails, true); assert.equal(finalSnapshot.companionMode, 'quiet');
  const targetConfig = read(path.join(targetHome, 'config.json'));
  assert.equal(targetConfig.activeProfileId, ''); assert.equal(targetConfig.apiKey, privateText.targetLegacy);
  assert.equal(targetConfig.profiles[0].apiKey, privateText.targetKey);
  assert(targetConfig.profiles.slice(1).every(item => item.apiKey === ''));
  assert.equal(targetConfig.profiles.length, 5);
  assert.deepEqual(finalSnapshot.bots.find(bot => bot.id === ids.brain), original);
  assert.deepEqual(fs.readFileSync(path.join(targetHome, 'secrets.json')), originalSecrets);
  assert.equal(fs.readFileSync(path.join(targetHome, 'spaces', ids.worker, 'files', 'orphan-private.txt'), 'utf8'), 'OWNED_PRIVATE_ORPHAN_FILE');
  assert.equal(fs.readFileSync(path.join(targetHome, 'spaces', ids.brain, 'files', 'target-private.txt'), 'utf8'), privateText.targetFile);
  for (const id of [ids.brain + '-3', ids.worker + '-3', ids.orphan + '-3']) assertImportedPrivateEmpty(finalSnapshot.bots.find(bot => bot.id === id));
  await capture('03-target-settings-imported');
  record('Visible Settings import completes through actual preload/transaction persistence, selects the explicit mapped source primary and preserves receiving private data and credentials');

  await page.reload(); await page.locator('#chat-input').waitFor(); await settle();
  const reloaded = await current(); assert.equal(reloaded.primaryBotId, expectedPrimary);
  const worker = reloaded.bots.find(bot => bot.id === ids.worker + '-3');
  assert.equal(worker.toolsEnabled, true); assert.equal(worker.containerEnabled, true); assert.equal(worker.permissionRevision, 0);
  assert.equal(worker.executionLocation, 'local'); assert.equal(worker.nodeHostId, ''); assert.equal(worker.originHost.platform, 'win32');
  assert.equal(reloaded.bots.find(bot => bot.id === ids.brain + '-3').toolsEnabled, false);
  assert.equal(reloaded.showBotInteractions, false); assert.equal(reloaded.chatHistorySide, 'right');
  await settingsData(); await (await app.browserWindow(page)).evaluate(win => win.setSize(1024, 800)); await page.emulateMedia({ colorScheme: 'dark' });
  await capture('04-target-settings-compact-dark');
  const bounds = await page.locator('#set-fleet-import').boundingBox();
  const compactWidth = await page.evaluate(() => window.innerWidth);
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= compactWidth + 1);
  record('Renderer reload preserves role, permission revision, inactive source binding/provenance and display preferences; compact settings controls remain visible');

  await captureDialogs('target-before-restart'); await close(); await launch(targetHome, 'target-restarted');
  const restarted = await current(); assert.equal(restarted.primaryBotId, expectedPrimary); assert.equal(restarted.bots.length, 8);
  assert.equal(restarted.bots.find(bot => bot.id === ids.worker + '-3').containerEnabled, true);
  assert.deepEqual(fs.readFileSync(path.join(targetHome, 'secrets.json')), originalSecrets);
  assert.equal(read(path.join(targetHome, 'config.json')).profiles[0].apiKey, privateText.targetKey);
  assert.deepEqual(await page.evaluate(() => window.grokbot.screenList()), []);
  assert.deepEqual((await page.evaluate(() => window.grokbot.listTasks())).tasks, []);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
  record('Full App restart preserves the imported explicit primary and permissions without allocating a screen, starting a task or exposing existing secrets');

  const invalidFile = path.join(owned, 'unsupported.json'); write(invalidFile, { schema: 'openbot.meta-profile/999', bots: [] });
  const invalidCount = await dialogCount(), invalidBefore = protectedBytes(targetHome);
  const invalid = await page.evaluate(file => window.grokbot.importMetaProfile({ path: file }), invalidFile);
  assert.equal(invalid.ok, false); assert.equal(await dialogCount(), invalidCount); assert.deepEqual(protectedBytes(targetHome), invalidBefore);
  record('An unsupported profile fails before confirmation and leaves receiving files untouched');

  await settle(); const beforeRecoveryBlock = protectedBytes(targetHome);
  recoveryBlocking = true;
  fs.writeFileSync(path.join(targetHome, '.meta-profile-transaction.json'), '{ malformed owned recovery journal', { mode: 0o600 });
  await native({ checkboxChecked: true });
  const blockedImport = await importPath(); assert.equal(blockedImport.ok, false); assert.match(blockedImport.message, /配置恢复未完成/);
  const blockedOperations = await page.evaluate(async () => {
    const operations = [
      ['state', () => window.grokbot.loadState().then(snapshot => window.grokbot.saveState(snapshot))],
      ['config', () => window.grokbot.profileUpsert({ id: 'forbidden_write', name: 'Blocked', baseUrl: 'https://must-not-call.invalid/v1', model: 'blocked' })],
      ['model', () => window.grokbot.chat({ botId: 'migration_brain-3', text: 'MUST_NOT_EXECUTE' })],
      ['screen', () => window.grokbot.openScreen('migration_brain-3', 'about:blank')]
    ];
    const results = [];
    for (const [name, run] of operations) {
      try { results.push({ name, rejected: false, reply: await run() }); }
      catch (error) { results.push({ name, rejected: true, message: error.message }); }
    }
    return results;
  });
  assert(blockedOperations.every(item => item.rejected && /配置恢复尚未完成/.test(item.message)));
  expectedBlockedErrors.push(...blockedOperations.map(item => ({ ...item, source: 'caught-preload-rejection' })));
  assert.deepEqual(protectedBytes(targetHome), beforeRecoveryBlock);
  assert.equal((await current()).bots.length, 8);
  assert.deepEqual(await page.evaluate(() => window.grokbot.screenList()), []);
  record('Malformed transaction recovery blocks subsequent state/config writes, model invocation and screen allocation while retaining original files', { rejectedOperations: blockedOperations.map(item => item.name), modelRequestStarted: false });
  await captureDialogs('target-recovery-blocked');
  await settle();
  assert.deepEqual(networkRequests, []); assert.deepEqual(errors, []);
  record('All checks used owned homes with zero HTTP(S) renderer requests and zero unexpected renderer errors; expected recovery rejections are recorded separately');
})().catch(error => { failure = { message: error.message, stack: error.stack }; console.error(error.stack); }).finally(async () => {
  if (page && failure) {
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    failure.ui = await page.evaluate(() => ({ title: document.title, status: document.querySelector('#meta-profile-status')?.textContent,
      settings: document.querySelector('#set-panel-data')?.innerText, visibleBots: Array.from(document.querySelectorAll('#bot-list [data-id]')).map(node => node.dataset.id) })).catch(() => null);
  }
  await close().catch(error => { if (!failure) failure = { message: error.message, stack: error.stack }; });
  if (!failure) fs.rmSync(owned, { recursive: true, force: true });
  const receipt = { ok: !failure, passed: checks.length, checks, screenshots, identities, dialogs, errors, unexpectedRendererErrors: errors,
    expectedBlockedErrors, networkRequests, processLogs, teardown,
    exportedArtifact: exportPath ? 'exported-meta-profile.json' : null, uncheckedReport, primaryAfterImport: expectedPrimary,
    finalBotCount: finalSnapshot?.bots.length, temporaryProfilesRemoved: !fs.existsSync(owned),
    retainedFailureFixtures: failure ? owned : null, failure,
    fixture: 'Real isolated Electron workbench, settings, preload IPC, exports and migration transaction. Native confirmation/open-file answers and Finder reveal are stubbed; a queued TaskBoard.list row exercises the busy boundary without executing work. Recovery is injected only in the owned target at the end. No model or browser request is dispatched and no real user data is accessed.' };
  fs.writeFileSync(path.join(output, 'meta-profile-verification.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(checks.length + ' checks; evidence ' + output); process.exitCode = failure ? 1 : 0;
});
