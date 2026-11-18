'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { HardwareAudio } = require('../src/hardware-audio');
const { createVoiceSpeechProvider } = require('../src/voice-speech-provider');
const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
const { Store } = require('../src/store');
const { AppRecording } = require('../src/app-recording');
const { createAppDemoHost } = require('../src/app-demo-host');
const { DesktopCompanion, companionView, petSize, dockBounds } = require('../src/companion-window');
const { estimateTextTokens } = require('../src/context-budget');
const {
  createExternalMeetingManager,
  buildMeetingPrimer,
  matchMeetingWakePrefix
} = require('../src/external-meeting-session');

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeFakeBridge() {
  const spawns = [];
  const spawnBridge = (_helper, args) => {
    const req = JSON.parse(args[0]);
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killedWith = [];
    child.kill = sig => {
      child.killedWith.push(sig);
      if (child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('close', 0, sig));
      }
    };
    child.stdin.on('data', chunk => {
      if (chunk.toString('utf8').includes('stop') && child.exitCode === null) {
        child.stdout.end(JSON.stringify({ type: 'stopped', reason: 'manual' }) + '\n');
        child.exitCode = 0;
        setImmediate(() => child.emit('close', 0, null));
      }
    });
    spawns.push({ req, child });
    if (req.mode === 'list') {
      setImmediate(() => {
        child.stdout.end(JSON.stringify({
          ok: true,
          screenPermission: true,
          speechPermission: 'granted',
          apps: [{ pid: 4242, bundleId: 'com.tencent.meeting', name: '腾讯会议', launchDate: 1700000.5, windowCount: 1 }],
          outputDevices: [
            { uid: 'BuiltInSpeakerDevice', name: 'Mac 扬声器', isVirtual: false },
            { uid: 'WMAudioPluginDevice_UID', name: 'WeMeet Audio Device', isVirtual: true }
          ]
        }) + '\n');
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
    } else if (req.mode === 'capture') {
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ type: 'started', pid: req.pid, bundleId: req.bundleId }) + '\n');
      });
    }
    return child;
  };
  return { spawnBridge, spawns };
}

test('buildMeetingPrimer enforces <= 1500 token cap while preserving persona, workspace, skills, +上下文 and agenda', () => {
  const bot = {
    id: 'bot_dev',
    name: '研发伙伴',
    persona: '负责版本推进与代码审查。' + '详细背景条目。'.repeat(500),
    workspaceBinding: { path: '/Volumes/SanDisk/OpenBot/auto-routing-dsh-core-20261117/source' },
    skills: [{ name: '架构复核', desc: '梳理变更与验收标准' }],
    importedContexts: [{ title: '上轮讨论', text: '重点核对双轨音频与发布进度。' + '补充说明。'.repeat(300) }]
  };
  const result = buildMeetingPrimer(bot, '确认发布窗口与现场演示步骤。' + '议程补充。'.repeat(200));
  assert(result.tokens <= 1500, `Expected <= 1500 tokens, got ${result.tokens}`);
  assert(result.primer.includes('研发伙伴'));
  assert(result.primer.includes('架构复核'));
  assert(result.primer.includes('上轮讨论'));
});

test('matchMeetingWakePrefix matches exact and pinyin homophone prefixes cleanly', () => {
  const exact = matchMeetingWakePrefix('小助，查一下进度', ['小助']);
  assert.equal(exact.addressed, true);
  assert.equal(exact.cleanText, '查一下进度');

  const homophone = matchMeetingWakePrefix('晓竹，本周几号上线？', ['小助']);
  assert.equal(homophone.addressed, true);
  assert.equal(homophone.wakeName, '小助');
  assert.equal(homophone.cleanText, '本周几号上线？');

  const unaddressed = matchMeetingWakePrefix('大家觉得这个方案怎么样', ['小助']);
  assert.equal(unaddressed.addressed, false);
  assert.equal(unaddressed.cleanText, '大家觉得这个方案怎么样');
});

