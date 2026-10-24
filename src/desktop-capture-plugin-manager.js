'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { installLocalDshBundle } = require('./local-dsh-bundle');
const { resolveDshRuntimeModule } = require('./dsh-module');
const { fetchDesktopCapture } = require('./desktop-capture-download');
const MAX = 32 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const PACKAGE = '@openbot/dsh-desktop-capture';
const DEMO_VERSIONS = new Set(['0.2.0', '0.2.1', '0.2.2']);
const VERSIONS = new Set(['0.1.1', ...DEMO_VERSIONS]);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir) || s.mode & 0o077 || (process.getuid && s.uid !== process.getuid())) fail('CAPTURE_PLUGIN_STORAGE', '插件目录必须是当前用户的私有真实目录。');
}
function regular(file) {
  const s = fs.lstatSync(file);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || (process.getuid && s.uid !== process.getuid()) || fs.realpathSync(file) !== file) fail('CAPTURE_PLUGIN_STORAGE', '插件文件路径或所有权无效。');
  return s;
}
function readJson(file) { if (regular(file).size > 65536) fail('CAPTURE_PLUGIN_STORAGE', '插件状态过大。'); return JSON.parse(fs.readFileSync(file, 'utf8')); }
function removeOwned(dir) {
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || fs.realpathSync(dir) !== dir) fail('CAPTURE_PLUGIN_STORAGE', '插件卸载目录无效。');
  function unlock(current) {
    fs.chmodSync(current, 0o700);
    for (const name of fs.readdirSync(current)) {
      const target = path.join(current, name), st = fs.lstatSync(target);
      if (st.isDirectory() && !st.isSymbolicLink()) unlock(target);
    }
  }
  unlock(dir); fs.rmSync(dir, { recursive: true });
}
// The synchronous startup check uses the runtime's documented byte fingerprint format.
// Enable/install additionally ask the real imported runtime to verify it independently.
function treeDigest(root, helpers) {
  const executables = new Set(helpers.map(helper => helper.relativePath));
  const h = crypto.createHash('sha256'); let count = 0, bytes = 0;
  function walk(dir, prefix = '') {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir || st.mode & 0o077) fail('CAPTURE_PLUGIN_STORAGE', '插件目录已改变。');
    for (const name of fs.readdirSync(dir).sort()) {
      if (['node_modules', '.git'].includes(name)) fail('CAPTURE_PLUGIN_CHANGED', '插件包含未批准目录。');
      const file = path.join(dir, name), rel = prefix ? `${prefix}/${name}` : name, s = fs.lstatSync(file);
      if (++count > 4000) fail('CAPTURE_PLUGIN_CHANGED', '插件文件过多。');
      if (s.isDirectory() && !s.isSymbolicLink()) { h.update(`d:${Buffer.byteLength(rel)}:${rel}\n`); walk(file, rel); }
      else {
        regular(file); const mode = s.mode & 0o777; if ((bytes += s.size) > MAX || (executables.has(rel) ? ![0o400, 0o500].includes(mode) : mode !== 0o400)) fail('CAPTURE_PLUGIN_CHANGED', '插件文件权限或大小无效。');
        const b = fs.readFileSync(file); h.update(`f:${Buffer.byteLength(rel)}:${rel}:${b.length}:`); h.update(b);
      }
    }
  }
  walk(root); return h.digest('hex');
}
function releaseValid(r) {
  if (!r || r.schema !== 1 || r.id !== 'desktop-capture' || r.packageName !== PACKAGE || !VERSIONS.has(r.version) || r.platform !== 'darwin' || r.arch !== 'arm64' || r.minimumMacOS !== 15 || !digest(r.bundleSha256) || r.helper?.relativePath !== 'native/recording-helper' || !digest(r.helper.sha256) || !digest(r.asset?.sha256) || !Number.isSafeInteger(r.asset.bytes) || r.asset.bytes < 1 || r.asset.bytes > MAX) fail('CAPTURE_PLUGIN_RELEASE', '截图录屏插件发行信息无效。');
  if (DEMO_VERSIONS.has(r.version) && (r.demoHelper?.relativePath !== 'native/demo-ax-helper' || !digest(r.demoHelper.sha256))) fail('CAPTURE_PLUGIN_RELEASE', '演示插件发行信息缺少可信原生组件。');
}
function pinnedHelpers(release) { return [release.helper, ...(DEMO_VERSIONS.has(release.version) ? [release.demoHelper] : [])]; }
function downloadUrl(value, original) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.port && u.port !== '443' || /^(localhost|127\.|\[|0\.0\.0\.0)/i.test(u.hostname)) fail('CAPTURE_PLUGIN_DOWNLOAD_URL', '下载地址必须使用可信 HTTPS。');
  if (original && u.origin !== original.origin && !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'].includes(u.hostname)) fail('CAPTURE_PLUGIN_DOWNLOAD_URL', '下载重定向地址不受信任。');
  return u;
}
// Race the signal as well as forwarding it: a stalled response body or a fetch
// implementation that fails to reject on abort must not hold the mutation queue.
function abortable(promise, signal) {
  const reason = () => signal.reason?.code?.startsWith?.('CAPTURE_PLUGIN_') ? signal.reason : Object.assign(new Error('插件下载已取消。'), { code: 'CAPTURE_PLUGIN_CANCELLED' });
  if (signal.aborted) return Promise.reject(reason());
  let aborted;
  const stopped = new Promise((resolve, reject) => { aborted = () => reject(reason()); signal.addEventListener('abort', aborted, { once: true }); });
  return Promise.race([promise, stopped]).finally(() => signal.removeEventListener('abort', aborted));
}
class DesktopCapturePluginManager {
  constructor({ home, release, hostOptions = {}, fetchImpl } = {}) {
    if (!path.isAbsolute(home || '')) fail('CAPTURE_PLUGIN_STORAGE', '需要绝对插件目录。');
    // Copy trusted catalog: callers cannot mutate pins while an operation is pending.
    this.release = JSON.parse(JSON.stringify(release)); releaseValid(this.release);
    this.home = path.resolve(home); this.store = path.join(this.home, 'bundles'); this.file = path.join(this.home, 'state.json');
    this.hostOptions = hostOptions; this.fetch = fetchImpl || fetchDesktopCapture;
    this.instance = null; this.receipt = null; this.state = 'not-installed'; this.message = ''; this.bytes = 0; this.totalBytes = this.release.asset.bytes;
    this.queue = Promise.resolve(); this.controller = null; this.closed = false;
    try {
      if (fs.existsSync(this.home)) privateDir(this.home);
      if (fs.existsSync(this.file) || fs.lstatSync(this.home, { throwIfNoEntry: false }) && fs.readdirSync(this.home).includes('state.json')) {
        const state = readJson(this.file);
        if (state.schema !== 1 || typeof state.enabled !== 'boolean' || !/^[a-f0-9-]{36}$/.test(state.bundleId || '')) fail('CAPTURE_PLUGIN_STORAGE', '插件状态无效。');
        this.receipt = this.verifySync(state.bundleId); this.state = 'installed';
      }
    } catch (error) { this.receipt = null; this.state = 'failed'; this.message = error.message; }
  }
  status() {
    return { state: this.state, installed: !!this.receipt, enabled: !!this.instance && this.state === 'enabled', version: this.release.version, downloadAvailable: !!this.release.asset.url, bytes: this.bytes, totalBytes: this.totalBytes, message: this.message, canUninstall: !!this.receipt && !this.busy() && this.state !== 'downloading' };
  }
  busy() { const r = this.instance?.recording; return !!(this.instance?.busy || r?.active || r?.blocked); }
  serial(fn) {
    const task = this.queue.then(async () => {
      if (this.closed) fail('CAPTURE_PLUGIN_CLOSED', '截图录屏插件已关闭。');
      try { return await fn(); }
      catch (error) {
        // Rejected management actions must leave stop/cancel reachable on a live
        // backend. A real integrity failure instead drains it before failing closed.
        if (this.instance && ['CAPTURE_PLUGIN_CHANGED', 'CAPTURE_PLUGIN_STORAGE'].includes(error.code)) {
          try { await this.closeInstance(); } catch (cleanupError) { error.cleanupError = cleanupError; }
          this.state = 'failed'; this.message = error.message;
        } else if (this.instance) { this.state = 'enabled'; this.message = error.message; }
        else if (!['CAPTURE_PLUGIN_BUSY', 'CAPTURE_PLUGIN_ENABLED'].includes(error.code)) { this.state = 'failed'; this.message = error.message; }
        throw error;
      }
    });
    this.queue = task.catch(() => {}); return task;
  }
  persist(receipt, enabled = false) {
    privateDir(this.home);
    const temp = path.join(this.home, `.state-${crypto.randomUUID()}`);
    try {
      fs.writeFileSync(temp, JSON.stringify({ schema: 1, bundleId: path.basename(path.dirname(receipt.bundlePath)), enabled }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, this.file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  verifySync(id) {
    privateDir(this.home); privateDir(this.store);
    if (!/^[a-f0-9-]{36}$/.test(id)) fail('CAPTURE_PLUGIN_STORAGE', '插件身份无效。');
    const base = path.join(this.store, id), bundle = path.join(base, 'bundle');
    const st = fs.lstatSync(base); if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(base) !== base || st.mode & 0o077) fail('CAPTURE_PLUGIN_STORAGE', '插件安装路径无效。');
    const r = readJson(path.join(base, 'receipt.json'));
    if (r.schema !== 1 || r.packageName !== PACKAGE || r.version !== this.release.version || r.bundlePath !== bundle || r.bundleSha256 !== this.release.bundleSha256 || typeof r.entry !== 'string') fail('CAPTURE_PLUGIN_CHANGED', '插件安装收据与发行版本不符。');
    if (treeDigest(bundle, pinnedHelpers(this.release)) !== this.release.bundleSha256) fail('CAPTURE_PLUGIN_CHANGED', '插件文件校验失败。');
    const manifest = readJson(path.join(bundle, 'package.json'));
    if (manifest.name !== PACKAGE || manifest.version !== this.release.version || manifest.exports?.['./host'] !== './host.cjs') fail('CAPTURE_PLUGIN_CHANGED', '插件缺少宿主组件。');
    regular(path.join(bundle, 'host.cjs'));
    for (const pin of pinnedHelpers(this.release)) {
      const helper = path.join(bundle, pin.relativePath); regular(helper);
      if (sha(fs.readFileSync(helper)) !== pin.sha256) fail('CAPTURE_PLUGIN_CHANGED', '原生组件校验失败。');
    }
    return r;
  }
  async verifyRuntime(receipt) {
    const rt = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
    const actual = rt.fingerprintBundle(receipt.bundlePath, { version: this.release.version });
    if (actual.packageName !== PACKAGE || actual.sha256 !== this.release.bundleSha256) fail('CAPTURE_PLUGIN_CHANGED', '插件运行时校验失败。');
    return rt;
  }
  async install(sourcePath) {
    if (this.instance) fail('CAPTURE_PLUGIN_ENABLED', '请先停用截图录屏插件。');
    if (this.receipt) { this.receipt = this.verifySync(path.basename(path.dirname(this.receipt.bundlePath))); await this.verifyRuntime(this.receipt); this.state = 'installed'; this.message = ''; return this.status(); }
    privateDir(this.home); privateDir(this.store);
    const rt = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
    let receipt;
    try {
      receipt = await installLocalDshBundle({ sourcePath, storeRoot: this.store, runtimeModule: rt, expectedPackageName: PACKAGE, expectedVersion: this.release.version, expectedSourceSha256: this.release.asset.sha256 });
      this.verifySync(path.basename(path.dirname(receipt.bundlePath))); await this.verifyRuntime(receipt);
      if (this.closed) fail('CAPTURE_PLUGIN_CLOSED', '截图录屏插件已关闭。');
      this.verifySync(path.basename(path.dirname(receipt.bundlePath)));
      // Admission seals every file 0400; only this release's exact pinned helpers execute.
      for (const pin of pinnedHelpers(this.release)) fs.chmodSync(path.join(receipt.bundlePath, pin.relativePath), 0o500);
      this.persist(receipt); this.receipt = receipt; this.state = 'installed'; this.message = '';
      return this.status();
    } catch (error) { if (receipt) removeOwned(path.dirname(receipt.bundlePath)); throw error; }
  }
  importFile(absolutePath) {
    return this.serial(async () => {
      if (this.instance) fail('CAPTURE_PLUGIN_ENABLED', '请先停用截图录屏插件。');
      if (!path.isAbsolute(absolutePath || '')) fail('CAPTURE_PLUGIN_SOURCE', '请选择插件安装包的绝对路径。');
      const st = regular(absolutePath); if (st.size > MAX) fail('CAPTURE_PLUGIN_SOURCE', '插件包过大。');
      if (sha(fs.readFileSync(absolutePath)) !== this.release.asset.sha256) fail('CAPTURE_PLUGIN_CHANGED', '插件安装包校验失败。');
      return this.install(absolutePath);
    });
  }
  download() {
    return this.serial(async () => {
      if (this.instance) fail('CAPTURE_PLUGIN_ENABLED', '请先停用截图录屏插件。');
      if (!this.release.asset.url) fail('CAPTURE_PLUGIN_UNAVAILABLE', '此版本尚未提供插件下载，请导入已核验安装包。');
      if (this.receipt) return this.install('');
      const controller = new AbortController(); this.controller = controller; this.state = 'downloading'; this.bytes = 0; this.message = '';
      let temp;
      const deadline = setTimeout(() => controller.abort(Object.assign(new Error('插件下载超时，请重试。'), { code: 'CAPTURE_PLUGIN_DOWNLOAD_TIMEOUT' })), DOWNLOAD_TIMEOUT_MS);
      try {
        const original = downloadUrl(this.release.asset.url); let current = original, response;
        for (let hops = 0; hops <= 5; hops++) {
          response = await abortable(this.fetch(current.href, { signal: controller.signal, redirect: 'manual' }), controller.signal);
          if (controller.signal.aborted) throw Object.assign(new Error('插件下载已取消。'), { code: 'CAPTURE_PLUGIN_CANCELLED' });
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location'); if (response.body) await abortable(response.body.cancel(), controller.signal);
            if (!location || hops === 5) fail('CAPTURE_PLUGIN_DOWNLOAD', '下载重定向过多。');
            current = downloadUrl(new URL(location, current).href, original); continue;
          }
          break;
        }
        if (!response.ok || !response.body) fail('CAPTURE_PLUGIN_DOWNLOAD', `插件下载失败（${response.status}）。`);
        const length = response.headers.get('content-length');
        if (length !== null && Number(length) !== this.totalBytes) { await abortable(response.body.cancel(), controller.signal); fail('CAPTURE_PLUGIN_DOWNLOAD', '插件下载大小与发行清单不符。'); }
        const chunks = [], reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await abortable(reader.read(), controller.signal);
            if (done) break;
            const b = Buffer.from(value); this.bytes += b.length;
            if (this.bytes > MAX || this.bytes > this.totalBytes) { controller.abort(); fail('CAPTURE_PLUGIN_DOWNLOAD', '插件下载超过大小限制。'); }
            chunks.push(b);
          }
        } finally {
          if (controller.signal.aborted) reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (controller.signal.aborted) fail('CAPTURE_PLUGIN_CANCELLED', '插件下载已取消。');
        const bytes = Buffer.concat(chunks);
        if (bytes.length !== this.totalBytes || sha(bytes) !== this.release.asset.sha256) fail('CAPTURE_PLUGIN_CHANGED', '插件下载校验失败。');
        clearTimeout(deadline); // The deadline bounds transport, not local admission.
        privateDir(this.home); temp = path.join(this.home, `.download-${crypto.randomUUID()}.tgz`);
        fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
        return await this.install(temp);
      } catch (error) { if (controller.signal.reason?.code === 'CAPTURE_PLUGIN_DOWNLOAD_TIMEOUT') throw controller.signal.reason; throw error; }
      finally { clearTimeout(deadline); if (temp) fs.rmSync(temp, { force: true }); if (this.controller === controller) this.controller = null; }
    });
  }
  cancelDownload() { this.controller?.abort(); return this.status(); }
  setEnabled(enabled) {
    return this.serial(async () => {
      if (typeof enabled !== 'boolean') fail('CAPTURE_PLUGIN_STATE', '启用状态无效。');
      if (!enabled) {
        if (this.busy()) fail('CAPTURE_PLUGIN_BUSY', '请先停止录屏，再停用插件。');
        await this.closeInstance(); if (this.receipt) this.persist(this.receipt, false);
        this.state = this.receipt ? 'installed' : 'not-installed'; this.message = ''; return this.status();
      }
      if (this.instance) return this.status();
      if (!this.receipt) fail('CAPTURE_PLUGIN_NOT_INSTALLED', '请先下载或导入截图录屏插件。');
      const receipt = this.verifySync(path.basename(path.dirname(this.receipt.bundlePath))); await this.verifyRuntime(receipt);
      if (this.closed) fail('CAPTURE_PLUGIN_CLOSED', '截图录屏插件已关闭。');
      this.verifySync(path.basename(path.dirname(receipt.bundlePath)));
      for (const pin of pinnedHelpers(this.release)) fs.chmodSync(path.join(receipt.bundlePath, pin.relativePath), 0o500);
      const requirePlugin = createRequire(path.join(receipt.bundlePath, 'package.json'));
      try {
        const plugin = requirePlugin('./host.cjs');
        if (typeof plugin.createHostCapture !== 'function') fail('CAPTURE_PLUGIN_COMPONENT', '插件缺少截图录屏入口。');
        this.instance = await plugin.createHostCapture(this.hostOptions);
        if (!this.instance?.capture || !this.instance?.recording || typeof this.instance.close !== 'function' ||
            (DEMO_VERSIONS.has(this.release.version) && typeof this.instance.loadDemoComponents !== 'function')) fail('CAPTURE_PLUGIN_COMPONENT', '插件截图录屏组件不完整。');
        if (this.closed) fail('CAPTURE_PLUGIN_CLOSED', '截图录屏插件已关闭。');
        this.persist(receipt, true); this.state = 'enabled'; this.message = ''; return this.status();
      } catch (error) { await this.closeInstance(); throw error; }
    });
  }
  async closeInstance() {
    if (this.instance) { const instance = this.instance; await instance.close(); this.instance = null; }
    if (this.receipt) for (const key of Object.keys(require.cache)) if (key.startsWith(this.receipt.bundlePath + path.sep)) delete require.cache[key];
  }
  backend() { if (!this.instance || this.state !== 'enabled') fail('CAPTURE_PLUGIN_NOT_ENABLED', '请先在应用连接中安装并启用截图录屏插件。'); return this.instance; }
  async demoRuntime() {
    if (!DEMO_VERSIONS.has(this.release.version)) fail('CAPTURE_PLUGIN_DEMO_UNAVAILABLE', '当前插件版本不包含演示组件，请显式安装已核验的新版本。');
    const instance = this.backend(), receipt = this.receipt, capture = instance.capture;
    const bundle = receipt?.bundlePath, id = bundle && path.basename(path.dirname(bundle));
    const catalog = JSON.stringify(this.release);
    const helperPath = path.join(bundle, this.release.demoHelper.relativePath);
    const guard = () => {
      if (this.closed || this.instance !== instance || instance.capture !== capture || this.state !== 'enabled' || this.receipt !== receipt ||
          this.receipt?.bundlePath !== bundle || JSON.stringify(this.release) !== catalog)
        fail('CAPTURE_PLUGIN_NOT_ENABLED', '演示所属的插件实例已关闭或改变。');
      const persisted = readJson(this.file);
      if (persisted.schema !== 1 || persisted.enabled !== true || persisted.bundleId !== id)
        fail('CAPTURE_PLUGIN_CHANGED', '演示插件启用收据已改变。');
      this.verifySync(id); // Synchronous full tree + both exact helper SHA pins.
      for (const pin of pinnedHelpers(this.release)) {
        if ((regular(path.join(bundle, pin.relativePath)).mode & 0o777) !== 0o500)
          fail('CAPTURE_PLUGIN_CHANGED', '演示所需原生组件执行权限已改变。');
      }
    };
    guard();
    if (typeof instance.loadDemoComponents !== 'function') fail('CAPTURE_PLUGIN_COMPONENT', '插件缺少演示组件入口。');
    const loaded = await instance.loadDemoComponents();
    guard();
    if (!loaded || loaded.helperPath !== helperPath || !loaded.components || typeof loaded.components !== 'object' ||
        ['AXClient', 'createAXAdapters', 'validateTarget', 'createRunner', 'validatePlan', 'hashPlan',
          'createFilePersistence', 'createRecordingAdapter', 'segmentsFromDirector', 'exportNarration', 'discoverTools']
          .some(name => typeof loaded.components[name] !== 'function'))
      fail('CAPTURE_PLUGIN_COMPONENT', '插件演示组件或原生路径不完整。');
    // Main-host-only capability. Absolute helper paths never enter a model/tool result.
    return { components: loaded.components, helperPath, capture, guard };
  }
  uninstall() {
    return this.serial(async () => {
      if (this.busy()) fail('CAPTURE_PLUGIN_BUSY', '请先停止录屏，再卸载插件。');
      await this.closeInstance();
      if (this.receipt) {
        const receipt = this.verifySync(path.basename(path.dirname(this.receipt.bundlePath)));
        // Remove the state before files; interruption never reports a missing tree installed.
        regular(this.file); fs.unlinkSync(this.file); this.receipt = null;
        removeOwned(path.dirname(receipt.bundlePath));
      }
      this.state = 'not-installed'; this.message = ''; this.bytes = 0; return this.status();
    });
  }
  close() {
    this.closed = true; this.controller?.abort();
    const task = this.queue.then(async () => { await this.closeInstance(); this.state = this.receipt ? 'installed' : 'not-installed'; });
    this.queue = task.catch(() => {}); return task;
  }
}
module.exports = { DesktopCapturePluginManager };
