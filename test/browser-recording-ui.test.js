'use strict';

// Renderer component checks use an in-memory bridge fixture. They do not launch
// OpenBot, a native browser window, the capture helper, or a real recording.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Browser = require('../renderer/openbot-browser.js');
const AppRecording = require('../plugins/desktop-capture/renderer/openbot-app-recording.js');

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

async function settleRenderer() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

function browserMountFixture({optionalCapture=false} = {}) {
  const observers = [];
  function element() {
    const attributes = Object.create(null);
    const classes = new Set();
    return {
      hidden: false, disabled: false, value: '', textContent: '', dataset: {}, style: {}, open: false,
      classList: {
        contains(name) { return classes.has(name); },
        toggle(name, value) { if (value) classes.add(name); else classes.delete(name); }
      },
      listeners: Object.create(null),
      addEventListener(name, callback) { this.listeners[name] = callback; },
      removeEventListener(name) { delete this.listeners[name]; },
      setAttribute(name, value) { attributes[name] = String(value); },
      getAttribute(name) { return attributes[name] || null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name); },
      removeAttribute(name) { delete attributes[name]; },
      focus() {}, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; },
      replaceChildren() {}, append() {}, getBoundingClientRect() { return { left:20, top:40, right:620, bottom:440 }; }
    };
  }
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
    observe(target, options) { this.targets.push({ target, options }); }
    disconnect() { this.targets = []; }
    change(target, attributeName) { this.callback([{ target, attributeName, type:'attributes' }]); }
    notify(records) { this.callback(records); }
  }
  const selectors = [
    '[data-browser-address]', '[data-browser-tabs]', '[data-browser-stage]', '[data-browser-preview]',
    '[data-browser-preview-image]', '[data-browser-empty]', '[data-browser-empty-copy]', '[data-browser-preview-note]',
    '[data-browser-embed-host]', '[data-browser-dialog]', '[data-browser-dialog-message]', '[data-browser-error]',
    '[data-browser-subtitle]', '[data-browser-runtime-mark]', '[data-browser-runtime-label]', '[data-browser-state-label]',
    '[data-browser-foot-note]', '[data-browser-watch]', '[data-browser-takeover]', '[data-browser-return]',
    '[data-browser-fallback]', '[data-browser-files]', '[data-browser-files-count]', '[data-browser-file-list]',
    '[data-browser-remote-input]', '[data-browser-remote-field]', '[data-browser-remote-send]', '[data-browser-more]',
    '[data-browser-more-menu]', '[data-browser-record]', '[data-browser-record-audio]', '[data-browser-record-note]',
    '[data-browser-record-setup]', '[data-browser-upload]'
  ];
  const refs = Object.fromEntries(selectors.map(selector => [selector, element()]));
  const host = element();
  host.getAttribute = name => name === 'data-bot-id' ? 'bot-1' : null;
  host.querySelector = selector => refs[selector] || null;
  host.querySelectorAll = () => [];
  const previewDialog = element();
  const gameSpaceDialog = element();
  let gameSpaceDialogAttached = false;
  const body = element();
  const document = {
    body, hidden: false, activeElement: null, documentElement: { clientWidth:1280, clientHeight:820 },
    querySelector() { return null; },
    getElementById(id) {
      if (id === 'app-recording-preview-dialog') return previewDialog;
      if (id === 'openbot-game-space-dialog' && gameSpaceDialogAttached) return gameSpaceDialog;
      return null;
    },
    createElement() { return element(); }, addEventListener() {}, removeEventListener() {}
  };
  const window = {
    document, innerWidth:1280, innerHeight:820, MutationObserver:FakeMutationObserver,
    addEventListener() {}, removeEventListener() {}
  };
  const context = { window, document, URL, setTimeout, clearTimeout };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/openbot-browser.js'), 'utf8'), context, { filename:'openbot-browser.js' });
  const embedded = [];
  let recordingActive = false;
  const bridge = {
    screenStatus: async () => ({ ok:true, owner:'human', running:true, recordingActive, url:'https://example.test/', previewDataUrl:'data:image/png;base64,AA==' }),
    browserEmbed: async (_botId, payload) => { embedded.push(payload.visible); return { ok:true, embedded:payload.visible }; }
  };
  const recording = { startBrowser:async () => { recordingActive = true; } };
  let captureReady = false;
  const capability = optionalCapture ? { getRecording: () => captureReady ? recording : null } : { recording };
  const controller = window.OpenBotBrowser.mount(host, { botId:'bot-1', bridge, ...capability });
  return {
    controller, embedded, observers, previewDialog, gameSpaceDialog, body,
    recordButton:refs['[data-browser-record]'],
    moreButton:refs['[data-browser-more]'],
    configureCapture(ready) { captureReady=ready;controller.refreshCaptureSurface(); },
    setRecordingActive(value) { recordingActive = !!value; },
    openGameSpaceDialog() {
      gameSpaceDialogAttached = true;
      gameSpaceDialog.open = true;
      const bodyObserver = observers.find(observer => observer.targets.some(target => target.target === body));
      bodyObserver.notify([{ type:'childList', target:body, addedNodes:[gameSpaceDialog], removedNodes:[] }]);
    }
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

test('an existing browser exposes recording only while the optional capture surface is active', async t => {
  const fixture = browserMountFixture({optionalCapture:true});
  t.after(() => fixture.controller.destroy());
  await settleRenderer();
  assert.equal(fixture.moreButton.hidden,true);
  assert.equal(fixture.recordButton.hidden,true);
  fixture.configureCapture(true);
  assert.equal(fixture.moreButton.hidden,false);
  assert.equal(fixture.recordButton.disabled,false);
  fixture.configureCapture(false);
  assert.equal(fixture.moreButton.hidden,true);
  assert.equal(fixture.recordButton.disabled,true);
});

test('opening recording preview hides the native browser view and closing it restores human control', async t => {
  const fixture = browserMountFixture();
  t.after(() => fixture.controller.destroy());
  const observer = fixture.observers.find(item => item.targets.some(target => target.target === fixture.previewDialog));
  assert.ok(observer, 'the browser visibility observer watches the recording preview dialog');
  assert.ok(observer.targets.find(target => target.target === fixture.previewDialog).options.attributeFilter.includes('open'));

  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true], 'human-owned browser starts embedded');

  fixture.previewDialog.open = true;
  observer.change(fixture.previewDialog, 'open');
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true, false], 'the component requests hiding the embedded browser behind the HTML preview');

  fixture.previewDialog.open = false;
  observer.change(fixture.previewDialog, 'open');
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true, false, true], 'closing preview restores the same human-owned browser');
});