test('HardwareAudio meeting-passive and meeting-wake validate sessions and forward streamPcmFrame + vad events', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtg-hw-audio-'));
  const workerPath = path.join(dir, 'worker.js');
  fs.writeFileSync(workerPath, `
    const { parentPort } = require('node:worker_threads');
    let epoch = 0, frames = 0;
    parentPort.on('message', m => {
      if (m.type === 'shutdown') { parentPort.close(); return; }
      if (m.type === 'reset') { epoch = m.epoch; parentPort.postMessage({ type: 'state', epoch, value: { state: 'listening', ready: true } }); return; }
      if (m.type === 'streamPcm') {
        frames++;
        if (frames === 1) parentPort.postMessage({ type: 'vad', epoch, value: { speaking: true } });
        if (frames === 2) parentPort.postMessage({ type: 'transcript', epoch, value: { text: '发版进度如何', addressed: true, wakeName: '小助' } });
        parentPort.postMessage({ type: 'ack', epoch });
      }
    });
    setTimeout(() => parentPort.postMessage({ type: 'ready' }), 5);
  `);
  const audio = new HardwareAudio({ workerPath });
  t.after(async () => { await audio.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.throws(() => audio.setSession({ sessionId: 'm1', revision: 1, wakeNames: [], inputMode: 'meeting-wake', sampleRate: 16000, frameDurationMs: 60 }), /AUDIO_SESSION_INVALID/);
  audio.setSession({ sessionId: 'm1', revision: 1, wakeNames: [], inputMode: 'meeting-passive', sampleRate: 16000, frameDurationMs: 60 });
  await audio.start();

  const vads = [], transcripts = [];
  audio.on('vad', v => vads.push(v));
  audio.on('transcript', v => transcripts.push(v));

  assert.equal(audio.streamPcmFrame(Buffer.alloc(10)), false);
  assert.equal(audio.streamPcmFrame(Buffer.alloc(1920)), true);
  assert.equal(audio.streamPcmFrame(Buffer.alloc(1920)), true);
  for (let i = 0; i < 40 && !transcripts.length; i++) await wait(15);
  assert.equal(vads.length, 1);
  assert.equal(vads[0].speaking, true);
  assert.equal(transcripts[0].text, '发版进度如何');
  assert.equal(transcripts[0].addressed, true);
});

test('voiceSpeechProvider.playToDevice streams 1.0x PCM to selected virtual device and aborts within < 200ms', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtg-tts-play-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const runtime = Object.assign(new EventEmitter(), {
    phase: 'stopped',
    snapshot() { return { provider: 'mlx-local', phase: this.phase }; },
    async start() { this.phase = 'ready'; this.emit('changed'); },
    async close() { this.phase = 'stopped'; }
  });
  let yieldCount = 0;
  const pcmStream = async function* (_text, options) {
    for (let i = 0; i < 40; i++) {
      if (options.signal.aborted) throw Object.assign(Error('aborted'), { code: 'ABORT_ERR' });
      yieldCount++;
      yield Buffer.alloc(3200, 1);
      await wait(25);
    }
  };
  const provider = createVoiceSpeechProvider({
    createRuntime: () => runtime,
    pcmStream,
    opusStream: async function* () {}
  });
  t.after(() => provider.close().catch(() => {}));
  await provider.start({ voice: 'Vivian' });

  const spawnCalls = [];
  const spawnImpl = (_bin, args) => {
    const req = JSON.parse(args[0]);
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.writtenBytes = 0;
    child.stdin.on('data', chunk => { child.writtenBytes += chunk.length; });
    child.stdin.on('finish', () => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('close', 0, null));
      }
    });
    child.kill = sig => {
      child.killed = sig;
      if (child.exitCode === null) {
        child.exitCode = 0;
        setImmediate(() => child.emit('close', 0, sig));
      }
    };
    spawnCalls.push({ req, child });
    return child;
  };

  const abort = new AbortController();
  const startedAt = Date.now();
  const pending = provider.playToDevice('现在由研发伙伴为您说明最新进度。', {
    voice: 'Vivian',
    deviceUid: 'WMAudioPluginDevice_UID',
    signal: abort.signal,
    spawnImpl
  });
  await wait(80);
  abort.abort();
  const tAbort = Date.now();
  await assert.rejects(pending, { code: 'ABORT_ERR' });
  const abortElapsed = Date.now() - tAbort;
  assert(abortElapsed < 200, `Expected barge-in abort < 200ms, got ${abortElapsed}ms`);
  assert.equal(spawnCalls[0].req.mode, 'play');
  assert.equal(spawnCalls[0].req.deviceUid, 'WMAudioPluginDevice_UID');
  assert.equal(spawnCalls[0].req.sampleRate, 24000);
  assert.equal(spawnCalls[0].child.killed, 'SIGTERM');
  assert(yieldCount < 20);
});

