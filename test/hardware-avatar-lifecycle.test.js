'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { HardwareAvatarRenderer, runHardwareEncoder } = require('../src/hardware-avatar');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function pendingRender(t) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-lifecycle-'));
  let release;
  const loading = new Promise(resolve => { release = resolve; });
  class PendingWindow {
    constructor() {
      this.destroyed = false;
      this.webContents = { setWindowOpenHandler() {}, on() {}, session: {
        setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } } };
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    loadURL() { return loading; }
  }
  const renderer = new HardwareAvatarRenderer({ BrowserWindow: PendingWindow, root: path.resolve(__dirname, '..'), cacheDir, ffmpeg: process.execPath });
  t.after(() => { release(); fs.rmSync(cacheDir, { recursive: true, force: true }); });
  return { renderer, cacheDir, release };
}
test('avatar close waits for an aborted render through its finally and temporary-directory cleanup', { timeout: 3000 }, async t => {
  const { renderer, cacheDir, release } = pendingRender(t);
  const task = renderer.render({ avatar: 'orbit', name: 'fixture' });
  const rejected = assert.rejects(task, { code: 'ABORT_ERR' });
  assert.equal(renderer.pending.size, 1);
  assert.equal(fs.readdirSync(cacheDir).length, 1);
  let closed = false;
  const closing = renderer.close().then(() => { closed = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(closed, false);
  assert.equal(fs.readdirSync(cacheDir).length, 1);
  release(); await rejected; await closing;
  assert.equal(renderer.pending.size, 0);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
  await renderer.close();
});
test('avatar cache hits create no in-flight owner and close does not wait for a returned buffer', async t => {
  const { renderer } = pendingRender(t);
  const config = { avatar: 'orbit', color: '#719be9', name: 'fixture', pose: 'idle', presence: 'idle', status: '', width: 160, height: 160, profile: 'avatar-only', v: 3 };
  const key = require('node:crypto').createHash('sha256').update(JSON.stringify(config)).digest('hex');
  renderer.cache.set(key, Buffer.from('cached'));
  const hit = renderer.render({ avatar: 'orbit', name: 'fixture' });
  assert.equal(renderer.pending.size, 0);
  await renderer.close();
  assert.equal((await hit).toString(), 'cached');
});
test('avatar cleanup failure is observable from both the render and awaited close', { timeout: 3000 }, async t => {
  const { renderer, cacheDir, release } = pendingRender(t);
  const rm = fs.rmSync;
  const task = renderer.render({ avatar: 'orbit', name: 'fixture' });
  const rejected = assert.rejects(task, { code: 'COMPANION_RENDER_CLEANUP_FAILED' });
  const mock = t.mock.method(fs, 'rmSync', (file, options) => {
    if (path.dirname(file) === cacheDir) throw Object.assign(Error('fixture cleanup refused'), { code: 'EACCES' });
    return rm(file, options);
  });
  const closing = renderer.close();
  const closeRejected = assert.rejects(closing, { code: 'COMPANION_RENDER_CLEANUP_FAILED' });
  release(); await rejected; await closeRejected;
  assert.equal(renderer.pending.size, 0);
  mock.mock.restore();
});
test('encoder cancellation resolves only after the actual child close event', { timeout: 5000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'encoder-lifecycle-'));
  const marker = path.join(dir, 'pid');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const encoding = runHardwareEncoder(process.execPath,
    ['-e', 'require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)', marker],
    { signal: controller.signal, timeout: 3000, maxBuffer: 4096 });
  const rejected = assert.rejects(encoding, { code: 'ABORT_ERR' });
  for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await delay(5);
  assert.equal(fs.existsSync(marker), true);
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  controller.abort(); await rejected;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
