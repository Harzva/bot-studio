'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('startup splash opens before profile readiness in an in-memory session, never the default profile session', async () => {
  const dir = path.resolve(__dirname, '..'), main = fs.readFileSync(path.join(dir, 'main.js'), 'utf8');
  const start = main.indexOf('function scheduleStartupSplash('), end = main.indexOf('\nfunction createWindow(', start);
  assert(start >= 0 && end > start);
  let activate, windowOptions, loadedFile, closed = false;
  const context = {
    __dirname: dir, path, nativeTheme: { shouldUseDarkColors: false },
    process: { env: {} }, startupSplash: null, startupSplashTimer: null, startupProgress: null,
    setTimeout(callback, ms) { assert.equal(ms, 250); activate = callback; return { unref() {} }; },
    clearTimeout() {}, reportStartupProgress: () => {},
    BrowserWindow: class {
      constructor(options) { windowOptions = options; this.webContents = { once() {} }; }
      once() {} on() {} setMenuBarVisibility() {} isDestroyed() { return closed; }
      close() { closed = true; } async loadFile(file) { loadedFile = file; }
    },
  };
  vm.runInNewContext(main.slice(start, end) + '\nscheduleStartupSplash();', context);
  assert.equal(windowOptions, undefined);
  activate();
  assert.match(windowOptions.webPreferences.partition, /^openbot-startup-splash$/);
  assert.equal(windowOptions.webPreferences.session, undefined);
  assert.equal(windowOptions.webPreferences.sandbox, true);
  assert.equal(windowOptions.webPreferences.nodeIntegration, false);
  assert.equal(loadedFile, path.join(dir, 'renderer', 'startup-recovery.html'));
  vm.runInNewContext('dismissStartupSplash();', context);
  assert.equal(closed, true);
});
