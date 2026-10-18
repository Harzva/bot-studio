/**
 * 虚拟屏幕：bot 的眼睛和手。
 *
 * 每个 bot 一块独立显示（独立 session 分区 → cookie / 缓存 / 登录态互不影响），
 * 能开网页、点坐标、打字、滚动、截图；截图落进这个 bot 自己的空间
 * （spaces/<botId>/screens/），可以再交给视觉模型读一遍 → 这就是"看一眼"。
 *
 * 纯逻辑（地址校验 / 动作校验 / 文件名 / 错误翻译）与 Electron 解耦，
 * 便于在 Node 里直接跑单测；窗口由 createWindow 注入，测试可替换成假窗口。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validBotId } = require('./persistence');

const VIEWPORT = { width: 1280, height: 820 };
const PREVIEW_WIDTH = 900;      // 回传界面的预览宽度（磁盘上仍存原图）
const MAX_SHOTS = 20;           // 每个 bot 保留最近 20 张，超出自动清旧
const LOAD_TIMEOUT = 20000;
const MAX_TEXT = 2000;          // 一次最多模拟输入 2000 字

// 只放行这些按键：够用（提交 / 切焦点 / 关闭弹层），也不至于变成万能遥控器
const KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Up', 'Down', 'Left', 'Right', 'Space'];

function safeId(v) {
  if (!validBotId(v)) throw new Error('机器人 ID 无效');
  return v;
}

function isWebUrl(value) {
  try { return ['http:', 'https:'].includes(new URL(String(value)).protocol); } catch (_) { return false; }
}

const SHOT_PATTERN = /^shot-\d{8}-\d{6}-\d{3}(?:-[a-f0-9]{12})?\.png$/;

/**
 * 地址校验：允许省略协议的裸域名（自动补 https://），
 * 只放行 http / https —— file:// javascript: data: 这些一律不开。
 */
function normalizeUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, message: '地址是空的' };
  if (s.length > 2048) return { ok: false, message: '地址太长了' };

  let candidate = s;
  // 只有 "xxx://" 或明确的危险协议才算带协议——否则 "localhost:3000" 会被
  // 当成 scheme=localhost 的地址（真踩过这个坑）
  const hasScheme =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ||
    /^(file|javascript|data|mailto|about|blob|chrome|vbscript):/i.test(candidate);
  if (!hasScheme) {
    // 有点像域名才自动补协议，避免把 "hello world" 当成网址
    if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#].*)?$/i.test(candidate)) {
      // 本机地址默认 http：本地服务基本没有证书，补 https 只会得到 ERR_SSL_PROTOCOL_ERROR
      const local = /^(localhost|\d{1,3}(\.\d{1,3}){3})(:|\/|$)/i.test(candidate);
      candidate = (local ? 'http://' : 'https://') + candidate;
    } else {
      return { ok: false, message: '不是有效地址：可以写 example.com 或 https://example.com' };
    }
  }

  let u;
  try {
    u = new URL(candidate);
  } catch (e) {
    return { ok: false, message: '地址格式不对，检查一下有没有打错' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, message: '只允许 http / https（file:// 、javascript: 这类不打开）' };
  }
  if (!u.hostname) return { ok: false, message: '地址里没有主机名' };
  return { ok: true, url: u.toString() };
}

/** 截图文件名：本地时间 + 毫秒，天然按时间排序 */
function shotName(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return (
    'shot-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
    '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) +
    '-' + String(d.getMilliseconds()).padStart(3, '0') + '.png'
  );
}

/**
 * 动作校验。任何一个字段不合规都整体拒绝，不做"尽力而为"的部分执行——
 * 半执行的点击比不点击更危险。
 *   {type:'click', x, y}
 *   {type:'type', text}
 *   {type:'key', key}
 *   {type:'scroll', dy}
 */