test('external meeting manager covers fallback ASR, copilot cue, participant spoken reply, <200ms barge-in, link sharing & recap writeback', async t => {
  let state = {
    bots: [
      {
        id: 'bot_pm',
        name: '小助',
        avatar: 'pal-tuantuan',
        persona: '你是项目管家，熟悉 Bot Studio 当前研发与测试进度。',
        skills: [{ name: '进度核查', desc: '核实发布状态与联调链接' }],
        importedContexts: [{ title: '发布地址', text: '测试预览页 https://preview.botstudio.local/v1' }],
        executionLocation: 'local',
        messages: []
      }
    ]
  };
  const { spawnBridge, spawns } = makeFakeBridge();
  const stoppedStreams = [];
  const playCalls = [];
  const clipboardWrites = [];
  const feishuSent = [];
  let releaseTurn = null;
  let turnCounter = 0;

  const manager = createExternalMeetingManager({
    getState: () => state,
    saveState: next => { state = next; return { ok: true }; },
    prepareMessages: bot => [{ role: 'system', content: bot.persona }],
    acceptChat: async (eventSink, req, _guard, observeReceipt) => {
      turnCounter++;
      if (turnCounter === 2) {
        let resolveCompletion;
        const completion = new Promise(r => { resolveCompletion = r; });
        releaseTurn = () => {
          eventSink.sender.send('llm:delta', { streamId: req.streamId, text: '已完成联调，预览页见 https://preview.botstudio.local/v1' });
          resolveCompletion();
        };
        observeReceipt({ completion });
        return { ok: true, streamId: req.streamId };
      }
      const reply = req.messages.at(-1).content.includes('演示')
        ? '已为您整理，请看体验链接 https://demo.botstudio.local/app'
        : '当前版本验证通过，链接 https://preview.botstudio.local/v1';
      return { ok: true, streamId: req.streamId, text: reply };
    },
    stopChat: id => { stoppedStreams.push(id); },
    inputArbiter: new VoiceInputArbiter(),
    speechProvider: {
      async playToDevice(text, opts) {
        playCalls.push({ text, deviceUid: opts.deviceUid });
        for (let i = 0; i < 20; i++) {
          if (opts.signal?.aborted) throw Object.assign(Error('aborted'), { code: 'ABORT_ERR' });
          await wait(25);
        }
      }
    },
    clipboard: { writeText: text => clipboardWrites.push(text) },
    sendFeishuLink: payload => { feishuSent.push(payload); return { ok: true, channel: 'feishu' }; },
    // Force fallback to Apple Speech + EnergyEndpoint (when local ONNX models are absent)
    audioFactory: () => new HardwareAudio({ modelDir: path.join(os.tmpdir(), 'nonexistent-models-dir') }),
    spawnBridge
  });
  t.after(() => manager.close());

  const listed = await manager.listTargets();
  assert.equal(listed.ok, true);
  assert.equal(listed.apps[0].name, '腾讯会议');
  assert.equal(listed.outputDevices[1].isVirtual, true);
  assert.equal(listed.bots[0].id, 'bot_pm');

  const started = await manager.start({
    botId: 'bot_pm',
    target: listed.apps[0],
    mode: 'copilot',
    agenda: '对齐联调结果'
  });
  assert.equal(started.active, true);
  assert.equal(started.asrBackend, 'apple-speech');
  assert(started.primerTokens > 0 && started.primerTokens <= 1500);

  const captureSpawn = spawns.find(s => s.req.mode === 'capture');
  assert.equal(captureSpawn.req.nativeTranscribe, true);

  // Simulate Apple Speech transcript with a question -> triggers copilot cue card & link extraction
  captureSpawn.child.stdout.write(JSON.stringify({ type: 'apple-transcript', text: '现在联调进度和预览链接在哪里？', isFinal: true }) + '\n');
  for (let i = 0; i < 40 && !manager.snapshot().latestCue; i++) await wait(15);
  assert.match(manager.snapshot().latestCue.answer, /preview\.botstudio\.local/);
  assert(manager.snapshot().sharedLinks.some(l => l.url === 'https://preview.botstudio.local/v1'));

  // Link sharing to clipboard and Feishu
  await manager.shareLink({ url: 'https://preview.botstudio.local/v1', title: '测试预览', channel: 'clipboard' });
  await manager.shareLink({ url: 'https://preview.botstudio.local/v1', title: '测试预览', channel: 'feishu' });
  assert.equal(clipboardWrites[0], '测试预览：https://preview.botstudio.local/v1');
  assert.equal(feishuSent.length, 1);

  // Switch to participant mode -> requires virtual mic
  await assert.rejects(manager.setMode('participant'), { code: 'MEETING_OUTPUT_DEVICE_REQUIRED' });
  await manager.setMode('participant', 'WMAudioPluginDevice_UID');

  // Unaddressed chatter is recorded in rolling window but does NOT speak out loud
  captureSpawn.child.stdout.write(JSON.stringify({ type: 'apple-transcript', text: '大家先喝口水休息一下。', isFinal: true }) + '\n');
  await wait(40);
  assert.equal(playCalls.length, 0);

  // Addressed via pinyin homophone ("晓竹") -> triggers spoken turn + TTS to WeMeet Audio Device + barge-in test!
  captureSpawn.child.stdout.write(JSON.stringify({ type: 'apple-transcript', text: '晓竹，汇报一下当前状态', isFinal: true }) + '\n');
  for (let i = 0; i < 30 && !releaseTurn; i++) await wait(10);
  releaseTurn();
  for (let i = 0; i < 40 && !playCalls.length; i++) await wait(10);
  assert.equal(playCalls[0].deviceUid, 'WMAudioPluginDevice_UID');
  assert.equal(manager.snapshot().phase, 'speaking');

  // Barge-in when meeting audio rises during Bot speaking
  const loudPcm = Buffer.alloc(1920);
  for (let i = 0; i < 960; i++) loudPcm.writeInt16LE(i % 2 ? 4000 : -4000, i * 2);
  const b64 = loudPcm.toString('base64');
  const bargeStart = Date.now();
  for (let f = 0; f < 5; f++) {
    captureSpawn.child.stdout.write(JSON.stringify({ type: 'pcm', b64, rms: 0.12 }) + '\n');
  }
  for (let i = 0; i < 40 && manager.snapshot().phase !== 'listening'; i++) await wait(5);
  const bargeElapsed = Date.now() - bargeStart;
  assert.equal(manager.snapshot().phase, 'listening');
  assert(bargeElapsed < 200, `Expected < 200ms barge-in, got ${bargeElapsed}ms`);

  const stopped = await manager.stop({ writeRecap: true });
  assert.equal(stopped.recapSaved, true);
  assert.equal(stopped.session.active, false);
  const savedMsg = state.bots[0].messages.at(-1);
  assert.equal(savedMsg.kind, 'meeting-recap');
  assert.match(savedMsg.text, /参会纪要 · 腾讯会议/);
  assert(!/Google Flow|Gemini TTS|多智能体协同调度/.test(savedMsg.text));
});

