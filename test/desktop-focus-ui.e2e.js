'use strict';

// Bounded acceptance for bindDesktopFocusFallback. The fallback function is
// extracted from the shipped renderer/index.html at test runtime; it is never
// copied into this test. The fixture loads the real desktop renderer/CSS and
// uses a controlled bridge in an isolated Electron profile. It never starts
// the canonical App, cloud node, model provider, or a real user home.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = path.resolve(
  process.env.OPENBOT_DESKTOP_FOCUS_EVIDENCE ||
    path.join(root, '..', 'native-mainline-evidence', '20261020-desktop-refinement', 'focus-ui')
);
const botId = 'desktop-focus-fixture';
const locale = process.env.OPENBOT_DESKTOP_UI_LOCALE === 'en' ? 'en' : 'zh-CN';
const indexPath = path.join(root, 'renderer', 'index.html');
const desktopJsPath = path.join(root, 'renderer', 'openbot-desktop.js');
const desktopCssPath = path.join(root, 'renderer', 'openbot-desktop.css');
const i18nPath = path.join(root, 'renderer', 'openbot-i18n.js');
const sourceFiles = [indexPath, desktopJsPath, desktopCssPath, i18nPath];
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
const check = (checks, name, condition) => {
  assert.ok(condition, name);
  checks.push(name);
  console.log('PASS ' + name);
};

function focusFallbackSource() {
  const source = fs.readFileSync(indexPath, 'utf8');
  const start = source.indexOf('function bindDesktopFocusFallback');
  const end = source.indexOf('\nfunction bindScreenWorkspace', start);
  const trMatch = source.match(/function tr\(zh, en, params\)\{[^\n]+\}/);
  assert.ok(start >= 0 && end > start, 'renderer/index.html exposes the focus fallback source');
  assert.ok(trMatch, 'renderer/index.html exposes the global translation helper');
  return { source, functionSource: source.slice(start, end).trim(), trSource: trMatch[0] };
}

function fixtureSvg() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="1280" height="820" viewBox="0 0 1280 820">
      <rect width="1280" height="820" fill="#11151d"/>
      <rect width="1280" height="40" fill="#26303b"/>
      <text x="22" y="27" fill="#eef3fa" font-family="sans-serif" font-size="18">Applications   Places   OpenBot Linux Desktop</text>
      <rect x="42" y="78" width="370" height="650" rx="8" fill="#202936" stroke="#465365"/>
      <text x="70" y="120" fill="#f3f6fb" font-family="sans-serif" font-size="23" font-weight="600">Files</text>
      <text x="70" y="171" fill="#c9d4e2" font-family="sans-serif" font-size="18">/home/desktop/Workspace</text>
      <rect x="70" y="200" width="314" height="48" rx="5" fill="#2d3a4b"/>
      <text x="88" y="231" fill="#e6edf7" font-family="sans-serif" font-size="18">focus-fixture.txt</text>
      <text x="70" y="695" fill="#a4b0bf" font-family="sans-serif" font-size="16">1 file · 88 B</text>
      <rect x="448" y="78" width="790" height="650" rx="8" fill="#fcfcfc" stroke="#465365"/>
      <rect x="448" y="78" width="790" height="58" rx="8" fill="#e5e8ec"/>
      <circle cx="477" cy="107" r="8" fill="#db6b65"/><circle cx="502" cy="107" r="8" fill="#e2ad55"/><circle cx="527" cy="107" r="8" fill="#6bbf73"/>
      <text x="570" y="114" fill="#30343a" font-family="sans-serif" font-size="21">Mousepad — focus-fixture.txt</text>
      <text x="480" y="186" fill="#20242a" font-family="monospace" font-size="24">OpenBot App 云桌面验收</text>
      <text x="480" y="230" fill="#20242a" font-family="monospace" font-size="23">受控截图夹具 · UTF-8 中文。</text>
      <text x="480" y="274" fill="#20242a" font-family="monospace" font-size="23">modal focus and edge mapping</text>
      <text x="480" y="700" fill="#707984" font-family="sans-serif" font-size="17">Linux desktop · controlled focus fixture</text>
    </svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

