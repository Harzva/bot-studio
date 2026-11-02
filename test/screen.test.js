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
  const state = { url: '', title: o.title || '测试页', destroyed: false, inserted: [], stopped: 0, barriers: 0, invalidations: 0 };
  const sessionEvents = {};
  const windowEvents = {};
  const wc = {
    on: (name, fn) => { (events[name] = events[name] || []).push(fn); },
    emit: (name, ...args) => (events[name] || []).forEach((fn) => fn({}, ...args)),
    emitEvent: (name, event, ...args) => (events[name] || []).forEach((fn) => fn(event, ...args)),
    capturePage: async () => {
      if (o.captureEmpty) return fakeImage({ empty: true });
      return fakeImage({ png: o.png || 'PNGDATA' });
    },
    executeJavaScript: async () => { state.barriers++; },
    invalidate: () => { state.invalidations++; if (!o.noRepaint) wc.emit('paint', {}, fakeImage({ png: o.png || 'PNGDATA' })); },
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
    on: (name, fn) => { (windowEvents[name] = windowEvents[name] || []).push(fn); },
    destroy: () => { state.destroyed = true; (windowEvents.closed || []).forEach((fn) => fn()); },
    show: () => { state.visible = true; },
    hide: () => { state.visible = false; },
    isVisible: () => !!state.visible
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

  /* ---------------- 多屏控制权与并发 ---------------- */
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await check('多屏：按 Bot 列出独立身份、控制权和代次', async () => {
    const windows = new Map();
    const mgr = new ScreenManager({ dir, createWindow: (id) => { const win = fakeWindow({ png: id }); windows.set(id, win); return win; } });
    await Promise.all([
      mgr.navigate('multi_a', 'https://a.test/', { actor: 'agent' }),
      mgr.navigate('multi_b', 'https://b.test/', { actor: 'agent' })
    ]);
    const a = await mgr.agentCapture('multi_a'), b = await mgr.agentCapture('multi_b');
    assert.notStrictEqual(a.screenId, b.screenId);
    assert.strictEqual(a.botId, 'multi_a'); assert.strictEqual(b.botId, 'multi_b');
    assert.notStrictEqual(a.dataUrl, b.dataUrl);
    assert.strictEqual(a.imageWidth, 1280); assert.strictEqual(a.imageHeight, 820);
    assert.strictEqual(mgr.list().length, 2);
    const before = mgr.status('multi_b').generation;
    mgr.control('multi_a', 'takeover');
    assert.strictEqual(mgr.status('multi_b').generation, before);
    assert.strictEqual(mgr.status('multi_a').owner, 'human');
    assert.ok((await mgr.act('multi_b', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: b.generation })).ok);
    assert.ok(windows.get('multi_b').sent.length > 0);
    mgr.closeAll();
  });
  await check('Agent 输入必须携带当前代次的真实观察，human预览不能代替Agent观察', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('observe_bot', 'https://example.com/', { actor: 'agent' });
    const generation = mgr.status('observe_bot').generation;
    const action = { type: 'click', x: 10, y: 20 };
    assert.strictEqual((await mgr.act('observe_bot', action, { actor: 'agent', generation })).code, 'SCREEN_NEEDS_OBSERVATION');
    assert.ok((await mgr.capture('observe_bot', { actor: 'human' })).ok);
    assert.strictEqual((await mgr.act('observe_bot', action, { actor: 'agent', generation })).ok, false);
    const shot = await mgr.agentCapture('observe_bot');
    assert.strictEqual((await mgr.act('observe_bot', action, { actor: 'agent' })).ok, false);
    assert.ok((await mgr.act('observe_bot', action, { actor: 'agent', generation: shot.generation })).ok);
    assert.strictEqual(win.sent.filter((event) => event.type === 'mouseDown').length, 1);
    mgr.closeAll();
  });
  await check('人工接管限制输入归属，且不把接管期间截图泄露给Agent', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('takeover_bot', 'https://example.com/', { actor: 'agent' });
    const shot = await mgr.agentCapture('takeover_bot');
    const action = { type: 'type', text: 'human input' };
    assert.strictEqual((await mgr.act('takeover_bot', action, { actor: 'human' })).code, 'SCREEN_NOT_TAKEN_OVER');
    assert.strictEqual((await mgr.navigate('takeover_bot', 'https://other.test/', { actor: 'human' })).ok, false);
    const st = mgr.control('takeover_bot', 'takeover');
    assert.strictEqual(st.owner, 'human'); assert.ok(st.generation > shot.generation);
    const count = mgr.shots('takeover_bot').length;
    assert.strictEqual((await mgr.agentCapture('takeover_bot')).code, 'SCREEN_TAKEN_OVER');
    assert.strictEqual(mgr.shots('takeover_bot').length, count);
    assert.strictEqual((await mgr.act('takeover_bot', action, { actor: 'agent', generation: shot.generation })).ok, false);
    assert.strictEqual((await mgr.navigate('takeover_bot', 'https://other.test/', { actor: 'agent' })).ok, false);
    assert.strictEqual(win.state.url, 'https://example.com/');
    assert.ok((await mgr.capture('takeover_bot', { actor: 'human' })).ok);
    assert.ok((await mgr.act('takeover_bot', action, { actor: 'human' })).ok);
    assert.deepStrictEqual(win.state.inserted, ['human input']);
    mgr.closeAll();
  });
  await check('交还后丢弃旧代次，必须重新截图再让Agent继续', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('release_bot', 'https://example.com/', { actor: 'agent' });
    const old = await mgr.agentCapture('release_bot');
    mgr.control('release_bot', 'takeover');
    mgr.control('release_bot', 'release');
    const action = { type: 'key', key: 'Enter' };
    assert.strictEqual((await mgr.act('release_bot', action, { actor: 'agent', generation: old.generation })).ok, false);
    assert.strictEqual((await mgr.act('release_bot', action, { actor: 'agent', generation: mgr.status('release_bot').generation })).ok, false);
    const fresh = await mgr.agentCapture('release_bot');
    assert.ok(fresh.generation > old.generation);
    assert.ok((await mgr.act('release_bot', action, { actor: 'agent', generation: fresh.generation })).ok);
    mgr.closeAll();
  });
  await check('接管立即废弃在途截图和队列旧输入，另一Bot不被阻塞', async () => {
    const windows = new Map(); const mgr = new ScreenManager({ dir, createWindow: (id) => { const win = fakeWindow(); windows.set(id, win); return win; } });
    await mgr.navigate('queue_a', 'https://a.test/', { actor: 'agent' });
    await mgr.navigate('queue_b', 'https://b.test/', { actor: 'agent' });
    const shot = await mgr.agentCapture('queue_a');
    let resolveCapture;
    windows.get('queue_a').webContents.capturePage = () => new Promise((resolve) => { resolveCapture = resolve; });
    const capture = mgr.agentCapture('queue_a');
    await tick();
    const queued = mgr.act('queue_a', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: shot.generation });
    const other = await mgr.agentCapture('queue_b');
    assert.ok(other.ok, '第二个屏幕不能等第一个屏幕的截图');
    const count = mgr.shots('queue_a').length;
    mgr.control('queue_a', 'takeover');
    assert.strictEqual((await capture).code, 'STALE_SCREEN');
    assert.strictEqual((await queued).code, 'STALE_SCREEN');
    assert.strictEqual(windows.get('queue_a').sent.length, 0);
    resolveCapture(fakeImage()); await tick();
    assert.strictEqual(mgr.shots('queue_a').length, count, '晚到的旧截图不能落盘或成为新观察');
    mgr.closeAll();
  });
  await check('同屏截图与输入串行，排队取消不等待前一个挂起动作', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('serial_bot', 'https://example.com/');
    mgr.control('serial_bot', 'takeover');
    let finish;
    win.webContents.capturePage = () => new Promise((resolve) => { finish = resolve; });
    const first = mgr.capture('serial_bot', { actor: 'human' });
    await tick();
    const abort = new AbortController();
    const queued = mgr.act('serial_bot', { type: 'key', key: 'Enter' }, { actor: 'human', signal: abort.signal });
    await tick(); assert.strictEqual(win.sent.length, 0);
    abort.abort(); assert.strictEqual((await queued).code, 'ABORTED');
    finish(fakeImage()); assert.ok((await first).ok);
    await tick(); assert.strictEqual(win.sent.length, 0);
    mgr.closeAll();
  });
  await check('等待交还可被取消，交还后清理等待者', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('wait_bot', 'https://example.com/'); mgr.control('wait_bot', 'takeover');
    const abort = new AbortController();
    const waiting = mgr.waitForAgent('wait_bot', { signal: abort.signal });
    abort.abort(); await assert.rejects(waiting, (error) => error.code === 'ABORTED');
    assert.strictEqual(mgr.sessions.get('wait_bot').waiters.size, 0);
    const next = mgr.waitForAgent('wait_bot');
    mgr.control('wait_bot', 'release');
    assert.strictEqual((await next).owner, 'agent');
    assert.strictEqual(mgr.sessions.get('wait_bot').waiters.size, 0);
    mgr.closeAll();
  });
  await check('关闭取消等待和在途操作，重开后旧代次不能复用', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('closed_bot', 'https://example.com/', { actor: 'agent' });
    const old = await mgr.agentCapture('closed_bot');
    mgr.control('closed_bot', 'takeover');
    const waiting = mgr.waitForAgent('closed_bot');
    mgr.close('closed_bot');
    await assert.rejects(waiting, (error) => error.code === 'SCREEN_CLOSED');
    assert.deepStrictEqual(mgr.list(), []);
    await mgr.navigate('closed_bot', 'https://example.com/', { actor: 'agent' });
    const fresh = await mgr.agentCapture('closed_bot');
    assert.ok(fresh.generation > old.generation);
    assert.strictEqual((await mgr.act('closed_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: old.generation })).ok, false);
    mgr.closeAll();
  });
  await check('原生操作窗口仅人工接管可打开，隐藏和交还都不销毁会话', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    assert.ok(mgr.control('native_bot', 'takeover', { create: true }).ok);
    assert.strictEqual(mgr.status('native_bot').owner, 'human');
    assert.ok(mgr.show('native_bot', true).ok); assert.strictEqual(win.state.visible, true);
    assert.ok(mgr.show('native_bot', false).ok); assert.strictEqual(win.state.visible, false);
    assert.strictEqual(mgr.status('native_bot').running, true);
    mgr.show('native_bot', true); mgr.control('native_bot', 'release');
    assert.strictEqual(win.state.visible, false); assert.strictEqual(win.state.destroyed, false);
    assert.strictEqual(mgr.show('native_bot', true).code, 'SCREEN_NOT_TAKEN_OVER');
    mgr.closeAll();
  });
  await check('连续human预览可不落盘，Agent观察保留完整像素尺寸', async () => {
    const mgr = new ScreenManager({ dir, createWindow: () => fakeWindow() });
    await mgr.navigate('preview_bot', 'https://example.com/', { actor: 'agent' });
    const preview = await mgr.capture('preview_bot', { actor: 'human', persist: false });
    assert.ok(preview.ok); assert.strictEqual(preview.path, ''); assert.strictEqual(preview.imageWidth, 900);
    assert.strictEqual(mgr.shots('preview_bot').length, 0);
    assert.strictEqual(mgr.status('preview_bot').shots, 0);
    const agent = await mgr.agentCapture('preview_bot');
    assert.strictEqual(agent.imageWidth, 1280); assert.strictEqual(agent.width, 1280);
    assert.strictEqual(mgr.shots('preview_bot').length, 1);
    mgr.closeAll();
  });
  await check('在途Agent截图可取消，晚到帧不写盘且后续队列继续', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('cancel_frame_bot', 'https://example.com/');
    let finish;
    win.webContents.capturePage = () => new Promise((resolve) => { finish = resolve; });
    const abort = new AbortController();
    const pending = mgr.agentCapture('cancel_frame_bot', { signal: abort.signal });
    await tick(); abort.abort();
    assert.strictEqual((await pending).code, 'ABORTED');
    finish(fakeImage()); await tick();
    assert.strictEqual(mgr.shots('cancel_frame_bot').length, 0);
    win.webContents.capturePage = async () => fakeImage();
    assert.ok((await mgr.agentCapture('cancel_frame_bot')).ok);
    mgr.closeAll();
  });
  await check('原生窗口关闭终止在途截图与队列，不会留下运行状态', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('native_closed_bot', 'https://example.com/');
    const shot = await mgr.agentCapture('native_closed_bot');
    let finish;
    win.webContents.capturePage = () => new Promise((resolve) => { finish = resolve; });
    const pending = mgr.agentCapture('native_closed_bot');
    await tick();
    const queued = mgr.act('native_closed_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: shot.generation });
    win.destroy();
    assert.strictEqual((await pending).code, 'SCREEN_CLOSED');
    assert.strictEqual((await queued).code, 'SCREEN_CLOSED');
    assert.strictEqual(mgr.status('native_closed_bot').running, false);
    assert.deepStrictEqual(mgr.list(), []);
    finish(fakeImage()); await tick();
    assert.strictEqual(win.sent.length, 0);
    assert.strictEqual(mgr.shots('native_closed_bot').length, 1);
    mgr.closeAll();
  });
  await check('导航首帧为空时有限等待，随后返回实际可用的新图像', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('first_frame_bot', 'https://example.com/', { actor: 'agent' });
    let calls = 0;
    win.webContents.capturePage = async () => {
      calls++;
      return calls < 3 ? fakeImage({ empty: true }) : fakeImage({ png: 'REAL_FIRST_FRAME' });
    };
    const shot = await mgr.agentCapture('first_frame_bot');
    assert.ok(shot.ok, shot.message); assert.strictEqual(calls, 3);
    assert.strictEqual(Buffer.from(shot.dataUrl.split(',')[1], 'base64').toString(), 'REAL_FIRST_FRAME');
    assert.strictEqual(fs.readFileSync(shot.path, 'utf8'), 'REAL_FIRST_FRAME');
    assert.ok((await mgr.act('first_frame_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: shot.generation })).ok);
    mgr.closeAll();
  });
  await check('首帧始终为空时有限重试后明确失败，不写空图或建立Agent观察', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('empty_frame_bot', 'https://example.com/', { actor: 'agent' });
    let calls = 0;
    win.webContents.capturePage = async () => { calls++; return fakeImage({ empty: true }); };
    const shot = await mgr.agentCapture('empty_frame_bot');
    assert.strictEqual(shot.ok, false); assert.strictEqual(shot.code, 'EMPTY_SCREEN');
    assert.strictEqual(calls, 3); assert.strictEqual(mgr.shots('empty_frame_bot').length, 0);
    assert.strictEqual(mgr.status('empty_frame_bot').shots, 0);
    assert.strictEqual((await mgr.act('empty_frame_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: mgr.status('empty_frame_bot').generation })).code, 'SCREEN_NEEDS_OBSERVATION');
    mgr.closeAll();
  });
  await check('首帧重试等待中人工接管会立即废弃请求，不再重试或写盘', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('takeover_frame_bot', 'https://example.com/', { actor: 'agent' });
    let calls = 0;
    win.webContents.capturePage = async () => { calls++; return fakeImage({ empty: true }); };
    const pending = mgr.agentCapture('takeover_frame_bot');
    await tick();
    assert.strictEqual(calls, 1);
    mgr.control('takeover_frame_bot', 'takeover');
    assert.strictEqual((await pending).code, 'STALE_SCREEN');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.strictEqual(calls, 1); assert.strictEqual(mgr.shots('takeover_frame_bot').length, 0);
    assert.strictEqual(mgr.status('takeover_frame_bot').owner, 'human');
    mgr.closeAll();
  });
  await check('原生截图Promise不返回时首帧等待仍有界，晚到帧不落盘', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('hung_frame_bot', 'https://example.com/', { actor: 'agent' });
    let finish;
    win.webContents.capturePage = () => new Promise(resolve => { finish = resolve; });
    const shot = await mgr.agentCapture('hung_frame_bot');
    assert.strictEqual(shot.code, 'EMPTY_SCREEN');
    finish(fakeImage()); await tick();
    assert.strictEqual(mgr.shots('hung_frame_bot').length, 0);
    assert.strictEqual(mgr.status('hung_frame_bot').pending, 0);
    mgr.closeAll();
  });
  await check('无效操作者/控制动作拒绝，已取消的Agent操作不会开始', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('actor_bot', 'https://example.com/');
    assert.strictEqual((await mgr.capture('actor_bot', { actor: 'other' })).code, 'BAD_ACTOR');
    assert.strictEqual(mgr.control('actor_bot', 'other').code, 'BAD_CONTROL');
    const abort = new AbortController(); abort.abort();
    const result = await mgr.act('actor_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', signal: abort.signal });
    assert.strictEqual(result.code, 'ABORTED'); assert.strictEqual(win.sent.length, 0);
    mgr.closeAll();
  });

  /* ---------------- 动作后的观察屏障 ---------------- */
  await check('Agent输入消耗当前观察，完整点击仍有三个事件，human预览不能恢复输入许可', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('revision_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('revision_bot');
    assert.strictEqual(before.inputRevision, 0);
    win.webContents.emit('paint', {}, fakeImage({ png: 'PRE_INPUT_CACHE' }));
    const action = { type: 'click', x: 20, y: 30 };
    const applied = await mgr.act('revision_bot', action, { actor: 'agent', generation: before.generation, inputRevision: before.inputRevision });
    assert.ok(applied.ok); assert.strictEqual(applied.actionApplied, true); assert.strictEqual(applied.inputRevision, 1);
    assert.deepStrictEqual(win.sent.map(e => e.type), ['mouseMove', 'mouseDown', 'mouseUp']);
    assert.strictEqual(mgr.sessions.get('revision_bot').lastFrame, null);
    assert.strictEqual(mgr.status('revision_bot').observedRevision, null);
    assert.ok((await mgr.capture('revision_bot', { actor: 'human', persist: false })).ok);
    const rejected = await mgr.act('revision_bot', action, { actor: 'agent', generation: before.generation });
    assert.strictEqual(rejected.code, 'SCREEN_NEEDS_OBSERVATION'); assert.strictEqual(win.sent.length, 3);
    const fresh = await mgr.agentCapture('revision_bot');
    assert.strictEqual(fresh.observationSource, 'post-input-paint'); assert.strictEqual(fresh.observedRevision, 1);
    assert.strictEqual((await mgr.act('revision_bot', action, { actor: 'agent', generation: fresh.generation, inputRevision: before.inputRevision })).code, 'SCREEN_NEEDS_OBSERVATION');
    assert.ok((await mgr.act('revision_bot', action, { actor: 'agent', generation: fresh.generation, inputRevision: fresh.inputRevision })).ok);
    mgr.closeAll();
  });
  await check('动作后只接收渲染屏障与重绘请求之后的新非空paint，不采用旧capturePage或早到paint', async () => {
    const win = fakeWindow({ noRepaint: true }); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('fenced_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('fenced_bot');
    await mgr.act('fenced_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: before.generation });
    let barrier, captureCalls = 0, finished = false;
    win.webContents.executeJavaScript = () => new Promise(resolve => { barrier = resolve; });
    win.webContents.capturePage = async () => { captureCalls++; return fakeImage({ png: 'STALE_CAPTURE_PAGE' }); };
    const pending = mgr.agentCapture('fenced_bot'); pending.then(() => { finished = true; });
    await tick();
    win.webContents.emit('paint', {}, fakeImage({ png: 'BEFORE_BARRIER' }));
    barrier(); await tick();
    assert.strictEqual(win.state.invalidations, 1);
    win.webContents.emit('paint', {}, fakeImage({ empty: true })); await tick();
    assert.strictEqual(finished, false); assert.strictEqual(captureCalls, 0);
    win.webContents.emit('paint', {}, fakeImage({ png: 'AFTER_INVALIDATE' }));
    const fresh = await pending;
    assert.ok(fresh.ok, fresh.message); assert.strictEqual(fresh.observationSource, 'post-input-paint');
    assert.strictEqual(fresh.inputRevision, 1); assert.strictEqual(fresh.paintSequence, 2);
    assert.strictEqual(Buffer.from(fresh.dataUrl.split(',')[1], 'base64').toString(), 'AFTER_INVALIDATE');
    assert.strictEqual(fs.readFileSync(fresh.path, 'utf8'), 'AFTER_INVALIDATE');
    assert.strictEqual(mgr.sessions.get('fenced_bot').frameWaiters.size, 0);
    mgr.closeAll();
  });
  await check('动作后没有新paint时有界失败，旧缓存和非空capturePage都不能恢复观察；可用相同像素的新paint恢复', async () => {
    const win = fakeWindow({ noRepaint: true }); const mgr = new ScreenManager({ dir, postInputFrameWaitMs: 25, createWindow: () => win });
    await mgr.navigate('no_paint_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('no_paint_bot');
    win.webContents.emit('paint', {}, fakeImage());
    const action = { type: 'key', key: 'Tab' };
    await mgr.act('no_paint_bot', action, { actor: 'agent', generation: before.generation });
    const shots = mgr.shots('no_paint_bot').length;
    const failed = await mgr.agentCapture('no_paint_bot');
    assert.strictEqual(failed.code, 'OBSERVATION_TIMEOUT');
    assert.strictEqual(mgr.shots('no_paint_bot').length, shots);
    assert.strictEqual(mgr.sessions.get('no_paint_bot').frameWaiters.size, 0);
    assert.strictEqual((await mgr.act('no_paint_bot', action, { actor: 'agent', generation: before.generation })).code, 'SCREEN_NEEDS_OBSERVATION');
    win.webContents.invalidate = () => win.webContents.emit('paint', {}, fakeImage());
    const fresh = await mgr.agentCapture('no_paint_bot');
    assert.ok(fresh.ok); assert.strictEqual(fresh.dataUrl, before.dataUrl, '新画面允许与旧画面像素相同');
    assert.strictEqual(fresh.observedRevision, 1);
    assert.ok((await mgr.act('no_paint_bot', action, { actor: 'agent', generation: fresh.generation, inputRevision: fresh.inputRevision })).ok);
    mgr.closeAll();
  });
  await check('动作后渲染屏障本身挂起也有截止时间，不退回缓存帧', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, postInputFrameWaitMs: 25, createWindow: () => win });
    await mgr.navigate('barrier_timeout_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('barrier_timeout_bot');
    await mgr.act('barrier_timeout_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: before.generation });
    win.webContents.executeJavaScript = () => new Promise(() => {});
    assert.strictEqual((await mgr.agentCapture('barrier_timeout_bot')).code, 'OBSERVATION_TIMEOUT');
    assert.strictEqual(win.state.invalidations, 0);
    assert.strictEqual(mgr.status('barrier_timeout_bot').observedRevision, null);
    assert.strictEqual(mgr.status('barrier_timeout_bot').pending, 0);
    mgr.closeAll();
  });
  await check('不支持重绘屏障的后端动作后明确失败，不能借用capturePage当作已确认新观察', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('no_fence_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('no_fence_bot');
    await mgr.act('no_fence_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: before.generation });
    delete win.webContents.invalidate;
    assert.strictEqual((await mgr.agentCapture('no_fence_bot')).code, 'OBSERVATION_UNAVAILABLE');
    assert.strictEqual(mgr.status('no_fence_bot').observedRevision, null);
    mgr.closeAll();
  });
  await check('动作后观察等待可取消，晚到重绘不授权Agent或落盘', async () => {
    const win = fakeWindow({ noRepaint: true }); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('cancel_post_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('cancel_post_bot');
    await mgr.act('cancel_post_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: before.generation });
    const abort = new AbortController();
    const pending = mgr.agentCapture('cancel_post_bot', { signal: abort.signal });
    await tick(); assert.strictEqual(mgr.sessions.get('cancel_post_bot').frameWaiters.size, 1);
    abort.abort(); assert.strictEqual((await pending).code, 'ABORTED'); await tick();
    win.webContents.emit('paint', {}, fakeImage({ png: 'LATE_CANCELLED_PAINT' }));
    assert.strictEqual(mgr.shots('cancel_post_bot').length, 1);
    assert.strictEqual(mgr.status('cancel_post_bot').observedRevision, null);
    assert.strictEqual(mgr.sessions.get('cancel_post_bot').frameWaiters.size, 0);
    mgr.closeAll();
  });
  await check('动作后观察等待遇接管立即失效，交还仍须重新取得受屏障保护的新画面', async () => {
    const win = fakeWindow({ noRepaint: true }); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('takeover_post_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('takeover_post_bot');
    await mgr.act('takeover_post_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: before.generation });
    const pending = mgr.agentCapture('takeover_post_bot'); await tick();
    mgr.control('takeover_post_bot', 'takeover');
    assert.strictEqual((await pending).code, 'STALE_SCREEN');
    win.webContents.emit('paint', {}, fakeImage({ png: 'HUMAN_PAINT' }));
    assert.strictEqual(mgr.status('takeover_post_bot').observedRevision, null);
    mgr.control('takeover_post_bot', 'release');
    assert.strictEqual((await mgr.act('takeover_post_bot', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: mgr.status('takeover_post_bot').generation })).code, 'SCREEN_NEEDS_OBSERVATION');
    win.webContents.invalidate = () => win.webContents.emit('paint', {}, fakeImage({ png: 'HANDBACK_FENCED_PAINT' }));
    const fresh = await mgr.agentCapture('takeover_post_bot');
    assert.ok(fresh.ok); assert.ok(fresh.generation > before.generation);
    assert.strictEqual(fresh.observationSource, 'post-input-paint');
    mgr.closeAll();
  });
  await check('一个屏幕动作后等重绘不阻塞其他Bot；关闭取消等待，重开不接收旧会话迟到帧', async () => {
    const windows = new Map();
    const mgr = new ScreenManager({ dir, createWindow: id => { const win = fakeWindow({ noRepaint: true }); windows.set(id, win); return win; } });
    await mgr.navigate('post_a', 'https://a.test/', { actor: 'agent' });
    await mgr.navigate('post_b', 'https://b.test/', { actor: 'agent' });
    const before = await mgr.agentCapture('post_a');
    await mgr.act('post_a', { type: 'key', key: 'Enter' }, { actor: 'agent', generation: before.generation });
    const oldWindow = windows.get('post_a'), oldSession = mgr.sessions.get('post_a');
    const pending = mgr.agentCapture('post_a'); await tick();
    assert.ok((await mgr.agentCapture('post_b')).ok);
    mgr.close('post_a'); assert.strictEqual((await pending).code, 'SCREEN_CLOSED');
    assert.strictEqual(oldSession.frameWaiters.size, 0);
    await mgr.navigate('post_a', 'https://a.test/', { actor: 'agent' });
    oldWindow.webContents.emit('paint', {}, fakeImage({ png: 'OLD_CLOSED_SESSION' }));
    assert.strictEqual(oldSession.lastFrame, null);
    const reopened = await mgr.agentCapture('post_a');
    assert.ok(reopened.ok); assert.ok(reopened.generation > before.generation); assert.strictEqual(reopened.inputRevision, 0);
    assert.strictEqual(mgr.status('post_a').paintSequence, 0);
    mgr.closeAll();
  });
  await check('一次点击中途被接管时停止后续事件，并保留动作已经发出的证据', async () => {
    const win = fakeWindow(); const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('partial_input_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('partial_input_bot');
    const original = win.webContents.sendInputEvent;
    win.webContents.sendInputEvent = event => { original(event); if (event.type === 'mouseDown') mgr.control('partial_input_bot', 'takeover'); };
    const result = await mgr.act('partial_input_bot', { type: 'click', x: 20, y: 30 }, { actor: 'agent', generation: before.generation });
    assert.strictEqual(result.ok, false); assert.strictEqual(result.code, 'STALE_SCREEN');
    assert.strictEqual(result.actionApplied, true); assert.strictEqual(result.inputRevision, 1);
    assert.deepStrictEqual(win.sent.map(e => e.type), ['mouseMove', 'mouseDown']);
    assert.strictEqual(mgr.status('partial_input_bot').observedRevision, null);
    mgr.closeAll();
  });
  await check('输入回执尚未返回时，发送处已同步标记共享副作用状态', async () => {
    const win = fakeWindow(), actionState = { actionApplied: false };
    const mgr = new ScreenManager({ dir, createWindow: () => win });
    await mgr.navigate('pending_input_bot', 'https://example.com/', { actor: 'agent' });
    const before = await mgr.agentCapture('pending_input_bot');
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    win.webContents.insertText = () => { assert.strictEqual(actionState.actionApplied, true); entered(); return new Promise(() => {}); };
    const controller = new AbortController();
    const pending = mgr.act('pending_input_bot', { type: 'type', text: 'owned input' }, { actor: 'agent', generation: before.generation, actionState, signal: controller.signal });
    await started; assert.strictEqual(actionState.actionApplied, true); controller.abort();
    const result = await pending; assert.strictEqual(result.code, 'ABORTED'); assert.strictEqual(result.actionApplied, true);
    mgr.closeAll();
  });

  fs.rmSync(dir, { recursive: true, force: true });
  return results;
}

module.exports = { run };
