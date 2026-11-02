#!/usr/bin/env node
'use strict';

// Headless integration check for the shipped renderer page and App connections
// route. The preload API is a local fixture; this does not launch Electron or
// query a real USB device. Set OPENBOT_HARDWARE_SNAPSHOT_JSON to additionally
// render a separately supplied normalized snapshot without storing its JSON.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_HARDWARE_UI_EVIDENCE ||
  '/Volumes/酷狼/构建产物/ESP32/esp32-openbot-20261023-01a168b0/ui';
const executablePath = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
const reservedTestAddress = '192.0.2.42';
let browser;

function fixtureSnapshot(overrides) {
  const now = Date.now();
  return Object.assign({
    available: true,
    checking: false,
    checkedAt: now,
    error: null,
    companion: {
      enabled: true,
      bot: { id: 'fixture-bot', name: 'HarvisBrain', avatar: 'peek', color: '#2878f2' },
      presence: { status: 'visible', label: '桌面伙伴在线' }
    },
    devices: [{
      id: 'fixture-esp32', name: 'USB Serial Device', manufacturer: 'Fixture vendor', product: 'Fixture serial bridge',
      vendorId: '303a', productId: '1001', transport: 'usb', connected: true,
      port: '/dev/cu.usbserial-fixture', lastSeenAt: now,
      info: { chip: null, board: 'fixture-board', firmware: null, flashBytes: null, psramBytes: null,
        assetsBytes: null, screen: null, camera: null, audio: null, wireless: [] },
      infoObservedAt: now, infoSource: 'serial-log',
      serial: { status: 'ok', checkedAt: now, bytes: 124 },
      runtime: {
        state: 'wifi_configuring', observedAt: now - 20 * 60 * 1000,
        stateObservedAt: now - 12 * 60 * 1000,
        ipAddress: reservedTestAddress, ipObservedAt: now - 7 * 60 * 1000,
        freeSramBytes: 32768, freeSramObservedAt: now - 2 * 60 * 1000
      },
      sync: { policy: 'follow-desktop', status: 'needs-firmware', reason: 'firmware-protocol-missing' },
      voice: { status: 'needs-bridge' }
    }]
  }, overrides || {});
}

function readOptionalSnapshot() {
  const input = process.env.OPENBOT_HARDWARE_SNAPSHOT_JSON;
  if (!input) return null;
  const parsed = JSON.parse(fs.readFileSync(input, 'utf8'));
  const snapshot = parsed && parsed.snapshot ? parsed.snapshot : parsed;
  assert(snapshot && typeof snapshot.available === 'boolean' && Array.isArray(snapshot.devices),
    'external snapshot must be a normalized hardware status object');
  return snapshot;
}

