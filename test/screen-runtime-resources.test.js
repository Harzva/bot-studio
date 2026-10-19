'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { ScreenRunHolds } = require('../src/screen-run-holds');
const { screenResourceOptions } = require('../src/screen-resource-config');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { NodeRuntime } = require('../node/runtime');
const { DesktopTools } = require('../src/desktop-tools');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
  const end = Date.now() + 4000;
  while (Date.now() < end) { const result = fn(); if (result) return result; await delay(5); }
  throw Error('resource fixture timed out');
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('host resource environment has bounded explicit integers and no silent unlimited fallback', () => {
  assert.deepEqual(screenResourceOptions({}), {});
  assert.deepEqual(screenResourceOptions({ OPENBOT_MAX_SCREENS: '2', OPENBOT_SCREEN_IDLE_MS: '300000', OPENBOT_SCREEN_WAIT_MS: '120000' }),
    { maxScreens: 2, idleMs: 300000, waitMs: 120000 });
  for (const [key, max] of [['OPENBOT_MAX_SCREENS', 64], ['OPENBOT_SCREEN_IDLE_MS', 86400000], ['OPENBOT_SCREEN_WAIT_MS', 3600000]]) {
    for (const bad of ['', '0', '-1', '1.5', ' 2', '02', 'NaN', null, 2, String(max + 1)]) {
      assert.throws(() => screenResourceOptions({ [key]: bad }), error => error.code === 'BAD_SCREEN_RESOURCE_CONFIG');
    }
  }
});

test('run holds do not acquire resources and release only the owning run once', () => {
  const calls = [], releases = [];
  const holds = new ScreenRunHolds(() => ({ hold(bot, run) { calls.push([bot, run]); return () => releases.push([bot, run]); } }));
  holds.touch('run1', 'alpha'); holds.touch('run1', 'alpha'); holds.touch('run1', 'beta'); holds.touch('run2', 'alpha');
  assert.equal(calls.length, 3);
  holds.release('run1'); holds.release('run1');
  assert.deepEqual(releases, [['alpha', 'run1'], ['beta', 'run1']]);
  assert.equal(holds.byRun.size, 1);
  holds.release('run2'); assert.equal(holds.byRun.size, 0);
});

test('DesktopTools passes an independent post-wait permission gate without dispatching navigation', async () => {
  const state = { primaryBotId: 'brain', bots: [{ id: 'brain' }, { id: 'worker', toolsEnabled: true }] };
  const gate = deferred(); let resourceStarts = 0, dispatches = 0, entered = false;
  const tools = new DesktopTools({ getState: () => state, screens: {
    async navigate(_id, _url, options) {
      assert.equal(options.holderId, 'owned_run');
      entered = true; await gate.promise;
      options.beforeAcquire();
      resourceStarts++; options.beforeDispatch(); dispatches++;
      return { ok: true };
    }
  } });
  const opening = tools.depsFor('brain', new Map(), new Set()).screenOpen('worker', 'http://owned.test/', { runId: 'owned_run' });
  await until(() => entered); state.bots[1].toolsEnabled = false; gate.resolve();
  await assert.rejects(opening, error => error.code === 'SCREEN_PERMISSION_DENIED');
  assert.equal(resourceStarts, 0); assert.equal(dispatches, 0);
});

function bot(id) { return { id, name: id, model: 'owned-fixture', providerId: 'owned', toolsEnabled: true,
  harness: 'legacy', messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } }; }

