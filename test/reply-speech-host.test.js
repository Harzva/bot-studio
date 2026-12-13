'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ReplySpeech } = require('../src/reply-speech');
const { ReplySpeechHost } = require('../src/reply-speech-host');

const turn = () => new Promise(resolve => setImmediate(resolve));
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function fixture() {
  let state = { view: 'chat', botMode: 'all', activeId: 'a', bots: [
    { id: 'a', messages: [{ id: 'm1', role: 'bot', text: '已保存的中文回复。' }] },
    { id: 'b', messages: [{ id: 'm2', role: 'bot', text: '另一个BOT回复。' }] },
  ] };
  const children = [], changes = [];
  const speech = new ReplySpeech({ platform: 'darwin', stopTimeoutMs: 5, forceExitTimeoutMs: 30,
    spawn: () => {
      const child = new EventEmitter(); child.stdin = new EventEmitter(); child.signals = [];
      child.stdin.end = text => { child.text = text; };
      child.kill = signal => { child.signals.push(signal); return true; };
      children.push(child); return child;
    } });
  let allowed = true;
  const host = new ReplySpeechHost({ getState: () => state, canSpeak: () => allowed, speech });
  host.on('change', status => changes.push(status));
  const select = (botId = 'a', index = 0) => {
    const message = state.bots.find(b => b.id === botId).messages[index];
    return { botId, index, messageId: String(message.id || ''), expectedText: message.text };
  };
  return { host, speech, children, changes, select, get state() { return state; },
    setState: value => { state = value; }, allow: value => { allowed = value; } };
}
async function start(f, selection = f.select()) {
  const pending = f.host.speak(selection); await turn();
  f.children.at(-1).emit('spawn'); assert.equal((await pending).ok, true);
  return f.children.at(-1);
}

test('host resolves persisted current BOT text and emits only status with revision', async () => {
  const f = fixture(); const child = await start(f);
  assert.equal(child.text, f.state.bots[0].messages[0].text);
  assert.equal(f.host.status().status.messageKey, 'a:0:m1');
  assert.equal(f.host.status().status.revision, 2);
  assert.equal(JSON.stringify(f.changes).includes(child.text), false);
  child.emit('close', 0, null); await f.host.dispose();
});

test('untrusted selections reject arbitrary text, stale indices, identities, types and extra keys', async () => {
  const f = fixture(), good = f.select();
  for (const input of [null, [], { ...good, text: 'arbitrary' }, { ...good, botId: 'b' },
    { ...good, index: -1 }, { ...good, index: 0.5 }, { ...good, index: 9 },
    { ...good, messageId: 'foreign' }, { ...good, expectedText: 'arbitrary' },
    { ...good, expectedText: null }, { ...good, expectedText: 'x'.repeat(20001) }]) {
    const result = await f.host.speak(input);
    assert.equal(result.ok, false); assert.match(result.code, /^speech-[a-z-]+$/);
    assert.equal(JSON.stringify(result).includes('arbitrary'), false);
  }
  assert.equal(f.children.length, 0); await f.host.dispose();
});

test('only final bot replies are readable; exact task/error/tool record kinds are excluded', async () => {
  const f = fixture(), original = f.state.bots[0].messages[0];
  for (const patch of [{ role: 'user' }, { error: true }, { streaming: true }, { stopped: true },
    { kind: 'task' }, { kind: 'error' }, { kind: 'tool' }, { text: '' }, { text: '  ' }, { text: 42 }]) {
    f.state.bots[0].messages[0] = { ...original, ...patch };
    const selection = { ...f.select(), expectedText: typeof patch.text === 'number' ? '42' : f.select().expectedText };
    const result = await f.host.speak(selection);
    assert.equal(result.ok, false, JSON.stringify(patch));
  }
  assert.equal(f.children.length, 0); await f.host.dispose();
});

test('saved final tool-run and task-result BOT reply text remains readable', async () => {
  for (const kind of ['tool-run', 'task-result']) {
    const f = fixture(); f.state.bots[0].messages[0].kind = kind;
    const child = await start(f);
    assert.equal(child.text, f.state.bots[0].messages[0].text);
    child.emit('close', 0, null); await f.host.dispose();
  }
});

