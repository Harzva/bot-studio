'use strict';
// Execute production main/renderer blocks with the existing real coordinator /
// executor fixture. No Electron window, external provider, profile or device.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
const { HardwareChat } = require('../src/hardware-chat');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const lifecycleSource = fs.readFileSync(require.resolve('../src/main-domains/window-lifecycle'), 'utf8');
const { registerBotsTasksIpc } = require('../src/main-domains/ipc-bots-tasks');
const { createDesktopChatRunnerDomain } = require('../src/main-domains/desktop-chat-runner');
const { createProfileVaultOpsDomain } = require('../src/main-domains/profile-vault-ops');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred(t) { let resolve; const promise = new Promise(yes => { resolve = yes; }); t?.after(() => resolve()); return { promise, resolve }; }
function block(source, begin, end) {
  const first = source.indexOf(begin), last = source.indexOf(end, first); assert(first >= 0 && last > first, 'production source block exists'); return source.slice(first, last);
}
// Reuse its setup only, without registering any of that file's tests or copying
// old route mocks. Main extraction, DesktopSteering, Store, ExecutorService,
// preflight, dispatch leases and checkpoints remain the existing production path.
const fixtureFile = path.join(__dirname, 'desktop-steering-fixture.js');
// Extend only the existing fixture's inactive owner and streaming transport seam.
// Every production main block still comes from this candidate's main.js.
const fixtureSource = fs.readFileSync(fixtureFile, 'utf8')
  .replace('llm: { streamChat:', 'llm: { chatStream: async request => { modelCalls.push(request); assert(options.chatStream, "hardware streaming explicitly exercised"); return options.chatStream(request); }, streamChat:');
assert(fixtureSource.includes('hardwareRuntime: null,') && fixtureSource.includes('hardware streaming explicitly exercised'), 'current fixture seams must be adapted explicitly');
const fixtureContext = { require: createRequire(fixtureFile), __dirname, process, Buffer, console, AbortController, JSON, Object, setTimeout, clearTimeout };
vm.runInNewContext(fixtureSource.slice(0, fixtureSource.indexOf('\nmodule.exports =')) + '\nthis.buildFixture=fixture;', fixtureContext);
function hardware(f) {
  const chat = new HardwareChat({ getTarget: () => f.bot, send: () => true, onReply: async () => ({ ok: true }) });
  f.sandbox.hardwareRuntime = { chat };
  return { chat, ticket: () => chat.issue({ deviceId: 'd', sessionId: 's', revision: 1, turnEpoch: 1, text: 'original task' }) };
}
function holdDurableStop(t, f, streamId) {
  const entered = deferred(t), released = deferred(t), save = f.service._save.bind(f.service);
  f.service._save = async (records, ...rest) => {
    if (records.some(record => record.streamId === streamId && record.status === 'canceling')) { entered.resolve(); await released.promise; }
    return save(records, ...rest);
  };
  return { entered: entered.promise, release: released.resolve };
}

test('revocation during plugin preflight cannot downgrade hardware to ordinary chatOnce while durable stop has not yet aborted the controller', async t => {
  const inspected = deferred(t), inspectRelease = deferred(t);
  const f = await fixtureContext.buildFixture(t, { chatStream: async () => assert.fail('revoked streaming model must not launch'), chatOnce: async () => assert.fail('revoked hardware must never downgrade to chatOnce') });
  f.sandbox.agentPluginManager.inspect = async () => { inspected.resolve(); await inspectRelease.promise; return { revision: null, allowedTools: [] }; };
  const h = hardware(f), id = 'hardware-inspect'; await f.chat(f.request(id, { hardwareTicketId: h.ticket() })); await inspected.promise;
  const heldStop = holdDurableStop(t, f, id); h.chat.invalidate(); const cancelling = f.sandbox.stopDesktopStream(id, true); await heldStop.entered;
  assert.equal(f.sandbox.streams.get(id).signal.aborted, false, 'the real durable cancellation is still saving its receipt');
  inspectRelease.resolve(); await tick(); await tick(); assert.equal(f.modelCalls.length, 0);
  heldStop.release(); await cancelling; await f.terminal(id); await Promise.allSettled([...f.sandbox.executionSet]); assert.equal(f.modelCalls.length, 0);
});

test('a hardware ticket revoked while a granted executor lease is queued cannot launch the native/API callback', async t => {
  const granted = deferred(t), leaseRelease = deferred(t);
  const f = await fixtureContext.buildFixture(t, { chatStream: async () => assert.fail('queued revoked hardware must not launch'), chatOnce: async () => assert.fail('queued revoked hardware must not downgrade') });
  const withLease = f.sandbox.executorDispatch.withLease.bind(f.sandbox.executorDispatch);
  f.sandbox.executorDispatch.withLease = (lease, callback) => withLease(lease, async () => { granted.resolve(); await leaseRelease.promise; return callback(); });
  const h = hardware(f), id = 'hardware-lease'; await f.chat(f.request(id, { hardwareTicketId: h.ticket() })); await granted.promise;
  const heldStop = holdDurableStop(t, f, id); h.chat.invalidate(); const cancelling = f.sandbox.stopDesktopStream(id, true); await heldStop.entered;
  leaseRelease.resolve(); await tick(); await tick(); assert.equal(f.modelCalls.length, 0); assert.equal(f.nativeCalls.length, 0);
  heldStop.release(); await cancelling; await f.terminal(id); await Promise.allSettled([...f.sandbox.executionSet]);
});

