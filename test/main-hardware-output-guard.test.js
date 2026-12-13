'use strict';
// Actual main blocks with real Store/Memory/HardwareChat. Native/model responses
// and the child-drain boundary are controlled; no App, device, GUI or real home.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
const { HardwareChat } = require('../src/hardware-chat');
const { DesktopTools } = require('../src/desktop-tools');
const { Store } = require('../src/store');
const memory = require('../src/personal-memory');
const { TEXT, UNAVAILABLE_TEXT } = require('../src/memory-output-guard');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function block(start, end) {
  const a = main.indexOf(start), b = main.indexOf(end, a);
  assert(a >= 0 && b > a, 'actual production block exists'); return main.slice(a, b);
}
function loadFixture(file, boundary) {
  const source = fs.readFileSync(file, 'utf8');
  return new Function('require', '__dirname', source.slice(0, source.indexOf(boundary)) + '\nreturn fixture;')(createRequire(file), __dirname);
}
const desktopFixture = loadFixture(path.join(__dirname, 'main-desktop-steering.test.js'), "\ntest('");
const macFixture = loadFixture(path.join(__dirname, 'main-mac-computer-wiring.test.js'), "test('main IPC");
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred(t) { let resolve; const promise = new Promise(yes => { resolve = yes; }); t.after(() => resolve()); return { promise, resolve }; }
function deleteInFreshStore(store, botId) {
  const fresh = new Store(store.dir); fresh.file = store.file;
  const next = fresh.load(), bot = next.bots.find(row => row.id === botId);
  bot.memory = memory.clearPersonalMemory(bot.memory, botId, 'profile');
  assert.equal(fresh.save(next).ok, true);
}
function hardware(f, onReply) {
  const notifications = [];
  const chat = new HardwareChat({ getTarget: () => f.bot, send: () => true, onReply });
  const ticket = chat.issue({ deviceId: 'offline-device', sessionId: 'offline-session', generation: 1, revision: 1, turnEpoch: 1, text: 'owned task' });
  chat.admit({ hardwareTicketId: ticket, botId: f.bot.id, streamId: 'guarded-hardware', sourceMessageId: 'owned-source' }, { id: 'owned-source', text: 'owned task' });
  f.sandbox.hardwareRuntime = { chat, voiceRuntime: {
    onTurnSettled: value => { notifications.push(value); return { ok: true }; },
    onTurnUnconfirmed: value => { assert.fail('unexpected cleanup failure: ' + value.code); }
  } };
  return { chat, notifications };
}

test('actual hardware delta producer exposes no raw fragments to renderer or speech before the full guard', async t => {
  const secret = 'Velvet CODE-7391', spoken = [];
  const f = await desktopFixture(t, { bot: { memory: { profile: secret, journal: [] } } });
  const h = hardware(f, async reply => { spoken.push(reply.text); return { ok: true }; });
  const controller = new AbortController(); controller.botId = f.bot.id; controller.isCurrent = () => true;
  f.sandbox.publishHardwareDelta(f.event, controller, 'guarded-hardware', 'Velvet CO');
  deleteInFreshStore(f.store, f.bot.id);
  f.sandbox.publishHardwareDelta(f.event, controller, 'guarded-hardware', 'DE-7391');
  await tick();
  assert.equal(controller.desktopTextStreaming, true);
  assert.deepEqual(spoken, []);
  assert.equal(f.outputs.some(row => row.channel === 'llm:delta'), false);
  assert.equal(h.chat.runFor('guarded-hardware').chunks.length, 0);
  controller.abort();
  const stopped = new AbortController(); stopped.botId = f.bot.id; stopped.isCurrent = () => false;
  f.sandbox.publishHardwareDelta(f.event, stopped, 'guarded-hardware', secret);
  assert.equal(stopped.desktopTextStreaming, undefined);
});

