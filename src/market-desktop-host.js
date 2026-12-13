'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const CAPABILITY_HEADER = 'x-openbot-market-window';

// A loopback listener is not an owner identity. Only this window's isolated
// Electron session receives the in-memory capability; it never enters HTML,
// URLs, cookies, preload, account storage or logs.
function createWindowGate({ capability, getOrigin, handle }) {
  const expected = Buffer.from(capability);
  return (req, res) => {
    const origin = getOrigin();
    const supplied = req.headers[CAPABILITY_HEADER];
    const bytes = Buffer.from(typeof supplied === 'string' ? supplied : '');
    // Chromium sends Origin:null for form navigation under the market's
    // no-referrer policy. It is still admitted only with this window's secret
    // capability; an ordinary opaque-origin page has no such capability.
    const allowed = origin && req.headers.host === new URL(origin).host &&
      (!req.headers.origin || req.headers.origin === 'null' || req.headers.origin === origin) &&
      bytes.length === expected.length && crypto.timingSafeEqual(bytes, expected);
    if (!allowed) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('请从 Bot Studio 的「Bot 市场」窗口访问。');
      return;
    }
    // The account app has no reason to see or accidentally log this authority.
    delete req.headers[CAPABILITY_HEADER];
    handle(req, res);
  };
}

class MarketDesktopHost {
  constructor({ root, home, service, BrowserWindow, session, shell, assertAllowed = () => {} }) {
    Object.assign(this, { root, home, service, BrowserWindow, session, shell, assertAllowed });
    this.window = null;
    this.starting = null;
    this.server = null;
    this.origin = '';
    this.closed = false;
    this.requests = new Set();
    this.disposing = null;
  }

  async start() {
    if (this.closed) throw new Error('市场窗口已关闭，请重新启动 Bot Studio。');
    if (this.starting) return this.starting;
    this.starting = this._start().catch(async error => {
      await this._dispose();
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  async _start() {
    const load = name => import(pathToFileURL(path.join(this.root, 'server', name + '.mjs')).href);
    const [{ createApp }, { openStore }, { createSessionStore }, { createCatalogue }] = await Promise.all([
      load('app'), load('store'), load('sessions'), load('catalogue')
    ]);
    this.assertAllowed();
    if (this.closed) throw new Error('Bot Studio 正在退出。');
    this.accountStore = await openStore({ file: path.join(this.home, 'market-web', 'accounts.json') });
    this.marketApp = createApp({
      root: this.root, store: this.accountStore, sessions: createSessionStore(),
      catalogue: createCatalogue({ root: this.root }), desktop: {
        install: input => this.service.install(input),
        upgrade: input => this.service.upgrade(input),
        rollback: input => this.service.rollback(input)
      }
    });
    const capability = crypto.randomBytes(32).toString('hex');
    this.server = http.createServer(createWindowGate({
      capability, getOrigin: () => this.closed ? '' : this.origin, handle: (req, res) => {
        const pending = Promise.resolve().then(() => this.marketApp.handle(req, res));
        this.requests.add(pending);
        pending.catch(() => { if (!res.writableEnded) res.destroy(); }).finally(() => this.requests.delete(pending));
      }
    }));
    this.server.requestTimeout = 30000;
    this.server.headersTimeout = 10000;
    await new Promise((resolve, reject) => {
      const failed = error => reject(error);
      this.server.once('error', failed);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', failed);
        resolve();
      });
    });
    this.origin = 'http://127.0.0.1:' + this.server.address().port;
    this.browserSession = this.session.fromPartition('openbot-market-' + crypto.randomUUID());
    this.browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.browserSession.setPermissionCheckHandler(() => false);
    this.browserSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
      callback({ cancel: new URL(details.url).origin !== this.origin });
    });
    this.browserSession.webRequest.onBeforeSendHeaders({ urls: [this.origin + '/*'] }, (details, callback) => {
      const requestHeaders = { ...details.requestHeaders };
      // Never let a caller-supplied alternate-case header coexist with ours.
      for (const name of Object.keys(requestHeaders)) {
        if (name.toLowerCase() === CAPABILITY_HEADER) delete requestHeaders[name];
      }
      requestHeaders[CAPABILITY_HEADER] = capability;
      callback({ requestHeaders });
    });
    if (this.closed) throw new Error('Bot Studio 正在退出。');
  }

  async open() {
    this.assertAllowed();
    await this.start();
    this.assertAllowed();
    if (this.closed) throw new Error('Bot Studio 正在退出。');
    if (this.window && !this.window.isDestroyed()) {
      if (this.window.isMinimized()) this.window.restore();
      this.window.show();
      this.window.focus();
      return;
    }
    const window = new this.BrowserWindow({
      title: 'Bot Studio Bot 市场', width: 1100, height: 800, minWidth: 640, minHeight: 560,
      webPreferences: { session: this.browserSession, nodeIntegration: false,
        contextIsolation: true, sandbox: true, webSecurity: true }
    });
    this.window = window;
    const external = url => {
      try { if (new URL(url).protocol === 'https:') this.shell.openExternal(url).catch(() => {}); }
      catch (_) {}
    };
    window.webContents.setWindowOpenHandler(({ url }) => {
      external(url);
      return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, url) => {
      if (new URL(url).origin !== this.origin) { event.preventDefault(); external(url); }
    });
    window.on('closed', () => { if (this.window === window) this.window = null; });
    await window.loadURL(this.origin + '/');
  }

  async _dispose() {
    if (this.window && !this.window.isDestroyed()) this.window.close();
    this.window = null;
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve, reject) => {
        server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
        server.closeIdleConnections?.();
      });
    }
    await Promise.allSettled([...this.requests]);
    this.marketApp?.close?.();
    await this.accountStore?.flush();
    if (this.browserSession) {
      this.browserSession.webRequest.onBeforeRequest(null);
      this.browserSession.webRequest.onBeforeSendHeaders(null);
      await this.browserSession.clearStorageData();
      this.browserSession = null;
    }
    this.origin = '';
  }

  async close({ timeoutMs = 15000 } = {}) {
    this.closed = true;
    if (!this.disposing) this.disposing = (async () => {
      if (this.starting) await this.starting.catch(() => {});
      await this._dispose();
    })();
    let timer;
    try { await Promise.race([this.disposing, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('市场窗口或账户回执尚未关闭，请稍后再次退出。'), { code: 'MARKET_DRAIN_PENDING' })), timeoutMs);
    })]); } finally { clearTimeout(timer); }
  }

}

module.exports = { MarketDesktopHost, createWindowGate, CAPABILITY_HEADER };
