'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { ScreenManager } = require('../src/screen');
const { DesktopTools } = require('../src/desktop-tools');

// Load the actual main-process helper without launching Electron or duplicating
// its control/audit ordering in a test adapter.
function controlHelper(globals) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('\nfunction changeScreenControl(');
  assert(start >= 0, 'main.js must provide the shared changeScreenControl helper');
  const end = source.indexOf('\n}', start + 1);
  assert(end > start, 'main-process control helper must have a complete body');
  return vm.runInNewContext(source.slice(start, end + 2) + '\nchangeScreenControl;', globals, { timeout: 1000 });
}

function fakeImage(width = 1280) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height: Math.round(820 * width / 1280) }),
    toPNG: () => Buffer.from('CONTROL_TEST_FRAME'),
    resize: opts => fakeImage(opts.width)
  };
}

function fakeWindow() {
  let url = '', destroyed = false;
  const sent = [];
  return {
    sent,
    webContents: {
      on() {}, stop() {},
      getURL: () => url,
      getTitle: () => 'control fixture',
      capturePage: async () => fakeImage(),
      sendInputEvent: event => sent.push(event),
      insertText: text => sent.push({ type: 'text', text })
    },
    loadURL: async value => { url = value; },
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; },
    show() {}, hide() {}
  };
}

async function approvalFixture(dir, open = true) {
  const windows = [];
  const screens = new ScreenManager({ dir, createWindow: () => { const win = fakeWindow(); windows.push(win); return win; } });
  if (open) assert((await screens.navigate('control_bot', 'https://before.test/', { actor: 'agent' })).ok);
  const state = { primaryBotId: 'control_bot', bots: [{ id: 'control_bot', toolsEnabled: true }, { id: 'other_bot', toolsEnabled: true }] };
  const desktopTools = new DesktopTools({ getState: () => state, screens });
  const approvals = new Map(), events = [];
  let allowed = true;
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('\nfunction requestToolPermission('), end = source.indexOf('\n}', start + 1);
  assert(start >= 0 && end > start);
  const request = vm.runInNewContext(source.slice(start, end + 2) + '\nrequestToolPermission;', {
    crypto, setTimeout, clearTimeout, approvals, desktopTools,
    win: { isDestroyed: () => false }, executionHost: { requireCapability() {} }, executionTarget: () => ({}),
    assertScreenTarget: id => screens.status(id), toolHistory: { record: event => events.push(event) },
    sendWorkbench() {}, toolLib: require('../src/tools')
  });
  const run = { id: 'approval_run', botId: 'control_bot', taskId: 'approval_task', actionTaskId: 'approval_action' };
  const req = { name: 'screen_open', args: { botId: 'control_bot', url: 'https://approved.test/' }, id: 'approval_call', title: '开网页', risk: 'confirm' };
  const deps = desktopTools.depsFor(run.botId, new Map(), new Set());
  const pending = (signal = new AbortController().signal) => request(req, run, signal, () => { if (!allowed) throw Error('执行权限已撤销'); });
  const decide = () => { assert.strictEqual(approvals.size, 1); approvals.values().next().value.finish(true); };
  const execute = async waiting => {
    const decision = await waiting;
    if (decision.ok) await deps.screenOpen(req.args.botId, req.args.url, { runId: run.id, approvalId: decision.approvalId });
    return decision;
  };
  return { screens, windows, state, approvals, events, pending, decide, execute, revoke: () => { allowed = false; } };
}

async function fixture(dir) {
  const win = fakeWindow();
  const screens = new ScreenManager({ dir, createWindow: () => win });
  await screens.navigate('control_bot', 'https://example.com/', { actor: 'agent' });
  const controller = new AbortController();
  const events = [], order = [];
  let auditFails = false;
  const originalControl = screens.control.bind(screens);
  screens.control = (...args) => { order.push('control:' + args[1]); return originalControl(...args); };
  const change = controlHelper({
    screens,
    toolHistory: { record(event) { order.push('audit:' + event.name); if (auditFails) throw new Error('audit unavailable'); events.push(event); } },
    streams: new Map([['control_run', controller]]),
    toolRuns: new Map([['control_bot', { id: 'control_run', taskId: 'control_task', actionTaskId: 'control_task' }]]),
    screenClaims: new Map([['control_bot', 'control_run']]),
    sendWorkbench() {}
  });
  return { screens, win, controller, change, events, order, failAudit: () => { auditFails = true; } };
}