function fixture({ maxScreens = 1, idleMs = 20, delayAlphaClose = false, runAgentTask } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-resource-runtime-'));
  const runtime = new NodeRuntime({ home, startChannels: false });
  runtime.replaceState({ primaryBotId: 'alpha', bots: [bot('alpha'), bot('beta'), bot('gamma')], shared: { files: [], skills: [] } });
  runtime.config.upsertProfile({ id: 'owned', name: 'Owned fixture', apiKey: 'fixture-only-no-network', baseUrl: 'http://127.0.0.1:1/v1', model: 'owned-fixture' });
  const windows = new Map(), alphaGate = deferred();
  const manager = new ScreenManager({ dir: home, maxScreens, idleMs, waitMs: 2000, postInputFrameWaitMs: 10,
    createWindow(id) {
      let url = '', confirmed = false;
      const win = new EventEmitter(), wc = new EventEmitter(), closed = deferred();
      const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 820 }), toPNG: () => Buffer.from('FIXTURE_PNG') };
      image.resize = () => image;
      Object.assign(wc, { session: new EventEmitter(), getURL: () => url, getTitle: () => id,
        capturePage: async () => image, stop() {}, executeJavaScript: async () => undefined,
        sendInputEvent() {},
        invalidate: () => wc.emit('paint', {}, image), setWindowOpenHandler() {} });
      Object.assign(win, { webContents: wc, loadURL: async value => { url = value; }, isDestroyed: () => !!win.closed,
        hide() {}, show() {}, whenClosed: () => closed.promise,
        destroy() {
          if (win.closed) return closed.promise;
          win.closed = true; win.emit('closed');
          const finish = () => { confirmed = true; closed.resolve(); };
          if (delayAlphaClose && id === 'alpha') alphaGate.promise.then(finish); else finish();
          return closed.promise;
        }, physicalClosed: () => confirmed });
      windows.set(id, win); return win;
    } });
  const screens = new BrowserScreenDriver({ manager });
  const execution = runtime.enableExecution({ screens, ...(runAgentTask ? { runAgentTask } : {}) });
  const sessionId = execution.openSession({ clientId: 'owned-resource-client' }).sessionId;
  const open = (id, sid = sessionId) => execution.screen(id, 'open', { ...screens.status(id), sessionId: sid, url: 'http://owned.test/' });
  return { home, runtime, manager, screens, execution, windows, sessionId, open, alphaGate,
    async close() { alphaGate.resolve(); await runtime.stop(); fs.rmSync(home, { recursive: true, force: true }); } };
}

test('Node human opens share the same budget and a full budget never schedules a hidden third window', async () => {
  const f = fixture({ idleMs: 1000 });
  try {
    assert.equal((await f.open('alpha')).ok, true);
    const rejected = await f.open('beta');
    assert.equal(rejected.ok, false); assert.equal(rejected.code, 'SCREEN_CAPACITY');
    assert.equal(f.windows.size, 1); assert.equal(f.manager.resources().queued, 0);
    assert.equal(f.runtime.state.bots.length, 3); assert.equal(f.execution.board.list().length, 0);
  } finally { await f.close(); }
});

test('expired Node human protection can idle-release, while a live run hold survives model/control waiting', async () => {
  const f = fixture();
  try {
    assert.equal((await f.open('alpha')).ok, true);
    f.execution.resourceHolds.touch('active_run', 'alpha');
    f.execution.expire('owned disconnect');
    await delay(65);
    assert.equal(f.manager.resources().inUse, 1);
    assert.equal(f.screens.status('alpha').running, true);
    f.execution.resourceHolds.release('active_run');
    await until(() => f.manager.resources().inUse === 0);
    assert.equal(f.screens.status('alpha').running, false);
    assert.equal(f.runtime.store.load().bots.length, 3, 'resource release does not delete identities');
  } finally { await f.close(); }
});

for (const command of ['capture', 'input', 'open']) test('reconnected human ' + command + ' restores protection without pinning status polling', async () => {
  const f = fixture({ idleMs: 1000 });
  try {
    await f.open('alpha'); f.execution.expire('owned disconnect');
    const replacement = f.execution.openSession({ clientId: 'owned-reconnect' });
    const sessionId = replacement.sessionId;
    await assert.rejects(f.execution.screen('alpha', 'capture', { sessionId: f.sessionId }), /连接/);
    const target = f.screens.status('alpha');
    const request = Object.fromEntries(['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'].map(key => [key, target[key]]));
    const result = await f.execution.screen('alpha', command, { ...request, sessionId,
      ...(command === 'input' ? { action: { type: 'key', key: 'Enter' } } : {}),
      ...(command === 'open' ? { url: 'http://owned.test/reconnected' } : {}) });
    assert.equal(result.ok, true, JSON.stringify(result));
    await delay(30);
    let betaStarted = false;
    const controller = new AbortController();
    const waiting = f.screens.navigate('beta', 'http://owned.test/', { actor: 'agent', signal: controller.signal }).then(result => { betaStarted = result.ok; return result; });
    await until(() => f.manager.resources().queued === 1);
    assert.equal(f.screens.status('alpha').running, true); assert.equal(betaStarted, false);
    controller.abort(); assert.equal((await waiting).code, 'ABORTED');
    f.execution.expire('owned second disconnect');
    const next = f.execution.openSession({ clientId: 'owned-status-only' });
    await f.execution.screen('alpha', 'status', { sessionId: next.sessionId });
    // A status-only reconnect must leave the disconnected screen reclaimable.
    const beta = await f.screens.navigate('beta', 'http://owned.test/');
    assert.equal(beta.ok, true); assert.equal(f.screens.status('alpha').running, false);
  } finally { await f.close(); }
});

