'use strict';
// Isolated routing/lifecycle acceptance: no device, model service, GUI or profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { HardwareChat } = require('../src/hardware-chat');
const { HardwareVoice } = require('../src/hardware-voice');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const { createDesktopChatRunnerDomain } = require('../src/main-domains/desktop-chat-runner');
const lifecycle = fs.readFileSync(require.resolve('../src/main-domains/window-lifecycle'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
function block(source, begin, end) {
  const start = source.indexOf(begin), stop = source.indexOf(end, start);
  assert(start >= 0 && stop > start, 'production function boundaries exist');
  return source.slice(start, stop);
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t) {
  let target = { id: 'same-bot', name: '小辉' };
  const audio = new EventEmitter(), gateway = new EventEmitter();
  const sent = [], played = [], extensions = [], suppression = [], syntheses = [];
  Object.assign(audio, { start: async () => {}, close: async () => {}, setSession: value => { audio.session = value; },
    setSuppressed: value => suppression.push(value), extendConversation: value => extensions.push(value),
    feedOpus() {}, synthesize: async (text, options) => { syntheses.push({ text, ...options }); return { packets: [Buffer.from([1])], sampleRate: 24000, frameDurationMs: 60 }; } });
  Object.assign(gateway, { start: async () => {}, close: async () => {}, status: () => ({}),
    playSpeech: async (deviceId, packets, options) => { played.push({ deviceId, packets, ...options }); } });
  const chat = new HardwareChat({ getTarget: () => target, send: (channel, value) => sent.push({ channel, ...value }), onReply: value => voice.reply(value) });
  const voice = new HardwareVoice({ audio, gateway, chat, getTarget: () => target, devices: [{ id: 'owned-device', wakeName: '小辉小辉' }] });
  gateway.emit('state', { deviceId: 'owned-device', sessionId: 'owned-session', generation: 1, state: 'connected' });
  t.after(() => voice.close());
  return { audio, gateway, chat, voice, sent, played, extensions, suppression, syntheses,
    identity: () => ({ sessionId: 'owned-session', revision: voice.revision }),
    switchBot() { target = { id: 'other-bot', name: '另一位' }; voice.refreshTarget(); },
    transcript(text) { audio.emit('transcript', { ...this.identity(), text, utteranceId: 'owned-utterance' }); },
    admit(index, streamId) { const ticket = sent[index]; chat.admit({ hardwareTicketId: ticket.ticketId, botId: ticket.botId, sourceMessageId: 'saved-' + index, streamId }, { id: 'saved-' + index, text: ticket.text }); }
  };
}

test('hardware turns use the ordinary saved-source validator, including model-context equality', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-voice-source-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bot = { id: 'same-bot', messages: [{ id: 'previous', role: 'user', text: '记住蓝色' }] };
  const store = { file: path.join(dir, 'state.json') };
  const persist = () => fs.writeFileSync(store.file, JSON.stringify({ bots: [bot] })); persist();
  bot.messages.push({ id: 'voice-source', role: 'user', text: '我刚才说了什么颜色？' });
  const sandbox = createDesktopChatRunnerDomain({ fs, store });
  const request = { sourceMessageId: 'voice-source', messages: [{ role: 'user', content: bot.messages.at(-1).text }] };
  assert.throws(() => sandbox.desktopChatSource(bot, request), { code: 'TASK_SOURCE_REQUIRED' });
  persist(); assert.equal(sandbox.desktopChatSource(bot, request).id, 'voice-source');
  assert.throws(() => sandbox.desktopChatSource(bot, { ...request, messages: [{ role: 'user', content: 'different request' }] }), { code: 'TASK_SOURCE_REQUIRED' });
});

test('renderer hardware entry preserves Bot history/provider and waits for a successful flush', async () => {
  const saved = deferred(), requests = [], pending = new Map();
  const bot = { id: 'same-bot', providerId: 'owned-provider', model: 'owned-model', temperature: 0.3,
    messages: [{ id: 'remember', role: 'user', text: '记住蓝色' }, { id: 'answer', role: 'bot', text: '记住了。' }] };
  let saves = 0;
  const sandbox = { window: {}, conversationTasks: () => [], composerTaskTargets: {}, Buffer, console, nativeBrowserBotId: null, nativeComputerSnapshotKey: null, state: { activeId: 'another-visible-bot', showProgress: false },
    CTX: { assemble: value => ({ stats: {}, messages: value.messages.map(row => ({ role: row.role === 'bot' ? 'assistant' : row.role, content: row.text })) }) },
    botById: id => id === bot.id ? bot : null, botLive: () => true, pendingFor: id => pending.get(id), setPendingFor: (id, value) => pending.set(id, value),
    providerModelForBot: value => value.model, modelContextOptions: () => ({}), save: () => { saves++; }, flush: () => saved.promise,
    syncBrainActivity() {}, updateActiveBusy() {}, refreshBoard() {}, now: () => 100, bridge: { chat: async request => { requests.push(request); return { ok: true }; } }, boardNotices: {},
    Math, String, toast() {}, tr: value => value, failPending: error => { throw new Error(error); } };
  vm.createContext(sandbox);
  vm.runInContext(block(renderer, 'function composerTaskRoute(', '\nfunction syncComposerTaskTargets(') + '\n' +
    block(renderer, 'function startReal(', '\nfunction failPending(') + '\n' + block(renderer, 'function sendBotMessage(', '\nfunction stopStreaming('), sandbox);
  assert.equal(sandbox.sendBotMessage(bot.id, '我刚才说了什么颜色？', null, null, 'owned-ticket'), true);
  assert.equal(saves, 1); assert.equal(requests.length, 0);
  assert.equal(sandbox.sendBotMessage(bot.id, '不要覆盖上一问', null, null, 'second-ticket'), false);
  saved.resolve({ ok: true }); await tick();
  assert.equal(requests.length, 1); const request = requests[0];
  assert.equal(request.botId, bot.id); assert.equal(request.providerId, 'owned-provider'); assert.equal(request.model, 'owned-model');
  assert.equal(request.hardwareTicketId, 'owned-ticket'); assert.equal(request.sourceMessageId, bot.messages.at(-1).id);
  assert.deepEqual(Array.from(request.messages, row => row.content), ['记住蓝色', '记住了。', '我刚才说了什么颜色？']);
});

test('hardware admission keeps the normal workbench sender boundary', () => {
  const handlers = new Map(), sender = { mainFrame: {} }; let calls = 0;
  const sandbox = { OWNER_SETTING_CHANNELS: new Set(), ownerSettingHandlers: new Map(), ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    win: { isDestroyed: () => false, webContents: sender }, unifiedProfileShutdownFence: false, executionClosing: false, profileWriteBlocked: false,
    assertExecutionOpen() {}, inFlightWorkbenchIpc: new Set() };
  vm.createContext(sandbox);
  vm.runInContext(block(main, '  const handle = (channel, handler)', '  pluginHostsDomain.registerPluginHostsIpc(') + '\nthis.bind=handle;', sandbox);
  sandbox.bind('llm:chat', () => { calls++; return { ok: true }; });
  assert.throws(() => handlers.get('llm:chat')({ sender: {} }), /非工作台/);
  assert.throws(() => handlers.get('llm:chat')({ sender, senderFrame: {} }), /非工作台/);
  assert.equal(handlers.get('llm:chat')({ sender, senderFrame: sender.mainFrame }).ok, true); assert.equal(calls, 1);
});

test('same Bot can complete a second hardware turn and extends listening only after playback settles', async t => {
  const f = fixture(t), playback = deferred();
  f.gateway.playSpeech = async (deviceId, packets, options) => { f.played.push({ deviceId, packets, ...options }); await playback.promise; };
  f.transcript('记住蓝色'); f.admit(0, 'first-run');
  const completion = f.chat.complete('first-run', { text: '我记住蓝色了。' }, true); await tick();
  assert.equal(f.played.length, 1); assert.deepEqual(f.extensions, []); assert.equal(f.suppression.at(-1), true);
  playback.resolve(); await completion;
  assert.deepEqual(f.extensions, [90000]); assert.equal(f.suppression.at(-1), false);
  f.transcript('我刚才说什么颜色？'); f.admit(1, 'second-run');
  await f.chat.complete('second-run', { text: '你说的是蓝色。' }, true);
  assert.equal(f.sent[0].botId, f.sent[1].botId); assert.equal(f.played.at(-1).text, '你说的是蓝色。');
  assert.deepEqual(f.extensions, [90000, 90000]); assert.equal(f.chat.runs.size, 0);
});

test('switch or renderer invalidation cancels held synthesis and rejects old recognition/completion', async t => {
  for (const action of ['switchBot', 'invalidateRenderer']) {
    const f = fixture(t), held = deferred(), oldIdentity = f.identity();
    f.audio.synthesize = () => held.promise;
    const speaking = f.voice.reply({ ...oldIdentity, text: '旧身份的回答' });
    f.transcript('尚未完成的问题'); f.admit(0, 'old-run');
    action === 'switchBot' ? f.switchBot() : f.voice.invalidateRenderer();
    assert.equal(f.voice.speech, null);
    f.audio.emit('transcript', { ...oldIdentity, text: '迟到的识别' });
    assert.equal(f.sent.length, 1);
    held.resolve({ packets: [Buffer.from([1])], sampleRate: 24000, frameDurationMs: 60 }); await speaking;
    await f.chat.complete('old-run', { text: '迟到的模型回答' }, true);
    assert.equal(f.played.length, 0); assert.deepEqual(f.extensions, []);
  }
});

test('stop revokes pending completion and active speech without late followup extension', async t => {
  const f = fixture(t), held = deferred();
  f.audio.synthesize = () => held.promise;
  f.transcript('一个问题'); f.admit(0, 'stopped-run'); f.chat.cancel('stopped-run');
  await f.chat.complete('stopped-run', { text: '不应播音' }, true); assert.ok(!f.voice.speech);
  const speaking = f.voice.reply({ ...f.identity(), text: '停止这段播音' }); f.voice.cancelSpeech();
  held.resolve({ packets: [Buffer.from([1])], sampleRate: 24000, frameDurationMs: 60 }); await speaking;
  assert.equal(f.played.length, 0); assert.deepEqual(f.extensions, []);
});

test('managed completion waits for the coordinator and publishes speech once only', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardware-managed-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  assert.equal(store.save({ bots: [{ id: 'same-bot', messages: [] }] }).ok, true);
  const order = [], controller = { signal: new AbortController().signal, desktopManaged: true, botId: 'same-bot' };
  const chat = new HardwareChat({ getTarget: () => ({ id: 'same-bot' }), send: () => true,
    onReply: reply => order.push(['speech', reply.streamId, reply.text, true]) });
  const ticket = chat.issue({ deviceId: 'd', sessionId: 's', generation: 1, revision: 2, turnEpoch: 3, text: 'question' });
  chat.admit({ hardwareTicketId: ticket, botId: 'same-bot', streamId: 'current', sourceMessageId: 'saved' }, { id: 'saved', text: 'question' });
  const sandbox = { hardwareRuntime: { chat, voiceRuntime: { onTurnSettled: () => ({ ok: true }) } },
    desktopTools: new DesktopTools({ store }),
    desktopChildDrainRequired: () => false, performance, setTimeout, clearTimeout,
    notifyAttention: () => order.push(['attention']), followupReady: new Map(), desktopSteering: { snapshot: () => ({ lanes: [{ botId: 'same-bot', currentStreamId: 'current' }] }) } };
  vm.createContext(sandbox);
  vm.runInContext(block(main, 'function guardBotGeneratedOutput(', '\nlet botPages;'), sandbox);
  Object.assign(sandbox, createDesktopChatRunnerDomain(sandbox));
  const event = { sender: { isDestroyed: () => false, send: (channel, payload) => order.push(['renderer', channel, payload.text]) } };
  sandbox.stageDesktopTerminal(event, controller, 'llm:done', { streamId: 'current', text: '保存后的回答' }, 'completed');
  assert.equal(order.length, 0);
  await sandbox.publishDesktopCompletion(event, controller, { status: 'succeeded', streamId: 'old', botId: 'same-bot' }); assert.equal(order.length, 0);
  await sandbox.publishDesktopCompletion(event, controller, { status: 'succeeded', streamId: 'current', botId: 'same-bot' });
  await sandbox.publishDesktopCompletion(event, controller, { status: 'succeeded', streamId: 'current', botId: 'same-bot' });
  assert.equal(order.filter(row => row[0] === 'speech').length, 1); assert.equal(order.find(row => row[0] === 'speech')[3], true);
  assert.equal(order.find(row => row[0] === 'speech')[2], '保存后的回答', 'the real output guard admits the unchanged owned answer');
});

