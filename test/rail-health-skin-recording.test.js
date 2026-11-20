'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppRecording } = require('../src/app-recording');
const OpenBotAppRecording = require('../plugins/desktop-capture/renderer/openbot-app-recording');
const OpenBotRailShortcuts = require('../renderer/openbot-rail-shortcuts');

function createStatusDom() {
  const makeNode = () => ({
    hidden: false,
    disabled: false,
    textContent: '',
    dataset: {},
    attributes: {},
    children: [],
    parentNode: null,
    nextElementSibling: null,
    previousElementSibling: null,
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k]; },
    addEventListener() {},
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child) { child.parentNode = this; this.children.push(child); return child; },
    querySelector() { return null; },
  });
  return {
    statusNode: makeNode(),
    titleNode: makeNode(),
    durationNode: makeNode(),
    detailNode: makeNode(),
    messageNode: makeNode(),
    audioNode: makeNode(),
    stopButton: makeNode(),
    previewButton: makeNode(),
    sendButton: makeNode(),
    saveButton: makeNode(),
  };
}

test('AppRecording.status reports remote node Bots via message without setting runtime error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-rec-node-'));
  let service;
  try {
    const bots = new Map([
      ['local_1', { id: 'local_1', name: 'Harvis', executionLocation: 'local', messages: [] }],
      ['node_1', { id: 'node_1', name: 'ScoutBot', executionLocation: 'node', messages: [] }],
    ]);
    service = new AppRecording({
      root: dir,
      getBot: (id) => bots.get(id) || null,
      backend: {
        status: () => ({ supported: true, screenPermission: 'granted', microphonePermission: 'granted' }),
      },
    });
    const remoteStatus = service.status('node_1');
    assert.equal(remoteStatus.ok, true);
    assert.equal(remoteStatus.supported, false);
    assert.equal(remoteStatus.message, '录制仅供本机 Bot 使用');
    assert.equal(remoteStatus.error, '');

    const missingStatus = service.status('gone');
    assert.equal(missingStatus.ok, true);
    assert.equal(missingStatus.supported, false);
    assert.equal(missingStatus.message, '录制所属 Bot 已不存在');
    assert.equal(missingStatus.error, '');

    const localStatus = service.status('local_1');
    assert.equal(localStatus.ok, true);
    assert.equal(localStatus.supported, true);
    assert.equal(localStatus.error, '');
  } finally {
    if (service) await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenBotAppRecording ignores passive unsupported status on remote Bots and clears stale errors on Bot switch', async () => {
  const dom = createStatusDom();
  let selected = 'wave_scout';
  const names = { wave_scout: 'ScoutBot', wave_brain: 'Harvis' };
  let statusPayload = {
    ok: true,
    supported: false,
    active: null,
    recent: null,
    message: '录制仅供本机 Bot 使用',
    // Even if a legacy payload includes error while supported===false, passive polling must not pop the banner:
    error: '录制仅供本机 Bot 使用',
  };
  const controller = OpenBotAppRecording.create({
    ...dom,
    getSelectedBotId: () => selected,
    getBotName: (id) => names[id] || '',
    bridge: {
      appRecordingStatus: async () => statusPayload,
      startAppRecording: async () => ({ ok: false, message: '录制仅供本机 Bot 使用' }),
    },
  });

  // 1. Passive background refresh on remote node Bot keeps banner hidden
  await controller.refresh('wave_scout');
  assert.equal(dom.statusNode.hidden, true);
  assert.equal(dom.titleNode.textContent, '');

  // 2. Explicit user start attempt on remote node Bot shows error with real Bot name (not "原 Bot")
  await assert.rejects(() => controller.start('wave_scout', 'app'), /录制仅供本机 Bot 使用/);
  assert.equal(dom.statusNode.hidden, false);
  assert.equal(dom.statusNode.dataset.state, 'error');
  assert.equal(dom.titleNode.textContent, '录制暂不可用 · ScoutBot');
  assert.equal(dom.messageNode.textContent, '录制仅供本机 Bot 使用');

  // 3. Switching to a local Bot clears the non-active error banner immediately
  selected = 'wave_brain';
  controller.sync();
  assert.equal(dom.statusNode.hidden, true);

  // 4. Genuine local runtime failure during status poll sets real Bot name instead of "原 Bot"
  statusPayload = {
    ok: true,
    supported: true,
    active: null,
    recent: null,
    error: '录制目标窗口已关闭',
  };
  await controller.refresh('wave_brain');
  assert.equal(dom.statusNode.hidden, false);
  assert.equal(dom.titleNode.textContent, '录制暂不可用 · Harvis');
  assert.equal(dom.messageNode.textContent, '录制目标窗口已关闭');
});

