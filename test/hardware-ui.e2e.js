#!/usr/bin/env node
'use strict';

// Headless visual/interaction acceptance for the shipped hardware renderer.
// This uses the real renderer JS/CSS with a minimal page shell and a synthetic
// API snapshot; it does not launch OpenBot, access USB, or represent native IO.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_HARDWARE_UI_EVIDENCE ||
  '/Volumes/酷狼/构建产物/ESP32/esp32-openbot-20261023-01a168b0/ui';
const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
const checks = [];
let browser;

function record(name, detail) {
  checks.push({ name, ok: true, ...(detail || {}) });
  console.log('PASS | ' + name);
}

function snapshot(overrides) {
  const base = {
    available: true,
    checking: false,
    checkedAt: Date.now(),
    error: null,
    companion: {
      enabled: true,
      bot: { id: 'fixture-bot', name: 'HarvisBrain', avatar: 'peek', color: '#2878f2' },
      presence: { status: 'visible', label: '桌面伙伴在线' }
    },
    devices: [{
      id: 'fixture-esp32', name: 'USB Serial Device', manufacturer: 'HDS Elec', product: 'USB Bridge',
      vendorId: '303a', productId: '1001', transport: 'usb', connected: true,
      port: '/dev/cu.usbserial-fixture', lastSeenAt: Date.now(), info: null,
      infoObservedAt: null, infoSource: null,
      serial: { status: 'unverified', checkedAt: null, bytes: 0 },
      runtime: { state: 'wifi_configuring', observedAt: Date.now(), ipAddress: '192.0.2.42' },
      sync: { policy: 'follow-desktop', status: 'needs-firmware', reason: 'firmware-protocol-missing' },
      voice: { status: 'needs-bridge' }
    }]
  };
  return Object.assign(base, overrides || {});
}

function html() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<style>' +
    ':root{color-scheme:light;--text:#202124;--text-2:#45464a;--text-3:#73747a;--settings-muted:#73747a;--settings-line:#e5e5e9;--settings-control:#fff;--mac-control:#fff;--accent:#1677e8;--ok:#18834b;--danger:#c93636}' +
    '*{box-sizing:border-box}body{margin:0;background:#fafafa;color:var(--text);font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{width:min(780px,calc(100% - 32px));margin:56px auto}.apps-intro{color:var(--text-3);font-size:12px;margin:0 0 16px}.apps-target{border:1px solid var(--settings-line);border-radius:9px;padding:10px 12px;margin:0 0 10px}.apps-card .btn{border:0;border-radius:6px;background:#1677e8;color:#fff;font:600 11.5px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;cursor:pointer}.apps-card .btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}' +
    '@media(prefers-color-scheme:dark){:root{color-scheme:dark;--text:#f0f1f3;--text-2:#d3d4d8;--text-3:#aaaab0;--settings-muted:#aaaab0;--settings-line:#383a40;--settings-control:#202124;--mac-control:#202124;--ok:#71ca94;--danger:#ff7e7e}body{background:#17181a}}' +
    '</style></head><body><main><p class="apps-intro">Fixture shell matching the native settings content width.</p>' +
    '<p class="apps-target">桌面主 Bot <strong>HarvisBrain</strong></p>' +
    '<div id="set-mask"><section id="set-panel-apps"><article class="apps-card" id="hardware-section" data-app="hardware"><div id="hardware-root"></div></article></section></div>' +
    '</main></body></html>';
}

