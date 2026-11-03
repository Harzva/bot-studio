'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createVoiceSpeechProvider } = require('../src/voice-speech-provider');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(t, { start } = {}) {
  const calls = [], streams = [];
  const runtime = Object.assign(new EventEmitter(), { phase: 'stopped', snapshot() { return { provider: 'mlx-local', phase: this.phase }; },
    async start() { calls.push('start'); if (start) await start(); this.phase = 'ready'; this.emit('changed'); },
    async close() { calls.push('close'); this.phase = 'stopped'; } });
  const stream = kind => (text, options) => {
    streams.push({ kind, text, options });
    return (async function* () { if (options.signal.aborted) throw Object.assign(Error(), { code: 'ABORT_ERR' }); yield Buffer.from([1, 0]); })();
  };
  const provider = createVoiceSpeechProvider({ createRuntime: input => { calls.push(input); return runtime; }, pcmStream: stream('pcm'), opusStream: stream('opus') });
  t.after(() => provider.close().catch(() => {})); return { provider, calls, streams, runtime };
}
test('one lazy local child and provider config, with independent per-operation voices and outputs', async t => {
  const f = fixture(t); assert.equal(f.calls.length, 0);
  assert.throws(() => f.provider.streamPcm('hello'), { code: 'VOICE_PROVIDER_NOT_READY' });
  await Promise.all([f.provider.start({ voice: 'Vivian' }), f.provider.start({ voice: 'Ryan' })]);
  assert.equal(f.calls.filter(x => x === 'start').length, 1);
  await assert.rejects(f.provider.start({ port: 18795 }), { code: 'VOICE_PROVIDER_CONFIG_CONFLICT' });
  const pcm = f.provider.streamPcm('hello', { voice: 'Ryan' });
  const opus = f.provider.streamOpus('hello', { voice: 'Vivian' });
  assert.equal(f.provider.snapshot().operations, 2);
  await pcm.next(); await opus.next(); await pcm.return(); await opus.return();
  assert.deepEqual(f.streams.map(s => [s.kind, s.options.voice, s.options.port]), [['pcm', 'Ryan', 18794], ['opus', 'Vivian', 18794]]);
  assert.equal(f.provider.snapshot().operations, 0);
  assert.equal(f.calls.includes('close'), false);
});
test('an endpoint abort only aborts its operation while app close joins every remaining iterator', async t => {
  const f = fixture(t); await f.provider.start();
  const phone = new AbortController(), physical = new AbortController();
  const a = f.provider.streamPcm('phone', { signal: phone.signal });
  const b = f.provider.streamOpus('physical', { signal: physical.signal });
  phone.abort();
  await assert.rejects(a.next(), { code: 'ABORT_ERR' });
  assert.equal(f.streams[1].options.signal.aborted, false);
  await b.next(); await f.provider.close();
  assert.equal(f.streams[1].options.signal.aborted, true);
  assert.equal(f.provider.snapshot().operations, 0);
  assert.equal(f.calls.filter(x => x === 'close').length, 1);
  await assert.rejects(f.provider.start(), { code: 'VOICE_PROVIDER_CLOSED' });
});
test('close fences and joins startup, terminates only its owned runtime and removes its listener', async t => {
  const gate = deferred(); const f = fixture(t, { start: () => gate.promise });
  const starting = f.provider.start(); await new Promise(r => setImmediate(r));
  const closing = f.provider.close(); let settled = false; closing.then(() => { settled = true; });
  await new Promise(r => setImmediate(r)); assert.equal(settled, false);
  assert(f.calls.includes('close')); gate.resolve();
  await assert.rejects(starting, { code: 'VOICE_PROVIDER_CLOSED' }); await closing;
  assert.equal(f.runtime.listenerCount('changed'), 0);
});
test('invalid configuration and failed owned runtime cleanup are surfaced', async t => {
  const f = fixture(t);
  await assert.rejects(f.provider.start({ port: 1 }), { code: 'VOICE_PROVIDER_CONFIG_INVALID' });
  await assert.rejects(f.provider.start({ provider: 'cloud' }), { code: 'VOICE_PROVIDER_CONFIG_INVALID' });
  await f.provider.start(); f.runtime.close = async () => { throw Object.assign(Error(), { code: 'OWNED_CLOSE_FAILED' }); };
  await assert.rejects(f.provider.close(), { code: 'OWNED_CLOSE_FAILED' });
});

