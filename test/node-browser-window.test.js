'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { ScreenManager, VIEWPORT } = require('../src/screen');
const { NodeBrowserWindows, conditionFromScript, pngImage } = require('../src/node-browser-window');

async function run() {
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push('PASS | ' + name); }
    catch (e) { results.push('FAIL | ' + name + ' :: ' + e.stack); }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-browser-unit-'));
  try {
    await check('Node 浏览器：未配置/不可执行浏览器时明确失败，不创建屏幕', () => {
      const browser = new NodeBrowserWindows({ dir });
      assert.deepStrictEqual(browser.describe(), { configured: false, executableAvailable: false, started: false,
        backend: 'playwright-chromium', nativeDesktop: false, lastError: '' });
      assert.throws(() => browser.createWindow('alpha'), e => e.code === 'BROWSER_UNAVAILABLE');
      assert.strictEqual(browser.windows.size, 0);
      assert.throws(() => new NodeBrowserWindows({ dir, executablePath: dir }).createWindow('alpha'), e => e.code === 'BROWSER_UNAVAILABLE');
      assert.throws(() => browser.createWindow('../escape'), e => e.code === 'BAD_BOT_ID');
    });
    await check('Node 浏览器：执行接口只接受固定核查模板，任意脚本拒绝', () => {
      for (const script of ['document.cookie', 'alert(1)', 'new Promise(resolve => resolve())', null]) {
        assert.throws(() => conditionFromScript(script), e => e.code === 'SCRIPT_NOT_ALLOWED');
      }
      assert.throws(() => pngImage(Buffer.from('not png')), e => e.code === 'INVALID_BROWSER_FRAME');
    });
    await check('Node 浏览器：profile 符号链接拒绝，启动失败不留运行屏幕', async () => {
      const base = path.join(dir, 'profiles'); fs.mkdirSync(base);
      fs.symlinkSync(os.tmpdir(), path.join(base, 'alpha'));
      let launches = 0;
      const browser = new NodeBrowserWindows({ dir: base, executablePath: process.execPath,
        chromium: { launchPersistentContext() { launches++; throw new Error('must not launch'); } } });
      const mgr = new ScreenManager({ dir: path.join(dir, 'screens'), createWindow: id => browser.createWindow(id) });
      const nav = await mgr.navigate('alpha', 'http://127.0.0.1:1/');
      assert.strictEqual(nav.ok, false); assert.strictEqual(launches, 0);
      assert.strictEqual(mgr.status('alpha').running, false);
      assert.match(browser.describe().lastError, /普通目录/);
      await browser.closeAll();
      assert.strictEqual(browser.windows.size, 0);
    });
    await check('异步输入就绪期间被接管：不预留授权、不派发旧输入', async () => {
      let ready, entered; const reached = new Promise(resolve => { entered = resolve; });
      const waiting = new Promise(resolve => { ready = resolve; });
      const wc = new EventEmitter(); let sent = 0, reservations = 0;
      const header = Buffer.alloc(24); Buffer.from([137,80,78,71,13,10,26,10]).copy(header); header.writeUInt32BE(1280,16); header.writeUInt32BE(820,20);
      Object.assign(wc, { getURL: () => 'http://owned.test/', getTitle: () => 'Owned', capturePage: async () => pngImage(header),
        prepareInput: () => { entered(); return waiting; }, sendInputEvent: () => { sent++; }, session: new EventEmitter() });
      let destroyed = false;
      const win = new EventEmitter(); Object.assign(win, { webContents: wc, loadURL: async () => {}, isDestroyed: () => destroyed,
        destroy: () => { destroyed = true; win.emit('closed'); }, hide: () => {} });
      const mgr = new ScreenManager({ dir: path.join(dir, 'async-screens'), createWindow: () => win });
      assert.strictEqual((await mgr.navigate('alpha', 'http://owned.test/')).ok, true);
      const frame = await mgr.agentCapture('alpha'); assert.strictEqual(frame.ok, true);
      const action = mgr.act('alpha', { type: 'click', x: 20, y: 20 }, { actor: 'agent', generation: frame.generation,
        beforeDispatch: () => { reservations++; } });
      await reached; mgr.control('alpha', 'takeover'); ready();
      assert.strictEqual((await action).ok, false); assert.strictEqual(sent, 0); assert.strictEqual(reservations, 0);
      mgr.control('alpha', 'release');
      wc.prepareInput = async () => {};
      const next = await mgr.agentCapture('alpha'); assert.strictEqual(next.ok, true);
      let acknowledged, dispatchStarted; const dispatch = new Promise(resolve => { dispatchStarted = resolve; });
      const acknowledgement = new Promise(resolve => { acknowledged = resolve; });
      const events = [];
      wc.sendInputEvent = event => { events.push(event.type); dispatchStarted(); return acknowledgement; };
      const inFlight = mgr.act('alpha', { type: 'click', x: 20, y: 20 }, { actor: 'agent', generation: next.generation });
      await dispatch; mgr.control('alpha', 'takeover'); acknowledged();
      const interrupted = await inFlight;
      assert.strictEqual(interrupted.ok, false); assert.strictEqual(interrupted.actionApplied, true);
      assert.deepStrictEqual(events, ['mouseMove'], 'takeover must prevent subsequent asynchronous down/up subevents');
      mgr.closeAll();
    });
    await check('Node 浏览器：启动中关闭等待 context 真正退出', async () => {
      let release, closed = 0;
      const launching = new Promise(resolve => { release = resolve; });
      const browser = new NodeBrowserWindows({ dir: path.join(dir, 'closing'), executablePath: process.execPath,
        chromium: { launchPersistentContext: () => launching } });
      browser.createWindow('alpha');
      const closing = browser.closeAll();
      release({ close: async () => { closed++; } }); await closing;
      assert.ok(closed >= 1); assert.strictEqual(browser.windows.size, 0); assert.strictEqual(browser.closing.size, 0);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}

async function runBrowser({ executablePath, evidenceDir } = {}) {
  if (!executablePath) throw new Error('真实浏览器验收必须显式设置 OPENBOT_TEST_BROWSER_EXECUTABLE');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-owned-'));
  const evidence = evidenceDir ? path.resolve(evidenceDir) : null;
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  const findings = [];
  const counts = { popupRequests: 0, downloads: 0 };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture');
    if (url.pathname === '/popup') counts.popupRequests++;
    if (url.pathname === '/download') {
      counts.downloads++; response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="fixture.txt"' }); response.end('owned fixture'); return;
    }
    const cookie = request.headers.cookie || '';
    const escaped = cookie.replace(/[<&"]/g, c => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' }[c]));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(url.pathname === '/cookie-a' ? { 'Set-Cookie': 'fixture_bot=alpha; Max-Age=3600; Path=/; SameSite=Lax' } : {}) });
    response.end(`<!doctype html><meta charset="utf-8"><title>OpenBot owned browser fixture</title>
      <style>body{margin:0;background:#fafafa;font:20px sans-serif}button,input,p{position:absolute;left:20px}button{top:20px;width:180px;height:50px}input{top:100px;width:300px;height:40px}#count{top:160px}#cookie{top:210px}</style>
      <button id="action" data-count="0">Run owned action</button><input id="entry"><p id="count">Count: 0</p><p id="cookie">Cookie: ${escaped}</p>
      <script>let count=0;document.querySelector('#action').onclick=()=>{count++;document.querySelector('#action').setAttribute('data-count',String(count));document.querySelector('#count').textContent='Count: '+count};document.querySelector('#entry').oninput=e=>e.target.setAttribute('data-value',e.target.value);</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const profiles = path.join(dir, 'profiles');
  let browser = new NodeBrowserWindows({ dir: profiles, executablePath, headless: true });
  let mgr = new ScreenManager({ dir: path.join(dir, 'screens'), createWindow: id => browser.createWindow(id) });
  const assertOk = r => { assert.strictEqual(r.ok, true, JSON.stringify(r)); return r; };
  const capture = async id => assertOk(await mgr.agentCapture(id));
  const action = async (id, value) => {
    const frame = await capture(id);
    return assertOk(await mgr.act(id, value, { actor: 'agent', generation: frame.generation, inputRevision: frame.inputRevision }));
  };
  const condition = async (id, value) => {
    const frame = await capture(id);
    const r = assertOk(await mgr.checkCondition(id, value, { actor: 'agent', generation: frame.generation }));
    assert.strictEqual(r.status, 'confirmed', JSON.stringify(r)); return r;
  };
  try {
    assertOk(await mgr.navigate('alpha', base + '/cookie-a'));
    const before = await capture('alpha');
    assert.strictEqual(before.imageWidth, VIEWPORT.width); assert.strictEqual(before.imageHeight, VIEWPORT.height);
    await action('alpha', { type: 'click', x: 70, y: 40 });
    const after = await capture('alpha');
    assert.strictEqual(after.inputRevision, 1); assert.ok(mgr.status('alpha').paintSequence > 0);
    assert.notStrictEqual(after.dataUrl, before.dataUrl, 'input must produce a new frame');
    await condition('alpha', { kind: 'attribute-equals', selector: '#action', attribute: 'data-count', expected: '1' });
    findings.push('PASS | owned Chromium CDP click → ScreenManager RAF/repaint fence → new 1280×820 frame → bounded DOM confirmation');
    if (evidence) fs.writeFileSync(path.join(evidence, 'owned-after-click.png'), Buffer.from(after.dataUrl.split(',')[1], 'base64'), { mode: 0o600 });

    await action('alpha', { type: 'click', x: 60, y: 120 });
    await action('alpha', { type: 'type', text: 'OpenBot 你好' });
    await condition('alpha', { kind: 'attribute-equals', selector: '#entry', attribute: 'data-value', expected: 'OpenBot 你好' });
    await action('alpha', { type: 'key', key: 'Backspace' });
    await condition('alpha', { kind: 'attribute-equals', selector: '#entry', attribute: 'data-value', expected: 'OpenBot 你' });
    findings.push('PASS | native CDP focus/type/whitelisted key input reaches owned DOM');

    const stale = await capture('alpha'); const win = browser.windows.get('alpha');
    const originalPrepare = win.webContents.prepareInput; let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    win.webContents.prepareInput = () => { entered(); return blocked; };
    let reservations = 0;
    const pending = mgr.act('alpha', { type: 'click', x: 70, y: 40 }, { actor: 'agent', generation: stale.generation, beforeDispatch: () => { reservations++; } });
    await started; assertOk(mgr.control('alpha', 'takeover')); release();
    const discarded = await pending; assert.strictEqual(discarded.ok, false); assert.strictEqual(discarded.actionApplied, undefined); assert.strictEqual(reservations, 0);
    win.webContents.prepareInput = originalPrepare;
    assertOk(mgr.control('alpha', 'release'));
    const oldAction = await mgr.act('alpha', { type: 'click', x: 70, y: 40 }, { actor: 'agent', generation: stale.generation });
    assert.strictEqual(oldAction.ok, false);
    await condition('alpha', { kind: 'attribute-equals', selector: '#action', attribute: 'data-count', expected: '1' });
    findings.push('PASS | takeover while lazy input preparation is pending rejects stale input before reservation/dispatch; release requires new observation');

    assertOk(await mgr.navigate('beta', base + '/echo'));
    await condition('beta', { kind: 'text-includes', text: 'Cookie:' });
    const alphaCookies = await browser.windows.get('alpha')._context.cookies(base);
    const betaCookies = await browser.windows.get('beta')._context.cookies(base);
    assert.strictEqual(alphaCookies.find(c => c.name === 'fixture_bot').value, 'alpha');
    assert.strictEqual(betaCookies.some(c => c.name === 'fixture_bot'), false);
    assert.strictEqual(fs.statSync(path.join(profiles, 'alpha')).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(profiles, 'beta')).mode & 0o777, 0o700);
    findings.push('PASS | two Bot persistent contexts isolate cookies and profiles use mode 0700');

    await assert.rejects(win.webContents.executeJavaScript('document.cookie'), e => e.code === 'SCRIPT_NOT_ALLOWED');
    await assert.rejects(win.loadURL('file:///etc/passwd'), e => e.code === 'BAD_URL');
    const permission = await win._page.evaluate(() => new Promise(resolve => navigator.geolocation.getCurrentPosition(
      () => resolve('granted'), e => resolve(e.code), { timeout: 1000 })));
    assert.strictEqual(permission, 1, 'geolocation request must fail with PERMISSION_DENIED');
    // App-owned fixture actions exercise controlled tabs/downloads, never model JS.
    const popupPromise = win._context.waitForEvent('page');
    await win._page.evaluate(url => { window.open(url); }, base + '/popup');
    const popup = await popupPromise; await popup.waitForLoadState('load');
    assert.strictEqual(win._context.pages().length, 2);
    assert.strictEqual(counts.popupRequests, 1);
    assert.strictEqual(win._page.url(), base + '/cookie-a', 'popup never silently redirects the input target');
    const downloadPromise = win._page.waitForEvent('download');
    await win._page.evaluate(url => { const a = document.createElement('a'); a.href = url; a.download = 'fixture.txt'; a.click(); }, base + '/download');
    const download = await downloadPromise;
    assert.strictEqual(await download.failure(), null);
    for (let attempt = 0; attempt < 40 && !win.webContents.browserFiles().files.some(file => file.status === 'ready'); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    const saved = win.webContents.browserFiles().files.find(file => file.direction === 'download' && file.status === 'ready');
    assert.ok(saved); assert.strictEqual(win.webContents.browserBackend.readDownload(saved.artifactId).bytes.toString(), 'owned fixture');
    findings.push('PASS | arbitrary execute script/file navigation and geolocation denied; popup retains shared context without input switch; download stored as private verified artifact');

    mgr.closeAll(); await browser.closeAll();
    assert.strictEqual(browser.windows.size, 0); assert.strictEqual(browser.closing.size, 0);
    browser = new NodeBrowserWindows({ dir: profiles, executablePath, headless: true });
    mgr = new ScreenManager({ dir: path.join(dir, 'screens-reopened'), createWindow: id => browser.createWindow(id) });
    assertOk(await mgr.navigate('alpha', base + '/echo'));
    await condition('alpha', { kind: 'text-includes', text: 'fixture_bot=alpha' });
    assertOk(await mgr.navigate('beta', base + '/echo'));
    assert.strictEqual((await browser.windows.get('beta')._context.cookies(base)).some(c => c.name === 'fixture_bot'), false);
    findings.push('PASS | close waits for browser exit; restarting contexts preserves alpha login cookie without contaminating beta');
  } finally {
    mgr.closeAll(); await browser.closeAll();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (evidence) fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ backend: 'playwright-chromium', fixture: 'loopback-owned-http-only', viewport: VIEWPORT, findings }, null, 2) + '\n', { mode: 0o600 });
  return findings;
}

module.exports = { run, runBrowser };
if (require.main === module) {
  (async () => {
    const results = await run(); console.log(results.join('\n'));
    if (results.some(r => r.startsWith('FAIL'))) { process.exitCode = 1; return; }
    if (process.env.OPENBOT_TEST_BROWSER_EXECUTABLE) console.log((await runBrowser({ executablePath: process.env.OPENBOT_TEST_BROWSER_EXECUTABLE, evidenceDir: process.env.OPENBOT_BROWSER_EVIDENCE_DIR })).join('\n'));
  })().catch(e => { console.error(e.stack); process.exitCode = 1; });
}