function rendererFixture() {
  const saved = deferred(), requests = [], acknowledgements = [], rejected = [], notices = [], pendingByBot = Object.create(null);
  const bots = [{ id: 'a', name: 'A', model: 'fixture', messages: [{ id: 'saved-user', role: 'user', text: '问题' }] }, { id: 'other', model: 'fixture', messages: [] }];
  let invalidated, utterance;
  const context = { window: {}, conversationTasks: () => [], composerTaskTargets: {}, Set, Map, Promise, Math, String, Array, nativeBrowserBotId: null, nativeComputerSnapshotKey: null, state: { bots, activeId: null, showProgress: false }, pendingByBot,
    presenceOutcomes: {}, brainPausedRuns: {}, boardNotices: {}, CTX: { assemble: bot => ({ stats: {}, messages: bot.messages }) }, modelContextOptions: () => ({}),
    botById: id => bots.find(bot => bot.id === id), providerModelForBot: bot => bot.model, now: () => 123, flush: () => saved.promise,
    refreshPresence() {}, syncBrainActivity() {}, updateActiveBusy() {}, clearPendingStatus() {}, refreshBoard() {}, tr: a => a, toast: value => notices.push(value), save() {},
    botLive: () => true, correctionDrafts: {}, appObservationUi: null,
    bridge: { onHardwareUtterance: cb => { utterance = cb; }, hardwareRejectUtterance: async id => { rejected.push(id); },
      onHardwareInvalidated: cb => { invalidated = cb; }, hardwareCancellationAck: async proof => { acknowledgements.push({ proof, remaining: Object.keys(pendingByBot).map(key => pendingByBot[key]) }); }, chat: async request => { requests.push(request); return { ok: true }; } } };
  vm.createContext(context);
  vm.runInContext(block(renderer, 'function composerTaskRoute(', '\nfunction syncComposerTaskTargets(') + '\n' +
    block(renderer, 'function pendingFor(', '\nfunction screenFor(') + '\n' + block(renderer, 'function startReal(', '\nfunction failPending(') + '\n' + block(renderer, 'function sendBotMessage(', '\nfunction stopStreaming(') + '\n' + block(renderer, 'function settleConfirmedCanceledStream(', '\nasync function stopStreamingFor(') + '\n' + block(renderer, '  var revokedHardwareTickets =', '\n  if (bridge.onDesktopSteering)'), context);
  return { context, pendingByBot, bots, saved, requests, acknowledgements, rejected, notices, invalidate: value => invalidated(value), utterance: value => utterance(value) };
}

test('issued-ticket invalidation settles real renderer pending before ACK and its held save can no longer dispatch', async () => {
  const f = rendererFixture(); f.context.startReal(f.bots[0], '问题', 'ticket-old');
  const old = f.pendingByBot.a; assert.equal(old.hardwareTicketId, 'ticket-old');
  f.pendingByBot.other = { id: 'unrelated', botId: 'other', text: '', hardwareTicketId: 'ticket-other' };
  f.invalidate({ requestId: 'ack-old', streamIds: [], tickets: [{ ticketId: 'ticket-old', botId: 'a' }] });
  assert.equal(f.pendingByBot.a, undefined); assert.equal(f.acknowledgements.length, 1); assert.equal(f.acknowledgements[0].remaining.length, 1); assert.equal(f.pendingByBot.other.id, 'unrelated');
  f.saved.resolve({ ok: true }); await tick(); assert.equal(f.requests.length, 0, 'canceled save must not launch llm:chat');
});

