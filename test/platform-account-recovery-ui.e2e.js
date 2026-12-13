'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(process.env.OPENBOT_ACCOUNT_RECOVERY_RENDERER || path.join(root, 'renderer/openbot-platform-account.js'), 'utf8');
const styles = ['macos', 'quiet-ui', 'platform-account'].map(name =>
  fs.readFileSync(path.join(root, 'renderer/openbot-' + name + '.css'), 'utf8')).join('\n');
const executablePath = process.env.OPENBOT_TEST_CHROMIUM ||
  '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const evidence = process.env.OPENBOT_ACCOUNT_RECOVERY_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'platform-account-recovery-ui-'));
fs.mkdirSync(evidence, { recursive: true });

async function mount(browser, { provider = '', statusFailsOnce = false, failRecords = false, colorScheme = 'light', width = 760 } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 720 }, colorScheme });
  page.setDefaultTimeout(2200);
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><button id="open">Open account</button></html>');
  await page.addStyleTag({ content: ':root { font: 14px system-ui; }\n' + styles });
  await page.addScriptTag({ content: source });
  await page.evaluate(({ provider, statusFailsOnce, failRecords }) => {
    const account = { id: 'account-demo', displayName: 'Fixture reviewer', login: 'fixture', provider: 'github' };
    const thisDevice = { id: 'this-device', name: 'This fixture', current: true };
    const makeFlow = () => ({ id: 'fixture-flow', provider, status: 'pending', userCode: 'SAMPLE', label: 'SAMPLE',
      qrDataUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==', expiresAt: Date.now() + 600000, nextPollAt: Date.now() + 60000 });
    const fixture = window.fixture = {
      calls: [], statusFailsOnce, failRecords, syncState: 'idle', pending: 0, devices: [thisDevice],
      flow: provider && !statusFailsOnce ? makeFlow() : null,
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText() { return new Promise(resolve => { fixture.releaseCopy = resolve; }); }
    } });
    function status() {
      return { configured: true, connected: !provider, account: provider ? null : account,
        providers: { casdoor: true }, flow: fixture.flow, device: provider ? null : thisDevice, devices: fixture.devices,
        enabledKinds: ['setting'], sync: { state: fixture.syncState, pending: fixture.pending, counts: { chat: 1 } } };
    }
    const bridge = {
      async platformAccountAction({ action, input }) {
        fixture.calls.push({ action, input });
        if (action === 'status' && fixture.statusFailsOnce) {
          fixture.statusFailsOnce = false;
          return { ok: false, code: 'OFFLINE' };
        }
        if (action === 'devices') return { ok: true, devices: fixture.devices };
        if (action === 'cancel') fixture.flow = null;
        if (action === 'startWechat') fixture.flow = makeFlow();
        if (action === 'records') {
          if (fixture.failRecords) return { ok: false, code: 'OFFLINE' };
          return { ok: true, records: [{ id: 'fixture-chat', kind: 'chat', payload: { title: 'Fixture chat' } }] };
        }
        return { ok: true, status: status() };
      },
    };
    const open = document.querySelector('#open');
    open.addEventListener('click', () => window.OpenBotPlatformAccount.open({
      bridge, returnFocus: open, initialAction: statusFailsOnce ? provider : ''
    }));
  }, { provider, statusFailsOnce, failRecords });
  await page.clock.install();
  await page.locator('#open').click();
  const readyKey = statusFailsOnce ? 'retry-status' : provider ? 'cancel' : 'sync';
  await page.locator('[data-pa-key="' + readyKey + '"]').waitFor();
  const dialog = page.locator('#openbot-platform-account');
  return { page, dialog, errors };
}

const control = (page, key) => page.locator('[data-pa-key="' + key + '"]');
const activeKey = page => page.evaluate(() => document.activeElement.dataset.paKey);

const cases = [
  {
    name: 'same-account-status-refresh',
    async run(page, dialog, screenshot) {
      await dialog.getByText('Not synced yet', { exact: true }).waitFor();
      await page.evaluate(() => { fixture.syncState = 'offline'; fixture.pending = 3; });
      await page.clock.fastForward(10000);
      await page.waitForFunction(() => fixture.calls.filter(request => request.action === 'status').length >= 2);
      await screenshot();
      assert.equal(await dialog.getByText('Offline', { exact: true }).count(), 1);
      assert.equal(await dialog.getByText('Pending: 3', { exact: true }).count(), 1);
    }
  },
  {
    name: 'status-retry-retains-requested-provider',
    options: { provider: 'wechat', statusFailsOnce: true },
    async run(page, _dialog, screenshot) {
      await control(page, 'retry-status').press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-pa-key="start-wechat"], .pa-wechat-qr'));
      await screenshot();
      assert.equal(await page.evaluate(() => fixture.calls.filter(request => request.action === 'startWechat').length), 1);
      assert.equal(await page.locator('.pa-wechat-qr').count(), 1);
    }
  },
  {
    name: 'cancel-restores-provider-focus',
    options: { provider: 'wechat', width: 490, colorScheme: 'dark' },
    async run(page, _dialog, screenshot) {
      await control(page, 'cancel').press('Enter');
      await control(page, 'start-wechat').waitFor();
      await screenshot();
      assert.equal(await activeKey(page), 'start-wechat');
    }
  },
  {
    name: 'retry-records-restores-navigation',
    options: { failRecords: true },
    async run(page, dialog, screenshot) {
      await control(page, 'nav-chat').press('Enter');
      await control(page, 'retry-records').waitFor();
      await page.evaluate(() => { fixture.failRecords = false; });
      await control(page, 'retry-records').press('Enter');
      await dialog.getByText('Fixture chat', { exact: true }).waitFor();
      await screenshot();
      assert.equal(await activeKey(page), 'nav-chat');
    }
  },
  {
    name: 'canceled-flow-cannot-show-copy-receipt',
    options: { provider: 'github' },
    async run(page, dialog, screenshot) {
      await control(page, 'copy').press('Enter');
      await page.waitForFunction(() => typeof fixture.releaseCopy === 'function');
      await control(page, 'cancel').press('Enter');
      await control(page, 'start').waitFor();
      await page.evaluate(() => fixture.releaseCopy());
      await screenshot();
      assert.equal(await dialog.getByRole('status').textContent(), '');
    }
  }
];

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  const results = [];
  try {
    for (const item of cases) {
      const { page, dialog, errors } = await mount(browser, item.options);
      try {
        await item.run(page, dialog, () => dialog.screenshot({ path: path.join(evidence, item.name + '.png') }));
        assert.deepEqual(errors, []);
        results.push({ name: item.name, passed: true });
        console.log('PASS ' + item.name);
      } catch (error) {
        results.push({ name: item.name, passed: false, message: error.message, pageErrors: errors });
        console.error('FAIL ' + item.name + ': ' + error.message);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  if (results.some(result => !result.passed)) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
