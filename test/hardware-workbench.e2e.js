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
  '/Users/mac/Library/Caches/OpenBot/tmp/esp32-integration-20261025/hardware-workbench';
const skipScreenshots = process.env.OPENBOT_HARDWARE_UI_SKIP_SCREENSHOTS === '1';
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

function voiceSnapshot(baseSnapshot, options = {}) {
  const value = structuredClone(baseSnapshot);
  value.gateway = value.gateway || { running: true, devices: [{ id: 'fixture-esp32', connected: true, ready: true,
    state: 'ready', sessionId: 'synthetic-session-1', generation: 1 }] };
  value.bridge = Object.assign({
    enabled: true,
    available: true,
    connected: true,
    status: 'ready',
    deviceId: 'fixture-esp32',
    target: { id: 'fixture-bot', name: 'HarvisBrain' },
    inputMode: 'ptt',
    state: 'ptt-idle',
    recording: false,
    ptt: { supported: true, protocolVersion: 2, limitPolicy: 'cancel', terminalReason: null,
      recording: false, turnEpoch: 40, captureId: null, stopPending: false,
      deviceStopConfirmed: false, cancellationPending: false },
    runtime: { bindingState: 'bound', control: { status: 'idle' } },
    tts: { provider: 'mlx-local', phase: 'ready' }
  }, options.bridge || {});
  if (options.ptt) value.bridge.ptt = Object.assign({}, value.bridge.ptt, options.ptt);
  return value;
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
  page.on('console', message => { if (message.type() === 'error') pageErrors.push('console: ' + message.text()); });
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
    const fixture = { state, config, snapshot, changed: null, hardwareStatusCalls: 0,
      hardwareSnapshotCalls: 0, deferHardwareSnapshots: false, snapshotWaiters: [], pttCalls: [], nextPttEpoch: 41,
      lastPointerId: null };
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 240;
    const context = canvas.getContext('2d');
    context.fillStyle = '#f4f6f8'; context.fillRect(0, 0, 320, 240);
    context.fillStyle = '#252a31'; context.font = 'bold 18px sans-serif';
    context.fillText('SIMULATED SCREEN', 22, 36);
    context.font = '14px sans-serif'; context.fillText('Synthetic fixture only', 22, 60);
    context.fillStyle = '#68aee8'; context.fillRect(22, 88, 276, 126);
    context.fillStyle = '#fff'; context.font = 'bold 16px sans-serif'; context.fillText('320 × 240', 118, 157);
    fixture.screenDataUrl = canvas.toDataURL('image/png');
    fixture.emit = value => { fixture.snapshot = value; if (fixture.changed) fixture.changed(value); };
    window.addEventListener('pointerdown', event => { fixture.lastPointerId = event.pointerId; }, true);
    fixture.resolveNextSnapshot = () => {
      const resolve = fixture.snapshotWaiters.shift();
      if (resolve) resolve({ ok: true, dataUrl: fixture.screenDataUrl, at: Date.now() });
    };
    window.__fixture = fixture;
    window.grokbot = {
      isDesktop: true,
      superbotStatus: async () => ({ enabled: false }),
      superbotSetEnabled: async () => ({ enabled: false }),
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
      hardwareSnapshot: async () => {
        fixture.hardwareSnapshotCalls++;
        if (fixture.deferHardwareSnapshots) return new Promise(resolve => fixture.snapshotWaiters.push(resolve));
        return { ok: true, dataUrl: fixture.screenDataUrl, at: Date.now() };
      },
      hardwarePttStart: async () => {
        fixture.pttCalls.push({ method: 'start' });
        const turnEpoch = fixture.nextPttEpoch++;
        return { ok: true, sessionId: 'synthetic-session-1', deviceId: 'fixture-esp32', generation: 1,
          turnEpoch, captureId: 'fixture-capture-' + turnEpoch };
      },
      hardwarePttStop: async value => {
        fixture.pttCalls.push({ method: 'stop', value });
        return { ok: true, turnEpoch: value.turnEpoch, captureId: value.captureId, reason: 'user_release', cancelled: false };
      },
      hardwarePttCancel: async value => {
        fixture.pttCalls.push({ method: 'cancel', value });
        return { ok: true, turnEpoch: value.turnEpoch, captureId: value.captureId, reason: value.reason || 'cancel', cancelled: true };
      },
      onHardwareChanged: callback => { fixture.changed = callback; return () => { fixture.changed = null; }; }
    };
  }, { snapshot: initialSnapshot });
}

async function assertNoHorizontalOverflow(page, width) {
  const dimensions = await page.evaluate(() => ({
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth
  }));
  assert(dimensions.scroll <= dimensions.client + 1,
    `horizontal overflow at ${width}px: ${JSON.stringify(dimensions)}`);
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
  try {
    await page.waitForFunction(() => window.__fixture.hardwareStatusCalls > 0 &&
      !document.querySelector('#hardware-message').textContent.includes('正在读取'));
  } catch (error) {
    const diagnostics = await page.evaluate(() => ({
      statusCalls: window.__fixture.hardwareStatusCalls,
      message: document.querySelector('#hardware-message')?.textContent,
      title: document.querySelector('#hardware-title')?.textContent
    })).catch(() => ({}));
    throw new Error(error.message + '; openHardware diagnostics: ' + JSON.stringify({ diagnostics, pageErrors: page.__rendererErrors }));
  }
}