function parseAction(raw) {
  const a = raw || {};
  const type = String(a.type || '');

  if (type === 'click') {
    const x = Number(a.x);
    const y = Number(a.y);
    if (!isFinite(x) || !isFinite(y)) return { ok: false, message: '点击坐标不是数字' };
    if (x < 0 || y < 0) return { ok: false, message: '点击坐标不能是负数' };
    const rx = Math.round(x), ry = Math.round(y);
    if (rx >= VIEWPORT.width || ry >= VIEWPORT.height) return { ok: false, message: '点击坐标超出屏幕范围' };
    return { ok: true, action: { type: 'click', x: rx, y: ry } };
  }

  if (type === 'type') {
    const text = String(a.text == null ? '' : a.text);
    if (!text) return { ok: false, message: '要输入的内容是空的' };
    if (text.length > MAX_TEXT) return { ok: false, message: '一次最多输入 ' + MAX_TEXT + ' 字' };
    return { ok: true, action: { type: 'type', text } };
  }

  if (type === 'key') {
    const key = String(a.key || '');
    if (KEYS.indexOf(key) < 0) return { ok: false, message: '不支持的按键：' + (key || '(空)') + '，可用 ' + KEYS.join(' / ') };
    return { ok: true, action: { type: 'key', key } };
  }

  if (type === 'scroll') {
    const dy = Number(a.dy);
    if (!isFinite(dy)) return { ok: false, message: '滚动距离不是数字' };
    const clamp = Math.max(-2000, Math.min(2000, Math.round(dy)));
    if (!clamp) return { ok: false, message: '滚动距离是 0' };
    return { ok: true, action: { type: 'scroll', dy: clamp } };
  }

  return { ok: false, message: '不认识的动作：' + (type || '(空)') };
}

/** Chromium 的网络错误码翻成人话 */
function humanLoadError(err, url) {
  const msg = String((err && err.message) || err || '');
  const map = [
    ['ERR_NAME_NOT_RESOLVED', '域名解析失败，检查网址或网络'],
    ['ERR_CONNECTION_REFUSED', '连接被拒绝：这个地址没有服务在监听'],
    ['ERR_CONNECTION_TIMED_OUT', '连接超时，站点没响应'],
    ['ERR_TIMED_OUT', '连接超时，站点没响应'],
    ['ERR_INTERNET_DISCONNECTED', '本机没有网络'],
    ['ERR_CERT_', '证书校验失败，换 https 或检查站点证书'],
    ['ERR_ABORTED', '加载被中止（可能被重定向拦住了）'],
    ['ERR_BLOCKED_BY_RESPONSE', '站点拒绝了这次加载'],
    ['ERR_INVALID_URL', '地址无效'],
    ['ERR_FAILED', '页面加载失败（站点或代理异常）']
  ];
  for (let i = 0; i < map.length; i++) {
    if (msg.indexOf(map[i][0]) >= 0) return map[i][1] + (url ? ' · ' + url : '');
  }
  return '页面打不开：' + (msg || '未知原因');
}

/** 默认的窗口工厂（真正用到 Electron 时才 require，单测环境不碰它） */
function defaultCreateWindow(botId) {
  const electron = require('electron');
  const { BrowserWindow } = electron;
  if (!BrowserWindow) throw new Error('虚拟屏幕需要桌面版（Electron）才能用');

  const win = new BrowserWindow({
    show: false,
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    webPreferences: {
      // 每 bot 独立分区：登录态 / cookie / 缓存互不串
      partition: 'persist:grokbot-screen-' + safeId(botId),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      offscreen: true   // 离屏渲染：不弹窗也能出画面
    }
  });

  // 虚拟屏幕里弹出的窗口一律拒绝（bot 不该在桌面上开一堆窗）
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 摄像头 / 麦克风 / 定位这类权限一律不给
  try {
    win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  } catch (e) {}
  return win;
}

class ScreenManager {
  constructor(opts) {
    const o = opts || {};
    this.dir = path.resolve(o.dir || process.cwd());
    this.loadTimeout = Number.isFinite(o.loadTimeout) && o.loadTimeout > 0 ? o.loadTimeout : LOAD_TIMEOUT;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.createWindow = typeof o.createWindow === 'function' ? o.createWindow : defaultCreateWindow;
    this.sessions = new Map();
  }

  shotsDir(botId) {
    return path.join(this.dir, 'spaces', safeId(botId), 'screens');
  }

  _safeShotsDir(botId, create) {
    const target = this.shotsDir(botId);
    const parts = [this.dir, path.join(this.dir, 'spaces'), path.join(this.dir, 'spaces', botId), target];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let stat;
      try { stat = fs.lstatSync(part); } catch (e) {
        if (e.code !== 'ENOENT' || !create) throw e;
        fs.mkdirSync(part, { mode: 0o700 });
        stat = fs.lstatSync(part);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('截图目录不允许符号链接或非目录路径');
      if (i > 0 && create) fs.chmodSync(part, 0o700);
    }
    return target;
  }