test('desktop companion visibility gates the shared hardware chat and voice binding', () => {
  const { companionView } = require('../src/companion-window');
  const context = { desktopCompanion: { enabled: false }, currentState: {
    activeId: 'a', bots: [{ id: 'a', name: '灰灰' }, { id: 'b', name: '另一位' }]
  }, board: null, streams: new Map(), approvals: new Map(), companionOutcomes: new Map(), companionView };
  vm.createContext(context);
  const readCompanion = block(lifecycle, 'const readCompanion = () =>', '\n        const owner = new (');
  const callback = block(lifecycle, 'getTarget: () => mainCtx.desktopCompanion.enabled', ',\n        send:')
    .replace(/^getTarget:\s*/, '');
  vm.runInContext('const mainCtx = this;\n' + readCompanion + '\nthis.target = ' + callback + ';', context);
  assert.equal(context.target(), null);
  context.desktopCompanion.enabled = true;
  assert.equal(context.target().id, 'a');
  context.currentState.activeId = 'b';
  assert.equal(context.target().id, 'b');
  context.desktopCompanion.enabled = false;
  assert.equal(context.target(), null);
  const runtime = fs.readFileSync(path.join(__dirname, '../src/hardware-runtime.js'), 'utf8');
  assert.equal((runtime.match(/getTarget: getVoiceTarget/g) || []).length, 2);
  assert.match(runtime, /const getVoiceTarget = \(\) => this\.cleanupDraining \? this\.cleanupTarget : this\.active\(\) \? this\.getTarget\(\) : null/);
});
