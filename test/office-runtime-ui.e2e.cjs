'use strict';

// Full renderer and real Chromium input, with a synthetic Office IPC bridge.
// No Electron, native chooser, install, account, user profile, or model calls.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');
const { appAction } = require('./ui-helpers');

const root = process.env.OPENBOT_UI_ROOT || path.resolve(__dirname, '..');
assert(process.env.OPENBOT_OFFICE_UI_EVIDENCE, 'Set OPENBOT_OFFICE_UI_EVIDENCE to an owned evidence directory');
const out = path.resolve(process.env.OPENBOT_OFFICE_UI_EVIDENCE);
fs.mkdirSync(out, { recursive: true });
const inputs = ['renderer/index.html', 'renderer/openbot-office-runtime.js', 'renderer/openbot-settings.css',
  'renderer/openbot-desktop-plugins.css', 'test/settings-renderer-fixture.cjs', 'test/office-runtime-ui.e2e.cjs'];
const hashes = () => Object.fromEntries(inputs.map(name => [name, createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex')]));
const before = hashes();
const checks = [], errors = [], blockedRequests = [], screenshots = [], geometry = {};
let browser, browserVersion, activePage, currentStep;

const write = (name, value) => fs.writeFileSync(path.join(out, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
const tr = (language, zh, en) => language === 'en' ? en : zh;

async function installOfficeBridge(page, { language, startState = 'missing' }) {
  await page.addInitScript(({ language, startState }) => {
    const key = 'openbot-owned-office-ui-fixture-installed';
    const statusFor = state => ({
      state, sourceState: state, version: '0.1.5', ok: state === 'installed',
      totalBytes: 67_261_855, downloadBytes: 67_261_855, installedBytes: 153_160_461,
    });
    let status = statusFor(localStorage.getItem(key) === 'yes' ? 'installed' : startState);
    let finishDownload, cancelRequested = false;
    const office = window.__officeFixture = {
      requests: [], importMode: 'cancel',
      finishCancel() {
        if (!cancelRequested || !finishDownload) throw new Error('No fixture download cancellation is pending');
        status = statusFor('missing');
        const finish = finishDownload;
        finishDownload = undefined;
        finish({ ok: false, code: 'OFFICE_RUNTIME_ERROR', message: 'Office runtime operation cancelled' });
      },
    };
    const accepted = extra => ({ ok: true, status: { ...status }, ...extra });
    const ready = () => {
      status = statusFor('installed');
      localStorage.setItem(key, 'yes');
      return accepted({ canceled: false });
    };
    const action = async request => {
      office.requests.push(request);
      if (!request || Object.keys(request).length !== 1) throw new Error('Unexpected synthetic Office request');
      switch (request.action) {
        case 'status': return accepted();
        case 'download':
          status = { ...statusFor('missing'), state: 'downloading', bytes: 13_700_000 };
          return new Promise(resolve => { finishDownload = resolve; });
        case 'cancel':
          cancelRequested = true;
          return accepted();
        case 'import':
          if (office.importMode === 'cancel') return accepted({ canceled: true });
          if (office.importMode === 'invalid') return {
            ok: false, code: 'OFFICE_RUNTIME_INTEGRITY',
            message: language === 'en' ? 'The offline package failed verification.' : '离线安装包校验未通过。',
          };
          return ready();
        case 'import-app': return ready();
        default: throw new Error('Unexpected synthetic Office action: ' + request.action);
      }
    };
    // seed() assigns the base bridge in another init script. Chromium does
    // not promise their ordering, so support either installation order.
    let bridge = window.grokbot;
    if (bridge) bridge.officeRuntimeAction = action;
    Object.defineProperty(window, 'grokbot', {
      configurable: true,
      get: () => bridge,
      set: value => { bridge = value; if (bridge) bridge.officeRuntimeAction = action; },
    });
  }, { language, startState });
}

async function newPage(options) {
  const { language, width, colorScheme, startState } = options;
  const page = await browser.newPage({ viewport: { width, height: 880 }, colorScheme, reducedMotion: 'reduce' });
  activePage = page;
  page.setDefaultTimeout(5000);
  await page.route(/^https?:/, route => {
    blockedRequests.push(route.request().url());
    return route.abort();
  });
  await installOfficeBridge(page, { language, startState });
  await seed(page, { root, language, errors });
  return page;
}

async function enterOffice(page, language) {
  await appAction(page, '#btn-settings');
  const tab = page.getByRole('tab', { name: tr(language, '应用连接', 'App connections'), exact: true });
  await tab.click();
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  const section = page.locator('#set-panel-apps #office-runtime-section');
  const card = section.locator('#office-runtime-root');
  await card.getByRole('heading', { name: tr(language, 'Office 文档组件', 'Office documents'), exact: true }).waitFor();
  await page.waitForFunction(() => window.__officeFixture.requests.some(request => request.action === 'status'));
  const labels = {
    download: tr(language, '下载并安装', 'Download and install'),
    import: tr(language, '导入离线包', 'Import offline package'),
    'import-app': tr(language, '从旧版保留', 'Retain from older App'),
    status: tr(language, '检查状态', 'Check status'),
    cancel: tr(language, '取消', 'Cancel'),
  };
  const button = action => card.getByRole('button', { name: labels[action], exact: true });
  return { section, card, button, status: card.locator('.desktop-plugin-status'), message: card.locator('.desktop-plugins-message') };
}

async function step(name, fn) {
  currentStep = name;
  await fn();
  checks.push({ name, ok: true });
  console.log('PASS ' + name);
}

async function statusIs(page, value) {
  await page.waitForFunction(value => document.querySelector('#office-runtime-root .desktop-plugin-status')?.textContent === value, value);
}

async function busyIs(page, value) {
  await page.waitForFunction(value => document.querySelector('#office-runtime-root')?.getAttribute('aria-busy') === String(value), value);
}

async function focused(button) {
  assert.equal(await button.evaluate(element => element === document.activeElement && element.matches(':focus-visible')), true);
}

async function keyboardOrder(page, ui) {
  await ui.button('download').focus();
  await page.keyboard.press('Tab');
  await focused(ui.button('import'));
  await page.keyboard.press('Tab');
  await focused(ui.button('import-app'));
  await page.keyboard.press('Tab');
  await focused(ui.button('status'));
  await page.keyboard.press('Shift+Tab');
  await focused(ui.button('import-app'));
  assert.notEqual(await ui.button('import-app').evaluate(element => getComputedStyle(element).outlineStyle), 'none');
  assert.equal(await ui.status.getAttribute('aria-live'), 'polite');
}

async function snapshot(page, ui, name, { narrow = false, dark = false } = {}) {
  await ui.section.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const fit = await ui.section.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const modal = document.querySelector('#set-mask .settings-modal').getBoundingClientRect();
    const bounds = Array.from(element.querySelectorAll('button')).filter(button => !button.hidden).map(button => {
      const b = button.getBoundingClientRect();
      return { action: button.dataset.officeAction, left: b.left, right: b.right, top: b.top, bottom: b.bottom,
        fits: b.left >= rect.left - 1 && b.right <= rect.right + 1 && button.scrollWidth <= button.clientWidth + 1 };
    });
    return { viewportWidth: innerWidth, viewportHeight: innerHeight, pageWidth: document.documentElement.scrollWidth,
      modalRight: modal.right, section: rect.toJSON(), buttonBounds: bounds, cardBackground: getComputedStyle(element).backgroundColor,
      darkMedia: matchMedia('(prefers-color-scheme: dark)').matches };
  });
  geometry[name] = fit;
  await page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' });
  screenshots.push(name + '.png');
  write(name + '.aria.yml', await ui.section.ariaSnapshot());
  assert.equal(fit.darkMedia, dark, name + ': expected requested color scheme');
  assert.ok(fit.section.top >= -1 && fit.section.bottom <= fit.viewportHeight + 1, name + ': Office card should be visible in the full settings screenshot');
  if (narrow) {
    assert.ok(fit.pageWidth <= fit.viewportWidth && fit.modalRight <= fit.viewportWidth + 1, name + ': settings overflows viewport');
    assert.ok(fit.section.left >= 0 && fit.section.right <= fit.viewportWidth + 1, name + ': Office card overflows viewport');
    assert.ok(fit.buttonBounds.every(button => button.fits), name + ': Office action overflows card: ' + JSON.stringify(fit.buttonBounds));
  }
}

const requests = page => page.evaluate(() => window.__officeFixture.requests.filter(row => row.action !== 'status'));

(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--disable-background-networking'],
  });
  browserVersion = browser.version();

  const en = await newPage({ language: 'en', width: 1440, colorScheme: 'light' });
  let ui = await enterOffice(en, 'en');
  await step('en: uninstalled component has keyboard focus order and light Apps layout', async () => {
    await statusIs(en, 'Not installed');
    assert.equal(await ui.button('cancel').isVisible(), false);
    await keyboardOrder(en, ui);
    await snapshot(en, ui, 'en-light-missing-keyboard');
  });
  await step('en: keyboard download shows progress and only cancellation remains actionable', async () => {
    await ui.button('download').press('Enter');
    await busyIs(en, true);
    await statusIs(en, 'Downloading · 13.7 / 67.3 MB');
    for (const action of ['download', 'import', 'import-app', 'status']) assert.equal(await ui.button(action).isDisabled(), true, action);
    assert.equal(await ui.button('cancel').isEnabled(), true);
    await snapshot(en, ui, 'en-light-downloading');
  });
  await step('en: keyboard cancel waits for settlement, then returns to missing without Ready', async () => {
    await ui.button('cancel').press('Space');
    assert.equal(await ui.button('cancel').isDisabled(), true);
    assert.equal(await ui.message.textContent(), 'Cancelling…');
    await busyIs(en, true);
    assert.deepEqual(await requests(en), [{ action: 'download' }, { action: 'cancel' }]);
    await en.evaluate(() => window.__officeFixture.finishCancel());
    await statusIs(en, 'Not installed');
    await busyIs(en, false);
    assert.equal(await ui.button('cancel').isVisible(), false);
    assert.equal(await ui.button('download').isEnabled(), true);
    assert.match(await ui.message.textContent(), /cancelled/i);
    await en.keyboard.press('Tab');
    assert.equal(await en.locator('#set-mask').evaluate(element => element.contains(document.activeElement)), true);
  });
  await step('en: offline chooser cancellation returns to missing', async () => {
    await ui.button('import').press('Enter');
    await busyIs(en, false);
    await statusIs(en, 'Not installed');
    assert.equal(await ui.message.textContent(), 'Selection cancelled.');
    assert.equal(await ui.button('import').isEnabled(), true);
  });
  await step('en: rejected offline archive shows the error without a false Ready', async () => {
    await en.evaluate(() => { window.__officeFixture.importMode = 'invalid'; });
    await ui.button('import').click();
    await busyIs(en, false);
    await statusIs(en, 'Not installed');
    assert.equal(await ui.message.textContent(), 'The offline package failed verification.');
    assert.equal(await ui.status.getAttribute('data-state'), 'pending');
  });
  await step('en: successful offline import stays Ready after real renderer reload', async () => {
    await en.evaluate(() => { window.__officeFixture.importMode = 'valid'; });
    await ui.button('import').press('Enter');
    await statusIs(en, 'Ready · 0.1.5');
    await busyIs(en, false);
    assert.equal(await ui.message.textContent(), 'The Office component is ready.');
    assert.deepEqual(await requests(en), [{ action: 'download' }, { action: 'cancel' }, { action: 'import' }, { action: 'import' }, { action: 'import' }]);
    await en.reload();
    await en.waitForSelector('#chat-input');
    ui = await enterOffice(en, 'en');
    await statusIs(en, 'Ready · 0.1.5');
    for (const action of ['download', 'import', 'import-app']) assert.equal(await ui.button(action).isDisabled(), true, action);
    assert.equal(await ui.button('status').isEnabled(), true);
    assert.deepEqual(await requests(en), []);
    await snapshot(en, ui, 'en-light-ready-after-reload');
  });
  await en.close();

  const zh = await newPage({ language: 'zh-CN', width: 980, colorScheme: 'dark' });
  ui = await enterOffice(zh, 'zh-CN');
  await step('zh: narrower dark Apps layout keeps all controls inside the card with keyboard focus', async () => {
    await statusIs(zh, '未安装');
    await keyboardOrder(zh, ui);
    await snapshot(zh, ui, 'zh-dark-980-missing-keyboard', { narrow: true, dark: true });
    assert.notEqual(geometry['zh-dark-980-missing-keyboard'].cardBackground, geometry['en-light-missing-keyboard'].cardBackground);
  });
  await step('zh: Enter on old-App import sends only the action and displays Ready', async () => {
    await ui.button('import-app').press('Enter');
    await statusIs(zh, '已就绪 · 0.1.5');
    await busyIs(zh, false);
    assert.equal(await ui.message.textContent(), '文档组件已准备好。');
    assert.deepEqual(await requests(zh), [{ action: 'import-app' }]);
    await snapshot(zh, ui, 'zh-dark-980-old-app-ready', { narrow: true, dark: true });
  });
  await zh.close();

  const invalid = await newPage({ language: 'en', width: 720, colorScheme: 'dark', startState: 'invalid' });
  ui = await enterOffice(invalid, 'en');
  await step('en: invalid preserved install explains recovery, disables writes, and fits a narrow viewport', async () => {
    await statusIs(invalid, 'Verification failed · Existing files preserved');
    assert.equal(await ui.status.getAttribute('data-state'), 'error');
    assert.match(await ui.card.textContent(), /Preserve its files.*not be overwritten automatically/);
    for (const action of ['download', 'import', 'import-app']) assert.equal(await ui.button(action).isDisabled(), true, action);
    assert.equal(await ui.button('cancel').isVisible(), false);
    assert.equal(await ui.button('status').isEnabled(), true);
    const calls = await invalid.evaluate(() => window.__officeFixture.requests.length);
    await ui.button('status').press('Enter');
    await invalid.waitForFunction(calls => window.__officeFixture.requests.length === calls + 1, calls);
    await statusIs(invalid, 'Verification failed · Existing files preserved');
    assert.deepEqual(await requests(invalid), []);
    await snapshot(invalid, ui, 'en-dark-720-invalid', { narrow: true, dark: true });
  });
  await invalid.close();
  activePage = undefined;
  assert.deepEqual(errors, [], 'Unexpected renderer errors');
  assert.deepEqual(hashes(), before, 'Renderer or test inputs changed during browser verification');
})().catch(async error => {
  checks.push({ name: currentStep || 'setup', ok: false, error: error.stack });
  console.error(error);
  process.exitCode = 1;
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: path.join(out, 'failure.png'), animations: 'disabled', timeout: 3000 }).catch(() => {});
    const snapshot = await activePage.locator('#office-runtime-root').ariaSnapshot({ timeout: 1000 }).catch(() => '');
    if (snapshot) write('failure.aria.yml', snapshot);
  }
}).finally(async () => {
  if (browser) await browser.close();
  write('verification.json', {
    scope: 'Actual full renderer Settings → App connections in headless Chromium with a synthetic Office bridge; no native IPC, chooser, user profile, download, install, or model.',
    browserVersion, checks, errors, blockedRequests, screenshots, geometry, sourceInputs: before, sourceInputsAtEnd: hashes(),
  });
});
