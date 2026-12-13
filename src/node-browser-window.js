'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { validBotId } = require('./persistence');
const { VIEWPORT } = require('./screen');
const { resolveOptionalPackModule } = require('./optional-runtime-packs');

const BARRIER = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))';
const CONDITION_PREFIX = '(() => { const c = ';
const CONDITION_SUFFIX = ';if(c.kind === "text-includes"){const t=document.body ? document.body.innerText : "";return {matched:t.slice(0,1000000).includes(c.text),truncated:t.length>1000000};}const e=document.querySelector(c.selector);return {matched:!!e && e.getAttribute(c.attribute)===c.expected,truncated:false};})()';
const error = (message, code) => Object.assign(new Error(message), { code });
const webUrl = value => { try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch (_) { return false; } };

function conditionFromScript(source) {
  if (typeof source !== 'string' || !source.startsWith(CONDITION_PREFIX) || !source.endsWith(CONDITION_SUFFIX)) {
    throw error('节点浏览器不接受任意页面脚本', 'SCRIPT_NOT_ALLOWED');
  }
  let c;
  try { c = JSON.parse(source.slice(CONDITION_PREFIX.length, -CONDITION_SUFFIX.length)); }
  catch (_) { throw error('页面核查条件无效', 'BAD_CONDITION'); }
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw error('页面核查条件无效', 'BAD_CONDITION');
  const fields = c.kind === 'text-includes' ? ['kind', 'text'] : ['kind', 'selector', 'attribute', 'expected'];
  if (Object.keys(c).some(key => !fields.includes(key))) throw error('页面核查条件无效', 'BAD_CONDITION');
  if (c.kind === 'text-includes') {
    if (typeof c.text !== 'string' || !c.text || c.text.length > 200) throw error('页面核查条件无效', 'BAD_CONDITION');
  } else if (c.kind === 'attribute-equals') {
    if (typeof c.selector !== 'string' || !c.selector || c.selector.length > 200 ||
        typeof c.attribute !== 'string' || !/^(data-[a-z0-9_-]+|aria-[a-z0-9_-]+|title)$/.test(c.attribute) ||
        typeof c.expected !== 'string' || c.expected.length > 200) throw error('页面核查条件无效', 'BAD_CONDITION');
  } else throw error('页面核查条件无效', 'BAD_CONDITION');
  return c;
}

// Keep actual PNG dimensions. The Node backend intentionally does not claim to
// have resized previews without an image encoder; agent observations stay at
// the fixed viewport and human clients can scale the same image in their UI.
function pngImage(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw error('节点浏览器没有返回有效 PNG', 'INVALID_BROWSER_FRAME');
  }
  const size = { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  return { isEmpty: () => !size.width || !size.height, getSize: () => ({ ...size }), toPNG: () => buffer,
    resize: () => pngImage(buffer) };
}

function secureDirectory(base, child) {
  const resolved = path.resolve(base), target = path.join(resolved, child);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  for (const dir of [resolved, target]) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw error('浏览器会话目录必须是独立普通目录', 'BROWSER_PROFILE_UNSAFE');
    fs.chmodSync(dir, 0o700);
  }
  return target;
}

