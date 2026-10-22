'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { MacAppCapture } = require('../plugins/desktop-capture/lib/app-observation-macos.cjs');
const app = (pid, name = 'Same name') => ({ pid, name, bundle: 'test.app.' + pid, launchDate: 1000 + pid });
const entry = (pid, windowId, windowTitle = 'Window') => ({ app: app(pid), windowId, windowTitle });
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-observation-test-'));
  const state = { permission: 'granted', entries: [entry(10, 101, 'First'), entry(10, 102, 'Second'), entry(20, 201, 'Third')],
    now: 1000, calls: [], processes: [], ...options };
  function spawn(command, args) {
    const child = new EventEmitter();
    Object.assign(child, { pid: 2000 + state.processes.length, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, signals: [] });
    state.processes.push(child); state.calls.push({ command, args });
    let closed = false;
    child.finish = (code = 0, signal = null) => { if (!closed) { closed = true; child.emit('close', code, signal); } };
    child.kill = signal => { child.killed = true; child.signals.push(signal); if (!state.ignoreAll && !(state.ignoreTerm && signal === 'SIGTERM')) setImmediate(() => child.finish(null, signal)); return true; };
    child.json = value => child.stdout.write(JSON.stringify(value) + '\n');
    child.stdin.on('finish', () => setImmediate(async () => {
      if (closed) return;
      if (args[3] === 'list') {
        state.listChild = child;
        if (!state.heldList) { child.json({ applications: state.entries }); child.finish(); }
      } else if (args[3] === 'query') {
        const req = JSON.parse(args[4]); (state.queries ||= []).push(req);
        const found = state.entries.find(item => item.windowId === req.windowId && item.app.pid === req.app.pid && item.app.bundle === req.app.bundle && item.app.launchDate === req.app.launchDate);
        child.json(found ? { app: found.app, windowId: found.windowId } : { error: 'window-unavailable' }); child.finish();
      } else {
        state.captureChild = child;
        if (!state.heldPixels) {
          if (state.afterPixels) state.afterPixels();
          await fs.writeFile(args.at(-1), 'mock-png'); child.finish();
        }
      }
    }));
    return child;
  }
  const electron = { systemPreferences: { getMediaAccessStatus: () => state.permission },
    screen: { getCursorScreenPoint: () => ({ x: -50, y: 50 }), getDisplayNearestPoint: () => ({ id: 2, label: 'Test display', bounds: { x: -1440, y: 0, width: 1440, height: 900 } }) },
    nativeImage: { createFromBuffer: bytes => ({ isEmpty: () => !bytes.length, bytes }) } };
  const capture = new MacAppCapture({ electron, ownPid: 900, platform: 'darwin', spawnProcess: spawn, tempRoot: root, now: () => state.now, ...options.captureOptions });
  t.after(async () => { await capture.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { capture, state, root };
}
async function waitFor(fn) { for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 2)); } throw Error('condition timeout'); }
test('start loads source without watcher; listing is ordered, opaque, stable, and has no pixels', async t => {
  const { capture, state } = await fixture(t);
  await capture.start(); assert.equal(state.calls.length, 0);
  assert.deepEqual(capture.status(), { supported: true, screenPermission: 'granted' });
  const first = await capture.listApplications(), second = await capture.listApplications();
  assert.equal(first.ok, true); assert.deepEqual(first, second);
  assert.deepEqual(first.applications.map(item => item.windowTitle), ['First', 'Second', 'Third']);
  for (const target of first.applications) { assert.match(target.targetId, /^[a-f0-9]{32}$/); assert.deepEqual(Object.keys(target).sort(), ['name', 'targetId', 'windowTitle']); }
  assert.equal(new Set(first.applications.map(item => item.targetId)).size, 3);
  assert.ok(state.calls.every(call => call.command === '/usr/bin/osascript' && call.args[3] === 'list'));
});
test('explicit selection distinguishes same-name apps and multiple windows of one app', async t => {
  const { capture, state } = await fixture(t);
  const { applications } = await capture.listApplications();
  for (const [index, windowId, pid] of [[1, 102, 10], [2, 201, 20]]) {
    const result = await capture.capture('application', { targetId: applications[index].targetId });
    assert.equal(result.metadata.windowId, windowId); assert.equal(result.metadata.source, 'application');
    assert.equal(state.queries.at(-1).app.pid, pid); assert.equal(state.queries.at(-1).windowId, windowId);
  }
});
test('closed selected window never falls back to another window in the same app', async t => {
  const { capture, state } = await fixture(t);
  const { applications } = await capture.listApplications(); state.entries.shift();
  await assert.rejects(capture.capture('application', { targetId: applications[0].targetId }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  assert.equal(state.queries[0].windowId, 101); assert.equal(state.captureChild, undefined);
});
test('replaced identity or window after capture fails and removes private pixels', async t => {
  const { capture, state, root } = await fixture(t, { afterPixels: () => { state.entries[0].app = { ...state.entries[0].app, launchDate: 9999 }; } });
  const { applications } = await capture.listApplications();
  await assert.rejects(capture.capture('application', { targetId: applications[0].targetId }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  assert.equal(state.queries[1].windowId, 101); assert.deepEqual(await fs.readdir(root), []);
});
test('forged, missing, expired target IDs and removed previous-app source fail without pixels', async t => {
  const { capture, state } = await fixture(t);
  const { applications } = await capture.listApplications();
  for (const targetId of [undefined, 'a'.repeat(32), '../file']) await assert.rejects(capture.capture('application', { targetId }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  await assert.rejects(capture.capture('previous-app'), { code: 'APP_OBSERVATION_INVALID' });
  state.now += 10 * 60 * 1000;
  await assert.rejects(capture.capture('application', { targetId: applications[0].targetId }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  assert.equal(state.calls.length, 1);
});
test('target capability store is bounded and list responses are capped', async t => {
  const { capture, state } = await fixture(t);
  for (let batch = 0; batch < 3; batch++) { state.entries = Array.from({ length: 100 }, (_, i) => entry(10, 1000 + 100 * batch + i)); await capture.listApplications(); }
  assert.equal(capture.targets.size, 256);
  state.entries.push(entry(10, 9999));
  await assert.rejects(capture.listApplications(), { code: 'APP_OBSERVATION_PROTOCOL' });
  assert.equal(capture.targets.size, 256);
});
test('denied permission prevents listing and all pixel processes', async t => {
  const { capture, state } = await fixture(t, { permission: 'denied' });
  await assert.rejects(capture.listApplications(), { code: 'APP_OBSERVATION_PERMISSION_REQUIRED' });
  await assert.rejects(capture.capture('screen'), { code: 'APP_OBSERVATION_PERMISSION_REQUIRED' });
  assert.equal(state.calls.length, 0);
});
test('listing runs authority guards before metadata and before publishing targets', async t => {
  const { capture, state } = await fixture(t);
  let calls = 0;
  await assert.rejects(capture.listApplications({ guard: () => { if (++calls === 2) throw Object.assign(Error('revoked'), { code: 'REVOKED' }); } }), { code: 'REVOKED' });
  assert.equal(state.calls.length, 1); assert.equal(capture.targets.size, 0);
  await assert.rejects(capture.listApplications({ guard: () => { throw Error('denied'); } }), /denied/);
  assert.equal(state.calls.length, 1);
});
test('screen uses cursor display desktop bounds without application selection', async t => {
  const { capture, state, root } = await fixture(t);
  const result = await capture.capture('screen'); assert.equal(result.metadata.displayId, 2);
  assert.deepEqual(state.calls[0].args.slice(0, 5), ['-x', '-R', '-1440,0,1440,900', '-t', 'png']);
  assert.deepEqual(await fs.readdir(root), []);
});
test('abort cancels pixels, enforces one operation, and removes private 0700/0600 files', async t => {
  const { capture, state, root } = await fixture(t, { heldPixels: true });
  const controller = new AbortController(), pending = capture.capture('screen', { signal: controller.signal });
  const rejection = assert.rejects(pending, { code: 'ABORTED' }); await waitFor(() => state.captureChild);
  await assert.rejects(capture.listApplications(), { code: 'APP_OBSERVATION_BUSY' });
  const directory = (await fs.readdir(root))[0];
  assert.equal((await fs.stat(path.join(root, directory))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(root, directory, 'capture.png'))).mode & 0o777, 0o600);
  controller.abort(); await rejection; assert.equal(state.captureChild.killed, true); assert.deepEqual(await fs.readdir(root), []);
});
test('close cancels pending list metadata and drains children idempotently', async t => {
  const { capture, state } = await fixture(t, { heldList: true, ignoreTerm: true, captureOptions: { killGrace: 5 } });
  const pending = capture.listApplications(), rejection = assert.rejects(pending, { code: 'APP_OBSERVATION_CLOSED' });
  await waitFor(() => state.listChild); await capture.close(); await rejection; await capture.close();
  assert.deepEqual(state.listChild.signals, ['SIGTERM', 'SIGKILL']); assert.equal(capture.children.size, 0);
});
test('failed close retains an unconfirmed child and succeeds after its late exit', async t => {
  const { capture, state } = await fixture(t, { heldList: true, ignoreAll: true, captureOptions: { killGrace: 5, killTimeout: 5 } });
  const pending = capture.listApplications(), rejection = assert.rejects(pending, { code: 'APP_OBSERVATION_CLOSE_FAILED' });
  await waitFor(() => state.listChild);
  await assert.rejects(capture.close(), { code: 'APP_OBSERVATION_CLOSE_FAILED' }); await rejection;
  assert.equal(capture.children.size, 1); state.listChild.finish(null, 'SIGKILL');
  await capture.close(); assert.equal(capture.children.size, 0);
});
test('deadlines cancel a stalled guard and cleanup failure releases capture lock', async t => {
  const { capture, root } = await fixture(t, { captureOptions: { captureTimeout: 15 } });
  await assert.rejects(capture.capture('screen', { guard: () => new Promise(() => {}) }), { code: 'APP_OBSERVATION_TIMEOUT' });
  capture.fs = Object.create(fs); capture.fs.rm = async () => { throw Object.assign(Error('cleanup failed'), { code: 'EACCES' }); };
  await assert.rejects(capture.capture('screen'), { code: 'EACCES' }); assert.equal(capture.busy, false);
  capture.fs = fs; await fs.rm(root, { recursive: true, force: true });
});
test('JXA uses stable verified process birth when NSDate is nil and rejects malformed native identity', async () => {
  const vm = require('node:vm');
  const source = await fs.readFile(path.join(__dirname, '../plugins/desktop-capture/lib/app-observation-macos.jxa'), 'utf8');
  let returned = 136, observedPid = 123, seconds = 1700000000, micros = 123456;
  const ObjC = { import() {}, bindFunction() {}, unwrap: value => value };
  const $ = { NSMutableData: { dataWithLength(length) {
    const bytes = Buffer.alloc(length);
    return { mutableBytes: bytes, base64EncodedStringWithOptions: () => bytes.toString('base64') };
  } }, proc_pidinfo(pid, flavor, arg, bytes, length) {
    assert.equal(flavor, 3); assert.equal(length, 136); assert.equal(pid, 123);
    bytes.writeUInt32LE(observedPid, 12); bytes.writeBigUInt64LE(BigInt(seconds), 120); bytes.writeBigUInt64LE(BigInt(micros), 128);
    return returned;
  } };
  const context = vm.createContext({ ObjC, $, Date, DataView, Uint8Array });
  vm.runInContext(source, context);
  const target = { isNil: () => false, processIdentifier: 123, bundleIdentifier: 'test.owned', localizedName: 'Owned fixture',
    get launchDate() { throw Error('NSDate must not be used for identity'); } };
  const first = context.identity(target);
  assert.equal(first.launchDate, seconds + micros / 1000000);
  assert.equal(context.identity(target).launchDate, first.launchDate);
  returned = 135; assert.equal(context.identity(target), null);
  returned = 136; observedPid = 124; assert.equal(context.identity(target), null);
  observedPid = 123; micros = 1000000; assert.equal(context.identity(target), null);
  micros = 1; seconds = 0; assert.equal(context.identity(target), null);
});