test('renderer ACK binds the captured operation and fence rejects delayed utterance before user-message or save effects', async () => {
  const f = rendererFixture(), identity = { sessionId: 's', deviceId: 'd', botId: 'new-bot', generation: 2, revision: 8, turnEpoch: 9, captureId: 'capture', cancelSequence: 7 };
  f.utterance({ ticketId: 'old-ticket', botId: 'a', text: 'original' }); assert.equal(f.bots[0].messages.length, 2);
  const payload = { requestId: 'ack', identity, rendererGeneration: 3, streamIds: [], tickets: [{ ticketId: 'old-ticket', botId: 'a' }] };
  f.invalidate(payload);
  const proof = f.acknowledgements[0].proof;
  assert.equal(proof.identity, identity); assert.equal(proof.rendererGeneration, 3);
  assert.equal(proof.proof.pendingCleared, true); assert.equal(proof.proof.ticketsRevoked, true);
  const messages = f.bots[0].messages.length;
  f.utterance({ ticketId: 'old-ticket', botId: 'a', text: 'late must not save' });
  assert.equal(f.bots[0].messages.length, messages); assert.equal(f.pendingByBot.a, undefined); assert.deepEqual(f.rejected, ['old-ticket']);
  f.saved.resolve({ ok: true }); await tick(); assert.equal(f.requests.length, 0);
  f.utterance({ ticketId: 'fresh-ticket', botId: 'a', text: 'fresh' }); await tick();
  assert.equal(f.bots[0].messages.length, messages + 1); assert.equal(f.requests.length, 1);
});

test('bounded renderer ticket fence fails closed at capacity without forgetting revoked tickets', () => {
  const f = rendererFixture();
  f.invalidate({ requestId: 'full', tickets: Array.from({ length: 4097 }, (_, i) => ({ ticketId: 'revoked-' + i })) });
  assert.equal(vm.runInContext('revokedHardwareTickets.size', f.context), 4096);
  f.utterance({ ticketId: 'revoked-0', botId: 'a', text: 'old' });
  f.utterance({ ticketId: 'revoked-4096', botId: 'a', text: 'overflow' });
  f.utterance({ ticketId: 'new-after-cap', botId: 'a', text: 'new' });
  assert.equal(f.bots[0].messages.length, 1); assert.equal(Object.keys(f.pendingByBot).length, 0);
  assert.equal(f.acknowledgements[0].proof.proof.ticketsRevoked, true);
  assert(f.notices.every(value => /重新加载 Bot Studio/.test(value))); assert.equal(f.notices.length, 3);
});

test('renderer invalidation clears matching orphan pending after its Bot was deleted before sending ACK', () => {
  const f = rendererFixture();
  f.pendingByBot.deleted = { id: 'old-stream', botId: 'deleted', text: '', hardwareTicketId: 'deleted-ticket' };
  f.invalidate({ requestId: 'deleted-ack', streamIds: ['old-stream'], tickets: [{ ticketId: 'deleted-ticket', botId: 'deleted' }] });
  assert.equal(f.pendingByBot.deleted, undefined); assert.equal(f.acknowledgements.length, 1); assert.equal(f.acknowledgements[0].remaining.length, 0);
});

test('late old renderer invalidation cannot clear a replacement stream for the same Bot', () => {
  const f = rendererFixture(); f.pendingByBot.a = { id: 'new-stream', botId: 'a', text: '', hardwareTicketId: 'new-ticket' };
  f.invalidate({ requestId: 'late-ack', streamIds: ['old-stream'], tickets: [{ ticketId: 'old-ticket', botId: 'a' }] });
  assert.equal(f.pendingByBot.a.id, 'new-stream'); assert.equal(f.acknowledgements.length, 1);
});

test('reload delegates exact runtime invalidation and shutdown awaits the unified hardware owner', async () => {
  const lifecycle = [], handlers = new Map(), closed = deferred();
  const context = { replySpeechHost: null, hardwareInputModes: null, hardwareRuntime: { invalidateRenderer: () => lifecycle.push('invalidate'), close: () => { lifecycle.push('close'); return closed.promise; } },
    win: { on() {}, webContents: { on: (type, fn) => { const before=handlers.get(type); handlers.set(type, (...args)=>{ before?.(...args); fn(...args); }); } } }, browserWorkbench: null };
  vm.createContext(context);
  vm.runInContext('const mainCtx = this;\n' + block(lifecycleSource, 'const invalidateHardwareRenderer = () =>', "\n    for (const event of ['hide', 'minimize', 'close'])"), context);
  handlers.get('did-start-loading')(); handlers.get('render-process-gone')(); assert.deepEqual(lifecycle, ['invalidate', 'invalidate']);
  Object.assign(context, { projectWatchDesktop: null, supervisor: null, board: null, hub: null, mobileWebManager: null, voiceSpeechProvider: null, closeLocalDeliveryWorkflows: async () => {} });
  context.blockProfileWrites = createProfileVaultOpsDomain(context).blockProfileWrites;
  let settled = false; const cleanup = context.blockProfileWrites().then(() => { settled = true; });
  await tick(); assert.equal(settled, false); assert.equal(context.profileWriteBlocked, true); assert.equal(context.executionClosing, true);
  closed.resolve(); await cleanup; assert.equal(settled, true); assert.deepEqual(lifecycle, ['invalidate', 'invalidate', 'close']);
});

