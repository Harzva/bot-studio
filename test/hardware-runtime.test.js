'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const { WebSocket } = require('ws');
const { HardwareRuntime, settleHardwareCleanup } = require('../src/hardware-runtime');
const { HardwareGateway } = require('../src/hardware-gateway');
const { HardwareManager } = require('../src/hardware-manager');
const { readHardwareConfig } = require('../src/hardware-config');
const device = { id: 'usb-' + 'a'.repeat(24), deviceMac: '02:00:00:00:00:01', token: 'fixture-private-token-01234567890123456789' };
const pairing = { host: '127.0.0.1', bindHost: '127.0.0.1', port: 0, devices: [device] };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 150; i++) { if (predicate()) return; await delay(5); }
  throw new Error('fixture timeout');
}
function fakeRenderer() { return { mainFrame: {}, send() {}, isDestroyed: () => false, isLoadingMainFrame: () => false }; }
function fakeAudio(start) {
  const audio = new EventEmitter();
  Object.assign(audio, { ready: false, closed: false, setSession(value) { this.session = value; },
    setSuppressed() {}, invalidate() {}, feedOpus() {},
    start: start || (async () => { throw Object.assign(Error('AUDIO_MODEL_MISSING'), { code: 'AUDIO_MODEL_MISSING' }); }),
    close: async () => { audio.closed = true; audio.ready = false; audio.emit('state', { state: 'closed', ready: false }); } });
  return audio;
}
function fixture(t, options = {}) {
  const { allowCloseFailure = false, ...runtimeOptions } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-runtime-'));
  const manager = new HardwareManager({ platform: 'linux', getCompanion: () => ({ enabled: false }) });
  const runtime = new HardwareRuntime({ dir, root: path.resolve(__dirname, '..'), manager,
    getCompanion: () => ({ enabled: false }), createAudio: () => fakeAudio(), ...runtimeOptions });
  t.after(async () => { await runtime.close().catch(error => { if (!allowCloseFailure) throw error; }); await manager.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, manager, runtime };
}
function upload(url, buffer) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end(buffer);
  });
}
test('missing pairing stays inert, preserves explicit voice absence and cannot capture', async t => {
  const { runtime, manager, dir } = fixture(t);
  await runtime.start();
  assert.equal(runtime.gateway, undefined);
  assert.equal(manager.snapshot().gateway, null);
  assert.deepEqual(manager.snapshot().bridge, { available: false, status: 'unavailable', reason: 'VOICE_RUNTIME_UNAVAILABLE' });
  await assert.rejects(runtime.captureScreen(), { code: 'DISPLAY_UNAVAILABLE' });
  assert.deepEqual(fs.readdirSync(dir), []);
});
test('hardware runtime injects the sole host input arbiter into its voice coordinator', async t => {
  const inputArbiter = new (require('../src/voice-input-arbiter').VoiceInputArbiter)();
  const { runtime } = fixture(t, { inputArbiter, readConfig: () => pairing });
  await runtime.start();
  assert.equal(runtime.voiceRuntime.inputArbiter, inputArbiter);
  assert.equal(inputArbiter.snapshot().count, 0);
});
test('pairing file is private and read only; malformed/symlink configurations never start a listener', async t => {
  const { runtime, manager, dir } = fixture(t);
  const file = path.join(dir, 'hardware-pairing.json');
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, ...pairing, port: 18789 }), { mode: 0o644 });
  // The test must exercise permissive permissions even when run with umask 077.
  fs.chmodSync(file, 0o644);
  const bytes = fs.readFileSync(file);
  await runtime.start();
  assert.equal(manager.snapshot().bridgeError, 'HARDWARE_CONFIG_PRIVATE');
  assert.equal(runtime.gateway, undefined);
  assert.deepEqual(fs.readFileSync(file), bytes);
  fs.chmodSync(file, 0o600);
  assert.equal(readHardwareConfig(dir).devices[0].token, device.token);
  fs.renameSync(file, file + '.real'); fs.symlinkSync(file + '.real', file);
  assert.throws(() => readHardwareConfig(dir), /HARDWARE_CONFIG_PRIVATE/);
});
test('gateway starts without audio or a renderer; JPEG framing fixture travels only to the requesting caller', async t => {
  const { runtime, manager } = fixture(t, { readConfig: () => pairing });
  await runtime.start();
  assert.equal(manager.snapshot().gateway.running, true);
  assert.equal(manager.snapshot().bridge.available, false);
  const ws = new WebSocket(runtime.gateway.status().websocketUrl, { headers: {
    'Device-Id': device.deviceMac, 'Protocol-Version': '1', Authorization: 'Bearer ' + device.token } });
  t.after(() => ws.terminate());
  const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const calls = []; let sessionId, uploadStatus;
  const names = ['self.screen.snapshot', 'self.get_device_status', 'self.openbot.set_companion',
    'self.openbot.get_companion', 'self.openbot.clear_companion', 'self.openbot.set_audio_enabled'];
  ws.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.type === 'hello') sessionId = message.session_id;
    if (message.type !== 'mcp' || message.payload.id === undefined) return;
    const p = message.payload;
    let result = {};
    if (p.method === 'initialize') result = { protocolVersion: '2024-11-05' };
    if (p.method === 'tools/list') result = { tools: names.map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) };
    if (p.method === 'tools/call') {
      calls.push(p.params);
      if (p.params.name === 'self.screen.snapshot') upload(p.params.arguments.url, jpeg).then(status => { uploadStatus = status; });
      result = { structuredContent: p.params.name === 'self.get_device_status'
        ? { audio_speaker: { volume: 7 }, network: { signal: 'strong', ssid: 'fixture' }, token: 'discard-this' }
        : { state: 'empty', active: null, audio_enabled: false } };
    }
    ws.send(JSON.stringify({ type: 'mcp', session_id: sessionId, payload: { jsonrpc: '2.0', id: p.id, result } }));
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', version: 1, transport: 'websocket', features: { mcp: true },
    audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } }));
  await until(() => manager.snapshot().display?.status === 'disabled' && manager.snapshot().display?.live?.volume === 7);
  const shot = await runtime.captureScreen();
  assert.equal(shot.dataUrl, 'data:image/jpeg;base64,' + jpeg.toString('base64'));
  await until(() => uploadStatus === 200);
  assert(calls.some(p => p.name === 'self.openbot.set_audio_enabled' && p.arguments.enabled === false));
  const snapshot = JSON.stringify(manager.snapshot());
  assert(!snapshot.includes(device.token)); assert(!snapshot.includes('discard-this')); assert(!snapshot.includes('data:image'));
  const port = runtime.gateway.status().port;
  await runtime.close(); await runtime.close();
  assert.equal(runtime.gateway.status().running, false);
  assert.equal(runtime.display.snapshot().status, 'offline');
  assert.equal(runtime.gateway.listenerCount('state'), 0);
  await assert.rejects(runtime.captureScreen(), { code: 'DISPLAY_UNAVAILABLE' });
  await assert.rejects(new Promise((resolve, reject) => http.get(`http://127.0.0.1:${port}/health`, { agent: false }, resolve).on('error', reject)), { code: 'ECONNREFUSED' });
});
test('listen failure and concurrent startup shutdown close all transport resources', async t => {
  const occupied = http.createServer(); occupied.listen(0, '127.0.0.1'); await once(occupied, 'listening');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const failed = fixture(t, { readConfig: () => ({ ...pairing, port: occupied.address().port }) });
  await failed.runtime.start();
  assert.equal(failed.manager.snapshot().bridgeError, 'GATEWAY_LISTEN_FAILED');
  assert.equal(failed.runtime.gateway.status().running, false);
  assert.equal(failed.runtime.display.timer, undefined);
  const concurrent = fixture(t, { readConfig: () => pairing });
  const starting = concurrent.runtime.start();
  await concurrent.runtime.close(); await starting;
  assert.equal(concurrent.runtime.gateway.status().running, false);
  assert.equal(concurrent.runtime.display.timer, undefined);
});
test('main and preload retain owner-checked IPC and close runtime during shutdown', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  assert.match(preload, /hardwareSnapshot: \(\) => ipcRenderer\.invoke\('hardware:snapshot'\)/);
  const lifecycle = fs.readFileSync(require.resolve('../src/main-domains/window-lifecycle'), 'utf8');
  const profile = fs.readFileSync(require.resolve('../src/main-domains/profile-vault-ops'), 'utf8');
  assert.match(main, /registerBotsTasksIpc\(\{ handle, ipcMain, ctx: mainDomainCtx/);
  assert.match(main, /event\.sender !== win\.webContents/);
  let capture, open = false, captures = 0;
  require('../src/main-domains/ipc-bots-tasks').registerBotsTasksIpc({
    ctx: { assertExecutionOpen() { if (!open) throw Error('closed'); },
      hardwareRuntime: { captureScreen() { captures++; return 'snapshot'; } } },
    handle(name, handler) { if (name === 'hardware:snapshot') capture = handler; }
  });
  assert.throws(() => capture(), /closed/);
  assert.equal(captures, 0);
  open = true;
  assert.equal(capture(), 'snapshot');
  assert.equal(captures, 1);
  assert.match(lifecycle, /settleHardwareCleanup\(\[\s*\(\) => mainCtx\.hardwareInputModes\?\.close\(\), \(\) => mainCtx\.hardwareRuntime\?\.close\(\), \(\) => mainCtx\.hardwareManager\?\.dispose\(\)/);
  assert.match(lifecycle, /hardwareRuntime\?\.refresh\(\)/);
  assert.match(lifecycle, /isExecutionOpen: \(\) => !mainCtx\.profileWriteBlocked && !mainCtx\.executionClosing && !mainCtx\.shutdownStarted/);
  assert.match(lifecycle, /hardwareInputModes.start\(\)/);
  assert.doesNotMatch(lifecycle, /hardwareRuntime\.start\(\)/);
  assert.match(profile, /async function blockProfileWrites\(\)[\s\S]*?const hardwareCleanup = require\('\.\.\/hardware-runtime'\)\.settleHardwareCleanup\([\s\S]*?await hardwareCleanup;/);
});
test('startup under a profile/execution fence reads no pairing, creates no cache and starts no listener', async t => {
  let reads = 0;
  const { runtime, manager, dir } = fixture(t, { isExecutionOpen: () => false, readConfig: () => { reads++; return pairing; } });
  await runtime.start(); await runtime.close();
  assert.equal(reads, 0);
  assert.equal(runtime.gateway, undefined);
  assert.equal(manager.snapshot().bridgeError, 'HARDWARE_RUNTIME_BLOCKED');
  assert.deepEqual(fs.readdirSync(dir), []);
  await assert.rejects(runtime.captureScreen(), { code: 'DISPLAY_UNAVAILABLE' });
});
test('late blocking fences ready events, render/capture, and live/timer commands before they can send', async t => {
  let open = true, commands = 0;
  t.mock.method(HardwareGateway.prototype, 'call', async () => {
    commands++;
    return { structuredContent: { state: 'empty', active: null, audio_enabled: false } };
  });
  const { runtime, dir } = fixture(t, { isExecutionOpen: () => open, readConfig: () => pairing });
  await runtime.start();
  runtime.gateway.getToolSchemas = () => ['set_audio_enabled', 'set_companion', 'clear_companion', 'get_companion']
    .map(name => ({ name: 'self.openbot.' + name }));
  open = false;
  runtime.gateway.emit('state', { deviceId: device.id, sessionId: 'blocked', generation: 1, state: 'connected', ready: true });
  await runtime.close();
  runtime.display.refresh(); await runtime.display.refreshLive();
  await assert.rejects(runtime.captureScreen(), { code: 'DISPLAY_UNAVAILABLE' });
  assert.equal(commands, 0);
  assert.equal(runtime.gateway.status().running, false);
  assert.equal(runtime.avatar.closed, true);
  assert.equal(runtime.display.closed, true);
  assert.equal(runtime.display.timer?._destroyed, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});
test('display polling detects a late lifecycle fence and closes instead of scheduling retries', async t => {
  let open = true, commands = 0;
  t.mock.method(HardwareGateway.prototype, 'call', async () => { commands++; return { structuredContent: { state: 'empty', active: null } }; });
  const { runtime } = fixture(t, { isExecutionOpen: () => open, readConfig: () => pairing });
  await runtime.start();
  open = false;
  await until(() => runtime.closed);
  await runtime.close();
  assert.equal(commands, 0);
  assert.equal(runtime.display.timer?._destroyed, true);
  assert.equal(runtime.gateway.status().running, false);
});
test('blocking a pending capture or render discards its late result and never sends a companion update', async t => {
  let open = true, resolveShot, resolveRender, cancelled = 0;
  const commands = [];
  t.mock.method(HardwareGateway.prototype, 'call', async (_id, name) => {
    commands.push(name); return { structuredContent: { state: 'empty', active: null } };
  });
  const { runtime } = fixture(t, { isExecutionOpen: () => open, readConfig: () => pairing,
    getCompanion: () => ({ enabled: true, bot: { id: 'fixture-bot', name: 'fixture', avatar: 'orbit' } }) });
  await runtime.start();
  runtime.gateway.getToolSchemas = () => ['self.screen.snapshot', 'self.openbot.set_companion',
    'self.openbot.get_companion', 'self.openbot.clear_companion'].map(name => ({ name }));
  runtime.gateway.expectSnapshot = () => ({ url: 'http://fixture/pending',
    promise: new Promise(resolve => { resolveShot = resolve; }), cancel: () => { cancelled++; } });
  runtime.avatar.render = () => new Promise(resolve => { resolveRender = resolve; });
  runtime.gateway.emit('state', { deviceId: device.id, sessionId: 'pending', generation: 1, state: 'connected', ready: true });
  assert.equal(typeof resolveRender, 'function');
  const capture = runtime.captureScreen();
  const rejected = assert.rejects(capture, { code: 'DISPLAY_SESSION_STALE' });
  open = false; runtime.refresh();
  await runtime.close();
  resolveShot({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
  resolveRender(Buffer.from('late GIF'));
  await rejected; await Promise.resolve();
  assert.equal(cancelled, 1);
  assert.deepEqual(commands, ['self.screen.snapshot']);
  assert.equal(runtime.display.snapshot().sessionId, null);
});
test('blocking during an asynchronous gateway start drains its late listener without display actions', async t => {
  let release, open = true;
  const barrier = new Promise(resolve => { release = resolve; });
  const start = HardwareGateway.prototype.start;
  t.mock.method(HardwareGateway.prototype, 'start', async function () { await barrier; return start.call(this); });
  const { runtime, dir } = fixture(t, { isExecutionOpen: () => open, readConfig: () => pairing });
  const starting = runtime.start();
  open = false;
  const closing = runtime.close();
  release(); await starting; await closing;
  assert.equal(runtime.gateway.status().running, false);
  assert.equal(runtime.display.timer, undefined);
  assert.equal(runtime.avatar.closed, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});
test('runtime cleanup waits for all resources then propagates a failed close', async t => {
  const { runtime } = fixture(t, { readConfig: () => pairing });
  await runtime.start();
  const close = runtime.display.close.bind(runtime.display);
  const failure = Object.assign(Error('fixture close failed'), { code: 'HARDWARE_FIXTURE_CLEANUP' });
  runtime.display.close = () => { close(); throw failure; };
  await assert.rejects(runtime.disposeResources(), error => error === failure);
  assert.equal(runtime.gateway.status().running, false);
  assert.equal(runtime.avatar.closed, true);
  runtime.display.close = close;
});
test('shutdown aggregate waits for peer cleanup and propagates real manager cleanup timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const manager = new HardwareManager({ platform: 'linux' });
  manager.active = { promise: new Promise(() => {}), closed: false };
  let finishPeer, peerDone = false;
  const peer = new Promise(resolve => { finishPeer = () => { peerDone = true; resolve(); }; });
  const cleanup = settleHardwareCleanup([() => manager.dispose(), () => peer]);
  let settled = false;
  cleanup.catch(() => { settled = true; });
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(16000);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, false);
  finishPeer();
  await assert.rejects(cleanup, { code: 'HARDWARE_CLEANUP_TIMEOUT' });
  assert.equal(peerDone, true);
  assert.equal(manager.disposed, true);
});


test('delayed ASR adopts the current ready session without restarting mirror and unmutes only actual readiness', async t => {
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const audio = fakeAudio(async () => { await barrier; audio.ready = true; audio.emit('state', { state: 'ready', ready: true }); });
  const target = { id: 'target', name: 'Target' };
  let profile = null, renderer = null;
  const { runtime, manager } = fixture(t, { readConfig: () => pairing, createAudio: () => audio, getTarget: () => target,
    readTtsProfile: () => profile, getRenderer: () => renderer });
  await runtime.start();
  assert.equal(runtime.gateway.status().running, true);
  assert.equal(manager.snapshot().bridge.available, false);
  assert.equal(runtime.display.audioEnabled, false);
  const current = { id: device.id, sessionId: 'ready-before-asr', generation: 4, connected: true, ready: true, state: 'connected' };
  const status = runtime.gateway.status.bind(runtime.gateway);
  runtime.gateway.status = () => ({ ...status(), devices: [current] });
  runtime.gateway.getPttCapabilities = () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true });
  runtime.gateway.getToolSchemas = () => [{ name: 'self.openbot.set_ptt' }];
  release(); await runtime.voiceStartPromise;
  assert.equal(runtime.voice.session.sessionId, current.sessionId);
  assert.equal(audio.session.generation, 4);
  assert.equal(manager.snapshot().bridge.available, false);
  assert.equal(manager.snapshot().bridge.reason, 'QWEN_TTS_PROFILE_REQUIRED');
  assert.equal(runtime.display.audioEnabled, false);
  assert.equal(runtime.gateway.status().running, true);
  profile = { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKey: 'fixture-private-key-abcdefghijklmnopqrstuvwxyz' };
  runtime.refresh();
  assert.equal(manager.snapshot().bridge.available, false);
  assert.equal(manager.snapshot().bridge.reason, 'HARDWARE_RENDERER_UNAVAILABLE');
  renderer = fakeRenderer(); runtime.refresh();
  assert.equal(manager.snapshot().bridge.available, true);
  assert.equal(runtime.display.audioEnabled, true);
  assert.equal(manager.snapshot().bridge.tts.phase, 'configured');
  assert.equal(manager.snapshot().bridge.tts.authentication, 'unverified');
  assert(!JSON.stringify(manager.snapshot()).includes('fixture-private-key'));
  audio.ready = false; audio.emit('error', { code: 'AUDIO_WORKER_EXITED' });
  assert.equal(runtime.display.audioEnabled, false);
  assert.equal(runtime.gateway.status().running, true);
  assert.equal(runtime.display.closed, false);
});

test('ASR and local TTS failures preserve mirror capture and expose separate diagnostics', async t => {
  const local = new EventEmitter();
  Object.assign(local, { snapshot: () => ({ provider: 'mlx-local', phase: 'error', error: 'LOCAL_TTS_RUNTIME_MISSING' }),
    start: async () => { throw Object.assign(Error('missing'), { code: 'LOCAL_TTS_RUNTIME_MISSING' }); },
    close: async () => { local.closed = true; } });
  const { runtime, manager } = fixture(t, { readConfig: () => ({ ...pairing, localTts: {} }), createLocalRuntime: () => local });
  await runtime.start(); await runtime.voiceStartPromise; await runtime.localStartPromise;
  assert.equal(runtime.gateway.status().running, true);
  assert.equal(runtime.display.closed, false);
  runtime.display.captureScreen = async () => ({ buffer: Buffer.from('fixture-jpeg') });
  assert.equal((await runtime.captureScreen()).dataUrl, 'data:image/jpeg;base64,' + Buffer.from('fixture-jpeg').toString('base64'));
  assert.equal(manager.snapshot().bridge.available, false);
  assert.equal(manager.snapshot().bridge.reason, 'AUDIO_MODEL_MISSING');
  assert.equal(manager.snapshot().bridge.tts.error, 'LOCAL_TTS_RUNTIME_MISSING');
  assert.equal(manager.snapshot().bridgeError, null);
  await runtime.close(); assert.equal(local.closed, true);
});

test('closing during delayed ASR start drains its promise and removes every voice listener without closing mirror twice', async t => {
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const audio = fakeAudio(async () => { await barrier; });
  audio.close = async () => { audio.closed = true; release(); };
  const { runtime } = fixture(t, { readConfig: () => pairing, createAudio: () => audio });
  await runtime.start(); const voice = runtime.voice;
  let gatewayCloses = 0;
  const close = runtime.gateway.close.bind(runtime.gateway);
  runtime.gateway.close = () => { gatewayCloses++; return close(); };
  runtime.invalidateRenderer();
  await runtime.close();
  assert.equal(audio.closed, true);
  assert.equal(voice.timer, undefined);
  assert.equal(runtime.gateway.status().running, false);
  assert.equal(gatewayCloses, 1);
  for (const name of ['state', 'audio', 'listen', 'abort']) assert.equal(runtime.gateway.listenerCount(name), 0);
  for (const name of ['wake', 'transcript', 'captureTailCompleted', 'state', 'error']) assert.equal(audio.listenerCount(name), 0);
  assert.equal(runtime.cancellationLedger.closed, true);
  assert.equal(runtime.voiceRuntime.closed, true);
});

test('failed audio cleanup still joins a delayed startup before propagating its resource failure', async t => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const audio = fakeAudio(() => barrier);
  const failure = Object.assign(Error('fixture resource cleanup'), { code: 'AUDIO_FIXTURE_CLEANUP' });
  audio.close = async () => { audio.closed = true; throw failure; };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-runtime-cleanup-'));
  const manager = new HardwareManager({ platform: 'linux', getCompanion: () => ({ enabled: false }) });
  const runtime = new HardwareRuntime({ dir, root: path.resolve(__dirname, '..'), manager,
    getCompanion: () => ({ enabled: false }), readConfig: () => pairing, createAudio: () => audio });
  t.after(async () => { release(); await runtime.close().catch(() => {}); await manager.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  await runtime.start();
  let settled = false;
  const closing = runtime.close(); closing.catch(() => { settled = true; });
  await delay(10);
  assert.equal(settled, false);
  assert.equal(runtime.gateway.status().running, true, 'transport stays owned until voice cleanup finishes');
  release();
  await assert.rejects(closing, error => error === failure);
  assert.equal(runtime.gateway.status().running, false);
});


test('actual local runtime phases gate full voice readiness and never gate mirror capture', async t => {
  const { HardwareLocalRuntime } = require('../src/hardware-local-runtime');
  const local = new HardwareLocalRuntime({ python: '/nonexistent/openbot/bin/python' });
  local.start = async () => { local.change('starting'); };
  const audio = fakeAudio(async () => { audio.ready = true; audio.emit('state', { state: 'ready', ready: true }); });
  const { runtime, manager } = fixture(t, { readConfig: () => ({ ...pairing, localTts: {} }),
    createLocalRuntime: () => local, createAudio: () => audio, getTarget: () => ({ id: 'target' }), getRenderer: () => fakeRenderer() });
  await runtime.start(); await runtime.voiceStartPromise;
  const deviceState = { id: device.id, sessionId: 'local-tts-session', generation: 1, connected: true, ready: true, state: 'connected' };
  const status = runtime.gateway.status.bind(runtime.gateway);
  runtime.gateway.status = () => ({ ...status(), devices: [deviceState] });
  runtime.gateway.getPttCapabilities = () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true });
  runtime.gateway.getToolSchemas = () => [{ name: 'self.openbot.set_ptt' }];
  runtime.gateway.emit('state', { ...deviceState, deviceId: device.id });
  runtime.display.captureScreen = async () => ({ buffer: Buffer.from('mirror') });
  for (const phase of ['starting', 'warming', 'ready', 'error']) {
    local.change(phase, phase === 'error' ? 'LOCAL_TTS_WARMUP_FAILED' : null);
    assert.equal(manager.snapshot().bridge.tts.phase, phase);
    assert.equal(manager.snapshot().bridge.available, phase === 'ready');
    assert.equal(runtime.display.audioEnabled, phase === 'ready');
    if (phase !== 'ready') assert.equal(manager.snapshot().bridge.reason, phase === 'error' ? 'LOCAL_TTS_WARMUP_FAILED' : 'LOCAL_TTS_NOT_READY');
    assert.equal(runtime.gateway.status().running, true);
    assert.equal(runtime.display.closed, false);
    assert.equal((await runtime.captureScreen()).ok, true);
  }
});

test('window retention follows actual pending voice ownership through provider degradation and releases proved idle obligations', async t => {
  let open = true;
  const { runtime } = fixture(t, { readConfig: () => pairing, isExecutionOpen: () => open });
  await runtime.start(); await runtime.voiceStartPromise;
  assert.equal(runtime.keepWorkbenchAlive(), false);
  const voice = runtime.voice, chat = runtime.chat;
  for (const key of ['recording', 'transcribing', 'stopRequested', 'cancelPending']) {
    voice[key] = true; assert.equal(runtime.keepWorkbenchAlive(), true, key); voice[key] = key === 'cancelPending' ? null : false;
  }
  const consumer = { completion: Promise.resolve() };
  voice.speechConsumers.add(consumer); assert.equal(runtime.keepWorkbenchAlive(), true); voice.speechConsumers.clear();
  chat.runs.set('model-run', {}); assert.equal(runtime.keepWorkbenchAlive(), true); chat.runs.clear();
  chat.speechRuns.add({}); assert.equal(runtime.keepWorkbenchAlive(), true); chat.speechRuns.clear();
  chat.tickets.set('ticket', { expiresAt: Date.now() + 10000 }); assert.equal(runtime.keepWorkbenchAlive(), true);
  chat.tickets.set('ticket', { expiresAt: 0 }); assert.equal(runtime.keepWorkbenchAlive(), false); chat.tickets.clear();
  const revoked = {};
  chat.revokedRuns.set('old', revoked); assert.equal(runtime.keepWorkbenchAlive(), true);
  revoked.executionProof = { confirmed: true }; assert.equal(runtime.keepWorkbenchAlive(), false);
  revoked.draining = Promise.resolve(); assert.equal(runtime.keepWorkbenchAlive(), true); chat.revokedRuns.clear();
  voice.revokedRuns.add('unconfirmed'); assert.equal(runtime.keepWorkbenchAlive(), true); voice.revokedRuns.clear();
  voice.revokedTickets.set('unconfirmed-ticket', {}); assert.equal(runtime.keepWorkbenchAlive(), true); voice.revokedTickets.clear();
  voice.recording = true; open = false; assert.equal(runtime.keepWorkbenchAlive(), false);
  open = true; voice.recording = false;
  await runtime.close(); assert.equal(runtime.keepWorkbenchAlive(), false);
});

async function recordingRuntime(t, { physical = false, deferStopAck = false, allowCloseFailure = false } = {}) {
  const calls = [], order = []; let runtime, stopAck;
  t.mock.method(HardwareGateway.prototype, 'call', async function (deviceId, name, args) {
    calls.push({ deviceId, name, args });
    if (name === 'self.openbot.set_ptt' && args.pressed === false) {
      order.push('stop-rpc');
      if (deferStopAck) await new Promise(resolve => { stopAck = resolve; });
    }
    return { structuredContent: {} };
  });
  const audio = fakeAudio(async () => { audio.ready = true; audio.emit('state', { state: 'ready', ready: true }); });
  let boundary;
  audio.manualStart = () => { boundary = { identity: { ...audio.session }, captureId: 'worker-capture', epoch: 1 }; return true; };
  audio.readCaptureBoundary = () => boundary;
  const renderer = fakeRenderer();
  renderer.send = (channel, value) => {
    if (channel !== 'hardware:invalidated') return;
    queueMicrotask(() => runtime.rendererCancellation.acknowledge({ ...value, proof: { pendingCleared: true, ticketsRevoked: true } },
      { sender: renderer, senderFrame: renderer.mainFrame }));
  };
  ({ runtime } = fixture(t, { readConfig: () => pairing, createAudio: () => audio, allowCloseFailure,
    getTarget: () => ({ id: 'shutdown-bot' }), getRenderer: () => renderer,
    readTtsProfile: () => ({ baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKey: 'fixture-private-key-abcdefghijklmnopqrstuvwxyz' }) }));
  await runtime.start(); await runtime.voiceStartPromise;
  const current = { id: device.id, sessionId: 'shutdown-session', generation: 9, connected: true, ready: true, state: 'connected' };
  const status = runtime.gateway.status.bind(runtime.gateway);
  runtime.gateway.status = () => ({ ...status(), devices: [current] });
  runtime.gateway.getPttCapabilities = () => ({ version: 2, limit_policy: 'cancel', stop_reasons: true });
  runtime.gateway.getToolSchemas = () => [{ name: 'self.openbot.set_ptt' }];
  runtime.gateway.emit('state', { ...current, deviceId: device.id });
  await until(() => !runtime.voice.cancelPending && !runtime.voiceRuntime.rebinding);
  let capture;
  if (physical) {
    runtime.gateway.emit('listen', { deviceId: device.id, sessionId: current.sessionId, generation: current.generation,
      state: 'start', mode: 'manual', captureId: 'gpio-shutdown' });
    capture = { ...runtime.voice.identity(), captureId: runtime.voice.captureId };
    assert.equal(runtime.pttControl.capture, null, 'GPIO initially owns no desktop control token');
  } else capture = await runtime.pttControl.start();
  assert.equal(runtime.voice.recording, true);
  await until(() => !runtime.voice.cancelPending);
  runtime.voice.on('changed', value => { if (value.ptt.deviceStopConfirmed) order.push('physical-stop'); });
  const closeGateway = runtime.gateway.close.bind(runtime.gateway);
  runtime.gateway.close = async () => { order.push('gateway-close'); await closeGateway(); stopAck?.(); };
  return { runtime, capture, current, calls, order, audio };
}

test('shutdown drains current desktop PTT using real stop proof before gateway close, even before a delayed ACK', async t => {
  const f = await recordingRuntime(t, { deferStopAck: true });
  let settled = false;
  const closing = f.runtime.close(); closing.then(() => { settled = true; });
  await until(() => f.calls.some(item => item.args?.pressed === false));
  assert.equal(f.runtime.gateway.status().running, true);
  await assert.rejects(f.runtime.gateway.call(device.id, 'self.get_device_status', {}), { code: 'HARDWARE_RUNTIME_BLOCKED' });
  await assert.rejects(f.runtime.gateway.call(device.id, 'self.openbot.set_ptt', { pressed: false, capture_id: f.capture.captureId, reason: 'cancel' }), { code: 'HARDWARE_RUNTIME_BLOCKED' });
  await assert.rejects(f.runtime.pttControl.gateway.call(device.id, 'self.openbot.set_ptt', { pressed: true, capture_id: f.capture.captureId, reason: 'cancel' }), { code: 'HARDWARE_RUNTIME_BLOCKED' });
  await assert.rejects(f.runtime.pttControl.start());
  f.runtime.gateway.emit('listen', { ...f.capture, sessionId: 'wrong-session', state: 'stop', mode: 'manual', reason: 'cancel' });
  assert.equal(settled, false); assert.equal(f.runtime.gateway.status().running, true);
  f.runtime.gateway.emit('listen', { ...f.capture, state: 'stop', mode: 'manual', reason: 'cancel' });
  await closing;
  assert.equal(f.runtime.pttCleanupProof.physicalStopConfirmed, true);
  assert.equal(f.runtime.pttCleanupProof.captureId, f.capture.captureId);
  assert(f.order.indexOf('physical-stop') < f.order.indexOf('gateway-close'));
  assert.equal(f.calls.filter(item => item.args?.pressed === false).length, 1);
  assert.equal(f.calls.filter(item => item.args?.pressed === true).length, 1);
  assert.equal(f.runtime.gateway.status().running, false); assert.equal(f.audio.closed, true);
});

test('shutdown adopts a physical GPIO capture and waits for its matching stop boundary', async t => {
  const f = await recordingRuntime(t, { physical: true });
  const closing = f.runtime.close();
  await until(() => f.calls.some(item => item.args?.pressed === false));
  assert.equal(f.runtime.gateway.status().running, true);
  f.runtime.gateway.emit('listen', { ...f.capture, state: 'stop', mode: 'manual', reason: 'cancel' });
  await closing;
  assert.equal(f.runtime.pttCleanupProof.captureId, 'gpio-shutdown');
  assert.equal(f.runtime.pttCleanupProof.physicalStopConfirmed, true);
  assert(f.order.indexOf('physical-stop') < f.order.indexOf('gateway-close'));
});

test('shutdown RPC ACK alone times out without inventing physical stop and still closes every owner', async t => {
  const f = await recordingRuntime(t, { allowCloseFailure: true });
  f.runtime.pttControl.stopTimeoutMs = 30;
  await assert.rejects(f.runtime.close(), { code: 'HARDWARE_PTT_STOP_TIMEOUT' });
  assert.equal(f.runtime.pttCleanupProof, undefined);
  assert.equal(f.runtime.gateway.status().running, false);
  assert.equal(f.runtime.display.closed, true); assert.equal(f.runtime.avatar.closed, true);
  assert.equal(f.runtime.voice.closed, true); assert.equal(f.audio.closed, true);
  assert.equal(f.runtime.cancellationLedger.closed, true);
});

test('shutdown cleanup capability cannot send false to a replaced physical generation', async t => {
  const f = await recordingRuntime(t, { allowCloseFailure: true });
  f.runtime.pttControl.stopTimeoutMs = 30;
  const closing = f.runtime.close();
  f.current.generation++; f.current.sessionId = 'replacement-session';
  await assert.rejects(closing, { code: 'HARDWARE_PTT_STOP_TIMEOUT' });
  assert.equal(f.calls.filter(item => item.args?.pressed === false).length, 0);
  assert.equal(f.runtime.pttCleanupProof, undefined);
  assert.equal(f.runtime.gateway.status().running, false); assert.equal(f.audio.closed, true);
});

test('physical endpoint uses injected shared provider but its detach never closes the app-owned service', async t => {
  const shared = Object.assign(new EventEmitter(), { starts: [], closes: 0,
    snapshot: () => ({ provider: 'mlx-local', phase: 'ready' }),
    async start(options) { this.starts.push(options); },
    streamOpus() { return (async function* () { yield Buffer.from([1]); })(); },
    async close() { this.closes++; } });
  const { runtime } = fixture(t, { readConfig: () => ({ ...pairing, localTts: { port: 18794, voice: 'Ryan' } }), speechProvider: shared });
  await runtime.start(); await runtime.localStartPromise; await runtime.voiceStartPromise;
  assert.equal(runtime.localRuntime, shared); assert.equal(runtime.sharedSpeechProvider, true);
  assert.deepEqual(shared.starts, [{ port: 18794, voice: 'Ryan' }]);
  assert.equal(runtime.ttsSnapshot().phase, 'ready');
  await runtime.close(); assert.equal(shared.closes, 0); assert.equal(shared.listenerCount('changed'), 0);
});

test('physical detach releases only its wait on shared warmup, without closing or waiting for the app-owned child', async t => {
  let release;
  const warming = new Promise(resolve => { release = resolve; });
  const shared = Object.assign(new EventEmitter(), { closes: 0,
    snapshot: () => ({ provider: 'mlx-local', phase: 'warming' }), start: () => warming,
    async close() { this.closes++; } });
  const { runtime } = fixture(t, { readConfig: () => ({ ...pairing, localTts: {} }), speechProvider: shared });
  await runtime.start(); await runtime.voiceStartPromise;
  await Promise.race([runtime.close(), new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('Detach waited for shared warmup')), 200); timer.unref(); })]);
  assert.equal(shared.closes, 0); assert.equal(shared.listenerCount('changed'), 0); release();
});
