#!/usr/bin/env node
'use strict';
// Real Electron offscreen frames and input. All pages belong to this local
// fixture; no model, account or external website is contacted.
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = process.env.OPENBOT_E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-observation-evidence-'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-observation-user-'));
fs.mkdirSync(output, { recursive: true });
let app, testedVersion;
const results = [];
const server = http.createServer((req, res) => {
  if (req.method !== 'GET' || !['/alpha', '/beta', '/favicon.ico'].includes(req.url)) {
    res.writeHead(404); res.end(); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><title>Owned observation fixture</title>' +
    '<body style="margin:0;background:#fff;font:20px sans-serif"><button id="counter" ' +
    'style="position:absolute;left:60px;top:80px;width:180px;height:60px" ' +
    'onclick="this.textContent=++window.count">0</button>' +
    '<div id="status" style="position:absolute;left:60px;top:180px">Observation fixture</div>' +
    '<script>window.count=0</script></body>');
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_E2E_APP;
  app = await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [] : [root], cwd: root, env, timeout: 20000 });
  await app.firstWindow();
  const receipt = await app.evaluate(async ({ app }, { origin, dir, expectedVersion }) => {
    const load = process.mainModule ? process.mainModule.require.bind(process.mainModule) : process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const assert = load('node:assert/strict');
    const crypto = load('node:crypto');
    const version = load(app.getAppPath() + '/package.json').version;
    assert.equal(version, expectedVersion, 'test source and native App versions must match');
    const { ScreenManager } = load(app.getAppPath() + '/src/screen.js');
    const manager = new ScreenManager({ dir, postInputFrameWaitMs: 1500 });
    const checks = [];
    globalThis.__openbotNativeObservationChecks = checks;
    const record = (name, evidence) => checks.push({ name, ok: true, evidence });
    const view = result => ({ generation: result.generation, inputRevision: result.inputRevision,
      observedRevision: result.observedRevision, paintSequence: result.paintSequence,
      observationSource: result.observationSource,
      ...(result.dataUrl ? { imageSha256: crypto.createHash('sha256').update(result.dataUrl).digest('hex') } : {}) });
    const options = shot => ({ actor: 'agent', generation: shot.generation, inputRevision: shot.inputRevision });
    const capture = id => manager.capture(id, { actor: 'agent', persist: false });
    const startupAttempts = {};
    // loadURL completing does not mean the first offscreen frame is available.
    // Retry only EMPTY_SCREEN before any input, never post-input observations.
    const startupCapture = async id => {
      const deadline = Date.now() + 5000;
      startupAttempts[id] = 0;
      for (;;) {
        assert.equal(manager.status(id).inputRevision, 0, 'startup waiting must not retry an observation after input');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Initial frame unavailable after 5 seconds [EMPTY_SCREEN]: ' + id);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        let shot;
        try {
          startupAttempts[id]++;
          shot = await manager.capture(id, { actor: 'agent', persist: false, signal: controller.signal });
        } finally { clearTimeout(timer); }
        if (controller.signal.aborted) throw new Error('Initial frame wait exceeded 5 seconds: ' + id);
        if (shot.ok || shot.code !== 'EMPTY_SCREEN') return shot;
        const delay = Math.min(40, deadline - Date.now());
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      }
    };
    const action = (id, shot, type = 'key') => manager.act(id, type === 'click' ? { type, x: 120, y: 110 } : { type, key: 'Escape' }, options(shot));
    const frame = shot => {
      assert.equal(shot.ok, true, (shot.code ? '[' + shot.code + '] ' : '') + (shot.message || 'Expected a valid frame'));
      assert(shot.dataUrl.startsWith('data:image/png;base64,') && shot.dataUrl.length > 1000);
      assert.equal(shot.inputRevision, shot.observedRevision);
      return shot;
    };
    // Controlled fault injection holds only this manager's renderer barrier. The
    // windows, input, Chromium painting, ownership and cancellation stay real.
    const holdBarrier = id => {
      const wc = manager.sessions.get(id).win.webContents;
      const original = wc.executeJavaScript;
      let entered, finish, armed = true;
      const started = new Promise(resolve => { entered = resolve; });
      const held = new Promise(resolve => { finish = resolve; });
      wc.executeJavaScript = function(code, ...args) {
        if (armed && code === 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))') {
          armed = false; entered(); return held;
        }
        return original.call(wc, code, ...args);
      };
      return { started, release: finish, restore() { wc.executeJavaScript = original; finish(); } };
    };
    const count = id => manager.sessions.get(id).win.webContents.executeJavaScript('window.count');
    let timer;
    try {
      return await Promise.race([(async () => {
        for (const id of ['observe_alpha', 'observe_beta']) assert.equal((await manager.navigate(id, origin + (id.endsWith('alpha') ? '/alpha' : '/beta'))).ok, true);
        let a = frame(await startupCapture('observe_alpha'));
        let b = frame(await startupCapture('observe_beta'));
        assert.equal(a.inputRevision, 0); assert.equal(b.inputRevision, 0);
        record('真实 Chromium 初始观察建立独立屏幕许可', { alpha: view(a), beta: view(b), initialCaptureAttempts: { ...startupAttempts } });

        const applied = await action('observe_alpha', a, 'click');
        assert.equal(applied.ok, true); assert.equal(applied.actionApplied, true); assert.equal(applied.inputRevision, 1);
        const immediate = await action('observe_alpha', a, 'click');
        assert.equal(immediate.ok, false); assert.equal(immediate.code, 'SCREEN_NEEDS_OBSERVATION');
        const preview = await manager.capture('observe_alpha', { actor: 'human', persist: false });
        assert.equal(preview.ok, true);
        assert.equal(manager.status('observe_alpha').observedRevision, null);
        assert.equal((await action('observe_alpha', a, 'click')).code, 'SCREEN_NEEDS_OBSERVATION');
        record('输入消耗许可，立即重复输入和人工预览均不能续用旧观察', { appliedRevision: applied.inputRevision, rejected: immediate.code, observedRevision: null });

        const beforePaint = manager.status('observe_alpha').paintSequence;
        a = frame(await capture('observe_alpha'));
        assert.equal(a.inputRevision, 1); assert.equal(a.observationSource, 'post-input-paint');
        assert(a.paintSequence > beforePaint);
        assert.equal(await count('observe_alpha'), 1);
        record('真实点击恰好一次，动作后新重绘才建立新的观察许可', { ...view(a), targetClicks: 1 });

        assert.equal((await action('observe_alpha', a)).ok, true);
        const unchangedPaint = manager.status('observe_alpha').paintSequence;
        a = frame(await capture('observe_alpha'));
        assert.equal(a.inputRevision, 2); assert.equal(a.observationSource, 'post-input-paint');
        assert(a.paintSequence > unchangedPaint); assert.equal(await count('observe_alpha'), 1);
        record('无页面变化的输入也可通过后续真实重绘重新观察', { ...view(a), targetClicks: 1 });

        assert.equal((await action('observe_alpha', a)).ok, true);
        const takeoverGate = holdBarrier('observe_alpha');
        let pending;
        try {
          pending = capture('observe_alpha'); await takeoverGate.started;
          assert.equal((await action('observe_beta', b, 'click')).ok, true);
          b = frame(await capture('observe_beta'));
          assert.equal(await count('observe_beta'), 1);
          assert.equal((manager.control('observe_alpha', 'takeover')).ok, true);
          const canceled = await pending;
          assert.equal(canceled.ok, false); assert(['STALE_SCREEN', 'SCREEN_TAKEN_OVER'].includes(canceled.code));
          takeoverGate.release();
          assert.equal(manager.status('observe_alpha').observedRevision, null);
          record('一屏等待观察时另一屏继续，接管立即废弃在途观察', { alphaCode: canceled.code, beta: view(b), betaClicks: 1 });
        } finally { takeoverGate.restore(); }

        const generation = a.generation;
        assert.equal(manager.control('observe_alpha', 'release').ok, true);
        assert.equal(manager.status('observe_alpha').observedRevision, null);
        a = frame(await capture('observe_alpha'));
        assert(a.generation > generation); assert.equal(a.inputRevision, 3); assert.equal(a.observationSource, 'post-input-paint');
        record('交还后重新重绘并绑定新控制代次，迟到旧结果不能授权', view(a));

        assert.equal((await action('observe_alpha', a)).ok, true);
        const cancelGate = holdBarrier('observe_alpha');
        try {
          const controller = new AbortController();
          pending = manager.capture('observe_alpha', { actor: 'agent', persist: false, signal: controller.signal });
          await cancelGate.started; controller.abort();
          const canceled = await pending; assert.equal(canceled.code, 'ABORTED');
          cancelGate.release(); assert.equal(manager.status('observe_alpha').observedRevision, null);
          assert.equal((await action('observe_alpha', a)).code, 'SCREEN_NEEDS_OBSERVATION');
          record('取消在途观察后保持许可失效，不能再发输入', { code: canceled.code, inputRevision: manager.status('observe_alpha').inputRevision, observedRevision: null });
        } finally { cancelGate.restore(); }
        a = frame(await capture('observe_alpha'));

        assert.equal((await action('observe_alpha', a)).ok, true);
        const closeGate = holdBarrier('observe_alpha');
        try {
          pending = capture('observe_alpha'); await closeGate.started;
          manager.close('observe_alpha');
          const closed = await pending; assert.equal(closed.code, 'SCREEN_CLOSED');
          closeGate.release(); assert.equal(manager.status('observe_alpha').running, false);
          assert.equal((await manager.navigate('observe_alpha', origin + '/alpha')).ok, true);
          assert.equal(manager.status('observe_alpha').observedRevision, null);
          const reopened = frame(await startupCapture('observe_alpha'));
          assert(reopened.generation > a.generation); assert.equal(reopened.inputRevision, 0);
          assert.equal((await action('observe_alpha', a)).ok, false);
          assert.equal(await count('observe_alpha'), 0);
          record('关闭废弃在途画面，重开屏幕不继承旧输入许可', { code: closed.code, reopened: view(reopened), targetClicks: 0, initialCaptureAttempts: startupAttempts.observe_alpha });
        } finally { closeGate.restore(); }
        return { version, results: checks };
      })(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Native observation acceptance exceeded 30 seconds')), 30000); })]);
    } finally { clearTimeout(timer); manager.closeAll(); }
  }, { origin, dir, expectedVersion: require('../package.json').version });
  testedVersion = receipt.version;
  results.push(...receipt.results);
  for (const check of results) console.log('PASS | ' + check.name);
})().catch(async error => {
  if (app) results.push(...await app.evaluate(() => globalThis.__openbotNativeObservationChecks || []).catch(() => []));
  results.push({ name: 'native observation acceptance', ok: false, error: error.message });
  console.error(error.stack || error.message); process.exitCode = 1;
}).finally(async () => {
  if (app) await app.close().catch(() => {});
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  const receipt = { version: testedVersion || require('../package.json').version, environment: 'Real Electron/Chromium, owned localhost pages; deterministic barrier fault injection; no model or paid requests',
    generatedAt: new Date().toISOString(), results, passed: results.filter(result => result.ok).length, failed: results.filter(result => !result.ok).length };
  fs.writeFileSync(path.join(output, 'screen-observation-receipt.json'), JSON.stringify(receipt, null, 2));
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(receipt.passed + '/' + results.length + ' passed');
  if (receipt.failed) process.exitCode = 1;
});