test('profile fence closes the shared speech child only after both voice consumers confirm cleanup', async () => {
  const hardware = deferred(), mobile = deferred(), calls = [];
  const context = { replySpeechHost: null, hardwareInputModes: null, hardwareRuntime: { close: () => { calls.push('hardware'); return hardware.promise; } },
    mobileWebManager: { close: () => { calls.push('mobile'); return mobile.promise; } },
    voiceSpeechProvider: { close: async () => { calls.push('speech'); } },
    projectWatchDesktop: null, supervisor: null, board: null, hub: null,
    closeLocalDeliveryWorkflows: async () => {} };
  vm.createContext(context);
  context.blockProfileWrites = createProfileVaultOpsDomain(context).blockProfileWrites;
  const cleanup = context.blockProfileWrites(); await tick();
  assert.equal(context.executionClosing, true); assert.deepEqual(calls, ['hardware','mobile']);
  hardware.resolve(); await tick(); assert.equal(calls.includes('speech'), false);
  mobile.resolve(); await cleanup; assert.deepEqual(calls, ['hardware','mobile','speech']);
  context.mobileWebManager.close = async () => { throw new Error('cleanup unknown'); };
  calls.length = 0;
  await assert.rejects(context.blockProfileWrites(), /cleanup unknown/);
  assert.equal(calls.includes('speech'), false);
});

test('actual ordinary Pi API route retains its selected executor and settings loop while using chatOnce', async t => {
  const f = await fixtureContext.buildFixture(t, { bot: { harness: 'pi' }, chatOnce: async request => { assert.equal(request.onDelta, undefined); return { text: 'ordinary Pi result' }; }, chatStream: async () => assert.fail('ordinary API must not become streaming') });
  await f.chat(f.request('ordinary-pi')); assert.equal((await f.terminal('ordinary-pi')).status, 'succeeded');
  assert.equal(f.modelCalls.length, 1); assert.equal(f.agentCalls.length, 1); assert.equal(f.agentCalls[0].maxSteps, 8);
  assert.equal(typeof f.agentCalls[0].deps.settingsDescribe, 'function'); assert.equal(typeof f.agentCalls[0].approve, 'function');
  assert.equal(f.bot.executorBinding.executorId, 'pi'); assert.equal(f.nativeCalls.length, 0);
});

test('hardware native route buffers raw deltas and speaks the complete guarded final without switching to API', async t => {
  const entered = deferred(t), held = deferred(t), spoken = [];
  const f = await fixtureContext.buildFixture(t, { bot: { agent: { id: 'fixture-native' } }, runNativeTask: async request => {
    request.onDelta('原生第一句。'); entered.resolve(); await held.promise; request.onDelta('原生第二句。'); return { text: '原生第一句。原生第二句。' };
  } });
  const h = hardware(f); h.chat.onReply = async reply => { spoken.push(reply.text); return { ok: true }; };
  await f.chat(f.request('hardware-native', { hardwareTicketId: h.ticket() })); await entered.promise;
  assert.deepEqual(spoken, []); assert.equal(f.outputs.some(row => row.channel === 'llm:delta'), false); assert.equal(f.modelCalls.length, 0); assert.equal(f.nativeCalls.length, 1);
  assert.equal(typeof f.nativeCalls[0].beforeExecute, 'function'); held.resolve(); assert.equal((await f.terminal('hardware-native')).status, 'succeeded');
  await Promise.allSettled([...f.sandbox.executionSet]); assert.equal(spoken.join(''), '原生第一句。原生第二句。');
  assert.deepEqual(Array.from(f.outputs.filter(row => row.channel === 'llm:delta'), row => row.text), ['原生第一句。原生第二句。']);
});

function bootRuntime(context, target) {
  const { EventEmitter } = require('node:events');
  const { HardwareRuntime } = require('../src/hardware-runtime');
  const voiceInputArbiter = new (require('../src/voice-input-arbiter').VoiceInputArbiter)();
  const gateway = new EventEmitter();
  Object.assign(gateway, { start: async () => {}, status: () => ({ running: true, devices: [] }), cancelSpeech() {}, call: async () => ({ ok: true }), close: async () => {} });
  class Audio extends EventEmitter { async start() {} setSession() {} setSuppressed() {} invalidate() {} async close() {} }
  Object.assign(context, { URL, voiceInputArbiter, getVoiceSpeechProvider: () => undefined, __dirname: path.join(__dirname, '..'), hardwareManager: { notify() {} }, app: { getPath: () => '/private/tmp/unused-no-io' },
    desktopCompanion: { enabled: true }, companionView: () => ({ bot: target }), currentState: { bots: [target] }, board: null, approvals: new Map(), companionOutcomes: new Map(),
    config: { data: { profiles: [] } }, profileWriteBlocked: false, executionClosing: false, shutdownStarted: false,
    require: id => { assert.equal(id, '../hardware-runtime'); return { HardwareRuntime: class extends HardwareRuntime {
      constructor(options) { super({ ...options, createAudio: () => new Audio() }); this.gateway = gateway; this.initializeVoice({ devices: [], playbackVolume: 35 }); }
    } }; }, BrowserWindow: undefined });
  vm.createContext(context);
  context.bindHardwareModeReaders = () => {};
  context.APP_ROOT = context.__dirname;
  context.stopDesktopStream = createDesktopChatRunnerDomain(context).stopDesktopStream;
  vm.runInContext('const mainCtx = this;\n' + block(lifecycleSource, 'const createHardwarePttRuntime = () => {',
    '\n      mainCtx.voiceDisplayControl = new (') + '\ncreateHardwarePttRuntime();', context);
  assert(context.hardwareRuntime.chat); assert(context.hardwareRuntime.voice); assert(context.hardwareRuntime.rendererCancellation);
  assert.equal(context.hardwareRuntime.inputArbiter, voiceInputArbiter);
  assert.equal(context.hardwareRuntime.voiceRuntime.inputArbiter, voiceInputArbiter);
  return context.hardwareRuntime;
}