class BrowserWindowShim extends EventEmitter {
  constructor(owner, botId) {
    super();
    this.owner = owner; this.botId = botId; this.closed = false; this.visible = false;
    this.url = ''; this.title = ''; this._context = null; this._page = null; this._cdp = null;
    this._navSequence = 0; this._paintSequence = 0; this._buttons = 0;
    this._browserPageEnabled = process.env.OPENBOT_BROWSER_LEGACY !== '1';
    this._closePromise = null; this._closePending = false; this._closeFailed = false;
    this._contextClosed = false; this._physicallyClosed = false; this._closedWaiters = new Set();
    const wc = this.webContents = new EventEmitter();
    wc.session = new EventEmitter();
    wc.session.setPermissionRequestHandler = () => {};
    wc.session.setPermissionCheckHandler = () => {};
    wc.session.setDevicePermissionHandler = () => {};
    wc.setWindowOpenHandler = () => {};
    wc.getURL = () => this.url;
    wc.getTitle = () => this.title;
    wc.stop = () => this.stop();
    wc.capturePage = () => this.capture();
    wc.invalidate = () => this.invalidate();
    wc.executeJavaScript = source => this.execute(source);
    wc.prepareInput = () => this.prepareInput();
    wc.sendInputEvent = event => this.sendInput(event);
    wc.insertText = text => this.insertText(text);
    if (this._browserPageEnabled) require('./browser-page').installBrowserPage(wc, { mode: 'playwright', dir: path.join(this.owner.dir, 'artifacts', this.botId),
      getPage: async () => { await this._ready; this.assertOpen(); return this._page; },
      getContext: async () => { await this._ready; this.assertOpen(); return this._context; },
      getCDP: async () => { await this._ready; this.assertOpen(); return this._cdp; },
      selectPage: page => this.selectPage(page) });
    // The raw launch promise never depends on its cleanup. Closing a window
    // while it is starting can therefore wait for launch without a promise
    // cycle through _ready's failure handler.
    this._launchPromise = this.launch();
    this._ready = this._launchPromise.catch(async cause => {
      this.owner.lastError = String(cause && cause.message || '节点浏览器启动失败');
      const first = !this.closed;
      this.closed = true;
      const closing = this._beginClose();
      if (first) this._notifyClosed();
      // Keep the launch error for the operation that was waiting for it. A
      // cleanup failure remains observable through whenClosed/closeAll, and
      // ownership is retained until an explicit successful cleanup.
      try { await closing; } catch (_) {}
      throw cause;
    });
    this._ready.catch(() => {});
  }

