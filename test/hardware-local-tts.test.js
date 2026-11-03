'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { streamLocalTts, MODEL, DEFAULT_PORT } = require('../src/hardware-local-tts');
const { encodePcm } = require('../src/hardware-audio');

const turn = () => new Promise(resolve => setImmediate(resolve));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const audio = (bytes = Buffer.alloc(2880), headers = {}) => new Response(bytes, { headers: { 'Content-Type': 'audio/pcm', ...headers } });
async function packets(stream) { const result = []; for await (const packet of stream) result.push(packet); return result; }

test('fixed loopback API body, safe defaults and exact whole-frame/tail Opus encoding', async t => {
  const source = Buffer.alloc(5762);
  for (let i = 0; i < source.length; i += 2) source.writeInt16LE(Math.round(Math.sin(i / 20) * 9000), i);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    calls++; assert.equal(url, `http://127.0.0.1:${DEFAULT_PORT}/v1/audio/speech`);
    assert.equal(request.redirect, 'manual'); assert.equal(request.method, 'POST');
    assert.deepEqual(JSON.parse(request.body), { model: MODEL, input: '你好', voice: 'Vivian', lang_code: 'Chinese',
      response_format: 'pcm', stream: true, streaming_interval: 0.32, max_tokens: 1024 });
    assert.equal(request.headers.Authorization, undefined);
    return audio(source);
  });
  const actual = await packets(streamLocalTts(' 你好 '));
  const expected = await encodePcm(source, 24000, 60);
  assert.deepEqual(actual, expected.packets); assert.equal(actual.length, 3); assert.equal(calls, 1);
});

test('odd transport chunks yield first full frame before EOF, preserving samples and one first-audio metric', async t => {
  let controller, signal, ended = false; const metrics = [];
  const source = Buffer.alloc(2882);
  for (let i = 0; i < source.length; i += 2) source.writeInt16LE(Math.round(Math.sin(i / 23) * 8000), i);
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'http://127.0.0.1:18793/v1/audio/speech');
    assert.equal(JSON.parse(request.body).voice, 'Ryan'); signal = request.signal;
    return new Response(new ReadableStream({ start(value) { controller = value; } }), { headers: { 'Content-Type': 'audio/pcm' } });
  });
  const stream = streamLocalTts('测试', { port: 18793, voice: 'Ryan', onFirstAudio: data => metrics.push(data) });
  let emitted = false; const pending = stream.next().then(value => { emitted = true; return value; });
  await turn(); controller.enqueue(source.subarray(0, 1)); controller.enqueue(source.subarray(1, 1001));
  controller.enqueue(source.subarray(1001, 2879)); await turn(); assert.equal(emitted, false);
  controller.enqueue(source.subarray(2879, 2881));
  const first = await pending;
  assert.equal(first.done, false); assert.equal(ended, false); assert.equal(signal.aborted, false);
  assert.equal(metrics.length, 1); assert.equal(metrics[0].packetsProduced, 1);
  assert.equal(metrics[0].sampleRate, 24000); assert.equal(metrics[0].frameDurationMs, 60);
  assert.ok(metrics[0].elapsedMs >= 0); assert.equal(JSON.stringify(metrics).includes('测试'), false);
  controller.enqueue(source.subarray(2881)); controller.close(); ended = true;
  const second = await stream.next(); assert.equal((await stream.next()).done, true);
  assert.deepEqual([first.value, second.value], (await encodePcm(source, 24000, 60)).packets);
  assert.equal(metrics.length, 1);
});

test('consumer return aborts a pending slow read, cancels the reader and releases concurrency', async t => {
  let signal, cancelled = 0;
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    signal = request.signal;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'Content-Type': 'audio/pcm' } });
  });
  const stream = streamLocalTts('测试');
  const pending = assert.rejects(stream.next(), { code: 'ABORT_ERR' });
  await turn(); const returned = stream.return(); await pending;
  assert.equal((await returned).done, true); assert.equal(signal.aborted, true); assert.equal(cancelled, 1);
  assert.equal((await stream.next()).done, true);
  t.mock.method(globalThis, 'fetch', async () => audio());
  assert.equal((await packets(streamLocalTts('下一句'))).length, 1);
});

