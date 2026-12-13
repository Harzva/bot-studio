'use strict';

// Isolated Electron component test. Point TMPDIR and OPENBOT_UI_EVIDENCE at
// verified scratch space. This does not launch Bot Studio or connect to n8n.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => fs.readFileSync(path.join(__dirname, '../renderer', name), 'utf8');

function fixture(options = {}) {
  const local = { id: 'local', label: '本机 Local '.repeat(7), url: 'http://127.0.0.1:5678' };
  const remote = { id: 'remote', label: 'Remote', url: 'https://remote.invalid' };
  const commonName = '华东生产环境 · 商品图片自动发布与售后工单同步';
  const realistic = { id: 'east-production', label: commonName, url: 'http://127.0.0.1:5679' };
  const realisticProd = { id: 'east-tail-production', label: commonName + ' · 正式', url: 'http://127.0.0.1:5680' };
  const realisticCanary = { id: 'east-tail-canary', label: commonName + ' · 灰度', url: 'http://127.0.0.1:5681' };
  const connectedInstances = [remote, local, realistic, realisticProd, realisticCanary];
  const existing = { id: 'previous', name: 'Long workflow name · 长工作流名称 '.repeat(7), active: true };
  let instances = options.connectedLabels ? connectedInstances.slice() : [], draft;
  delete window.finishSave;
  window.calls = [];
  window.grokbot = {
    async n8nWorkflows({ action, input }) {
      window.calls.push([action, input?.instanceId, input?.kind]);
      if (action === 'status') return { ok: true, instances };
      if (action === 'connect' && input.url === local.url && input.apiKey === 'fixture') {
        instances = connectedInstances.slice();
        return { ok: true, instance: local };
      }
      if (action === 'list') return { ok: true, workflows: draft ? [existing, draft] : [existing], historyState: 'complete' };
      if (action === 'list-repositories') return { ok: true, repositories: [] };
      if (action === 'create-draft' && input.kind === 'starter' && input.instanceId === local.id) {
        const attempt = window.calls.filter(([name]) => name === action).length;
        if (attempt === 1) return { ok: false, message: 'Offline fixture' };
        if (attempt === 2) await new Promise(resolve => { window.finishSave = resolve; });
        draft = { id: 'draft', name: '任务复盘 · Markdown', active: attempt > 2, url: local.url + '/workflow/draft' };
        return { ok: true, draft };
      }
      throw new Error('Unexpected request: ' + action);
    },
  };
  window.removeInstances = () => { instances = []; };
  document.querySelector('#invoke').onclick = () => window.OpenBotN8nWorkflows.open();
}

