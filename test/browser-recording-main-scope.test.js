'use strict';
// Execute production main-process closures in a VM. Controlled native/media
// dependencies prove authority and publication behavior, not real recording.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const { compactModelMessages } = require('../src/context-compact');
const { BrowserRecordingHost } = require('../src/browser-recording-host');
const { createAppObservationTool } = require('../src/app-observation-tools');
const { BROWSER_TOOLS } = require('../src/delegation');
const fail = code => Object.assign(new Error(code), { code });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); promise.catch(() => {});
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  function segment(first, next) {
    const start = source.indexOf(first), end = source.indexOf(next, start + first.length);
    assert(start >= 0 && end > start, 'Production function anchors must exist');
    return source.slice(start, end);
  }
  const state = { records: [], starts: [], leases: [], reads: [], captures: [], stops: [], events: [], saved: [],
    active: null, recent: null, readyHeld: false, stopError: null, native: null, bridgeCloses: 0, failBridgeCloseAt: 0 };
  const recording = {
    status: () => ({ active: state.active, recent: state.recent, supported: true }),
    startControlled: async (botId, options) => {
      const id = (state.records.length + 1).toString(16).padStart(32, '0');
      const row = { botId, recordingId: id, options, closed: false, unknown: false, cancelled: 0, released: 0,
        ready: deferred(), completion: deferred() };
      row.cleanup = { recordingId: id, statusExact: () => ({ state: row.closed ? 'closed' : 'stopping' }),
        cancel: async () => {
          row.cancelled++; row.ready.reject(fail('ABORTED'));
          if (row.unknown) throw fail('APP_RECORDING_CLOSE_FAILED');
          row.closed = true; row.completion.reject(fail('ABORTED'));
        }, release: () => {
          assert.equal(row.closed, true, 'No release before independent physical-close acknowledgement');
          row.released++; if (state.active?.recordingId === id) state.active = null;
        } };
      state.records.push(row); state.active = { botId, recordingId: id, targetName: 'Private browser title' };
      state.leases.at(-1).record = row;
      options.signal.addEventListener('abort', () => row.ready.reject(fail('ABORTED')), { once: true });
      if (options.signal.aborted) row.ready.reject(fail('ABORTED'));
      else if (!state.readyHeld) row.ready.resolve({ recordingId: id, frameCount: 1 });
      return { cleanup: row.cleanup, ready: row.ready.promise };
    },
    getCompletion: (_botId, id) => state.records.find(row => row.recordingId === id).completion.promise,
    getMetadata: (botId, id) => {
      const row = state.records.find(row => row.botId === botId && row.recordingId === id);
      if (!row) throw fail('APP_RECORDING_NOT_FOUND'); return { recordingId: id };
    },
    readFrame: (botId, id, index) => {
      state.reads.push({ botId, id, index }); return { recordingId: id, frameIndex: index ?? 0, verifiedFixtureFrame: true };
    },
    stop: async (botId, id) => {
      state.stops.push({ botId, id });
      if (state.stopError) throw state.stopError;
      const row = state.records.find(row => row.botId === botId && row.recordingId === id);
      assert(row); row.closed = true; state.recent = { botId, recordingId: id, targetName: 'Saved browser' };
      row.completion.resolve({ recordingId: id }); return { recordingId: id };
    },
    record: () => { throw Error('External recording must not be reachable'); }
  };
  const screens = { describe: () => ({ id: 'chromium-browser' }), status: () => ({ running: false }),
    acquireRecordingLease: async (_botId, options) => {
      const lease = { ok: true, pageId: 'owned-page', window: Object.freeze({ trustedWindow: true }), options, released: 0,
        guard: async () => { await options.guard(); if (options.signal.aborted) throw fail('ABORTED'); },
        release: () => { if (lease.record) assert.equal(lease.record.closed, true); lease.released++; } };
      state.leases.push(lease); return lease;
    } };
  const host = new BrowserRecordingHost({ screens, recording }), start = host.start.bind(host);
  host.start = (botId, options) => { state.starts.push({ botId, options }); return start(botId, options); };
  const bot = { id: 'alpha', toolsEnabled: true, agent: { id: 'claude', transport: 'cli', model: 'fixture-model' },
    messages: [{ id: 'saved-user', role: 'user', text: 'Record the current browser' }] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  assert.equal(store.save({ bots: [bot] }).ok, true);
  const outputTools = new DesktopTools({ store });
  const sandbox = {
    compactModelMessages, localKnowledgeImportRevision: () => null,
    // Reply speech is inactive in this recording/cleanup boundary fixture.
    syncReplySpeechContext() {},
    hardwareRuntime: null,
    AbortController, AbortSignal, process, Map, Set, console, screens,
    toolLib: { checkAbort: signal => { if (signal?.aborted) throw fail('ABORTED'); } },
    browserRecordingHost: host, browserRecordings: () => host, appRecordingService: () => recording,
    appObservationStatus: () => ({ supported: true }),
    appObservationService: () => ({ read: (...args) => { state.captures.push(args); return {}; },
      capture: (...args) => { state.captures.push(args); return {}; } }),
    listAppCaptureTargets: () => { throw Error('External targets must not be listed'); },
    getGameRoomRecordingHost: async () => ({}),
    stopAppRecording: (botId, id) => host.stop(botId, id),
    browserFileRuns: new Map(), browserFileFactories: new Map(),
    desktopTools: { assertScope: (caller, id) => assert.equal(caller, id), depsFor: () => ({}),
      guardMemoryOutput: (id, text) => outputTools.guardMemoryOutput(id, text) },
    delegation: { BROWSER_TOOLS },
    actionLedger: { open: () => ({ id: 'action-task' }), inspect: () => ({ id: 'action-task' }),
      finish: (...args) => state.events.push(['ledger-finish', ...args]) },
    screenRunHolds: { release: id => state.events.push(['screen-release', id]) },
    toolHistory: { begin() {}, record() {}, finish: (...args) => state.events.push(['history-finish', ...args]) },
    followupReady: new Map(), followupLaunching: new Set(),
    executions: new Set(), hasWorkspaceBinding: () => false,
    assertExecutionOpen() {}, executionTarget: () => ({}), assertScreenTarget: (id, req) => assert.equal(id, req.botId || id),
    agents: { getSpec: () => ({ id: 'claude', cli: true }), composePrompt: messages => JSON.stringify(messages) },
    toolRuns: new Map(), streams: new Map(), screenClaims: new Map(), currentState: { bots: [bot] },
    botById: id => sandbox.currentState.bots.find(value => value.id === id),
    contractForMessage: () => ({}), sendWorkbench() {}, appObservationPrompt: () => [],
    store: { ensureSpace: id => store.ensureSpace(id), save: value => { state.saved.push(value); return store.save(value); } },
    checkActionCompletion: async () => ({ status: 'confirmed' }), uiText: (_zh, en) => en,
    closeBrowserFileRun: id => state.events.push(['file-close', id]),
    finishCompanionRun: (_id, controller) => state.events.push(['finished', controller.cleanupError?.code]),
    notifyAttention: (...args) => state.events.push(['attention', ...args]),
    desktopSteering: { snapshot: () => ({ lanes: [{ botId: 'alpha', currentStreamId: state.streamId }] }) },
    executionHost: { requireCapability() {}, describe: () => ({ id: 'local' }), runNativeTask: async () => {
      if (state.native) await state.native(state.bridgeOptions);
      return { text: 'fixture result', model: 'fixture-model' };
    } }, trackExecution: promise => { promise.catch(() => {}); return promise; },
    require: name => {
      if (name === './src/dsh-module') return { resolveDshNodeExecutable: () => process.execPath };
      assert.equal(name, './src/native-browser-tools');
      return { createNativeBrowserTools: async options => {
        state.bridgeOptions = options;
        return { mcpServers: {}, result: () => ({ stop: 'done', steps: 1 }), close: async () => {
          state.bridgeCloses++; if (state.bridgeCloses === state.failBridgeCloseAt) throw fail('AGENT_CLEANUP_FAILED');
        } };
      } };
    }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(segment('function appObservationDeps(', '\nfunction appObservationPrompt(') + '\n' +
    segment('function browserToolOptions(', '\nlet botPages;') + '\n' +
    segment('async function closeBrowserRecordingTurn(', '\n// Device identity'), context, { timeout: 1000 });
  const domain = fs.readFileSync(path.join(__dirname, '../src/main-domains/desktop-chat-runner.js'), 'utf8');
  const moduleRequire = require('node:module').createRequire(require.resolve('../src/main-domains/desktop-chat-runner'));
  const adapter = sandbox.require;
  const scoped = { module: { exports: {} }, process, console, AbortController, setTimeout, clearTimeout, setImmediate,
    require: name => ['../dsh-module', '../native-browser-tools'].includes(name)
      ? adapter('./src/' + name.slice(3)) : moduleRequire(name) };
  vm.runInNewContext(domain, scoped, {filename:'desktop-chat-runner.js',timeout:1000});
  Object.assign(sandbox, scoped.module.exports.createDesktopChatRunnerDomain(sandbox));
  function options(controller = new AbortController(), nativeBrowser = true) {
    return sandbox.browserToolOptions({ run: { botId: 'alpha', id: 'scope-' + state.starts.length, nativeBrowser },
      signal: controller.signal, actionTask: { id: 'action-task' }, observations: new Map(), touched: new Set(), selfOnly: true });
  }
  const tool = createAppObservationTool();
  const call = (deps, args, request = {}) => tool.run(args, deps, request);
  t.after(async () => { for (const row of state.records) row.unknown = false; state.failBridgeCloseAt = 0; await host.close(); });
  return { state, host, sandbox, options, call, bot, recording,
    deps: controller => sandbox.appObservationDeps('alpha', { signal: controller.signal, browserOnly: true }),
    closeTurn: controller => sandbox.closeBrowserRecordingTurn(controller),
    runNative: controller => {
      controller.desktopManaged = true; state.streamId = 'native-turn';
      const event = { sender: { isDestroyed: () => false, send: (...args) => state.events.push(['send', ...args]) } };
      sandbox.runNativeBrowserChat(event, state.streamId, { sourceMessageId: 'saved-user', messages: [] }, bot,
        { controller, isCurrent: () => true, drainDependencies: async () => {} });
      return { event, completion: controller.execution };
    } };
}

test('native self browser receives restricted observation closure; ordinary self browser receives none', async t => {
  const f = fixture(t), native = f.options();
  assert.equal(typeof native.deps.appObserve, 'function'); assert(native.allowedTools.includes('app_observe'));
  const plain = f.options(new AbortController(), false);
  assert.equal(plain.deps.appObserve, undefined); assert(!plain.allowedTools.includes('app_observe'));
  assert.throws(() => native.actionAuthority.preflight({ screenBotId: 'other' }), { code: 'SCOPE_DENIED' });
  for (const args of [{ source: 'app' }, { source: 'screen' }, { source: 'application', targetId: 'a'.repeat(32) },
    { captureId: 'a'.repeat(32) }, { action: 'list-apps' }, { action: 'record' }, { action: 'list-rooms' },
    { action: 'record-room', hallId: 'room' }])
    await assert.rejects(f.call(native.deps, args), { code: 'BROWSER_SCOPE_DENIED' });
  assert.equal(f.state.captures.length, 0); assert.equal(f.state.starts.length, 0);
});
test('real tool validation rejects target/source and captureId injection before restricted host runs', async t => {
  const f = fixture(t), deps = f.options().deps;
  for (const args of [{ action: 'start-browser-recording', source: 'screen' },
    { action: 'start-browser-recording', targetId: 'f'.repeat(32) },
    { action: 'recording-status', captureId: 'a'.repeat(32) },
    { action: 'start-browser-recording', botId: 'other' }, { action: 'start-browser-recording', maxDurationSeconds: 181 }])
    await assert.rejects(f.call(deps, args), { code: 'INVALID_PARAMS' });
  assert.equal(f.state.starts.length, 0); assert.equal(f.state.captures.length, 0);
});
test('only the closure that started an ID can stop/read it; successful stop returns its frame', async t => {
  const f = fixture(t), a = f.options().deps, b = f.options().deps;
  const started = await f.call(a, { action: 'start-browser-recording' });
  for (const action of ['stop-recording', 'read-recording'])
    await assert.rejects(f.call(b, { action, recordingId: started.recordingId }), { code: 'BROWSER_SCOPE_DENIED' });
  assert.equal(f.state.stops.length, 0); assert.equal(f.state.reads.length, 0);
  const ownStatus = await f.call(a, { action: 'recording-status' }); assert.equal(ownStatus.active.recordingId, started.recordingId);
  const otherStatus = await f.call(b, { action: 'recording-status' }); assert.equal(otherStatus.active, null); assert.equal(otherStatus.busy, true);
  const frame = await f.call(a, { action: 'stop-recording', recordingId: started.recordingId });
  assert.equal(frame.recordingId, started.recordingId); assert.equal(f.host.busy, false);
  const saved = await f.call(a, { action: 'read-recording', recordingId: started.recordingId, frameIndex: 1 });
  assert.equal(saved.frameIndex, 1);
});
test('status hides human, prior-turn and other-Bot recording IDs but retains global busy', async t => {
  const f = fixture(t), deps = f.options().deps;
  for (const botId of ['alpha', 'other']) {
    f.state.active = { botId, recordingId: 'e'.repeat(32), targetName: 'Private human window' };
    const result = await f.call(deps, { action: 'recording-status' });
    assert.equal(result.active, null); assert.equal(result.busy, true);
  }
  f.state.active = null; const empty = await f.call(deps, { action: 'recording-status' });
  assert.equal(empty.active, null); assert.equal(empty.busy, false);
});
test('recent metadata is visible only to the closure that created the recording', async t => {
  const f = fixture(t), own = f.options().deps, unrelated = f.options().deps;
  f.state.recent = { botId: 'alpha', recordingId: 'f'.repeat(32), targetName: 'Human/private prior window' };
  assert.equal((await f.call(own, { action: 'recording-status' })).recent, null);
  const started = await f.call(own, { action: 'start-browser-recording' });
  await f.call(own, { action: 'stop-recording', recordingId: started.recordingId });
  assert.equal((await f.call(own, { action: 'recording-status' })).recent.recordingId, started.recordingId);
  assert.equal((await f.call(unrelated, { action: 'recording-status' })).recent, null);
});
test('request signal cancels startup only; exact turn signal owns the continued capture', async t => {
  const f = fixture(t), turn = new AbortController(), request = new AbortController(), deps = f.options(turn).deps;
  const started = await f.call(deps, { action: 'start-browser-recording' }, { signal: request.signal });
  const row = f.state.records[0], options = f.state.starts[0].options;
  assert.equal(options.signal, turn.signal); assert.notEqual(options.startSignal, turn.signal);
  assert.equal(options.actor, 'agent'); assert.equal(options.audioMode, 'system'); assert.equal(options.maxDurationSeconds, 180);
  request.abort(); await tick(); assert.equal(options.startSignal.aborted, true);
  assert.equal(row.options.signal.aborted, false); assert.equal(row.cancelled, 0); assert(f.host.owns('alpha', started.recordingId));
  turn.abort(); assert.equal(row.options.signal.aborted, true);
  await f.closeTurn(turn); assert.equal(row.cancelled, 1); assert.equal(f.host.busy, false);
});
test('request cancellation while startup is pending drains that session and never grants its ID', async t => {
  const f = fixture(t), turn = new AbortController(), request = new AbortController(), deps = f.options(turn).deps;
  f.state.readyHeld = true;
  const starting = f.call(deps, { action: 'start-browser-recording' }, { signal: request.signal }); starting.catch(() => {});
  for (let i = 0; i < 20 && !f.state.records.length; i++) await tick(); assert.equal(f.state.records.length, 1);
  request.abort(); await assert.rejects(starting, { code: 'ABORTED' });
  const row = f.state.records[0]; assert.equal(row.cancelled, 1); assert.equal(f.host.busy, false);
  await assert.rejects(f.call(deps, { action: 'read-recording', recordingId: row.recordingId }), { code: 'BROWSER_SCOPE_DENIED' });
});
test('turn cleanup cannot close a replacement turn or a human recording', async t => {
  const f = fixture(t), old = new AbortController(), next = new AbortController();
  await f.call(f.options(next).deps, { action: 'start-browser-recording' });
  await f.closeTurn(old); assert.equal(f.state.records[0].cancelled, 0); assert.equal(f.host.busy, true);
  await f.closeTurn(next); assert.equal(f.host.busy, false);
  await f.host.start('alpha', { actor: 'human', audioMode: 'system' });
  await f.closeTurn(old); await f.closeTurn(next);
  assert.equal(f.state.records[1].cancelled, 0); assert.equal(f.host.busy, true);
});
test('failed physical stop produces no frame and records cleanup failure without releasing ownership', async t => {
  const f = fixture(t), turn = new AbortController(), deps = f.options(turn).deps;
  const started = await f.call(deps, { action: 'start-browser-recording' });
  f.state.stopError = fail('APP_RECORDING_CLOSE_FAILED'); f.state.records[0].unknown = true;
  await assert.rejects(f.call(deps, { action: 'stop-recording', recordingId: started.recordingId }), { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.equal(f.state.reads.length, 0); assert.equal(f.host.busy, true); assert.equal(f.state.leases[0].released, 0);
  await assert.rejects(f.closeTurn(turn), { code: 'APP_RECORDING_CLOSE_FAILED' });
  assert.equal(turn.cleanupError.code, 'APP_RECORDING_CLOSE_FAILED'); assert.equal(f.state.records[0].released, 0);
});
test('real native-turn tail rejects unfinished recording before storing or staging successful text', async t => {
  const f = fixture(t), turn = new AbortController();
  f.state.native = options => f.call(options.policyOptions.deps, { action: 'start-browser-recording' });
  const run = f.runNative(turn);
  await assert.rejects(run.completion, { code: 'BROWSER_RECORDING_INCOMPLETE' });
  assert.equal(f.state.saved.length, 0); assert.equal(turn.desktopTerminal.channel, 'llm:error');
  assert.equal(turn.desktopTerminal.payload.code, 'BROWSER_RECORDING_INCOMPLETE');
  assert.equal(f.state.records[0].cancelled, 1); assert.equal(f.host.busy, false);
  assert(!f.state.events.some(row => row[0] === 'send' && row[1] === 'llm:done'));
});
test('blocked cleanup receipt replaces a staged success; stale turn cannot publish into replacement', async t => {
  const f = fixture(t), turn = new AbortController();
  f.state.failBridgeCloseAt = 2;
  const run = f.runNative(turn); await run.completion;
  assert.equal(turn.cleanupError.code, 'AGENT_CLEANUP_FAILED');
  assert.equal(turn.desktopTerminal.channel, 'llm:done', 'A managed success is deferred until the coordinator receipt');
  assert(!f.state.events.some(row => row[0] === 'send'));
  await f.sandbox.publishDesktopCompletion(run.event, turn, { status: 'blocked', botId: 'alpha', streamId: 'native-turn', error: turn.cleanupError });
  const sent = f.state.events.filter(row => row[0] === 'send'); assert.equal(sent.length, 1); assert.equal(sent[0][1], 'llm:error');
  assert.equal(sent[0][2].code, 'AGENT_CLEANUP_FAILED');
  const old = new AbortController(); old.desktopTerminal = { channel: 'llm:done', payload: { text: 'stale result' } };
  await f.sandbox.publishDesktopCompletion(run.event, old, { status: 'succeeded', botId: 'alpha', streamId: 'previous-turn' });
  assert.equal(f.state.events.filter(row => row[0] === 'send').length, 1);
});
