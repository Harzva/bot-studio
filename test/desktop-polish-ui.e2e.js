'use strict';

// Bounded visual/DOM acceptance for the desktop polish state fixes. This
// launches an isolated Electron fixture which loads the shipped desktop
// renderer and CSS, but never starts the user's app, cloud node, home, or
// model provider. The bridge below is deliberately controlled so the test can
// hold a capture response across the 500 ms click disambiguation interval.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(
  process.env.OPENBOT_DESKTOP_POLISH_EVIDENCE ||
    path.join(root, '..', 'native-mainline-evidence', '20261020-desktop-polish', 'ui')
);
const botId = 'desktop-polish-fixture';
const locale = process.env.OPENBOT_DESKTOP_UI_LOCALE === 'en' ? 'en' : 'zh-CN';
const sourceFiles = [
  path.join(root, 'renderer', 'openbot-desktop.js'),
  path.join(root, 'renderer', 'openbot-desktop.css'),
  path.join(root, 'renderer', 'openbot-i18n.js')
];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeout = 10000, interval = 25) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await wait(interval);
  }
  throw new Error('timed out waiting for fixture condition');
};
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const pngDimensions = file => {
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  return bytes.length >= 24 && bytes.toString('ascii', 1, 4) === 'PNG'
    ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    : null;
};
const quoteJson = value => JSON.stringify(value).replace(/<\/script/gi, '<\\/script');

const checks = [];
const consoleErrors = [];
const check = (name, condition) => {
  assert.ok(condition, name);
  checks.push(name);
  console.log('PASS ' + name);
};