async function exercise(page, shot, en) {
  const select = page.locator('.n8n-instance-bar select');
  const toggle = page.locator('.n8n-instance-actions button').first();
  const key = page.locator('.n8n-connect-form input[type=password]');
  const starter = page.locator('#openbot-n8n-panel-templates .n8n-market-action button').first();
  const link = page.locator('.n8n-draft-link');
  const workflows = page.locator('#openbot-n8n-tab-workflows');
  await page.focus('#invoke');
  await page.keyboard.press('Enter');
  await key.waitFor();
  assert.equal(await select.isDisabled(), true);
  assert.equal(await starter.isDisabled(), true);
  assert.equal(await page.locator('input[type=url]').inputValue(), 'http://127.0.0.1:5678');
  await shot('empty-connect');
  await key.fill('discard');
  await toggle.click();
  await toggle.click();
  assert.equal(await key.inputValue(), '');
  await page.click('.n8n-connect-form button[type=button]');
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Enter');
  await key.fill('fixture');
  await key.press('Enter');
  await page.locator('.n8n-workflow-row').waitFor();
  await page.keyboard.press('Escape');
  await page.waitForSelector('#openbot-n8n-dialog', { state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'invoke');
  await page.keyboard.press('Enter');
  await page.locator('.n8n-workflow-row').waitFor();
  assert.equal(await select.inputValue(), 'local');
  assert.ok(await workflows.evaluate(el => el === document.activeElement));
  const expectedLabels = [
    'Remote',
    '本机 Local '.repeat(7),
    '华东生产环境 · 商品图片自动发布与售后工单同步',
    '华东生产环境 · 商品图片自动发布与售后工单同步 · 正式',
    '华东生产环境 · 商品图片自动发布与售后工单同步 · 灰度',
  ];
  assert.deepEqual(await select.locator('option').allTextContents(), expectedLabels);
  assert.equal(await select.getAttribute('aria-label'), en ? 'Select n8n instance' : '选择 n8n 实例');
  assert.equal(await page.getByRole('combobox', { name: en ? 'Select n8n instance' : '选择 n8n 实例' }).count(), 1);
  await shot('local-long');
  await select.selectOption('east-production');
  assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'http://127.0.0.1:5679');
  await shot('realistic-long');
  await select.selectOption('east-tail-production');
  assert.equal(await select.inputValue(), 'east-tail-production');
  assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'http://127.0.0.1:5680');
  await shot('same-prefix-production');
  await select.focus();
  assert.ok(await select.evaluate(el => el === document.activeElement));
  await select.press('r');
  await page.waitForFunction(() => document.querySelector('.n8n-instance-bar select')?.value === 'remote');
  assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'https://remote.invalid');
  await select.selectOption('east-tail-canary');
  assert.equal(await select.inputValue(), 'east-tail-canary');
  assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'http://127.0.0.1:5681');
  await shot('same-prefix-canary');
  await select.selectOption('local');
  await workflows.focus();
  await page.keyboard.press('ArrowRight');
  await starter.waitFor();
  await select.selectOption('remote');
  assert.ok(await starter.isDisabled());
  await shot('remote-disabled');
  await select.selectOption('local');
  await starter.hover();
  await shot('local-hover');
  await starter.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.ok(await starter.evaluate(el => el.matches(':focus-visible')));
  await shot('starter-focus');
  await page.keyboard.press('Enter');
  await page.locator('.n8n-message[data-tone=error]').waitFor();
  assert.ok(await starter.evaluate(el => el === document.activeElement));
  await shot('error');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !!window.finishSave);
  await page.evaluate(() => window.OpenBotN8nWorkflows.open());
  assert.ok(await starter.isDisabled());
  assert.ok(await page.locator('.n8n-close').isEnabled());
  await shot('saving');
  await page.evaluate(() => window.finishSave());
  await link.waitFor();
  assert.equal(await link.textContent(), en ? 'Open draft' : '打开草稿');
  await shot('saved');
  await select.selectOption('remote');
  assert.equal(await link.count(), 0);
  await select.selectOption('local');
  await starter.click();
  await link.waitFor();
  assert.equal(await link.textContent(), en ? 'Open workflow' : '打开工作流');
  await shot('published');
  await workflows.click();
  await page.locator('.n8n-workflow-row').nth(1).waitFor();
  assert.equal(await page.locator('.n8n-workflow-row').count(), 2);
  await shot('full-list');
  await page.evaluate(() => window.removeInstances());
  await page.locator('.n8n-instance-actions button').last().click();
  await link.waitFor({ state: 'detached' });
  assert.ok(await select.isDisabled());
  await page.click('#openbot-n8n-tab-draft');
  await shot('report');
  await page.click('#openbot-n8n-tab-repositories');
  await shot('repositories');
  const calls = await page.evaluate(() => window.calls);
  assert.deepEqual(calls.filter(([action]) => action === 'create-draft'), Array(3).fill(['create-draft', 'local', 'starter']));
  await page.keyboard.press('Escape');
  await page.waitForSelector('#openbot-n8n-dialog', { state: 'detached' });
  return calls;
}

async function run() {
  const base = process.env.OPENBOT_UI_EVIDENCE;
  assert.ok(base && path.isAbsolute(base) && fs.realpathSync(base) === fs.realpathSync(os.tmpdir()),
    'Set OPENBOT_UI_EVIDENCE and TMPDIR to the same verified scratch directory');
  const out = fs.mkdtempSync(path.join(base, 'n8n-ui-'));
  console.log(out);
  const profile = path.join(out, 'profile');
  fs.mkdirSync(profile, { mode: 0o700 });
  const source = read('openbot-n8n-workflows.js');
  const css = read('openbot-n8n-workflows.css');
  const head = read('index.html').split('</head>')[0];
  const styles = [...head.matchAll(/<link rel="stylesheet" href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)]
    .map(([, file, inline]) => file ? read(file) : inline).join('\n');
  const report = { scope: 'n8n component with synthetic bridge', source: sha(source), css: sha(css),
    shellStyles: sha(styles), shots: [], interactions: [], errors: [] };
  const { _electron } = require('playwright-core');
  const app = await _electron.launch({
    executablePath: require('electron'), args: ['--user-data-dir=' + profile, __filename],
    env: { HOME: out, CFFIXED_USER_HOME: out, TMPDIR: out, PATH: process.env.PATH, N8N_UI_PROFILE: profile },
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => report.errors.push(error.message));
    report.electron = await app.evaluate(() => process.versions.electron);
    for (const width of [1440, 980]) for (const theme of ['light', 'dark']) for (const lang of ['zh-CN', 'en']) {
      const height = width === 1440 ? 900 : 760;
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme });
      await page.setContent(`<!doctype html><html lang="${lang}" data-theme="${theme}"><head>
        <style>${styles}\n${css}</style></head><body><button id="invoke">n8n</button></body></html>`);
      await page.addScriptTag({ content: source });
      await page.evaluate(fixture);
      const shot = async state => {
        const name = [width, height, theme, lang, state].join('-') + '.png';
        const actual = await page.evaluate(() => ({
          width: innerWidth, height: innerHeight, lang: document.documentElement.lang,
          theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
          dialogBackground: getComputedStyle(document.querySelector('dialog')).backgroundColor,
        }));
        const bytes = await page.screenshot({ path: path.join(out, name), scale: 'css' });
        report.shots.push({ name, ...actual, sha256: sha(bytes) });
        assert.deepEqual([actual.width, actual.height, actual.theme, actual.lang], [width, height, theme, lang]);
      };
      const calls = await exercise(page, shot, lang === 'en');
      report.interactions.push({ width, height, theme, lang, calls });
    }
    assert.deepEqual(report.errors, []);
    assert.equal(sha(read('openbot-n8n-workflows.js')), report.source);
    assert.equal(sha(read('openbot-n8n-workflows.css')), report.css);
    report.interactionsPassed = true;
  } finally {
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    await app.close();
  }
}