test('production unified runtime wires cancelRuns into actual stream cleanup, then exact renderer ACK', async t => {
  const execution = deferred(), sent = [], supervised = [], controller = new AbortController(); controller.execution = execution.promise;
  const sender = { mainFrame: {}, isDestroyed: () => false, isLoadingMainFrame: () => false, send: (channel, payload) => sent.push({ channel, payload }) };
  const context = { Promise, Map, AbortController, performance, setTimeout, clearTimeout, streams: new Map([['run', controller]]), desktopSteering: null,
    desktopChildDrainRequired: () => false, supervisor: { stopRun: id => supervised.push(id) }, win: { isDestroyed: () => false, webContents: sender } };
  const runtime = bootRuntime(context, { id: 'a' });
  t.after(() => runtime.close());
  assert.equal(runtime.voice.inputMode, 'ptt');
  assert.equal(runtime.getTarget().id, 'a'); context.desktopCompanion.enabled = false; assert.equal(runtime.getTarget(), null); context.desktopCompanion.enabled = true;
  assert.strictEqual(runtime.getRenderer(), sender);
  sender.isLoadingMainFrame = () => true; assert.equal(runtime.getRenderer(), null); assert.equal(runtime.send('probe', {}), false); sender.isLoadingMainFrame = () => false;
  const selected = { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKey: 'owned-synthetic-key' };
  context.config.data.profiles = [{ baseUrl: 'invalid-url', apiKey: 'reject' }, { baseUrl: 'https://wrong.example', apiKey: 'reject' }, selected];
  assert.strictEqual(runtime.readTtsProfile(), selected);
  const identity = { sessionId: 's', deviceId: 'd', botId: 'a', generation: 1, revision: 2, turnEpoch: 2, captureId: 'host-2', cancelSequence: 1 };
  const queueDrain = runtime.chat.invalidate().queueDrain;
  const cancelled = runtime.voice.cancelRuns({ streamIds: ['run'], tickets: [], reason: 'ptt-pressed', identity, cancelSequence: 1, queueDrain });
  assert.equal(controller.signal.aborted, true); assert.deepEqual(supervised, ['run']); await tick(); assert.equal(sent.length, 0);
  execution.resolve(); await tick(); assert.equal(sent.length, 1); assert.equal(sent[0].channel, 'hardware:invalidated');
  const handlers = new Map(); context.handle = (channel, handler) => handlers.set(channel, handler);
  registerBotsTasksIpc({ ctx: context, handle: context.handle });
  const ack = handlers.get('hardware:cancellation-ack'), payload = sent[0].payload;
  const proof = { requestId: payload.requestId, identity: payload.identity, rendererGeneration: payload.rendererGeneration, proof: { pendingCleared: true, ticketsRevoked: true } };
  assert.equal(ack({ sender: {}, senderFrame: sender.mainFrame }, proof).ok, false);
  assert.equal(ack({ sender, senderFrame: {} }, proof).ok, false);
  assert.equal(ack({ sender, senderFrame: sender.mainFrame }, { ...proof, identity: { ...identity, cancelSequence: 2 } }).ok, false);
  assert.equal(ack({ sender, senderFrame: sender.mainFrame }, proof).ok, true);
  const receipt = await cancelled; assert.equal(receipt.ok, true); assert.deepEqual(receipt.rendererProof.identity, identity);
  await runtime.close();
});

