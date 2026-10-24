'use strict';

// Renderer component checks use an in-memory bridge fixture. They do not launch
// OpenBot, a native browser window, the capture helper, or a real recording.
const test = require('node:test');
const assert = require('node:assert/strict');
const Browser = require('../renderer/openbot-browser.js');
const AppRecording = require('../renderer/openbot-app-recording.js');

function node() {
  return {
    hidden: false, disabled: false, textContent: '', dataset: {}, attributes: {}, listeners: Object.create(null),
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] || null; },
    focus() {},
    querySelector() { return null; }
  };
}

function metadata(recordingId, audio, source = 'application') {
  return {
    recordingId, at: 1_729_740_000_000, width: 1280, height: 720,
    source, durationSeconds: 14, bytes: 4096, audio,
    audioMode: audio.microphone ? 'system-and-microphone' : 'system'
  };
}

test('browser workbench exposes one recording entry in More with a system-audio default', () => {
  const html = Browser.html({ bot: { id: 'bot-1' } });
  assert.match(html, /data-browser-more\b/);
  assert.match(html, /data-browser-record\b[^>]*>.*录制当前网页/);
  assert.match(html, /<option value="system">系统声音<\/option>/);
  assert.match(html, /data-browser-record-setup/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /autoplay/i);
});

test('recording state prevents embedded-browser and unsafe recording eligibility', () => {
  const state = Browser.normalizeState({ owner: 'human', running: true, url: 'https://example.test/', recordingActive: true });
  assert.equal(state.recordingActive, true);
  assert.deepEqual(Browser.browserRecordingReadiness({ remote: true, running: true, url: 'https://example.test/', owner: 'human' }), { ready: false, reason: 'remote' });
  assert.deepEqual(Browser.browserRecordingReadiness({ running: false, owner: 'human' }), { ready: false, reason: 'unopened' });
  assert.deepEqual(Browser.browserRecordingReadiness({ running: false, url: 'https://stale.example.test/', owner: 'human' }), { ready: false, reason: 'unopened' });
  assert.deepEqual(Browser.browserRecordingReadiness({ running: true, url: 'about:blank', owner: 'human' }), { ready: false, reason: 'unopened' });
  assert.deepEqual(Browser.browserRecordingReadiness({ running: true, url: 'https://example.test/', owner: 'agent' }), { ready: false, reason: 'takeover-required' });
  assert.deepEqual(Browser.browserRecordingReadiness({ running: true, url: 'https://example.test/', owner: 'human', recordingActive: true }), { ready: false, reason: 'recording-active' });
  assert.equal(Browser.browserRecordingReadiness({ running: true, url: 'https://example.test/', owner: 'human' }).ready, true);
});

test('fake bridge starts a system-only browser clip, exposes stop/preview/save, and reports picker cancel', async t => {
  const activeId = 'a'.repeat(32);
  const requests = [];
  const statusNode = node();
  const stopButton = node();
  const previewButton = node();
  const sendButton = node();
  const saveButton = node();
  const titleNode = node();
  const durationNode = node();
  const detailNode = node();
  const audioNode = node();
  const messageNode = node();
  let active = null;
  let saveCount = 0;
  let sentMetadata = null;
  const bridge = {
    appRecordingStatus: async () => ({ ok: true, active, recent: null }),
    startBrowserRecording: async request => {
      requests.push({ kind: 'browser', request });
      active = { recordingId: activeId, botId: 'bot-1', source: 'application', startedAt: Date.now(), state: 'recording', audioMode: request.audioMode };
      return { ok: true, ...active, kind: 'browser-playback' };
    },
    startAppRecording: async request => {
      requests.push({ kind: 'app', request });
      active = { recordingId: 'b'.repeat(32), botId: 'bot-1', source: request.source, startedAt: Date.now(), state: 'recording', audioMode: request.audioMode };
      return { ok: true, active };
    },
    stopAppRecording: async request => {
      assert.equal(request.recordingId, active.recordingId);
      const result = metadata(active.recordingId, { system: true, microphone: active.audioMode === 'system-and-microphone' }, active.source);
      active = null;
      return { ok: true, metadata: result };
    },
    saveAppRecording: async request => {
      requests.push({ kind: 'save', request });
      saveCount++;
      return saveCount === 1 ? { ok: true, bytes: 4096 } : { ok: true, canceled: true };
    }
  };
  const controller = AppRecording.create({
    bridge, statusNode, stopButton, previewButton, sendButton, saveButton, titleNode, durationNode, detailNode, audioNode, messageNode,
    getSelectedBotId: () => 'bot-1', getBotName: () => 'Browser Bot', translate: zh => zh,
    send: (_botId, _text, _lease, recording) => { sentMetadata = recording; return true; }
  });
  t.after(() => controller.destroy());

  await controller.startBrowser('bot-1');
  assert.deepEqual(requests[0], { kind: 'browser', request: { botId: 'bot-1', audioMode: 'system', maxDurationSeconds: 180 } });
  assert.equal(controller.currentActive().source, 'application', 'the browser host keeps the real recording source for IPC');
  assert.equal(controller.currentActive().uiKind, 'browser-playback', 'browser playback is a UI-only marker');
  await controller.refresh('bot-1');
  assert.equal(controller.currentActive().uiKind, 'browser-playback', 'status refresh retains the browser UI marker');
  assert.match(detailNode.textContent, /当前网页/);
  assert.equal(stopButton.hidden, false);

  assert.equal(await controller.stop(), true);
  assert.equal(previewButton.hidden, false);
  assert.equal(saveButton.hidden, false);
  assert.equal(sendButton.hidden, false, 'browser clips retain ordinary attach-to-Bot behavior');
  assert.match(titleNode.textContent, /网页录制已保存/);
  assert.match(audioNode.textContent, /未启用麦克风/);
  assert.deepEqual(AppRecording.normalizeMetadata(metadata(activeId, { system: true, microphone: false } )).audio, { system: true, microphone: false });

  await controller.saveLatest();
  assert.equal(messageNode.textContent, '视频已保存到所选位置。');
  const cancelled = await controller.saveLatest();
  assert.equal(cancelled.canceled, true);
  assert.match(messageNode.textContent, /已取消保存/);
  assert.deepEqual(requests.slice(-2).map(item => item.request), [
    { botId: 'bot-1', recordingId: activeId },
    { botId: 'bot-1', recordingId: activeId }
  ]);
  assert.equal(controller.sendLatest(), true);
  assert.equal(sentMetadata.source, 'application');
  assert.equal(sentMetadata.uiKind, undefined, 'the UI marker never enters the attachment metadata');
});

test('ordinary app recording keeps system plus microphone as its default', async t => {
  const requests = [];
  const controller = AppRecording.create({
    bridge: {
      appRecordingStatus: async () => ({ ok: true, active: null }),
      startAppRecording: async request => {
        requests.push(request);
        return { ok: true, active: { recordingId: 'c'.repeat(32), botId: 'bot-1', source: 'app', startedAt: Date.now(), state: 'recording', audioMode: request.audioMode } };
      }
    },
    statusNode: node(), stopButton: node(), previewButton: node(), sendButton: node(), saveButton: node(),
    titleNode: node(), durationNode: node(), detailNode: node(), audioNode: node(), messageNode: node(),
    getSelectedBotId: () => 'bot-1'
  });
  t.after(() => controller.destroy());
  await controller.start('bot-1', 'app');
  assert.equal(requests[0].audioMode, 'system-and-microphone');
});