test('navigation, BOT removal, message rewrite/reorder and availability revoke physical playback', async () => {
  const changes = [state => { state.activeId = 'b'; }, state => { state.view = 'board'; },
    state => { state.botMode = 'space'; }, state => { state.bots.splice(0, 1); },
    state => { state.bots[0].messages[0].text = '已修改'; },
    state => { state.bots[0].messages.unshift({ id: 'new', role: 'bot', text: '新位置' }); },
    (state, f) => { f.allow(false); }, state => { state.bots[0].messages[0].streaming = true; }];
  for (const change of changes) {
    const f = fixture(), child = await start(f);
    change(f.state, f);
    const sync = f.host.syncContext();
    assert.equal(f.host.status().status.state, 'stopping');
    assert.deepEqual(child.signals, ['SIGTERM']);
    child.emit('close', null, 'SIGTERM'); assert.equal((await sync).ok, true);
    await f.host.dispose();
  }
});

test('same-text identity replacement still invalidates and id-less stored messages are accepted', async () => {
  const f = fixture(); delete f.state.bots[0].messages[0].id;
  assert.equal(f.select().messageId, '');
  const child = await start(f); f.state.bots[0].messages[0].id = 'new-identity';
  const sync = f.host.syncContext(); assert.equal(f.speech.getStatus().state, 'stopping');
  child.emit('close', 0, null); await sync; await f.host.dispose();
});

test('context changes cancel a replacement waiting for the old process close', async () => {
  const f = fixture(), first = await start(f);
  const replacement = f.host.speak(f.select()); await turn();
  f.setState({ ...f.state, view: 'space' });
  const sync = f.host.syncContext(); first.emit('close', null, 'SIGTERM');
  assert.equal((await replacement).code, 'speech-cancelled');
  await sync; assert.equal(f.children.length, 1); await f.host.dispose();
});

test('context changes during startup reject late spawn and stop cannot be blocked by context', async () => {
  const f = fixture(); const pending = f.host.speak(f.select()); await turn();
  f.state.activeId = 'b'; f.allow(false);
  const stop = f.host.stop(); f.children[0].emit('spawn');
  assert.equal(f.children[0].text, undefined);
  f.children[0].emit('close', null, 'SIGTERM');
  assert.equal((await pending).code, 'speech-cancelled'); assert.equal((await stop).ok, true);
  assert.equal((await f.host.speak(f.select('b'))).code, 'speech-context-unavailable');
  await f.host.dispose();
});

test('host propagates bounded synthesis failures and dispose awaits the real child', async () => {
  const f = fixture(); const pending = f.host.speak(f.select()); await turn();
  f.children[0].emit('error', new Error('DO-NOT-EXPOSE'));
  f.children[0].emit('close', -2, null);
  const result = await pending;
  assert.equal(result.code, 'speech-spawn-failed'); assert.equal(JSON.stringify(result).includes('DO-NOT'), false);
  const child = await start(f);
  let finished = false; const disposed = f.host.dispose().then(() => { finished = true; });
  await turn(); assert.equal(finished, false);
  assert.equal((await f.host.speak(f.select())).code, 'speech-disposed');
  child.emit('close', null, 'SIGTERM'); await disposed; assert.equal(finished, true);
});

test('stop timeout stays stopping with a public retryable code, and retry kills only the owned child', async () => {
  const f = fixture(), child = await start(f);
  const result = await f.host.stop();
  assert.equal(result.ok, false); assert.equal(result.code, 'speech-stop-timeout');
  assert.equal(result.status.state, 'stopping'); assert.equal(result.status.errorCode, 'speech-stop-timeout');
  assert.equal(f.changes.at(-1).errorCode, 'speech-stop-timeout');
  const retry = f.host.stop();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL', 'SIGKILL']);
  assert.equal(f.speech.getStatus().state, 'stopping');
  child.emit('close', null, 'SIGKILL'); assert.equal((await retry).status.state, 'idle');
  assert.equal(f.children.length, 1); await f.host.dispose();
});

function block(start, end) {
  const a = main.indexOf(start), b = main.indexOf(end, a);
  assert(a >= 0 && b > a); return main.slice(a, b);
}
function ipcFixture() {
  const f = fixture(), handlers = new Map(), events = [];
  const sender = new EventEmitter();
  Object.assign(sender, { mainFrame: {}, isDestroyed: () => false });
  const win = new EventEmitter(); Object.assign(win, { webContents: sender, isDestroyed: () => false,
    isVisible: () => true, isMinimized: () => false });
  const sandbox = { ReplySpeechHost: class extends ReplySpeechHost {
    constructor(options) { super({ ...options, speech: f.speech }); }
  }, currentState: f.state, win, executionClosing: false, profileWriteBlocked: false, unifiedProfileShutdownFence: false,
  sendWorkbench: (channel, status) => events.push({ channel, status }),
  OWNER_SETTING_CHANNELS: new Set(), ownerSettingHandlers: new Map(), inFlightWorkbenchIpc: new Set(),
  ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
  assertExecutionOpen: () => { throw new Error('CLOSING_OR_RECOVERY'); } };
  vm.createContext(sandbox);
  const helper = block('let replySpeechHost;', 'let appObservation;');
  const registration = block('function registerIpc() {', "  for (const operation of ['status', 'save', 'probe'");
  const channels = block("  handle('reply-speech:status'", "\n\n  handle('bot-dashboard:snapshot'");
  vm.runInContext(helper + registration + channels + '\n}\nregisterIpc();', sandbox);
  return { ...f, sandbox, win, sender, handlers, events, event: { sender, senderFrame: sender.mainFrame } };
}