test('actual Voice and host ticket flow through unified runtime boot and ACK handler into renderer cleanup, absence and reload fail closed', async t => {
  const f = rendererFixture(), sent = [], acks = [], handlers = new Map();
  const sender = { mainFrame: {}, isDestroyed: () => false, isLoadingMainFrame: () => false, send(channel, value) {
    sent.push(value); if (channel === 'hardware:invalidated') f.invalidate(value); else if (channel === 'hardware:utterance') f.utterance(value);
  } };
  const context = { Promise, Map, performance, setTimeout, clearTimeout, streams: new Map(), desktopSteering: null, supervisor: null,
    win: { isDestroyed: () => false, webContents: sender }, handle: (channel, handler) => handlers.set(channel, handler) };
  const runtime = bootRuntime(context, f.bots[0]), chat = runtime.chat;
  t.after(() => runtime.close());
  registerBotsTasksIpc({ ctx: context, handle: context.handle });
  f.context.bridge.hardwareCancellationAck = async proof => {
    acks.push(proof); return handlers.get('hardware:cancellation-ack')({ sender, senderFrame: sender.mainFrame }, proof);
  };
  const ticket = chat.issue({ deviceId: 'old-d', sessionId: 'old-s', generation: 1, revision: 1, turnEpoch: 1, text: 'old saved question' });
  assert.equal(f.pendingByBot.a.hardwareTicketId, ticket);
  context.hardwareRuntime.voice.invalidateTurn('target-changed'); await context.hardwareRuntime.voice.cancelPending;
  assert.equal(f.pendingByBot.a, undefined); assert.equal(context.hardwareRuntime.voice.cancellationFailed, false);
  assert.equal(acks[0].identity.botId, 'a'); assert.equal(acks[0].identity.sessionId, null);
  assert.equal(acks[0].identity.cancelSequence, context.hardwareRuntime.voice.cancelSequence);
  f.utterance({ ticketId: ticket, botId: 'a', text: 'delayed same ticket' }); f.saved.resolve({ ok: true }); await tick();
  assert.equal(f.bots[0].messages.length, 2); assert.equal(f.requests.length, 0);
  // An admitted ticket has left the pending-ticket map, and its renderer
  // pending may already have disappeared. The host run still owns its ID.
  const admitted = chat.issue({ deviceId: 'old-d', sessionId: 'old-s', generation: 1, revision: 1, turnEpoch: 1, text: 'admitted question' });
  const user = f.bots[0].messages.at(-1);
  chat.admit({ hardwareTicketId: admitted, botId: 'a', streamId: 'admitted-run', sourceMessageId: user.id }, user);
  f.context.setPendingFor('a', null); assert.equal(chat.tickets.size, 0);
  context.hardwareRuntime.voice.invalidateTurn('admitted-revoked'); await context.hardwareRuntime.voice.cancelPending;
  assert(sent.at(-1).tickets.some(value => value.ticketId === admitted));
  f.utterance({ ticketId: admitted, botId: 'a', text: 'late admitted ticket' }); await tick();
  assert.equal(f.bots[0].messages.length, 3); assert.equal(f.requests.length, 0);
  const overlapping = chat.issue({ deviceId: 'old-d', sessionId: 'old-s', generation: 1, revision: 1, turnEpoch: 1, text: 'overlapping cancellation' });
  const heldProofs = [];
  f.context.bridge.hardwareCancellationAck = async proof => { heldProofs.push(proof); return { ok: false }; };
  context.hardwareRuntime.voice.invalidateTurn('overlap-first'); const firstBarrier = context.hardwareRuntime.voice.cancelPending; await tick();
  context.hardwareRuntime.voice.invalidateTurn('overlap-current'); const currentBarrier = context.hardwareRuntime.voice.cancelPending; await tick();
  const ack = handlers.get('hardware:cancellation-ack'), event = { sender, senderFrame: sender.mainFrame };
  assert.equal(heldProofs.length, 2); assert.notEqual(heldProofs[0].identity.cancelSequence, heldProofs[1].identity.cancelSequence);
  assert.equal(ack(event, heldProofs[0]).ok, true); await firstBarrier;
  assert.equal(context.hardwareRuntime.voice.cancelPending, currentBarrier); assert(context.hardwareRuntime.voice.revokedTickets.has(overlapping));
  assert.equal(ack(event, heldProofs[1]).ok, true); await currentBarrier;
  assert.equal(context.hardwareRuntime.voice.revokedTickets.size, 0);
  f.context.bridge.hardwareCancellationAck = async proof => ack(event, proof);
  const delivered = sent.length;
  const window = context.win; context.win = null;
  context.hardwareRuntime.voice.invalidateTurn('missing-renderer'); await assert.rejects(context.hardwareRuntime.voice.cancelPending);
  assert.equal(context.hardwareRuntime.voice.cancellationFailed, true); assert.equal(sent.length, delivered);
  context.win = window;
  context.hardwareRuntime.voice.invalidateTurn('renderer-recovered'); await context.hardwareRuntime.voice.cancelPending;
  assert.equal(context.hardwareRuntime.voice.cancellationFailed, false);
  // Hold ACK delivery across the real rendererGone path; an earlier document
  // cannot certify the new renderer generation or release the Voice barrier.
  const heldAck = deferred(); f.context.bridge.hardwareCancellationAck = async proof => { heldAck.resolve(proof); return { ok: false }; };
  context.hardwareRuntime.voice.invalidateTurn('reload-race'); const barrier = context.hardwareRuntime.voice.cancelPending, old = await heldAck.promise;
  context.hardwareRuntime.rendererCancellation.rendererGone(); await assert.rejects(barrier);
  assert.equal(handlers.get('hardware:cancellation-ack')({ sender, senderFrame: sender.mainFrame }, old).ok, false);
  assert.equal(context.hardwareRuntime.voice.cancellationFailed, true);
  f.context.bridge.hardwareCancellationAck = async proof => handlers.get('hardware:cancellation-ack')({ sender, senderFrame: sender.mainFrame }, proof);
  await runtime.close();
});