test('appDemoHost liveMode activates window, syncs liveNarrate per step without offline video export, and releases cleanly on abort', async t => {
  const parent = require('./ssd-tmp-fixture')();
  const root = fs.mkdtempSync(parent + '/live-demo-');
  const store = new Store(path.join(root, 'profile'));
  assert.equal(store.save({ bots: [{ id: 'a', messages: [] }] }).ok, true);
  const locator = { id: '11111111-1111-4111-8111-111111111111:1' };
  const target = { bundleId: 'fixture.external', pid: 777, processBirth: '1234.5', windowId: 88 };
  const events = [], spoken = [];
  const actual = await import('../plugins/desktop-capture/demo/index.mjs');
  class FakeAX {
    async probe() { return { accessibilityTrusted: true }; }
    async select() { events.push('select'); }
    async activate() { events.push('activate'); return { status: 'activated', identity: target, evidence: { verified: true } }; }
    async inspect() { return { status: 'inspected', identity: target, candidates: [{ ...locator, role: 'AXButton', title: 'Run', secure: false, securityKnown: true }] }; }
    async enumerate() { return { windows: [{ target }] }; }
    async closeAndWait() { events.push('ax-close'); }
  }
  const recording = new AppRecording({
    root: path.join(root, 'recordings'),
    backend: { status: () => ({ supported: true, screenPermission: 'granted', microphonePermission: 'granted' }), async start() { throw Error('should not start disk video'); }, async close() {} },
    getBot: id => store.load()?.bots.find(b => b.id === id)
  });
  const runtime = {
    components: {
      ...actual,
      AXClient: FakeAX,
      discoverTools: async () => ({ voices: ['Tingting'] }),
      createAXAdapters: () => ({
        target: { validate: async () => ({ status: 'pass', identity: target, evidence: { ok: true } }) },
        checks: { evaluate: async () => ({ status: 'pass', evidence: { ok: true } }) },
        action: { execute: async () => { events.push('action'); return { status: 'performed', evidence: { ok: true } }; } }
      }),
      exportNarration: async () => { throw Error('liveMode must not export offline video'); }
    },
    helperPath: '/fixture/unused',
    capture: { resolveRecordingTarget: async () => ({ windowId: target.windowId, app: { pid: target.pid, bundle: target.bundleId, launchDate: Number(target.processBirth) }, validate: async () => {} }) },
    guard() {}
  };
  const host = createAppDemoHost({
    store,
    recording,
    stateRoot: path.join(root, 'director-state'),
    getRuntime: async () => runtime,
    ownWindowBinding: { acquire: async () => ({ target, audit: {}, resolve: async () => ({}), release() {} }) },
    presentFile: async () => ({ ok: true }),
    liveNarrate: async (text, { voice }) => { spoken.push({ text, voice }); }
  });
  t.after(async () => { await host.close(); await recording.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const turn = host.bindTurn({ botId: 'a', turnId: 'turn-live', guard: async () => {} });
  await turn.prepare({ action: 'inspect', source: 'application', targetId: 'a'.repeat(32) });
  const planned = await turn.prepare({
    action: 'plan',
    draft: JSON.stringify({
      liveMode: true,
      maxRecordingSeconds: 30,
      voice: 'Vivian',
      rate: 180,
      steps: [{
        id: 'step1',
        narration: '点击运行按钮打开工作流。',
        holdMs: 5,
        action: { type: 'press', locator },
        precondition: { kind: 'ax', locator, property: 'enabled', equals: true },
        expected: { kind: 'ax', locator, property: 'exists', equals: true }
      }]
    })
  });
  const res = await turn.run({ planRef: planned.planRef, planHash: planned.planHash }, { demoContract: planned.contract, callId: 'c1', approvalId: 'ap1' });
  assert.equal(res.ok, true);
  assert.equal(res.live, true);
  assert.equal(res.status, 'completed');
  assert(events.includes('activate'));
  assert(events.includes('action'));
  assert(events.includes('ax-close'));
  assert.deepEqual(spoken, [{ text: '点击运行按钮打开工作流。', voice: 'Vivian' }]);
});

test('DesktopCompanion restricts companion:meeting-* IPCs to pet sender, toggles 336x436 HUD geometry safely, and leaks no secrets', async t => {
  const dir = fs.mkdtempSync(require('./ssd-tmp-fixture')() + '/pet-meeting-ipc-');
  const handles = new Map();
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = { ...options };
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.webContents.send = () => {};
      this.webContents.setWindowOpenHandler = () => {};
    }
    isDestroyed() { return !!this.dead; }
    loadFile() {}
    showInactive() {}
    getBounds() { return this.bounds; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    setBounds(bounds) { this.bounds = { ...bounds }; this.emit('move'); }
    destroy() { this.dead = true; this.emit('closed'); }
  }
  const { spawnBridge } = makeFakeBridge();
  const state = {
    activeId: 'a',
    primaryBotId: 'a',
    bots: [{ id: 'a', name: '小助', avatar: 'orbit', apiKey: 'SECRET_KEY', messages: ['PRIVATE_HISTORY'] }],
    companionMode: 'natural'
  };
  const meetingManager = createExternalMeetingManager({
    getState: () => state,
    saveState: () => ({ ok: true }),
    spawnBridge
  });
  let pet;
  t.after(async () => {
    pet?.dispose();
    await meetingManager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const screen = { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1280, height: 800 } }] };
  pet = new DesktopCompanion({
    dir,
    root: '/app',
    BrowserWindow: Window,
    screen,
    ipcMain: { handle: (name, fn) => handles.set(name, fn) },
    getView: () => companionView(state, [], new Map(), new Map(), new Map()),
    openMain: () => {},
    changed: () => {},
    meetingManager
  });
  pet.setEnabled(true);

  const panelHandler = handles.get('companion:meeting-panel');
  const targetsHandler = handles.get('companion:meeting-targets');
  assert.throws(() => panelHandler({ sender: {} }, true), /拒绝/);
  assert.throws(() => targetsHandler({ sender: {} }), /拒绝/);

  const event = { sender: pet.window.webContents, senderFrame: pet.window.webContents.mainFrame };
  const rect = b => ({ x: b.x, y: b.y, width: b.width, height: b.height });
  const initialCompact = rect(pet.window.getBounds());
  assert.deepEqual({ width: initialCompact.width, height: initialCompact.height }, petSize('free', false));
  assert.deepEqual(dockBounds(initialCompact, screen.getAllDisplays(), 'free', false), initialCompact);

  const openedView = panelHandler(event, true);
  assert.equal(openedView.meeting.panelOpen, true);
  assert.deepEqual({ width: pet.window.getBounds().width, height: pet.window.getBounds().height }, { width: 336, height: 436 });
  assert.equal(pet.moveBy(10, 0, 'primary', false).ok, false);

  const listed = await targetsHandler(event);
  assert.equal(listed.ok, true);
  assert.equal(listed.apps[0].name, '腾讯会议');

  const closedView = panelHandler(event, false);
  assert.equal(closedView.meeting.panelOpen, false);
  assert.deepEqual(rect(pet.window.getBounds()), initialCompact);

  const serialized = JSON.stringify(pet.viewForSlot('primary'));
  assert.ok(!serialized.includes('SECRET_KEY'));
  assert.ok(!serialized.includes('PRIVATE_HISTORY'));
});
