'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { registerBrowserWorkbench } = require('../src/browser-workbench');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-manager-'));
  const windows = new Map(), inputs = [], uploads = [];
  let serial = 0;
  const manager = new ScreenManager({ dir, maxScreens: 2, createWindow(botId) {
    let url = '';
    const wc = new EventEmitter(), win = new EventEmitter();
    Object.assign(wc, { getURL: () => url, getTitle: () => botId, stop() {}, setWindowOpenHandler() {}, session: new EventEmitter(),
      browserSnapshot: async options => { options.assertActive(); return { ok: true, snapshotId: 'snapshot_' + botId + '_' + ++serial,
        pageId: 'page_' + botId, documentId: 'document_' + botId, nodes: [{ ref: 'ref_' + botId, role: 'button', name: 'Submit' }], text: 'Submit' }; },
      browserAction: async (action, options) => { options.assertActive(); options.beforeDispatch(action); inputs.push({ botId, action }); return { ok: true }; },
      browserTabs: async () => ({ tabs: [{ pageId: 'page_' + botId }] }), browserFiles: async () => ({ files: [] }),
      registerBrowserUpload: async (_file, metadata) => { uploads.push(metadata); return { artifactId: 'artifact_' + botId }; } });
    Object.assign(win, { webContents: wc, loadURL: async next => { url = next; wc.emit('did-navigate', {}, next); },
      isDestroyed: () => !!win.closed, destroy() { win.closed = true; win.emit('closed'); }, hide() {}, show() {} });
    windows.set(botId, win); return win;
  } });
  const driver = new BrowserScreenDriver({ manager, hostId: 'local_00000000-0000-4000-8000-000000000001' });
  for (const id of ['alpha', 'beta']) assert.equal((await manager.navigate(id, 'https://owned.test/' + id)).ok, true);
  return { manager, driver, windows, inputs, uploads,
    close: async () => { await manager.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const inputOptions = (observation, other = {}) => ({ actor: 'agent', generation: observation.generation, inputRevision: observation.inputRevision, ...other });
const action = observation => ({ type: 'click', ref: 'ref_' + observation.botId, snapshotId: observation.snapshotId });

test('only a valid Agent DOM snapshot grants element input and is bound to host/Bot/profile', async () => {
  const f = await fixture();
  try {
    const human = await f.driver.browserSnapshot('alpha', { actor: 'human' });
    assert.equal((await f.driver.browserAct('alpha', action(human), inputOptions(human))).code, 'SCREEN_NEEDS_OBSERVATION');
    const alpha = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    const beta = await f.driver.browserSnapshot('beta', { actor: 'agent' });
    assert.equal(alpha.observationSource, 'browser-dom');
    assert.equal(alpha.browserKey.botId, 'alpha');
    assert.equal(alpha.browserKey.hostId, f.driver.describe().hostId);
    assert.notEqual(alpha.sessionId, beta.sessionId);
    const foreign = await f.driver.browserAct('beta', { ...action(beta), snapshotId: alpha.snapshotId }, inputOptions(beta));
    assert.equal(foreign.code, 'STALE_BROWSER_SNAPSHOT');
    assert.equal((await f.driver.browserAct('alpha', action(alpha), inputOptions(alpha))).ok, true);
    assert.equal(f.inputs.length, 1);
    assert.equal((await f.driver.browserAct('alpha', action(alpha), inputOptions(alpha))).code, 'SCREEN_NEEDS_OBSERVATION');
  } finally { await f.close(); }
});

test('driver refuses every unsupported workspace-instance identity before reaching personal profile', async () => {
  const f = await fixture();
  try {
    for (const extra of [{ scope: 'workspace' }, { workspaceId: 'space_a' }, { spaceId: 'space_a' },
      { browserInstanceId: 'instance_a' }, { orgSpaceId: 'space_a' }, { instanceId: 'instance_a' }]) {
      assert.throws(() => f.driver.browserSnapshot('alpha', { actor: 'agent', ...extra }), { code: 'BROWSER_SCOPE_UNAVAILABLE' });
    }
    assert.throws(() => f.driver.browserSnapshot('alpha', { actor: 'agent', hostId: 'local_00000000-0000-4000-8000-000000000002' }), { code: 'UNKNOWN_EXECUTION_HOST' });
    assert.equal(f.inputs.length, 0);
  } finally { await f.close(); }
});

for (const event of ['did-navigate', 'did-navigate-in-page']) test(event + ' invalidates existing references and pending snapshots', async () => {
  const f = await fixture();
  const release = deferred();
  try {
    const observed = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    const wc = f.windows.get('alpha').webContents;
    wc.emit(event, {}, 'https://owned.test/changed');
    assert.equal((await f.driver.browserAct('alpha', action(observed), inputOptions(observed))).ok, false);
    const enter = deferred();
    wc.browserSnapshot = async options => { enter.resolve(); await release.promise; options.assertActive(); return { ok: true, snapshotId: 'late', nodes: [] }; };
    const pending = f.driver.browserSnapshot('alpha', { actor: 'agent' });
    await enter.promise;
    wc.emit(event, {}, 'https://owned.test/again');
    release.resolve();
    assert.equal((await pending).code, 'STALE_BROWSER_SNAPSHOT');
    assert.equal(f.inputs.length, 0);
  } finally { release.resolve(); await f.close(); }
});

test('a later fresh snapshot cannot make an old snapshot identifier valid again', async () => {
  const f = await fixture();
  try {
    const first = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    const second = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    assert.notEqual(first.snapshotId, second.snapshotId);
    assert.equal((await f.driver.browserAct('alpha', action(first), inputOptions(second))).code, 'STALE_BROWSER_SNAPSHOT');
    assert.equal((await f.driver.browserAct('alpha', action(second), inputOptions(second))).ok, true);
    assert.equal(f.inputs.length, 1);
  } finally { await f.close(); }
});

test('takeover invalidates queued and active-before-dispatch DOM actions immediately', async () => {
  const f = await fixture();
  const enter = deferred(), release = deferred();
  try {
    const observed = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    f.windows.get('alpha').webContents.browserAction = async (native, options) => {
      enter.resolve(); await release.promise; options.beforeDispatch(native); f.inputs.push(native); return { ok: true };
    };
    const active = f.driver.browserAct('alpha', action(observed), inputOptions(observed));
    await enter.promise;
    const queued = f.driver.browserAct('alpha', action(observed), inputOptions(observed));
    f.driver.control('alpha', 'takeover');
    release.resolve();
    assert.equal((await active).ok, false);
    assert.equal((await queued).code, 'STALE_SCREEN');
    assert.equal(f.inputs.length, 0);
    f.driver.control('alpha', 'release');
    assert.equal((await f.driver.browserAct('alpha', action(observed), inputOptions(observed))).ok, false);
    const fresh = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    assert.notEqual(fresh.generation, observed.generation);
  } finally { release.resolve(); await f.close(); }
});

test('cancel after dispatch returns uncertainty while holding the physical queue until the backend settles', async () => {
  const f = await fixture();
  const enter = deferred(), release = deferred();
  try {
    const observed = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    let physicallySettled = false, reads = 0;
    f.windows.get('alpha').webContents.browserAction = async (native, options) => {
      options.beforeDispatch(native); f.inputs.push(native); enter.resolve(); await release.promise; physicallySettled = true; return { ok: true };
    };
    f.windows.get('alpha').webContents.browserTabs = async () => { reads++; assert.equal(physicallySettled, true); return { tabs: [] }; };
    const controller = new AbortController(), dependencies = [];
    const pending = f.driver.browserAct('alpha', action(observed), inputOptions(observed, { signal: controller.signal, trackDependency: promise => dependencies.push(promise) }));
    await enter.promise;
    controller.abort();
    const canceled = await pending;
    assert.equal(canceled.ok, false);
    assert.equal(canceled.actionApplied, true);
    const next = f.driver.browserTabs('alpha', { actor: 'human' });
    await tick();
    assert.equal(reads, 0);
    assert.equal(physicallySettled, false);
    assert.ok(dependencies.length > 0);
    release.resolve();
    assert.equal((await next).ok, true);
    assert.equal(reads, 1);
    assert.equal(f.inputs.length, 1);
    await Promise.allSettled(dependencies);
  } finally { release.resolve(); await f.close(); }
});

test('human upload registration queued before handback is rejected without invoking storage', async () => {
  const f = await fixture();
  const enter = deferred(), release = deferred();
  try {
    f.driver.control('alpha', 'takeover');
    f.windows.get('alpha').webContents.browserTabs = async options => { enter.resolve(); await release.promise; options.assertActive(); return { tabs: [] }; };
    const hold = f.driver.browserTabs('alpha', { actor: 'human' });
    await enter.promise;
    let reservations = 0;
    const pending = f.driver.registerBrowserUpload('alpha', '/unused', { name: 'unused.txt' }, { actor: 'human', beforeDispatch: () => { reservations++; } });
    f.driver.control('alpha', 'release'); release.resolve();
    await hold;
    assert.equal((await pending).code, 'STALE_SCREEN');
    assert.equal(reservations, 0);
    assert.equal(f.uploads.length, 0);
  } finally { release.resolve(); await f.close(); }
});

for (const type of ['tab', 'dialog']) test(type + ' dispatch with no backend receipt preserves unknown state and requires observation', async () => {
  const f = await fixture();
  try {
    const observed = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    f.windows.get('alpha').webContents.browserAction = async (native, options) => { options.beforeDispatch(native); f.inputs.push(native); };
    const result = await f.driver.browserAct('alpha', { type, snapshotId: observed.snapshotId }, inputOptions(observed));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BROWSER_RESULT_UNKNOWN');
    assert.equal(result.actionApplied, true);
    assert.equal(result.requiresObservation, true);
    assert.equal(f.inputs.length, 1);
    assert.equal((await f.driver.browserAct('alpha', action(observed), inputOptions(observed))).ok, false);
  } finally { await f.close(); }
});

test('malformed empty DOM snapshot cannot grant Agent input authority', async () => {
  const f = await fixture();
  try {
    f.windows.get('alpha').webContents.browserSnapshot = async () => ({ ok: true });
    const observed = await f.driver.browserSnapshot('alpha', { actor: 'agent' });
    assert.equal(observed.ok, false);
    assert.equal(f.manager.sessions.get('alpha').observedGeneration, null);
    assert.equal(f.manager.sessions.get('alpha').browserObservation || null, null);
    assert.equal(f.inputs.length, 0);
  } finally { await f.close(); }
});

function workbench(f, extra = {}) {
  const handlers = new Map(), embedded = [];
  const hostWindow = { isDestroyed: () => false, getContentBounds: () => ({ width: 1200, height: 900 }), webContents: { getZoomFactor: () => 1 } };
  for (const [id, win] of f.windows) win.embed = (host, bounds) => embedded.push({ id, win, host, bounds });
  registerBrowserWorkbench({ handle: (name, fn) => handlers.set(name, fn), screens: f.driver, manager: f.manager,
    getWindow: () => hostWindow, bot: id => { if (!f.windows.has(id)) throw Object.assign(new Error('unknown bot'), { code: 'NOT_FOUND' }); },
    isRemote: () => false, remote: {}, assertOpen() {},
    assertTarget: (_id, target) => {
      if (target.hostId !== undefined && target.hostId !== f.driver.describe().hostId) throw Object.assign(new Error('wrong host'), { code: 'UNKNOWN_EXECUTION_HOST' });
    }, dialog: {}, audit() {}, ...extra });
  return { handlers, embedded, hostWindow };
}

test('watching workbench state leaves Agent ownership and observation authority unchanged', async () => {
  const f = await fixture();
  try {
    const w = workbench(f), before = f.driver.status('alpha');
    const state = await w.handlers.get('browser:command')({}, { botId: 'alpha', command: { type: 'state' } });
    assert.equal(state.ok, true);
    assert.equal(state.owner, 'agent');
    assert.equal(state.generation, before.generation);
    assert.equal(f.manager.sessions.get('alpha').observedGeneration, null);
    assert.equal(w.embedded.length, 0);
  } finally { await f.close(); }
});

test('workbench state validates the requested host rather than silently reading a local profile', async () => {
  const f = await fixture();
  try {
    const w = workbench(f);
    const result = await w.handlers.get('browser:command')({}, { botId: 'alpha', hostId: 'wrong_host', command: { type: 'state' } });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNKNOWN_EXECUTION_HOST');
  } finally { await f.close(); }
});

test('workbench only embeds the same live browser after explicit human takeover', async () => {
  const f = await fixture();
  try {
    const w = workbench(f), bounds = { x: 0, y: 100, width: 900, height: 600 };
    const request = { botId: 'alpha', bounds };
    assert.equal((await w.handlers.get('browser:embed')({}, request)).code, 'SCREEN_NOT_TAKEN_OVER');
    assert.equal(w.embedded.length, 0);
    f.driver.control('alpha', 'takeover');
    const result = await w.handlers.get('browser:embed')({}, request);
    assert.equal(result.embedded, true);
    assert.equal(w.embedded[0].win, f.windows.get('alpha'));
    assert.equal(w.embedded[0].host, w.hostWindow);
    assert.equal(f.manager.sessions.get('alpha').visible, true);
    assert.equal((await w.handlers.get('browser:embed')({}, { ...request, bounds: { ...bounds, width: 2000 } })).code, 'BAD_BROWSER_BOUNDS');
    f.driver.control('alpha', 'release');
    assert.equal(f.manager.sessions.get('alpha').visible, false);
  } finally { await f.close(); }
});

test('workbench error projection preserves an already applied remote command', async () => {
  const f = await fixture();
  try {
    const w = workbench(f, { isRemote: () => true,
      remote: { screen: async () => { throw Object.assign(new Error('connection lost after dispatch'), { code: 'REMOTE_DISCONNECTED', actionApplied: true }); } } });
    const result = await w.handlers.get('browser:command')({}, { botId: 'alpha', command: { type: 'reload' } });
    assert.equal(result.ok, false);
    assert.equal(result.actionApplied, true);
    assert.equal(result.requiresObservation, true);
  } finally { await f.close(); }
});