async function run() {
  const results = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-main-controls-'));
  const test = async (name, fn) => {
    let f;
    try { f = await fixture(dir); await fn(f); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { if (f) f.screens.closeAll(); }
  };
  const approvalTest = async (name, fn, open = true) => {
    let f;
    try { f = await approvalFixture(dir, open); await fn(f); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
    finally { if (f) { for (const value of f.approvals.values()) value.finish(false, 'fixture cleanup'); f.screens.closeAll(); } }
  };
  try {
    await test('接管审计失败仍取得人工控制，取消原轮次并使旧输入失效', async f => {
      const observed = await f.screens.agentCapture('control_bot');
      let finishFrame;
      f.win.webContents.capturePage = () => new Promise(resolve => { finishFrame = resolve; });
      const frame = f.screens.agentCapture('control_bot', { signal: f.controller.signal });
      await new Promise(resolve => setImmediate(resolve));
      const queued = f.screens.act('control_bot', { type: 'key', key: 'Enter' }, {
        actor: 'agent', generation: observed.generation, signal: f.controller.signal
      });
      f.failAudit();
      const result = f.change('control_bot', 'takeover');
      assert.strictEqual(result.ok, false); assert.strictEqual(result.code, 'AUDIT_FAILED');
      assert.match(result.message, /已接管/);
      assert.strictEqual(f.screens.status('control_bot').owner, 'human');
      assert(f.screens.status('control_bot').generation > observed.generation);
      assert.strictEqual(f.controller.signal.aborted, true);
      assert.strictEqual((await frame).ok, false); assert.strictEqual((await queued).ok, false);
      assert.strictEqual(f.win.sent.length, 0);
      finishFrame(fakeImage());
      await new Promise(resolve => setImmediate(resolve));
      assert.strictEqual(f.win.sent.length, 0);
      assert.deepStrictEqual(f.order, ['control:takeover', 'audit:takeover']);
    });
    await test('交还审计失败保持人工控制与当前代次，不恢复Agent输入', async f => {
      assert(f.change('control_bot', 'takeover').ok);
      const generation = f.screens.status('control_bot').generation;
      f.order.length = 0; f.failAudit();
      const result = f.change('control_bot', 'release');
      assert.strictEqual(result.ok, false); assert.strictEqual(result.code, 'AUDIT_FAILED');
      assert.match(result.message, /尚未交还/);
      assert.strictEqual(f.screens.status('control_bot').owner, 'human');
      assert.strictEqual(f.screens.status('control_bot').generation, generation);
      assert.strictEqual((await f.screens.agentCapture('control_bot')).code, 'SCREEN_TAKEN_OVER');
      assert.deepStrictEqual(f.order, ['audit:release']);
    });
    await test('正常接管先停止旧输入，正常交还先保存审计再恢复Agent控制', async f => {
      assert(f.change('control_bot', 'takeover').ok);
      assert.deepStrictEqual(f.order, ['control:takeover', 'audit:takeover']);
      f.order.length = 0;
      const result = f.change('control_bot', 'release');
      assert(result.ok); assert.strictEqual(f.screens.status('control_bot').owner, 'agent');
      assert.deepStrictEqual(f.order, ['audit:release', 'control:release']);
      assert.deepStrictEqual(f.events.map(event => event.name), ['takeover', 'release']);
    });
    await approvalTest('待决导航审批经过接管和交还后失效，不导航且记录拒绝，新审批可执行', async f => {
      const waiting = f.pending();
      f.screens.control('control_bot', 'takeover'); f.screens.control('control_bot', 'release');
      f.decide(); const denied = await f.execute(waiting);
      assert.strictEqual(denied.ok, false); assert.match(denied.reason, /屏幕|控制权/);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://before.test/');
      assert.strictEqual(f.events[0].decision, 'denied');
      const fresh = f.pending(); f.decide(); assert.strictEqual((await f.execute(fresh)).ok, true);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://approved.test/');
    });
    await approvalTest('屏幕仍被人工持有时不能批准导航', async f => {
      f.screens.control('control_bot', 'takeover'); const waiting = f.pending(); f.decide();
      assert.strictEqual((await f.execute(waiting)).ok, false);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://before.test/');
    });
    await approvalTest('屏幕关闭再打开后旧导航审批失效', async f => {
      const waiting = f.pending(); f.screens.close('control_bot');
      assert((await f.screens.navigate('control_bot', 'https://reopened.test/', { actor: 'agent' })).ok);
      f.decide(); assert.strictEqual((await f.execute(waiting)).ok, false);
      assert.strictEqual(f.windows[1].webContents.getURL(), 'https://reopened.test/');
    });
    await approvalTest('同代次输入版本变化后旧导航审批失效', async f => {
      const shot = await f.screens.agentCapture('control_bot'), waiting = f.pending();
      const input = await f.screens.act('control_bot', { type: 'key', key: 'Enter' }, {
        actor: 'agent', generation: shot.generation, inputRevision: shot.inputRevision
      });
      assert(input.ok); assert.strictEqual(f.screens.status('control_bot').generation, shot.generation);
      assert(f.screens.status('control_bot').inputRevision > shot.inputRevision);
      f.decide(); assert.strictEqual((await f.execute(waiting)).ok, false);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://before.test/');
    });
    await approvalTest('其他Bot接管不使当前未变化屏幕的审批失效', async f => {
      const waiting = f.pending();
      assert((await f.screens.navigate('other_bot', 'https://other.test/', { actor: 'agent' })).ok);
      f.screens.control('other_bot', 'takeover'); f.decide();
      assert.strictEqual((await f.execute(waiting)).ok, true);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://approved.test/');
    });
    await approvalTest('首次未开屏审批不申请资源，批准后才导航', async f => {
      const waiting = f.pending(); assert.strictEqual(f.windows.length, 0); f.decide();
      assert.strictEqual((await f.execute(waiting)).ok, true); assert.strictEqual(f.windows.length, 1);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://approved.test/');
    }, false);
    await approvalTest('取消与权限撤销仍拒绝待决审批，不导航', async f => {
      const controller = new AbortController(), canceled = f.pending(controller.signal); controller.abort();
      assert.strictEqual((await f.execute(canceled)).ok, false); assert.strictEqual(f.events[0].decision, 'canceled');
      const revoked = f.pending(); f.revoke(); f.decide(); const result = await f.execute(revoked);
      assert.strictEqual(result.ok, false); assert.match(result.reason, /权限已撤销/);
      assert.strictEqual(f.windows[0].webContents.getURL(), 'https://before.test/');
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}

module.exports = { run };