test('partial consumer start reuses explicitly configured runtime binding and startup failure does not masquerade as cleanup failure', async t => {
  const f = fixture(t); await f.provider.start({ port: 18795 }); await f.provider.start({ voice: 'Ryan' });
  assert.equal(f.provider.snapshot().port, 18795); assert.equal(f.calls.filter(x => x === 'start').length, 1);
  const broken = fixture(t, { start: async () => { throw Object.assign(Error(), { code: 'LOCAL_TTS_MODEL_MISSING' }); } });
  await assert.rejects(broken.provider.start(), { code: 'LOCAL_TTS_MODEL_MISSING' });
  await broken.provider.close(); assert.equal(broken.calls.includes('close'), true);
});

test('hung owned runtime cleanup has a bounded unknown result, keeps admission fenced and never claims closed', async t => {
  const gate = deferred();
  const runtime = Object.assign(new EventEmitter(), { snapshot: () => ({ provider: 'mlx-local', phase: 'ready' }),
    start: async () => {}, close: () => gate.promise });
  const provider = createVoiceSpeechProvider({ createRuntime: () => runtime, cleanupTimeoutMs: 20 });
  await provider.start(); const closing = provider.close();
  assert.equal(provider.snapshot().cleanup, 'pending'); assert.equal(provider.snapshot().admissionClosed, true);
  await assert.rejects(closing, { code: 'VOICE_PROVIDER_CLEANUP_UNKNOWN' });
  assert.equal(provider.close(), closing); assert.equal(provider.snapshot().closed, false);
  assert.equal(provider.snapshot().cleanup, 'unknown'); assert.equal(provider.snapshot().phase, 'cleanup-unknown');
  await assert.rejects(provider.start(), { code: 'VOICE_PROVIDER_CLOSED' });
  gate.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(provider.snapshot().cleanup, 'unknown', 'a late child callback cannot overwrite the timeout receipt');
});
test('hung iterator return and warmup joins are also bounded and retain the unknown ownership evidence', async t => {
  const gate = deferred();
  const runtime = Object.assign(new EventEmitter(), { snapshot: () => ({ provider: 'mlx-local', phase: 'ready' }),
    start: async () => {}, close: async () => {} });
  const iterator = { next: async () => ({ done: false, value: Buffer.from([1, 0]) }), return: () => gate.promise };
  const provider = createVoiceSpeechProvider({ createRuntime: () => runtime, pcmStream: () => iterator, cleanupTimeoutMs: 20 });
  await provider.start(); provider.streamPcm('pending');
  await assert.rejects(provider.close(), { code: 'VOICE_PROVIDER_CLEANUP_UNKNOWN' });
  assert.equal(provider.snapshot().closed, false); assert.equal(provider.snapshot().operations, 1);
  gate.resolve({ done: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(provider.snapshot().cleanup, 'unknown'); assert.equal(provider.snapshot().operations, 0);
  const warming = deferred();
  const warmRuntime = Object.assign(new EventEmitter(), { snapshot: () => ({ provider: 'mlx-local', phase: 'warming' }), start: () => warming.promise, close: async () => {} });
  const warmProvider = createVoiceSpeechProvider({ createRuntime: () => warmRuntime, cleanupTimeoutMs: 20 });
  const start = warmProvider.start(); start.catch(() => {}); await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(warmProvider.close(), { code: 'VOICE_PROVIDER_CLEANUP_UNKNOWN' });
  assert.equal(warmProvider.snapshot().closed, false); warming.resolve();
  await assert.rejects(start, { code: 'VOICE_PROVIDER_CLOSED' });
});

test('close is cached before synchronous status and abort callbacks can reenter it', async t => {
  const f = fixture(t); await f.provider.start();
  let reentered;
  f.provider.on('changed', snapshot => { if (snapshot.cleanup === 'pending') reentered = f.provider.close(); });
  const closing = f.provider.close(); assert.equal(reentered, closing); await closing;
  assert.equal(f.calls.filter(value => value === 'close').length, 1);
  assert.equal(f.provider.snapshot().closed, true); assert.equal(f.provider.snapshot().cleanup, 'confirmed');
});
