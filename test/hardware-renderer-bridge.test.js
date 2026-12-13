'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function block(begin, end) {
  const start = renderer.indexOf(begin), stop = renderer.indexOf(end, start);
  assert(start >= 0 && stop > start, 'actual inline renderer block exists');
  return renderer.slice(start, stop);
}
// Execute the candidate's actual inline bridge, send, save/dispatch, and cancel
// settlement code. Minimal state/IPC doubles provide ordering controls only;
// these checks do not establish Electron, hardware, or visual acceptance.
function fixture(options = {}) {
  const saved = deferred(), chat = deferred(), callbacks = {}, pending = new Map(), acks = [], rejected = [], requests = [], notices = [];
  const bot = { id: 'same-bot', providerId: 'owned-provider', model: 'owned-model', temperature: 0.3,
    messages: [{ id: 'remember', role: 'user', text: '记住蓝色' }, { id: 'answer', role: 'bot', text: '记住了。' }] };
  let saves = 0, live = true;
  const bridge = {
    chat: request => { requests.push(request); return chat.promise; },
    hardwareRejectUtterance: id => { rejected.push(id); return Promise.resolve({ ok: true }); },
    hardwareCancellationAck: proof => { acks.push(proof); return Promise.resolve({ ok: true }); }
  };
  for (const event of ['HardwareUtterance', 'HardwareInvalidated', 'Delta', 'Done', 'Error']) bridge['on' + event] = fn => { callbacks[event] = fn; };
  const context = { window: {}, $: () => null, pendingChatFailureIds: new Set(),
    followupsByBot: {}, syncExecutorReview() {}, conversationTasks: () => [], composerTaskTargets: {}, console, nativeBrowserBotId: null, nativeComputerSnapshotKey: null, state: { activeId: 'another-visible-bot', showProgress: false },
    CTX: { assemble: value => ({ stats: {}, messages: value.messages.map(row => ({ role: row.role === 'bot' ? 'assistant' : row.role, content: row.text })) }) },
    botById: id => id === bot.id ? bot : null, botLive: () => live, pendingFor: id => pending.get(id), setPendingFor: (id, value) => pending.set(id, value),
    everyPending: () => Array.from(pending.values()).filter(Boolean), pendingFromEvent: value => pending.get(value.botId), providerModelForBot: value => value.model, modelContextOptions: () => ({}),
    save: () => { saves++; }, flush: () => saved.promise, syncBrainActivity() {}, updateActiveBusy() {}, refreshBoard() {}, now: () => 100,
    bridge, boardNotices: {}, presenceOutcomes: {}, brainPausedRuns: {}, correctionDrafts: {}, appObservationUi: null,
    toast: message => notices.push(message), tr: value => value, clearPendingStatus() {}, clearToolProgress() {}, scrollChat() {}, maybeSummarize() {} };
  vm.createContext(context);
  vm.runInContext([
    block('function pruneResolvedBotErrors(', '\nfunction executorReviewNeeded('),
    block('function composerTaskRoute(', '\nfunction syncComposerTaskTargets('),
    block('function startReal(', '\nfunction sendMessage('),
    block('function sendBotMessage(', '\nfunction stopStreaming('),
    block('function settleConfirmedCanceledStream(', '\nasync function stopStreamingFor('),
    block('function wireBridge(', '\nfunction init(')
  ].join('\n'), context);
  if (options.asyncSettlement) context.settleConfirmedCanceledStream = () => Promise.resolve(false);
  context.wireBridge();
  const identity = { sessionId: null, deviceId: 'device', botId: bot.id, generation: 3, revision: 4, turnEpoch: 5, captureId: 'capture', cancelSequence: 6, opaque: { keep: 'unchanged' } };
  const invalidate = (extra = {}) => callbacks.HardwareInvalidated({ requestId: 'request', identity, rendererGeneration: 17, streamIds: [], tickets: [], ...extra });
  return { context, bot, saved, chat, callbacks, pending, acks, rejected, requests, notices, identity, invalidate,
    utterance: (ticketId = 'owned-ticket', extra = {}) => callbacks.HardwareUtterance({ ticketId, botId: bot.id, text: '我刚才说了什么颜色？', ...extra }),
    setLive: value => { live = value; }, get saves() { return saves; } };
}