async function captureWorkbench(page, prefix) {
  if (skipScreenshots) return;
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

async function captureMirrorWorkbench(page) {
  await page.locator('#hardware-snapshot-btn').click();
  await page.waitForFunction(() => window.__fixture.hardwareSnapshotCalls === 1 &&
    !!document.querySelector('.hardware-mirror-img'));
  const frame = page.locator('.hardware-mirror-img');
  assert.deepEqual(await frame.evaluate(image => [image.naturalWidth, image.naturalHeight, image.width, image.height]), [320, 240, 320, 240]);
  const lightProbe = await page.locator('.hardware-device-actions>.btn').evaluate(button => {
    const style = getComputedStyle(button);
    return { borderWidth: style.borderTopWidth, borderStyle: style.borderTopStyle,
      borderColor: style.borderTopColor, background: style.backgroundColor };
  });
  const avatarState = () => page.locator('.hardware-avatar .ob-avatar').evaluate(element => {
    const svg = element.querySelector('svg.obf-avatar,svg.obx-avatar');
    const body = svg && svg.querySelector('.obf-body,.obx-body');
    const bodyPaint = body && body.lastElementChild;
    return {
      avatar: element.dataset.avatar,
      displayAvatar: element.dataset.displayAvatar,
      expression: element.dataset.expression,
      graphic: svg && svg.classList.contains('obf-avatar') ? 'obf-avatar' : svg ? 'obx-avatar' : 'image',
      character: svg && (svg.dataset.character || svg.dataset.id),
      shapeMarkup: body ? body.innerHTML : '',
      bodyFill: bodyPaint ? getComputedStyle(bodyPaint).fill : ''
    };
  });
  const lightAvatar = await avatarState();
  assert.equal(lightProbe.borderWidth, '1px', 'the serial probe control should have a visible light-theme outline');
  assert.equal(lightProbe.borderStyle, 'solid');
  assert.equal(lightAvatar.avatar, 'peek');
  assert.equal(lightAvatar.displayAvatar, 'pal-peek');
  assert.equal(lightAvatar.character, 'peek');
  assert.equal(lightAvatar.bodyFill, 'rgb(40, 117, 255)');

  if (!skipScreenshots) {
    await page.setViewportSize({ width: 1440, height: 2100 });
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-renderer-fixture-mirror-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-renderer-fixture-mirror-card.png') });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  const darkProbe = await page.locator('.hardware-device-actions>.btn').evaluate(button => {
    const style = getComputedStyle(button);
    return { borderWidth: style.borderTopWidth, borderStyle: style.borderTopStyle,
      borderColor: style.borderTopColor, background: style.backgroundColor };
  });
  const darkAvatar = await avatarState();
  assert.equal(darkProbe.borderWidth, '1px', 'the serial probe control should have a visible dark-theme outline');
  assert.equal(darkProbe.borderStyle, 'solid');
  assert.equal(lightProbe.borderWidth, darkProbe.borderWidth);
  assert.equal(lightProbe.borderStyle, darkProbe.borderStyle);
  assert.deepEqual(
    { avatar: lightAvatar.avatar, displayAvatar: lightAvatar.displayAvatar, expression: lightAvatar.expression,
      graphic: lightAvatar.graphic, character: lightAvatar.character, shapeMarkup: lightAvatar.shapeMarkup },
    { avatar: darkAvatar.avatar, displayAvatar: darkAvatar.displayAvatar, expression: darkAvatar.expression,
      graphic: darkAvatar.graphic, character: darkAvatar.character, shapeMarkup: darkAvatar.shapeMarkup },
    'avatar identity and SVG shape should remain the same across themes'
  );
  assert.equal(darkAvatar.bodyFill, 'rgb(242, 183, 66)', 'the approved night palette colors Peek gold in dark mode');
  if (!skipScreenshots) {
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-renderer-fixture-mirror-dark.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-renderer-fixture-mirror-card-dark.png') });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  if (!skipScreenshots) {
    await page.setViewportSize({ width: 560, height: 2100 });
    await assertNoHorizontalOverflow(page, 560);
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-renderer-fixture-mirror-narrow.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  return {
    probeButton: { light: lightProbe, dark: darkProbe },
    avatar: { identityUnchanged: true, lightBodyFill: lightAvatar.bodyFill, darkBodyFill: darkAvatar.bodyFill,
      approvedThemeSource: 'renderer/openbot-avatar-theme.css · prefers-color-scheme: dark · data-character="peek"' }
  };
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
  assert.equal(await page.locator('#hardware-title').innerText(), '已连接硬件');
  assert.equal(await page.locator('#hardware-status').getAttribute('data-state'), 'connected');
  assert.equal(await page.locator('details[data-hardware-details^="info:"]').first().evaluate(element => element.open), false,
    'hardware and firmware details start collapsed in the default information hierarchy');
  assert.match(await page.locator('#hardware-section').innerText(), /设备固件尚不支持屏幕形象同步/);
  assert.match(await page.locator('#hardware-section').innerText(), /当前屏幕动画未同步到设备/);
  assert.match(await page.locator('#hardware-section').innerText(), /语音对话待接入/);
  assert.equal(await page.locator('#hardware-ptt-button').isDisabled(), true,
    'unknown voice readiness keeps PTT disabled at startup');
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /语音状态尚未读取/);
  const mirrorInfoSummary = page.locator('[data-hardware-details^="info:"] summary').first();
  if (!await mirrorInfoSummary.evaluate(element => element.parentElement.open)) await mirrorInfoSummary.click();
  const addressFact = page.locator('.hardware-runtime-facts .hardware-fact').filter({ has: page.getByText('网络地址（最近读取）') });
  assert.match(await addressFact.innerText(), new RegExp(reservedTestAddress.replaceAll('.', '\\.')));
  assert.match(await addressFact.innerText(), /非实时/);
  assert.match(await page.locator('.hardware-runtime-facts').innerText(), /历史运行状态\s+等待 Wi-Fi 配网/);
  assert.doesNotMatch(await page.locator('.hardware-runtime-facts').innerText(), /Wi-Fi 已连接/);
  const runtimeNotes = await page.locator('.hardware-runtime-facts .hardware-fact').evaluateAll(facts =>
    Object.fromEntries(facts.map(fact => [fact.querySelector('dt').textContent,
      fact.querySelector('.hardware-fact-note')?.textContent || ''])));
  assert.notEqual(runtimeNotes['历史运行状态'], runtimeNotes['网络地址（最近读取）']);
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

  const mirrorSnapshot = JSON.parse(JSON.stringify(fixtureSnapshot()));
  const display = {
    deviceId: 'fixture-esp32', sessionId: 'synthetic-session-1', generation: 1,
    policy: 'follow-desktop', status: 'needs-firmware',
    active: { botId: 'fixture-bot', revision: 'fixture-revision', sha256: 'b'.repeat(64) },
    firmware: { protocolVersion: 1, chip: 'ESP32-S3', board: 'zhengchen-minicam-wifi',
      version: 'fixture-firmware', elfSha256: 'a'.repeat(64) },
    live: { readAt: Date.now(), volume: 35, wifiSignal: 'strong', wifiSsid: 'fixture-network', brightness: 72 }
  };
  mirrorSnapshot.display = display;
  mirrorSnapshot.devices[0].sync = display;
  mirrorSnapshot.gateway = { running: true, devices: [{ id: 'fixture-esp32', connected: true, ready: true,
    state: 'ready', sessionId: 'synthetic-session-1', generation: 1 }] };
  mirrorSnapshot.bridge = { available: false, status: 'unavailable', reason: 'VOICE_RUNTIME_UNAVAILABLE',
    target: mirrorSnapshot.companion.bot };
  await page.evaluate(value => window.__fixture.emit(value), mirrorSnapshot);
  assert.match(await page.locator('.hardware-live-status').innerText(), /音量 35\/100 · Wi-Fi 强 · OpenBot 网关已接通/);
  assert.match(await page.locator('.hardware-voice-status').innerText(), /语音未就绪/);
  assert.notEqual(await page.locator('.hardware-voice-status').getAttribute('data-state'), 'connected',
    'a connected gateway must not be presented as a ready voice session');
  assert.match(await page.locator('.hardware-voice-facts').innerText(), /语音连接\s+暂不可用/);
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /Mac 语音服务尚未就绪/);
  assert.doesNotMatch(await page.locator('.hardware-voice').innerText(), /unavailable|语音运行时/);
  if (!await mirrorInfoSummary.evaluate(element => element.parentElement.open)) await mirrorInfoSummary.click();
  const wifiFact = page.locator('.hardware-live-facts .hardware-fact').filter({ has: page.getByText('Wi-Fi 信号') });
  assert.equal(await wifiFact.locator('dd').innerText(), '强 · fixture-network', 'the SSID should remain attached to the Wi-Fi signal fact');
  assert.equal(await wifiFact.locator('.hardware-fact-note').count(), 0, 'the SSID should not sit as a detached fact note');
  assert.match(await page.locator('#hardware-section').innerText(), /当前固件（设备回读）/);
  assert.match(await page.locator('#hardware-section').innerText(), /按键（源码参考）/);
  assert.equal(await page.locator('#hardware-snapshot-btn').isVisible(), true);
  await page.evaluate(() => {
    const marker = document.createElement('p');
    marker.id = 'hardware-fixture-marker';
    marker.textContent = 'Synthetic fixture only · screen frame generated locally, not captured from hardware.';
    marker.style.cssText = 'margin:8px 0 0;padding:6px 8px;border:1px solid #bfdbfe;border-radius:6px;background:#eff6ff;color:#1e3a8a;font:11px sans-serif;';
    document.querySelector('#apps-hardware').insertBefore(marker, document.querySelector('#hardware-section'));
  });
  const mirrorVisualEvidence = await captureMirrorWorkbench(page);

  const wifiOnlySnapshot = JSON.parse(JSON.stringify(mirrorSnapshot));
  wifiOnlySnapshot.devices[0].connected = false;
  await page.evaluate(value => window.__fixture.emit(value), wifiOnlySnapshot);
  assert.equal(await page.locator('#hardware-section .hardware-device-status').getAttribute('data-state'), 'offline');
  assert.equal(await page.locator('#hardware-snapshot-btn').isDisabled(), false,
    'an authenticated ready Wi-Fi gateway session should keep mirror capture enabled when USB is unplugged');
  const beforeWifiCapture = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.locator('#hardware-snapshot-btn').click();
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count, beforeWifiCapture, { timeout: 1000 });

  const noGatewaySnapshot = JSON.parse(JSON.stringify(mirrorSnapshot));
  delete noGatewaySnapshot.gateway;
  await page.evaluate(value => window.__fixture.emit(value), noGatewaySnapshot);
  assert.equal(await page.locator('#hardware-snapshot-btn').isDisabled(), true,
    'USB presence alone must not prove an authenticated Wi-Fi display session');

  const disconnectedGateway = JSON.parse(JSON.stringify(wifiOnlySnapshot));
  disconnectedGateway.devices[0].connected = true;
  disconnectedGateway.gateway.running = false;
  disconnectedGateway.gateway.devices[0].connected = false;
  disconnectedGateway.gateway.devices[0].ready = false;
  await page.evaluate(value => window.__fixture.emit(value), disconnectedGateway);
  assert.equal(await page.locator('#hardware-snapshot-btn').isDisabled(), true,
    'a disconnected gateway must disable mirror capture even when the USB record is present');

  const staleGatewaySession = JSON.parse(JSON.stringify(mirrorSnapshot));
  staleGatewaySession.gateway.devices[0].sessionId = 'stale-session';
  await page.evaluate(value => window.__fixture.emit(value), staleGatewaySession);
  assert.equal(await page.locator('#hardware-snapshot-btn').isDisabled(), true,
    'the gateway session must match the active display session when session identity is present');

  await page.evaluate(value => window.__fixture.emit(value), mirrorSnapshot);

  const firstAutoCount = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.locator('.hardware-mirror-auto input').check();
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count, firstAutoCount, { timeout: 3500 });
  const afterFirstAuto = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.locator('.hardware-mirror-auto input').uncheck();

  await page.evaluate(() => { window.__fixture.deferHardwareSnapshots = true; });
  await page.locator('.hardware-mirror-auto input').check();
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count &&
    window.__fixture.snapshotWaiters.length === 1, afterFirstAuto, { timeout: 3500 });
  await page.locator('#apps-hardware-open').click();
  await page.waitForFunction(() => !document.querySelector('#apps-hardware').open);
  const collapsedCalls = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.waitForTimeout(2200);
  assert.equal(await page.evaluate(() => window.__fixture.hardwareSnapshotCalls), collapsedCalls,
    'collapsing the Hardware devices details must clear its auto-refresh timer');

  const nextSnapshot = JSON.parse(JSON.stringify(mirrorSnapshot));
  nextSnapshot.devices.push({ ...nextSnapshot.devices[0], id: 'fixture-esp32-next', name: 'Replacement fixture display',
    port: '/dev/cu.usbserial-next', sync: null });
  nextSnapshot.display.deviceId = 'fixture-esp32-next';
  nextSnapshot.display.sessionId = 'synthetic-session-2';
  nextSnapshot.display.generation = 2;
  nextSnapshot.display.active.revision = 'replacement-session-revision';
  nextSnapshot.devices[1].sync = nextSnapshot.display;
  nextSnapshot.gateway.devices.push({ id: 'fixture-esp32-next', connected: true, ready: true,
    state: 'ready', sessionId: 'synthetic-session-2', generation: 2 });
  await page.evaluate(value => { window.__fixture.snapshot = value; window.__fixture.resolveNextSnapshot(); }, nextSnapshot);
  await page.evaluate(() => { window.__fixture.deferHardwareSnapshots = false; });
  const beforeReopenCalls = await page.evaluate(() => window.__fixture.hardwareStatusCalls);
  await page.locator('#apps-hardware-open').click();
  await page.waitForFunction(count => window.__fixture.hardwareStatusCalls > count, beforeReopenCalls, { timeout: 2500 });
  assert.equal(await page.locator('#hardware-snapshot-btn').getAttribute('data-device-id'), 'fixture-esp32-next');
  assert.equal(await page.locator('.hardware-mirror-img').count(), 0,
    'an old in-flight frame must not appear after the display device/session changes');
  await page.waitForFunction(() => !!document.querySelector('.hardware-mirror-img'), { timeout: 3500 });
  assert.equal(await page.locator('.hardware-mirror-img').evaluate(image => image.closest('.hardware-device').querySelector('#hardware-snapshot-btn').dataset.deviceId), 'fixture-esp32-next');
  await page.locator('.hardware-mirror-auto input').uncheck();

  const beforeSessionCapture = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.evaluate(() => { window.__fixture.deferHardwareSnapshots = true; });
  await page.locator('.hardware-mirror-auto input').check();
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count &&
    window.__fixture.snapshotWaiters.length === 1, beforeSessionCapture, { timeout: 3500 });
  const nextSession = JSON.parse(JSON.stringify(nextSnapshot));
  nextSession.display.sessionId = 'synthetic-session-3';
  nextSession.display.generation = 3;
  nextSession.devices[1].sync.sessionId = 'synthetic-session-3';
  nextSession.devices[1].sync.generation = 3;
  nextSession.gateway.devices[1].sessionId = 'synthetic-session-3';
  nextSession.gateway.devices[1].generation = 3;
  await page.evaluate(value => window.__fixture.emit(value), nextSession);
  await page.waitForFunction(() => !document.querySelector('.hardware-mirror-img'));
  await page.evaluate(() => { window.__fixture.resolveNextSnapshot(); window.__fixture.deferHardwareSnapshots = false; });
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.hardware-mirror-img').count(), 0,
    'a delayed frame from a replaced gateway session must not render for the same USB device id');
  const afterSessionInvalidation = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count &&
    !!document.querySelector('.hardware-mirror-img'), afterSessionInvalidation, { timeout: 3500 });
  await page.locator('.hardware-mirror-auto input').uncheck();

  const hiddenAutoCount = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.evaluate(() => { window.__fixture.deferHardwareSnapshots = true; });
  await page.locator('.hardware-mirror-auto input').check();
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count &&
    window.__fixture.snapshotWaiters.length === 1, hiddenAutoCount, { timeout: 3500 });
  await page.locator('#set-tab-general').click();
  await page.waitForFunction(() => document.querySelector('#set-panel-apps').hidden);
  const hiddenPanelCalls = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.waitForTimeout(2200);
  assert.equal(await page.evaluate(() => window.__fixture.hardwareSnapshotCalls), hiddenPanelCalls,
    'hiding App connections must not rearm the screen refresh timer');
  await page.evaluate(() => { window.__fixture.resolveNextSnapshot(); window.__fixture.deferHardwareSnapshots = false; });
  const beforeResumeStatus = await page.evaluate(() => window.__fixture.hardwareStatusCalls);
  await page.locator('#set-tab-apps').click();
  await page.waitForFunction(() => !document.querySelector('#set-panel-apps').hidden);
  await page.waitForFunction(count => window.__fixture.hardwareStatusCalls > count, beforeResumeStatus, { timeout: 2500 });
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count, hiddenPanelCalls, { timeout: 3500 });
  await page.locator('.hardware-mirror-auto input').uncheck();

  const beforeUnboundDisplay = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  const unboundDisplay = JSON.parse(JSON.stringify(nextSession));
  unboundDisplay.display.deviceId = '';
  unboundDisplay.devices[1].sync = null;
  await page.evaluate(value => window.__fixture.emit(value), unboundDisplay);
  assert.equal(await page.locator('#hardware-snapshot-btn').count(), 0,
    'a sole connected USB record must not become a mirror target when display.deviceId is absent');
  await page.waitForTimeout(2200);
  assert.equal(await page.evaluate(() => window.__fixture.hardwareSnapshotCalls), beforeUnboundDisplay,
    'automatic screen refresh must remain idle without an exact display device id');

  const voiceHostError = voiceSnapshot(mirrorSnapshot, { bridge: {
    available: false, connected: true, status: 'unavailable', reason: 'VOICE_RUNTIME_UNAVAILABLE'
  } });
  await page.evaluate(value => window.__fixture.emit(value), voiceHostError);
  assert.equal(await page.locator('#hardware-ptt-button').isDisabled(), true,
    'a connected gateway/device does not enable PTT when the voice host is not ready');
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /Mac 语音服务尚未就绪/);
  if (!skipScreenshots) {
    await page.setViewportSize({ width: 1440, height: 2100 });
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-host-error-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-host-error-card.png') });
  }

  const voiceUnsupported = voiceSnapshot(mirrorSnapshot, {
    bridge: { available: false, connected: true, status: 'unavailable', reason: 'HARDWARE_PTT_PROTOCOL_UNSUPPORTED' },
    ptt: { supported: false }
  });
  await page.evaluate(value => window.__fixture.emit(value), voiceUnsupported);
  assert.equal(await page.locator('#hardware-ptt-button').isDisabled(), true);
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /固件不支持此按住说话协议/);
  if (!skipScreenshots) {
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-firmware-unsupported-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-firmware-unsupported-card.png') });
  }

  const voiceMuted = voiceSnapshot(mirrorSnapshot, { bridge: {
    available: false, connected: true, status: 'unavailable', muted: true, reason: ''
  } });
  await page.evaluate(value => window.__fixture.emit(value), voiceMuted);
  assert.equal(await page.locator('#hardware-ptt-button').isDisabled(), true);
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /语音输入已静音/);
  if (!skipScreenshots) await page.locator('.hardware-voice').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-muted-voice-card.png') });

  const voiceCancelling = voiceSnapshot(mirrorSnapshot, { ptt: { cancellationPending: true } });
  await page.evaluate(value => window.__fixture.emit(value), voiceCancelling);
  assert.equal(await page.locator('#hardware-ptt-button').isDisabled(), true,
    'PTT remains unavailable until the prior capture cancellation has finished');

  const voiceReady = voiceSnapshot(mirrorSnapshot);
  await page.evaluate(value => window.__fixture.emit(value), voiceReady);
  assert.equal(await page.locator('#hardware-ptt-button').isDisabled(), false);
  assert.match(await page.locator('.hardware-voice-status').innerText(), /语音已就绪/);
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /按住开始收音，松开结束/);
  assert.match(await page.locator('.hardware-companion-note').innerText(), /设备对话已接通/,
    'the companion card agrees with the ready voice host when both target the same Bot');
  assert.doesNotMatch(await page.locator('.hardware-companion-note').innerText(), /尚待接入/);
  const beforeReadyMirror = await page.evaluate(() => window.__fixture.hardwareSnapshotCalls);
  await page.locator('#hardware-snapshot-btn').click();
  await page.waitForFunction(count => window.__fixture.hardwareSnapshotCalls > count && !!document.querySelector('.hardware-mirror-img'), beforeReadyMirror);
  if (!skipScreenshots) {
    await page.setViewportSize({ width: 1440, height: 2100 });
    const infoDetails = page.locator('details[data-hardware-details^="info:"]').first();
    if (!await infoDetails.evaluate(element => element.open)) await infoDetails.locator('summary').click();
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-expanded-card.png') });
    await page.evaluate(value => {
      document.querySelectorAll('details[data-hardware-details][open] > summary').forEach(summary => summary.click());
      window.__fixture.emit(value);
    }, voiceReady);
    assert.equal(await page.locator('details[data-hardware-details^="info:"]').first().evaluate(element => element.open), false,
      'collapsed detail state is restored before capturing the default view');
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-default-collapsed-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-default-collapsed-card.png') });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-dark-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-dark-card.png') });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 560, height: 900 });
    await assertNoHorizontalOverflow(page, 560);
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-narrow-top-viewport.png') });
    await page.locator('.hardware-voice').scrollIntoViewIfNeeded();
    const narrowVoiceRect = await page.locator('.hardware-voice').evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, viewportHeight: window.innerHeight };
    });
    assert(narrowVoiceRect.top >= 0 && narrowVoiceRect.bottom <= narrowVoiceRect.viewportHeight,
      `the PTT card should scroll fully into the narrow viewport: ${JSON.stringify(narrowVoiceRect)}`);
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-narrow-scrolled-voice-viewport.png') });
    await page.locator('.hardware-voice').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-ready-narrow-voice-card.png') });
    await page.setViewportSize({ width: 1440, height: 2100 });
    await page.locator('#hardware-title').scrollIntoViewIfNeeded();
  }

  const pttButton = page.locator('#hardware-ptt-button');
  const speaking = voiceSnapshot(mirrorSnapshot, { bridge: { state: 'speaking' } });
  await page.evaluate(value => window.__fixture.emit(value), speaking);
  assert.equal(await pttButton.isDisabled(), false);
  assert.match(await pttButton.innerText(), /按住打断并说话/);
  const pttStartsBeforeRecording = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.scrollIntoViewIfNeeded();
  const buttonBox = await pttButton.boundingBox();
  await page.mouse.move(buttonBox.x + buttonBox.width / 2, buttonBox.y + buttonBox.height / 2);
  await page.mouse.down();
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, pttStartsBeforeRecording);
  const recordingEpoch = await page.evaluate(() => window.__fixture.nextPttEpoch - 1);
  const recordingCaptureId = 'fixture-capture-' + recordingEpoch;
  const recording = voiceSnapshot(mirrorSnapshot, {
    bridge: { state: 'recording', recording: true },
    ptt: { recording: true, turnEpoch: recordingEpoch, captureId: recordingCaptureId }
  });
  await page.evaluate(value => window.__fixture.emit(value), recording);
  assert.equal(await pttButton.getAttribute('aria-pressed'), 'true');
  assert.match(await pttButton.innerText(), /正在收音 · 松开结束/);
  if (!skipScreenshots) {
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-recording-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-recording-card.png') });
  }
  await page.mouse.up();
  await page.waitForFunction(() => window.__fixture.pttCalls.some(call => call.method === 'stop'));
  const stopValue = await page.evaluate(() => window.__fixture.pttCalls.find(call => call.method === 'stop').value);
  assert.deepEqual({ turnEpoch: stopValue.turnEpoch, captureId: stopValue.captureId },
    { turnEpoch: recordingEpoch, captureId: recordingCaptureId }, 'release is bound to the exact host-returned capture');
  const released = voiceSnapshot(mirrorSnapshot, {
    bridge: { state: 'ptt-idle', recording: false },
    ptt: { recording: false, turnEpoch: recordingEpoch, captureId: recordingCaptureId,
      terminalReason: 'user_release', deviceStopConfirmed: true }
  });
  await page.evaluate(value => window.__fixture.emit(value), released);
  const stoppedNote = await page.locator('#hardware-ptt-note').innerText();
  assert.match(stoppedNote, /设备已确认停止收音/);
  assert.match(stoppedNote, /识别或回复状态/);
  assert.doesNotMatch(stoppedNote, /已提交|已发送/,
    'a physical stop receipt does not claim ASR or host/Bot submission');
  if (!skipScreenshots) await page.locator('.hardware-voice').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-stopped-awaiting-result-card.png') });

  const speakingAgain = voiceSnapshot(mirrorSnapshot, {
    bridge: { state: 'speaking' },
    ptt: { recording: false, turnEpoch: recordingEpoch, captureId: recordingCaptureId,
      terminalReason: 'user_release', deviceStopConfirmed: true }
  });
  await page.evaluate(value => window.__fixture.emit(value), speakingAgain);
  assert.match(await pttButton.innerText(), /按住打断并说话/);
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /回复正在播报/,
    'the bridge speaking state takes precedence over a retained user-release reason');
  if (!skipScreenshots) await page.locator('.hardware-voice').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-speaking-after-release-card.png') });

  const transcriptionFailed = voiceSnapshot(mirrorSnapshot, {
    bridge: {
      state: 'ptt-idle', recording: false, error: 'HARDWARE_PTT_EMPTY_TRANSCRIPT',
      errorMessage: '未识别到有效文字，本轮未发送。请重新按住说话。'
    },
    ptt: { recording: false, turnEpoch: recordingEpoch, captureId: recordingCaptureId,
      terminalReason: 'user_release', deviceStopConfirmed: true }
  });
  await page.evaluate(value => window.__fixture.emit(value), transcriptionFailed);
  const transcriptionErrorNote = await page.locator('#hardware-ptt-note').innerText();
  assert.match(transcriptionErrorNote, /未识别到有效文字/);
  assert.match(transcriptionErrorNote, /本轮未发送/);
  assert.match(await pttButton.innerText(), /按住重试/);
  assert.equal(await pttButton.isDisabled(), false,
    'a turn-level transcription failure leaves retry available while the bridge remains ready');
  assert.doesNotMatch(transcriptionErrorNote, /已提交|已发送/,
    'an ASR failure remains an error instead of inheriting the user-release success state');
  assert.equal(await page.locator('#hardware-ptt-note').getAttribute('data-state'), 'error');
  if (!skipScreenshots) await page.locator('.hardware-voice').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-transcription-error-card.png') });
  const pttCancelsBeforePointerCancel = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  await pttButton.scrollIntoViewIfNeeded();
  const cancelBox = await pttButton.boundingBox();
  await page.mouse.move(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2);
  await page.mouse.down();
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, pttStartsBeforeRecording + 1);
  const cancelledEpoch = await page.evaluate(() => window.__fixture.nextPttEpoch - 1);
  const cancelledCaptureId = 'fixture-capture-' + cancelledEpoch;
  const secondRecording = voiceSnapshot(mirrorSnapshot, {
    bridge: { state: 'recording', recording: true },
    ptt: { recording: true, turnEpoch: cancelledEpoch, captureId: cancelledCaptureId }
  });
  await page.evaluate(value => window.__fixture.emit(value), secondRecording);
  const pointerId = await page.evaluate(() => window.__fixture.lastPointerId);
  await page.evaluate(value => document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: value })), pointerId);
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, pttCancelsBeforePointerCancel);
  const cancelValue = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value);
  assert.deepEqual({ turnEpoch: cancelValue.turnEpoch, captureId: cancelValue.captureId, reason: cancelValue.reason },
    { turnEpoch: cancelledEpoch, captureId: cancelledCaptureId, reason: 'pointercancel' });
  await page.mouse.up();
  const cancelled = voiceSnapshot(mirrorSnapshot, {
    bridge: { state: 'ptt-idle', recording: false },
    ptt: { recording: false, turnEpoch: cancelledEpoch, captureId: cancelledCaptureId,
      terminalReason: 'cancel', deviceStopConfirmed: true }
  });
  await page.evaluate(value => window.__fixture.emit(value), cancelled);
  assert.match(await page.locator('#hardware-ptt-note').innerText(), /本轮已取消/);
  if (!skipScreenshots) {
    await page.screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-cancelled-full.png'), fullPage: true });
    await page.locator('#hardware-section').screenshot({ path: path.join(evidence, 'hardware-workbench-ptt-cancelled-card.png') });
  }

  await page.evaluate(value => window.__fixture.emit(value), voiceReady);
  const startsBeforeLostCapture = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.scrollIntoViewIfNeeded();
  const lostCaptureBox = await pttButton.boundingBox();
  await page.mouse.move(lostCaptureBox.x + lostCaptureBox.width / 2, lostCaptureBox.y + lostCaptureBox.height / 2);
  await page.mouse.down();
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforeLostCapture);
  const lostCapturePointerId = await page.evaluate(() => window.__fixture.lastPointerId);
  const cancelsBeforeLostCapture = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  await page.evaluate(pointerId => document.querySelector('#hardware-ptt-button').dispatchEvent(
    new PointerEvent('lostpointercapture', { bubbles: true, pointerId })), lostCapturePointerId);
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, cancelsBeforeLostCapture);
  const lostCaptureReason = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value.reason);
  assert.equal(lostCaptureReason, 'lostcapture', 'lost pointer capture cancels instead of submitting');
  await page.mouse.up();

  await page.evaluate(value => window.__fixture.emit(value), voiceReady);
  const startsBeforeDisconnect = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.scrollIntoViewIfNeeded();
  const disconnectBox = await pttButton.boundingBox();
  await page.mouse.move(disconnectBox.x + disconnectBox.width / 2, disconnectBox.y + disconnectBox.height / 2);
  await page.mouse.down();
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforeDisconnect);
  const cancelsBeforeDisconnect = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  const voiceDisconnected = voiceSnapshot(mirrorSnapshot, { bridge: {
    available: false, connected: false, status: 'unavailable', reason: 'HARDWARE_DEVICE_UNAVAILABLE'
  } });
  await page.evaluate(value => window.__fixture.emit(value), voiceDisconnected);
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, cancelsBeforeDisconnect);
  const disconnectReason = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value.reason);
  assert.equal(disconnectReason, 'device-change', 'a device disconnect during capture cancels the exact active turn');
  await page.mouse.up();

  await page.evaluate(value => window.__fixture.emit(value), voiceReady);
  const pttStartsBeforeBlur = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.scrollIntoViewIfNeeded();
  const blurBox = await pttButton.boundingBox();
  await page.mouse.move(blurBox.x + blurBox.width / 2, blurBox.y + blurBox.height / 2);
  await page.mouse.down();
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, pttStartsBeforeBlur);
  const pttCancelsBeforeBlur = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, pttCancelsBeforeBlur);
  const blurReason = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value.reason);
  assert.equal(blurReason, 'blur', 'window blur cancels an active hold rather than submitting it');
  await page.mouse.up();

  await page.evaluate(value => window.__fixture.emit(value), voiceReady);
  const pttStartsBeforeHide = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.scrollIntoViewIfNeeded();
  const hideBox = await pttButton.boundingBox();
  await page.mouse.move(hideBox.x + hideBox.width / 2, hideBox.y + hideBox.height / 2);
  await page.mouse.down();
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, pttStartsBeforeHide);
  const pttCancelsBeforeHide = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  await page.evaluate(() => { document.querySelector('#set-panel-apps').hidden = true; });
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, pttCancelsBeforeHide);
  const hiddenReason = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value.reason);
  assert.equal(hiddenReason, 'settings-hidden', 'hiding App connections cancels a held PTT capture');
  await page.mouse.up();
  await page.locator('#set-tab-apps').click();
  await page.waitForFunction(() => !document.querySelector('#set-panel-apps').hidden);

  await page.evaluate(value => window.__fixture.emit(value), voiceReady);
  const startsBeforeUnfocusedControl = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await page.locator('#hardware-usb-refresh').focus();
  await page.keyboard.down('Control');
  await page.keyboard.up('Control');
  assert.equal(await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length), startsBeforeUnfocusedControl,
    'Ctrl does not activate PTT when the hardware control is not focused');
  const startsBeforeFocusedControl = startsBeforeUnfocusedControl;
  await pttButton.focus();
  await page.keyboard.down('Control');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforeFocusedControl);
  const stopsBeforeFocusedControl = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'stop').length);
  await page.keyboard.up('Control');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'stop').length > count, stopsBeforeFocusedControl);
  const startsBeforeEscape = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.focus();
  await page.keyboard.down('Control');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforeEscape);
  const cancelsBeforeEscape = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  await page.keyboard.press('Escape');
  await page.keyboard.up('Control');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, cancelsBeforeEscape);
  const escapeReason = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value.reason);
  assert.equal(escapeReason, 'escape', 'Escape cancels an active keyboard capture without sending it');

  const startsBeforeSpace = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  const stopsBeforeSpace = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'stop').length);
  await pttButton.focus();
  assert.equal(await page.locator('#set-panel-apps').isVisible(), true,
    'Escape cancelling PTT must not close the settings surface');
  assert.equal(await pttButton.evaluate(element => element === document.activeElement), true,
    'focus remains on the PTT control after Escape cancels the held capture');
  await page.keyboard.down('Space');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforeSpace);
  await page.keyboard.up('Space');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'stop').length > count, stopsBeforeSpace);
  assert.equal(await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length), startsBeforeSpace + 1,
    'focused Space press starts one capture');

  const startsBeforeEnter = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  const stopsBeforeEnter = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'stop').length);
  await pttButton.focus();
  await page.keyboard.down('Enter');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforeEnter);
  await page.keyboard.up('Enter');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'stop').length > count, stopsBeforeEnter);
  assert.equal(await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length), startsBeforeEnter + 1,
    'focused Enter press starts one capture');

  const startsBeforePageHide = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  const cancelsBeforePageHide = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length);
  await pttButton.focus();
  await page.keyboard.down('Control');
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'start').length > count, startsBeforePageHide);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.waitForFunction(count => window.__fixture.pttCalls.filter(call => call.method === 'cancel').length > count, cancelsBeforePageHide);
  const pageHideReason = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'cancel').at(-1).value.reason);
  assert.equal(pageHideReason, 'page-closed', 'closing the page cancels the active capture');
  await page.keyboard.up('Control');
  const startsAfterPageHide = await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length);
  await pttButton.focus();
  await page.keyboard.down('Control');
  await page.keyboard.up('Control');
  assert.equal(await page.evaluate(() => window.__fixture.pttCalls.filter(call => call.method === 'start').length), startsAfterPageHide,
    'pagehide removes the PTT keyboard listener');

  assert.deepEqual(page.__rendererErrors, [], 'PTT voice, error, and cancellation states have no renderer exceptions');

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
      assert.match(pageText, /设备固件尚不支持屏幕形象同步/);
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
      assert.match(renderedRuntimeFacts['历史运行状态'].value, /Wi-Fi 已连接/);
    }
    for (const [field, label] of [
      ['stateObservedAt', '历史运行状态'], ['ipObservedAt', '网络地址（最近读取）'], ['freeSramObservedAt', '可用 SRAM']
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
      'Screen-sync copy identifies the missing device firmware capability; screen animation and voice are not presented as synced or ready.',
      'The Wi-Fi gateway can be connected while device voice remains not connected; the display shows a 320×240 synthetic frame, firmware and button-source disclosures, with localized voice and PTT copy.',
      'Mirror capture requires an exact display.deviceId record and a ready matching Wi-Fi gateway session; a disconnected USB record does not block Wi-Fi capture.',
      'Two-second screenshot refresh pauses when Hardware devices collapses or App connections hides; stale in-flight frames are ignored after device or same-device session replacement.',
      'State, IP and SRAM use separate non-live observation times with the shared timestamp as fallback; an absent address renders as not read.',
      'Voice readiness is independent of gateway/device connectivity; unknown host, unsupported firmware, muted audio, and pending cancellation disable PTT with a visible reason.',
      'A ready session shows one primary hold-to-talk control; release confirms device stop only, recognition/reply/error states come from the bridge, speaking takes precedence over a retained release reason, and cancellation stays visible.',
      'Pointer cancel, lost capture, window blur, hidden settings, device disconnect, pagehide, and Escape cancel an active capture; Ctrl is scoped to the focused PTT control, with Space and Enter press/release tested.',
      'Light/dark, default-collapsed, expanded-detail, and narrow scrolled-to-voice screenshots retain the synthetic mirror, original hardware fields, and companion card; the narrow layout has no horizontal overflow.',
      ...(optionalSnapshot ? ['Supplied normalized snapshot is rendered without copying its JSON into the test fixture or report.'] : [])
    ],
    fixture: 'Local synthetic preload bridge and canvas-generated 320×240 screen frame; not real hardware, Electron, native USB, a user profile, or firmware connection.',
    optionalSnapshotProvided: Boolean(optionalSnapshot),
    optionalSnapshotScreenshot: realSnapshotScreenshot,
    mirrorVisualEvidence,
    browser: executablePath,
    viewport: '1440x900 startup; 1440x2100 full-card review; 560x900 scrollable narrow view; headless Chromium',
    pttVisualEvidence: {
      defaultCollapsedFull: 'hardware-workbench-ptt-ready-default-collapsed-full.png',
      expandedDetailsCard: 'hardware-workbench-ptt-ready-expanded-card.png',
      lightCard: 'hardware-workbench-ptt-ready-default-collapsed-card.png',
      darkCard: 'hardware-workbench-ptt-ready-dark-card.png',
      narrowTopViewport: 'hardware-workbench-ptt-ready-narrow-top-viewport.png',
      narrowScrolledVoiceViewport: 'hardware-workbench-ptt-ready-narrow-scrolled-voice-viewport.png',
      narrowVoiceCard: 'hardware-workbench-ptt-ready-narrow-voice-card.png',
      hostNotReady: 'hardware-workbench-ptt-host-error-card.png',
      firmwareUnsupported: 'hardware-workbench-ptt-firmware-unsupported-card.png',
      muted: 'hardware-workbench-ptt-muted-voice-card.png',
      recording: 'hardware-workbench-ptt-recording-card.png',
      stoppedAwaitingResult: 'hardware-workbench-ptt-stopped-awaiting-result-card.png',
      speakingAfterRelease: 'hardware-workbench-ptt-speaking-after-release-card.png',
      transcriptionError: 'hardware-workbench-ptt-transcription-error-card.png',
      cancelled: 'hardware-workbench-ptt-cancelled-card.png'
    },
    rendererErrors: page.__rendererErrors,
    screenshotsCapturedThisRun: !skipScreenshots,
    screenshotEvidenceSource: skipScreenshots ? 'Retained from the preceding full run; renderer source did not change after capture.' : 'Captured during this run.',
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
