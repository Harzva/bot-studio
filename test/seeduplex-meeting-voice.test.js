'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const {
  PRESENTER_BOT_ID,
  PRESENTER_BOT_NAME,
  createSeeduplexVoiceHost,
  ensurePresenterBotInState,
  evaluateAndEvolveVoiceTurn,
  getPeerEvolvedVoiceGuidance,
  summarizeVoiceSessionWithArk
} = require('../src/seeduplex-voice');
const { createExternalMeetingManager } = require('../src/external-meeting-session');
const { startSeeduplexMockUpstream, synthesizeToneSpeechPcm24k } = require('../src/seeduplex-mock-upstream');

function voiceIpc(host) {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf("  handle('seeduplex-voice:action',");
  const end = main.indexOf("  handle('external-meeting:action',", start);
  assert.ok(start >= 0 && end > start);
  let handler;
  vm.runInNewContext(main.slice(start, end), {
    assertExecutionOpen() {},
    getSeeduplexVoiceHost: () => host,
    handle(channel, callback) {
      assert.equal(channel, 'seeduplex-voice:action');
      handler = callback;
    }
  });
  return async request => structuredClone(await handler({}, request));
}

function computePcm16Rms(buf) {
  if (!buf || buf.length < 2) return 0;
  let sum = 0;
  const count = Math.floor(buf.length / 2);
  for (let i = 0; i < count; i++) {
    const sample = buf.readInt16LE(i * 2) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / count);
}

function makeLoudPcm16FrameBase64(sampleCount = 320, amp = 16000) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const val = Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / 16000));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf.toString('base64');
}

function createFakeAudioSource() {
  return Object.assign(new EventEmitter(), {
    sessions: [],
    started: false,
    closed: false,
    setSession(s) { this.sessions.push(s); },
    async start() { this.started = true; },
    async close() { this.closed = true; }
  });
}

function createFakeSpawnBridge({ inMeeting = true, playDurationMs = 150 } = {}) {
  const calls = [];
  const spawnBridge = (helperPath, args) => {
    const payload = JSON.parse(args[0]);
    calls.push({ helperPath, payload });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.killed = false;
    let stdinDone = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write(chunk) {
        if (payload.mode === 'capture' && String(chunk || '').includes('stop')) {
          child.exitCode = 0;
          setImmediate(() => child.emit('close', 0));
        }
      },
      end() { stdinDone = true; }
    });
    child.kill = sig => {
      child.killed = true;
      child.exitCode = 143;
      setImmediate(() => child.emit('close', 143, sig));
    };

    if (payload.mode === 'tm-state') {
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({
          ok: true,
          running: true,
          inMeeting,
          pid: 81589,
          windowId: 19423,
          launchDate: 1794978817,
          screenPermission: true,
          micState: 'unmuted'
        }));
        child.exitCode = 0;
        child.emit('close', 0);
      });
    } else if (payload.mode === 'tm-setup') {
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({
          ok: true,
          subtitlesEnabled: true,
          yuanbaoEnabled: true,
          micUnmuted: true,
          wantSubtitles: payload.wantSubtitles,
          wantYuanbao: payload.wantYuanbao
        }));
        child.exitCode = 0;
        child.emit('close', 0);
      });
    } else if (payload.mode === 'tm-join') {
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({ ok: true, joined: true }));
        child.exitCode = 0;
        child.emit('close', 0);
      });
    } else if (payload.mode === 'list') {
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({
          ok: true,
          apps: [{ pid: 81589, bundleId: 'com.tencent.meeting', launchDate: 1794978817, name: '腾讯会议' }],
          outputDevices: [
            { uid: 'BuiltInSpeakerDevice', name: 'Mac Studio扬声器', isVirtual: false },
            { uid: 'OrayVirtualAudioDevice_UID', name: 'OrayVirtualAudioDevice', isVirtual: true }
          ],
          screenPermission: true,
          speechPermission: 'authorized'
        }));
        child.exitCode = 0;
        child.emit('close', 0);
      });
    } else if (payload.mode === 'capture') {
      // Keep capture process running until stdin 'stop' or kill()
    } else if (payload.mode === 'play') {
      setTimeout(() => {
        if (!child.killed) {
          child.stdout.emit('data', JSON.stringify({ ok: true, played: true, stdinDone }));
          child.exitCode = 0;
          child.emit('close', 0);
        }
      }, playDurationMs);
    } else {
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({ ok: true }));
        child.exitCode = 0;
        child.emit('close', 0);
      });
    }
    return child;
  };
  spawnBridge.calls = calls;
  return spawnBridge;
}