test('Leftmost #app-rail includes Bot Health Center, Theme Skin, Settings, and bottom-most Account Avatar', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const railStart = html.indexOf('<nav id="app-rail"');
  const railEnd = html.indexOf('</nav>', railStart);
  assert(railStart > 0 && railEnd > railStart);
  const rail = html.slice(railStart, railEnd);
  const spacerIdx = rail.indexOf('class="ob-rail-spacer"');
  const dividerIdx = rail.indexOf('ob-rail-bottom-divider');
  const slotIdx = rail.indexOf('id="rail-custom-shortcuts"');
  const healthIdx = rail.indexOf('id="btn-rail-health"');
  const skinIdx = rail.indexOf('id="btn-rail-skin"');
  const customizeIdx = rail.indexOf('id="btn-rail-customize"');
  const settingsIdx = rail.indexOf('id="btn-settings"');
  const accountIdx = rail.indexOf('id="ob-sidebar-account"');
  assert(
    spacerIdx > 0 && dividerIdx > spacerIdx && slotIdx > dividerIdx && healthIdx > slotIdx
    && skinIdx > healthIdx && customizeIdx > skinIdx && settingsIdx > customizeIdx && accountIdx > settingsIdx,
    'Expected spacer -> divider -> #rail-custom-shortcuts (#btn-rail-health -> #btn-rail-skin) -> #btn-rail-customize -> #btn-settings -> #ob-sidebar-account order in #app-rail'
  );
  const sidebarStart = html.indexOf('<aside id="sidebar"');
  const sidebarEnd = html.indexOf('</aside>', sidebarStart);
  const sidebar = html.slice(sidebarStart, sidebarEnd);
  assert(!sidebar.includes('id="ob-sidebar-account"'), 'Account avatar must live in #app-rail bottom, not inside #sidebar');
});

test('OpenBotRailShortcuts normalizes, persists, adds, removes, reorders, toggles top tools, and resets shortcuts', () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
  };
  OpenBotRailShortcuts.init({ storage });
  assert.deepEqual(OpenBotRailShortcuts.getState().shortcuts, ['bot-health', 'skin-market']);
  assert.deepEqual(OpenBotRailShortcuts.getState().hiddenTopTools, []);

  // Add settings-plugins and bot-dashboard
  OpenBotRailShortcuts.addShortcut('settings-plugins');
  OpenBotRailShortcuts.addShortcut('bot-dashboard');
  OpenBotRailShortcuts.addShortcut('unknown-nonexistent-key');
  assert.deepEqual(OpenBotRailShortcuts.getState().shortcuts, [
    'bot-health',
    'skin-market',
    'settings-plugins',
    'bot-dashboard',
  ]);

  // Reorder settings-plugins to top
  OpenBotRailShortcuts.moveShortcut('settings-plugins', -1);
  OpenBotRailShortcuts.moveShortcut('settings-plugins', -1);
  assert.deepEqual(OpenBotRailShortcuts.getState().shortcuts, [
    'settings-plugins',
    'bot-health',
    'skin-market',
    'bot-dashboard',
  ]);

  // Remove skin-market and hide one top tool
  OpenBotRailShortcuts.removeShortcut('skin-market');
  OpenBotRailShortcuts.toggleTopTool('btn-sidebar-suggest');
  const saved = JSON.parse(mem.get(OpenBotRailShortcuts.STORAGE_KEY));
  assert.deepEqual(saved.shortcuts, ['settings-plugins', 'bot-health', 'bot-dashboard']);
  assert.deepEqual(saved.hiddenTopTools, ['btn-sidebar-suggest']);

  // Corrupt storage falls back cleanly; empty array is respected
  assert.deepEqual(OpenBotRailShortcuts.normalizeConfig({ shortcuts: [] }).shortcuts, []);
  assert.deepEqual(OpenBotRailShortcuts.normalizeConfig('invalid').shortcuts, ['bot-health', 'skin-market']);

  // Reset defaults
  const afterReset = OpenBotRailShortcuts.resetDefaults();
  assert.deepEqual(afterReset.shortcuts, ['bot-health', 'skin-market']);
  assert.deepEqual(afterReset.hiddenTopTools, []);
});