test('preload passes exact PTT, reject, and structured cancellation payloads while retaining current native APIs', async () => {
  const calls = [], subscriptions = new Map(); let api;
  const ipcRenderer = { invoke: (...args) => { calls.push(args); return Promise.resolve(args); }, on: (event, fn) => subscriptions.set(event, fn), removeListener: (event, fn) => { if (subscriptions.get(event) === fn) subscriptions.delete(event); } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), { process: { platform: 'darwin', argv: [] }, require: name => { assert.equal(name, 'electron'); return { ipcRenderer, contextBridge: { exposeInMainWorld: (name, value) => { assert.ok(['openbotSkinMaterials','openbotPluginBridge','grokbot'].includes(name)); if (name === 'grokbot') api = value; } } }; } });
  const value = { requestId: 'request', identity: { captureId: null, opaque: { value: 1 } }, rendererGeneration: 7, proof: { pendingCleared: false, ticketsRevoked: true } };
  await api.hardwarePttStart(); await api.hardwarePttStop(value); await api.hardwarePttCancel(value); await api.hardwareRejectUtterance('ticket'); await api.hardwareCancellationAck(value);
  assert.deepEqual(calls.map(call => call[0]), ['hardware:ptt-start', 'hardware:ptt-stop', 'hardware:ptt-cancel', 'hardware:reject-utterance', 'hardware:cancellation-ack']);
  for (const index of [1, 2, 4]) assert.strictEqual(calls[index][1], value);
  for (const method of ['hardwareInventory', 'hardwareSnapshot', 'mobileWebAction', 'aguiConnectionsAction', 'nodeBindBot']) assert.equal(typeof api[method], 'function');
  let received; const unsubscribe = api.onHardwareUtterance(payload => { received = payload; }); subscriptions.get('hardware:utterance')({}, value); assert.strictEqual(received, value); unsubscribe(); assert.equal(subscriptions.has('hardware:utterance'), false);
  const off = api.onHardwareInvalidated(() => {}); assert.equal(subscriptions.has('hardware:invalidated'), true); off();
});

test('hardware text uses existing history/provider and exact ticket only after successful snapshot save', async () => {
  const f = fixture(); f.utterance(); assert.equal(f.saves, 1); assert.equal(f.requests.length, 0);
  const pending = f.pending.get(f.bot.id); assert.equal(pending.hardwareTicketId, 'owned-ticket');
  f.saved.resolve({ ok: true }); await tick();
  const request = f.requests[0]; assert.equal(request.botId, f.bot.id); assert.equal(request.model, f.bot.model); assert.equal(request.providerId, f.bot.providerId);
  assert.equal(request.hardwareTicketId, 'owned-ticket'); assert.equal(request.sourceMessageId, f.bot.messages.at(-1).id);
  assert.deepEqual(Array.from(request.messages, row => row.content), ['记住蓝色', '记住了。', '我刚才说了什么颜色？']);
  f.chat.resolve({ ok: true }); await tick(); assert.strictEqual(f.pending.get(f.bot.id), pending);
});

test('busy and disconnected hardware targets reject before saving any new message', () => {
  for (const mode of ['busy', 'disconnected', 'unknown']) {
    const f = fixture(); if (mode === 'busy') f.pending.set(f.bot.id, { id: 'other', botId: f.bot.id }); if (mode === 'disconnected') f.setLive(false);
    f.utterance('rejected', mode === 'unknown' ? { botId: 'missing' } : {});
    assert.deepEqual(f.rejected, ['rejected']); assert.equal(f.bot.messages.length, 2); assert.equal(f.saves, 0); assert.equal(f.requests.length, 0);
  }
});

test('invalidation clears actual pending work, tombstones both supplied and pending tickets, and preserves opaque proof identity', async () => {
  const f = fixture(); f.utterance(); const streamId = f.pending.get(f.bot.id).id;
  f.invalidate({ streamIds: [streamId], tickets: [{ ticketId: 'also-revoked' }] });
  assert.equal(f.pending.get(f.bot.id), null); assert.equal(f.acks.length, 1);
  const ack = f.acks[0]; assert.equal(ack.requestId, 'request'); assert.equal(ack.rendererGeneration, 17); assert.strictEqual(ack.identity, f.identity);
  assert.equal(ack.proof.pendingCleared, true); assert.equal(ack.proof.ticketsRevoked, true);
  f.utterance(); f.utterance('also-revoked'); assert.deepEqual(f.rejected, ['owned-ticket', 'also-revoked']);
  assert.equal(f.bot.messages.length, 3); assert.equal(f.saves, 1);
  f.saved.resolve({ ok: true }); await tick(); assert.equal(f.requests.length, 0);
});

