'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Browser = require('../renderer/openbot-browser.js');

test('browser workbench keeps browser commands and artifact references narrow', () => {
  assert.deepEqual(Browser.commandPayload('tab', { tabId: 'tab_1' }), {
    type: 'tab', tabId: 'tab_1'
  });
  assert.deepEqual(Browser.normalizeAddress('example.test'), { ok: true, url: 'https://example.test/' });
  assert.equal(Browser.normalizeAddress('file:///tmp/private').ok, false);

  const state = Browser.normalizeState({
    status: { owner: 'agent', remote: true, executionLocation: 'node', url: 'https://example.test/' },
    tabs: [{ id: 'tab_1', title: 'Example', url: 'https://example.test/', active: true }],
    files: [{ artifactId: 'artifact_1', name: 'report.pdf', path: '/private/report.pdf' }]
  }, { botId: 'bot_1' });
  assert.equal(state.owner, 'agent');
  assert.equal(state.remote, true);
  assert.equal(state.tabs[0].id, 'tab_1');
  assert.equal(state.files[0].artifactId, 'artifact_1');
  assert.equal(state.files[0].name, 'report.pdf');
  assert.equal(Object.prototype.hasOwnProperty.call(state.files[0], 'path'), false);
});

test('browser workbench preserves node page ids and gates download saving', () => {
  const state = Browser.normalizeState({
    tabs: [{ pageId: 'page_42', title: 'Node page', url: 'https://example.test/', active: true }],
    files: [
      { artifactId: 'download_ready', name: 'ready.bin', bytes: 42, direction: 'download', status: 'ready' },
      { artifactId: 'upload_ready', name: 'input.txt', bytes: 7, direction: 'upload', status: 'ready' },
      { artifactId: 'download_pending', name: 'pending.bin', bytes: 9, direction: 'download', status: 'pending' }
    ]
  }, { botId: 'bot_1' });

  assert.equal(state.tabs[0].id, 'page_42');
  assert.equal(state.files[0].size, 42);
  assert.equal(state.files[0].downloadable, true);
  assert.equal(state.files[1].downloadable, false);
  assert.equal(state.files[2].downloadable, false);
});

test('browser workbench omits default revisions before a session exists', () => {
  assert.deepEqual(Browser.targetOptionsForState({ running: false, generation: 0, inputRevision: 0 }), {});
  assert.deepEqual(Browser.targetOptionsForState({ running: false, generation: 2, inputRevision: 0, screenId: 'screen_1' }), {
    screenId: 'screen_1', generation: 2
  });
  assert.deepEqual(Browser.targetOptionsForState({ running: true, generation: 0, inputRevision: 0, screenId: 'screen_1' }), {
    screenId: 'screen_1', generation: 0, inputRevision: 0
  });
});

test('browser workbench clips embedded bounds to the visible renderer viewport', () => {
  assert.deepEqual(Browser.clipBounds({ left: -20, top: -53, right: 678, bottom: 191 }, 980, 780), {
    x: 0, y: 0, width: 678, height: 191
  });
  assert.equal(Browser.clipBounds({ left: -100, top: 800, right: 100, bottom: 900 }, 980, 780), null);
});

test('browser workbench markup exposes toolbar, tabs, preview, takeover and fallback hooks', () => {
  const html = Browser.html({ bot: { id: 'bot_1' }, state: { running: true, url: 'https://example.test/' } });
  for (const marker of [
    'data-openbot-browser', 'data-browser-address', 'data-browser-command="back"',
    'data-browser-command="forward"', 'data-browser-command="reload"',
    'data-browser-tabs', 'data-browser-embed-host', 'data-browser-takeover',
    'data-browser-return', 'data-browser-upload', 'data-browser-fallback',
    'data-browser-remote-input', 'data-browser-remote-send'
  ]) assert.match(html, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(/<iframe\b/i.test(html), false);
  assert.equal(/桌面远控/.test(html), false);
  assert.match(html, /浏览器画面操作/);
  assert.match(html, /浏览器文件/);
  assert.doesNotMatch(html, />任务文件</);
});

test('renderer mounts the browser module beside the existing remote screen fallback', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  assert.match(source, /openbot-browser\.css/);
  assert.match(source, /openbot-browser\.js/);
  assert.match(source, /OpenBotBrowser\.mount/);
  assert.match(source, /screenShowWindow\(b, true\)/);
});
