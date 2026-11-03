'use strict';
// Independent bounded loopback regressions. Auth/actor are test doubles; TLS,
// HTTPS/WSS transport, startup and rate bookkeeping are the production module.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { WebSocket } = require('ws');
const { ensurePreviewCertificate } = require('../src/preview-tls');
const { createNativeMobileVoiceServer, NATIVE_VOICE_PROTOCOL } = require('../src/native-mobile-voice-server');
const { createNativeMobileVoiceHost } = require('../src/native-mobile-voice-host');
const { createMobileWebHost } = require('../src/mobile-web-host');
const { DesktopSteering } = require('../src/desktop-steering');
const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
const { encodeAudioFrame, AUDIO_KIND } = require('../src/native-mobile-voice-protocol');
const { writeJson } = require('../src/persistence');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-voice-review-'));
const tls = ensurePreviewCertificate({ dir: path.join(root, 'tls'), host: '127.0.0.1' });
const ca = fs.readFileSync(tls.caCertFile), token = 'na1_' + 'A'.repeat(43);
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function make() {
  let audioFrames = 0;
  const auth = { onChange: () => () => {}, authenticateSession: () => ({ connectionId: 'review-connection', generation: 1,
    botId: 'bot', mode: 'phone-audio', expiresAt: Date.now() + 60000 }),
    exchange() { throw Object.assign(new Error('invalid synthetic code'), { code: 'NATIVE_UNAUTHORIZED', status: 401 }); } };
  const adapter = { open: () => ({ control: () => ({}), audio() { audioFrames++; }, close: () => ({ confirmed: true }) }) };
  return { server: createNativeMobileVoiceServer({ auth, adapter, tls }), audioFrames: () => audioFrames };
}
test('closing during the initial listen fences and settles the pending start promise', async () => {
  const { server } = make();
  const start = server.start().then(() => 'resolved', () => 'rejected');
  await server.close();
  const outcome = await Promise.race([start, sleep(100).then(() => 'hung')]);
  assert.notEqual(outcome, 'hung', 'start must settle when close cancels the pending listen');
  assert.equal(server.status().running, false);
});

test('voice frame rate windows cannot reset longer pairing/IP counters', async t => {
  const f = make(), { origin } = await f.server.start(); let ws;
  t.after(async () => { ws?.terminate(); await f.server.close(); });
  ws = new WebSocket(origin.replace('https:', 'wss:') + '/api/native-voice/voice', NATIVE_VOICE_PROTOCOL,
    { ca, headers: { Authorization: 'Bearer ' + token } });
  ws.on('error', () => {});
  await new Promise((resolve, reject) => { ws.once('message', resolve); ws.once('error', reject); });
  const pair = () => new Promise((resolve, reject) => {
    const body = JSON.stringify({ code: 'invalid', name: 'Fixture' });
    const request = https.request(origin + '/api/native-voice/pair', { method: 'POST', ca, agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    request.once('error', reject); request.end(body);
  });
  for (let index = 0; index < 10; index++) assert.equal(await pair(), 401);
  assert.equal(await pair(), 429);
  await sleep(1050); ws.send(Buffer.from([1, 0]));
  for (let index = 0; index < 50 && f.audioFrames() === 0; index++) await sleep(2);
  assert.equal(f.audioFrames(), 1);
  assert.equal(await pair(), 429, 'minute-long pairing counter must survive a one-second frame sweep');
});

test('reconnect may reuse actor-local request counters without colliding with durable original-Bot conversation IDs', async t => {
  const home = fs.mkdtempSync(path.join(root, 'reconnect-'));
  const coordinator = new DesktopSteering({ dir: path.join(home, 'coordinator') }); await coordinator.ready();
  const actors = [], requestIds = [], arbiter = new VoiceInputArbiter();
  let state = { bots: [{ id: 'original-bot', messages: [] }] };
  const save = next => { writeJson(path.join(home, 'state.json'), next); state = next; return { ok: true }; };
  const mobile = createMobileWebHost({ receiptFile: path.join(home, 'receipts.json'), getState: () => state, saveState: save, authorize() {},
    prepareMessages: bot => bot.messages.map(row => ({ role: row.role, content: row.text })), snapshot: () => coordinator.snapshot(),
    async acceptChat(_event, request, guard, observer) {
      guard(); requestIds.push(request.requestId);
      const receipt = await coordinator.start({ botId: request.botId, streamId: request.streamId, requestId: request.requestId, sourceMessageId: request.sourceMessageId }, async turn => {
        guard(); assert.equal(turn.isCurrent(), true);
        save({ ...state, bots: state.bots.map(bot => ({ ...bot, messages: [...bot.messages,
          { id: 'answer_' + request.streamId, kind: 'executor-result', role: 'bot', runId: request.streamId, text: 'saved reply' }] })) });
      });
      observer(receipt); return { ok: true, status: receipt.status };
    },
    async stopChat(streamId) {
      const results = await coordinator.stop(streamId), receipt = results.find(row => row.streamId === streamId);
      return { ok: !!receipt, executorProof: { streamId, confirmed: receipt?.durable !== false && ['succeeded', 'canceled', 'failed'].includes(receipt?.status) } };
    }
  });
  const host = createNativeMobileVoiceHost({ inputArbiter: arbiter, conversation: mobile.createVoiceConversation(),
    recognize: async () => ({ text: 'same input' }), speech: { async *stream() { yield Buffer.from([1, 0]); } } });
  t.after(async () => { for (const actor of actors) await actor.close(); mobile.close(); await coordinator.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const principal = { id: 'same-paired-owner', botIds: ['original-bot'] };
  for (let connection = 1; connection <= 2; connection++) {
    const sent = [], abort = new AbortController();
    const actor = host.open({ principal, botId: 'original-bot', mode: 'phone-audio', nativeDeviceId: 'same-phone', connectionId: 'connection-' + connection, generation: connection },
      { signal: abort.signal, assertAuthorized() {}, send: value => sent.push(value) }); actors.push(actor);
    const begun = actor.control({ type: 'begin', requestId: 'begin1', expectedVersion: 0 });
    actor.audio(encodeAudioFrame({ kind: AUDIO_KIND.INPUT, streamId: begun.streamId, sequence: 1, payload: Buffer.from([1, 0]) }));
    actor.control({ type: 'end', requestId: 'end1', streamId: begun.streamId, finalSequence: 1, totalBytes: 2, reason: 'user_release', recordingStopped: true });
    for (let index = 0; index < 200 && !sent.some(row => row.type === 'playbackFlush'); index++) await sleep(2);
    const flush = sent.find(row => row.type === 'playbackFlush'); assert.ok(flush, 'reconnected counter reuse must produce the second saved reply');
    actor.control({ type: 'playbackFlushed', requestId: 'flush1', flushId: flush.flushId, stopped: true, flushed: true });
    assert.equal(arbiter.snapshot().count, 0); await actor.close();
  }
  assert.equal(requestIds.length, 2);
  const durable = JSON.parse(fs.readFileSync(path.join(home, 'receipts.json'), 'utf8')).requests;
  assert.equal(durable.length, 2); assert.equal(new Set(durable.map(row => row.requestId)).size, 2);
  assert.ok(durable.every(row => /^native_[a-f0-9-]{36}$/.test(row.requestId)));
  assert.equal(state.bots[0].messages.filter(row => row.kind === 'executor-result').length, 2);
});
