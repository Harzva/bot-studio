#!/usr/bin/env node
'use strict';

// Exercise the source App's actual DOM -> preload -> main -> state:changed
// loop in an isolated, credential-free profile. No model or screen task runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { Store } = require('../src/store');
const { gracefulClose } = require('./org-chart-fixtures');

const root = path.resolve(__dirname, '..');
const owned = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-permission-renderer-')));
const isolatedHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-permission-home-')));
const quitDir = path.join(isolatedHome, 'quit-proof');
fs.mkdirSync(quitDir, { recursive: true, mode: 0o700 });
const workerId = 'permission_worker';
const results = [];
let app, watcher, page, deadlineTimer, writeEvents = 0, failure, appClosed = false;
const errors = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function record(name, detail = {}) {
  results.push({ name, ok: true, ...detail });
  console.log('PASS | ' + name);
}
async function until(fn, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(35);
  }
  throw Error('Timeout: ' + label);
}
function fixtureBot(id, name) {
  return { id, name, persona: 'Permission lifecycle fixture only.', model: '',
    toolsEnabled: false, containerEnabled: false, permissionRevision: 0,
    agent: null, executionLocation: 'local', messages: [], files: [], skills: [],
    channels: {}, memory: { profile: '', journal: [] }, createdAt: 1 };
}
async function current() {
  const snapshot = await page.evaluate(() => window.grokbot.loadState());
  return snapshot.bots.find(bot => bot.id === 'permission_worker');
}
async function waitRenderer(checked, revision) {
  await until(async () => {
    const value = await page.evaluate(() => {
      const events = window.__permissionPushes || [];
      const last = events[events.length - 1];
      const checkbox = document.querySelector('#cfg-tools-enabled');
      return { last, checked: checkbox && checkbox.checked };
    });
    return value.last && value.last.revision === revision && value.last.toolsEnabled === checked && value.checked === checked;
  }, 'authoritative permission revision returned to renderer');
}
async function assertSettles(label) {
  // renderAll persists after a push. Its debounce must settle instead of
  // causing an endless save/push/render loop.
  await sleep(700);
  const before = { pushes: await page.evaluate(() => window.__permissionPushes.length), filesystemNotifications: writeEvents };
  await sleep(1000);
  const after = { pushes: await page.evaluate(() => window.__permissionPushes.length), filesystemNotifications: writeEvents };
  assert.deepEqual(after, before, label + ': permission refresh/save loop did not settle');
  return after;
}