async function pageFor(locale, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'light', reducedMotion: 'reduce' });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.__rendererErrors = pageErrors;
  const first = snapshot();
  first.companion.presence.label = locale === 'en' ? 'Desktop companion online' : '桌面伙伴在线';
  await page.setContent(html());
  await page.evaluate(({ locale: language, initial }) => {
    const fixture = { snapshot: initial, probeQueue: [], changed: null, statusCalls: 0 };
    fixture.finishProbe = value => fixture.probeQueue.shift().resolve(value);
    fixture.failProbe = value => fixture.probeQueue.shift().reject(Object.assign(new Error(value.message), { code: value.code }));
    fixture.emit = value => { fixture.snapshot = value; if (fixture.changed) fixture.changed(value); };
    window.__fixture = fixture;
    window.grokbot = {
      uiLanguage: language,
      hardwareStatus: async () => { fixture.statusCalls++; return fixture.snapshot; },
      hardwareRefresh: async () => fixture.snapshot,
      hardwareProbe: id => new Promise((resolve, reject) => fixture.probeQueue.push({ id, resolve, reject })),
      hardwareImportReport: async () => fixture.importResult || ({ snapshot: fixture.snapshot }),
      onHardwareChanged: callback => { fixture.changed = callback; return () => { fixture.changed = null; }; }
    };
  }, { locale, initial: first });
  await page.addStyleTag({ path: path.join(root, 'renderer/openbot-hardware.css') });
  await page.addScriptTag({ path: path.join(root, 'renderer/openbot-i18n.js') });
  await page.addScriptTag({ path: path.join(root, 'renderer/openbot-hardware.js') });
  await page.locator('#hardware-title').waitFor();
  await page.waitForFunction(() => window.__fixture.statusCalls > 0 && !/正在读取/.test(document.querySelector('#hardware-message').textContent));
  return page;
}

