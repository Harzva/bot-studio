'use strict';
// Real MobileWebHost and DesktopSteering, with a synthetic in-process executor.
// This proves durable admission/cleanup wiring, not model or handset execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMobileWebHost } = require('../src/mobile-web-host');
const { DesktopSteering } = require('../src/desktop-steering');
const { writeJson } = require('../src/persistence');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-voice-conversation-'));
  const coordinator = new DesktopSteering({ dir: path.join(dir, 'coordinator'), dependencyDrainTimeoutMs: 100 }); await coordinator.ready();
  const stateFile = path.join(dir, 'state.json'), receiptFile = path.join(dir, 'receipts.json');
  let state = { bots: [{ id: 'original-bot', messages: [] }] }, allowed = true;
  const calls = [], receipts = [], stopped = [];
  function save(next) { writeJson(stateFile, next); state = next; return { ok: true }; }
  save(state);
  const host = createMobileWebHost({ receiptFile, getState: () => state,
    saveState: async next => { const result = save(next); await options.saveGate?.(); return result; },
    prepareMessages: bot => ({ messages: bot.messages.map(row => ({ role: row.role, content: row.text })) }),
    authorize() { if (!allowed) throw Object.assign(new Error('revoked'), { code: 'MOBILE_UNAUTHORIZED' }); },
    snapshot: () => coordinator.snapshot(),
    acceptChat: async (event, request, guard, observeReceipt) => {
      guard(); await options.preflightGate?.(); guard();
      const receipt = await coordinator.start({ botId: request.botId, streamId: request.streamId, requestId: request.requestId, sourceMessageId: request.sourceMessageId }, async turn => {
        guard(); calls.push(request);
        const saveReply = text => {
          guard(); assert.equal(turn.isCurrent(), true);
          save({ ...state, bots: state.bots.map(bot => ({ ...bot, messages: [...bot.messages,
            { id: 'answer_' + request.streamId, role: 'bot', kind: 'executor-result', runId: request.streamId, text }] })) });
        };
        if (options.execute) await options.execute({ turn, event, request, saveReply });
        else saveReply('durable synthetic reply');
      });
      receipts.push(receipt); if (!options.omitObserver) observeReceipt?.(receipt);
      return { ok: true, status: receipt.status };
    },
    stopChat: async streamId => {
      stopped.push(streamId); const results = await coordinator.stop(streamId);
      const receipt = results.find(row => row.streamId === streamId);
      return { ok: !!receipt && receipt.durable !== false && ['succeeded', 'failed', 'canceled', 'superseded'].includes(receipt.status),
        executorProof: { confirmed: !!receipt && receipt.durable !== false && ['succeeded', 'failed', 'canceled', 'superseded'].includes(receipt.status), streamId, source: 'desktop-steering', status: receipt?.status } };
    }
  });
  const context = { principal: { id: 'phone-owner', botIds: ['original-bot'] }, botId: 'original-bot', mode: 'phone-audio',
    nativeDeviceId: 'paired-phone', connectionId: 'owned-connection', generation: 1 };
  const voice = host.createVoiceConversation();
  const input = (requestId = 'voice-request') => ({ requestId, text: 'same original conversation', assertAuthorized() { if (!allowed) throw Object.assign(new Error('revoked'), { code: 'NATIVE_REVOKED' }); } });
  const reply = requestId => voice.awaitReply(context, { requestId: requestId || 'voice-request', signal: new AbortController().signal });
  t.after(async () => { host.close(); await coordinator.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { host, voice, context, input, reply, coordinator, calls, receipts, stopped, state: () => state,
    diskState: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')), diskReceipts: () => JSON.parse(fs.readFileSync(receiptFile, 'utf8')),
    revoke: () => { allowed = false; } };
}

test('trusted coordinator terminal plus durably saved same-stream reply is required and original Bot/history retained', async t => {
  const f = await fixture(t), accepted = await f.voice.submit(f.context, f.input());
  assert.equal(accepted.accepted, true); assert.match(accepted.streamId, /^mobile_/);
  const result = await f.reply(); assert.equal(result.text, 'durable synthetic reply');
  assert.deepEqual(result.executorProof, { confirmed: true, streamId: accepted.streamId, source: 'desktop-steering', status: 'succeeded' });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].botId, f.context.botId);
  assert.equal(f.diskState().bots[0].messages[0].kind, 'mobile-user');
  assert.equal(f.diskState().bots[0].messages[1].kind, 'executor-result');
  assert.equal(f.diskState().bots[0].messages[1].runId, accepted.streamId);
  assert.equal(f.diskReceipts().requests.length, 1);
  await assert.rejects(f.voice.submit(f.context, f.input()), { code: 'MOBILE_REQUEST_CONFLICT' }); assert.equal(f.calls.length, 1);
});

test('renderer done/delta and successful executor without saved result cannot provide a reply proof', async t => {
  const f = await fixture(t, { async execute({ event, request }) {
    event.sender.send('llm:delta', { streamId: request.streamId, text: 'untrusted progress' });
    event.sender.send('llm:done', { streamId: request.streamId, text: 'unsaved terminal' });
  } });
  await f.voice.submit(f.context, f.input());
  await assert.rejects(f.reply(), { code: 'MOBILE_RESULT_NOT_SAVED' });
  assert.equal(f.coordinator.snapshot().records[0].status, 'succeeded'); assert.equal(f.diskState().bots[0].messages.length, 1);
});