  _secureWindow(win, state) {
    const wc = win.webContents;
    const denyNavigation = (event, legacyUrl) => {
      const url = event.url || legacyUrl;
      if (isWebUrl(url)) return;
      if (event.preventDefault) event.preventDefault();
      state.lastError = '只允许 http / https 网页导航';
      try { wc.stop(); } catch (_) {}
    };
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) wc.on(name, denyNavigation);
    if (wc.setWindowOpenHandler) wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    const session = wc.session;
    if (session) {
      if (session.setPermissionRequestHandler) session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
      if (session.setPermissionCheckHandler) session.setPermissionCheckHandler(() => false);
      if (session.setDevicePermissionHandler) session.setDevicePermissionHandler(() => false);
      const denyDownload = (event, item) => {
        if (event.preventDefault) event.preventDefault();
        if (item && item.cancel) item.cancel();
      };
      if (session.on) session.on('will-download', denyDownload);
      state.removeDownloadHandler = () => { if (session.removeListener) session.removeListener('will-download', denyDownload); };
    }
  }

  _ensure(botId) {
    if (!validBotId(botId)) return { error: '机器人 ID 无效' };
    const id = safeId(botId);
    let s = this.sessions.get(id);
    if (s) return s;
    let win;
    try {
      win = this.createWindow(id);
    } catch (e) {
      return { error: e.message || '虚拟屏幕启动失败' };
    }
    s = {
      botId: id,
      win,
      url: '',
      title: '',
      shots: 0,
      lastShot: '',
      lastAt: 0,
      lastError: '',
      lastFrame: null,
      loading: false
    };
    // 离屏渲染：留最后一帧兜底（capturePage 偶尔在首帧前返回空图）
    try {
      win.webContents.on('paint', (_e, _dirty, image) => {
        if (image && !image.isEmpty()) s.lastFrame = image;
      });
    } catch (e) {}
    try {
      win.webContents.on('page-title-updated', (_e, title) => { s.title = String(title || ''); });
      win.webContents.on('did-navigate', (_e, url) => { if (isWebUrl(url)) s.url = String(url || ''); });
    } catch (e) {}
    try { this._secureWindow(win, s); } catch (e) {
      try { win.destroy(); } catch (_) {}
      return { error: '虚拟屏幕安全策略初始化失败' };
    }
    this.sessions.set(id, s);
    this.log('screen 启动 ' + id);
    return s;
  }

  /** 开 / 换页面 */
  async navigate(botId, rawUrl) {
    const v = normalizeUrl(rawUrl);
    if (!v.ok) return { ok: false, message: v.message };

    const s = this._ensure(botId);
    if (s.error) return { ok: false, message: s.error };

    s.loading = true;
    s.lastError = '';
    const wc = s.win.webContents;
    let timer;
    try {
      await Promise.race([
        s.win.loadURL(v.url),
        new Promise((_r, reject) => { timer = setTimeout(() => {
          try { wc.stop(); } catch (_) {}
          reject(new Error('ERR_TIMED_OUT'));
        }, this.loadTimeout); })
      ]);
      const current = wc.getURL() || v.url;
      if (!isWebUrl(current)) { try { wc.stop(); } catch (_) {} throw new Error('不允许的导航协议'); }
      if (s.lastError) throw new Error(s.lastError);
      s.url = current;
      try { s.title = wc.getTitle() || ''; } catch (e) {}
      return { ok: true, url: s.url, title: s.title, viewport: VIEWPORT };
    } catch (e) {
      s.lastError = humanLoadError(e, v.url);
      return { ok: false, message: s.lastError, url: v.url };
    } finally {
      clearTimeout(timer);
      s.loading = false;
    }
  }

  _prune(dir) {
    try {
      const files = fs.readdirSync(dir).filter((f) => SHOT_PATTERN.test(f) && fs.lstatSync(path.join(dir, f)).isFile()).sort();
      const extra = files.length - MAX_SHOTS;
      for (let i = 0; i < extra; i++) {
        try { fs.unlinkSync(path.join(dir, files[i])); } catch (e) {}
      }
    } catch (e) {}
  }

  /** 截图：落盘 + 回传一张缩小的预览（界面直接显示） */
  async capture(botId) {
    if (!validBotId(botId)) return { ok: false, message: '机器人 ID 无效' };
    const s = this.sessions.get(safeId(botId));
    if (!s) return { ok: false, message: '虚拟屏幕还没启动' };

    let img = null;
    try {
      img = await s.win.webContents.capturePage();
    } catch (e) {}
    if ((!img || img.isEmpty()) && s.lastFrame) img = s.lastFrame;   // 首帧兜底
    if (!img || img.isEmpty()) return { ok: false, message: '截不到画面（页面可能还没渲染出来）' };

    const size = img.getSize();
    const at = Date.now();
    let shotPath = '';
    try {
      const dir = this._safeShotsDir(botId, true);
      shotPath = path.join(dir, shotName(at).replace(/\.png$/, '-' + crypto.randomBytes(6).toString('hex') + '.png'));
      fs.writeFileSync(shotPath, img.toPNG(), { flag: 'wx', mode: 0o600 });
      this._prune(dir);
    } catch (e) {
      return { ok: false, message: '截图存不下来：' + e.message };
    }

    let preview = img;
    if (size.width > PREVIEW_WIDTH) {
      preview = img.resize({ width: PREVIEW_WIDTH, quality: 'good' });
    }

    s.shots += 1;
    s.lastShot = shotPath;
    s.lastAt = at;
    try { s.url = s.win.webContents.getURL() || s.url; } catch (e) {}

    return {
      ok: true,
      path: shotPath,
      bytes: fs.existsSync(shotPath) ? fs.statSync(shotPath).size : 0,
      width: size.width,
      height: size.height,
      at,
      url: s.url,
      title: s.title,
      shots: s.shots,
      dataUrl: 'data:image/png;base64,' + preview.toPNG().toString('base64')
    };
  }

  /** 点 / 打字 / 按键 / 滚动 */
  async act(botId, rawAction) {
    if (!validBotId(botId)) return { ok: false, message: '机器人 ID 无效' };
    const s = this.sessions.get(safeId(botId));
    if (!s) return { ok: false, message: '虚拟屏幕还没启动' };
    const p = parseAction(rawAction);
    if (!p.ok) return { ok: false, message: p.message };

    const wc = s.win.webContents;
    const a = p.action;
    try {
      if (a.type === 'click') {
        wc.sendInputEvent({ type: 'mouseMove', x: a.x, y: a.y });
        wc.sendInputEvent({ type: 'mouseDown', x: a.x, y: a.y, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: a.x, y: a.y, button: 'left', clickCount: 1 });
      } else if (a.type === 'type') {
        wc.insertText(a.text);
      } else if (a.type === 'key') {
        wc.sendInputEvent({ type: 'keyDown', keyCode: a.key });
        if (a.key === 'Space') wc.sendInputEvent({ type: 'char', keyCode: ' ' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: a.key });
      } else if (a.type === 'scroll') {
        wc.sendInputEvent({ type: 'mouseWheel', x: 10, y: 10, deltaX: 0, deltaY: a.dy, canScroll: true });
      }
      return { ok: true, action: a };
    } catch (e) {
      return { ok: false, message: '操作没生效：' + (e.message || e) };
    }
  }

  status(botId) {
    if (!validBotId(botId)) return { ok: false, running: false, message: '机器人 ID 无效' };
    const s = this.sessions.get(safeId(botId));
    if (!s) return { ok: true, running: false, viewport: VIEWPORT };
    return {
      ok: true,
      running: true,
      url: s.url,
      title: s.title,
      shots: s.shots,
      lastShot: s.lastShot,
      lastAt: s.lastAt,
      lastError: s.lastError,
      loading: s.loading,
      viewport: VIEWPORT
    };
  }

  close(botId) {
    if (!validBotId(botId)) return { ok: false, closed: false, message: '机器人 ID 无效' };
    const id = safeId(botId);
    const s = this.sessions.get(id);
    if (!s) return { ok: true, closed: false };
    if (s.removeDownloadHandler) s.removeDownloadHandler();
    try { if (!s.win.isDestroyed()) s.win.destroy(); } catch (e) {}
    this.sessions.delete(id);
    this.log('screen 关闭 ' + id);
    return { ok: true, closed: true };
  }

  closeAll() {
    Array.from(this.sessions.keys()).forEach((id) => this.close(id));
  }

  /** 最近的截图（给界面做历史，也给"按需再读"用） */
  shots(botId, limit) {
    if (!validBotId(botId)) return [];
    try {
      const dir = this._safeShotsDir(botId, false);
      const files = fs.readdirSync(dir).filter((f) => SHOT_PATTERN.test(f)).sort().reverse();
      const count = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_SHOTS) : MAX_SHOTS;
      return files.map((f) => {
        const p = path.join(dir, f);
        const stat = fs.lstatSync(p);
        if (!stat.isFile() || stat.isSymbolicLink()) return null;
        return { name: f, path: p, bytes: stat.size };
      }).filter(Boolean).slice(0, count);
    } catch (e) { return []; }
  }
}

module.exports = {
  ScreenManager,
  normalizeUrl,
  shotName,
  parseAction,
  humanLoadError,
  safeId,
  VIEWPORT,
  PREVIEW_WIDTH,
  MAX_SHOTS,
  KEYS
};
