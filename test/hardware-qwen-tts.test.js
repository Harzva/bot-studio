'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { synthesizeQwen, synthesizePcm, streamQwen, DEFAULT_MODEL } = require('../src/hardware-qwen-tts');
const { encodePcm } = require('../src/hardware-audio');

const options = { apiKey: 'fixture-not-real-key-0123456789', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' };
const audioEvent = pcm => 'data: ' + JSON.stringify({ output: { type: 'sentence-synthesis', finish_reason: null, audio: { data: pcm.toString('base64') } } }) + '\r\n\r\n';
const finalEvent = 'data: ' + JSON.stringify({ output: { finish_reason: 'stop', audio: { data: '', url: 'http://127.0.0.1/never-download' } } }) + '\n\n';
function sse(pcm = Buffer.alloc(5760), ending = finalEvent) {
  return new Response(audioEvent(pcm) + ending, { headers: { 'Content-Type': 'text/event-stream' } });
}

test('official fixed endpoint requests inline 24k PCM and encodes whole 60ms Opus packets', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    calls++;
    assert.equal(url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer');
    assert.equal(request.redirect, 'manual'); assert.equal(request.headers['X-DashScope-SSE'], 'enable');
    assert.equal(request.headers.Authorization, 'Bearer ' + options.apiKey);
    const body = JSON.parse(request.body);
    assert.equal(body.model, DEFAULT_MODEL); assert.equal(body.input.sample_rate, 24000); assert.equal(body.input.format, 'pcm');
    assert.equal(body.input.voice, 'longanhuan_v3.6');
    return sse();
  });
  const raw = await synthesizePcm('测试', options);
  assert.equal(raw.pcm.length, 5760); assert.equal(raw.channels, 1); assert.equal(raw.sampleRate, 24000); assert.equal(raw.format, 's16le');
  const sound = await synthesizeQwen('测试', options);
  assert.equal(sound.packets.length, 2); assert.equal(sound.durationMs, 120); assert.equal(sound.frameDurationMs, 60);
  const Opus = require('opusscript'), decoder = new Opus(24000, 1, Opus.Application.VOIP);
  try { for (const packet of sound.packets) assert.equal(decoder.decode(packet).length, 2880); } finally { decoder.delete(); }
  assert.equal(calls, 2);
});

test('SSE parser accepts split UTF-8/chunk boundaries and ignores URLs without another request', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    const data = Buffer.from(': keepalive\r\n\r\nevent: result\r\nid: fixture\r\n' + audioEvent(Buffer.from([1, 2, 3, 4])) + finalEvent);
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < data.length; i += 7) controller.enqueue(data.subarray(i, i + 7)); controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  });
  assert.deepEqual((await synthesizePcm('测试', options)).pcm, Buffer.from([1, 2, 3, 4])); assert.equal(calls, 1);
});

test('rejects arbitrary endpoints, redirect and URL-only JSON; never follows a generated URL', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ output: { finish_reason: 'stop', audio: { url: 'http://127.0.0.1/private' } } }); });
  for (const baseUrl of ['http://token-plan.cn-beijing.maas.aliyuncs.com/', 'https://127.0.0.1/',
    'https://token-plan.cn-beijing.maas.aliyuncs.com.evil.example/', 'https://user:pass@token-plan.cn-beijing.maas.aliyuncs.com/',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/?token=private', 'https://token-plan.cn-beijing.maas.aliyuncs.com/other']) {
    await assert.rejects(synthesizePcm('测试', { ...options, baseUrl }), { code: 'QWEN_TTS_ENDPOINT_REJECTED' });
  }
  assert.equal(calls, 0);
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_INLINE_AUDIO_REQUIRED' }); assert.equal(calls, 1);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/' } }));
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_REDIRECT_REJECTED', httpStatus: 302 });
});