test('opening the Game spaces dialog hides the native browser view and closing it restores human control', async t => {
  const fixture = browserMountFixture();
  t.after(() => fixture.controller.destroy());
  const observer = fixture.observers.find(item => item.targets.some(target => target.target === fixture.previewDialog));
  assert.ok(observer, 'the browser visibility observer watches browser dialogs');
  assert.equal(observer.targets.find(target => target.target === fixture.body)?.options.childList, true);
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true], 'human-owned browser starts embedded');

  fixture.openGameSpaceDialog();
  await settleRenderer();
  assert.ok(observer.targets.some(target => target.target === fixture.gameSpaceDialog && target.options.attributeFilter.includes('open')),
    'the newly appended Game spaces dialog is watched for close');
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true, false], 'the component requests hiding the embedded browser behind Game spaces');

  fixture.gameSpaceDialog.open = false;
  observer.change(fixture.gameSpaceDialog, 'open');
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true, false, true], 'closing Game spaces restores the same human-owned browser');
});

test('browser recording stopped while preview is open is re-embedded after preview closes', async t => {
  const fixture = browserMountFixture();
  t.after(() => fixture.controller.destroy());
  const observer = fixture.observers.find(item => item.targets.some(target => target.target === fixture.previewDialog));
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true]);

  fixture.recordButton.listeners.click();
  await settleRenderer();
  assert.equal(fixture.controller.state().recordingActive, true);

  fixture.previewDialog.open = true;
  observer.change(fixture.previewDialog, 'open');
  fixture.setRecordingActive(false);
  await fixture.controller.refresh();
  assert.equal(fixture.controller.state().recordingActive, false);
  assert.deepEqual(fixture.embedded, [true], 'a stopped browser stays hidden while the preview dialog is open');

  fixture.previewDialog.open = false;
  observer.change(fixture.previewDialog, 'open');
  await settleRenderer();
  assert.deepEqual(fixture.embedded, [true, true], 'closing the preview requests the human-owned browser again after recording cleared embed intent');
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