test('real Node task holds an existing screen before its first tool and releases on cancellation', async () => {
  const entered = deferred(), aborted = deferred(), settle = deferred();
  const f = fixture({ runAgentTask: async options => {
    await options.beforeModel({ messages: [], signal: options.signal });
    entered.resolve();
    await new Promise(resolve => {
      const stop = () => { aborted.resolve(); resolve(); };
      if (options.signal.aborted) stop(); else options.signal.addEventListener('abort', stop, { once: true });
    });
    await settle.promise;
    throw Object.assign(Error('owned canceled model wait'), { name: 'AbortError' });
  } });
  try {
    await f.screens.navigate('beta', 'http://owned.test/');
    const submitted = f.execution.submit({ sessionId: f.sessionId, requestId: 'owned_thinking_request', botId: 'beta', mode: 'browser', instruction: '观察现有页面' });
    await entered.promise;
    await delay(65);
    assert.equal(f.screens.status('beta').running, true, 'model wait is not idle');
    assert.equal(f.execution.resourceHolds.byRun.size, 1);
    const controller = new AbortController();
    const waiting = f.screens.navigate('gamma', 'http://owned.test/', { actor: 'agent', signal: controller.signal });
    await until(() => f.manager.resources().queued === 1);
    assert.equal(f.windows.has('gamma'), false, 'active thinking screen is not pressure-reclaimed');
    controller.abort(); assert.equal((await waiting).code, 'ABORTED');
    f.execution.board.cancel(submitted.task.id);
    await aborted.promise; await delay(30);
    assert.equal(f.execution.resourceHolds.byRun.size, 1, 'canceled runner still settling retains its hold');
    assert.equal(f.screens.status('beta').running, true);
    settle.resolve();
    await until(() => f.execution.resourceHolds.byRun.size === 0);
    await until(() => f.manager.resources().inUse === 0);
    assert.equal(f.execution.board.get(submitted.task.id).status, 'canceled');
    assert.equal(f.runtime.store.load().bots.length, 3);
  } finally { settle.resolve(); await f.close(); }
});

test('queued Node navigation cannot reuse an approved action after the control session is replaced', async () => {
  let entered = false;
  const f = fixture({ delayAlphaClose: true, idleMs: 1000, runAgentTask: async options => {
    const decision = await options.approve({ id: 'owned_call', name: 'screen_open', risk: 'confirm', args: { botId: 'beta', url: 'http://owned.test/' } });
    assert.equal(decision.ok, true);
    entered = true;
    return options.deps.screenOpen('beta', 'http://owned.test/', { ...options.context, signal: options.signal, approvalId: decision.approvalId });
  } });
  try {
    assert.equal((await f.open('alpha')).ok, true);
    const submitted = f.execution.submit({ sessionId: f.sessionId, requestId: 'owned_queued_request', botId: 'beta', mode: 'browser', instruction: '只打开本屏' });
    const approval = await until(() => f.execution.pendingApprovals()[0]);
    f.execution.decide({ sessionId: f.sessionId, id: approval.id, decision: 'approve' });
    await until(() => entered && f.manager.resources().queued === 1);
    f.execution.expire('owned disconnect');
    await until(() => f.manager.resources().closing === 1);
    const replacement = f.execution.openSession({ clientId: 'owned-replacement' });
    assert.notEqual(replacement.sessionId, f.sessionId);
    f.alphaGate.resolve();
    await until(() => f.execution.board.get(submitted.task.id).status === 'failed');
    assert.match(f.execution.board.get(submitted.task.id).error, /原授权连接已失效/);
    assert.equal(f.windows.has('beta'), false, 'no window/profile created for old approval');
    assert.equal(f.execution.board.list().length, 1, 'resource recovery never resubmits the task');
    assert.equal(f.execution.resourceHolds.byRun.size, 0);
  } finally { await f.close(); }
});

test('Node close failure is reported and an explicit retry can finish cleanup', async () => {
  const f = fixture({ idleMs: 1000 });
  try {
    let attempts = 0;
    f.screens.shutdown = async () => { if (++attempts === 1) throw Error('owned close failure'); };
    await assert.rejects(f.execution.close(), /owned close failure/);
    assert.equal(f.execution.closed, true);
    await f.execution.close();
    assert.equal(attempts, 2);
  } finally { await f.close(); }
});
