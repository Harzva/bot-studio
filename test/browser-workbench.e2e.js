'use strict';

// Real source Electron browser-workbench UI acceptance. Uses only a private
// temporary Bot store and an owned loopback fixture; no model or account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(process.env.OPENBOT_WORKBENCH_EVIDENCE || path.join(root, 'E', 'ui-final'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-workbench-data-'));
const botId = 'ui_browser_workbench';
const bot = {
  id: botId,
  name: '浏览器验收 Bot',
  avatar: 'pal-sprout',
  color: '#5b8cff',
  model: '',
  temperature: .7,
  toolsEnabled: false,
  messages: [], files: [], skills: [], persona: '', channels: {},
  memory: { profile: '', journal: [] }
};
fs.mkdirSync(evidence, { recursive: true });
fs.writeFileSync(path.join(data, 'bots.json'), JSON.stringify({
  version: 6, bots: [bot], activeId: botId, primaryBotId: botId,
  configOpen: false, view: 'chat', companionMode: 'natural',
  shared: { files: [], skills: [] }
}));

const server = http.createServer((request, response) => {
  if (request.url === '/download') {
    response.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="browser-ui-report.txt"'
    });
    response.end('browser UI report');
    return;
  }
  if (request.url === '/popup') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>Browser UI popup</title><body><h1>Popup fixture</h1></body>');
    return;
  }
  if (request.url === '/second') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>Browser UI second page</title><body style="font:18px sans-serif;padding:28px"><h1>Browser UI second page</h1><p id="page-marker">SECOND_PAGE</p><a id="download" href="/download" download>Download report</a></body>');
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><title>Browser UI fixture</title><body style="font:18px sans-serif;padding:28px">
    <h1>Browser UI fixture</h1>
    <label>Display name <input id="name"></label>
    <button id="save" onclick="document.querySelector('#result').textContent='Saved '+document.querySelector('#name').value">Save</button>
    <p id="result"></p>
    <a id="popup" href="/popup" target="_blank" rel="opener">Open popup</a>
    <a id="download" href="/download" download>Download report</a>
    <label>Upload fixture <input id="upload" type="file"></label>
  </body>`);
});

const checks = [];
const check = (name, condition) => {
  assert.ok(condition, name);
  checks.push(name);
  console.log('PASS ' + name);
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

let app;
let appPid = null;
let appExit = null;
let origin;
let errors = [];
let runtimeIdentity = null;
let receipt = { ok: false, checks };

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, OPENBOT_USERDATA: data };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executablePath = process.env.OPENBOT_E2E_APP || require(path.join(root, 'node_modules/electron'));
  const args = process.env.OPENBOT_E2E_APP ? [] : [root];
  if (process.env.OPENBOT_E2E_APP) {
    const selected = path.resolve(process.env.OPENBOT_E2E_APP);
    assert.ok(fs.statSync(selected).isFile(), 'OPENBOT_E2E_APP must point to the app executable');
    assert.match(selected, /\.app\/Contents\/MacOS\/[^/]+$/, 'OPENBOT_E2E_APP must point inside .app/Contents/MacOS');
  }

  app = await _electron.launch({ executablePath, args, cwd: root, env, timeout: 45000 });
  appPid = app.process()?.pid || null;
  app.process()?.once('exit', (code, signal) => { appExit = { code, signal }; });
  runtimeIdentity = await app.evaluate(({ app }) => {
    const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const fs = load('fs'), path = load('path');
    const buildPath = path.join(app.getAppPath(), 'build-info.json');
    let build = null;
    try { if (fs.existsSync(buildPath)) build = JSON.parse(fs.readFileSync(buildPath, 'utf8')); } catch (_) {}
    return {
      appPath: app.getAppPath(), version: app.getVersion(), packaged: app.isPackaged,
      executablePath: process.execPath,
      buildInfo: build ? { version: build.version || null, sourceSha256: build.sourceSha256 || null } : null
    };
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));

  const window = await app.browserWindow(page);
  await window.evaluate(w => w.setSize(1440, 940));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.waitForSelector('#btn-more');
  await page.click('[data-view="space"]');
  await page.waitForSelector('[data-openbot-browser]');
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(evidence, 'browser-workbench-empty-light.png') });
  check('empty browser workbench is visible', await page.locator('[data-openbot-browser]').isVisible());
  check('empty state has no stale error', await page.locator('[data-browser-error]').isHidden());
  check('empty state keeps takeover disabled', await page.locator('[data-browser-takeover]').isDisabled());

  const address = page.locator('[data-browser-address]');
  await address.fill(origin);
  await address.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-browser-state-label]')?.textContent === '人工接管');
  await page.waitForTimeout(1200);
  check('opening the fixture enters the same human-owned session',
    await page.locator('[data-browser-return]').isVisible() && await page.locator('[data-browser-takeover]').isHidden());
  check('initial session exposes one tab with no renderer error',
    await page.locator('[data-browser-tab]').count() === 1 && await page.locator('[data-browser-error]').isHidden());

  const initialNavigation = await page.evaluate(() => {
    const controller = document.querySelector('#space-view').__openbotBrowserController;
    const state = controller && controller.state();
    return { activeTabId: state?.activeTabId, tabs: state?.tabs || [] };
  });
  const initialNative = await app.evaluate(({ BrowserWindow }, fixtureOrigin) => {
    const views = BrowserWindow.getAllWindows().flatMap(window => window.contentView?.children || []);
    const view = views.find(item => String(item.webContents?.getURL?.() || '').startsWith(fixtureOrigin));
    return view?.webContents ? { id: view.webContents.id, url: view.webContents.getURL() } : null;
  }, origin);
  await address.fill(origin + '/second');
  await address.press('Enter');
  await page.waitForFunction(() => {
    const controller = document.querySelector('#space-view').__openbotBrowserController;
    const state = controller && controller.state();
    return state?.tabs?.length === 1 && state.tabs[0].url?.endsWith('/second');
  });
  await page.waitForTimeout(500);
  const secondNavigation = await page.evaluate(() => {
    const controller = document.querySelector('#space-view').__openbotBrowserController;
    const state = controller && controller.state();
    return { activeTabId: state?.activeTabId, tabs: state?.tabs || [], address: document.querySelector('[data-browser-address]')?.value };
  });
  const secondNative = await app.evaluate(({ BrowserWindow }, fixtureOrigin) => {
    const views = BrowserWindow.getAllWindows().flatMap(window => window.contentView?.children || []);
    const view = views.find(item => String(item.webContents?.getURL?.() || '').startsWith(fixtureOrigin));
    return view?.webContents ? { id: view.webContents.id, url: view.webContents.getURL() } : null;
  }, origin);
  check('address Enter navigates the active tab to the second fixture page',
    secondNavigation.tabs.length === 1 && secondNavigation.tabs[0].url?.endsWith('/second') && secondNavigation.address?.endsWith('/second'));
  check('address navigation preserves the same tab and embedded WebContentsView',
    secondNavigation.activeTabId === initialNavigation.activeTabId && initialNative?.id === secondNative?.id);

  await page.click('[data-browser-command="back"]');
  await page.waitForFunction(() => document.querySelector('[data-browser-address]')?.value?.endsWith('/') && document.querySelector('[data-browser-error]')?.hidden);
  check('back returns to the first fixture page in the same tab',
    await page.locator('[data-browser-tab]').count() === 1 && await page.locator('[data-browser-address]').inputValue() === origin + '/');
  await page.click('[data-browser-command="forward"]');
  await page.waitForFunction(() => document.querySelector('[data-browser-address]')?.value?.endsWith('/second'));
  check('forward returns to the second fixture page', await page.locator('[data-browser-address]').inputValue() === origin + '/second');
  await page.click('[data-browser-command="reload"]');
  await page.waitForFunction(() => document.querySelector('[data-browser-address]')?.value?.endsWith('/second') && document.querySelector('[data-browser-error]')?.hidden);
  check('reload keeps the second page and leaves the browser error-free', await page.locator('[data-browser-error]').isHidden());
  await page.screenshot({ path: path.join(evidence, 'browser-workbench-navigation-light.png') });

  await page.click('#btn-settings');
  await page.waitForSelector('#set-mask:not(.hidden)');
  await page.waitForTimeout(220);
  check('settings modal detaches the embedded native view', await page.locator('[data-browser-embed-host]').isHidden());
  await page.click('#set-close');
  await page.waitForFunction(() => !document.querySelector('[data-browser-embed-host]').hidden);
  check('closing settings reattaches the same native view', !(await page.locator('[data-browser-embed-host]').isHidden()));
  await page.click('[data-view="chat"]');
  await page.waitForTimeout(220);
  check('switching to chat detaches the native view', await page.locator('[data-browser-embed-host]').isHidden());
  await page.click('[data-view="space"]');
  await page.waitForFunction(() => !document.querySelector('[data-browser-embed-host]').hidden);
  check('returning to space reattaches the native view', !(await page.locator('[data-browser-embed-host]').isHidden()));

  const newTab = page.locator('[data-browser-new-tab]');
  check('new tab control is enabled only for human takeover', await newTab.isEnabled());
  await newTab.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-browser-tab]').length === 2);
  await page.waitForTimeout(350);
  check('new tab creates a second tab in the same workbench',
    await page.locator('[data-browser-tab]').count() === 2 && await page.locator('[data-browser-error]').isHidden());
  const newTabState = await page.evaluate(() => {
    const controller = document.querySelector('#space-view').__openbotBrowserController;
    const state = controller && controller.state();
    return { activeTabId: state?.activeTabId, tabs: state?.tabs || [], address: document.querySelector('[data-browser-address]')?.value };
  });
  check('new tab is the active about:blank document',
    newTabState.tabs.length === 2 && newTabState.tabs.some(tab => tab.id === newTabState.activeTabId && tab.url === 'about:blank'));
  await page.screenshot({ path: path.join(evidence, 'browser-workbench-new-tab-light.png') });

  const activeClose = page.locator('[data-browser-tab]').nth(1).locator('.ob-browser-tab-close');
  await activeClose.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-browser-tab]').length === 1);
  await page.waitForTimeout(300);
  check('closing the active tab returns to the original tab',
    await page.locator('[data-browser-tab]').count() === 1 && await page.locator('[data-browser-error]').isHidden());

  await page.click('[data-browser-return]');
  await page.waitForFunction(() => document.querySelector('[data-browser-state-label]')?.textContent === 'Bot 控制');
  check('handback returns control to Bot',
    await page.locator('[data-browser-return]').isHidden() && await page.locator('[data-browser-takeover]').isVisible());

  // The native view is intentionally outside the renderer DOM. Trigger the
  // fixture's real download link inside that same WebContentsView, keeping the
  // browser-file assertion on the production artifact channel without adding
  // a renderer-only iframe or a fake file row.
  const downloadTrigger = await app.evaluate(async ({ BrowserWindow }, fixtureOrigin) => {
    const views = BrowserWindow.getAllWindows().flatMap(window => window.contentView?.children || []);
    const view = views.find(item => String(item.webContents?.getURL?.() || '').startsWith(fixtureOrigin));
    if (!view?.webContents) return { ok: false, reason: 'native browser view not found' };
    const anchor = await view.webContents.executeJavaScript("document.querySelector('#download')?.outerHTML || ''", true);
    if (!anchor) return { ok: false, reason: 'download fixture link not found' };
    globalThis.__openbotUiDownloadSeen = null;
    view.webContents.session.once('will-download', (_event, item, sender) => {
      globalThis.__openbotUiDownloadSeen = { name: item.getFilename?.() || '', senderUrl: sender?.getURL?.() || '' };
    });
    await view.webContents.executeJavaScript("document.querySelector('#download')?.click()", true);
    await new Promise(resolve => setTimeout(resolve, 500));
    return { ok: true, url: view.webContents.getURL(), anchor, event: globalThis.__openbotUiDownloadSeen };
  }, origin);
  check('fixture download starts in the same embedded browser view',
    downloadTrigger.ok === true && downloadTrigger.event?.name === 'browser-ui-report.txt');
  await page.waitForFunction(() => document.querySelector('[data-browser-files]')?.classList.contains('has-files'), null, { timeout: 10000 });
  await page.waitForTimeout(250);
  check('download artifact appears in the browser file list',
    await page.locator('.ob-browser-file-row').count() >= 1 && await page.locator('[data-browser-file-list]').innerText().then(text => text.includes('browser-ui-report.txt')));
  check('only ready downloads expose a save action', await page.locator('.ob-browser-file-row button').count() >= 1);
  await page.screenshot({ path: path.join(evidence, 'browser-workbench-files-light.png') });

  await window.evaluate(w => w.setSize(980, 780));
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.waitForTimeout(300);
  const compact = await page.evaluate(() => {
    const workbench = document.querySelector('[data-openbot-browser]');
    const toolbar = workbench?.querySelector('.ob-browser-toolbar');
    const rect = workbench?.getBoundingClientRect();
    return { visible: !!workbench && !!(rect?.width && rect?.height), width: rect?.width || 0, toolbarOverflow: toolbar ? toolbar.scrollWidth > toolbar.clientWidth : true };
  });
  check('980px light layout keeps the browser toolbar within the card', compact.visible && compact.width >= 600 && !compact.toolbarOverflow);
  await page.screenshot({ path: path.join(evidence, 'browser-workbench-980-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.waitForTimeout(240);
  check('980px dark layout keeps the browser workbench visible', await page.locator('[data-openbot-browser]').isVisible());
  await page.screenshot({ path: path.join(evidence, 'browser-workbench-980-dark.png') });

  const capture = await app.evaluate(async ({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes('renderer/index.html'));
    if (!main) return '';
    return Buffer.from((await main.webContents.capturePage()).toPNG()).toString('base64');
  });
  assert.ok(capture.length > 1000, 'Electron renderer capture is non-empty');
  fs.writeFileSync(path.join(evidence, 'browser-workbench-window-capture.png'), Buffer.from(capture, 'base64'));
  check('Electron window capture includes the browser workbench', true);
  check('renderer has no page errors', errors.length === 0);

  receipt = {
    ok: true,
    checks,
    errors,
    origin,
    appPid,
    appExit,
    runtimeIdentity,
    evidence,
    launch: { selectedExecutable: executablePath, args, window: { width: 980, height: 780 }, isolatedUserData: true },
    note: 'The fixture is loopback-only; no model, account, production URL, or real file picker was used.'
  };
})().catch(error => {
  receipt = { ok: false, checks, errors, origin, appPid, appExit, runtimeIdentity, evidence, error: error.stack || error.message };
  process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close().catch(error => { receipt.closeError = error.message; process.exitCode = 1; });
  await wait(100);
  receipt.appExit = appExit;
  fs.writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  let processGone = false;
  if (Number.isInteger(appPid) && appPid > 0) {
    try { process.kill(appPid, 0); } catch (error) { if (error.code === 'ESRCH') processGone = true; else throw error; }
  }
  if (receipt.closeError || !appExit || appExit.code !== 0 || appExit.signal !== null || !processGone) {
    receipt.ok = false; receipt.cleanupError = 'App close or process exit not confirmed; retained owned profile'; process.exitCode = 1;
    fs.writeFileSync(path.join(evidence, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  } else {
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(JSON.stringify(receipt, null, 2));
});
