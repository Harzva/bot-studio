'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { ActionLedger, normalizeContract } = require('../src/action-ledger');
const { DesktopTools } = require('../src/desktop-tools');
const { ScreenManager } = require('../src/screen');
const { DesktopSteering } = require('../src/desktop-steering');
const { runToolLoop } = require('../src/tools');
const { checkActionCompletion } = require('../src/action-completion');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=', 'base64');
const image = () => ({ isEmpty: () => false, getSize: () => ({ width: 1280, height: 820 }), toPNG: () => PNG, resize: () => image() });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const call = (name, args) => ({ content: '', tool_calls: [{ id: 'native-once', type: 'function', function: { name, arguments: JSON.stringify({ botId: 'budget_bot', ...args }) } }] });

for (const mode of ['insertText', 'sendInputEvent', 'loadURL', 'prepareInput', 'capturePage', 'renderBarrier', 'condition']) {
  test('real desktop screen path drains raw ' + mode + ' before replacement and never retries its late action', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-steer-screen-'));
    const entered = deferred(), release = deferred(), executorReturned = deferred();
    const wc = new EventEmitter(), nativeCalls = [], win = { webContents: wc, url: '',
      loadURL: async url => { win.url = url; }, isDestroyed: () => false, on() {}, destroy() {}, show() {}, hide() {} };
    Object.assign(wc, { capturePage: async () => image(), executeJavaScript: async () => undefined,
      invalidate: () => wc.emit('paint', {}, {}, image()), getURL: () => win.url, getTitle: () => 'owned native fixture',
      stop() {}, setWindowOpenHandler() {}, session: { on() {}, removeListener() {}, setPermissionRequestHandler() {},
        setPermissionCheckHandler() {}, setDevicePermissionHandler() {} }, sendInputEvent() {}, insertText: async () => {} });
    const screens = new ScreenManager({ dir, createWindow: () => win, postInputFrameWaitMs: 100 });
    const coordinator = new DesktopSteering({ dir: path.join(dir, 'steering') });
    let nativeSettled = false, newStarts = 0;
    try {
      assert.equal((await screens.navigate('budget_bot', 'http://127.0.0.1/owned-initial')).ok, true);
      const observations = new Map(), touched = new Set();
      const desktop = new DesktopTools({ screens, getState: () => ({ primaryBotId: 'budget_bot', bots: [{ id: 'budget_bot' }] }),
        claimScreen() {}, store: {}, changed() {} });
      const deps = desktop.depsFor('budget_bot', observations, touched);
      await deps.screenCapture('budget_bot', {});
      const hold = async input => { nativeCalls.push(input); entered.resolve(); await release.promise; nativeSettled = true; };
      if (mode === 'loadURL') win.loadURL = async url => { await hold(url); win.url = url; };
      else if (mode === 'capturePage') wc.capturePage = async () => { await hold('capture'); return image(); };
      else if (mode === 'renderBarrier' || mode === 'condition') wc.executeJavaScript = async script => { await hold(script); return { matched: true }; };
      else wc[mode] = hold;
      const inputType = mode === 'sendInputEvent' ? 'scroll' : 'type';
      const ledger = new ActionLedger(dir), contract = normalizeContract({ rules: [{ screenBotId: 'budget_bot', limits: { [inputType]: 1 } }],
        ...(mode === 'condition' ? { postconditions: [{ screenBotId: 'budget_bot', kind: 'text-includes', text: 'owned confirmation' }] } : {}) });
      const task = ledger.open({ botId: 'budget_bot', sourceMessageId: 'source-old', runId: 'old', contract });
      const actionAuthority = { preflight: input => ledger.preflight(task.id, input),
        reserve: input => ledger.reserve(task.id, { ...input, runId: 'old' }), settle: (id, result) => ledger.settle(task.id, id, result) };
      const tool = mode === 'loadURL' ? call('screen_open', { url: 'http://127.0.0.1/owned-next' }) : mode === 'sendInputEvent'
        ? call('screen_scroll', { dy: 120 }) : mode === 'capturePage' ? call('screen_capture', {}) : call('screen_type', { text: 'owned once' });
      await coordinator.ready();
      const old = await coordinator.start({ botId: 'budget_bot', streamId: 'old', sourceMessageId: 'source-old' }, async turn => {
        let modelCalls = 0;
        try {
          if (mode === 'condition') return await checkActionCompletion({ task: ledger.inspect(task.id), screens, observations, assertScope() {},
            signal: turn.signal, trackDependency: turn.trackDependency });
          return await runToolLoop({ messages: [{ role: 'user', content: 'owned native action' }], deps, actionAuthority,
          context: { runId: 'old' }, signal: turn.signal, trackDependency: turn.trackDependency,
          approve: async () => true, callModel: async () => { assert.equal(modelCalls++, 0, 'old action is never replayed'); return tool; } }); }
        finally { executorReturned.resolve(); }
      });
      await entered.promise;
      const next = await coordinator.steer({ botId: 'budget_bot', streamId: 'new', expectedStreamId: 'old', requestId: 'new-request', sourceMessageId: 'source-new' },
        async () => { newStarts++; assert.equal(nativeSettled, true); });
      await executorReturned.promise; await tick(); await coordinator.queue; await coordinator.queue;
      assert.equal(newStarts, 0, 'abort-raced screen return is not native completion');
      assert.equal(nativeSettled, false); assert.equal(nativeCalls.length, 1);
      release.resolve();
      assert.equal((await old.completion).status, 'superseded'); assert.equal((await next.completion).status, 'succeeded');
      assert.equal(newStarts, 1); assert.equal(nativeCalls.length, 1);
      const inputDispatched = ['insertText', 'sendInputEvent', 'renderBarrier'].includes(mode);
      assert.equal(ledger.inspect(task.id).remaining.find(item => item.type === inputType).remaining, inputDispatched ? 0 : 1);
    } finally { release.resolve(); await coordinator.close(); screens.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