for (const unavailable of [false, true]) test('actual hardware settlement rechecks a full final after child drain: ' + (unavailable ? 'guard unavailable' : 'fresh committed deletion'), async t => {
  const secret = 'Velvet CODE-7391', spoken = [], entered = deferred(t), release = deferred(t);
  const f = await desktopFixture(t, { bot: { memory: { profile: secret, journal: [] } } });
  const h = hardware(f, async reply => { spoken.push(reply.text); return { ok: true }; });
  const controller = new AbortController(); controller.botId = f.bot.id; controller.desktopTextStreaming = true;
  const terminal = { channel: 'llm:done', payload: f.sandbox.guardDesktopTerminal(controller, 'llm:done', {
    streamId: 'guarded-hardware', text: secret, message: { text: secret }
  }) };
  assert.equal(terminal.payload.text, secret, 'the earlier guard really precedes deletion');
  f.sandbox.awaitHardwareChildDrain = async () => { entered.resolve(); await release.promise; return true; };
  const settling = f.sandbox.settleHardwareDesktopTurn('guarded-hardware', controller, terminal,
    { streamId: 'guarded-hardware', botId: f.bot.id, status: 'succeeded', durable: true });
  await entered.promise; assert.deepEqual(spoken, []);
  deleteInFreshStore(f.store, f.bot.id);
  assert.equal(f.bot.memory.profile, secret, 'live memory is deliberately stale; guard must read the committed Store');
  if (unavailable) f.sandbox.desktopTools.guardMemoryOutput = () => { throw Error('private ' + secret); };
  release.resolve(); await settling;
  const expected = unavailable ? UNAVAILABLE_TEXT : TEXT;
  assert.equal(terminal.payload.text, expected); assert.equal(terminal.payload.message.text, expected);
  assert.equal(spoken.join(''), expected); assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].outcome, 'succeeded');
  f.sandbox.emitDesktopTerminal(f.event, controller, terminal.channel, terminal.payload);
  const published = f.outputs.filter(row => ['llm:delta','llm:done'].includes(row.channel));
  assert.equal(published.length, 2); assert(published.every(row => row.text === expected));
  assert(!JSON.stringify({ spoken, published }).includes(secret));
});

for (const existing of [false, true]) test('actual Mac reply guards its durable body and status before publication: ' + (existing ? 'existing stable receipt' : 'new receipt'), async t => {
  const secret = 'Velvet CODE-7391', entered = deferred(t), release = deferred(t), raw = { text: secret, model: 'owned' }, events = [];
  const f = macFixture(t), ctx = f.context;
  f.bot.memory = { profile: secret, journal: [] };
  if (existing) f.bot.messages.push({ id: 'msg_tool_run1', role: 'bot', text: secret, kind: 'tool-run', runId: 'run1' });
  const store = new Store(path.dirname(f.file)); store.file = f.file;
  assert.equal(store.save(ctx.currentState).ok, true); ctx.store = store;
  ctx.desktopTools = new DesktopTools({ store, getState: () => ctx.currentState });
  vm.runInContext(block('function guardBotGeneratedOutput(', '\nfunction emitDesktopTerminal(') + '\n' +
    block('function publishHardwareDelta(', '\nasync function stopDesktopStream('), ctx);
  ctx.hardwareRuntime = { chat: { markExecution() {}, delta() { assert.fail('Mac raw fragments must never reach the speech queue'); } } };
  const accept = ctx.acceptDesktopChat;
  ctx.acceptDesktopChat = (event, request) => { event.sender.send = (channel, payload) => events.push({ channel, ...payload }); return accept(event, request); };
  ctx.executionHost.runNativeTask = async options => {
    options.beforeExecute(); options.onDelta('Velvet CO'); entered.resolve(); await release.promise;
    options.onDelta('DE-7391'); options.onStatus(secret); return raw;
  };
  f.invoke(f.request()); await entered.promise;
  assert.equal(events.length, 0);
  deleteInFreshStore(store, f.bot.id); release.resolve(); await f.settle();
  const disk = store.load(), message = disk.bots[0].messages.find(row => row.id === 'msg_tool_run1');
  assert(message); assert.equal(message.text, TEXT); assert.equal(disk.bots[0].memory.profile, '');
  assert.equal(f.sent.at(-1)[0], 'llm:done'); assert.equal(f.sent.at(-1)[1].message.text, TEXT);
  assert.equal(f.finishes.at(-1).status, 'needs-review'); assert.equal(f.sent.at(-1)[1].completion.status, 'unconfirmed');
  assert(events.some(row => row.channel === 'llm:status' && row.status === TEXT));
  assert(!JSON.stringify({ events, disk, terminal: f.sent }).includes(secret));
  assert.equal(raw.text, secret, 'private native evidence remains unchanged');
});