test('preload PTT methods preserve turn/capture identity and invalidation subscriptions expose only the payload with unsubscribe', async () => {
  const calls = [], listeners = new Map(); let bridge;
  const electron = { contextBridge: { exposeInMainWorld: (name, value) => { assert.ok(['openbotSkinMaterials','openbotPluginBridge','grokbot'].includes(name)); if (name === 'grokbot') bridge = value; } },
    ipcRenderer: { invoke: async (channel, ...args) => { calls.push({ channel, args }); return { ok: true }; }, on: (channel, cb) => listeners.set(channel, cb), removeListener: (channel, cb) => { if (listeners.get(channel) === cb) listeners.delete(channel); } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), { require: id => { assert.equal(id, 'electron'); return electron; }, process: { platform: 'darwin', argv: [] } });
  const identity = { turnEpoch: 9, captureId: 'host-9' };
  const proof = { requestId: 'request', identity: { ...identity, cancelSequence: 2 }, rendererGeneration: 3, proof: { pendingCleared: true, ticketsRevoked: true } };
  await bridge.hardwarePttStart(); await bridge.hardwarePttStop(identity); await bridge.hardwarePttCancel({ ...identity, reason: 'blur' }); await bridge.hardwareCancellationAck(proof);
  assert.deepEqual(calls.map(row => row.channel), ['hardware:ptt-start', 'hardware:ptt-stop', 'hardware:ptt-cancel', 'hardware:cancellation-ack']); assert.equal(calls[1].args[0], identity);
  assert.equal(calls[3].args[0], proof);
  const payload = { requestId: 'request', streamIds: ['s'] }; let received;
  const unsubscribe = bridge.onHardwareInvalidated(value => { received = value; }); listeners.get('hardware:invalidated')({ sender: 'must-not-escape' }, payload);
  assert.equal(received, payload); unsubscribe(); assert.equal(listeners.has('hardware:invalidated'), false);
});

test('actual main PTT IPC uses one runtime owner, forwards exact stop/cancel identity, and fails closed without control', () => {
  const handlers = new Map(), calls = [], tickets = new Map([['ticket', {}]]), value = { deviceId: 'd', sessionId: 's', generation: 2, turnEpoch: 7, captureId: 'capture', reason: 'blur' };
  const context = { handle: (channel, handler) => handlers.set(channel, handler), assertExecutionOpen: () => calls.push(['assert-open']),
    hardwareRuntime: { chat: { tickets }, pttControl: { start: () => { calls.push(['start']); return { ok: true }; },
      stop: input => { calls.push(['stop', input]); return { ok: true }; }, cancel: input => { calls.push(['cancel', input]); return { ok: true }; } } } };
  context.hardwareInputModes = new (require('../src/hardware-input-mode').HardwareInputModes)({
    display: { snapshot: () => ({ enabled: false }) }, store: {}, createPtt: () => assert.fail('a pointer hold cannot construct a runtime'),
    getPtt: () => context.hardwareRuntime, isOpen: () => true, isFocused: () => true
  });
  context.hardwareInputModes.mode = 'legacy';
  registerBotsTasksIpc({ ctx: context, handle: context.handle });
  assert.equal(handlers.get('hardware:ptt-start')().ok, true); assert.deepEqual(calls.slice(0, 2), [['assert-open'], ['start']]);
  handlers.get('hardware:ptt-stop')({}, value); handlers.get('hardware:ptt-cancel')({}, value);
  assert.strictEqual(calls[2][1], value); assert.strictEqual(calls[3][1], value);
  handlers.get('hardware:reject-utterance')({}, 'ticket'); assert.equal(tickets.size, 0);
  context.hardwareRuntime = null;
  assert.throws(() => handlers.get('hardware:ptt-start')(), { code: 'HARDWARE_PTT_UNAVAILABLE' }); assert.throws(() => handlers.get('hardware:ptt-stop')({}, value), /未发送/);
  assert.equal(handlers.get('hardware:ptt-cancel')({}, value).cancelled, true);
});

