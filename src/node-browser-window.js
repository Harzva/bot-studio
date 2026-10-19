'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');
const { validBotId } = require('./persistence');
const { VIEWPORT } = require('./screen');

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
  constructor(owner, botId, previousClose) {
    super();
    this.owner = owner; this.botId = botId; this.closed = false; this.visible = false;
    this.url = ''; this.title = ''; this._context = null; this._page = null; this._cdp = null;
    this._navSequence = 0; this._paintSequence = 0; this._buttons = 0;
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
    this._ready = this.launch(previousClose).catch(async cause => {
      this.owner.lastError = String(cause && cause.message || '节点浏览器启动失败');
      if (!this.closed) { this.closed = true; this.emit('closed'); }
      await this._context?.close().catch(() => {});
      if (this.owner.windows.get(this.botId) === this) this.owner.windows.delete(this.botId);
      throw cause;
    });
    this._ready.catch(() => {});
  }

  assertOpen() {
    if (this.closed) throw error('节点工作屏幕已关闭', 'SCREEN_CLOSED');
  }
  async launch(previousClose) {
    if (previousClose) await previousClose;
    this.assertOpen();
    const dir = secureDirectory(this.owner.dir, this.botId);
    const chromium = this.owner.chromium || require('playwright-core').chromium;
    const context = this._context = await chromium.launchPersistentContext(dir, {
      executablePath: this.owner.executablePath, headless: this.owner.headless, chromiumSandbox: true,
      viewport: { ...VIEWPORT }, screen: { ...VIEWPORT }, acceptDownloads: false,
      permissions: [], serviceWorkers: 'block', timeout: this.owner.launchTimeout,
      args: ['--deny-permission-prompts', '--disable-extensions']
    });
    if (this.closed) { await context.close(); throw error('节点工作屏幕已关闭', 'SCREEN_CLOSED'); }
    const pages = context.pages();
    const page = this._page = pages[0] || await context.newPage();
    for (const extra of pages.slice(1)) await extra.close().catch(() => {});
    await context.clearPermissions();
    context.on('page', popup => { if (popup !== page) popup.close().catch(() => {}); });
    await context.route('**/*', route => {
      const request = route.request();
      if (request.isNavigationRequest()) {
        let main = false;
        try { main = request.frame().page() === page; } catch (_) {}
        const event = { url: request.url(), prevented: false, preventDefault() { this.prevented = true; } };
        const kind = request.redirectedFrom() ? 'will-redirect' : 'will-frame-navigate';
        this.webContents.emit(kind, event, request.url());
        if (!main || !webUrl(request.url()) || event.prevented || this.closed) return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    page.on('popup', popup => popup.close().catch(() => {}));
    page.on('download', item => { item.cancel().catch(() => {}); });
    page.on('dialog', dialog => dialog.dismiss().catch(() => {}));
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      if (url === 'about:blank' && !this.url) return;
      if (!webUrl(url)) {
        const ev = { url, preventDefault() {} };
        this.webContents.emit('will-navigate', ev, url);
        this.stop();
        // Chrome normally rejects web-to-file navigation itself. A non-web
        // final document is never retained as an observable work surface.
        this.destroy();
        return;
      }
      this.url = url;
      this._paintSequence++;
      this.webContents.emit('did-navigate', {}, url);
    });
    page.on('close', () => { if (!this.closed) this.destroy(); });
    context.on('close', () => {
      if (!this.closed) { this.closed = true; this.emit('closed'); }
      if (this.owner.windows.get(this.botId) === this) this.owner.windows.delete(this.botId);
    });
    this._cdp = await context.newCDPSession(page);
    this.owner.lastError = '';
    this.owner.started = true;
    return this;
  }

  async loadURL(url) {
    this.lastActivity = performance.now();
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
    this.lastActivity = performance.now();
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
    this.lastActivity = performance.now();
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
  async prepareInput() { this.lastActivity = performance.now(); await this._ready; this.assertOpen(); }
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
  destroy() {
    if (this.closed) return this._closePromise || this._ready.catch(() => {});
    this.closed = true; this._navSequence++; this._paintSequence++;
    this.emit('closed');
    const close = this._closePromise = this._ready.catch(() => {}).then(() => this._context && this._context.close()).catch(() => {});
    this.owner.closing.set(this.botId, close);
    close.finally(() => {
      if (this.owner.closing.get(this.botId) === close) this.owner.closing.delete(this.botId);
      if (this.owner.windows.get(this.botId) === this) this.owner.windows.delete(this.botId);
    });
    return close;
  }
}

class NodeBrowserWindows {
  constructor({ dir, executablePath, headless = true, chromium, launchTimeout = 20000, navigationTimeout = 20000, captureTimeout = 2000 } = {}) {
    if (typeof dir !== 'string' || !dir) throw error('缺少节点浏览器会话目录', 'BAD_BROWSER_OPTIONS');
    this.dir = path.resolve(dir); this.executablePath = executablePath ? path.resolve(executablePath) : '';
    this.headless = headless !== false; this.chromium = chromium; this.launchTimeout = launchTimeout;
    this.navigationTimeout = navigationTimeout; this.captureTimeout = captureTimeout;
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
    const window = new BrowserWindowShim(this, botId, this.closing.get(botId));
    this.windows.set(botId, window);
    return window;
  }
  async closeAll() {
    const closes = [];
    for (const window of this.windows.values()) { const close = window.destroy(); if (close) closes.push(close); }
    await Promise.allSettled([...closes, ...this.closing.values()]);
  }
}

module.exports = { NodeBrowserWindows, conditionFromScript, pngImage };
