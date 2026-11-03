'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../renderer/openbot-voice-display-control');
const Drafts = require('../renderer/openbot-composer-drafts');
class Target {
  constructor() { this.listeners = new Map(); }
  addEventListener(k, fn) { if (!this.listeners.has(k)) this.listeners.set(k, new Set()); this.listeners.get(k).add(fn); }
  removeEventListener(k, fn) { this.listeners.get(k)?.delete(fn); }
  fire(k) { for (const fn of this.listeners.get(k) || []) fn({ type: k }); }
}
const drain = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture({ enabled = false } = {}) {
  const doc = new Target(), win = new Target(), input = new Target(), calls = [], frames = [], clears = [], timers = new Map();
  let timerId = 0, focused = true, primary = { id: 'bot-A', name: '主 Bot' }, activeId = 'bot-A', receive;
  let status = { enabled, botId: enabled ? primary.id : null, mode: enabled ? 'usb-display' : 'off', preferredMode: enabled ? 'usb-display' : null };
  const key = id => JSON.stringify(['personal', id]);
  Object.assign(doc, { defaultView: win, activeElement: input, hidden: false, hasFocus: () => focused });
  Object.assign(input, { ownerDocument: doc, isConnected: true, value: '保留旧稿' });
  const drafts = Drafts.create(input, { defer: fn => { timers.set(++timerId, fn); return timerId; } });
  drafts.bind(key(primary.id), true);
  const bridge = {
    hardwareVoiceDisplayStatus: async () => status,
    hardwareVoiceDisplaySetEnabled: async value => { calls.push(value); status = { enabled: value, botId: value ? primary.id : null, mode: value ? 'usb-display' : 'off', preferredMode: value ? 'usb-display' : 'off' }; return { ...status, bindingId: value ? 'binding-A' : null }; },
    hardwareVoiceDisplayPublish: async value => { frames.push(value); return { accepted: true }; },
    hardwareVoiceDisplayClear: async value => { clears.push(value); return { accepted: true }; },
    hardwareVoiceUsePttMode: async () => { calls.push('ptt'); status = { enabled: false, mode: 'ptt', preferredMode: 'ptt' }; return status; },
    onHardwareVoiceDisplayChanged: fn => { receive = fn; return () => { receive = null; }; }
  };
  const control = create({ bridge, input, getPrimary: () => primary,
    getContext: () => { const m = drafts.inspect(key(primary.id)); return m && { ...m, primaryBotId: primary.id, botId: activeId, composerKey: key(primary.id), visible: true }; },
    composerOptions: { setTimer: fn => { timers.set(++timerId, fn); return timerId; }, cancelTimer: id => timers.delete(id) } });
  return { bridge, input, doc, win, calls, frames, clears, control,
    type(text) { input.value = text; input.fire('input'); },
    tick() { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
    focus(value) { focused = value; if (value) win.fire('focus'); else win.fire('blur'); },
    host(value) { receive?.(value); },
    primary(id) { primary = { id, name: id }; activeId = id; drafts.bind(key(id), true); control.sync(); },
    select(id) { activeId = id; drafts.bind(key(id), true); control.sync(); }
  };
}
test('explicit enable attaches fixed capability; initial draft is not published or mutated', async () => {
  const f = fixture(); await drain(); await f.control.setEnabled(true); f.tick();
  assert.equal(f.frames.length, 0); assert.equal(f.control.snapshot().attached, true);
  const value = f.input.value; f.type('语音输入后的文字'); f.tick(); await drain();
  assert.equal(f.frames[0].bindingId, 'binding-A'); assert.equal(f.frames[0].botId, 'bot-A');
  assert.equal(f.input.value, '语音输入后的文字'); assert.ok(!('bindingId' in f.control.snapshot()));
  assert.equal(value, ''); // The pre-existing draft manager owns initial binding.
});
test('persisted host opt-in attaches only after focus and never publishes an old draft', async () => {
  const f = fixture({ enabled: true }); f.focus(false); await drain();
  assert.deepEqual(f.calls, []); assert.equal(f.control.snapshot().attached, false);
  f.focus(true); await drain(); f.tick(); assert.deepEqual(f.calls, [true]); assert.equal(f.frames.length, 0);
});
test('newer disable wins a late enable, and revocation completes before subsequent enable', async () => {
  const f = fixture(); await drain(); const pending = deferred(); let first = true;
  const original = f.bridge.hardwareVoiceDisplaySetEnabled;
  f.bridge.hardwareVoiceDisplaySetEnabled = value => { if (value && first) { first = false; f.calls.push(true); return pending.promise; } return original(value); };
  const a = f.control.setEnabled(true); await drain(); const b = f.control.setEnabled(false); const c = f.control.setEnabled(true);
  pending.resolve({ enabled: true, botId: 'bot-A', bindingId: 'stale' });
  await Promise.all([a, b, c]); assert.deepEqual(f.calls, [true, false, true]);
  f.type('新输入'); f.tick(); assert.equal(f.frames[0].bindingId, 'binding-A');
});
test('primary change during pending enable revokes late result and requires another explicit enable', async () => {
  const f = fixture(); await drain(); const pending = deferred(); const original = f.bridge.hardwareVoiceDisplaySetEnabled;
  f.bridge.hardwareVoiceDisplaySetEnabled = value => value ? pending.promise : original(value);
  const job = f.control.setEnabled(true); await drain(); f.primary('bot-B');
  pending.resolve({ enabled: true, botId: 'bot-A', bindingId: 'old' }); await job;
  f.type('不能转发'); f.tick(); f.focus(true); await drain();
  assert.equal(f.frames.length, 0); assert.deepEqual(f.calls, [false]); assert.equal(f.control.snapshot().attached, false);
});
test('switching away and back clears pending text without taking or sending drafts', async () => {
  const f = fixture(); await drain(); await f.control.setEnabled(true);
  f.type('不要延迟发送'); f.select('bot-B'); f.select('bot-A'); f.tick();
  assert.equal(f.frames.length, 0); assert.ok(f.clears.length);
  f.type('新的'); f.tick(); assert.equal(f.frames.length, 1);
});
test('host revocation and pagehide revoke input listeners; status events cannot invent a binding', async () => {
  const f = fixture(); await drain(); await f.control.setEnabled(true);
  f.host({ enabled: false, code: 'DISABLED' }); f.type('关闭后'); f.tick(); assert.equal(f.frames.length, 0);
  f.host({ enabled: true, botId: 'bot-A' }); f.tick(); assert.equal(f.control.snapshot().attached, false);
  f.win.fire('pagehide'); f.type('离开后'); f.tick(); assert.equal(f.frames.length, 0);
});
test('explicit Wi-Fi mode switch releases display binding without microphone or chat APIs', async () => {
  const f = fixture(); await drain(); await f.control.setEnabled(true); await f.control.usePttMode();
  assert.deepEqual(f.calls, [true, 'ptt']); assert.equal(f.control.snapshot().attached, false);
  f.type('not mirrored'); f.tick(); assert.equal(f.frames.length, 0);
});