async function runChromiumLabels() {
  const base = process.env.OPENBOT_UI_EVIDENCE;
  assert.ok(base && path.isAbsolute(base) && fs.realpathSync(base) === fs.realpathSync(os.tmpdir()),
    'Set OPENBOT_UI_EVIDENCE and TMPDIR to the same verified scratch directory');
  const out = fs.mkdtempSync(path.join(base, 'n8n-labels-chromium-'));
  console.log(out);
  const source = read('openbot-n8n-workflows.js');
  const css = read('openbot-n8n-workflows.css');
  const head = read('index.html').split('</head>')[0];
  const styles = [...head.matchAll(/<link rel="stylesheet" href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)]
    .map(([, file, inline]) => file ? read(file) : inline).join('\n');
  const report = { scope: 'Production n8n component; Chromium-only, synthetic in-memory bridge; no server or credentials',
    source: sha(source), css: sha(css), shellStyles: sha(styles), screenshots: [], checks: [], pageErrors: [], externalRequests: [],
    limitations: ['The OS-native select popup is not rendered in headless page screenshots. All full option strings were verified in Chromium accessibility snapshots; the 420px tap test verifies the native selector receives focus, but not the platform popup appearance on a physical touch device.'] };
  const { chromium } = require('playwright-core');
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  try {
    for (const testCase of [
      { width: 1440, height: 900, touch: false },
      { width: 980, height: 760, touch: false },
      { width: 420, height: 820, touch: true },
    ]) {
      const context = await browser.newContext({
        viewport: { width: testCase.width, height: testCase.height },
        colorScheme: 'light',
        isMobile: testCase.touch,
        hasTouch: testCase.touch,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on('pageerror', error => report.pageErrors.push({ width: testCase.width, message: error.message }));
      page.on('request', request => report.externalRequests.push({ width: testCase.width, url: request.url() }));
      await page.route('**/*', route => route.abort());
      await page.setContent(`<!doctype html><html lang="zh-CN" data-theme="light"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${styles}\n${css}</style></head><body><button id="invoke">n8n</button></body></html>`);
      await page.addScriptTag({ content: source });
      await page.evaluate(fixture, { connectedLabels: true });
      await page.focus('#invoke');
      await page.keyboard.press('Enter');
      const select = page.locator('.n8n-instance-bar select');
      await select.waitFor();
      await page.waitForFunction(() => document.querySelectorAll('.n8n-instance-bar select option').length === 5);
      await page.locator('#openbot-n8n-tab-workflows').focus();
      await page.keyboard.press('Tab');
      const tabFocus = await select.evaluate(el => ({ focused: el === document.activeElement, visible: el.matches(':focus-visible'), tabIndex: el.tabIndex }));
      assert.deepEqual(tabFocus, { focused: true, visible: true, tabIndex: 0 }, 'Tab reaches the native instance selector with a visible focus ring');

      const shot = async state => {
        const name = `labels-${testCase.width}-${state}.png`;
        const bytes = await page.screenshot({ path: path.join(out, name), scale: 'css' });
        report.screenshots.push({ name, sha256: sha(bytes) });
      };
      const labels = await select.locator('option').allTextContents();
      const expectedPrefix = '华东生产环境 · 商品图片自动发布与售后工单同步';
      assert.deepEqual(labels, [
        'Remote', '本机 Local '.repeat(7), expectedPrefix,
        expectedPrefix + ' · 正式', expectedPrefix + ' · 灰度',
      ]);
      assert.equal(await select.getAttribute('aria-label'), '选择 n8n 实例');
      assert.equal(await page.getByRole('combobox', { name: '选择 n8n 实例' }).count(), 1);
      const optionsAccessible = await select.ariaSnapshot();
      for (const label of labels) {
        const normalizedLabel = label.trim().replace(/\s+/g, ' ');
        assert.ok(optionsAccessible.includes(`option "${normalizedLabel}"`), `Missing full accessible option: ${label}`);
      }
      report.checks.push({ width: testCase.width, stage: 'accessible-options', aria: optionsAccessible });
      const initialDisplay = await page.evaluate(() => {
        const select = document.querySelector('.n8n-instance-bar select');
        const hint = document.querySelector('.n8n-instance-hint');
        return {
          selectedLabel: select.options[select.selectedIndex].textContent,
          selectWidth: Math.round(select.getBoundingClientRect().width),
          hintText: hint.textContent,
          fullLabelFallback: hint.classList.contains('n8n-instance-label-overflow'),
          title: select.title,
        };
      });
      if (initialDisplay.fullLabelFallback) {
        assert.ok(initialDisplay.hintText.includes(initialDisplay.selectedLabel.trim()), 'Full selected name must wrap below a constrained selector');
      } else {
        assert.equal(initialDisplay.title, initialDisplay.selectedLabel);
      }
      report.checks.push({ width: testCase.width, stage: 'selected-label-visibility', ...initialDisplay });
      await shot('extreme-selected');

      await select.selectOption('east-production');
      assert.equal(await select.inputValue(), 'east-production');
      assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'http://127.0.0.1:5679');
      await shot('realistic-long-selected');

      await select.selectOption('east-tail-production');
      assert.equal(await select.inputValue(), 'east-tail-production');
      assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'http://127.0.0.1:5680');
      await shot('same-prefix-production-selected');

      assert.ok(await select.evaluate(el => el === document.activeElement), 'Tab leaves focus on the named native select');
      await select.press('r');
      await page.waitForFunction(() => document.querySelector('.n8n-instance-bar select')?.value === 'remote');
      assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'https://remote.invalid');
      const typeahead = await select.inputValue();
      await select.selectOption('east-tail-production');
      await select.focus();
      await select.selectOption('east-tail-canary');
      assert.equal(await select.inputValue(), 'east-tail-canary');
      assert.equal(await page.locator('.n8n-instance-hint').textContent(), 'http://127.0.0.1:5681');
      const selectedOptionAccessible = await select.ariaSnapshot();
      assert.match(selectedOptionAccessible, /option "华东生产环境 · 商品图片自动发布与售后工单同步 · 灰度" \[selected\]/);
      await shot('same-prefix-canary-selected');

      let touch = { attempted: testCase.touch, tapped: false, focusAfterTap: false, height: 0, popupInspectable: false };
      if (testCase.touch) {
        await select.tap();
        touch.tapped = true;
        touch.focusAfterTap = await select.evaluate(el => el === document.activeElement);
        touch.height = await select.evaluate(el => Math.round(el.getBoundingClientRect().height));
        assert.ok(touch.focusAfterTap, 'Native select remains reachable by touch');
        assert.ok(touch.height >= 44, 'Touch select target is at least 44 CSS px');
        await shot('touch-selected-control');
      }
      report.checks.push({ width: testCase.width, labels, ariaLabel: await select.getAttribute('aria-label'),
        tabFocus, typeahead: { key: 'r', selected: typeahead, url: 'https://remote.invalid' },
        selectedTail: 'east-tail-canary', tailUrl: 'http://127.0.0.1:5681', touch });
      await context.close();
    }
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.externalRequests, []);
    assert.equal(sha(read('openbot-n8n-workflows.js')), report.source);
    assert.equal(sha(read('openbot-n8n-workflows.css')), report.css);
    report.ok = true;
  } finally {
    fs.writeFileSync(path.join(out, 'labels-report.json'), JSON.stringify(report, null, 2) + '\n');
    await browser.close();
  }
}

if (process.versions.electron) {
  const { app, BrowserWindow, session } = require('electron');
  let win;
  assert.equal(process.env.N8N_UI_PROFILE, path.join(process.env.HOME, 'profile'));
  app.setPath('userData', process.env.N8N_UI_PROFILE);
  app.setPath('sessionData', app.getPath('userData'));
  app.commandLine.appendSwitch('disable-background-networking');
  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      callback({ cancel: /^(https?|wss?|ftp):/.test(details.url) });
    });
    win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadURL('about:blank');
  });
} else if (require.main === module) {
  (process.env.OPENBOT_N8N_CHROMIUM_LABELS === '1' ? runChromiumLabels() : run())
    .catch(error => { console.error(error); process.exitCode = 1; });
}