  assertOpen() {
    if (this.closed) throw error('节点工作屏幕已关闭', 'SCREEN_CLOSED');
  }
  async launch() {
    this.assertOpen();
    const dir = secureDirectory(this.owner.dir, this.botId);
    const chromium = this.owner.chromium || resolveOptionalPackModule('browser-automation', 'playwright-core', {
      userDataDir: this.owner.userDataDir,
      fallbackRequire: this.owner.fallbackRequire || (id => require(id)),
    }).chromium;
    const context = this._context = await chromium.launchPersistentContext(dir, {
      executablePath: this.owner.executablePath, headless: this.owner.headless, chromiumSandbox: true,
      viewport: { ...VIEWPORT }, screen: { ...VIEWPORT }, acceptDownloads: this._browserPageEnabled,
      permissions: [], serviceWorkers: 'block', timeout: this.owner.launchTimeout,
      args: ['--deny-permission-prompts', '--disable-extensions']
    });
    // Install this before any other async setup, including the start/close
    // race. The shim's own early "closed" event is deliberately not proof.
    if (typeof context.on === 'function') context.on('close', () => {
      this._contextClosed = true;
      // An explicit close still waits for its own acknowledgement. A natural
      // context close can confirm exit immediately when no close is in flight.
      if (!this._closePending) {
        const first = !this.closed;
        this.closed = true; this._navSequence++; this._paintSequence++;
        const previous = this._closePromise;
        this._closePromise = Promise.resolve();
        this._confirmClosed(previous);
        if (first) this._notifyClosed();
      }
    });
    if (this.closed) throw error('节点工作屏幕已关闭', 'SCREEN_CLOSED');
    const pages = context.pages();
    const page = this._page = pages[0] || await context.newPage();
    for (const extra of pages.slice(this._browserPageEnabled ? 8 : 1)) await extra.close().catch(() => {});
    await context.clearPermissions();
    const bind = current => {
      if (this._browserPageEnabled) this.webContents.browserBackend.bindPage(current);
      else {
        current.on('popup', popup => popup.close().catch(() => {}));
        current.on('download', item => item.cancel().catch(() => {}));
        current.on('dialog', dialog => dialog.dismiss().catch(() => {}));
      }
      current.on('framenavigated', frame => {
        if (current !== this._page || frame !== current.mainFrame()) return;
        const url = frame.url();
        if (url === 'about:blank' && (this._browserPageEnabled || !this.url)) return;
        if (!webUrl(url)) { this.stop(); if (this._browserPageEnabled) current.close().catch(() => {}); else this.destroy(); return; }
        this.url = url; this._paintSequence++; this.webContents.emit('did-navigate', {}, url);
      });
      current.on('close', () => {
        if (this.closed || current !== this._page) return;
        const replacement = this._browserPageEnabled && context.pages().find(candidate => candidate !== current && !candidate.isClosed());
        if (replacement) this.selectPage(replacement).catch(() => this.destroy());
        else this.destroy();
      });
    };
    for (const existingPage of pages.slice(0, this._browserPageEnabled ? 8 : 1)) bind(existingPage);
    if (!pages.includes(page)) bind(page);
    context.on('page', popup => {
      if (!this._browserPageEnabled) { if (popup !== page) popup.close().catch(() => {}); return; }
      if (context.pages().length > 8) { popup.close().catch(() => {}); return; }
      bind(popup);
      // Popups stay in the same persistent context. A tab switch is explicit;
      // opening one does not silently redirect input away from its opener.
      this.webContents.emit('browser-tabs-changed');
    });
    await context.route('**/*', route => {
      const request = route.request();
      if (request.isNavigationRequest()) {
        let legacyPage = true;
        if (!this._browserPageEnabled) {
          try { legacyPage = request.frame().page() === page; } catch (_) { legacyPage = false; }
        }
        // A BrowserContext route only receives this context's requests. Chrome
        // may not expose request.frame() yet for a popup's first navigation.
        const event = { url: request.url(), prevented: false, preventDefault() { this.prevented = true; } };
        const kind = request.redirectedFrom() ? 'will-redirect' : 'will-frame-navigate';
        this.webContents.emit(kind, event, request.url());
        if (!legacyPage || !webUrl(request.url()) || event.prevented || this.closed) return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    this._cdp = await context.newCDPSession(page);
    this.owner.lastError = '';
    this.owner.started = true;
    return this;
  }

  async selectPage(page) {
    this.assertOpen();
    if (!this._browserPageEnabled) throw error('新版浏览器标签能力已关闭', 'BROWSER_DOM_UNAVAILABLE');
    if (!this._context.pages().includes(page) || page.isClosed()) throw error('标签页不属于当前浏览器', 'BROWSER_TAB_DENIED');
    const cdp = await this._context.newCDPSession(page);
    this.assertOpen();
    if (page.isClosed()) { await cdp.detach().catch(() => {}); throw error('标签页已关闭', 'BROWSER_TAB_DENIED'); }
    const previous = this._cdp; this._page = page; this._cdp = cdp;
    this.url = page.url(); this.title = this.webContents.browserBackend.dialogs.has(this.webContents.browserBackend.pageIds.get(page)) ? '' : await page.title().catch(() => '');
    this._navSequence++; this._paintSequence++;
    this.webContents.emit('browser-page-changed', {}, this.url);
    this.webContents.emit('did-navigate', {}, this.url);
    this.webContents.emit('page-title-updated', {}, this.title);
    if (previous) await previous.detach().catch(() => {});
  }

  async loadURL(url) {
    const sequence = ++this._navSequence;
    const ev = { url, prevented: false, preventDefault() { this.prevented = true; } };
    this.webContents.emit('will-navigate', ev, url);
    if (!webUrl(url) || ev.prevented) throw error('节点浏览器仅允许 http / https', 'BAD_URL');
    await this._ready;
    this.assertOpen();
    if (sequence !== this._navSequence) throw error('节点导航已取消', 'ABORTED');
    await this._page.goto(url, { waitUntil: 'load', timeout: this.owner.navigationTimeout });
    this.assertOpen();
    if (sequence !== this._navSequence) throw error('节点导航已取消', 'ABORTED');
    this.url = this._page.url(); this.title = await this._page.title();
    this.webContents.emit('page-title-updated', {}, this.title);
  }
  stop() {
    this._navSequence++; this._paintSequence++;
    if (this._cdp && !this.closed) this._cdp.send('Page.stopLoading').catch(() => {});
  }
  async capture() {
    await this._ready; this.assertOpen();
    const bytes = await this._page.screenshot({ type: 'png', timeout: this.owner.captureTimeout });
    this.assertOpen();
    this.url = this._page.url(); this.title = await this._page.title();
    this.webContents.emit('page-title-updated', {}, this.title);
    return pngImage(bytes);
  }
  invalidate() {
    const paint = ++this._paintSequence, navigation = this._navSequence;
    this.capture().then(image => {
      if (!this.closed && paint === this._paintSequence && navigation === this._navSequence) this.webContents.emit('paint', {}, {}, image);
    }).catch(() => {});
  }
  async execute(source) {
    let condition;
    if (source !== BARRIER) condition = conditionFromScript(source);
    await this._ready; this.assertOpen();
    if (source === BARRIER) return this._page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return this._page.evaluate(c => {
      if (c.kind === 'text-includes') {
        const t = document.body ? document.body.innerText : '';
        return { matched: t.slice(0, 1000000).includes(c.text), truncated: t.length > 1000000 };
      }
      const e = document.querySelector(c.selector);
      return { matched: !!e && e.getAttribute(c.attribute) === c.expected, truncated: false };
    }, condition);
  }
  async prepareInput() { await this._ready; this.assertOpen(); }
  inputReady() {
    this.assertOpen();
    if (!this._cdp) throw error('节点输入后端尚未就绪', 'BROWSER_NOT_READY');
    this._paintSequence++;
  }
  sendInput(event) {
    this.inputReady();
    const e = event || {};
    if (['mouseMove', 'mouseDown', 'mouseUp', 'mouseWheel'].includes(e.type)) {
      if (e.type === 'mouseDown') this._buttons = 1;
      if (e.type === 'mouseUp') this._buttons = 0;
      return this._cdp.send('Input.dispatchMouseEvent', { type: { mouseMove: 'mouseMoved', mouseDown: 'mousePressed', mouseUp: 'mouseReleased', mouseWheel: 'mouseWheel' }[e.type],
        x: e.x, y: e.y, button: e.type === 'mouseMove' || e.type === 'mouseWheel' ? 'none' : 'left', buttons: this._buttons,
        ...(e.clickCount ? { clickCount: e.clickCount } : {}), ...(e.type === 'mouseWheel' ? { deltaX: e.deltaX || 0, deltaY: e.deltaY || 0 } : {}) });
    }
    if (e.type === 'char' && e.keyCode === ' ') return this._cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ' ', unmodifiedText: ' ' });
    const keys = { Enter: ['Enter', 13], Tab: ['Tab', 9], Escape: ['Escape', 27], Backspace: ['Backspace', 8], Up: ['ArrowUp', 38], Down: ['ArrowDown', 40], Left: ['ArrowLeft', 37], Right: ['ArrowRight', 39], Space: [' ', 32] };
    if (!['keyDown', 'keyUp'].includes(e.type) || !keys[e.keyCode]) throw error('节点输入事件无效', 'BAD_ACTION');
    const [key, code] = keys[e.keyCode];
    return this._cdp.send('Input.dispatchKeyEvent', { type: e.type === 'keyDown' ? 'keyDown' : 'keyUp', key,
      code: e.keyCode === 'Space' ? 'Space' : key, windowsVirtualKeyCode: code,
      ...(e.type === 'keyDown' && e.keyCode === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) });
  }
  insertText(text) {
    this.inputReady();
    if (typeof text !== 'string' || !text || text.length > 2000) throw error('节点输入文字无效', 'BAD_ACTION');
    return this._cdp.send('Input.insertText', { text });
  }
  isDestroyed() { return this.closed; }
  isVisible() { return false; }
  show() { throw error('远程浏览器只能通过客户端预览接管', 'SCREEN_WINDOW_UNAVAILABLE'); }
  hide() { this.visible = false; }
  _notifyClosed() {
    try { this.emit('closed'); } catch (_) { this.owner.lastError = '浏览器关闭已发起，但状态通知未送达'; }
  }
  _confirmClosed(expectedClose) {
    if (this._physicallyClosed) return;
    this._physicallyClosed = true; this._closePending = false; this._closeFailed = false;
    if (this.owner.closing.get(this.botId) === expectedClose) this.owner.closing.delete(this.botId);
    if (this.owner.windows.get(this.botId) === this) this.owner.windows.delete(this.botId);
    for (const waiter of this._closedWaiters) waiter.resolve();
    this._closedWaiters.clear();
    // Physical exit is already confirmed. A notification listener cannot turn
    // that fact back into a failed acknowledgement or a retry of native close.
    try { this.emit('close-confirmed'); } catch (_) { this.owner.lastError = '浏览器已退出，但关闭通知未送达'; }
  }
  _beginClose() {
    if (this._physicallyClosed) return this._closePromise || Promise.resolve();
    if (this._closePending) return this._closePromise;
    this._closePending = true; this._closeFailed = false;
    const close = this._closePromise = Promise.resolve().then(async () => {
      await this._launchPromise.catch(() => {});
      if (!this._contextClosed && this._context) {
        try { await this._context.close(); }
        catch (cause) { if (!this._contextClosed) throw cause; }
      }
    }).then(() => this._confirmClosed(close), cause => {
      this._closePending = false; this._closeFailed = true;
      this.owner.lastError = String(cause && cause.message || '节点浏览器关闭失败');
      for (const waiter of this._closedWaiters) waiter.reject(cause);
      this._closedWaiters.clear();
      throw cause;
    });
    this.owner.closing.set(this.botId, close);
    // Older callers deliberately fire-and-forget destroy(). Observe rejection
    // internally while returning the original rejected acknowledgement to
    // resource owners and shutdown barriers.
    close.catch(() => {});
    return close;
  }
  whenClosed() {
    if (this._closePromise) return this._closePromise;
    if (this._physicallyClosed) return Promise.resolve();
    const waiting = new Promise((resolve, reject) => this._closedWaiters.add({ resolve, reject }));
    waiting.catch(() => {});
    return waiting;
  }
  destroy() {
    if (this._physicallyClosed) return this._closePromise || Promise.resolve();
    if (this._closePending) return this._closePromise;
    const first = !this.closed;
    this.closed = true; this._navSequence++; this._paintSequence++;
    this.webContents.browserBackend?.dispose();
    const close = this._beginClose();
    if (first) this._notifyClosed();
    return close;
  }
}

class NodeBrowserWindows {
  constructor({ dir, executablePath, headless = true, chromium, userDataDir, fallbackRequire, launchTimeout = 20000, navigationTimeout = 20000, captureTimeout = 2000 } = {}) {
    if (typeof dir !== 'string' || !dir) throw error('缺少节点浏览器会话目录', 'BAD_BROWSER_OPTIONS');
    this.dir = path.resolve(dir); this.executablePath = executablePath ? path.resolve(executablePath) : '';
    this.headless = headless !== false; this.chromium = chromium; this.userDataDir = userDataDir; this.fallbackRequire = fallbackRequire;
    this.launchTimeout = launchTimeout; this.navigationTimeout = navigationTimeout; this.captureTimeout = captureTimeout;
    this.windows = new Map(); this.closing = new Map(); this.started = false; this.lastError = '';
  }
  available() {
    if (!this.executablePath) return false;
    try { fs.accessSync(this.executablePath, fs.constants.X_OK); return fs.statSync(this.executablePath).isFile(); } catch (_) { return false; }
  }
  describe() {
    return { configured: !!this.executablePath, executableAvailable: this.available(), started: this.started,
      backend: 'playwright-chromium', nativeDesktop: false, lastError: this.lastError };
  }
  createWindow(botId) {
    if (!validBotId(botId)) throw error('机器人 ID 无效', 'BAD_BOT_ID');
    if (!this.available()) throw error('节点浏览器未配置或不可执行，请设置 OPENBOT_BROWSER_EXECUTABLE 指向 Chromium/Chrome', 'BROWSER_UNAVAILABLE');
    const existing = this.windows.get(botId);
    if (existing && !existing.closed) return existing;
    if (existing || this.closing.has(botId)) throw error(
      existing && existing._closeFailed ? '节点浏览器关闭失败，请先重试关闭并确认退出' : '节点浏览器尚未确认退出，请等待关闭完成',
      existing && existing._closeFailed ? 'BROWSER_CLOSE_FAILED' : 'BROWSER_CLOSING');
    const window = new BrowserWindowShim(this, botId);
    this.windows.set(botId, window);
    return window;
  }
  async closeAll() {
    const closes = [];
    for (const window of this.windows.values()) {
      try { const close = window.destroy(); if (close) closes.push(close); }
      catch (cause) { closes.push(Promise.reject(cause)); }
    }
    const results = await Promise.allSettled([...new Set([...closes, ...this.closing.values()])]);
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw Object.assign(new AggregateError(failures, '节点浏览器尚未全部确认退出，请重试关闭'), { code: 'BROWSER_CLOSE_FAILED' });
  }
}

module.exports = { NodeBrowserWindows, conditionFromScript, pngImage };
