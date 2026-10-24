'use strict';
// Trusted-window lifecycle tests. No GUI, native capture, or real page is opened.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const controlURL = pathToFileURL(path.join(__dirname, '../renderer/browser-recording-controls.html')).href;
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const hosts = [], views = [];
  class Contents extends EventEmitter {
    constructor() { super(); this.debugger = new EventEmitter(); Object.assign(this.debugger, { attach() {}, sendCommand: async () => ({}) }); this.session = {}; }
    isDestroyed() { return false; } getTitle() { return 'Page'; } getURL() { return 'https://example.test/video'; }
    setWindowOpenHandler(fn) { this.windowOpen = fn; }
    loadURL() { return Promise.resolve(); } close() { this.emit('destroyed'); }
  }
  class Window extends EventEmitter {
    constructor() { super(); hosts.push(this); this.webContents = new Contents(); this.contentView = { addChildView() {}, removeChildView() {} }; this.visible = false; this.loads = []; }
    isDestroyed() { return !!this.destroyed; } destroy() { this.destroyed = true; }
    setIgnoreMouseEvents(value) { this.ignored = value; } setFocusable(value) { this.focusable = value; }
    show() { this.visible = true; } showInactive() { this.visible = true; } hide() { this.visible = false; }
    isVisible() { return this.visible; } isMinimized() { return false; } getMediaSourceId() { return 'window:321:0'; }
    loadFile(file, options) { this.loads.push({ file, ...options }); return Promise.resolve(); }
  }
  class View { constructor() { views.push(this); this.webContents = new Contents(); } setBounds(value) { this.bounds = value; } setVisible() {} }
  const filename = path.join(__dirname, '../src/electron-browser-window.js'), module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, __dirname: path.dirname(filename), Promise,
    require: name => name === 'electron' ? { BrowserWindow: Window, WebContentsView: View } : name === './browser-page' ?
      { clean: String, publicURL: String, installBrowserPage: () => ({ dispose() {} }) } : require(name) }, { filename });
  const wrapper = module.exports.createElectronBrowserWindow('owned', { dir: '/fixture/private' });
  const click = (wc, url) => { let prevented = false; wc.emit('will-navigate', { url, preventDefault() { prevented = true; } }); return prevented; };
  return { wrapper, host: hosts[0], page: views[0], click };
}
test('only the current trusted toolbar can stop; remote or stale pages cannot', async () => {
  const f = fixture(); let stopped = 0;
  const lease = await f.wrapper.beginRecordingPresentation('human', { onStop: () => { stopped++; }, appearance: { theme: 'light', language: 'en' } });
  const query = f.host.loads.at(-1).query, link = controlURL + '?stopControlId=' + query.controlId;
  assert.equal(query.phase, 'starting'); assert.equal(query.lang, 'en'); assert.equal(query.theme, 'light');
  assert.equal(f.page.bounds.y, 48); lease.validate();
  assert.equal(f.click(f.page.webContents, link), true); await turn(); assert.equal(stopped, 0);
  assert.equal(f.click(f.host.webContents, 'https://example.test/escape'), true); await turn(); assert.equal(stopped, 0);
  await lease.setControlPhase('recording'); assert.equal(f.host.loads.at(-1).query.phase, 'recording');
  f.click(f.host.webContents, link); f.click(f.host.webContents, link); await turn(); assert.equal(stopped, 1);
  lease.release();
  const next = await f.wrapper.beginRecordingPresentation('human', { onStop: () => { stopped += 10; } });
  f.click(f.host.webContents, link); await turn(); assert.equal(stopped, 1);
  f.click(f.host.webContents, controlURL + '?stopControlId=' + f.host.loads.at(-1).query.controlId);
  await turn(); assert.equal(stopped, 11); next.release(); await f.wrapper.close();
});
test('agent presentation stays noninteractive and does not expose a human toolbar', async () => {
  const f = fixture(); let stopped = false;
  const lease = await f.wrapper.beginRecordingPresentation('agent', { onStop: () => { stopped = true; } });
  assert.equal(f.host.ignored, true); assert.equal(f.host.focusable, false); assert.equal(f.host.loads.length, 0);
  await lease.setControlPhase('recording'); assert.equal(f.host.loads.length, 0);
  f.click(f.host.webContents, 'openbot-recording:stop'); await turn(); assert.equal(stopped, false);
  lease.release(); assert.equal(f.host.ignored, false); await f.wrapper.close();
});
