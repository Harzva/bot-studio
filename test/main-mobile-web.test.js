'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const domain = name => fs.readFileSync(path.join(__dirname, '../src/main-domains', name + '.js'), 'utf8');
const { createProfileVaultOpsDomain } = require('../src/main-domains/profile-vault-ops');
const { createTaskExecutionDomain } = require('../src/main-domains/task-execution');
const { createDesktopChatRunnerDomain } = require('../src/main-domains/desktop-chat-runner');
const { registerDshAndMiscIpc } = require('../src/main-domains/ipc-dsh-and-misc');
test('lazy manager uses sole live state, atomic host save order, actual desktop callbacks and quiet delta notification', async () => {
  const events = [], changes = [], calls = [];
  let options;
  const manager = { status() { return { enabled: false, running: false }; } };
  const bindings = { mobileWebManager: null, voiceInputArbiter: {}, getVoiceSpeechProvider: () => ({ shared: true }), currentState: { bots: [{ id: 'a', messages: [] }] },
    app: { getPath: () => '/owned/home' }, path, __dirname: '/owned/source',
    require: name => {
      if (name === '../mobile-web-manager') return { createMobileWebManager(input) { options = input; return manager; } };
      if (name === '../native-mobile-voice-asr') return { createNativePcmRecognizer: () => ({ recognize: async () => ({ text: '' }) }) };
      if (name === '../context') return { assemble(bot, opts) { return { messages: [bot.id, opts] }; } };
      throw new Error('Unexpected module ' + name);
    },
    sendWorkbench: (...args) => changes.push(args), assertExecutionOpen: () => events.push('assert'),
    store: { save(next) { events.push('save'); assert.notEqual(bindings.currentState, next); return { ok: true }; } },
    replaceCurrentState(next) { events.push('replace'); bindings.currentState = next; },
    desktopContextOptions: bot => ({ hostId: bot.id }),
    acceptDesktopChat: (...args) => calls.push(args), stopDesktopChat: stream => ({ stopped: stream }),
    desktopSteering: { snapshot: () => ({ actual: true }) }
  };
  const scoped = { module: { exports: {} }, __dirname, require: name =>
    name === 'node:path' ? path : bindings.require(name) };
  vm.runInNewContext(domain('profile-vault-ops'), scoped, { timeout: 1000 });
  const get = scoped.module.exports.createProfileVaultOpsDomain(bindings).getMobileWebManager;
  assert.equal(get(), manager); assert.equal(get(), manager); assert.equal(options.getState(), bindings.currentState);
  assert.equal(options.webRoot, '/owned/source/mobile-web');
  assert.equal(manager.status().running, false); // Construction does not call start/restore or bind a socket.
  options.hostOptions.onChange(); assert.equal(changes.length, 0);
  const next = { bots: [{ id: 'a', messages: [{ text: 'mobile' }] }] };
  options.hostOptions.saveState(next); assert.deepEqual(events, ['assert', 'save', 'replace']);
  options.hostOptions.onChange(); options.hostOptions.onChange(); assert.equal(changes.length, 1);
  assert.equal(changes[0][0], 'state:changed'); assert.equal(changes[0][1], next);
  const authorize = () => {};
  options.hostOptions.acceptChat('event', 'request', authorize); assert.deepEqual(calls, [['event', 'request', false, authorize, undefined]]);
  const observeReceipt = () => {};
  options.hostOptions.acceptChat('voice-event', 'voice-request', authorize, observeReceipt);
  assert.deepEqual(calls[1], ['voice-event', 'voice-request', false, authorize, observeReceipt]);
  assert.equal(options.hostOptions.stopChat('s').stopped, 's'); assert.equal(options.hostOptions.snapshot().actual, true);
  assert.equal(options.hostOptions.prepareMessages(next.bots[0]).messages[0], 'a');
  bindings.store.save = () => ({ ok: false });
  options.hostOptions.saveState({ bots: [] }); assert.equal(bindings.currentState, next);
});
function actionFixture(overrides = {}) {
  const calls = [], writes = [];
  const manager = Object.fromEntries(['start', 'stop', 'pair', 'revoke', 'clearPairing'].map(method => [method, value => { calls.push([method, value]); return { ok: true }; }]));
  manager.publicCertificate = () => Buffer.from('PUBLIC-DER');
  const bindings = { require, validBotId: require('../src/persistence').validBotId,
    assertExecutionOpen: () => {}, mobileWebManager: manager,
    dialog: { showSaveDialog: async () => ({ canceled: true }) }, win: {},
    fs: { writeFileSync: (...args) => writes.push(args) }, ...overrides };
  return { run: createProfileVaultOpsDomain(bindings).handleMobileWebAction, calls, writes, bindings };
}
test('action dispatcher rejects paths, commands and extra fields before touching manager', async () => {
  const f = actionFixture();
  for (const request of [null, { action: 'start', input: { address: '127.0.0.1', port: 1234 } },
    { action: 'start', input: { address: 'host; command' } }, { action: 'export-certificate', input: { path: '/tmp/escape' } },
    { action: 'stop', input: { command: 'anything' } }, { action: 'pair', input: { botIds: ['../escape'] } },
    { action: 'revoke', input: { deviceId: '../escape' } }, { action: '__proto__' }]) {
    await assert.rejects(f.run(request), { code: 'MOBILE_INVALID' });
  }
  assert.equal(f.calls.length, 0); assert.equal(f.writes.length, 0);
  await f.run({ action: 'start', input: { address: '192.168.1.2' } });
  assert.equal(f.calls[0][0], 'start'); assert.equal(f.calls[0][1], '192.168.1.2');
});
test('stop and clear pairing remain callable while new start/pair admission is closed', async () => {
  const f = actionFixture({ assertExecutionOpen() { throw Object.assign(new Error('closed'), { code: 'APP_SHUTTING_DOWN' }); } });
  await f.run({ action: 'stop' }); await f.run({ action: 'clear-pairing' });
  await assert.rejects(f.run({ action: 'start', input: { address: '192.168.1.2' } }), { code: 'APP_SHUTTING_DOWN' });
  await assert.rejects(f.run({ action: 'pair', input: { botIds: ['a'] } }), { code: 'APP_SHUTTING_DOWN' });
  assert.deepEqual(f.calls.map(row => row[0]), ['stop', 'clearPairing']);
});
test('certificate export writes only native-selected public DER; cancel writes nothing', async () => {
  const f = actionFixture(); await f.run({ action: 'export-certificate' }); assert.equal(f.writes.length, 0);
  f.bindings.dialog.showSaveDialog = async () => ({ canceled: false, filePath: '/user/chosen.cer' });
  await f.run({ action: 'export-certificate' });
  assert.equal(f.writes[0][0], '/user/chosen.cer'); assert.equal(f.writes[0][1].toString(), 'PUBLIC-DER');
});
test('shared stop awaits managed lane and preserves blocked cleanup; IPC and host use same function', async () => {
  let stopped;
  const bindings = { hardwareRuntime: null, supervisor: { stopRun() {} }, streams: new Map(),
    desktopSteering: { snapshot: () => ({ records: [{ streamId: 'owned' }] }), async stop(id) { stopped = id; return [{ streamId: id, status: 'blocked', error: { code: 'AGENT_CLEANUP_FAILED' } }]; } } };
  bindings.stopDesktopStream = createDesktopChatRunnerDomain(bindings).stopDesktopStream;
  const stop = createTaskExecutionDomain(bindings).stopDesktopChat;
  const result = await stop('owned'); assert.equal(stopped, 'owned'); assert.equal(result.ok, false); assert.equal(result.code, 'AGENT_CLEANUP_FAILED');
  assert.match(domain('ipc-media-tools'), /handle\('llm:abort', \(_e, streamId\) => mainCtx\.stopDesktopChat\(streamId\)\)/);
  assert.match(main, /event\.sender !== win\.webContents/);
  assert.match(domain('ipc-dsh-and-misc'), /handle\('mobile-web:action', async/);
  assert.match(domain('window-lifecycle'), /\(\) => mainCtx\.mobileWebManager\?\.close\(\)\]\)\.then\(\(\) => mainCtx\.voiceSpeechProvider\?\.close\(\)\)/);
  assert.match(domain('window-lifecycle'), /await mainCtx\.getMobileWebManager\(\)\.restore\(\)/);
});
test('actual mobile IPC wrapper rejects foreign windows/subframes and gates starts during shutdown', async () => {
  const handlers = new Map(), webContents = { mainFrame: {} };
  const f = actionFixture({ assertExecutionOpen() { throw Object.assign(new Error('closing'), { code: 'APP_SHUTTING_DOWN' }); } });
  const bindings = { OWNER_SETTING_CHANNELS: new Set(), ownerSettingHandlers: new Map(),
    require: id => {
      assert.equal(id, './src/credential-broker-desktop-actions');
      return require('../src/credential-broker-desktop-actions');
    },
    applicationCredentials: () => { throw new Error('Credential host outside mobile IPC fixture'); },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    win: { isDestroyed: () => false, webContents }, unifiedProfileShutdownFence: false,
    executionClosing: true, profileWriteBlocked: false, inFlightWorkbenchIpc: new Set(),
    assertExecutionOpen: f.bindings.assertExecutionOpen,
    handleMobileWebAction: f.run, getMobileWebManager: () => ({ status: () => ({ running: false }) }) };
  const start = main.indexOf('function registerIpc() {');
  const end = main.indexOf('  pluginHostsDomain.registerPluginHostsIpc(', start);
  assert.ok(start >= 0 && end > start);
  const handle = vm.runInNewContext('(' + main.slice(start, end) + 'return handle;})()', bindings);
  registerDshAndMiscIpc({ handle, ipcMain: bindings.ipcMain, ctx: bindings });
  const action = handlers.get('mobile-web:action');
  assert.throws(() => action({ sender: {} }, { action: 'stop' }), /拒绝非工作台/);
  assert.throws(() => action({ sender: webContents, senderFrame: {} }, { action: 'stop' }), /拒绝非工作台/);
  const accountAction = handlers.get('app-connections:action');
  assert.throws(() => accountAction({ sender: {} }, { action: 'status' }), /拒绝非工作台/);
  assert.throws(() => accountAction({ sender: webContents, senderFrame: {} }, { action: 'status' }), /拒绝非工作台/);
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  assert.equal((await action(event, { action: 'stop' })).ok, true);
  assert.equal((await action(event, { action: 'start', input: { address: '192.168.1.2' } })).code, 'APP_SHUTTING_DOWN');
  assert.equal(bindings.inFlightWorkbenchIpc.size, 0);
});
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function admissionFixture(overrides = {}) {
  let executor, launches = 0, sourceChecks = 0;
  const bot = { id: 'a', messages: [{ id: 'user', role: 'user', text: 'hello' }] };
  const bindings = { withBotActivity: (_input, run) => run(), hardwareRuntime: null, superbotEnabled: () => false, desktopConversationMessages: (_bot, messages) => messages, Buffer, crypto: require('node:crypto'), currentState: { bots: [bot] }, validBotId: () => true,
    assertWorkspaceDispatch() {}, desktopChatSource() { sourceChecks++; return bot.messages[0]; },
    botDirectoryContext: { prepend: messages => messages }, desktopContextOptions: () => ({}),
    appObservationHistory: () => [], appRecordingHistory: () => [], isNodeBot: () => false, streams: new Map(),
    desktopSteering: { ready: async () => {}, snapshot: () => ({ records: [] }),
      async start(_request, run) { executor = run; return { status: 'queued', requestId: 'run', completion: Promise.resolve({ status: 'succeeded' }) }; } },
    trackExecution: promise => promise.catch(() => {}), publishDesktopCompletion() {}, jevAdvice: () => ({ observeMessage() {} }),
    assertDesktopTurn() {}, recordBotCall() {}, botById: () => bindings.currentState.bots[0],
    executorService: { run: async (_request, callback) => callback({ bot, guard() {} }) }, executorDispatch: { withLease: async (_lease, callback) => callback() },
    async launchDesktopChat(_event, _request, _bot, turn) {
      launches++; turn.controller.execution = Promise.resolve();
      turn.controller.desktopTerminal = { channel: 'llm:done', payload: { text: 'confirmed result' } };
    },
    desktopTurnCanPublish: () => true, stageDesktopTerminal() {}, store: { save: () => ({ ok: true }) },
    // Admission-only fixture: the fixed result has no memory owner/tombstones.
    // Actual Store-backed output filtering is covered by main-output-guard.
    guardDesktopTerminal: (_controller, _channel, payload) => payload,
    replaceCurrentState: next => { bindings.currentState = next; }, ...overrides };
  // Exercise the production acceptance function with a controllable coordinator.
  // The service port and actual durable receipt are covered in main-desktop-steering.
  const runner = domain('desktop-chat-runner');
  const begin = runner.indexOf('  async function acceptDesktopChat(');
  const end = runner.indexOf('\n  return {\n    guardBotGeneratedResult,', begin);
  assert.ok(begin >= 0 && end > begin);
  const actual = createDesktopChatRunnerDomain(bindings);
  Object.assign(bindings, {
    assertHardwareAdmission: actual.assertHardwareAdmission,
    desktopNativeSessionKey: actual.desktopNativeSessionKey,
    localKnowledgeImportRevision: () => null, assertExecutionOpen() {},
    executionHost: { describe: () => ({ id: 'local' }) }, app: { getPath: () => '/owned/home' },
    require(id) {
      assert.equal(id, '../bot-service-chat-admission');
      return { admitSavedDesktopChat(input) {
        input.authorize();
        return input.steering.start(input, turn => input.executor(turn, null, () => {}));
      } };
    }
  });
  bindings.mainCtx = bindings;
  const accept = vm.runInNewContext('(' + runner.slice(begin, end) + ')', bindings);
  const request = { botId: 'a', streamId: 'run', sourceMessageId: 'user', messages: [{ role: 'user', content: 'hello' }] };
  return { bindings, request, accept, launches: () => launches, sourceChecks: () => sourceChecks,
    run: () => executor({ controller: { signal: new AbortController().signal }, isCurrent: () => true, drainDependencies: async () => {} }) };
}
const denied = () => Object.assign(Error('revoked'), { code: 'MOBILE_UNAUTHORIZED', status: 401 });
test('trusted mobile authorization runs before source validation and again after coordinator readiness', async () => {
  const f = admissionFixture();
  await assert.rejects(f.accept({}, f.request, false, () => { throw denied(); }), { code: 'MOBILE_UNAUTHORIZED' });
  assert.equal(f.sourceChecks(), 0);
  const ready = deferred(), entered = deferred(); let authorized = true;
  f.bindings.desktopSteering.ready = async () => { entered.resolve(); await ready.promise; };
  const starting = f.accept({}, f.request, false, () => { if (!authorized) throw denied(); });
  await entered.promise; authorized = false; ready.resolve();
  await assert.rejects(starting, { code: 'MOBILE_UNAUTHORIZED' }); assert.equal(f.launches(), 0);
});
test('revocation during coordinator admission prevents queued executor dispatch', async () => {
  const f = admissionFixture(), entered = deferred(), release = deferred(); let authorized = true, executor;
  const original = f.bindings.desktopSteering.start;
  f.bindings.desktopSteering.start = async (request, run) => { executor = run; entered.resolve(); await release.promise; return original(request, run); };
  const starting = f.accept({}, f.request, false, () => { if (!authorized) throw denied(); });
  await entered.promise; authorized = false; release.resolve(); await starting;
  assert.equal(typeof executor, 'function');
  await assert.rejects(f.run(), { code: 'MOBILE_UNAUTHORIZED' }); assert.equal(f.launches(), 0);
});
test('revocation while acquiring an execution lease prevents model/tool launch', async () => {
  const f = admissionFixture(), entered = deferred(), release = deferred(); let authorized = true;
  f.bindings.executorService.run = async (_request, callback) => { entered.resolve(); await release.promise; return callback({}); };
  await f.accept({}, f.request, false, () => { if (!authorized) throw denied(); });
  const executing = f.run(); await entered.promise; authorized = false; release.resolve();
  await assert.rejects(executing, { code: 'MOBILE_UNAUTHORIZED' }); assert.equal(f.launches(), 0);
});
test('ordinary desktop IPC cannot supply a trusted callback through request JSON', async () => {
  const f = admissionFixture();
  const accepted = await f.accept({}, { ...f.request, authorize() { throw Error('untrusted request field'); } });
  assert.equal(accepted.ok, true); await f.run(); assert.equal(f.launches(), 1);
  assert.equal(f.bindings.currentState.bots[0].messages.at(-1).text, 'confirmed result');
});
test('revocation after launch preserves an already-running desktop result', async () => {
  const f = admissionFixture(), launched = deferred(), finish = deferred(); let authorized = true;
  f.bindings.launchDesktopChat = async (_event, _request, _bot, turn) => {
    turn.controller.execution = finish.promise;
    turn.controller.desktopTerminal = { channel: 'llm:done', payload: { text: 'running result retained' } };
    launched.resolve();
  };
  await f.accept({}, f.request, false, () => { if (!authorized) throw denied(); });
  const executing = f.run(); await launched.promise; authorized = false; finish.resolve(); await executing;
  assert.equal(f.bindings.currentState.bots[0].messages.at(-1).text, 'running result retained');
});