test('saved result cannot bypass a failed coordinator terminal and missing receipt never creates proof', async t => {
  const failed = await fixture(t, { async execute({ saveReply }) { saveReply('saved before failure'); throw Object.assign(new Error('synthetic failed'), { code: 'TEST_FAILURE' }); } });
  await failed.voice.submit(failed.context, failed.input()); await assert.rejects(failed.reply(), { code: 'MOBILE_COMPLETION_UNCONFIRMED' });
  const noObserver = await fixture(t, { omitObserver: true });
  await assert.rejects(noObserver.voice.submit(noObserver.context, noObserver.input()), { code: 'MOBILE_COMPLETION_UNAVAILABLE' });
  const cleanup = await noObserver.voice.cancelWithProof(noObserver.context, { requestId: 'voice-request' });
  assert.equal(cleanup.executorProof.confirmed, true);
});

test('cancel during user-message save fences late admission and returns preflight cleanup proof', async t => {
  const entered = deferred(), held = deferred(), f = await fixture(t, { saveGate: () => { entered.resolve(); return held.promise; } });
  const submitted = f.voice.submit(f.context, f.input()).then(value => ({ value }), cause => ({ cause }));
  await entered.promise; const canceled = f.voice.cancelWithProof(f.context, { requestId: 'voice-request' }); held.resolve();
  assert.equal((await submitted).cause.code, 'MOBILE_VOICE_CANCELED');
  assert.deepEqual((await canceled).executorProof, { confirmed: true, source: 'revoked-preflight' });
  assert.equal(f.calls.length, 0); assert.equal(f.coordinator.snapshot().records.length, 0); assert.equal(f.stopped.length, 0);
  assert.equal(f.diskState().bots[0].messages[0].kind, 'mobile-user');
});

test('cancel during asynchronous accept preflight prevents late execution; absent desktop receipt remains unknown', async t => {
  const entered = deferred(), held = deferred(), f = await fixture(t, { preflightGate: () => { entered.resolve(); return held.promise; } });
  const submitted = f.voice.submit(f.context, f.input()).catch(cause => cause);
  await entered.promise;
  const canceled = f.voice.cancelWithProof(f.context, { requestId: 'voice-request' }).catch(cause => cause); held.resolve();
  assert.equal((await submitted).code, 'MOBILE_VOICE_CANCELED');
  const cleanup = await canceled;
  assert.ok(cleanup.code === 'DESKTOP_STREAM_NOT_FOUND' || cleanup.executorProof?.confirmed === false);
  assert.equal(f.calls.length, 0); assert.equal(f.coordinator.snapshot().records.length, 0);
});

test('exact owned cleanup works after revocation; forged same-id context cannot stop another owner', async t => {
  const entered = deferred();
  const f = await fixture(t, { async execute({ turn }) { entered.resolve(); await new Promise(resolve => { if (turn.signal.aborted) resolve(); else turn.signal.addEventListener('abort', resolve, { once: true }); }); } });
  const accepted = await f.voice.submit(f.context, f.input()); await entered.promise;
  await assert.rejects(f.voice.cancelWithProof({ ...f.context }, { requestId: 'voice-request' }), { code: 'MOBILE_REQUEST_NOT_FOUND' });
  assert.equal(f.stopped.length, 0); f.revoke();
  const cleanup = await f.voice.cancelWithProof(f.context, { requestId: 'voice-request' });
  assert.equal(cleanup.executorProof.confirmed, true); assert.equal(cleanup.executorProof.streamId, accepted.streamId);
  assert.equal(cleanup.executorProof.status, 'canceled'); assert.deepEqual(f.stopped, [accepted.streamId]);
  await assert.rejects(f.reply(), { code: 'MOBILE_VOICE_CANCELED' });
});

test('revoke while saving prevents desktop admission; revoke after terminal prevents reading saved reply', async t => {
  const entered = deferred(), held = deferred(), saving = await fixture(t, { saveGate: () => { entered.resolve(); return held.promise; } });
  const submitted = saving.voice.submit(saving.context, saving.input()).catch(cause => cause); await entered.promise; saving.revoke(); held.resolve();
  assert.equal((await submitted).code, 'NATIVE_REVOKED'); assert.equal(saving.calls.length, 0);
  assert.equal((await saving.voice.cancelWithProof(saving.context, { requestId: 'voice-request' })).executorProof.confirmed, true);
  const completed = await fixture(t); await completed.voice.submit(completed.context, completed.input()); await completed.receipts[0].completion; completed.revoke();
  await assert.rejects(completed.reply(), { code: 'MOBILE_UNAUTHORIZED' });
  assert.equal((await completed.voice.cancelWithProof(completed.context, { requestId: 'voice-request' })).executorProof.confirmed, true);
});

test('cancellation proof waits for real coordinator tracked dependencies and late reply remains canceled', async t => {
  const entered = deferred(), dependency = deferred(), f = await fixture(t, { async execute({ turn }) {
    turn.trackDependency(dependency.promise); entered.resolve(); await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }));
  } });
  await f.voice.submit(f.context, f.input()); await entered.promise;
  let confirmed = false; const cancellation = f.voice.cancelWithProof(f.context, { requestId: 'voice-request' }).then(value => { confirmed = true; return value; });
  await tick(); assert.equal(confirmed, false); dependency.resolve();
  assert.equal((await cancellation).executorProof.confirmed, true); await assert.rejects(f.reply(), { code: 'MOBILE_VOICE_CANCELED' });
});