test('cancels before/during fetch and during stalled body; timeouts are bounded', async t => {
  let called = false;
  t.mock.method(globalThis, 'fetch', () => { called = true; return new Promise(() => {}); });
  const pre = new AbortController(); pre.abort();
  await assert.rejects(synthesizePcm('测试', { ...options, signal: pre.signal }), { code: 'ABORT_ERR' }); assert.equal(called, false);
  const controller = new AbortController();
  const pending = synthesizePcm('测试', { ...options, signal: controller.signal });
  const rejected = assert.rejects(pending, { code: 'ABORT_ERR' }); controller.abort(); await rejected;
  // Hold the test event loop independently: production fetch sockets also hold it.
  const hold = setTimeout(() => {}, 1000);
  try { await assert.rejects(synthesizePcm('测试', { ...options, timeoutMs: 25 }), { code: 'QWEN_TTS_TIMEOUT' }); } finally { clearTimeout(hold); }
  let bodyCancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ cancel() { bodyCancelled = true; } }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const bodyController = new AbortController();
  const body = synthesizePcm('测试', { ...options, signal: bodyController.signal });
  const bodyRejected = assert.rejects(body, { code: 'ABORT_ERR' });
  await new Promise(resolve => setImmediate(resolve)); bodyController.abort(); await bodyRejected;
  assert.equal(bodyCancelled, true);
});

test('limits response size, audio duration and malformed/truncated audio without secret errors', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { headers: { 'Content-Type': 'text/event-stream', 'Content-Length': 4 * 1024 * 1024 + 1 } }));
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_RESPONSE_LIMIT' });
  t.mock.method(globalThis, 'fetch', async () => new Response(audioEvent(Buffer.alloc(50000)).repeat(39) + finalEvent, { headers: { 'Content-Type': 'text/event-stream' } }));
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_AUDIO_LIMIT' });
  t.mock.method(globalThis, 'fetch', async () => sse(Buffer.from([1, 2]), ''));
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_INLINE_AUDIO_REQUIRED' });
  t.mock.method(globalThis, 'fetch', async () => sse(Buffer.from([1])));
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_INLINE_AUDIO_REQUIRED' });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'AccessDenied', message: options.apiKey }));
  await assert.rejects(synthesizePcm('测试', options), error => error.code === 'QWEN_TTS_PROVIDER_ERROR' && error.serviceCode === 'AccessDenied' && !JSON.stringify(error).includes(options.apiKey));
  t.mock.method(globalThis, 'fetch', async () => { throw Error(options.apiKey); });
  await assert.rejects(synthesizePcm('测试', options), error => error.code === 'QWEN_TTS_FAILED' && !String(error).includes(options.apiKey));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: options.apiKey }, { status: 401 }));
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_HTTP_ERROR', httpStatus: 401 });
});

test('validates text/model/voice and caps simultaneous synthesis', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => { calls++; return new Promise(() => {}); });
  await assert.rejects(synthesizePcm('x'.repeat(601), options), { code: 'QWEN_TTS_TEXT_INVALID' });
  await assert.rejects(synthesizePcm('测试', { ...options, model: 'qwen3.7-plus' }), { code: 'QWEN_TTS_MODEL_REJECTED' });
  await assert.rejects(synthesizePcm('测试', { ...options, voice: 'https://evil.example/voice' }), { code: 'QWEN_TTS_VOICE_INVALID' });
  assert.equal(calls, 0);
  const a = new AbortController(), b = new AbortController();
  const first = assert.rejects(synthesizePcm('测试', { ...options, signal: a.signal }), { code: 'ABORT_ERR' });
  const second = assert.rejects(synthesizePcm('测试', { ...options, signal: b.signal }), { code: 'ABORT_ERR' });
  await assert.rejects(synthesizePcm('测试', options), { code: 'QWEN_TTS_BUSY' });
  a.abort(); b.abort(); await Promise.all([first, second]); assert.equal(calls, 2);
});

