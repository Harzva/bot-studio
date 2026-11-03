'use strict';
// All composition/runtime/transport modules below are real. ASR, synthesis and
// the in-process executor are synthetic boundaries; no phone/ESP/App is run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { WebSocket } = require('ws');
const { createNativeMobileVoiceService } = require('../src/native-mobile-voice-service');
const { createMobileWebAuth } = require('../src/mobile-web-auth');
const { createMobileWebHost } = require('../src/mobile-web-host');
const { DesktopSteering } = require('../src/desktop-steering');
const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
const { ensurePreviewCertificate } = require('../src/preview-tls');
const { writeJson } = require('../src/persistence');
const { encodeAudioFrame, decodeAudioFrame, AUDIO_KIND } = require('../src/native-mobile-voice-protocol');
const { NATIVE_VOICE_PROTOCOL } = require('../src/native-mobile-voice-server');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-voice-service-'));
const tls = ensurePreviewCertificate({ dir: path.join(root, 'tls'), host: '127.0.0.1' });
const ca = fs.readFileSync(tls.caCertFile);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(check, label = 'condition', timeout = 2500) { const end = Date.now() + timeout; while (!check()) { if (Date.now() > end) assert.fail('Timed out: ' + label); await new Promise(r => setTimeout(r, 5)); } }
async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(root, 'home-')), stateFile = path.join(home, 'state.json');
  const coordinator = new DesktopSteering({ dir: path.join(home, 'coordinator'), dependencyDrainTimeoutMs: 100 }); await coordinator.ready();
  const mobileAuth = createMobileWebAuth({ home }), inputArbiter = options.inputArbiter || new VoiceInputArbiter();
  let state = { bots: [{ id: 'original-bot', name: 'Existing Bot', messages: [{ id: 'original-message', role: 'bot', text: 'existing history' }] },
    { id: 'other-bot', messages: [] }, { id: 'remote-bot', executionLocation: 'node', messages: [] }] };
  const calls = { executor: [], recognize: [], speech: [] }, receipts = [], clients = new Set();
  const save = next => { writeJson(stateFile, next); state = next; return { ok: true }; }; save(state);
  const mobileHost = createMobileWebHost({ getState: () => state, saveState: save,
    receiptFile: path.join(home, 'mobile-web/requests.json'), authorize: principal => mobileAuth.assertPrincipal(principal),
    prepareMessages: bot => ({ messages: bot.messages.map(row => ({ role: row.role, content: row.text })) }), snapshot: () => coordinator.snapshot(),
    async acceptChat(event, request, guard, observe) {
      guard();
      const receipt = await coordinator.start({ botId: request.botId, streamId: request.streamId, requestId: request.requestId, sourceMessageId: request.sourceMessageId }, async turn => {
        guard(); calls.executor.push({ request, turn });
        assert.equal(turn.isCurrent(), true);
        save({ ...state, bots: state.bots.map(bot => bot.id !== request.botId ? bot : { ...bot,
          messages: [...bot.messages, { id: 'answer_' + request.streamId, role: 'bot', kind: 'executor-result', runId: request.streamId, text: 'saved original Bot reply' }] }) });
      });
      receipts.push(receipt); observe?.(receipt); return { ok: true, status: receipt.status };
    },
    async stopChat(streamId) {
      const results = await coordinator.stop(streamId), receipt = results.find(row => row.streamId === streamId);
      const confirmed = !!receipt && receipt.durable !== false && ['succeeded', 'failed', 'canceled', 'superseded'].includes(receipt.status);
      return { ok: confirmed, executorProof: { confirmed, streamId, source: 'desktop-steering', status: receipt?.status } };
    }
  });
  const recognize = async (pcm, args) => { calls.recognize.push({ pcm: Buffer.from(pcm), args }); return options.recognize ? options.recognize(pcm, args) : { text: 'synthetic recognized request' }; };
  const speech = { async *stream(text, args) { calls.speech.push({ text, args }); yield Buffer.from([5, 0, 6, 0]); } };
  const service = createNativeMobileVoiceService({ home, mobileAuth, mobileHost, inputArbiter, recognize, speech, getState: () => state,
    host: '127.0.0.1', port: 0, tls });
  assert.equal(service.status().running, false); assert.equal(fs.existsSync(path.join(home, 'mobile-web/native-voice-devices.json')), false);
  const address = await service.start(), origin = address.origin;
  t.after(async () => { for (const ws of clients) ws.terminate(); await service.close(); mobileHost.close(); mobileAuth.close(); await coordinator.close(); fs.rmSync(home, { recursive: true, force: true }); });
  function call(route, body, token) {
    return new Promise((resolve, reject) => {
      const bytes = Buffer.from(JSON.stringify(body));
      const req = https.request(origin + route, { method: 'POST', ca, agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length,
        ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, res => {
        const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) }));
      }); req.on('error', reject); req.end(bytes);
    });
  }
  async function pair() {
    const pairing = service.createPairing({ botIds: ['original-bot'], name: 'Synthetic native phone' });
    const result = await call('/api/native-voice/pair', { code: pairing.code, name: 'Fixture phone' }); assert.equal(result.status, 200); return result.data;
  }
  async function connect(native) {
    const issued = await call('/api/native-voice/session', { botId: 'original-bot', mode: 'phone-audio' }, native.token); assert.equal(issued.status, 200);
    const ws = new WebSocket(origin.replace('https:', 'wss:') + '/api/native-voice/voice', NATIVE_VOICE_PROTOCOL,
      { ca, handshakeTimeout: 1000, headers: { Authorization: 'Bearer ' + issued.data.accessToken } });
    clients.add(ws); ws.messages = []; ws.on('error', () => {});
    ws.on('message', (bytes, binary) => ws.messages.push(binary ? Buffer.from(bytes) : JSON.parse(bytes.toString('utf8'))));
    ws.on('close', () => clients.delete(ws));
    await until(() => ws.messages.some(row => row.type === 'ready'), 'ready'); return { ws, session: issued.data };
  }
  async function command(ws, type, requestId, extra = {}) {
    ws.send(JSON.stringify({ type, requestId, ...extra }));
    await until(() => ws.messages.some(row => row.type === 'result' && row.requestId === requestId), requestId);
    return ws.messages.find(row => row.type === 'result' && row.requestId === requestId).result;
  }
  async function capture(ws, suffix = '1', pcm = Buffer.from([1, 0, 2, 0])) {
    const view = await command(ws, 'state', 'state' + suffix), started = await command(ws, 'begin', 'begin' + suffix, { expectedVersion: view.version });
    ws.send(encodeAudioFrame({ kind: AUDIO_KIND.INPUT, streamId: started.streamId, sequence: 1, payload: pcm }));
    const ended = await command(ws, 'end', 'end' + suffix, { streamId: started.streamId, finalSequence: 1, totalBytes: pcm.length, reason: 'user_release', recordingStopped: true });
    assert.equal(ended.queued, true); return started;
  }
  return { home, service, mobileAuth, mobileHost, inputArbiter, coordinator, calls, receipts, pair, connect, command, capture, call,
    diskState: () => JSON.parse(fs.readFileSync(stateFile)), state: () => state };
}