test('ensurePresenterBotInState appends 安晓心 · 会议演示官 without altering existing bots or messages', () => {
  const existing = {
    bots: [
      { id: 'bot_1', name: '产品助手', messages: [{ id: 'm1', role: 'user', text: '旧历史', ts: 1000 }] },
      { id: 'bot_2', name: '研发顾问', messages: [{ id: 'm2', role: 'bot', text: '研发结论', ts: 2000 }] }
    ],
    activeId: 'bot_1'
  };
  const first = ensurePresenterBotInState(existing);
  assert.equal(first.changed, true);
  assert.equal(first.state.bots.length, 3);
  assert.equal(first.state.bots[0].messages[0].text, '旧历史');
  assert.equal(first.state.bots[1].messages[0].text, '研发结论');
  assert.equal(first.bot.id, PRESENTER_BOT_ID);
  assert.equal(first.bot.name, PRESENTER_BOT_NAME);
  assert.ok(first.bot.skills.some(s => s.id === 'tencent-meeting-voice'));

  const second = ensurePresenterBotInState(first.state);
  assert.equal(second.changed, false);
  assert.equal(second.state.bots.length, 3);
});

function isolateVoiceData(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeduplex-host-test-'));
  const isolatedEnv = {
    BOT_STUDIO_VOICE_API_KEY: '',
    BOT_STUDIO_ARK_API_KEY: '',
    BOT_STUDIO_ARK_API_KEY_FILE: path.join(tmpDir, 'unconfigured-ark.key')
  };
  const originalEnv = Object.fromEntries(Object.keys(isolatedEnv).map(name => [name, process.env[name]]));
  Object.assign(process.env, isolatedEnv);
  t.after(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return tmpDir;
}

test('Seeduplex IPC clears a failed voice startup so it can be retried', async t => {
  const tmpDir = isolateVoiceData(t);
  let attempts = 0;
  const socket = Object.assign(new EventEmitter(), { terminate: t.mock.fn() });
  const host = createSeeduplexVoiceHost({
    userDataDir: tmpDir,
    keyFile: path.join(tmpDir, 'unconfigured-seeduplex.key'),
    connect() {
      if (++attempts === 1) throw Error('Voice transport unavailable');
      return socket;
    }
  });
  const invoke = voiceIpc(host);

  try {
    const failed = await invoke({ action: 'start' });
    assert.equal(failed.ok, false);
    assert.equal(failed.message, 'Voice transport unavailable');
    const status = await invoke({ action: 'status' });
    assert.equal(status.active, false);
    assert.equal(status.sessionId, null);
    assert.deepEqual(await invoke({ action: 'stop' }), { ok: true, active: false });

    const retried = await invoke({ action: 'start' });
    assert.equal(retried.ok, true);
    assert.equal((await invoke({ action: 'status' })).sessionId, retried.sessionId);
    await invoke({ action: 'stop' });
    assert.equal((await invoke({ action: 'status' })).active, false);
    assert.equal(socket.terminate.mock.callCount(), 1);
  } finally {
    await host.close();
  }
});

test('Seeduplex IPC starts and stops a real host, streams 24kHz audio, and preserves recap writeback', async t => {
  const tmpDir = isolateVoiceData(t);
  let state = {
    activeBotId: PRESENTER_BOT_ID,
    bots: [
      { id: 'bot_alt', name: '方案专家', persona: '擅长项目方案架构与汇报', messages: [] }
    ]
  };
  state = ensurePresenterBotInState(state).state;

  const events = [];
  const savedSnapshots = [];
  const upstream = await startSeeduplexMockUpstream({
    userDataDir: tmpDir,
    replyGenerator: async () => '明白，我们继续核对待确认项。',
    synthesizePcm: synthesizeToneSpeechPcm24k
  });
  const host = createSeeduplexVoiceHost({
    getState: () => state,
    saveState: async next => {
      state = next;
      savedSnapshots.push(next);
      return { ok: true };
    },
    userDataDir: tmpDir,
    keyFile: path.join(tmpDir, 'unconfigured-seeduplex.key'),
    allowMock: true,
    getMockUpstreamUrl: () => upstream.url,
    onEvent: ev => events.push(structuredClone(ev))
  });
  const invoke = voiceIpc(host);

  try {
    const caps = await invoke({ action: 'capabilities' });
    assert.equal(caps.ok, true);
    assert.equal(caps.upstreamMode, 'mock_seeduplex');
    assert.match(caps.upstreamNotice, /当前使用内置模拟 Seeduplex 上游/);

    const started = await invoke({
      action: 'start',
      botId: PRESENTER_BOT_ID,
      scene: 'botstudio_demo',
      greeting: '你好，我是安晓心，开始演示。'
    });
    assert.deepEqual(started, {
      ok: true,
      sessionId: (await invoke({ action: 'status' })).sessionId,
      botId: PRESENTER_BOT_ID,
      botName: PRESENTER_BOT_NAME,
      scene: 'botstudio_demo',
      sceneTitle: 'Bot Studio 会议讲解与演示',
      upstreamMode: 'mock_seeduplex',
      upstreamNotice: caps.upstreamNotice
    });
    assert.match(started.sessionId, /^[\da-f-]{36}$/);

    // Wait for greeting audio delta chunks past initial TTS lead-in pause, while still actively streaming
    const deadline = Date.now() + 12000;
    let deltaCount = 0;
    while (Date.now() < deadline) {
      const curDeltas = events.filter(e => e.type === 'response.output_audio.delta');
      deltaCount = curDeltas.length;
      if (deltaCount >= 20 && computePcm16Rms(Buffer.concat(curDeltas.map(e => Buffer.from(e.delta || e.audio, 'base64')))) > 0.01) break;
      await new Promise(r => setTimeout(r, 40));
    }
    const audioDeltas = events.filter(e => e.type === 'response.output_audio.delta');
    assert.ok(audioDeltas.length > 0, 'expected non-empty audible PCM24k output deltas');
    const pcmBytes = Buffer.concat(audioDeltas.map(e => Buffer.from(e.delta || e.audio, 'base64')));
    assert.ok(pcmBytes.length >= 2400);
    assert.ok(computePcm16Rms(pcmBytes) > 0.005, 'expected audible non-silent waveform');

    // Mute and unmute
    assert.equal((await invoke({ action: 'event', event: { type: 'input_audio_mute.commit' } })).ok, true);
    assert.equal((await invoke({ action: 'event', event: { type: 'input_audio_unmute.commit' } })).ok, true);

    // Speech barge-in while speaking: inject loud 16kHz PCM frames + trailing silence to complete utterance
    const cancelStarted = Date.now();
    const loudFrame = makeLoudPcm16FrameBase64(320, 14000);
    const silenceFrame = Buffer.alloc(640).toString('base64');
    for (let i = 0; i < 8; i++) {
      host.sendClientEvent({ type: 'input_audio_buffer.append', audio: loudFrame });
    }
    // Wait briefly for VAD cancel
    const cancelDeadline = Date.now() + 800;
    while (Date.now() < cancelDeadline && !events.some(e => e.type === 'response.canceled')) {
      await new Promise(r => setTimeout(r, 15));
    }
    const cancelLatency = Date.now() - cancelStarted;
    assert.ok(events.some(e => e.type === 'response.canceled'), 'expected response.canceled on speech barge-in');
    assert.ok(cancelLatency < 500, `barge-in latency ${cancelLatency}ms should stay crisp`);

    // Switch partner mid-session before utterance completes
    const missingBot = await invoke({ action: 'switch-bot', botId: 'bot_removed' });
    assert.equal(missingBot.ok, false);
    assert.equal((await invoke({ action: 'status' })).botId, PRESENTER_BOT_ID);
    assert.ok(!events.some(e => e.type === 'local.bot_switched'));

    const sw = await invoke({ action: 'switch-bot', botId: 'bot_alt' });
    assert.equal(sw.ok, true);
    assert.equal(sw.botId, 'bot_alt');
    assert.ok(events.some(e => e.type === 'local.bot_switched' && e.botId === 'bot_alt'));

    // Feed trailing silence so mock upstream endpoints user utterance and emits transcription + reply
    for (let i = 0; i < 18; i++) {
      host.sendClientEvent({ type: 'input_audio_buffer.append', audio: silenceFrame });
    }
    const replyDeadline = Date.now() + 8000;
    while (Date.now() < replyDeadline && !events.some(e => e.type === 'local.transcript' && e.role === 'user')) {
      await new Promise(r => setTimeout(r, 40));
    }
    assert.ok(events.some(e => e.type === 'local.transcript' && e.role === 'user' && e.text.includes('客户原话')));

    // Close & verify structured recap writeback to active switched bot ('bot_alt')
    const finished = await invoke({ action: 'stop', waitForSummary: true });
    assert.equal(finished.ok, true);
    assert.equal(finished.recapStored, true);
    assert.equal((await invoke({ action: 'status' })).active, false);
    assert.ok(finished.recapMessage.includes('用户关键原话（逐字保留）'));
    assert.ok(finished.recapMessage.includes('客户原话'));
    assert.ok(finished.recapMessage.includes('待确认问题'));
    assert.ok(savedSnapshots.length > 0);
    const botAlt = state.bots.find(b => b.id === 'bot_alt');
    assert.equal(botAlt.messages.length, 1);
    assert.equal(botAlt.messages[0].role, 'bot');
    assert.equal(botAlt.messages[0].kind, 'voice-recap');
    assert.ok(botAlt.messages[0].voiceRecap.verbatimQuotes.some(q => q.includes('客户原话')));
  } finally {
    await host.close();
    await upstream.close();
  }
});

test('Voice web client isolates IPC events across calls and releases the microphone on hangup', async t => {
  const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'voice-web-client.js'), 'utf8');
  const elements = new Map();
  const makeEl = id => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: '',
        innerHTML: '',
        value: '',
        hidden: false,
        disabled: false,
        dataset: {},
        attrs: {},
        style: { setProperty() {} },
        children: [],
        setAttribute(k, v) { this.attrs[k] = v; },
        getAttribute(k) { return this.attrs[k]; },
        addEventListener() {},
        appendChild(ch) { this.children.push(ch); },
        showModal() { this.open = true; },
        close() { this.open = false; }
      });
    }
    return elements.get(id);
  };
  for (const id of [
    'voice-dialog', 'voice-hangup', 'voice-hangup-label', 'voice-mute', 'voice-mute-label',
    'voice-interrupt', 'voice-bot-select', 'voice-scene-select', 'voice-status', 'voice-title',
    'voice-upstream-badge', 'voice-user-text', 'voice-assistant-text', 'voice-error',
    'voice-duration', 'voice-summary-box', 'voice-transcript', 'voice-user-line',
    'voice-assistant-line', 'voice-retry', 'voice-switch-error'
  ]) makeEl(id);

  let stopCalled = false;
  let cancelSent = false;
  let ipcListener = null;
  let startCount = 0;
  let resumeAudio;
  let captureResumeDeadline = false;
  let fireResumeDeadline;
  const closedAudioContexts = [];
  let rejectMicrophone = false;
  let switchShouldFail = true;
  let retryRequested;
  let acknowledgeRetry;
  const retryRequest = new Promise(resolve => { retryRequested = resolve; });
  const retryAcknowledgement = new Promise(resolve => { acknowledgeRetry = resolve; });
  const stoppedTracks = [];
  const fakeWindow = {
    location: { href: 'file:///app/index.html', origin: 'file://' },
    AudioContext: class FakeAudioContext {
      constructor() { this.sampleRate = 48000; this.currentTime = 0; }
      async resume() { await resumeAudio?.(); }
      async close() { closedAudioContexts.push(this); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
      createAnalyser() { return { fftSize: 256, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
      createBuffer(ch, len, sr) {
        const arr = new Float32Array(len);
        return { duration: len / sr, getChannelData: () => arr };
      }
      createBufferSource() {
        return { buffer: null, connect() {}, start() {}, stop() {}, onended: null };
      }
    },
    grokbot: {
      async seeduplexVoiceAction(req) {
        if (req.action === 'capabilities') {
          return { ok: true, upstreamMode: 'mock_seeduplex', upstreamNotice: '当前使用内置模拟 Seeduplex 上游（真实豆包语音上游待配专用 Key 后实测）' };
        }
        if (req.action === 'start') {
          const sessionId = 's' + (++startCount);
          if (sessionId === 's2') {
            retryRequested();
            await retryAcknowledgement;
          }
          return { ok: true, sessionId, upstreamMode: 'mock_seeduplex' };
        }
        if (req.action === 'event' && req.event?.type === 'response.cancel') cancelSent = true;
        if (req.action === 'stop') stopCalled = true;
        if (req.action === 'switch-bot') {
          if (switchShouldFail) throw Error('Native handler error payload');
          return { ok: true, botId: req.botId, botName: '新伙伴' };
        }
        return { ok: true };
      },
      onSeeduplexVoiceEvent(cb) {
        ipcListener = cb;
        return () => { ipcListener = null; };
      }
    },
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          if (rejectMicrophone) throw Object.assign(Error('Platform detail'), { name: 'NotAllowedError' });
          const track = {
            readyState: 'live',
            enabled: true,
            stop() { this.readyState = 'ended'; stoppedTracks.push(this); }
          };
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        }
      }
    },
    document: {
      getElementById: id => elements.get(id) || null,
      createElement: tag => ({ tag, style: {}, children: [], textContent: '', appendChild(c) { this.children.push(c); } })
    },
    addEventListener() {},
    setInterval,
    clearInterval,
    setTimeout(callback, delay) {
      if (!captureResumeDeadline) return setTimeout(callback, delay);
      captureResumeDeadline = false;
      fireResumeDeadline = callback;
      return {};
    },
    clearTimeout,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    btoa: s => Buffer.from(s, 'binary').toString('base64')
  };
  fakeWindow.window = fakeWindow;

  vm.runInNewContext(code, fakeWindow);
  const identities = [];
  const client = new fakeWindow.BotStudioRealtimeVoice({
    workletPath: 'seeduplex-voice-audio.js',
    onIdentity: id => { identities.push(id); }
  });
  t.after(() => client.finish());
  await client.start({ botId: PRESENTER_BOT_ID, scene: 'botstudio_demo' });
  assert.equal(client.transportMode, 'ipc');
  assert.equal(makeEl('voice-upstream-badge').textContent, '模拟语音');

  // Simulate connected & speaking delta
  ipcListener({ type: 'local.connected', sessionId: 's1', upstreamMode: 'mock_seeduplex' });
  assert.equal(makeEl('voice-transcript').hidden, true);
  assert.equal((await client.switchBot('bot_alt')).ok, false);
  assert.equal(makeEl('voice-bot-select').value, PRESENTER_BOT_ID);
  assert.equal(identities.at(-1), PRESENTER_BOT_ID);
  assert.equal(client.connected, true);
  assert.match(makeEl('voice-switch-error').textContent, /当前通话仍在继续/);
  assert.doesNotMatch(makeEl('voice-switch-error').textContent, /Native handler/);
  switchShouldFail = false;
  assert.equal((await client.switchBot('bot_alt')).ok, true);
  assert.equal(makeEl('voice-bot-select').value, 'bot_alt');
  assert.equal(identities.at(-1), 'bot_alt');
  ipcListener({ type: 'local.transcript', sessionId: 's1', role: 'assistant', text: '你好' });
  assert.equal(makeEl('voice-transcript').hidden, false);
  assert.equal(makeEl('voice-user-line').hidden, true);
  assert.equal(makeEl('voice-assistant-line').hidden, false);
  ipcListener({ type: 'response.output_audio.delta', sessionId: 's1', delta: Buffer.alloc(1600).toString('base64') });
  assert.equal(client.nodes.size, 1);

  // Trigger barge-in
  assert.equal(client.simulateBargeIn(), true);
  assert.equal(client.nodes.size, 0);
  assert.equal(cancelSent, true);

  // Hangup & verify mic release + summary render
  client.hangup();
  assert.equal(stopCalled, true);
  assert.equal(client.isMicReleased(), true);
  assert.equal(stoppedTracks.length, 1);
  assert.equal(stoppedTracks[0].readyState, 'ended');

  ipcListener({
    type: 'local.finished',
    sessionId: 's1',
    recapMessage: '已生成纪要但写入失败',
    recapStored: false,
    summary: {
      summary: '已完成产品需求演示与问答。',
      verbatimQuotes: ['记忆不要混在一起'],
      openQuestions: ['多麦并发如何处理']
    }
  });
  assert.equal(makeEl('voice-summary-box').hidden, false);
  assert.match(makeEl('voice-summary-box').children.map(c => c.textContent || '').join(' '), /已完成产品需求演示与问答/);
  assert.match(makeEl('voice-status').textContent, /纪要未能保存/);

  const staleFinish = { type: 'local.finished', sessionId: 's1', summary: { summary: '上一通的迟到纪要' } };
  const retry = client.start({ botId: PRESENTER_BOT_ID, scene: 'botstudio_demo' });
  await retryRequest;
  try {
    ipcListener(staleFinish);
    assert.equal(client.active, true);
    ipcListener({ type: 'local.connected', sessionId: 's2', upstreamMode: 'mock_seeduplex' });
    assert.equal(client.connected, false, 'wait for the session ID before accepting an early connection event');
  } finally {
    acknowledgeRetry();
    await retry;
  }

  assert.equal(client.connected, true, 'replay the matching connection event after the start acknowledgement');
  assert.equal(makeEl('voice-summary-box').hidden, true);
  ipcListener(staleFinish);
  assert.equal(client.active, true);
  assert.equal(client.connected, true);
  assert.equal(stoppedTracks.length, 1);
  assert.equal(makeEl('voice-summary-box').hidden, true);
  client.hangup();
  ipcListener({ type: 'local.finished', sessionId: 's2' });
  assert.equal(client.isMicReleased(), true);
  assert.equal(stoppedTracks.length, 2);

  rejectMicrophone = true;
  await client.start({ botId: PRESENTER_BOT_ID });
  assert.equal(client.scene, 'general_chat');
  assert.equal(client.active, false);
  assert.equal(makeEl('voice-retry').hidden, false);
  assert.equal(makeEl('voice-transcript').hidden, true);
  assert.match(makeEl('voice-error').textContent, /系统设置/);
  assert.doesNotMatch(makeEl('voice-error').textContent, /Platform detail/);
  rejectMicrophone = false;
  makeEl('voice-scene-select').value = 'customer_followup';
  await makeEl('voice-retry').onclick();
  assert.equal(client.scene, 'customer_followup');
  assert.equal(makeEl('voice-error').hidden, true);
  client.hangup();
  ipcListener({ type: 'local.finished', sessionId: 's3' });
  assert.equal(client.isMicReleased(), true);

  let releaseOldResume;
  const oldResumeEntered = new Promise(entered => {
    resumeAudio = () => new Promise(resolve => { releaseOldResume = resolve; entered(); });
  });
  const cancelled = client.start({ botId: PRESENTER_BOT_ID });
  await oldResumeEntered;
  const cancelledAudio = client.audio;
  assert.equal(startCount, 3);
  makeEl('voice-hangup').onclick();
  assert.equal(makeEl('voice-dialog').open, false);
  assert.equal(client.starting, false);
  assert.ok(closedAudioContexts.includes(cancelledAudio));

  resumeAudio = undefined;
  const reopened = client.start({ botId: PRESENTER_BOT_ID });
  releaseOldResume();
  await Promise.all([cancelled, reopened]);
  assert.notEqual(client.audio, cancelledAudio);
  assert.equal(startCount, 4, 'only the fresh call reached IPC');
  ipcListener({ type: 'local.connected', sessionId: 's4', upstreamMode: 'mock_seeduplex' });
  assert.equal(client.connected, true);
  client.hangup();
  ipcListener({ type: 'local.finished', sessionId: 's4' });

  const stalledResumeEntered = new Promise(entered => {
    resumeAudio = () => new Promise(() => { entered(); });
  });
  captureResumeDeadline = true;
  const timedOut = client.start({ botId: PRESENTER_BOT_ID });
  await stalledResumeEntered;
  const timedOutAudio = client.audio;
  fireResumeDeadline();
  await timedOut;
  assert.equal(client.starting, false);
  assert.equal(client.active, false);
  assert.equal(startCount, 4);
  assert.ok(closedAudioContexts.includes(timedOutAudio));
  assert.match(makeEl('voice-error').textContent, /音频启动超时/);
  assert.equal(makeEl('voice-retry').hidden, false);
});

