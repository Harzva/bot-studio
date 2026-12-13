'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HardwareDisplay } = require('../src/hardware-display');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 100; i++) { if (fn()) return; await delay(2); } throw new Error('fixture timed out'); }
function fixture(t, renderAsset = async () => Buffer.from('fixture GIF'), options = {}) {
  const gateway = new EventEmitter(), calls = [], assets = new Set();
  let view = { enabled: true, bot: { id: 'bot-a', name: '小辉', avatar: 'orbit' } }, status = { state: 'empty', active: null };
  const names = ['set_companion', 'get_companion', 'clear_companion'].map(name => ({ name: 'self.openbot.' + name }));
  gateway.getToolSchemas = () => names;
  gateway.registerAsset = () => { const url = 'http://fixture/' + Math.random(); assets.add(url); return url; };
  gateway.revokeAsset = url => assets.delete(url);
  gateway.call = async (id, name, args) => {
    calls.push({ id, name, args });
    if (name.endsWith('get_companion')) return { content: [{ type: 'text', text: JSON.stringify(status) }] };
    if (name.endsWith('clear_companion')) status = { state: 'empty', active: null };
    return { content: [{ type: 'text', text: JSON.stringify({ accepted: true }) }] };
  };
  const display = new HardwareDisplay({ gateway, getCompanion: () => view, renderAsset, pollMs: 2, timeoutMs: 150, ...options });
  t.after(() => display.close());
  const connect = (sessionId = 's1') => gateway.emit('state', { deviceId: 'device', sessionId, generation: 1, state: 'listening', ready: true });
  return { display, gateway, calls, assets, connect, names,
    setView(value) { view = value; display.refresh(); },
    accept(args) { status = { state: 'ready', active: { bot_id: args.bot_id, revision: args.revision, sha256: args.sha256 } }; },
    setStatus(value) { status = value; },
    setCalls: () => calls.filter(call => call.name.endsWith('set_companion')) };
}
test('download acceptance is not reported as synced until exact device identity/hash readback', async t => {
  const f = fixture(t); f.connect(); await until(() => f.setCalls().length === 1);
  assert.equal(f.display.snapshot().status, 'downloading');
  const args = f.setCalls()[0].args;
  f.accept({ ...args, bot_id: 'different-bot' }); await delay(10);
  assert.notEqual(f.display.snapshot().status, 'synced');
  f.accept(args); await until(() => f.display.snapshot().status === 'synced');
  assert.equal(f.display.snapshot().active.botId, 'bot-a'); assert.equal(f.assets.size, 0);
  f.display.refresh(); await delay(5); assert.equal(f.setCalls().length, 1);
});
test('Bot switch discards a late render before publishing its asset', async t => {
  const pending = [];
  const f = fixture(t, options => new Promise(resolve => pending.push({ options, resolve })));
  f.connect(); await until(() => pending.length === 1);
  f.setView({ enabled: true, bot: { id: 'bot-b', name: '另一个', avatar: 'sprout' } });
  await until(() => pending.length === 2);
  pending[0].resolve(Buffer.from('old')); await delay(5); assert.equal(f.setCalls().length, 0);
  pending[1].resolve(Buffer.from('new')); await until(() => f.setCalls().length === 1);
  assert.equal(f.setCalls()[0].args.bot_id, 'bot-b'); f.accept(f.setCalls()[0].args);
  await until(() => f.display.snapshot().status === 'synced');
});
test('disabling the desktop pet clears hardware only after confirmed empty state', async t => {
  const f = fixture(t); f.setView({ enabled: false, bot: null }); f.connect();
  await until(() => f.display.snapshot().status === 'disabled');
  assert.equal(f.setCalls().length, 0); assert(f.calls.some(c => c.name.endsWith('clear_companion')));
});
test('stock firmware stays explicitly unsupported without preview fallback', async t => {
  const f = fixture(t); f.names.length = 0; f.connect();
  assert.equal(f.display.snapshot().status, 'needs-firmware'); assert.equal(f.calls.length, 0);
});
test('live firmware metadata is whitelisted and removed on disconnect', async t => {
  const f = fixture(t); f.connect(); await until(() => f.setCalls().length === 1);
  const args = f.setCalls()[0].args;
  f.setStatus({ state: 'ready', active: { bot_id: args.bot_id, revision: args.revision, sha256: args.sha256 },
    firmware: { protocol_version: 1, chip: 'esp32s3', board: 'zhengchen-minicam-wifi', project_version: '2.2.6',
      app_elf_sha256: 'a'.repeat(64), token: 'must-not-escape' } });
  await until(() => f.display.snapshot().status === 'synced');
  assert.deepEqual(f.display.snapshot().firmware, { protocolVersion: 1, chip: 'esp32s3', board: 'zhengchen-minicam-wifi',
    version: '2.2.6', elfSha256: 'a'.repeat(64) });
  f.gateway.emit('state', { deviceId: 'device', sessionId: 's1', state: 'disconnected' });
  assert.equal(f.display.snapshot().firmware, null);
});
test('desktop disable mutes supported firmware and waits for mute readback while retaining control', async t => {
  const f = fixture(t);
  f.names.push({ name: 'self.openbot.set_audio_enabled' });
  f.setView({ enabled: false, bot: null }); f.connect();
  await until(() => f.calls.some(c => c.name.endsWith('clear_companion')));
  assert.deepEqual(f.calls[0].args, { enabled: false });
  await delay(10); assert.notEqual(f.display.snapshot().status, 'disabled');
  f.setStatus({ state: 'empty', active: null, audio_enabled: false });
  await until(() => f.display.snapshot().status === 'disabled');
  f.setView({ enabled: true, bot: { id: 'bot-b', name: '小辉', avatar: 'orbit' } });
  await until(() => f.setCalls().length === 1);
  assert(f.calls.some(c => c.name.endsWith('set_audio_enabled') && c.args.enabled === true));
  const args = f.setCalls()[0].args;
  f.setStatus({ state: 'ready', active: { bot_id: args.bot_id, revision: args.revision, sha256: args.sha256 }, audio_enabled: true });
  await until(() => f.display.snapshot().status === 'synced');
});
test('disconnect cancels rendering and reconnect resynchronizes the same Bot', async t => {
  const pending = [];
  const f = fixture(t, options => new Promise(resolve => pending.push({ options, resolve })));
  f.connect(); f.gateway.emit('state', { deviceId: 'device', sessionId: 's1', state: 'disconnected' });
  assert.equal(pending[0].options.signal.aborted, true); pending[0].resolve(Buffer.from('old')); await delay(5);
  assert.equal(f.setCalls().length, 0); f.connect('s2'); pending[1].resolve(Buffer.from('new'));
  await until(() => f.setCalls().length === 1); f.accept(f.setCalls()[0].args);
  await until(() => f.display.snapshot().status === 'synced');
});
test('mirror-only host keeps device audio disabled while a companion image is enabled', async t => {
  const f = fixture(t, undefined, { audioEnabled: false });
  f.names.push({ name: 'self.openbot.set_audio_enabled' });
  f.connect();
  await until(() => f.setCalls().length === 1);
  assert.deepEqual(f.calls[0].args, { enabled: false });
  const args = f.setCalls()[0].args;
  f.setStatus({ state: 'ready', active: { bot_id: args.bot_id, revision: args.revision, sha256: args.sha256 }, audio_enabled: false });
  await until(() => f.display.snapshot().status === 'synced');
  assert(!f.calls.some(call => call.name.endsWith('set_audio_enabled') && call.args.enabled));
});
test('hardware display synchronizes multi-pet count matching desktop pets', async t => {
  let renderedDesired = null;
  const f = fixture(t, async options => {
    renderedDesired = options;
    return Buffer.from('multi-pet GIF');
  });
  f.setView({
    enabled: true,
    bot: { id: 'bot-1', name: 'Clawd', avatar: 'pal-clawd' },
    pets: [
      { slot: 'primary', bot: { id: 'bot-1', name: 'Clawd', avatar: 'pal-clawd' }, presence: { status: 'idle' } },
      { slot: 'secondary', bot: { id: 'bot-2', name: 'Whale', avatar: 'pal-deepseek-whale' }, presence: { status: 'idle' } },
      { slot: 'slot-2', bot: { id: 'bot-3', name: 'Spark', avatar: 'pal-openai-spark' }, presence: { status: 'working' } },
      { slot: 'slot-3', bot: { id: 'bot-4', name: 'Saturn', avatar: 'pal-grok-saturn' }, presence: { status: 'idle' } }
    ]
  });
  f.connect();
  await until(() => f.setCalls().length === 1);
  assert.equal(renderedDesired.pets.length, 4);
  assert.equal(renderedDesired.pets[0].avatar, 'pal-clawd');
  assert.equal(renderedDesired.pets[1].avatar, 'pal-deepseek-whale');
  assert.equal(renderedDesired.pets[2].avatar, 'pal-openai-spark');
  assert.equal(renderedDesired.pets[3].avatar, 'pal-grok-saturn');
  const args = f.setCalls()[0].args;
  f.accept(args);
  await until(() => f.display.snapshot().status === 'synced');
  assert.equal(f.display.snapshot().active.botId, 'bot-1');
});
