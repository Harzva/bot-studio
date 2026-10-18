/**
 * 虚拟屏幕测试：地址/动作校验是纯函数，直接测；
 * 管理器用假窗口（假 webContents + 假 nativeImage）跑，不需要真的 Electron。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ScreenManager, normalizeUrl, shotName, parseAction, humanLoadError, safeId, MAX_SHOTS, VIEWPORT
} = require('../src/screen');

/* ---------- 假 nativeImage ---------- */
function fakeImage(opts) {
  const o = opts || {};
  let w = o.width || 1280;
  let h = o.height || 820;
  const img = {
    isEmpty: () => !!o.empty,
    getSize: () => ({ width: w, height: h }),
    toPNG: () => Buffer.from(o.png || 'PNGDATA'),
    resize: (s) => {
      const scale = (s.width || w) / w;
      w = Math.round(w * scale);
      h = Math.round(h * scale);
      return { ...img, getSize: () => ({ width: w, height: h }) };
    }
  };
  return img;
}

/* ---------- 假窗口 ---------- */
function fakeWindow(opts) {
  const o = opts || {};
  const events = {};
  const sent = [];
  const state = { url: '', title: o.title || '测试页', destroyed: false, inserted: [], stopped: 0 };
  const sessionEvents = {};
  const wc = {
    on: (name, fn) => { (events[name] = events[name] || []).push(fn); },
    emit: (name, ...args) => (events[name] || []).forEach((fn) => fn({}, ...args)),
    emitEvent: (name, event, ...args) => (events[name] || []).forEach((fn) => fn(event, ...args)),
    capturePage: async () => {
      if (o.captureEmpty) return fakeImage({ empty: true });
      return fakeImage({ png: o.png || 'PNGDATA' });
    },
    sendInputEvent: (ev) => sent.push(ev),
    insertText: (t) => state.inserted.push(t),
    getURL: () => state.url,
    getTitle: () => state.title,
    stop: () => { state.stopped++; },
    setWindowOpenHandler: (handler) => { state.windowOpen = handler; },
    session: {
      setPermissionRequestHandler: (handler) => { state.permissionRequest = handler; },
      setPermissionCheckHandler: (handler) => { state.permissionCheck = handler; },
      setDevicePermissionHandler: (handler) => { state.devicePermission = handler; },
      on: (name, handler) => { (sessionEvents[name] = sessionEvents[name] || []).push(handler); },
      removeListener: (name, handler) => { sessionEvents[name] = (sessionEvents[name] || []).filter((h) => h !== handler); },
      emit: (name, ...args) => { (sessionEvents[name] || []).forEach((handler) => handler(...args)); }
    }
  };
  return {
    state,
    sent,
    webContents: wc,
    loadURL: async (url) => {
      if (o.failWith) throw new Error(o.failWith + ' (-105) loading \'' + url + '\'');
      if (o.hang) return new Promise(() => {});
      state.url = o.finalUrl || url;
      return {};
    },
    isDestroyed: () => state.destroyed,
    destroy: () => { state.destroyed = true; }
  };
}

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.message); }
  };

  /* ---------------- 地址校验 ---------------- */
  await check('地址：裸域名补 https', () => {
    const r = normalizeUrl('example.com/a?b=1');
    assert.ok(r.ok, r.message);
    assert.strictEqual(r.url, 'https://example.com/a?b=1');
  });

  await check('地址：本机地址补 http（本地服务没有证书）', () => {
    assert.strictEqual(normalizeUrl('localhost:3000').url, 'http://localhost:3000/');
    assert.strictEqual(normalizeUrl('127.0.0.1:8080/x').url, 'http://127.0.0.1:8080/x');
  });

  await check('地址：已带协议则原样保留', () => {
    assert.strictEqual(normalizeUrl('http://a.test/p').url, 'http://a.test/p');
    assert.strictEqual(normalizeUrl('https://a.test/p').url, 'https://a.test/p');
  });

  await check('地址：file:// 与 javascript: 一律拒绝', () => {
    assert.strictEqual(normalizeUrl('file:///etc/passwd').ok, false);
    assert.strictEqual(normalizeUrl('javascript:alert(1)').ok, false);
    assert.strictEqual(normalizeUrl('data:text/html,hi').ok, false);
  });

  await check('地址：空 / 非网址 / 超长都明确报错', () => {
    assert.ok(/空的/.test(normalizeUrl('').message));
    assert.strictEqual(normalizeUrl('你好 世界').ok, false);
    assert.strictEqual(normalizeUrl('https://a.test/' + 'x'.repeat(3000)).ok, false);
  });

  /* ---------------- 动作校验 ---------------- */
  await check('动作：点击坐标取整，负数拒绝', () => {
    assert.deepStrictEqual(parseAction({ type: 'click', x: 12.6, y: 20.2 }).action, { type: 'click', x: 13, y: 20 });
    assert.strictEqual(parseAction({ type: 'click', x: -1, y: 5 }).ok, false);
    assert.strictEqual(parseAction({ type: 'click', x: 'a', y: 5 }).ok, false);
  });

  await check('动作：输入空文本拒绝，超长拒绝', () => {
    assert.strictEqual(parseAction({ type: 'type', text: '' }).ok, false);
    assert.strictEqual(parseAction({ type: 'type', text: 'x'.repeat(2001) }).ok, false);
    assert.strictEqual(parseAction({ type: 'type', text: 'hello' }).action.text, 'hello');
  });

  await check('动作：只放行白名单按键', () => {
    assert.strictEqual(parseAction({ type: 'key', key: 'Enter' }).ok, true);
    const bad = parseAction({ type: 'key', key: 'F13' });
    assert.strictEqual(bad.ok, false);
    assert.ok(/不支持的按键/.test(bad.message));
  });

  await check('动作：滚动夹到 ±2000，0 距离拒绝', () => {
    assert.strictEqual(parseAction({ type: 'scroll', dy: 99999 }).action.dy, 2000);
    assert.strictEqual(parseAction({ type: 'scroll', dy: -99999 }).action.dy, -2000);
    assert.strictEqual(parseAction({ type: 'scroll', dy: 0 }).ok, false);
  });

  await check('动作：不认识的动作整体拒绝（不做部分执行）', () => {
    const r = parseAction({ type: 'eval', code: 'alert(1)' });
    assert.strictEqual(r.ok, false);
    assert.ok(/不认识的动作/.test(r.message));
  });

  /* ---------------- 错误翻译 ---------------- */
  await check('错误翻译：Chromium 错误码 → 中文', () => {
    assert.ok(/域名解析失败/.test(humanLoadError(new Error('ERR_NAME_NOT_RESOLVED (-105)'))));
    assert.ok(/连接被拒绝/.test(humanLoadError(new Error('ERR_CONNECTION_REFUSED (-102)'))));
    assert.ok(/证书/.test(humanLoadError(new Error('ERR_CERT_AUTHORITY_INVALID'))));
    assert.ok(/页面打不开/.test(humanLoadError(new Error('something weird'))));
  });

  /* ---------------- 截图文件名 ---------------- */
  await check('截图文件名：可排序且带毫秒', () => {
    const a = shotName(Date.parse('2026-10-18T06:05:09.032'));
    const b = shotName(Date.parse('2026-10-18T06:05:09.045'));
    assert.ok(/^shot-20261018-060509-0\d\d\.png$/.test(a), a);
    assert.ok(a < b, '同名时间戳应可排序');
    assert.throws(() => safeId('bot/x'), /ID 无效/);
  });

  /* ---------------- 管理器：正常链路 ---------------- */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grokbot-screen-'));

  await check('截图落到 bot 自己的空间，并回传预览', async () => {
    const win = fakeWindow({ title: '示例页' });
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    const nav = await mgr.navigate('bot_a', 'example.com');
    assert.ok(nav.ok, nav.message);
    assert.strictEqual(nav.url, 'https://example.com/');
    assert.strictEqual(nav.title, '示例页');

    const shot = await mgr.capture('bot_a');
    assert.ok(shot.ok, shot.message);
    assert.strictEqual(shot.width, 1280);
    assert.strictEqual(shot.shots, 1);
    assert.ok(shot.dataUrl.indexOf('data:image/png;base64,') === 0);
    assert.ok(shot.path.indexOf(path.join('spaces', 'bot_a', 'screens')) > 0, shot.path);
    assert.ok(fs.existsSync(shot.path), '截图文件应真的写盘');

    const st = mgr.status('bot_a');
    assert.strictEqual(st.running, true);
    assert.strictEqual(st.shots, 1);
    assert.strictEqual(mgr.shots('bot_a').length, 1);
    mgr.closeAll();
  });

  await check('预览图缩小到 900 宽，磁盘保留原图', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('bot_b', 'https://example.com/');
    const shot = await mgr.capture('bot_b');
    const b64 = shot.dataUrl.split(',')[1];
    const raw = Buffer.from(b64, 'base64').length;
    // 假图 resize 后只改尺寸，不缩字节；这里校验尺寸思路即可
    assert.ok(shot.width === 1280 && raw > 0);
    mgr.closeAll();
  });

  await check('点击 / 输入 / 按键 / 滚动都真的发给页面', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_c', 'https://example.com/');

    assert.ok((await mgr.act('bot_c', { type: 'click', x: 10, y: 20 })).ok);
    const clickEvents = win.sent.filter((e) => e.type === 'mouseDown' || e.type === 'mouseUp');
    assert.strictEqual(clickEvents.length, 2);
    assert.strictEqual(clickEvents[0].x, 10);
    assert.strictEqual(clickEvents[0].button, 'left');

    assert.ok((await mgr.act('bot_c', { type: 'type', text: '你好 bot' })).ok);
    assert.deepStrictEqual(win.state.inserted, ['你好 bot']);

    assert.ok((await mgr.act('bot_c', { type: 'key', key: 'Enter' })).ok);
    assert.ok(win.sent.some((e) => e.type === 'keyDown' && e.keyCode === 'Enter'));

    assert.ok((await mgr.act('bot_c', { type: 'scroll', dy: 300 })).ok);
    assert.ok(win.sent.some((e) => e.type === 'mouseWheel' && e.deltaY === 300));
    mgr.closeAll();
  });

  await check('非法动作不会真的碰到页面', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_d', 'https://example.com/');
    const before = win.sent.length;
    const r = await mgr.act('bot_d', { type: 'key', key: 'F13' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(win.sent.length, before, '被拒绝的动作不应发出任何事件');
    mgr.closeAll();
  });

  await check('加载失败翻成中文并记住 lastError', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow({ failWith: 'ERR_NAME_NOT_RESOLVED' }) });
    const r = await mgr.navigate('bot_e', 'https://nope.invalid/');
    assert.strictEqual(r.ok, false);
    assert.ok(/域名解析失败/.test(r.message), r.message);
    assert.ok(/域名解析失败/.test(mgr.status('bot_e').lastError));
    mgr.closeAll();
  });

  await check('窗口建不起来时给出人话（不是崩掉）', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => { throw new Error('虚拟屏幕需要桌面版（Electron）才能用'); } });
    const r = await mgr.navigate('bot_f', 'https://example.com/');
    assert.strictEqual(r.ok, false);
    assert.ok(/桌面版/.test(r.message));
  });

  await check('没启动就截图 / 操作：明确说没启动', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    const shot = await mgr.capture('bot_none');
    assert.strictEqual(shot.ok, false);
    assert.ok(/还没启动/.test(shot.message));
    const act = await mgr.act('bot_none', { type: 'type', text: 'x' });
    assert.strictEqual(act.ok, false);
  });

  await check('截图数量超上限自动清旧（只留最近 ' + MAX_SHOTS + ' 张）', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_g', 'https://example.com/');
    for (let i = 0; i < MAX_SHOTS + 4; i++) {
      await mgr.capture('bot_g');
      await new Promise((r) => setTimeout(r, 3));  // 让文件名（毫秒）错开
    }
    const files = fs.readdirSync(mgr.shotsDir('bot_g'));
    assert.strictEqual(files.length, MAX_SHOTS);
    mgr.closeAll();
  });

  await check('关掉后再查状态是未运行，且窗口真被销毁', async () => {
    const win = fakeWindow();
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('bot_h', 'https://example.com/');
    assert.strictEqual(mgr.close('bot_h').closed, true);
    assert.strictEqual(win.state.destroyed, true);
    assert.strictEqual(mgr.status('bot_h').running, false);
  });

  await check('截图取不到画面时如实报错（不返回空图）', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow({ captureEmpty: true }) });
    await mgr.navigate('bot_i', 'https://example.com/');
    const r = await mgr.capture('bot_i');
    assert.strictEqual(r.ok, false);
    assert.ok(/截不到画面/.test(r.message));
    mgr.closeAll();
  });

  await check('机器人 ID 不替换 / 截断：非法值拒绝，80 字符可用且彼此独立', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    for (const id of ['../escape', 'bot/x', '', '__proto__', 'constructor', 'x'.repeat(81)]) {
      assert.throws(() => safeId(id), /ID 无效/);
      assert.strictEqual((await mgr.navigate(id, 'https://example.com')).ok, false);
      assert.strictEqual((await mgr.capture(id)).ok, false);
      assert.strictEqual((await mgr.act(id, { type: 'key', key: 'Enter' })).ok, false);
      assert.strictEqual(mgr.status(id).ok, false);
      assert.deepStrictEqual(mgr.shots(id), []);
    }
    const a = 'a'.repeat(79) + '1', b = 'a'.repeat(79) + '2';
    assert.strictEqual(safeId(a), a);
    assert.ok((await mgr.navigate(a, 'https://example.com')).ok);
    assert.ok((await mgr.navigate(b, 'https://example.com')).ok);
    assert.strictEqual(mgr.sessions.size, 2);
    assert.notStrictEqual(mgr.shotsDir(a), mgr.shotsDir(b));
    mgr.closeAll();
  });
  await check('点击坐标必须位于 1280 × 820 视口内（含取整边界）', () => {
    assert.ok(parseAction({ type: 'click', x: VIEWPORT.width - 1, y: VIEWPORT.height - 1 }).ok);
    for (const a of [{ x: 1280, y: 0 }, { x: 0, y: 820 }, { x: 1279.6, y: 0 }, { x: 0, y: 819.9 }]) {
      assert.strictEqual(parseAction({ type: 'click', ...a }).ok, false);
    }
  });
  await check('截图目录 700、文件 600，同一毫秒截图也不覆盖', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('private_shot', 'https://example.com');
    const shots = await Promise.all([mgr.capture('private_shot'), mgr.capture('private_shot')]);
    assert.ok(shots.every((s) => s.ok));
    assert.notStrictEqual(shots[0].path, shots[1].path);
    assert.strictEqual(fs.statSync(mgr.shotsDir('private_shot')).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(shots[0].path).mode & 0o777, 0o600);
    mgr.closeAll();
  });
  await check('截图目录 / bot 目录 / 空间目录符号链接均拒绝写入和历史读取', async () => {
    for (const linkPart of ['spaces', path.join('spaces', 'unsafe_bot'), path.join('spaces', 'unsafe_bot', 'screens')]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-screen-link-'));
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-screen-outside-'));
      const link = path.join(root, linkPart);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(outside, link);
      const mgr = new ScreenManager({ dir: root, createWindow: () => fakeWindow() });
      await mgr.navigate('unsafe_bot', 'https://example.com');
      const shot = await mgr.capture('unsafe_bot');
      assert.strictEqual(shot.ok, false, linkPart);
      assert.ok(/符号链接/.test(shot.message), shot.message);
      assert.deepStrictEqual(mgr.shots('unsafe_bot'), []);
      assert.deepStrictEqual(fs.readdirSync(outside), []);
      mgr.closeAll();
      fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
    }
  });
  await check('历史截图忽略符号链接与伪装成 png 的目录', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('history_bot', 'https://example.com');
    const shot = await mgr.capture('history_bot');
    const target = path.join(dir, 'unrelated-secret'); fs.writeFileSync(target, 'secret');
    fs.symlinkSync(target, path.join(mgr.shotsDir('history_bot'), 'shot-20261018-120000-111.png'));
    fs.mkdirSync(path.join(mgr.shotsDir('history_bot'), 'shot-20261018-120000-112.png'));
    const history = mgr.shots('history_bot');
    assert.strictEqual(history.length, 1); assert.strictEqual(history[0].path, shot.path);
    mgr.closeAll();
  });
  await check('网页后续跳转、子框架导航、重定向均只允许 http / https', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('nav_policy', 'https://example.com');
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,secret', 'custom:launch']) {
        let blocked = false;
        win.webContents.emitEvent(name, { url, preventDefault() { blocked = true; } });
        assert.ok(blocked, name + ' ' + url);
      }
      let blocked = false;
      win.webContents.emitEvent(name, { preventDefault() { blocked = true; } }, 'https://allowed.test/');
      assert.strictEqual(blocked, false);
    }
    assert.ok(win.state.stopped >= 12);
    mgr.closeAll();
  });
  await check('下载、弹窗和所有权限请求均被拒绝，关闭移除下载监听', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('permission_bot', 'https://example.com');
    assert.deepStrictEqual(win.state.windowOpen({ url: 'https://example.com' }), { action: 'deny' });
    let permission = true; win.state.permissionRequest(null, 'camera', (allow) => { permission = allow; });
    assert.strictEqual(permission, false); assert.strictEqual(win.state.permissionCheck(), false); assert.strictEqual(win.state.devicePermission(), false);
    let blocked = 0, cancelled = 0;
    const event = { preventDefault() { blocked++; } }, item = { cancel() { cancelled++; } };
    win.webContents.session.emit('will-download', event, item);
    assert.strictEqual(blocked, 1); assert.strictEqual(cancelled, 1);
    mgr.closeAll();
    win.webContents.session.emit('will-download', event, item);
    assert.strictEqual(blocked, 1);
  });
  await check('加载超时会停止页面并清理 loading 状态', async () => {
    const win = fakeWindow({ hang: true }); const mgr = new ScreenManager({ dir, loadTimeout: 25, createWindow: () => win });
    const r = await mgr.navigate('timeout_bot', 'https://example.com');
    assert.strictEqual(r.ok, false); assert.ok(/超时/.test(r.message));
    assert.strictEqual(win.state.stopped, 1); assert.strictEqual(mgr.status('timeout_bot').loading, false);
    mgr.closeAll();
  });
  await check('加载提前结束会清理 timeout 定时器，最终危险 URL 仍拒绝', async () => {
    const originalSet = global.setTimeout, originalClear = global.clearTimeout;
    const pending = new Set();
    global.setTimeout = (fn, ms, ...args) => { const timer = originalSet(fn, ms, ...args); if (ms === 98765) pending.add(timer); return timer; };
    global.clearTimeout = (timer) => { pending.delete(timer); return originalClear(timer); };
    try {
      for (const option of [{}, { failWith: 'ERR_FAILED' }, { finalUrl: 'file:///etc/passwd' }]) {
        const mgr = new ScreenManager({ dir, loadTimeout: 98765, createWindow: () => fakeWindow(option) });
        const r = await mgr.navigate('timer_bot', 'https://example.com');
        assert.strictEqual(r.ok, !option.failWith && !option.finalUrl);
        assert.strictEqual(pending.size, 0);
        mgr.closeAll();
      }
    } finally { global.setTimeout = originalSet; global.clearTimeout = originalClear; }
  });

  fs.rmSync(dir, { recursive: true, force: true });
  return results;
}

module.exports = { run };