async function installFixture(page, initialSnapshot) {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.__rendererErrors = pageErrors;
  await page.addInitScript(({ snapshot }) => {
    const state = {
      version: 4, activeId: 'ui_bot', primaryBotId: 'ui_bot', view: 'chat',
      showProgress: true, showToolDetails: false,
      bots: [{ id: 'ui_bot', name: '门门', avatar: 'peek', color: '#2878f2', model: 'grok-4',
        persona: 'Fixture only', temperature: 0.7, messages: [], files: [], skills: [], channels: {},
        memory: { profile: '', journal: [] } }],
      shared: { files: [], skills: [] }
    };
    const config = { hasKey: false, apiKeyMasked: '', baseUrl: 'https://fixture.invalid/v1',
      source: 'none', profiles: [], activeProfileId: '' };
    const fixture = { state, config, snapshot, changed: null, hardwareStatusCalls: 0 };
    fixture.emit = value => { fixture.snapshot = value; if (fixture.changed) fixture.changed(value); };
    window.__fixture = fixture;
    window.grokbot = {
      isDesktop: true,
      uiLanguage: 'zh-CN',
      loadState: async () => state,
      saveState: async next => { Object.assign(state, next); return { ok: true }; },
      getConfig: async () => config,
      setConfig: async next => { Object.assign(config, next); return config; },
      channelStatus: async () => ({}),
      listTasks: async () => ({ ok: true, tasks: [] }),
      listAgents: async () => ({ ok: true, agents: [] }),
      dispatchTask: async args => ({ ok: true, task: { ...args, id: 'fixture-task', status: 'queued' } }),
      nodeGet: async () => ({}),
      vaultInfo: async () => ({ ok: true, dir: '/fixture/shared', files: [] }),
      info: async () => ({ version: 'fixture', platform: 'fixture' }),
      toolApprove: async () => ({ ok: true }),
      onToolApproval: () => {},
      onDelta: () => {}, onDone: () => {}, onError: () => {}, onStatus: () => {},
      onChannelStatus: () => {}, onChannelMessage: () => {}, onTaskUpdate: () => {},
      hardwareStatus: async () => { fixture.hardwareStatusCalls++; return fixture.snapshot; },
      hardwareRefresh: async () => fixture.snapshot,
      hardwareProbe: async () => fixture.snapshot,
      hardwareImportReport: async () => ({ snapshot: fixture.snapshot }),
      onHardwareChanged: callback => { fixture.changed = callback; return () => { fixture.changed = null; }; }
    };
  }, { snapshot: initialSnapshot });
}

async function openHardware(page) {
  await page.goto('file://' + path.join(root, 'renderer/index.html'));
  await page.waitForSelector('#chat-input');
  await page.waitForFunction(() => !document.querySelector('#workspace').classList.contains('hidden'));
  await page.click('#btn-settings');
  await page.locator('#set-tab-apps').click();
  await page.locator('#apps-hardware-open').waitFor();
  await page.locator('#apps-hardware-open').click();
  await page.locator('#hardware-title').waitFor();
  await page.waitForFunction(() => window.__fixture.hardwareStatusCalls > 0 &&
    !document.querySelector('#hardware-message').textContent.includes('正在读取'));
}