async function assertNoHorizontalOverflow(page, width) {
  const result = await page.evaluate(() => ({ client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  assert(result.scroll <= result.client + 1, `horizontal overflow at ${width}px: ${JSON.stringify(result)}`);
}

async function run() {
  fs.mkdirSync(evidence, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await pageFor('zh-CN', 1440, 940);

  assert.equal(await page.locator('#hardware-title').innerText(), 'USB 串口设备');
  assert.equal(await page.locator('#hardware-usb-refresh').innerText(), '刷新 USB 串口');
  assert.match(await page.locator('#hardware-status').innerText(), /1 个已连接/, await page.locator('#hardware-message').innerText());
  assert.match(await page.locator('#hardware-section').innerText(), /HarvisBrain/);
  assert.match(await page.locator('#hardware-section').innerText(), /当前目标 Bot/);
  assert.match(await page.locator('#hardware-section').innerText(), /跟随桌面伙伴（默认）/);
  assert.match(await page.locator('#hardware-section').innerText(), /形象同步未接通，待设备协议验证/);
  assert.match(await page.locator('#hardware-section').innerText(), /语音对话待接入/);
  await page.locator('[data-hardware-details^="info:"] summary').click();
  assert.match(await page.locator('#hardware-section').innerText(), /未读取/);
  assert.match(await page.locator('#hardware-section').innerText(), /网络地址（最近读取）[\s\S]*192\.0\.2\.42/);
  const addressFact = page.locator('.hardware-fact').filter({ has: page.getByText('网络地址（最近读取）') });
  assert.match(await addressFact.innerText(), /非实时/);
  assert.doesNotMatch(await page.locator('#hardware-section').innerText(), /Wi-Fi 已连接/);
  assert.doesNotMatch(await page.locator('#hardware-section').innerText(), /ESP32-S3/);
  record('synthetic USB fixture shows an unverified image-sync state and labels its address as a non-live recent read');

  await page.locator('[data-hardware-action="probe"]').click();
  await page.waitForFunction(() => document.querySelector('[data-hardware-action="probe"]').textContent === '正在读取…');
  assert.equal(await page.locator('[data-hardware-action="probe"]').isDisabled(), true);
  await page.evaluate(() => window.__fixture.failProbe({ code: 'PORT_IN_USE', message: 'resource busy' }));
  await page.getByText(/串口当前被占用/).waitFor();
  record('read action enters busy state and reports recoverable port-in-use error');

  await page.locator('[data-hardware-action="probe"]').click();
  await page.waitForFunction(() => document.querySelector('[data-hardware-action="probe"]').textContent === '正在读取…');
  await page.evaluate(() => window.__fixture.failProbe({ code: 'TIMEOUT', message: 'timed out' }));
  await page.getByText(/读取超时/).waitFor();
  record('probe timeout reports a localized recovery message');

  await page.locator('[data-hardware-action="probe"]').click();
  await page.waitForFunction(() => document.querySelector('[data-hardware-action="probe"]').textContent === '正在读取…');
  const readOk = snapshot();
  readOk.devices[0].serial = { status: 'ok', checkedAt: Date.now(), bytes: 124 };
  readOk.devices[0].info = null;
  readOk.devices[0].infoSource = null;
  readOk.devices[0].infoObservedAt = null;
  await page.evaluate(value => { window.__fixture.snapshot = value; }, readOk);
  await page.evaluate(value => window.__fixture.finishProbe(value), readOk);
  await page.getByText(/设备状态已读取/).waitFor();

  readOk.devices[0].info = { chip: null, board: 'zhengchen-minicam', firmware: '小智 2.2.6.6', flashBytes: 16777216, psramBytes: 8388608,
    assetsBytes: null, screen: { controller: 'ST7789', width: 240, height: 320, evidence: 'reference' }, camera: '未读取', audio: '未读取', wireless: ['wifi-2.4', 'ble5'] };
  readOk.devices[0].infoSource = 'imported-probe'; readOk.devices[0].infoObservedAt = Date.now();
  await page.evaluate(value => { window.__fixture.snapshot = value; window.__fixture.importResult = { snapshot: value }; }, readOk);
  await page.locator('[data-hardware-details="import"] summary').click();
  await page.locator('#hardware-import-button').click();
  await page.getByText(/探测信息已导入/).waitFor();
  if (!await page.locator('[data-hardware-details^="info:"]').evaluate(element => element.open)) {
    await page.locator('[data-hardware-details^="info:"] summary').click();
  }
  assert.match(await page.locator('#hardware-section').innerText(), /同板型源码参考，非设备查询/);
  assert.match(await page.locator('#hardware-section').innerText(), /Wi-Fi 2\.4 GHz · 支持 · 连接状态未读取/);
  assert.match(await page.locator('#hardware-section').innerText(), /Bluetooth LE 5 · 支持 · 连接状态未读取/);
  record('probe fixture renders imported details and labels reference-only screen evidence');

  await page.locator('[data-hardware-action="probe"]').click();
  await page.waitForFunction(() => document.querySelector('[data-hardware-action="probe"]').textContent === '正在读取…');
  const stale = structuredClone(readOk);
  stale.devices[0].connected = false;
  await page.evaluate(() => document.querySelector('#set-mask').classList.add('hidden'));
  await page.waitForFunction(() => document.querySelector('[data-hardware-action="probe"]').textContent === '读取状态');
  await page.evaluate(value => window.__fixture.finishProbe(value), stale);
  await page.evaluate(() => document.querySelector('#set-mask').classList.remove('hidden'));
  await page.waitForFunction(() => document.querySelector('#hardware-status').textContent.includes('1 个已连接'));
  assert.match(await page.locator('#hardware-section').innerText(), /已连接/);
  record('late probe result is ignored after panel hides, then visible refresh restores current snapshot');

  await page.evaluate(() => { window.__fixture.importResult = { canceled: true }; });
  await page.locator('#hardware-import-button').click();
  await page.getByText(/已取消导入/).waitFor();
  assert.match(await page.locator('#hardware-section').innerText(), /zhengchen-minicam/);
  record('canceling the report picker keeps existing imported hardware details');

  await page.locator('#hardware-usb-refresh').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('[data-hardware-action="probe"]').evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('[data-hardware-details^="info:"] summary').evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('[data-hardware-details^="info:"]').evaluate(element => element.open), false);
  record('keyboard moves through refresh, probe and disclosure with visible focus');

  await page.evaluate(() => {
    const changed = structuredClone(window.__fixture.snapshot);
    changed.devices[0].connected = false;
    changed.devices[0].port = '/dev/cu.usbserial-fixture';
    changed.devices[0].lastSeenAt = Date.now();
    changed.companion.enabled = false;
    changed.companion.presence = { status: 'hidden', label: '桌面伙伴已关闭' };
    window.__fixture.emit(changed);
  });
  await page.getByText('设备离线').waitFor();
  assert.match(await page.locator('#hardware-section').innerText(), /桌面伙伴已关闭/);
  assert.match(await page.locator('#hardware-section').innerText(), /设备离线/);
  assert.match(await page.locator('#hardware-section').innerText(), /最近发现/);
  assert.equal(await page.locator('[data-hardware-action="probe"]').isDisabled(), true);
  record('hardware-changed event retains offline record and reflects companion off state');

  await page.evaluate(() => {
    const empty = structuredClone(window.__fixture.snapshot);
    empty.devices = []; empty.error = null; empty.available = true;
    window.__fixture.emit(empty);
  });
  await page.locator('.hardware-empty').filter({ hasText: /未发现设备/ }).waitFor();
  assert.doesNotMatch(await page.locator('.hardware-empty').innerText(), /无法读取 USB 设备状态/);
  await page.evaluate(() => {
    const failed = structuredClone(window.__fixture.snapshot);
    failed.devices = []; failed.available = false; failed.error = 'fixture discovery failure';
    window.__fixture.emit(failed);
  });
  await page.locator('.hardware-empty-error').waitFor();
  assert.match(await page.locator('.hardware-empty-error').innerText(), /无法读取 USB 设备状态/);
  record('empty discovery and discovery failure use distinct states');

  await page.evaluate(value => window.__fixture.emit(value), readOk);
  await page.waitForFunction(() => document.querySelector('#hardware-status').textContent.includes('1 个已连接'));
  if (!await page.locator('[data-hardware-details^="info:"]').evaluate(element => element.open)) {
    await page.locator('[data-hardware-details^="info:"] summary').click();
  }
  await assertNoHorizontalOverflow(page, 1440);
  await page.screenshot({ path: path.join(evidence, 'hardware-ui-fixture-zh.png'), fullPage: true });
  await page.setViewportSize({ width: 560, height: 780 });
  await assertNoHorizontalOverflow(page, 560);
  await page.screenshot({ path: path.join(evidence, 'hardware-ui-fixture-narrow.png'), fullPage: true });
  await page.setViewportSize({ width: 980, height: 780 });
  await assertNoHorizontalOverflow(page, 980);
  await page.screenshot({ path: path.join(evidence, 'hardware-ui-fixture-980.png'), fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  const darkBackground = await page.locator('#hardware-section').evaluate(element => getComputedStyle(element).backgroundColor);
  assert.notEqual(darkBackground, 'rgb(255, 255, 255)');
  await page.screenshot({ path: path.join(evidence, 'hardware-ui-fixture-dark.png'), fullPage: true });
  record('1440px, 980px, 560px, and dark-mode fixture layouts render without overflow');

  const en = await pageFor('en', 1440, 940);
  assert.equal(await en.locator('#hardware-title').innerText(), 'USB serial devices');
  assert.equal(await en.locator('#hardware-usb-refresh').innerText(), 'Refresh USB serial');
  assert.match(await en.locator('#hardware-section').innerText(), /Current target Bot/);
  assert.match(await en.locator('#hardware-section').innerText(), /Follow desktop companion \(default\)/);
  assert.match(await en.locator('#hardware-section').innerText(), /Image sync is not connected; device protocol verification is pending/);
  const enDetails = snapshot();
  enDetails.companion.presence.label = 'Desktop companion online';
  enDetails.devices[0].info = { chip: null, board: null, firmware: null };
  await en.evaluate(value => window.__fixture.emit(value), enDetails);
  await en.locator('[data-hardware-details^="info:"] summary').click();
  assert.match(await en.locator('#hardware-section').innerText(), /Not read/);
  assert.match(await en.locator('#hardware-section').innerText(), /Network address \(last read\)[\s\S]*192\.0\.2\.42/);
  await en.screenshot({ path: path.join(evidence, 'hardware-ui-fixture-en.png'), fullPage: true });
  assert.deepEqual(page.__rendererErrors, [], 'Chinese renderer fixture has no page exceptions');
  assert.deepEqual(en.__rendererErrors, [], 'English renderer fixture has no page exceptions');
  record('English locale renders matching labels and unread fields');

  const report = {
    ok: true,
    checks,
    fixture: 'Real renderer/openbot-hardware.js and CSS in a minimal local HTML shell with synthetic grokbot API snapshots; no Electron, native USB, firmware, installed app, or user profile involved.',
    browser: executablePath,
    viewport: '1440x940, 980x780, and 560x780; headless Chromium',
    nativeUsb: false,
    nativeAcceptance: false,
    evidence
  };
  fs.writeFileSync(path.join(evidence, 'hardware-ui-verification.json'), JSON.stringify(report, null, 2));
  console.log('PASS hardware UI fixture: ' + checks.length + ' checks\n' + evidence);
  await en.close();
  await page.close();
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
});