test('explicit native service carries strict-CA WSS PCM through original Bot durable execution, playback and endpoint flush acknowledgement', async t => {
  const f = await fixture(t), native = await f.pair(), { ws, session } = await f.connect(native), captured = await f.capture(ws);
  await until(() => ws.messages.some(row => row.type === 'playbackFlush'), 'saved reply playback');
  assert.equal(f.calls.executor.length, 1); assert.equal(f.calls.recognize.length, 1); assert.equal(f.calls.speech.length, 1);
  assert.equal(f.calls.executor[0].request.botId, 'original-bot');
  assert.deepEqual(f.calls.executor[0].request.messages.map(m => m.content), ['existing history', 'synthetic recognized request']);
  assert.equal(f.calls.speech[0].text, 'saved original Bot reply');
  assert.equal(f.calls.recognize[0].args.identity.connectionId, session.connectionId);
  assert.equal(f.calls.recognize[0].args.identity.streamId, captured.streamId);
  const original = f.diskState().bots.find(bot => bot.id === 'original-bot');
  assert.equal(original.messages.length, 3); assert.equal(original.messages[1].kind, 'mobile-user'); assert.equal(original.messages[2].kind, 'executor-result');
  assert.equal(original.messages[2].runId, f.calls.executor[0].request.streamId);
  assert.equal(f.diskState().bots.find(bot => bot.id === 'other-bot').messages.length, 0);
  assert.equal(f.coordinator.snapshot().records[0].status, 'succeeded');
  const output = decodeAudioFrame(ws.messages.find(Buffer.isBuffer)); assert.equal(output.kind, AUDIO_KIND.PLAYBACK); assert.equal(output.streamId, captured.streamId); assert.equal(output.sampleRate, 24000);
  assert.equal(f.inputArbiter.snapshot().count, 1);
  const flush = ws.messages.find(row => row.type === 'playbackFlush');
  const idle = await f.command(ws, 'playbackFlushed', 'flush1', { flushId: flush.flushId, stopped: true, flushed: true });
  assert.equal(idle.state, 'idle'); assert.equal(f.inputArbiter.snapshot().count, 0);
  assert.equal(idle.endpointReport.type, 'native_playback_flush_report');
  assert.equal(f.service.status().connections, 1);
});
test('pairing grants only existing local Bots and phone audio; caller cannot grant ESP control', async t => {
  const f = await fixture(t);
  for (const botIds of [['unknown'], ['original-bot', 'original-bot'], []]) assert.throws(() => f.service.createPairing({ botIds }));
  assert.throws(() => f.service.createPairing({ botIds: ['remote-bot'] }), { code: 'NATIVE_SERVICE_REMOTE_UNSUPPORTED' });
  assert.throws(() => f.service.createPairing({ botIds: ['original-bot'], modes: ['esp-control'] }), { code: 'NATIVE_SERVICE_INVALID' });
  const native = await f.pair(); assert.deepEqual(native.grants.modes, ['phone-audio']);
  assert.equal((await f.call('/api/native-voice/session', { botId: 'original-bot', mode: 'esp-control' }, native.token)).status, 403);
  assert.equal((await f.call('/api/native-voice/session', { botId: 'other-bot', mode: 'phone-audio' }, native.token)).status, 403);
  assert.equal(f.calls.executor.length, 0);
});
test('pairing cancellation leaves the listener, paired credentials, active sockets and browser pairing live', async t => {
  const f = await fixture(t), native = await f.pair(), { ws } = await f.connect(native);
  const pending = f.service.createPairing({ botIds: ['original-bot'] });
  const browser = f.mobileAuth.createPairing({ botIds: ['original-bot'] }, { baseUrl: f.service.status().origin });
  const before = f.service.status();
  assert.deepEqual(f.service.clearPairing(), { ok: true });
  assert.deepEqual(f.service.clearPairing(), { ok: true });
  assert.equal((await f.call('/api/native-voice/pair', { code: pending.code, name: 'Canceled fixture' })).status, 401);
  assert.equal((await f.call('/api/native-voice/bots', {}, native.token)).status, 200);
  assert.equal((await f.command(ws, 'state', 'after-clear')).state, 'idle');
  assert.equal(f.service.status().running, true); assert.equal(f.service.status().connections, before.connections);
  assert.deepEqual(f.service.status().devices, before.devices);
  assert(f.mobileAuth.exchange(new URL(browser.url).hash.slice(6)).token);
  assert((await f.pair()).token);
  const closing = f.service.close(); assert.deepEqual(f.service.clearPairing(), { ok: true });
  await closing; assert.deepEqual(f.service.clearPairing(), { ok: true });
});
test('phone and an ESP-domain reservation exclude each other in the same supplied arbiter', async t => {
  const f = await fixture(t), native = await f.pair();
  const esp = f.inputArbiter.reserve({ botId: 'original-bot', endpointId: 'esp:owned-test-device', ownerId: 'owned-esp-session' });
  const rejected = await f.connect(native);
  rejected.ws.send(JSON.stringify({ type: 'begin', requestId: 'busy_begin', expectedVersion: 0 }));
  await until(() => rejected.ws.readyState === WebSocket.CLOSED, 'ESP owns input');
  assert.equal(f.calls.recognize.length, 0); assert.equal(f.inputArbiter.snapshot().count, 1);
  f.inputArbiter.release(esp, { executor: 'confirmed', hostQueues: 'confirmed', endpoint: 'host-drained' });
  const phone = await f.connect(native), capturing = await f.command(phone.ws, 'begin', 'phone_begin', { expectedVersion: 0 });
  assert.equal(capturing.state, 'capturing');
  assert.throws(() => f.inputArbiter.reserve({ botId: 'original-bot', endpointId: 'esp:owned-test-device', ownerId: 'another-esp-session' }), { code: 'VOICE_INPUT_BUSY' });
  await f.command(phone.ws, 'cancel', 'phone_cancel', { reason: 'user_cancel' }); await until(() => f.inputArbiter.snapshot().count === 0, 'phone cleanup');
});
test('parent revocation fences held ASR synchronously and late success produces no executor or saved request', async t => {
  const entered = deferred(), held = deferred(); let signal;
  const f = await fixture(t, { recognize(_pcm, options) { signal = options.signal; entered.resolve(); return held.promise; } });
  const native = await f.pair(), { ws } = await f.connect(native); await f.capture(ws); await entered.promise;
  f.mobileAuth.revoke(native.principal.id);
  assert.equal(signal.aborted, true); assert.equal(f.service.status().connections, 0);
  held.resolve({ text: 'must never dispatch' }); await until(() => f.inputArbiter.snapshot().count === 0, 'revoked ASR drain');
  assert.equal(f.calls.executor.length, 0); assert.equal(f.coordinator.snapshot().records.length, 0);
  assert.equal(f.diskState().bots[0].messages.length, 1);
  assert.equal((await f.call('/api/native-voice/session', { botId: 'original-bot', mode: 'phone-audio' }, native.token)).status, 401);
});
test('native revoke closes its socket and service close preserves browser authority and unrelated arbiter owner', async t => {
  const f = await fixture(t), native = await f.pair(), { ws } = await f.connect(native);
  f.service.revoke(native.device.id); assert.equal(f.service.status().connections, 0);
  await until(() => ws.readyState === WebSocket.CLOSED, 'native revoke');
  const pairing = f.mobileAuth.createPairing({ botIds: ['original-bot'] }, { baseUrl: f.service.status().origin });
  const browser = f.mobileAuth.exchange(new URL(pairing.url).hash.slice(6));
  const other = f.inputArbiter.reserve({ botId: 'other-bot', endpointId: 'esp:other', ownerId: 'other-owner' });
  const closing = f.service.close(); assert.equal(f.service.status().closed, true); assert.equal(f.service.status().running, false);
  assert.throws(() => f.service.createPairing({ botIds: ['original-bot'] }), { code: 'NATIVE_SERVICE_CLOSED' });
  await closing;
  assert.equal(f.mobileAuth.authenticate(browser.token).id, browser.principal.id);
  assert.equal(f.mobileHost.listBots(browser.principal).bots.length, 1);
  assert.equal(f.inputArbiter.snapshot().count, 1);
  f.inputArbiter.release(other, { executor: 'confirmed', hostQueues: 'confirmed', endpoint: 'host-drained' });
});
test('missing native playback flush acknowledgement keeps arbiter blocked and records unknown cleanup', async t => {
  const f = await fixture(t), native = await f.pair(), { ws } = await f.connect(native); await f.capture(ws);
  await until(() => ws.messages.some(row => row.type === 'playbackFlush'), 'playback pending acknowledgement');
  const outcome = await f.service.close();
  assert.equal(outcome.closed, 1); assert.equal(outcome.cleanupUnknown, 1); assert.equal(outcome.cleanupConfirmed, 0);
  const view = f.inputArbiter.snapshot(); assert.equal(view.count, 1); assert.equal(view.reservations[0].state, 'blocked');
  assert.equal(view.devicePlayback, 'unknown'); assert.equal(f.calls.executor.length, 1);
});
test('service requires explicit runtime and model boundaries and starts no default recognizer', () => {
  assert.throws(() => createNativeMobileVoiceService({}), { code: 'NATIVE_SERVICE_INVALID' });
});
test('opt-in existing model PCM traverses the composed strict-CA service and original Bot runtime', {
  skip: process.env.OPENBOT_NATIVE_SERVICE_ASR_MODEL_SMOKE !== '1', timeout: 120000
}, async t => {
  const { parsePcmWave } = require('../src/hardware-audio');
  const { createNativePcmRecognizer } = require('../src/native-mobile-voice-asr');
  const wav = process.env.OPENBOT_NATIVE_PCM_WAV;
  assert(wav && path.isAbsolute(wav), 'OPENBOT_NATIVE_PCM_WAV must name an existing synthetic 16k mono fixture');
  const pcm = parsePcmWave(fs.readFileSync(wav), 16000).pcm;
  assert(pcm.length < 960000);
  const recognizer = createNativePcmRecognizer(), f = await fixture(t, { recognize: recognizer.recognize });
  const native = await f.pair(), { ws } = await f.connect(native);
  const capture = await f.command(ws, 'begin', 'model_begin', { expectedVersion: 0 });
  let sequence = 0;
  for (let offset = 0; offset < pcm.length; offset += 3200) {
    const payload = pcm.subarray(offset, offset + 3200);
    ws.send(encodeAudioFrame({ kind: AUDIO_KIND.INPUT, streamId: capture.streamId, sequence: ++sequence, payload }));
    // Exercise realtime transport bounds without bypassing its ingress policy.
    await new Promise(resolve => setTimeout(resolve, Math.ceil(payload.length / 32)));
  }
  await f.command(ws, 'end', 'model_end', { streamId: capture.streamId, finalSequence: sequence, totalBytes: pcm.length, reason: 'user_release', recordingStopped: true });
  await until(() => ws.messages.some(row => row.type === 'playbackFlush'), 'model reply playback', 65000);
  assert.equal(f.calls.executor.length, 1); assert.equal(f.calls.recognize.length, 1);
  const text = f.calls.executor[0].request.messages.at(-1).content; assert(text.length > 0);
  if (process.env.OPENBOT_NATIVE_ASR_EXPECT) assert.match(text, new RegExp(process.env.OPENBOT_NATIVE_ASR_EXPECT));
  const flush = ws.messages.find(row => row.type === 'playbackFlush');
  const idle = await f.command(ws, 'playbackFlushed', 'model_flush', { flushId: flush.flushId, stopped: true, flushed: true });
  assert.equal(idle.state, 'idle'); assert.equal(f.inputArbiter.snapshot().count, 0);
  if (process.env.OPENBOT_NATIVE_ASR_EVIDENCE) fs.writeFileSync(path.join(process.env.OPENBOT_NATIVE_ASR_EVIDENCE, 'actual-native-service-asr.json'), JSON.stringify({
    syntheticFixture: true, physicalHandsetAcceptance: false, strictCa: true, wav, pcmBytes: pcm.length, text,
    executorStatus: f.coordinator.snapshot().records[0].status, durableMessages: f.diskState().bots[0].messages.length, playback: 'synthetic-tts', endpointReport: idle.endpointReport
  }, null, 2) + '\n', { mode: 0o600 });
});