test('the real workbench wrapper accepts cleanup ACK during executionClosing while preserving sender and final archive fences', async () => {
  const handlers = new Map(), sender = { mainFrame: {} }; let acked = 0;
  const context = { OWNER_SETTING_CHANNELS: new Set(), ownerSettingHandlers: new Map(), ipcMain: { handle: (channel, cb) => handlers.set(channel, cb) },
    win: { isDestroyed: () => false, webContents: sender }, unifiedProfileShutdownFence: false, executionClosing: true, profileWriteBlocked: false,
    assertExecutionOpen: () => { throw Object.assign(new Error('closing'), { code: 'CLOSING' }); }, inFlightWorkbenchIpc: new Set() };
  vm.createContext(context); vm.runInContext(block(main, '  const handle = (channel, handler)', "  pluginHostsDomain.registerPluginHostsIpc(") + '\nthis.bind=handle;', context);
  context.bind('hardware:cancellation-ack', async () => { acked++; return { ok: true }; }); const handler = handlers.get('hardware:cancellation-ack');
  assert.throws(() => handler({ sender: {} }, 'request'), /非工作台/);
  assert.equal((await handler({ sender, senderFrame: sender.mainFrame }, 'request')).ok, true); assert.equal(acked, 1);
  context.unifiedProfileShutdownFence = true;
  assert.equal((await handler({ sender, senderFrame: sender.mainFrame }, 'request')).ok, true); assert.equal(acked, 2);
  for (const channel of ['hardware:ptt-start', 'llm:chat', 'llm:abort']) {
    context.bind(channel, () => assert.fail('shutdown must reject new execution'));
    assert.throws(() => handlers.get(channel)({ sender, senderFrame: sender.mainFrame }), { code: 'CLOSING' });
  }
  let canceled = 0; context.bind('hardware:ptt-cancel', () => { canceled++; return { ok: true }; });
  assert.equal((await handlers.get('hardware:ptt-cancel')({ sender, senderFrame: sender.mainFrame }, { captureId: 'owned' })).ok, true); assert.equal(canceled, 1);
});

// Production transport is exercised here as well as its isolated parser tests:
// a missing/renamed chatStream export must fail this real main entry.
test('hardware API main entry uses shipped SSE but releases speech only after the complete guarded final', async t => {
  const http = require('node:http'), release = deferred(t), firstDelta = deferred(t), spoken = [], requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', part => chunks.push(part));
    req.on('end', async () => {
      requests.push(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '先回答。' }, finish_reason: null }] }) + '\n\n');
      firstDelta.resolve();
      await release.promise;
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '已完成。' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release.resolve(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const f = await fixtureContext.buildFixture(t);
  f.sandbox.llm = require('../src/llm');
  f.sandbox.botApiSettings = () => ({ apiKey: 'owned-fixture-only', model: 'fixture-model', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', timeoutMs: 5000 });
  const h = hardware(f), id = 'hardware-real-sse';
  h.chat.onReply = async reply => { spoken.push(reply.text); return { ok: true }; };
  await f.chat(f.request(id, { hardwareTicketId: h.ticket() }));
  await firstDelta.promise; await tick();
  assert.deepEqual(spoken, []); assert.equal(requests[0].stream, true);
  assert.equal(f.outputs.some(row => ['llm:done', 'llm:delta'].includes(row.channel)), false);
  release.resolve(); assert.equal((await f.terminal(id)).status, 'succeeded');
  await Promise.allSettled([...f.sandbox.executionSet]);
  assert(f.outputs.some(row => row.channel === 'llm:done' && row.text === '先回答。已完成。'));
  assert.equal(spoken.join(''), '先回答。已完成。');
  assert.deepEqual(Array.from(f.outputs.filter(row => row.channel === 'llm:delta'), row => row.text), ['先回答。已完成。']);
});

test('device-ready or pending voice close keeps the renderer; ordinary close and explicit quit preserve native lifecycle', () => {
  const handlers = new Map(), effects = [];
  const context = { win: { on: (event, cb) => handlers.set(event, cb), hide: () => effects.push('hide') },
    browserWorkbench: { detachAll: () => effects.push('detach') }, executionClosing: false, shutdownStarted: false,
    hardwareRuntime: { keepWorkbenchAlive: () => true } };
  context.getAppTrayEnabled = () => false;
  context.process = { env: {} };
  vm.runInNewContext('const mainCtx = this;\n' + block(main, 'function shouldHideWindowOnClose(', '\nfunction createTrayIconImage(') +
    block(lifecycleSource, "mainCtx.win.on('close', event =>", '\n    const invalidateHardwareRenderer ='), context);
  const close = () => handlers.get('close')({ preventDefault: () => effects.push('prevent') });
  close(); assert.deepEqual(effects, ['detach', 'prevent', 'hide']); effects.length = 0;
  context.hardwareRuntime.keepWorkbenchAlive = () => false; close(); assert.deepEqual(effects, ['detach']); effects.length = 0;
  context.hardwareRuntime.keepWorkbenchAlive = () => true; context.shutdownStarted = true; close(); assert.deepEqual(effects, ['detach']);
});