test('real main IPC guard trusts only workbench main frame and preserves global stop during recovery/shutdown', async () => {
  const f = ipcFixture();
  for (const channel of ['reply-speech:status', 'reply-speech:speak', 'reply-speech:stop']) {
    assert.throws(() => f.handlers.get(channel)({ sender: {}, senderFrame: {} }), /拒绝/);
    assert.throws(() => f.handlers.get(channel)({ sender: f.sender, senderFrame: {} }), /拒绝/);
  }
  const pending = f.handlers.get('reply-speech:speak')(f.event, f.select()); await turn();
  const child = f.children[0]; child.emit('spawn'); assert.equal((await pending).ok, true);
  assert(f.events.every(item => item.channel === 'reply-speech:changed'));
  f.sandbox.executionClosing = true; f.sandbox.profileWriteBlocked = true; f.sandbox.unifiedProfileShutdownFence = true;
  const stopped = f.handlers.get('reply-speech:stop')(f.event);
  child.emit('close', null, 'SIGTERM'); assert.equal((await stopped).ok, true);
  assert.throws(() => f.handlers.get('reply-speech:speak')(f.event, f.select()), /CLOSING_OR_RECOVERY/);
  await f.host.dispose();
});

test('real native-window hooks stop active playback and invalidate late startup for all loss events', async () => {
  for (const event of ['hide', 'minimize', 'close', 'did-start-loading', 'render-process-gone', 'destroyed']) {
    const f = ipcFixture();
    vm.runInContext(block("  for (const event of ['hide', 'minimize', 'close'])", '  win.loadFile('), f.sandbox);
    const pending = f.handlers.get('reply-speech:speak')(f.event, f.select()); await turn();
    (['hide', 'minimize', 'close'].includes(event) ? f.win : f.sender).emit(event);
    const child = f.children[0]; child.emit('spawn'); assert.equal(child.text, undefined, event);
    assert.equal(f.speech.getStatus().state, 'stopping');
    child.emit('close', null, 'SIGTERM'); assert.equal((await pending).code, 'speech-cancelled');
    await f.host.dispose();
  }
});

test('real preload exposes only bounded speech methods and detachable raw-status subscription', async () => {
  const ipc = new EventEmitter(), calls = []; let bridge;
  ipc.invoke = (...args) => { calls.push(args); return Promise.resolve({ ok: true }); };
  const sandbox = { require: id => {
    assert.equal(id, 'electron'); return { ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (name, value) => {
      assert.equal(name, 'grokbot'); bridge = value;
    } } };
  }, process: { platform: 'darwin', argv: [] } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), sandbox);
  await bridge.replySpeechStatus(); await bridge.speakReply({ botId: 'a' }); await bridge.stopReplySpeech();
  assert.deepEqual(calls.map(item => item[0]), ['reply-speech:status', 'reply-speech:speak', 'reply-speech:stop']);
  let status; const detach = bridge.onReplySpeechChanged(value => { status = value; });
  const sample = { state: 'speaking', revision: 1 }; ipc.emit('reply-speech:changed', {}, sample);
  assert.equal(status, sample); detach(); assert.equal(ipc.listenerCount('reply-speech:changed'), 0);
});

test('main committed-state replacement and shutdown preserve authoritative speech invalidation', () => {
  assert.match(block('function replaceCurrentState(next)', 'function saveRendererState(incoming)'), /currentState = next;\s+syncReplySpeechContext\(\)/);
  assert.match(main, /currentState = nextState;\s+syncReplySpeechContext\(\)/);
  assert.match(main, /currentState = st;\s+syncReplySpeechContext\(\)/);
  assert.match(block("app.on('before-quit'", "app.on('window-all-closed'"), /const replySpeechCleanup = replySpeechHost\?\.dispose\(\)/);
  assert.match(main, /const cleanup = \[replySpeechCleanup,/);
});