test('ticket-only invalidation matches pending even without stream ID and leaves unrelated pending untouched', () => {
  const f = fixture(); f.utterance(); const other = { id: 'other', botId: 'other', hardwareTicketId: 'other-ticket' }; f.pending.set('other', other);
  f.invalidate({ tickets: [{ ticketId: 'owned-ticket' }] });
  assert.equal(f.pending.get(f.bot.id), null); assert.strictEqual(f.pending.get('other'), other); assert.equal(f.acks[0].proof.pendingCleared, true);
});

test('delayed revoked utterance cannot create a message after cleanup proof', () => {
  const f = fixture(); f.invalidate({ tickets: [{ ticketId: 'delayed' }] }); f.utterance('delayed');
  assert.equal(f.acks[0].proof.pendingCleared, true); assert.equal(f.bot.messages.length, 2); assert.equal(f.saves, 0); assert.deepEqual(f.rejected, ['delayed']);
});

test('pending cleanup proof remains false when settlement has not synchronously cleared pending', () => {
  const f = fixture({ asyncSettlement: true }); f.utterance(); f.invalidate({ tickets: [{ ticketId: 'owned-ticket' }] });
  assert.ok(f.pending.get(f.bot.id)); assert.equal(f.acks[0].proof.pendingCleared, false); assert.equal(f.acks[0].proof.ticketsRevoked, true);
});

test('replay protection retains 4096 tickets and fails closed at capacity until renderer reload', () => {
  const f = fixture(); f.invalidate({ tickets: Array.from({ length: 4096 }, (_, i) => ({ ticketId: 'revoked-' + i })) });
  f.utterance('revoked-0'); assert.equal(f.bot.messages.length, 2);
  f.invalidate({ tickets: [{ ticketId: 'overflow' }] }); f.utterance('fresh'); f.utterance('revoked-0');
  assert.equal(f.bot.messages.length, 2); assert.deepEqual(f.rejected, ['revoked-0', 'fresh', 'revoked-0']); assert.equal(f.acks.at(-1).proof.ticketsRevoked, true);
  const reloaded = fixture(); reloaded.utterance('fresh'); assert.equal(reloaded.bot.messages.length, 3);
});

test('snapshot failure never dispatches hardware text, and old asynchronous receipts cannot affect replacement pending', async () => {
  const failed = fixture(); failed.utterance(); failed.saved.resolve({ ok: false, message: 'owned save failure' }); await tick();
  assert.equal(failed.requests.length, 0); assert.equal(failed.pending.get(failed.bot.id), null);
  for (const action of ['resolve', 'reject']) {
    const f = fixture(); f.utterance(); f.saved.resolve({ ok: true }); await tick();
    f.invalidate({ tickets: [{ ticketId: 'owned-ticket' }] }); const replacement = { id: 'new-stream', botId: f.bot.id }; f.pending.set(f.bot.id, replacement);
    if (action === 'resolve') f.chat.resolve({ ok: false, message: 'old failed request' }); else f.chat.reject(new Error('old rejection'));
    await tick(); assert.strictEqual(f.pending.get(f.bot.id), replacement);
  }
});

test('ordinary text keeps current mainline behavior and sends no hardware ticket', async () => {
  const f = fixture(); assert.equal(f.context.sendBotMessage(f.bot.id, 'typed message'), true); f.saved.resolve({ ok: true }); await tick();
  assert.equal(Object.hasOwn(f.requests[0], 'hardwareTicketId'), false);
});

test('current AG-UI completion preserves the host-projected message without duplication and keeps trace IDs', () => {
  const f = fixture(), persisted = { id: 'agui-message', role: 'bot', text: 'host committed reply' };
  f.bot.messages.push(persisted); f.pending.set(f.bot.id, { id: 'agui-stream', botId: f.bot.id, text: 'partial', typing: null });
  f.callbacks.Done({ botId: f.bot.id, streamId: 'agui-stream', messageId: persisted.id, text: 'event reply',
    message: { id: persisted.id, role: 'bot', text: 'returned reply', requestId: 'agui-request', runId: 'agui-run' } });
  assert.equal(f.bot.messages.length, 3); assert.strictEqual(f.bot.messages.at(-1), persisted);
  assert.equal(persisted.text, 'host committed reply'); assert.equal(persisted.requestId, 'agui-request'); assert.equal(persisted.runId, 'agui-run');
  assert.equal(f.pending.get(f.bot.id), null);
});