function createFixture(functionSource, trSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-desktop-focus-ui-'));
  const profile = path.join(dir, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const rendererJs = pathToFileURL(desktopJsPath).href;
  const rendererCss = pathToFileURL(desktopCssPath).href;
  const rendererI18n = pathToFileURL(i18nPath).href;
  const image = fixtureSvg();
  const packageJson = { name: 'openbot-desktop-focus-fixture', version: '1.0.0', private: true, main: 'main.cjs' };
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
        frame: false,
        show: true,
        title: 'OpenBot desktop focus fixture',
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }
      });
      await windowRef.loadFile(path.join(__dirname, 'index.html'));
    });
    app.on('window-all-closed', () => app.quit());
    app.on('before-quit', () => { windowRef = null; });
  `);

  const identity = `
    const identity = {
      botId: f.botId, hostId: 'fixture-host', screenDriverId: 'linux-desktop',
      screenId: 'fixture-screen', generation: 1, running: true, owner: 'human',
      available: true, configured: true, desktopEnabled: true, cleanupRequired: false
    };
  `;
  const bridgeScript = `
    (() => {
      const f = window.__focusFixture = {
        botId: ${JSON.stringify(botId)}, image: ${JSON.stringify(image)}, inputRevision: 3, calls: [],
        frameFor(revision) { return { botId: this.botId, hostId: 'fixture-host', screenDriverId: 'linux-desktop', screenId: 'fixture-screen', generation: 1, inputRevision: revision, width: 1280, height: 820, dataUrl: this.image }; },
        resetCalls() { this.calls.length = 0; },
        render: null,
        state: null
      };
      window.OpenBotBridge = {
        desktopRequest(body) {
          f.calls.push(JSON.parse(JSON.stringify(body)));
          ${identity}
          if (body.operation === 'input') {
            f.inputRevision += 1;
            return Promise.resolve({ ok: true, ...identity, inputRevision: f.inputRevision });
          }
          if (body.operation === 'capture') return Promise.resolve({ ok: true, shot: f.frameFor(f.inputRevision) });
          return Promise.resolve({ ok: true, ...identity, inputRevision: f.inputRevision });
        }
      };
    })();
  `;
  const initialState = {
    botId, hostId: 'fixture-host', screenDriverId: 'linux-desktop', screenId: 'fixture-screen',
    generation: 1, inputRevision: 3, running: true, owner: 'human', loading: false, busy: false,
    available: true, configured: true, desktopEnabled: true, cleanupRequired: false, permissionRevision: 1,
    files: [{ name: 'focus-fixture.txt', size: 88 }], draftText: '', taskDraft: '', error: '', actionNotice: '',
    statusAt: Date.now(), captureAt: Date.now(), shot: {
      botId, hostId: 'fixture-host', screenDriverId: 'linux-desktop', screenId: 'fixture-screen', generation: 1,
      inputRevision: 3, width: 1280, height: 820, dataUrl: image
    }
  };
  const initScript = `
    (() => {
      const f = window.__focusFixture, root = document.querySelector('#desktop-root');
      const api = window.OpenBotDesktop, bot = { id: f.botId, name: 'Focus fixture', executionLocation: 'node' };
      const state = api.stateFor(f.botId); Object.assign(state, ${JSON.stringify(initialState)});
      try { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); } catch (_) {}
      f.state = state; f.bot = bot;
      f.render = () => {
        root.innerHTML = api.html({ bot, state });
        api.bind(root, bot, { state, rerender: f.render });
        bindDesktopFocusFallback(root, bot);
      };
      f.render();
    })();
  `;
  const html = `<!doctype html>
    <html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>OpenBot desktop focus fixture</title><link rel="stylesheet" href="${rendererCss}">
      <style>
        :root { --bg:#10141b; --bg-panel:#1a212b; --bg-side:#141a22; --text:#edf2f8; --text-2:#c9d3e0; --text-3:#8f9bad; --accent:#668dff; --ok:#6cc48b; --danger:#f07870; --border:#384352; --border-soft:#2b3441; --radius-card:12px; }
        * { box-sizing:border-box; } html,body { margin:0; min-height:100%; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
        body { overflow:auto; } #desktop-root { min-width:0; max-width:1200px; margin:0 auto; padding:24px; }
        button,select,textarea,input { font:inherit; } button,select { color:var(--text); }
        .btn { border:1px solid var(--border); border-radius:7px; background:var(--bg-side); color:var(--text-2); cursor:pointer; }
        .btn:disabled { opacity:.46; cursor:default; }
        .btn:focus-visible,select:focus-visible,textarea:focus-visible,input:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
      </style>
    </head><body><main id="desktop-root"></main>
      <script>window.grokbot = { uiLanguage: ${JSON.stringify(locale)} };</script>
      <script src="${rendererI18n}"></script><script>${bridgeScript}</script><script src="${rendererJs}"></script><script>${trSource}</script><script>${functionSource}</script><script>${initScript}</script>
    </body></html>`;
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  return { dir, profile };
}

async function main() {
  fs.mkdirSync(evidence, { recursive: true });
  const checks = [], consoleErrors = [], screenshotPaths = [];
  const { source, functionSource, trSource } = focusFallbackSource();
  const fixture = createFixture(functionSource, trSource);
  let app, page, windowHandle, appExit = null, appPid = null, forcedClose = false, failure = null;
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const executablePath = require(path.join(root, 'node_modules/electron'));
    app = await _electron.launch({ executablePath, args: ['--user-data-dir=' + fixture.profile, fixture.dir], cwd: root, env, timeout: 45000 });
    appPid = app.process()?.pid || null;
    app.process()?.once('exit', (code, signal) => { appExit = { code, signal }; });
    page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', error => consoleErrors.push(error.message));
    page.on('crash', () => consoleErrors.push('renderer crashed'));
    windowHandle = await app.browserWindow(page);
    await page.waitForSelector('[data-ob-desktop-focus]');
    const focusButton = page.locator('[data-ob-desktop-focus]');
    check(checks, 'focus fallback button is enabled with a current frame', await focusButton.isEnabled());
    await focusButton.click();
    const modal = page.locator('[data-ob-desktop-focus-modal="' + botId + '"]');
    await modal.waitFor();
    check(checks, 'focus view is a dialog with a programmatic title',
      await modal.getAttribute('role') === 'dialog' && await modal.getAttribute('aria-modal') === 'true' &&
      !!(await modal.getAttribute('aria-labelledby')) && await modal.locator('#' + await modal.getAttribute('aria-labelledby')).count() === 1);
    check(checks, 'focus modal exposes the complete desktop preview and controls',
      await modal.locator('[data-ob-desktop-focus-frame] img').count() === 1 &&
      await modal.locator('[data-ob-desktop-focus-close]').isVisible() &&
      await modal.locator('[data-ob-desktop-focus-text]').isVisible());

    await page.screenshot({ path: path.join(evidence, 'focus-modal-1440x940.png') });
    screenshotPaths.push(path.join(evidence, 'focus-modal-1440x940.png'));
    await windowHandle.evaluate((w, size) => w.setContentSize(size.width, size.height), { width: 1280, height: 820 });
    await page.waitForFunction(() => innerWidth === 1280 && innerHeight === 820);
    await page.screenshot({ path: path.join(evidence, 'focus-modal-1280x820.png') });
    screenshotPaths.push(path.join(evidence, 'focus-modal-1280x820.png'));

    const focusControl = modal.locator('[data-focus-forward="control"]');
    const closeButton = modal.locator('[data-ob-desktop-focus-close]');
    const textSend = modal.locator('[data-ob-desktop-focus-send-text]');
    await focusControl.focus();
    await page.keyboard.press('Shift+Tab');
    check(checks, 'Shift+Tab from the first forwarded control reaches modal close', await closeButton.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Shift+Tab');
    check(checks, 'Shift+Tab wraps from modal close to the last control', await textSend.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Tab');
    check(checks, 'Tab wraps from the last modal control to the first control', await closeButton.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Tab');
    check(checks, 'Tab continues through the modal focus order', await focusControl.evaluate(node => node === document.activeElement));

    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'detached' });
    check(checks, 'Escape closes focus view and restores opener focus', await focusButton.evaluate(node => node === document.activeElement));
    await focusButton.click();
    await modal.waitFor();

    const frame = modal.locator('[data-ob-desktop-focus-frame]');
    const enlarged = frame.locator('img');
    const frameBox = await frame.boundingBox();
    const imageBox = await enlarged.boundingBox();
    assert.ok(frameBox && imageBox, 'modal frame and image have geometry');
    const gutterX = imageBox.x > frameBox.x + 2 ? frameBox.x + 2 : imageBox.x + imageBox.width + 2;
    await page.evaluate(() => window.__focusFixture.resetCalls());
    await page.mouse.click(gutterX, imageBox.y + imageBox.height / 2);
    await wait(650);
    check(checks, 'clicking the frame gutter does not dispatch an out-of-image input',
      (await page.evaluate(() => window.__focusFixture.calls.filter(item => item.operation === 'input').length)) === 0);
    await page.mouse.click(imageBox.x + imageBox.width / 2, imageBox.y + imageBox.height / 2);
    await waitFor(() => page.evaluate(() => window.__focusFixture.calls.some(item => item.operation === 'input')));
    const input = await page.evaluate(() => window.__focusFixture.calls.find(item => item.operation === 'input'));
    check(checks, 'clicking inside the enlarged image dispatches bounded source coordinates',
      input && input.action && input.action.x >= 0 && input.action.x <= 1280 && input.action.y >= 0 && input.action.y <= 820);

    // A live session can temporarily lose its frame while its capture action
    // remains available. The modal copy and forwarded button must point to
    // that modal control rather than sending the user back to the side panel.
    await page.evaluate(() => {
      const f = window.__focusFixture;
      f.state.recoveryNeeded = true; f.state.error = '连接已断开（fixture）';
      f.state.shot = null; f.state.captureAt = 0; f.state.loading = false; f.state.busy = false;
      f.render();
    });
    await waitFor(() => modal.locator('[data-ob-desktop-focus-frame] .ob-desktop-placeholder').count().then(count => count === 1));
    const recoveryModalText = await modal.locator('[data-ob-desktop-focus-frame]').innerText();
    const recoveryCapture = modal.locator('[data-focus-forward="capture"]');
    check(checks, 'no-image modal directs an available capture to its own refresh control',
      /上方.*刷新预览|Use “Refresh preview” above/.test(recoveryModalText) &&
      await recoveryCapture.isEnabled() && /刷新预览|Refresh preview/.test(await recoveryCapture.innerText()));
    await page.screenshot({ path: path.join(evidence, 'focus-modal-recovery.png') });
    screenshotPaths.push(path.join(evidence, 'focus-modal-recovery.png'));
    await page.evaluate(() => {
      const f = window.__focusFixture;
      f.state.recoveryNeeded = false; f.state.error = ''; f.state.running = true; f.state.owner = 'human';
      f.state.shot = f.frameFor(f.state.inputRevision); f.state.captureAt = Date.now(); f.state.loading = false; f.state.busy = false;
      f.render();
    });
    await waitFor(() => modal.locator('[data-ob-desktop-focus-frame] img').count().then(count => count === 1));

    await page.evaluate(() => {
      const f = window.__focusFixture;
      f.state.running = false; f.state.owner = 'agent'; f.state.shot = null; f.state.captureAt = 0; f.state.loading = false; f.state.busy = false;
      f.render();
    });
    await waitFor(() => modal.locator('[data-ob-desktop-focus-frame] .ob-desktop-placeholder').count().then(count => count === 1));
    check(checks, 'source state loss clears the modal frame instead of leaving a stale screenshot',
      await modal.locator('[data-ob-desktop-focus-frame] img').count() === 0);
    check(checks, 'source state loss disables every forwarded desktop action',
      await focusControl.isDisabled() && await modal.locator('[data-focus-forward="capture"]').isDisabled() &&
      await modal.locator('[data-focus-forward="close"]').isDisabled() &&
      await modal.locator('[data-ob-desktop-focus-send-key]').isDisabled() &&
      await textSend.isDisabled());

    await page.screenshot({ path: path.join(evidence, 'focus-modal-invalid-state.png') });
    screenshotPaths.push(path.join(evidence, 'focus-modal-invalid-state.png'));
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'detached' });
    check(checks, 'Escape still closes a modal after its source card becomes unavailable', true);

    // The cleanup state removes the normal close control and exposes the
    // source card's retry-close action. Reopen the modal through the actual
    // focus button, then verify the forwarded action follows that replacement.
    await page.evaluate(() => {
      const f = window.__focusFixture;
      f.state.running = true; f.state.owner = 'human'; f.state.cleanupRequired = false;
      f.state.recoveryNeeded = false; f.state.error = ''; f.state.shot = f.frameFor(f.state.inputRevision);
      f.state.captureAt = Date.now(); f.state.loading = false; f.state.busy = false; f.render();
    });
    await waitFor(() => focusButton.isEnabled());
    await focusButton.click();
    await modal.waitFor();
    await page.evaluate(() => {
      const f = window.__focusFixture;
      f.state.cleanupRequired = true; f.state.shot = null; f.state.captureAt = 0; f.state.loading = false; f.state.busy = false;
      f.render();
    });
    await waitFor(() => modal.locator('[data-ob-desktop-focus-frame] .ob-desktop-placeholder').count().then(count => count === 1));
    const retryClose = modal.locator('[data-focus-forward="close"]');
    const cleanupModalText = await modal.locator('[data-ob-desktop-focus-frame]').innerText();
    check(checks, 'cleanup-required modal preserves the source cleanup explanation',
      /桌面关闭待确认|Desktop closure unconfirmed/.test(cleanupModalText));
    check(checks, 'cleanup-required modal syncs retry-close text and enabled state',
      await retryClose.isEnabled() && /重试关闭|Retry close/.test(await retryClose.innerText()));
    await page.screenshot({ path: path.join(evidence, 'focus-modal-cleanup.png') });
    screenshotPaths.push(path.join(evidence, 'focus-modal-cleanup.png'));
    await page.evaluate(() => window.__focusFixture.resetCalls());
    await retryClose.click();
    await waitFor(() => page.evaluate(() => window.__focusFixture.calls.filter(item => item.operation === 'close').length === 1));
    check(checks, 'cleanup-required modal retry-close forwards exactly one close request',
      (await page.evaluate(() => window.__focusFixture.calls.filter(item => item.operation === 'close').length)) === 1);
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'detached' });
    check(checks, 'fixture produced no page or console errors', consoleErrors.length === 0);
  } catch (error) {
    failure = { name: error.name, message: error.message, stack: error.stack };
    console.error('FAIL desktop-focus-ui: ' + error.stack);
  } finally {
    try { if (page && !page.isClosed()) await page.evaluate(() => window.close()); } catch (_) {}
    await waitFor(async () => !!appExit, 5000).catch(() => {});
    if (app && !appExit) {
      forcedClose = true;
      try { await app.close(); } catch (_) {}
      await waitFor(async () => !!appExit, 5000).catch(() => {});
    }
    const screenshots = screenshotPaths.map(file => ({ path: file, exists: fs.existsSync(file), bytes: fs.existsSync(file) ? fs.statSync(file).size : 0, sha256: fs.existsSync(file) ? sha256(file) : null, dimensions: pngDimensions(file) }));
    const receipt = {
      ok: !failure && !!appExit && appExit.code === 0 && !forcedClose && consoleErrors.length === 0,
      locale,
      checks,
      source: sourceFiles.map(file => ({ path: file, sha256: sha256(file) })),
      extractedFocusFunctionSha256: crypto.createHash('sha256').update(functionSource).digest('hex'),
      screenshots,
      consoleErrors,
      app: { pid: appPid, exit: appExit, forcedClose },
      fixture: 'isolated Electron/Chromium DOM; actual renderer/index.html function extracted at runtime; controlled desktopRequest',
      error: failure
    };
    fs.writeFileSync(path.join(evidence, 'desktop-focus-ui.receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    try { fs.rmSync(fixture.dir, { recursive: true, force: true }); } catch (_) {}
    if (!receipt.ok) process.exitCode = 1;
    console.log('RECEIPT ' + path.join(evidence, 'desktop-focus-ui.receipt.json'));
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
