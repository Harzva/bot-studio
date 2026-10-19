'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { ScreenManager } = require('../src/screen');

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
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}

module.exports = { run };