test('joinOrAttachTencentMeeting skips rejoin when already in meeting, runs setup & interruptible playbook demo with Ark recap', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-playbook-test-'));
  const cacheDir = path.join(tmpDir, 'demo-audio-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const name of ['ack_1', 'resume_bridge', 'beat_0', 'beat_1', 'beat_2']) {
    fs.writeFileSync(path.join(cacheDir, `${name}.pcm`), Buffer.alloc(4800, 12));
  }
  fs.writeFileSync(path.join(cacheDir, 'botstudio_demo_playbook.json'), JSON.stringify({
    acknowledgements: [{ id: 'ack_1', text: '哎好嘞，' }],
    resumeBridge: { id: 'resume_bridge', text: '好嘞，那我顺着刚才讲到的地方接着往下说。' },
    beats: [
      { id: 'beat_0', action: 'focus_botstudio', text: '开场演示' },
      { id: 'beat_1', action: 'tour_left_partners', text: '左侧伙伴' },
      { id: 'beat_2', action: 'tour_right_drawer', text: '右侧资料库' }
    ]
  }));

  let state = ensurePresenterBotInState({
    bots: [{ id: 'bot_backup', name: '备份伙伴', persona: '备选参会同事', messages: [] }]
  }).state;

  const spawnBridge = createFakeSpawnBridge({ inMeeting: true, playDurationMs: 260 });
  const uiActions = [];
  const spokenReplies = [];
  const fakeSpeech = {
    async playToDevice(text) {
      spokenReplies.push(text);
    }
  };

  const mgr = createExternalMeetingManager({
    getState: () => state,
    saveState: next => {
      state = next;
      return { ok: true };
    },
    acceptChat: async () => ({ ok: true, text: '已确认' }),
    stopChat: async () => ({ ok: true }),
    speechProvider: fakeSpeech,
    userDataDir: tmpDir,
    audioFactory: createFakeAudioSource,
    spawnBridge,
    helperPath: '/fake/app-audio-bridge',
    onDemoUiAction: ({ action }) => uiActions.push(action)
  });

  try {
    const attach = await mgr.joinOrAttachTencentMeeting({
      botId: PRESENTER_BOT_ID,
      mode: 'participant',
      wantSubtitles: true,
      wantYuanbao: true
    });
    assert.equal(attach.ok, true);
    assert.equal(attach.alreadyInMeeting, true);
    assert.equal(attach.setup.subtitlesEnabled, true);
    assert.equal(attach.setup.yuanbaoEnabled, true);
    assert.equal(attach.outputDeviceUid, 'OrayVirtualAudioDevice_UID');
    // Must NOT invoke tm-join since already in meeting
    assert.equal(spawnBridge.calls.some(c => c.payload.mode === 'tm-join'), false);
    assert.equal(spawnBridge.calls.some(c => c.payload.mode === 'tm-setup'), true);

    // Start demo and interrupt during beat_0 after ~40ms
    const demoPromise = mgr.startPlaybookDemo();
    await new Promise(r => setTimeout(r, 40));
    const t0 = Date.now();
    const qaRes = await mgr.interruptDemoWithQuestion('这些伙伴的记忆会不会混在一起？');
    const qaCallMs = Date.now() - t0;
    assert.equal(qaRes.ok, true);
    assert.ok(qaRes.bargeInLatencyMs < 120, `barge-in latency ${qaRes.bargeInLatencyMs}ms exceeded 120ms`);
    assert.ok(qaCallMs < 5000);
    assert.match(qaRes.answer, /不会混/);
    assert.ok(spokenReplies.some(t => t.includes('不会混')));

    const demoResult = await demoPromise;
    assert.equal(demoResult.ok, true);
    assert.equal(demoResult.interruptedCount, 1);
    assert.deepEqual(demoResult.completedBeats, ['beat_1', 'beat_2']);
    assert.deepEqual(uiActions, ['focus_botstudio', 'tour_left_partners', 'tour_right_drawer']);

    // Switch partner mid-meeting before ending
    const sw = mgr.switchBot('bot_backup');
    assert.equal(sw.ok, true);
    assert.equal(sw.botId, 'bot_backup');

    const stopped = await mgr.stop({ writeRecap: true });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.recapSaved, true);
    const botBackup = state.bots.find(b => b.id === 'bot_backup');
    assert.equal(botBackup.messages.length, 1);
    assert.match(botBackup.messages[0].text, /不会混/);
    assert.match(botBackup.messages[0].text, /记忆会不会混在一起/);
  } finally {
    await mgr.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('summarizeVoiceSessionWithArk calls live Ark endpoint cleanly when real ark-seed.key is present', async t => {
  if (process.env.BOT_STUDIO_TEST_LIVE_ARK !== '1') {
    t.skip('Set BOT_STUDIO_TEST_LIVE_ARK=1 for the live Ark integration check');
    return;
  }
  const realKeyPath = path.join('/Users/mac/Library/Application Support/openbot', 'ark-seed.key');
  if (!fs.existsSync(realKeyPath)) {
    t.skip('ark-seed.key not present in test environment');
    return;
  }
  const summary = await summarizeVoiceSessionWithArk({
    transcripts: [
      { role: 'user', text: '我们想在每周五例会直接接管腾讯会议并留一份文字纪要', status: 'final' },
      { role: 'assistant', text: '没问题，参会完会自动整理并写回伙伴对话。', status: 'final' },
      { role: 'user', text: '对了，客户原话能不能一字不差留着', status: 'final' }
    ],
    scene: 'botstudio_demo',
    sceneTitle: '腾讯会议实时参会',
    botName: PRESENTER_BOT_NAME,
    userDataDir: '/Users/mac/Library/Application Support/openbot'
  });
  assert.equal(summary.ok, true);
  assert.ok(summary.verbatimQuotes.some(q => q.includes('每周五例会')));
  assert.ok(summary.verbatimQuotes.some(q => q.includes('一字不差留着')));
  assert.ok(Array.isArray(summary.openQuestions) && summary.openQuestions.length > 0);
});

test('evaluateAndEvolveVoiceTurn evolves both presenter and peer rules, catches capability overclaims and repetitive peer angles, and writes MUTUAL-GROWTH-PLAYBOOK.md', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bilateral-coevo-'));
  try {
    // Turn 1: clean grounded Q&A
    const t1 = evaluateAndEvolveVoiceTurn({
      userText: '同时挂十几个伙伴时，记忆和文件会不会混在一个目录里？',
      replyText: '不会混。左侧每个伙伴都有独立会话目录和专属知识库，互不串线。',
      sessionId: 'unit_test_sess',
      round: 1,
      uiAction: 'tour_left_partners',
      dimension: '多伙伴独立记忆与文件隔离',
      userDataDir: tmpDir
    });
    assert.equal(t1.score, 100);
    assert.equal(t1.peerEval.score, 100);
    assert.equal(t1.state.schema, 'bot-studio.voice-coevolution/2');

    // Turn 2: presenter overclaims non-existent capability -> flagged as hallucinated_capability + backlog_gap
    const t2 = evaluateAndEvolveVoiceTurn({
      userText: '微信里发来超大视频和弹窗遮挡时，能不能直接一键投屏演示？',
      replyText: '直接转发卡片到Bot Studio，我自动解析并投屏演示，不用下载再上传。',
      sessionId: 'unit_test_sess',
      round: 2,
      uiAction: 'show_plugins_and_composer',
      dimension: '真实能力边界防忽悠压力测试',
      userDataDir: tmpDir
    });
    assert.ok(t2.issues.includes('hallucinated_capability'));
    assert.ok(t2.score < 100);
    assert.ok(t2.state.evolvedRules.some(r => r.includes('一键投屏') || r.includes('不存在功能')));
    assert.equal(t2.capabilityAudit.feasibility, 'backlog_gap');

    // Turn 3 & Turn 4: peer repeats popup-occlusion micro-topic for 3rd consecutive turn (t2, Turn 3, Turn 4) -> caught
    evaluateAndEvolveVoiceTurn({
      userText: '那弹窗遮挡的时候画面会不会变形或者挡住大视频？',
      replyText: '画面位置固定，需要您自己在腾讯会议里切共享窗口或进右侧文件栏打开。',
      sessionId: 'unit_test_sess',
      round: 3,
      uiAction: 'focus_botstudio',
      dimension: '真实能力边界防忽悠压力测试',
      userDataDir: tmpDir
    });
    const t4 = evaluateAndEvolveVoiceTurn({
      userText: '如果微信弹窗遮挡空白处不够大，能不能自动折叠大视频？',
      replyText: '不支持自动挪动或折叠，大文件还是从右侧文件栏打开或共享桌面展示。',
      sessionId: 'unit_test_sess',
      round: 4,
      uiAction: 'focus_botstudio',
      dimension: '真实能力边界防忽悠压力测试',
      userDataDir: tmpDir
    });
    assert.ok(t4.peerEval.issues.includes('peer_repetitive_angle'));
    assert.ok(t4.peerEval.score < 100);
    assert.ok(t4.state.peer.evolvedRules.some(r => r.includes('切换新的 Bot Studio 核心维度')));

    // Turn 5: peer rotates to file->knowledge sync -> audited as workflow_upgraded
    const t5Workflow = evaluateAndEvolveVoiceTurn({
      userText: '我在文件栏上传资料或者开会后，知识库能自动同步吗？',
      replyText: '可以，散会纪要与对聊沉淀会自动同步进右侧知识库上下文。',
      sessionId: 'unit_test_sess',
      round: 5,
      uiAction: 'show_right_knowledge',
      dimension: '右侧五栏抽屉（会话/文件/知识库/插件/Bot设置）联动',
      userDataDir: tmpDir
    });
    assert.equal(t5Workflow.capabilityAudit.feasibility, 'workflow_upgraded');
    assert.equal(t5Workflow.capabilityAudit.workflowUpgradeApplied, 'auto_sync_recap_and_files_to_imported_contexts');

    const peerGuidance = getPeerEvolvedVoiceGuidance({ userDataDir: tmpDir });
    assert.match(peerGuidance, /提问侧自进化约束/);

    const backlogPath = path.join(tmpDir, 'voice-coevolution', 'workflow-evolution-backlog.json');
    assert.ok(fs.existsSync(backlogPath));
    const backlogJson = JSON.parse(fs.readFileSync(backlogPath, 'utf8'));
    assert.ok(backlogJson.implementedWorkflowUpgrades.some(u => u.workflowUpgradeApplied === 'auto_sync_recap_and_files_to_imported_contexts'));
    assert.ok(backlogJson.pendingProductBacklog.some(g => g.feasibility === 'backlog_gap'));

    const playbookPath = path.join(tmpDir, 'voice-coevolution', 'MUTUAL-GROWTH-PLAYBOOK.md');
    assert.ok(fs.existsSync(playbookPath));
    const md = fs.readFileSync(playbookPath, 'utf8');
    assert.match(md, /安晓心 · 会议演示官/);
    assert.match(md, /豆包 · 参会提问官/);
    assert.match(md, /已落地的实际工作流升级/);
    assert.match(md, /真实能力边界与待立项产品差距/);
    assert.match(md, /hallucinated_capability/);
    assert.match(md, /peer_repetitive_angle/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