test('break cancels generation and return before first next does not fetch', async t => {
  let calls = 0, cancelled = 0, signal;
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    calls++; signal = request.signal;
    return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.alloc(2880)); }, cancel() { cancelled++; } }),
      { headers: { 'Content-Type': 'audio/pcm' } });
  });
  const unopened = streamLocalTts('未开始'); await unopened.return(); assert.equal(calls, 0);
  for await (const packet of streamLocalTts('测试')) { assert.ok(Buffer.isBuffer(packet)); break; }
  assert.equal(calls, 1); assert.equal(cancelled, 1); assert.equal(signal.aborted, true);
});

test('timeout while paused frees the single local inference slot and rejects resumed consumption', async t => {
  let cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.alloc(2880)); }, cancel() { cancelled++; },
  }), { headers: { 'Content-Type': 'audio/pcm' } }));
  const paused = streamLocalTts('测试', { timeoutMs: 50 }); await paused.next();
  await assert.rejects(streamLocalTts('并发').next(), { code: 'LOCAL_TTS_BUSY' });
  await pause(75); assert.equal(cancelled, 1);
  t.mock.method(globalThis, 'fetch', async () => audio());
  assert.equal((await packets(streamLocalTts('恢复'))).length, 1);
  await assert.rejects(paused.next(), { code: 'LOCAL_TTS_TIMEOUT' });
});

test('abort during first callback never yields a late packet; callback failures stay private', async t => {
  t.mock.method(globalThis, 'fetch', async () => audio());
  const abort = new AbortController(); let count = 0;
  await assert.rejects(streamLocalTts('测试', { signal: abort.signal,
    onFirstAudio() { count++; abort.abort(); } }).next(), { code: 'ABORT_ERR' });
  assert.equal(count, 1);
  assert.equal((await packets(streamLocalTts('测试', { onFirstAudio: async () => { throw Error('private callback detail'); } }))).length, 1);
  const before = new AbortController(); before.abort();
  await assert.rejects(streamLocalTts('测试', { signal: before.signal }).next(), { code: 'ABORT_ERR' });
});

test('rejects untrusted options without making a request', async t => {
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; return audio(); });
  for (const port of [0, 1023, 65536, '18794', 18794.5, NaN]) {
    await assert.rejects(streamLocalTts('测试', { port }).next(), { code: 'LOCAL_TTS_PORT_INVALID' });
  }
  for (const voice of ['vivian', 'Other', '', '../Ryan']) {
    await assert.rejects(streamLocalTts('测试', { voice }).next(), { code: 'LOCAL_TTS_VOICE_INVALID' });
  }
  for (const text of ['', ' ', '啊'.repeat(601), '\u0000', '[[hidden]]']) {
    await assert.rejects(streamLocalTts(text).next(), { code: 'LOCAL_TTS_TEXT_INVALID' });
  }
  for (const opts of [{ timeoutMs: 0 }, { timeoutMs: 60001 }, { signal: {} }, { onFirstAudio: true }]) {
    await assert.rejects(streamLocalTts('测试', opts).next(), { code: 'LOCAL_TTS_OPTIONS_INVALID' });
  }
  assert.equal(calls, 0);
});

test('HTTP, redirect and transport failures expose only sanitized codes and release slots', async t => {
  let cancelled = 0;
  for (const status of [302, 401, 500]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ cancel() { cancelled++; } }),
      { status, headers: { Location: 'http://private.invalid/secret' } }));
    await assert.rejects(streamLocalTts('测试').next(), error => {
      assert.equal(error.httpStatus, status);
      assert.equal(error.code, status === 302 ? 'LOCAL_TTS_REDIRECT_REJECTED' : 'LOCAL_TTS_HTTP_ERROR');
      assert.equal(error.message.includes('private'), false); return true;
    });
  }
  assert.equal(cancelled, 3);
  t.mock.method(globalThis, 'fetch', async () => { throw Error('private transport details'); });
  await assert.rejects(streamLocalTts('测试').next(), { code: 'LOCAL_TTS_FAILED', message: 'LOCAL_TTS_FAILED' });
  t.mock.method(globalThis, 'fetch', async () => audio());
  assert.equal((await packets(streamLocalTts('恢复'))).length, 1);
});