function fixtureSvg() {
  // A readable, deterministic remote-desktop-like frame. The renderer still
  // treats it as a 1280x820 screenshot and all pointer coordinates are mapped
  // through the real image bounding box.
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="1280" height="820" viewBox="0 0 1280 820">
      <rect width="1280" height="820" fill="#11151d"/>
      <rect width="1280" height="38" fill="#242b36"/>
      <text x="22" y="25" fill="#e7edf6" font-family="sans-serif" font-size="17">Applications   Places   OpenBot Linux Desktop</text>
      <text x="1160" y="25" fill="#b6c0ce" font-family="sans-serif" font-size="15">10:24</text>
      <rect x="36" y="72" width="386" height="660" rx="8" fill="#202733" stroke="#414b5a"/>
      <rect x="36" y="72" width="386" height="54" rx="8" fill="#2a3442"/>
      <text x="62" y="106" fill="#f4f7fb" font-family="sans-serif" font-size="22" font-weight="600">Files</text>
      <text x="62" y="160" fill="#c7d1df" font-family="sans-serif" font-size="18">/home/desktop/Workspace</text>
      <rect x="62" y="185" width="330" height="48" rx="5" fill="#2b3544"/>
      <text x="80" y="216" fill="#e3ebf5" font-family="sans-serif" font-size="18">app-ui-authored.txt</text>
      <rect x="62" y="248" width="330" height="48" rx="5" fill="#2b3544"/>
      <text x="80" y="279" fill="#e3ebf5" font-family="sans-serif" font-size="18">notes-中文.txt</text>
      <text x="62" y="700" fill="#9eabbc" font-family="sans-serif" font-size="16">2 files · 88 B</text>
      <rect x="450" y="72" width="794" height="660" rx="8" fill="#fbfbfb" stroke="#414b5a"/>
      <rect x="450" y="72" width="794" height="58" rx="8" fill="#e6e8eb"/>
      <circle cx="478" cy="101" r="8" fill="#db6b65"/><circle cx="503" cy="101" r="8" fill="#e2ad55"/><circle cx="528" cy="101" r="8" fill="#6bbf73"/>
      <text x="570" y="108" fill="#30343a" font-family="sans-serif" font-size="21">Mousepad — app-ui-authored.txt</text>
      <text x="486" y="180" fill="#21242a" font-family="monospace" font-size="24">OpenBot App 云桌面验收</text>
      <text x="486" y="224" fill="#21242a" font-family="monospace" font-size="23">受控截图夹具 · UTF-8 中文。</text>
      <text x="486" y="268" fill="#21242a" font-family="monospace" font-size="23">desktop-polish fixture · 88 bytes</text>
      <text x="486" y="312" fill="#69727d" font-family="monospace" font-size="21">截图、输入与窗口回收均由测试 bridge 控制</text>
      <rect x="486" y="348" width="700" height="2" fill="#dfe2e6"/>
      <text x="486" y="700" fill="#727b86" font-family="sans-serif" font-size="17">UTF-8 · Linux desktop · controlled fixture</text>
    </svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-polish-ui-'));
  const profile = path.join(dir, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const rendererJs = pathToFileURL(sourceFiles[0]).href;
  const rendererCss = pathToFileURL(sourceFiles[1]).href;
  const rendererI18n = pathToFileURL(sourceFiles[2]).href;
  const image = fixtureSvg();

  const packageJson = {
    name: 'openbot-desktop-polish-fixture',
    version: '1.0.0',
    private: true,
    main: 'main.cjs'
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson, null, 2));
  fs.writeFileSync(path.join(dir, 'main.cjs'), `
    'use strict';
    const { app, BrowserWindow } = require('electron');
    const path = require('node:path');
    app.commandLine.appendSwitch('disable-gpu');
    app.setPath('userData', path.join(__dirname, 'profile'));
    let windowRef;
    app.whenReady().then(async () => {
      windowRef = new BrowserWindow({
        width: 1440,
        height: 940,
        show: true,
        frame: false,
        title: 'OpenBot desktop polish fixture',
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }
      });
      await windowRef.loadFile(path.join(__dirname, 'index.html'));
    });
    app.on('window-all-closed', () => app.quit());
    app.on('before-quit', () => { windowRef = null; });
  `);

  const bridgeScript = `
    (() => {
      const f = window.__desktopFixture = {
        botId: ${quoteJson(botId)},
        image: ${quoteJson(image)},
        inputRevision: 3,
        calls: [],
        holdNextCapture: true,
        failNextCapture: false,
        captureResolvers: [],
        unknownInputNext: false,
        cancelNextSelectFile: false,
        imported: false,
        lastSelectResponse: null,
        taskResponses: 0,
        frameFor(revision) {
          return {
            botId: this.botId,
            hostId: 'fixture-host',
            screenDriverId: 'linux-desktop',
            screenId: 'fixture-screen',
            generation: 1,
            inputRevision: revision,
            width: 1280,
            height: 820,
            dataUrl: this.image
          };
        },
        resetCalls() { this.calls.length = 0; },
        resolveHeldCapture() {
          const resolve = this.captureResolvers.shift();
          if (!resolve) return false;
          resolve({ ok: true, shot: this.frameFor(this.inputRevision) });
          return true;
        }
      };
      const identity = () => ({
        botId: f.botId,
        hostId: 'fixture-host',
        screenDriverId: 'linux-desktop',
        screenId: 'fixture-screen',
        generation: 1,
        running: true,
        owner: 'human',
        available: true,
        configured: true,
        desktopEnabled: true,
        cleanupRequired: false,
        inputRevision: f.inputRevision
      });
      window.OpenBotBridge = {
        desktopRequest(body) {
          const copy = JSON.parse(JSON.stringify(body));
          f.calls.push(copy);
          if (body.operation === 'capture') {
            if (f.failNextCapture) {
              f.failNextCapture = false;
              return Promise.resolve({ ok: false, message: '连接已断开（fixture）' });
            }
            if (f.holdNextCapture) {
              f.holdNextCapture = false;
              return new Promise(resolve => f.captureResolvers.push(resolve));
            }
            return Promise.resolve({ ok: true, shot: f.frameFor(f.inputRevision) });
          }
          if (body.operation === 'input' && f.unknownInputNext) {
            f.unknownInputNext = false;
            return Promise.resolve({
              ok: false,
              message: '未知输入回执（fixture）',
              actionApplied: true,
              requiresObservation: true
            });
          }
          if (body.operation === 'input') {
            f.inputRevision += 1;
            return Promise.resolve({ ok: true, ...identity(), inputRevision: f.inputRevision });
          }
          if (body.operation === 'close') {
            return Promise.resolve({ ok: true, ...identity(), running: false, owner: 'agent' });
          }
          if (body.operation === 'files') {
            return Promise.resolve({ ok: true, ...identity(), files: f.imported ? [
              { name: 'app-ui-authored.txt', size: 88 },
              { name: 'notes-中文.txt', size: 88 },
              { name: 'imported-中文.txt', size: 123 }
            ] : [
              { name: 'app-ui-authored.txt', size: 88 },
              { name: 'notes-中文.txt', size: 88 }
            ] });
          }
          return Promise.resolve({ ok: true, ...identity(), inputRevision: f.inputRevision });
        },
        desktopSelectFile(body) {
          const copy = JSON.parse(JSON.stringify(body));
          f.calls.push({ operation: 'desktopSelectFile', body: copy });
          if (f.cancelNextSelectFile) {
            f.cancelNextSelectFile = false;
            return Promise.resolve({ ok: false, canceled: true });
          }
          f.inputRevision += 1;
          f.imported = true;
          f.lastSelectResponse = { ok: true, ...identity(), inputRevision: f.inputRevision, name: 'imported-中文.txt' };
          return Promise.resolve(f.lastSelectResponse);
        },
        dispatchTask(payload) {
          const copy = JSON.parse(JSON.stringify(payload));
          f.calls.push({ operation: 'dispatchTask', payload: copy });
          f.taskResponses += 1;
          return Promise.resolve({ ok: true, task: {
            id: 'desktop-task-fixture-' + f.taskResponses,
            botId: copy.botId,
            hostId: copy.hostId,
            screenDriverId: 'linux-desktop',
            instruction: copy.instruction
          } });
        }
      };
    })();
  `;

  const initialState = {
    botId,
    hostId: 'fixture-host',
    screenDriverId: 'linux-desktop',
    screenId: 'fixture-screen',
    generation: 1,
    inputRevision: 3,
    running: true,
    owner: 'human',
    loading: false,
    busy: false,
    available: true,
    configured: true,
    desktopEnabled: true,
    cleanupRequired: false,
    permissionRevision: 1,
    files: [
      { name: 'app-ui-authored.txt', size: 88 },
      { name: 'notes-中文.txt', size: 88 }
    ],
    draftText: '',
    taskDraft: '',
    error: '',
    actionNotice: '',
    statusAt: Date.now(),
    captureAt: Date.now(),
    shot: {
      botId,
      hostId: 'fixture-host',
      screenDriverId: 'linux-desktop',
      screenId: 'fixture-screen',
      generation: 1,
      inputRevision: 3,
      width: 1280,
      height: 820,
      dataUrl: image
    }
  };

  const initScript = `
    (() => {
      const f = window.__desktopFixture;
      const root = document.querySelector('#desktop-root');
      const api = window.OpenBotDesktop;
      const bot = { id: f.botId, name: 'Desktop polish fixture', executionLocation: 'node' };
      const state = api.stateFor(f.botId);
      Object.assign(state, ${quoteJson(initialState)});
      try { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); } catch (_) {}
      f.state = state;
      f.bot = bot;
      f.render = () => {
        root.innerHTML = api.html({ bot, state });
        api.bind(root, bot, { state, rerender: f.render });
      };
      f.beginCapture = () => api.capture(state, f.render);
      f.render();
    })();
  `;
  const html = `<!doctype html>
    <html lang="zh-CN">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>OpenBot desktop polish fixture</title>
        <link rel="stylesheet" href="${rendererCss}">
        <style>
          :root { --bg: #10141b; --bg-panel: #1a212b; --bg-side: #141a22; --text: #edf2f8; --text-2: #c9d3e0; --text-3: #8f9bad; --accent: #668dff; --ok: #6cc48b; --danger: #f07870; --border: #384352; --border-soft: #2b3441; --radius-card: 12px; }
          * { box-sizing: border-box; }
          html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
          body { overflow: auto; }
          .fixture-shell { display: grid; grid-template-columns: 248px minmax(0, 1fr); gap: 22px; min-height: 100vh; padding: 24px; }
          .fixture-side { padding: 18px; border: 1px solid var(--border-soft); border-radius: 12px; background: #161c25; align-self: start; }
          .fixture-side h1 { margin: 0 0 9px; font-size: 16px; }
          .fixture-side p { margin: 0; color: var(--text-3); font-size: 12px; line-height: 1.6; }
          .fixture-side .fixture-state { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--border-soft); color: var(--text-2); font-size: 12px; line-height: 1.8; }
          .fixture-main { min-width: 0; max-width: 920px; }
          button, select, textarea, input { font: inherit; }
          button, select { color: var(--text); }
          .btn { border: 1px solid var(--border); border-radius: 7px; background: var(--bg-side); color: var(--text-2); cursor: pointer; }
          .btn:disabled { opacity: .46; cursor: default; }
          .btn:focus-visible, select:focus-visible, textarea:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
          @media (max-width: 760px) { .fixture-shell { grid-template-columns: 1fr; padding: 12px; } .fixture-side { display: none; } }
        </style>
      </head>
      <body>
        <div class="fixture-shell">
          <aside class="fixture-side"><h1>OpenBot UI fixture</h1><p>真实 renderer DOM · 受控 desktop bridge</p><div class="fixture-state">1440×940 / 1280×820<br>Linux desktop preview<br>UTF-8 中文可读性</div></aside>
          <main class="fixture-main"><div id="desktop-root"></div></main>
        </div>
        <script>window.grokbot = { uiLanguage: ${JSON.stringify(locale)} };</script>
        <script src="${rendererI18n}"></script>
        <script>${bridgeScript}</script>
        <script src="${rendererJs}"></script>
        <script>${initScript}</script>
      </body>
    </html>`;
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  return { dir, profile };
}