async function captureWorkbench(page, prefix) {
  await page.waitForTimeout(260);
  await page.locator('#apps-hardware-open').evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }));
  await page.screenshot({ path: path.join(evidence, prefix + '-full.png'), fullPage: false });
  await page.setViewportSize({ width: 1440, height: 1600 });
  await page.locator('#apps-hardware-open').evaluate(element => element.scrollIntoView({ block: 'start', behavior: 'instant' }));
  await page.locator('#apps-hardware').screenshot({ path: path.join(evidence, prefix + '-hardware-group.png') });
  await page.locator('#hardware-phone-panel').screenshot({ path: path.join(evidence, prefix + '-android-section.png') });
  await page.locator('.hardware-host').screenshot({ path: path.join(evidence, prefix + '-host-inventory.png') });
  await page.locator('.hardware-plans').screenshot({ path: path.join(evidence, prefix + '-access-plan.png') });
  await page.locator('#hardware-section').screenshot({ path: path.join(evidence, prefix + '-hardware-card.png') });
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function run() {
  fs.mkdirSync(evidence, { recursive: true });
  const optionalSnapshot = readOptionalSnapshot();
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
  await installFixture(page, fixtureSnapshot());
  await openHardware(page);

  assert.equal(await page.locator('#set-panel-apps').isVisible(), true);
  assert.equal(await page.locator('#hardware-phone-panel').isVisible(), true, 'Android controls should be visible in the expanded Hardware devices group');
  assert.equal(await page.locator('#hardware-refresh').isVisible(), true, 'read-only local inventory control should remain visible');
  assert.equal(await page.locator('#apps-hardware-open').isVisible(), true, 'Hardware devices group heading should remain visible');
  assert.equal(await page.locator('#hardware-section').evaluate(element => element.closest('#apps-hardware') !== null), true,
    'USB serial card should live in the unified Hardware devices group');
  assert.equal(await page.locator('#apps-hardware').evaluate(element => element.compareDocumentPosition(document.querySelector('#apps-software-title')) & Node.DOCUMENT_POSITION_FOLLOWING ? true : false), true,
    'Hardware devices should precede Software apps');
  assert.equal(await page.locator('#hardware-phone-refresh').innerText(), '刷新 Android');
  assert.equal(await page.locator('#hardware-usb-refresh').innerText(), '刷新 USB 串口');
  assert.equal(await page.locator('#hardware-refresh').innerText(), '查看设备');
  assert.match(await page.locator('#apps-hardware').innerText(), /这台设备的硬件/);
  assert.match(await page.locator('.hardware-plans > summary').innerText(), /接入计划[\s\S]*5 项待加入/);
  assert.equal(await page.locator('#hardware-title').innerText(), 'USB 串口设备');
  assert.equal(await page.locator('#hardware-status').getAttribute('data-state'), 'connected');
  assert.match(await page.locator('#hardware-section').innerText(), /形象同步未接通，待设备协议验证/);
  assert.match(await page.locator('#hardware-section').innerText(), /当前屏幕动画未同步到设备/);
  assert.match(await page.locator('#hardware-section').innerText(), /语音对话待接入/);
  await page.locator('[data-hardware-details^="info:"] summary').click();
  const addressFact = page.locator('.hardware-runtime-facts .hardware-fact').filter({ has: page.getByText('网络地址（最近读取）') });
  assert.match(await addressFact.innerText(), new RegExp(reservedTestAddress.replaceAll('.', '\\.')));
  assert.match(await addressFact.innerText(), /非实时/);
  assert.match(await page.locator('.hardware-runtime-facts').innerText(), /等待 Wi-Fi 配网/);
  assert.doesNotMatch(await page.locator('.hardware-runtime-facts').innerText(), /Wi-Fi 已连接/);
  const runtimeNotes = await page.locator('.hardware-runtime-facts .hardware-fact').evaluateAll(facts =>
    Object.fromEntries(facts.map(fact => [fact.querySelector('dt').textContent,
      fact.querySelector('.hardware-fact-note')?.textContent || ''])));
  assert.notEqual(runtimeNotes['运行状态'], runtimeNotes['网络地址（最近读取）']);
  assert.notEqual(runtimeNotes['网络地址（最近读取）'], runtimeNotes['可用 SRAM']);
  await captureWorkbench(page, 'hardware-workbench-renderer-fixture');

  const runtimeOnly = fixtureSnapshot();
  runtimeOnly.devices[0].info = null;
  await page.evaluate(value => window.__fixture.emit(value), runtimeOnly);
  assert.match(await addressFact.innerText(), new RegExp(reservedTestAddress.replaceAll('.', '\\.')));
  assert.match(await page.locator('#hardware-section').innerText(), /尚未读取设备探测信息/);

  const missingAddress = fixtureSnapshot();
  missingAddress.devices[0].runtime.ipAddress = '';
  await page.evaluate(value => window.__fixture.emit(value), missingAddress);
  assert.match(await addressFact.innerText(), /未读取/);
  assert.match(await addressFact.innerText(), /非实时/);
  assert.deepEqual(page.__rendererErrors, [], 'full renderer fixture should not raise page exceptions');

  let realSnapshotScreenshot = null;
  if (optionalSnapshot) {
    await page.evaluate(value => window.__fixture.emit(value), optionalSnapshot);
    await page.waitForFunction(() => !document.querySelector('#hardware-message').textContent.includes('正在读取'));
    const deviceCount = await page.locator('.hardware-device').count();
    assert(deviceCount > 0, 'external snapshot should contain at least one device record');
    const infoSummary = page.locator('[data-hardware-details^="info:"] summary').first();
    if (await infoSummary.count()) {
      if (!await infoSummary.evaluate(element => element.parentElement.open)) await infoSummary.click();
    }
    realSnapshotScreenshot = 'hardware-workbench-supplied-snapshot-full.png';
    await captureWorkbench(page, 'hardware-workbench-supplied-snapshot');
    const pageText = await page.locator('#hardware-section').innerText();
    if (optionalSnapshot.devices.some(device => device && device.sync && device.sync.status === 'needs-firmware')) {
      assert.match(pageText, /形象同步未接通，待设备协议验证/);
    }
    assert.doesNotMatch(pageText, /需要固件适配|待固件适配|屏幕同步待设备端接入/);
    const firstRuntime = optionalSnapshot.devices[0] && optionalSnapshot.devices[0].runtime;
    const renderedAddress = await page.locator('.hardware-device').first()
      .locator('.hardware-runtime-facts').innerText();
    assert.match(renderedAddress, /网络地址（最近读取）/);
    if (firstRuntime && typeof firstRuntime.ipAddress === 'string' && firstRuntime.ipAddress.trim()) {
      assert(renderedAddress.includes(firstRuntime.ipAddress.trim()), 'first device address should match the supplied snapshot');
    } else {
      assert.match(renderedAddress, /网络地址（最近读取）\s+未读取/);
    }
    const renderedRuntimeFacts = await page.locator('.hardware-device').first()
      .locator('.hardware-runtime-facts .hardware-fact').evaluateAll(facts =>
        Object.fromEntries(facts.map(fact => [fact.querySelector('dt').textContent, {
          value: fact.querySelector('dd').textContent,
          note: fact.querySelector('.hardware-fact-note')?.textContent || ''
        }])));
    if (firstRuntime && firstRuntime.state === 'wifi_connected') {
      assert.match(renderedRuntimeFacts['运行状态'].value, /Wi-Fi 已连接/);
    }
    for (const [field, label] of [
      ['stateObservedAt', '运行状态'], ['ipObservedAt', '网络地址（最近读取）'], ['freeSramObservedAt', '可用 SRAM']
    ]) {
      if (!firstRuntime || !renderedRuntimeFacts[label]) continue;
      const timestamp = Number.isFinite(firstRuntime[field]) ? firstRuntime[field] : firstRuntime.observedAt;
      if (!Number.isFinite(timestamp)) continue;
      const formatted = await page.evaluate(value => window.OpenBotI18n.date(value, { dateStyle: 'medium', timeStyle: 'short' }), timestamp);
      assert(renderedRuntimeFacts[label].note.includes(formatted), `${label} should use its own observation time or the shared fallback`);
      assert.match(renderedRuntimeFacts[label].note, /非实时/);
    }
  }

  const report = {
    ok: true,
    rendererPage: 'renderer/index.html',
    route: 'Settings → App connections',
    checks: [
      'Full renderer page loads with local fixture APIs and opens Settings → App connections.',
      'USB serial hardware is grouped under Hardware devices; Android discovery, read-only local inventory, and access plans remain, with distinct Android and USB refresh labels.',
      'Image sync copy describes an unconnected state pending protocol verification; screen animation and voice remain explicitly not connected.',
      'State, IP and SRAM use separate non-live observation times with the shared timestamp as fallback; an absent address renders as not read.',
      ...(optionalSnapshot ? ['Supplied normalized snapshot is rendered without copying its JSON into the test fixture or report.'] : [])
    ],
    fixture: 'Local synthetic preload bridge; no Electron, native USB, real user profile or firmware connection.',
    optionalSnapshotProvided: Boolean(optionalSnapshot),
    optionalSnapshotScreenshot: realSnapshotScreenshot,
    browser: executablePath,
    viewport: '1440x900; headless Chromium',
    nativeAcceptance: false,
    evidence
  };
  fs.writeFileSync(path.join(evidence, 'hardware-workbench-verification.json'), JSON.stringify(report, null, 2));
  console.log('PASS actual renderer workbench fixture: ' + report.checks.length + ' checks');
  console.log(evidence);
  await page.close();
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
});
