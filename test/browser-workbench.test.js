'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { registerBrowserWorkbench } = require('../src/browser-workbench');
const HOST = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const OTHER_HOST = 'local_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa';
const fail = (code, message = code) => { throw Object.assign(new Error(message), { code }); };
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function mainCaptureUpload(screenClaims, browserFileFactories, browserFileRuns) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('    captureUpload: id => {');
  const end = source.indexOf('\n    }\n  });', start);
  assert.ok(start > 0 && end > start, 'use the actual main captureUpload callback');
  return vm.runInNewContext('(' + source.slice(start + '    captureUpload: '.length, end + '\n    }'.length) + ')',
    { screenClaims, browserFileFactories, browserFileRuns });
}
function fixture(t, { remote = false, runId = 'run_A' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-browser-workbench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'selected.txt'); fs.writeFileSync(source, 'owned picker bytes');
  const picker = deferred(), started = deferred(), handlers = new Map(), grants = [], registrations = [], reads = [], calls = [], saves = [];
  const claims = new Map(runId ? [['alpha', runId]] : []), sessions = new Map(), factories = new Map();
  const putRun = id => {
    const session = { grant: artifact => grants.push({ runId: id, artifact }) };
    claims.set('alpha', id); sessions.set(id, new Map([['alpha', session]])); factories.set(id, () => session);
  };
  if (runId) putRun(runId);
  const state = { ok: true, botId: 'alpha', running: true, owner: 'human', hostId: HOST,
    screenDriverId: 'chromium-browser', screenId: 'owned_screen', generation: 2, inputRevision: 4, runId: runId || '' };
  const bytes = Buffer.from('owned download');
  const screens = { status: () => ({ ...state }), registerBrowserUpload: async (botId, file, metadata, options) => {
    options.beforeDispatch(); registrations.push({ botId, file, metadata });
    return { ok: true, artifactId: 'artifact_selected', direction: 'upload' };
  }, readBrowserDownload: async (botId, artifactId) => { reads.push({ botId, artifactId }); return { ok: true, bytes, name: '../../owned-report.txt' }; } };
  let remoteDownload = { ok: true, data: bytes.toString('base64'), name: '../../owned-report.txt',
    sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  const remoteBridge = { screen: async (botId, operation, request) => {
    calls.push({ botId, operation, request });
    if (operation === 'status') return { ...state };
    if (operation === 'browser-download') return remoteDownload;
    return { ok: true, artifactId: 'artifact_remote', hostId: HOST };
  } };
  registerBrowserWorkbench({ handle: (name, fn) => handlers.set(name, fn), screens, manager: { sessions: new Map() },
    getWindow: () => ({}), bot: id => { if (id !== 'alpha') fail('NOT_FOUND'); }, isRemote: () => remote, remote: remoteBridge,
    assertOpen() {}, assertTarget: (_id, target) => {
      if (target.hostId !== undefined && target.hostId !== HOST) fail('UNKNOWN_EXECUTION_HOST');
      if (target.screenId !== undefined && target.screenId !== state.screenId) fail('SCREEN_TARGET_MISMATCH');
    }, audit() {}, captureUpload: mainCaptureUpload(claims, factories, sessions),
    dialog: { showOpenDialog: async () => { started.resolve(); return picker.promise; },
      showSaveDialog: async (_window, options) => { saves.push(options); return { filePath: path.join(dir, 'picker-saved.txt') }; } } });
  return { dir, source, picker, started, state, grants, registrations, reads, calls, saves, putRun, claims, sessions, factories,
    setRemoteDownload: value => { remoteDownload = value; },
    request: (name, values = {}) => handlers.get(name)({}, { botId: 'alpha', hostId: HOST, screenId: state.screenId,
      generation: state.generation, inputRevision: state.inputRevision, ...values }) };
}

test('picker uses the selected host path and the actual main callback grants only its captured live run', async t => {
  const f = fixture(t), pending = f.request('browser:select-upload', { path: '/renderer/forbidden', runId: 'forged_run' });
  await f.started.promise; f.picker.resolve({ filePaths: [f.source] });
  assert.equal((await pending).ok, true);
  assert.deepEqual(f.registrations, [{ botId: 'alpha', file: f.source, metadata: { name: 'selected.txt' } }]);
  assert.equal(f.grants.length, 1); assert.equal(f.grants[0].runId, 'run_A');
});

test('picker result opened by A never grants to replacement run B even when the browser revision is unchanged', async t => {
  const f = fixture(t), pending = f.request('browser:select-upload');
  await f.started.promise; f.sessions.delete('run_A'); f.factories.delete('run_A'); f.putRun('run_B');
  f.picker.resolve({ filePaths: [f.source] });
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.code, 'BROWSER_UPLOAD_SCOPE_CHANGED');
  assert.equal(f.grants.length, 0);
});

