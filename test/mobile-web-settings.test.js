'use strict';

// Actual Chromium DOM/MutationObserver regression; no screenshots, desktop UI,
// real credentials, service listener or model calls are involved.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const source = fs.readFileSync(path.join(__dirname, '../renderer/openbot-mobile-web.js'), 'utf8');
const executablePath = process.env.OPENBOT_BROWSER || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
let browser;
test.before(async () => { browser = await chromium.launch({ executablePath, headless: true }); });
test.after(async () => { await browser?.close(); });

async function fixture(t, script = source) {
  const context = await browser.newContext({ locale: 'zh-CN' }), page = await context.newPage(), errors = [];
  t.after(() => context.close()); page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>.hidden{display:none}</style><div id="set-mask"><div id="set-panel-general">General</div><div id="set-panel-apps" hidden><div id="mobile-settings"></div></div></div>');
  await page.evaluate(() => {
    const OriginalObserver = window.MutationObserver;
    const stats = window.__observerStats = { callbacks: 0, mutations: 0, overflow: false };
    // Bound a regressed observer loop so the test reports it instead of hanging
    // Chromium indefinitely. A negative control below proves this trips.
    window.MutationObserver = class extends OriginalObserver {
      constructor(callback) {
        super((records, observer) => {
          stats.callbacks++; stats.mutations += records.length;
          if (stats.callbacks > 80) { stats.overflow = true; observer.disconnect(); return; }
          callback(records, observer);
        });
      }
    };
    const expiry = Date.now() + 86400000;
    const clone = value => JSON.parse(JSON.stringify(value));
    const state = {
      ok: true, enabled: true, running: true, origin: 'https://192.168.4.10:42327', address: '192.168.4.10',
      addresses: [{ address: '192.168.4.10', label: 'en0 · 192.168.4.10' }, { address: '192.168.4.11', label: 'en1 · 192.168.4.11' }],
      bots: [{ id: 'a', name: 'Alpha Bot' }], devices: [
        { id: 'phone-a', name: 'Alpha phone', botIds: ['a'], expiresAt: expiry, revokedAt: null },
        { id: 'phone-b', name: 'Beta phone', botIds: ['a'], expiresAt: expiry, revokedAt: null },
        { id: 'revoked', name: 'Revoked phone', botIds: ['a'], expiresAt: expiry, revokedAt: Date.now() },
        { id: 'expired', name: 'Expired phone', botIds: ['a'], expiresAt: 1, revokedAt: null }
      ], certificate: { fingerprint: 'PUBLIC-FINGERPRINT', expiresAt: expiry }, error: ''
    };
    const f = window.__settingsFixture = { state, calls: [], statusReads: 0, subscriptionsClosed: 0, listener: null,
      emit() { this.listener?.(clone(this.state)); } };
    window.confirm = () => true;
    window.grokbot = {
      async mobileWebStatus() { f.statusReads++; return clone(state); },
      async mobileWebAction(request) {
        f.calls.push(clone(request));
        if (request.action === 'pair') return { ok: true, expiresAt: Date.now() + 120000,
          qrDataUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' };
        if (request.action === 'export-certificate') return { ok: true, canceled: true };
        if (request.action === 'revoke') {
          state.devices = state.devices.map(d => d.id === request.input.deviceId ? { ...d, revokedAt: Date.now() } : d);
          f.emit(); return clone(state);
        }
        return { ok: true };
      },
      onMobileWebChanged(listener) { f.listener = listener; return () => { f.listener = null; f.subscriptionsClosed++; }; }
    };
  });
  await page.addScriptTag({ content: script });
  await page.evaluate(() => { window.__disposeMobileSettings = window.OpenBotMobileWeb.mount('#mobile-settings', { currentBotId: 'a' }); });
  return { page, errors };
}
async function quiescent(page) {
  const first = await page.evaluate(() => new Promise(resolve => setTimeout(() => resolve({ ...window.__observerStats }), 35)));
  const last = await page.evaluate(() => new Promise(resolve => setTimeout(() => resolve({ ...window.__observerStats }), 35)));
  assert.equal(last.overflow, false, 'MutationObserver must not exhaust its callback budget');
  assert.equal(last.callbacks, first.callbacks, 'the component must settle without recurring DOM mutations');
  return last;
}
async function visible(page) { await page.evaluate(() => { document.querySelector('#set-panel-apps').hidden = false; document.querySelector('#set-panel-general').hidden = true; }); }
const countAction = (page, action) => page.evaluate(name => window.__settingsFixture.calls.filter(c => c.action === name).length, action);

test('hidden Apps mount settles; navigation/closing destroys each QR once without recurring IPC', { timeout: 12000 }, async t => {
  const { page, errors } = await fixture(t);
  const mounted = await quiescent(page); assert(mounted.callbacks < 10); assert.equal(await countAction(page, 'clear-pairing'), 0);
  await visible(page); await quiescent(page);
  await page.locator('#mwb-create-qr').click(); await page.locator('#mwb-qr-panel:not([hidden])').waitFor();
  await page.evaluate(() => { document.querySelector('#set-panel-apps').hidden = true; document.querySelector('#set-panel-general').hidden = false; });
  await page.waitForFunction(() => document.querySelector('#mwb-qr-panel').hidden);
  await quiescent(page); assert.equal(await countAction(page, 'clear-pairing'), 1);
  await visible(page); await page.locator('#mwb-create-qr').click(); await page.locator('#mwb-qr-panel:not([hidden])').waitFor();
  await page.locator('#mwb-qr-close').click(); await quiescent(page); assert.equal(await countAction(page, 'clear-pairing'), 2);
  await page.locator('#mwb-create-qr').click(); await page.locator('#mwb-qr-panel:not([hidden])').waitFor();
  await page.evaluate(() => document.querySelector('#set-mask').classList.add('hidden'));
  await quiescent(page); assert.equal(await countAction(page, 'clear-pairing'), 3);
  const before = await page.evaluate(() => ({ reads: window.__settingsFixture.statusReads, calls: window.__settingsFixture.calls.length }));
  await page.waitForTimeout(2150);
  assert.deepEqual(await page.evaluate(() => ({ reads: window.__settingsFixture.statusReads, calls: window.__settingsFixture.calls.length })), before,
    'closing settings must stop the QR refresh timer and repeat IPC');
  await page.evaluate(() => { document.querySelector('#set-mask').classList.remove('hidden'); window.__settingsFixture.emit(); });
  await quiescent(page); assert.equal(await page.locator('#mwb-qr-image').getAttribute('src'), null);
  await page.evaluate(() => window.__disposeMobileSettings());
  assert.equal(await countAction(page, 'clear-pairing'), 3);
  assert.equal(await page.evaluate(() => window.__settingsFixture.subscriptionsClosed), 1); assert.deepEqual(errors, []);
});
test('certificate save cancellation never reports an exported certificate', { timeout: 10000 }, async t => {
  const { page, errors } = await fixture(t); await visible(page); await quiescent(page);
  await page.evaluate(() => { document.querySelector('#mwb-certificate').open = true; });
  await page.locator('#mwb-export-certificate').click();
  await page.waitForFunction(() => !document.querySelector('#mwb-export-certificate').disabled);
  assert.equal(await countAction(page, 'export-certificate'), 1);
  assert.equal(await page.locator('#mwb-status').textContent(), '');
  assert.notEqual(await page.locator('#mwb-status').getAttribute('data-state'), 'success');
  await quiescent(page); assert.deepEqual(errors, []);
});
test('active device list removes a revoked device and refreshed address labels do not duplicate IPs', { timeout: 10000 }, async t => {
  const { page, errors } = await fixture(t); await visible(page); await quiescent(page);
  assert.deepEqual(await page.locator('.mwb-device-name').allTextContents(), ['Alpha phone', 'Beta phone']);
  await page.getByRole('button', { name: '撤销 Alpha phone 的设备授权', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.mwb-device-name').length === 1);
  assert.deepEqual(await page.locator('.mwb-device-name').allTextContents(), ['Beta phone']); assert.equal(await countAction(page, 'revoke'), 1);
  for (let i = 0; i < 3; i++) await page.evaluate(() => window.__settingsFixture.emit());
  await quiescent(page);
  assert.deepEqual(await page.locator('#mwb-address option').allTextContents(), ['en0 · 192.168.4.10', 'en1 · 192.168.4.11']);
  assert.deepEqual(await page.locator('#mwb-address option').evaluateAll(options => options.map(option => option.textContent.split(option.value).length - 1)), [1, 1]);
  assert.deepEqual(errors, []);
});
test('finite callback detector reproduces the original unconditional-hidden mutation loop', { timeout: 10000 }, async t => {
  const guarded = 'if (!refs.qrPanel.hidden) refs.qrPanel.hidden = true;'; assert(source.includes(guarded));
  const regressed = source.replace(guarded, 'refs.qrPanel.hidden = true;');
  const { page } = await fixture(t, regressed);
  await page.waitForFunction(() => window.__observerStats.overflow);
  const stats = await page.evaluate(() => window.__observerStats);
  assert.equal(stats.callbacks, 81); assert(stats.mutations >= 80);
  assert.equal(await countAction(page, 'clear-pairing'), 0);
});