async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  const fixture = createFixture();
  let app;
  let page;
  let windowHandle;
  let appPid = null;
  let appExit = null;
  let forcedClose = false;
  let failure = null;
  const screenshotPaths = [];

  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const executablePath = require(path.join(root, 'node_modules/electron'));
    const args = ['--user-data-dir=' + fixture.profile, fixture.dir];
    app = await _electron.launch({ executablePath, args, cwd: root, env, timeout: 45000 });
    appPid = app.process()?.pid || null;
    app.process()?.once('exit', (code, signal) => { appExit = { code, signal }; });
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', error => consoleErrors.push(error.message));
    page.on('crash', () => consoleErrors.push('renderer crashed'));
    windowHandle = await app.browserWindow(page);
    await page.waitForSelector('[data-ob-desktop][data-bot-id="' + botId + '"]');
    await page.waitForFunction(() => {
      const image = document.querySelector('[data-ob-desktop-img]');
      return image && image.complete && image.naturalWidth > 0;
    });

    const image = () => page.locator('[data-ob-desktop-img]');
    const calls = () => page.evaluate(() => window.__desktopFixture.calls);
    const resetCalls = () => page.evaluate(() => window.__desktopFixture.resetCalls());
    const inputCalls = async () => (await calls()).filter(item => item.operation === 'input');

    // Let the initial real bind settle before starting the controlled capture.
    // A slow Electron launch can cross the renderer's 1.5 s initial-status
    // threshold and leave that first capture held; drain that real request
    // before starting the capture used by the click race.
    await page.waitForFunction(() => {
      const fixture = window.__desktopFixture;
      const state = fixture.state;
      return state && !state.busy && !state.pendingClick &&
        ((!state.loading) || fixture.calls.some(item => item.operation === 'capture'));
    });
    await page.evaluate(() => {
      const fixture = window.__desktopFixture;
      if (fixture.state.loading && !fixture.resolveHeldCapture()) throw new Error('initial capture was not held');
    });
    await page.waitForFunction(() => {
      const state = window.__desktopFixture.state;
      return state && !state.loading && !state.busy && !state.pendingClick;
    });
    await resetCalls();
    await page.evaluate(() => {
      const fixture = window.__desktopFixture;
      fixture.holdNextCapture = true;
      fixture.beginCapture();
    });
    await page.waitForFunction(() => window.__desktopFixture.calls.some(item => item.operation === 'capture'));
    let box = await image().boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0, 'fixture image has a clickable box');
    await page.mouse.click(box.x + box.width * .34, box.y + box.height * .42);
    await page.evaluate(() => { if (!window.__desktopFixture.resolveHeldCapture()) throw new Error('capture was not held'); });
    await waitFor(async () => (await inputCalls()).length === 1, 5000);
    const singleInputs = await inputCalls();
    check('capture returning during the 500 ms single-click interval preserves exactly one input',
      singleInputs.length === 1 && singleInputs[0].action?.type === 'click' && singleInputs[0].action.clickCount === 1);
    // Keep document.hidden=true so the 2 s poll cannot race the click cases;
    // the capture completion itself must update the current binding.
    await page.waitForSelector('[data-ob-desktop-img]');

    // Use actual Playwright mouse double-click semantics. The first click's
    // timer is cancelled by the second click, so only one double-click input
    // should reach the controlled bridge.
    await resetCalls();
    await waitFor(() => page.evaluate(() => {
      const state = window.__desktopFixture.state;
      return !state.busy && !state.loading && state.shot && state.shot.inputRevision === state.inputRevision;
    }));
    box = await image().boundingBox();
    assert.ok(box, 'fixture image remains mounted after the single click');
    await page.mouse.dblclick(box.x + box.width * .54, box.y + box.height * .48, { delay: 35 });
    await waitFor(async () => (await inputCalls()).length === 1, 5000);
    const doubleInputs = await inputCalls();
    await wait(120);
    check('a real double-click sends exactly one double-click input',
      doubleInputs.length === 1 && doubleInputs[0].action?.type === 'click' && doubleInputs[0].action.clickCount === 2);
    check('double-click does not leave an extra delayed single-click input', (await inputCalls()).length === 1);
    await page.waitForSelector('[data-ob-desktop-img]');

    // Unknown input receipt: the renderer clears the stale frame, captures a
    // new observation, then keeps the explanatory notice visible.
    await resetCalls();
    await page.evaluate(() => { window.__desktopFixture.unknownInputNext = true; });
    await page.locator('[data-ob-desktop-text]').fill('未知回执测试 UTF-8 中文');
    await page.locator('[data-ob-desktop-send-text]').click();
    await waitFor(() => page.evaluate(() => {
      const state = window.__desktopFixture.state;
      return state.actionNotice && state.shot && state.shot.dataUrl && !state.busy && !state.loading;
    }));
    await page.waitForSelector('[data-ob-desktop-img]');
    check('unknown input receipt remains visible after the follow-up capture',
      await page.locator('.ob-desktop-meta .error').isVisible() &&
      /未知输入回执/.test(await page.locator('.ob-desktop-meta').innerText()) &&
      /操作可能已执行|operation may have run/i.test(await page.locator('.ob-desktop-meta').innerText()));

    // Exercise the real backoff path. A capture disconnect clears the old
    // frame and disables input; after the renderer's actual 4 s recovery poll,
    // only status then capture may run. The fixture never reopens, takes over,
    // or repeats an input operation during recovery.
    await page.evaluate(() => {
      const f = window.__desktopFixture;
      f.resetCalls();
      f.failNextCapture = true;
      f.state.actionNotice = '';
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => page.evaluate(() => {
      const state = window.__desktopFixture.state;
      return state.recoveryNeeded === true && !state.shot && !state.busy && !state.loading;
    }), 5000);
    const disconnectedCalls = await calls();
    const disconnectedRuntime = await page.locator('.ob-desktop-runtime').innerText();
    const disconnectedPlaceholder = await page.locator('.ob-desktop-placeholder').innerText();
    check('capture disconnect shows connection recovery and clears the old frame',
      /连接待恢复|Connection recovery needed/.test(disconnectedRuntime) && await image().count() === 0);
    check('recovery placeholder uses truthful recovery copy',
      /等待桌面连接恢复|Waiting for desktop reconnection/.test(disconnectedPlaceholder) &&
      !/云桌面尚未启动|Cloud desktop is not running/.test(disconnectedPlaceholder));
    check('capture disconnect disables old-frame input controls',
      await page.locator('[data-ob-desktop-text]').isDisabled() &&
      await page.locator('[data-ob-desktop-send-text]').isDisabled() &&
      await page.locator('[data-ob-desktop-send-key]').isDisabled() &&
      await page.locator('[data-ob-desktop-import]').isDisabled());
    check('capture disconnect made no implicit open or input request',
      disconnectedCalls.some(item => item.operation === 'capture') &&
      !disconnectedCalls.some(item => item.operation === 'open' || item.operation === 'input'));
    await windowHandle.evaluate(w => w.setContentSize(1280, 820));
    await page.waitForFunction(() => innerWidth === 1280 && innerHeight === 820);
    const recoveryScreenshot = path.join(evidence, 'desktop-polish-recovery-1280x820.png');
    await page.screenshot({ path: recoveryScreenshot });
    screenshotPaths.push(recoveryScreenshot);
    const beforeRecoveryPoll = disconnectedCalls.length;
    await waitFor(() => page.evaluate(() => {
      const state = window.__desktopFixture.state;
      return state.recoveryNeeded === false && !!state.shot && !state.busy && !state.loading;
    }), 9000);
    const recoveredCalls = await calls();
    const recoveryPoll = recoveredCalls.slice(beforeRecoveryPoll).map(item => item.operation);
    check('real recovery poll performs status then capture after the 4 s backoff',
      recoveryPoll[0] === 'status' && recoveryPoll[1] === 'capture' && recoveryPoll.length === 2);
    check('recovery restores the frame without replaying open or input',
      await image().count() === 1 && !recoveredCalls.some(item => item.operation === 'open' || item.operation === 'input'));
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForSelector('[data-ob-desktop-img]');

    // The import path uses the renderer's real desktopSelectFile bridge,
    // followed by a files refresh and an observation capture. The second
    // click is a controlled cancellation and must leave the UI error-free.
    await resetCalls();
    const revisionBeforeImport = await page.evaluate(() => window.__desktopFixture.state.inputRevision);
    await page.locator('[data-ob-desktop-import]').click();
    await waitFor(() => page.evaluate(() => {
      const f = window.__desktopFixture;
      return !f.state.busy && f.state.files.some(file => file.name === 'imported-中文.txt') && /已导入|Imported/.test(f.state.filesNotice);
    }));
    const importResult = await page.evaluate(() => {
      const f = window.__desktopFixture;
      return {
        selectCall: f.calls.find(item => item.operation === 'desktopSelectFile'),
        response: f.lastSelectResponse,
        state: { inputRevision: f.state.inputRevision, filesNotice: f.state.filesNotice }
      };
    });
    const importedNames = await page.locator('.ob-desktop-file-name').allTextContents();
    check('desktopSelectFile sends the complete current desktop identity',
      importResult.selectCall && importResult.selectCall.body.botId === botId &&
      importResult.selectCall.body.hostId === 'fixture-host' &&
      importResult.selectCall.body.screenDriverId === 'linux-desktop' &&
      importResult.selectCall.body.screenId === 'fixture-screen' &&
      importResult.selectCall.body.generation === 1 &&
      importResult.selectCall.body.inputRevision === revisionBeforeImport);
    check('successful import applies the new revision/name and refreshes the file list',
      importResult.response && importResult.response.ok === true &&
      importResult.response.inputRevision === revisionBeforeImport + 1 &&
      importResult.response.name === 'imported-中文.txt' &&
      importResult.state.inputRevision === revisionBeforeImport + 1 &&
      importedNames.includes('imported-中文.txt') && /(?:已导入|Imported) imported-中文\.txt/.test(importResult.state.filesNotice));
    await page.evaluate(() => { window.__desktopFixture.cancelNextSelectFile = true; window.__desktopFixture.resetCalls(); });
    await page.locator('[data-ob-desktop-import]').click();
    await waitFor(() => page.evaluate(() => {
      const f = window.__desktopFixture;
      return !f.state.busy && f.calls.some(item => item.operation === 'desktopSelectFile');
    }));
    const cancelResult = await page.evaluate(() => {
      const f = window.__desktopFixture;
      return { call: f.calls.find(item => item.operation === 'desktopSelectFile'), error: f.state.error, notice: f.state.filesNotice };
    });
    check('cancelled import produces no error and keeps the prior import notice',
      cancelResult.call && cancelResult.error === '' && /(?:已导入|Imported) imported-中文\.txt/.test(cancelResult.notice) &&
      await page.locator('.ob-desktop-meta .error').count() === 0);

    // Dispatch through the real task input. The controlled response carries
    // the submitted identity, and a fresh DOM render must retain the receipt.
    await resetCalls();
    const taskInstruction = '打开编辑器并核对 imported-中文.txt';
    await page.locator('[data-ob-desktop-task]').fill(taskInstruction);
    await page.locator('[data-ob-desktop-dispatch]').click();
    await waitFor(() => page.locator('[data-ob-desktop-task-status]').innerText().then(text => /任务已提交|Task submitted/.test(text)));
    const taskResult = await page.evaluate(() => {
      const f = window.__desktopFixture;
      return { call: f.calls.find(item => item.operation === 'dispatchTask'), taskNotice: f.state.taskNotice };
    });
    check('dispatchTask submits the current Bot and host identity',
      taskResult.call && taskResult.call.payload.botId === botId &&
      taskResult.call.payload.hostId === 'fixture-host' &&
      taskResult.call.payload.mode === 'desktop' &&
      taskResult.call.payload.instruction === taskInstruction);
    check('task submitted receipt remains visible after a fresh DOM render',
      /任务已提交|Task submitted/.test(taskResult.taskNotice));
    await page.evaluate(() => window.__desktopFixture.render());
    await waitFor(() => page.locator('[data-ob-desktop-task-status]').innerText().then(text => /任务已提交|Task submitted/.test(text)));
    check('new task DOM continues to show the submitted receipt',
      /任务已提交|Task submitted/.test(await page.locator('[data-ob-desktop-task-status]').innerText()));

    // Capture evidence at both requested viewport sizes before deliberately
    // removing the frame for the no-screenshot close check.
    await page.evaluate(() => window.scrollTo(0, 0));
    for (const size of [{ width: 1440, height: 940 }, { width: 1280, height: 820 }]) {
      await windowHandle.evaluate((w, value) => w.setContentSize(value.width, value.height), size);
      const actual = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      if (actual.width !== size.width || actual.height !== size.height) {
        await windowHandle.evaluate((w, value) => w.setContentSize(value.width, value.height), {
          width: size.width + size.width - actual.width,
          height: size.height + size.height - actual.height
        });
      }
      await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, size);
      await page.evaluate(() => window.scrollTo(0, 0));
      const filename = 'desktop-polish-' + size.width + 'x' + size.height + '.png';
      const targetPath = path.join(evidence, filename);
      await page.screenshot({ path: targetPath });
      screenshotPaths.push(targetPath);
      const layout = await page.evaluate(() => {
        const card = document.querySelector('[data-ob-desktop]');
        const image = document.querySelector('[data-ob-desktop-img]');
        const sections = [...document.querySelectorAll('.ob-desktop-head, .ob-desktop-toolbar, .ob-desktop-frame, .ob-desktop-meta, .ob-desktop-controls, .ob-desktop-input-row, .ob-desktop-files, .ob-desktop-task')];
        const boxes = sections.map(node => node.getBoundingClientRect());
        return {
          viewport: { width: innerWidth, height: innerHeight },
          horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
          card: card?.getBoundingClientRect().toJSON(),
          image: image?.getBoundingClientRect().toJSON(),
          verticalScrollable: document.documentElement.scrollHeight > innerHeight + 1,
          sectionsInFlow: boxes.every((box, index) => index === 0 || box.top + 1 >= boxes[index - 1].bottom),
          closeVisible: !!document.querySelector('[data-ob-desktop-close]') && !document.querySelector('[data-ob-desktop-close]').hidden,
          controlsReachable: [...document.querySelectorAll('[data-ob-desktop-close], [data-ob-desktop-send-key], [data-ob-desktop-send-text]')].every(node => !node.disabled)
        };
      });
      check(size.width + 'x' + size.height + ' desktop card has no horizontal overflow', layout.horizontalOverflow <= 1);
      check(size.width + 'x' + size.height + ' desktop frame stays inside the viewport horizontally',
        layout.image && layout.image.left >= 0 && layout.image.right <= layout.viewport.width + 1);
      check(size.width + 'x' + size.height + ' desktop sections remain in readable vertical flow', layout.sectionsInFlow);
      check(size.width + 'x' + size.height + ' primary controls remain enabled with a current frame', layout.closeVisible && layout.controlsReachable);
      check(size.width + 'x' + size.height + ' desktop card is either fully visible or vertically scrollable',
        !layout.card || layout.card.bottom <= layout.viewport.height + 1 || layout.verticalScrollable);
      if (layout.verticalScrollable) {
        const fullPath = path.join(evidence, 'desktop-polish-' + size.width + 'x' + size.height + '-full.png');
        await page.screenshot({ path: fullPath, fullPage: true });
        screenshotPaths.push(fullPath);
      }
    }

    // No screenshot is available, but a running session must still expose a
    // usable close action. This is a real DOM click, not a direct API call.
    await page.evaluate(() => {
      const state = window.__desktopFixture.state;
      state.shot = null;
      state.captureAt = 0;
      state.loading = true;
      state.busy = false;
      state.error = '';
      window.__desktopFixture.render();
    });
    await page.waitForSelector('[data-ob-desktop-close]');
    const close = page.locator('[data-ob-desktop-close]');
    check('no-screenshot close button remains visible and enabled', await close.isVisible() && await close.isEnabled());
    await resetCalls();
    await close.click();
    await waitFor(async () => (await calls()).some(item => item.operation === 'close'));
    await waitFor(() => page.evaluate(() => window.__desktopFixture.state.running === false));
    const closeCalls = (await calls()).filter(item => item.operation === 'close');
    check('no-screenshot close click sends exactly one close request', closeCalls.length === 1);
    check('closing the frame-less session leaves the desktop card mounted',
      await page.locator('[data-ob-desktop][data-bot-id="' + botId + '"]').count() === 1 &&
      await page.locator('[data-ob-desktop-open]').isVisible());

    check('fixture produced no page or console errors', consoleErrors.length === 0);
  } catch (error) {
    failure = { name: error.name, message: error.message, stack: error.stack };
    console.error('FAIL desktop-polish-ui: ' + error.stack);
  } finally {
    try {
      if (page && !page.isClosed()) await page.evaluate(() => window.close());
    } catch (_) {}
    await waitFor(async () => !!appExit, 5000).catch(() => {});
    if (app && !appExit) {
      forcedClose = true;
      try { await app.close(); } catch (_) {}
      await waitFor(async () => !!appExit, 5000).catch(() => {});
    }
    const screenshots = screenshotPaths.map(file => ({
      path: file,
      exists: fs.existsSync(file),
      bytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
      sha256: fs.existsSync(file) ? sha256(file) : null,
      dimensions: pngDimensions(file)
    }));
    const receipt = {
      ok: !failure && !!appExit && appExit.code === 0 && !forcedClose && consoleErrors.length === 0,
      locale,
      checks,
      source: sourceFiles.map(file => ({ path: file, sha256: sha256(file) })),
      screenshots,
      consoleErrors,
      app: { pid: appPid, exit: appExit, forcedClose },
      fixture: 'isolated Electron/Chromium DOM with controlled desktopRequest',
      error: failure
    };
    fs.writeFileSync(path.join(evidence, 'desktop-polish-ui.receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    try { fs.rmSync(fixture.dir, { recursive: true, force: true }); } catch (_) {}
    if (!receipt.ok) process.exitCode = 1;
    console.log('RECEIPT ' + path.join(evidence, 'desktop-polish-ui.receipt.json'));
  }
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