test('picker opened with no task never implicitly grants to a task started while the dialog was open', async t => {
  const f = fixture(t, { runId: '' }), pending = f.request('browser:select-upload');
  await f.started.promise; f.putRun('run_B'); f.picker.resolve({ filePaths: [f.source] });
  assert.equal((await pending).code, 'BROWSER_UPLOAD_SCOPE_CHANGED'); assert.equal(f.grants.length, 0);
});

test('takeover generation changes while the picker is open prevent storage registration', async t => {
  const f = fixture(t), pending = f.request('browser:select-upload');
  await f.started.promise; f.state.generation++; f.picker.resolve({ filePaths: [f.source] });
  assert.equal((await pending).code, 'STALE_SCREEN'); assert.equal(f.registrations.length, 0); assert.equal(f.grants.length, 0);
});

test('remote picker forwards the run captured from trusted status and ignores renderer supplied identities', async t => {
  const f = fixture(t, { remote: true }), pending = f.request('browser:select-upload', { runId: 'renderer_run', expectedRunId: 'renderer_expected' });
  await f.started.promise; f.state.runId = 'run_B'; f.picker.resolve({ filePaths: [f.source] });
  assert.equal((await pending).ok, true);
  const upload = f.calls.find(call => call.operation === 'browser-upload');
  assert.equal(upload.request.expectedRunId, 'run_A'); assert.equal(upload.request.data, Buffer.from('owned picker bytes').toString('base64'));
  assert.equal(upload.request.runId, undefined); assert.equal(f.grants.length, 0);
});

test('local save validates the requested host before reading an artifact or opening a save dialog', async t => {
  const f = fixture(t);
  const result = await f.request('browser:save-download', { hostId: OTHER_HOST, artifactId: 'artifact_owned' });
  assert.equal(result.ok, false); assert.equal(result.code, 'UNKNOWN_EXECUTION_HOST');
  assert.equal(f.reads.length, 0); assert.equal(f.saves.length, 0);
});

test('save uses only a picker-selected destination and strips the backend filename to a basename', async t => {
  const f = fixture(t), forbidden = path.join(f.dir, 'renderer-forbidden.txt');
  const result = await f.request('browser:save-download', { artifactId: 'artifact_owned', path: forbidden });
  assert.equal(result.ok, true); assert.equal(result.name, 'picker-saved.txt');
  assert.equal(f.saves[0].defaultPath, 'owned-report.txt'); assert.equal(fs.existsSync(forbidden), false);
  assert.equal(fs.readFileSync(path.join(f.dir, result.name), 'utf8'), 'owned download');
  assert.ok(!JSON.stringify(result).includes(f.dir));
});

test('remote download hash mismatch is rejected before the save picker or any write', async t => {
  const f = fixture(t, { remote: true });
  f.setRemoteDownload({ ok: true, data: Buffer.from('tampered').toString('base64'), name: 'owned.txt', sha256: '0'.repeat(64) });
  assert.equal((await f.request('browser:save-download', { artifactId: 'artifact_owned' })).code, 'BROWSER_DOWNLOAD_CHANGED');
  assert.equal(f.saves.length, 0); assert.equal(fs.existsSync(path.join(f.dir, 'picker-saved.txt')), false);
});

test('layout updates and detach preserve the recorder-owned presentation but reject stale targets', async () => {
  const handlers = new Map(), sessions = new Map();
  let hidden = 0, embedded = 0;
  const state = { ok: true, running: true, owner: 'human', generation: 4, inputRevision: 2 };
  const session = { visible: true, win: { embed() { embedded++; }, hide() { hidden++; } } };
  sessions.set('a', session);
  const workbench = registerBrowserWorkbench({ handle: (name, fn) => handlers.set(name, fn),
    screens: { status: () => ({ ...state }) }, manager: { sessions },
    getWindow: () => ({ isDestroyed: () => false, getContentBounds: () => ({ width: 800, height: 600 }), webContents: { getZoomFactor: () => 1 } }),
    bot() {}, isRemote: () => false, assertTarget() {}, assertOpen() {}, audit() {}, dialog: {} });
  const embed = values => handlers.get('browser:embed')({}, { botId: 'a', generation: 4, inputRevision: 2,
    bounds: { x: 0, y: 0, width: 500, height: 400 }, ...values });
  assert.equal((await embed()).embedded, true); assert.equal(embedded, 1);
  session.recordingLease = {}; state.owner = 'agent';
  workbench.detachAll(); assert.equal(hidden, 0); assert.equal(session.visible, true);
  for (const visible of [true, false]) {
    const result = await embed({ visible });
    assert.equal(result.ok, true); assert.equal(result.recordingActive, true); assert.equal(result.embedded, false);
  }
  assert.equal(embedded, 1); assert.equal(hidden, 0);
  assert.equal((await embed({ generation: 3 })).code, 'STALE_SCREEN');
  delete session.recordingLease;
  assert.equal((await embed()).code, 'SCREEN_NOT_TAKEN_OVER');
  state.owner = 'human'; assert.equal((await embed()).embedded, true);
  workbench.detachAll(); assert.equal(hidden, 1); assert.equal(session.visible, false);
});
