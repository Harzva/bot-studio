'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('preload exposes the GrokBot sync IPC contract', () => {
  const preload = read('preload.js');
  for (const method of ['grokbotSyncStatus', 'grokbotSyncConfigure', 'grokbotSyncCheck', 'grokbotSyncApply', 'onGrokbotSyncChanged']) {
    assert.match(preload, new RegExp(method));
  }
  for (const channel of ['grokbot-sync:status', 'grokbot-sync:configure', 'grokbot-sync:check', 'grokbot-sync:apply', 'grokbot-sync:changed']) {
    assert.match(preload, new RegExp(channel.replace(/[-:]/g, '\\$&')));
  }
});

test('settings card keeps detection read-only until explicit confirmation', () => {
  const html = read('renderer/index.html');
  const script = read('renderer/openbot-grokbot-sync.js');
  for (const id of ['set-grokbot-sync-source', 'set-grokbot-sync-interval', 'set-grokbot-sync-enabled', 'set-grokbot-sync-check', 'set-grokbot-sync-pending', 'set-grokbot-sync-apply']) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
  assert.match(html, /Harzva\/grokbot-fleet-config/);
  assert.match(html, /fleet\.manifest\.json/);
  assert.match(script, /applyRequest\(\{ confirmed: true/);
  assert.match(script, /checkRequest\(\{ force: true, apply: false \}\)/);
  assert.match(script, /mode: 'detect-only'/);
});
