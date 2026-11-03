'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { ActionLedger, normalizeContract } = require('../src/action-ledger');
const { DesktopTools } = require('../src/desktop-tools');
const { Store } = require('../src/store');
const { ScreenManager } = require('../src/screen');
const { runToolLoop } = require('../src/tools');
const { runPiAgent } = require('../src/pi-agent');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=', 'base64');
const image = () => ({ isEmpty: () => false, getSize: () => ({ width: 1280, height: 820 }), toPNG: () => PNG, resize: () => image() });
const call = (name, args, id = 'model-id') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = calls => ({ message: { content: calls ? '' : '模型声称已经完成', ...(calls ? { tool_calls: calls } : {}) } });
function scripted(batches) {
  const model = async request => { model.seen.push(request); assert(batches.length, 'no automatic model replay'); return reply(batches.shift()); };
  model.seen = []; return model;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

async function fixture(limits = { click: 1 }, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-action-contract-'));
  const wc = new EventEmitter(), events = [], inserted = [];
  const win = { webContents: wc, loadURL: async url => { win.url = url; }, isDestroyed: () => false,
    on() {}, destroy() {}, show() {}, hide() {} };
  Object.assign(wc, { capturePage: async () => image(), executeJavaScript: async () => undefined,
    invalidate: () => wc.emit('paint', {}, {}, image()), getURL: () => win.url || '', getTitle: () => 'owned fixture',
    stop() {}, setWindowOpenHandler() {}, session: { on() {}, removeListener() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {} },
    sendInputEvent: event => events.push(event), insertText: async value => { inserted.push(value); } });
  const screens = new ScreenManager({ dir, createWindow: () => win, postInputFrameWaitMs: 100 });
  assert((await screens.navigate('budget_bot', 'http://127.0.0.1/owned')).ok);
  const observations = new Map(), touched = new Set();
  // Output policy consults the committed Bot owner even for screen-only work.
  // Exercise its real Store boundary instead of making an absent store allow.
  const state = { primaryBotId: 'budget_bot', bots: [{ id: 'budget_bot' }] }, store = new Store(dir);
  assert.equal(store.save(state).ok, true);
  const runtime = new DesktopTools({ screens, getState: () => state,
    claimScreen() {}, store, changed() {} });
  const deps = runtime.depsFor('budget_bot', observations, touched);
  await deps.screenCapture('budget_bot', {});
  const ledger = new ActionLedger(dir, options);
  const contract = normalizeContract({ rules: limits ? [{ screenBotId: 'budget_bot', limits }] : [] });
  const task = ledger.open({ botId: 'budget_bot', sourceMessageId: 'human-message', runId: 'run-one', contract });
  const authority = { preflight: action => ledger.preflight(task.id, action),
    reserve: action => ledger.reserve(task.id, { ...action, runId: 'run-one' }), settle: (id, state) => ledger.settle(task.id, id, state) };
  return { dir, wc, win, screens, deps, ledger, task, authority, events, inserted, observations,
    remaining(type = 'click') { return ledger.inspect(task.id).remaining.find(value => value.type === type)?.remaining; },
    close() { screens.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function run() {
  const results = [];
  const check = async (name, fn) => { try { await fn(); results.push('PASS | ' + name); } catch (error) { results.push('FAIL | ' + name + ': ' + error.stack); } };
  for (const [driverName, driver] of [['legacy', runToolLoop], ['Pi', runPiAgent]]) {
    await check(driverName + '：跨轮有效新画面不重置持久动作上限，别名与模型ID也不能绕过', async () => {
      const f = await fixture(); let approvals = 0;
      try {
        const model = scripted([[call('screen_click', { botId: 'budget_bot', x: 10, y: 10 }, 'first')],
          [call('screen.click', { y: 10, x: 10, botId: 'budget_bot' }, 'different')], null]);
        const output = await driver({ messages: [{ role: 'user', content: '点击一次' }], deps: f.deps, actionAuthority: f.authority,
          context: { runId: 'run-one' }, callModel: model, approve: async () => { approvals++; return true; } });
        assert.equal(output.calls[0].ok, true); assert.equal(output.calls[1].code, 'ACTION_BUDGET_EXCEEDED');
        assert.equal(f.events.filter(e => e.type === 'mouseDown').length, 1); assert.equal(approvals, 1); assert.equal(f.remaining(), 0);
        assert.equal(model.seen.length, 3); assert(model.seen[1].messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'image_url')));
      } finally { f.close(); }
    });
    await check(driverName + '：有限预算允许同坐标两次点击和连续相同文本输入', async () => {
      const f = await fixture({ click: 2, type: 3 });
      try {
        const batches = [call('screen_click', { botId: 'budget_bot', x: 10, y: 10 }), call('screen_click', { botId: 'budget_bot', x: 10, y: 10 }),
          ...Array.from({ length: 3 }, () => call('screen_type', { botId: 'budget_bot', text: 'a' }))].map(c => [c]);
        const output = await driver({ messages: [], deps: f.deps, actionAuthority: f.authority, context: { runId: 'run-one' },
          callModel: scripted([...batches, null]), approve: async () => true });
        assert.equal(output.calls.length, 5); assert(output.calls.every(c => c.ok));
        assert.equal(f.events.filter(e => e.type === 'mouseDown').length, 2); assert.deepEqual(f.inserted, ['a', 'a', 'a']);
        assert.equal(f.remaining(), 0); assert.equal(f.remaining('type'), 0);
      } finally { f.close(); }
    });
    await check(driverName + '：拒绝、非法参数和模型伪造预算不消耗额度或请求额外授权', async () => {
      const f = await fixture(); let approvals = 0;
      try {
        const output = await driver({ messages: [], deps: f.deps, actionAuthority: f.authority, context: { runId: 'run-one' },
          callModel: scripted([[call('screen_click', { botId: 'budget_bot', x: 10, y: 10, budget: 99 })],
            [call('screen_click', { botId: 'budget_bot', x: -1, y: 10 })],
            [call('screen_click', { botId: 'budget_bot', x: 10, y: 10 })], null]),
          approve: async () => { approvals++; return false; } });
        assert.deepEqual(output.calls.map(c => c.code), ['BAD_ARGS', 'BAD_ARGS', 'DENIED']);
        assert.equal(approvals, 1); assert.equal(f.events.length, 0); assert.equal(f.remaining(), 1);
      } finally { f.close(); }
    });
  }
  await check('原生双击预留两次额度并发出带正确clickCount的两个完整点击', async () => {
    const f = await fixture({ click: 2 });
    try {
      await f.deps.screenAct('budget_bot', { type: 'click', x: 10, y: 10, clickCount: 2 }, { actionAuthority: f.authority, runId: 'run-one' });
      assert.deepEqual(f.events.filter(e => e.type === 'mouseDown').map(e => e.clickCount), [1, 2]);
      assert.deepEqual(f.events.filter(e => e.type === 'mouseUp').map(e => e.clickCount), [1, 2]);
      assert.equal(f.remaining(), 0); assert.equal(f.ledger.inspect(f.task.id).reservations[0].units, 2);
    } finally { f.close(); }
  });
  await check('派发前持久化失败阻止第一个原生输入', async () => {
    const f = await fixture();
    try {
      f.ledger._write = () => { throw new Error('disk unavailable'); };
      await assert.rejects(f.deps.screenAct('budget_bot', { type: 'click', x: 10, y: 10 }, { actionAuthority: f.authority, runId: 'run-one' }), { code: 'ACTION_LEDGER_UNAVAILABLE' });
      assert.equal(f.events.length, 0); assert.equal(f.screens.status('budget_bot').inputRevision, 0);
    } finally { f.close(); }
  });
  await check('接管使已排队旧动作失效，执行前不预留额度', async () => {
    const f = await fixture();
    try {
      const gate = deferred(); f.screens.sessions.get('budget_bot').queue = gate.promise;
      const pending = f.deps.screenAct('budget_bot', { type: 'click', x: 10, y: 10 }, { actionAuthority: f.authority, runId: 'run-one' });
      assert(f.screens.control('budget_bot', 'takeover').ok); gate.resolve();
      await assert.rejects(pending, error => ['STALE_SCREEN', 'SCREEN_TAKEN_OVER'].includes(error.code));
      assert.equal(f.remaining(), 1); assert.equal(f.events.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
    } finally { f.close(); }
  });
  await check('输入已发出后取消，迟到完成不返还额度', async () => {
    const f = await fixture({ type: 1 }), entered = deferred(), gate = deferred(), ctrl = new AbortController();
    try {
      f.wc.insertText = async value => { f.inserted.push(value); entered.resolve(); await gate.promise; };
      const pending = f.deps.screenAct('budget_bot', { type: 'type', text: 'private-value' }, { actionAuthority: f.authority, runId: 'run-one', signal: ctrl.signal });
      await entered.promise; ctrl.abort(); await assert.rejects(pending, { code: 'ABORTED' });
      assert.equal(f.remaining('type'), 0); gate.resolve(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.remaining('type'), 0); assert.equal(f.inserted.length, 1);
      const persisted = fs.readFileSync(path.join(f.dir, 'action-tasks.json'), 'utf8'); assert(!persisted.includes('private-value'));
    } finally { gate.resolve(); f.close(); }
  });
  await check('动作后观察失败保留派发证据和已用额度', async () => {
    const f = await fixture();
    try {
      f.wc.invalidate = () => {};
      const output = await runToolLoop({ messages: [], deps: f.deps, actionAuthority: f.authority, context: { runId: 'run-one' },
        callModel: scripted([[call('screen_click', { botId: 'budget_bot', x: 10, y: 10 })], null]), approve: async () => true });
      assert.equal(output.calls[0].ok, false); assert.equal(output.calls[0].actionApplied, true);
      assert.equal(f.remaining(), 0); assert.equal(f.events.filter(e => e.type === 'mouseDown').length, 1);
    } finally { f.close(); }
  });
  await check('输入派发后工具超时不返还额度，底层迟到结束不自动重发', async () => {
    const f = await fixture({ type: 1 }), entered = deferred(), gate = deferred();
    try {
      f.wc.insertText = async value => { f.inserted.push(value); entered.resolve(); await gate.promise; };
      const pending = runToolLoop({ messages: [], deps: f.deps, actionAuthority: f.authority, context: { runId: 'run-one' }, toolTimeoutMs: 20,
        callModel: scripted([[call('screen_type', { botId: 'budget_bot', text: 'one-shot' })]]), approve: async () => true });
      await entered.promise; const output = await pending;
      assert.equal(output.stop, 'tool-timeout'); assert.equal(output.calls[0].code, 'TIMEOUT'); assert.equal(output.calls[0].actionApplied, true);
      assert.equal(f.remaining('type'), 0); gate.resolve(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.remaining('type'), 0); assert.deepEqual(f.inserted, ['one-shot']);
    } finally { gate.resolve(); f.close(); }
  });
  return results;
}

module.exports = { run };
if (require.main === module) run().then(results => { console.log(results.join('\n')); if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1; });