test('stream yields at exactly one PCM frame before EOF, keeps encoder history and pads its tail', async t => {
  let controller, upstreamSignal, calls = 0; const metrics = [];
  const source = Buffer.alloc(2882);
  for (let i = 0; i < source.length; i += 2) source.writeInt16LE(Math.round(Math.sin(i / 20) * 10000), i);
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    calls++; upstreamSignal = request.signal;
    return new Response(new ReadableStream({ start(value) { controller = value; } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const stream = streamQwen('测试', { ...options, onFirstAudio: value => metrics.push(value) });
  let settled = false;
  const firstPromise = stream.next().then(value => { settled = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  controller.enqueue(Buffer.from(audioEvent(source.subarray(0, 1001))));
  controller.enqueue(Buffer.from(audioEvent(source.subarray(1001, 2879))));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false);
  controller.enqueue(Buffer.from(audioEvent(source.subarray(2879, 2881))));
  const first = await firstPromise;
  assert.equal(first.done, false); assert.equal(upstreamSignal.aborted, false);
  assert.equal(metrics.length, 1); assert.equal(metrics[0].pcmBytesReceived, 2881);
  assert.equal(metrics[0].packetsProduced, 1); assert.equal(metrics[0].sampleRate, 24000); assert.equal(metrics[0].frameDurationMs, 60);
  assert.ok(metrics[0].elapsedMs >= 0); assert.ok(!JSON.stringify(metrics).includes(options.apiKey));
  controller.enqueue(Buffer.from(audioEvent(source.subarray(2881)) + finalEvent)); controller.close();
  const second = await stream.next(), done = await stream.next();
  assert.equal(second.done, false); assert.equal(done.done, true); assert.equal(metrics.length, 1); assert.equal(calls, 1);
  const batch = await encodePcm(source, 24000, 60);
  assert.deepEqual([first.value, second.value], batch.packets);
});

test('stream consumer return aborts a pending next and cancels its body reader immediately', async t => {
  let upstreamSignal, cancelled = 0;
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    upstreamSignal = request.signal;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const stream = streamQwen('测试', options);
  const pending = assert.rejects(stream.next(), { code: 'ABORT_ERR' });
  await new Promise(resolve => setImmediate(resolve));
  const returned = stream.return(); await pending;
  assert.equal((await returned).done, true); assert.equal(upstreamSignal.aborted, true); assert.equal(cancelled, 1);
  assert.equal((await stream.next()).done, true);
});

test('breaking a stream after the first packet cancels upstream without reading or encoding the rest', async t => {
  let upstreamSignal, cancelled = 0, calls = 0;
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    calls++; upstreamSignal = request.signal;
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(audioEvent(Buffer.alloc(2880)))); }, cancel() { cancelled++; } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  let packets = 0;
  for await (const packet of streamQwen('测试', options)) { assert.ok(Buffer.isBuffer(packet)); packets++; break; }
  assert.equal(packets, 1); assert.equal(calls, 1); assert.equal(upstreamSignal.aborted, true); assert.equal(cancelled, 1);
});

test('paused-stream timeout releases its shared concurrency slot and rejects resumed consumption', async t => {
  let cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(audioEvent(Buffer.alloc(2880)))); }, cancel() { cancelled++; },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  const a = streamQwen('测试', { ...options, timeoutMs: 30 }), b = streamQwen('测试', { ...options, timeoutMs: 30 });
  await a.next(); await b.next();
  const busy = streamQwen('测试', options); await assert.rejects(busy.next(), { code: 'QWEN_TTS_BUSY' });
  await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(cancelled, 2);
  await assert.rejects(a.next(), { code: 'QWEN_TTS_TIMEOUT' }); await assert.rejects(b.next(), { code: 'QWEN_TTS_TIMEOUT' });
  t.mock.method(globalThis, 'fetch', async () => sse());
  assert.equal((await synthesizePcm('测试', options)).pcm.length, 5760);
});

test('stream reports truncated completion after partial output and never pads invalid odd PCM', async t => {
  t.mock.method(globalThis, 'fetch', async () => sse(Buffer.alloc(2880), ''));
  const truncated = streamQwen('测试', options);
  assert.equal((await truncated.next()).done, false);
  await assert.rejects(truncated.next(), { code: 'QWEN_TTS_INLINE_AUDIO_REQUIRED' });
  t.mock.method(globalThis, 'fetch', async () => sse(Buffer.alloc(2881)));
  const odd = streamQwen('测试', options); assert.equal((await odd.next()).done, false);
  await assert.rejects(odd.next(), { code: 'QWEN_TTS_INLINE_AUDIO_REQUIRED' });
});

test('first-audio callbacks are secret-free and cancellation prevents even the first packet', async t => {
  t.mock.method(globalThis, 'fetch', async () => sse());
  const controller = new AbortController(); let callbacks = 0;
  const stream = streamQwen('测试', { ...options, signal: controller.signal, onFirstAudio() { callbacks++; controller.abort(); } });
  await assert.rejects(stream.next(), { code: 'ABORT_ERR' }); assert.equal(callbacks, 1);
  const callbackFailure = streamQwen('测试', { ...options, onFirstAudio: async () => { throw Error(options.apiKey); } });
  let count = 0; for await (const _ of callbackFailure) count++;
  assert.equal(count, 2);
});
