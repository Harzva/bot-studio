'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AppRecording } = require('../src/app-recording');
const OpenBotAppRecording = require('../renderer/openbot-app-recording');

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

test('Leftmost #app-rail includes Bot Health Center and Theme Skin buttons above Settings', () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const railStart = html.indexOf('<nav id="app-rail"');
  const railEnd = html.indexOf('</nav>', railStart);
  assert(railStart > 0 && railEnd > railStart);
  const rail = html.slice(railStart, railEnd);
  const spacerIdx = rail.indexOf('class="ob-rail-spacer"');
  const healthIdx = rail.indexOf('id="btn-rail-health"');
  const skinIdx = rail.indexOf('id="btn-rail-skin"');
  const settingsIdx = rail.indexOf('id="btn-settings"');
  assert(spacerIdx > 0 && healthIdx > spacerIdx && skinIdx > healthIdx && settingsIdx > skinIdx,
    'Expected spacer -> #btn-rail-health -> #btn-rail-skin -> #btn-settings order in #app-rail');
});