test('rejects wrong media, WAV, empty/odd/truncated PCM and bounded response lengths', async t => {
  const cases = [
    [() => audio(Buffer.alloc(12), { 'Content-Type': 'audio/wav' }), 'LOCAL_TTS_RESPONSE_TYPE'],
    [() => audio(Buffer.alloc(12), { 'Content-Type': 'application/json' }), 'LOCAL_TTS_RESPONSE_TYPE'],
    [() => audio(Buffer.alloc(12), { 'Content-Type': 'audio/pcm; rate=16000' }), 'LOCAL_TTS_RESPONSE_TYPE'],
    [() => audio(Buffer.alloc(12), { 'Content-Type': 'audio/pcm; channels=2' }), 'LOCAL_TTS_RESPONSE_TYPE'],
    [() => audio(Buffer.from('RIFF1234WAVEabcdef')), 'LOCAL_TTS_PCM_INVALID'],
    [() => audio(Buffer.from('{"error":"secret"}')), 'LOCAL_TTS_PCM_INVALID'],
    [() => audio(Buffer.alloc(0)), 'LOCAL_TTS_AUDIO_EMPTY'],
    [() => audio(Buffer.alloc(3)), 'LOCAL_TTS_PCM_INVALID'],
    [() => audio(Buffer.alloc(12), { 'Content-Length': '14' }), 'LOCAL_TTS_PCM_INVALID'],
    [() => audio(Buffer.alloc(12), { 'Content-Length': '3' }), 'LOCAL_TTS_PCM_INVALID'],
    [() => audio(Buffer.alloc(12), { 'Content-Length': '1920002' }), 'LOCAL_TTS_AUDIO_LIMIT'],
    [() => audio(Buffer.alloc(12), { 'Content-Length': 'wrong' }), 'LOCAL_TTS_AUDIO_LIMIT'],
    [() => audio(Buffer.alloc(1920002)), 'LOCAL_TTS_AUDIO_LIMIT'],
  ];
  for (const [response, code] of cases) {
    t.mock.method(globalThis, 'fetch', async () => response());
    await assert.rejects(packets(streamLocalTts('测试')), { code });
  }
  // Already emitted full frames cannot be recalled; an odd EOF must fail, never pad it.
  t.mock.method(globalThis, 'fetch', async () => audio(Buffer.alloc(2881)));
  const odd = streamLocalTts('测试'); assert.equal((await odd.next()).done, false);
  await assert.rejects(odd.next(), { code: 'LOCAL_TTS_PCM_INVALID' });
  t.mock.method(globalThis, 'fetch', async () => audio(Buffer.alloc(2), { 'Content-Type': 'audio/pcm; rate=24000; channels=1' }));
  assert.equal((await packets(streamLocalTts('恢复'))).length, 1);
});

test('return cancels pending fetch and disposes any response that arrives after cancellation', async t => {
  let resolveFetch, signal, cancelled = 0;
  t.mock.method(globalThis, 'fetch', (_, request) => {
    signal = request.signal; return new Promise(resolve => { resolveFetch = resolve; });
  });
  const stream = streamLocalTts('测试'); const pending = assert.rejects(stream.next(), { code: 'ABORT_ERR' });
  await turn(); const returned = stream.return(); await pending; await returned;
  assert.equal(signal.aborted, true);
  resolveFetch(new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'Content-Type': 'audio/pcm' } }));
  await turn(); assert.equal(cancelled, 1);
});