async function run() {
  const store = new Store(owned);
  assert.equal(store.save({ bots: [fixtureBot('permission_brain', 'PermissionBrain'), fixtureBot(workerId, 'PermissionWorkerBot')],
    primaryBotId: 'permission_brain', activeId: workerId, orgMinimal: false,
    showProgress: false, showToolDetails: false, view: 'chat', configOpen: false,
    shared: { files: [], skills: [] } }).ok, true);
  watcher = fs.watch(owned, (_event, filename) => {
    if (String(filename) === 'bots.json') writeEvents++;
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/.test(key) ||
      /(?:API_KEY|API_BASE|BASE_URL|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
  }
  env.HOME = isolatedHome;
  env.OPENBOT_USERDATA = owned;
  env.OPENBOT_STARTUP_SPLASH_DELAY_MS = '5000';
  const stderrChunks = [];
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, '--use-mock-keychain'],
    cwd: root,
    env,
    timeout: 35000,
  });
  app.process().stderr?.on('data', d => stderrChunks.push(d.toString()));
  const rendererPath = path.join(root, 'renderer/index.html');
  const rendererRealPath = fs.realpathSync(rendererPath);
  for (let i = 0; i < 75 && !page; i++) {
    page = app.windows().find(w => {
      try {
        const u = new URL(w.url());
        const p = decodeURIComponent(u.pathname);
        return u.protocol === 'file:' && (p === rendererPath || p === rendererRealPath);
      } catch { return false; }
    });
    if (!page) await sleep(200);
  }
  if (!page) throw new Error('Main window did not open. stderr:\n' + stderrChunks.join(''));
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('.bot-item[data-id="' + workerId + '"]').waitFor({ timeout: 10000 });
  const runtime = await app.evaluate(({ app, BrowserWindow }) => ({
    userData: app.getPath('userData'), windowCount: BrowserWindow.getAllWindows().length, packaged: app.isPackaged
  }));
  assert.equal(runtime.userData, owned);
  assert.equal(runtime.packaged, false);
  assert.equal(runtime.windowCount, 1);
  const config = await page.evaluate(() => window.grokbot.getConfig());
  assert.equal(config.hasKey, false, 'fixture must not inherit a model key');
  await page.evaluate(() => {
    window.__permissionPushes = [];
    window.grokbot.onStateChanged(snapshot => {
      const bot = snapshot.bots.find(item => item.id === 'permission_worker');
      if (bot) window.__permissionPushes.push({ toolsEnabled: bot.toolsEnabled,
        containerEnabled: bot.containerEnabled, revision: bot.permissionRevision });
    });
  });
  await page.locator('.bot-item[data-id="' + workerId + '"]').click();
  await page.locator('#btn-more').click();
  await page.locator('#toggle-config').click();
  const { revealInspector } = require('./ui-helpers');
  await revealInspector(page, '#cfg-tools-enabled');
  await page.locator('#cfg-tools-enabled').waitFor({ state: 'visible' });
  await assertSettles('startup');
  const stale = await page.evaluate(() => window.grokbot.loadState());
  assert.equal((await current()).permissionRevision, 0);
  record('isolated source App starts with one workbench and ungranted worker');

  await page.locator('#cfg-tools-enabled').check();
  await until(async () => {
    const bot = await current();
    return bot.toolsEnabled === true && bot.permissionRevision === 1 && bot.containerEnabled === false;
  }, 'first DOM toggle persisted as revision 1');
  await waitRenderer(true, 1);
  record('DOM enables tools; main returns revision 1 through real preload state event');

  // The second explicit edit uses the revision installed by applyRemoteState.
  await page.locator('#cfg-tools-enabled').uncheck();
  await until(async () => {
    const bot = await current();
    return bot.toolsEnabled === false && bot.permissionRevision === 2 && bot.containerEnabled === false;
  }, 'second DOM toggle persisted as revision 2');
  await waitRenderer(false, 2);
  const settled = await assertSettles('two toggles');
  assert(settled.pushes <= 4, 'permission pushes remain bounded');
  record('second DOM toggle disables tools at revision 2 and save/render feedback settles', settled);

  const staleWorker = stale.bots.find(bot => bot.id === workerId);
  staleWorker.toolsEnabled = true;
  staleWorker.containerEnabled = true;
  const reply = await page.evaluate(snapshot => window.grokbot.saveState(snapshot), stale);
  assert.equal(reply.ok, true, 'stale snapshot can preserve unrelated UI data without granting permissions');
  await waitRenderer(false, 2);
  const afterStale = await current();
  assert.equal(afterStale.toolsEnabled, false);
  assert.equal(afterStale.containerEnabled, false);
  assert.equal(afterStale.permissionRevision, 2);
  const finalSettled = await assertSettles('rejected stale grant');
  assert(finalSettled.pushes <= 6, 'stale recovery does not repeat refresh forever');
  record('stale revision cannot revive tools or attach a container grant', finalSettled);

  const screenList = await page.evaluate(() => window.grokbot.screenList());
  assert.deepEqual(screenList, [], 'permission editing does not allocate a screen');
  const tasks = await page.evaluate(() => window.grokbot.listTasks());
  assert.deepEqual(tasks.tasks, [], 'permission editing does not submit a task');
  const finalRuntime = await app.evaluate(({ BrowserWindow }) => ({ windowCount: BrowserWindow.getAllWindows().length }));
  assert.equal(finalRuntime.windowCount, 1);
  const persisted = new Store(owned).load().bots.find(bot => bot.id === workerId);
  assert.equal(persisted.toolsEnabled, false);
  assert.equal(persisted.containerEnabled, false);
  assert.equal(persisted.permissionRevision, 2);
  assert.equal(fs.existsSync(path.join(owned, 'browser-profiles')), false);
  assert.deepEqual(errors, []);
  record('no browser screen, model task, or extra native window is started', { windowCount: finalRuntime.windowCount });
}

(async () => {
  try {
    await Promise.race([run(), new Promise((_resolve, reject) => {
      deadlineTimer = setTimeout(() => reject(Error('Permission renderer verification exceeded 55 seconds')), 55000);
    })]);
  } catch (error) {
    failure = error;
    console.error('FAIL | ' + error.stack);
  } finally {
    clearTimeout(deadlineTimer);
    watcher?.close();
    if (app) {
      try {
        const proof = await gracefulClose(app, quitDir, { timeoutMs: 30000 });
        appClosed = Boolean(proof && proof.graceful);
      } catch (error) {
        try { app.process().kill('SIGKILL'); } catch (_) {}
        appClosed = app.process().exitCode !== null || app.process().signalCode !== null;
        failure ||= error;
      }
    }
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    console.log(JSON.stringify({ passed: results.length, failed: failure ? 1 : 0,
      appClosed: !app || appClosed, temporaryProfileRemoved: !fs.existsSync(owned),
      paidModels: false, realBrowserScreens: false, checks: results }));
    if (failure) process.exitCode = 1;
  }
})();
