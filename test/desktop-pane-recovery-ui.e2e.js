'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const source = process.env.OPENBOT_DESKTOP_PANE_RENDERER
  ? fs.readFileSync(process.env.OPENBOT_DESKTOP_PANE_RENDERER, 'utf8')
  : read('renderer/openbot-desktop.js');
const css = process.env.OPENBOT_DESKTOP_PANE_CSS
  ? fs.readFileSync(process.env.OPENBOT_DESKTOP_PANE_CSS, 'utf8')
  : read('renderer/openbot-desktop.css');
const styles = [
  read('renderer/index.html').match(/<style>([\s\S]+?)<\/style>/)[1],
  read('renderer/openbot-macos.css'), read('renderer/openbot-quiet-ui.css'), css,
].join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_DESKTOP_PANE_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-pane-recovery-'));
fs.mkdirSync(evidence, { recursive: true });

async function mount(browser, overrides, colorScheme) {
  const page = await browser.newPage({ viewport: { width: 700, height: 920 }, colorScheme });
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><main></main></html>');
  await page.addStyleTag({ content: styles + '\nmain { margin: 16px auto; width: min(640px, calc(100% - 24px)); }' });
  await page.evaluate(() => {
    window.OpenBotI18n = { t: (_zh, en) => en };
    window.requests = [];
    window.OpenBotBridge = {
      desktopRequest(input) { requests.push(input.operation); throw new Error('Passive fixture attempted an operation'); },
    };
  });
  await page.addScriptTag({ content: source });
  await page.evaluate(overrides => {
    const bot = { id: 'fixture', executionLocation: 'node', nodeHostId: 'fixture-host' };
    const state = window.OpenBotDesktop.stateFor(bot.id);
    const identity = { hostId: bot.nodeHostId, screenDriverId: 'linux-desktop',
      screenId: 'desktop_fixture', generation: 2, inputRevision: 2 };
    Object.assign(state, identity, { available: true, configured: true, running: true,
      desktopEnabled: true, statusAt: Date.now() }, overrides);
    if (overrides.withFrame) {
      // A constant pixel is just a rendered image fixture. No capture occurs.
      state.shot = { ...identity, dataUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==' };
      state.captureAt = Date.now();
    }
    document.querySelector('main').innerHTML = window.OpenBotDesktop.html({ bot });
  }, overrides);
  return { page, errors };
}

function luminance(rgb) {
  const colors = rgb.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(value => Number(value) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return colors[0] * 0.2126 + colors[1] * 0.7152 + colors[2] * 0.0722;
}

const cases = [
  {
    name: 'start-requires-existing-desktop-permission',
    state: { running: false, desktopEnabled: false },
    async run(page) {
      assert.equal(await page.locator('[data-ob-desktop-open]').isDisabled(), true);
      assert.equal(await page.locator('[data-ob-desktop-permission]').isEnabled(), true);
      assert.match(await page.locator('.ob-desktop-placeholder').textContent(), /allow desktop access/i);
    },
  },
  {
    name: 'running-without-frame-shows-preview-recovery',
    state: { running: true },
    async run(page) {
      assert.equal(await page.locator('[data-ob-desktop-capture]').isEnabled(), true);
      assert.match(await page.locator('.ob-desktop-placeholder').textContent(), /refresh preview/i);
    },
  },
  {
    name: 'bot-owned-frame-does-not-advertise-input',
    state: { owner: 'agent', withFrame: true },
    async run(page) {
      assert.equal(await page.locator('[data-ob-desktop-img]').evaluate(node => getComputedStyle(node).cursor), 'default');
      const copy = await page.locator('.ob-desktop-meta').textContent();
      assert.match(copy, /read-only/i);
      assert.doesNotMatch(copy, /click the preview/i);
    },
  },
  {
    name: 'unavailable-running-session-keeps-close-recovery',
    state: { running: true, available: false, error: 'The desktop channel needs recovery.' },
    colorScheme: 'dark',
    async run(page) {
      assert.equal(await page.locator('[data-ob-desktop-close]:enabled').count(), 1);
      assert.equal(await page.locator('[data-ob-desktop-capture]:enabled').count(), 0);
    },
  },
  {
    name: 'readable-light-theme-error',
    state: { error: 'The desktop status check could not finish.' },
    async run(page) {
      const colors = await page.locator('.ob-desktop-meta .error').evaluate(node => [
        getComputedStyle(node).color, getComputedStyle(node.closest('.ob-desktop-workbench')).backgroundColor
      ]);
      const values = colors.map(luminance).sort((a, b) => a - b);
      const ratio = (values[1] + 0.05) / (values[0] + 0.05);
      console.log('MEASUREMENT error text contrast ' + ratio.toFixed(2) + ':1');
      assert.ok(ratio >= 4.5, 'Error text contrast ' + ratio.toFixed(2) + ':1');
    },
  },
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, errors } = await mount(browser, item.state, item.colorScheme || 'light');
      try {
        await page.locator('[data-ob-desktop]').screenshot({ path: path.join(evidence, item.name + '.png') });
        await item.run(page);
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => requests), []);
        results.push({ name: item.name, passed: true });
        console.log('PASS ' + item.name);
      } catch (error) {
        results.push({ name: item.name, passed: false, message: error.message });
        console.error('FAIL ' + item.name + ': ' + error.message);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  if (results.some(result => !result.passed)) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
