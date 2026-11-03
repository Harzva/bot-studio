'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { streamLocalPcm, streamLocalTts } = require('../src/hardware-local-tts');

test('native PCM preserves every sample and even partial tail in one synthesis', async t => {
  const pcm = Buffer.alloc(6418);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i - 3200, i);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(pcm.subarray(0, 1)); c.enqueue(pcm.subarray(1, 1003)); c.enqueue(pcm.subarray(1003)); c.close();
    } }), { headers: { 'Content-Type': 'audio/pcm' } });
  });
  const chunks = [];
  for await (const chunk of streamLocalPcm('你好')) chunks.push(chunk);
  assert.deepEqual(chunks.map(b => b.length), [3200, 3200, 18]);
  assert.deepEqual(Buffer.concat(chunks), pcm); assert.equal(calls, 1);
});

test('PCM and ESP Opus share concurrency and cancellation frees the same provider slot', async t => {
  let canceled = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.alloc(3200)); }, cancel() { canceled++; }
  }), { headers: { 'Content-Type': 'audio/pcm' } }));
  const pcm = streamLocalPcm('第一句');
  assert.equal((await pcm.next()).value.length, 3200);
  await assert.rejects(streamLocalTts('同时发声').next(), { code: 'LOCAL_TTS_BUSY' });
  await pcm.return(); assert.equal(canceled, 1);
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(2880), { headers: { 'Content-Type': 'audio/pcm' } }));
  const opus = streamLocalTts('下一句'); assert.equal((await opus.next()).done, false); await opus.return();
});

test('PCM transport rejects odd tails and canceled first-audio callbacks publish no chunk', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(13), { headers: { 'Content-Type': 'audio/pcm' } }));
  await assert.rejects(async () => { for await (const _ of streamLocalPcm('无效')) {} }, { code: 'LOCAL_TTS_PCM_INVALID' });
  const abort = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(3200), { headers: { 'Content-Type': 'audio/pcm' } }));
  await assert.rejects(streamLocalPcm('取消', { signal: abort.signal, onFirstAudio() { abort.abort(); } }).next(), { code: 'ABORT_ERR' });
});

test('real MLX emits native PCM through the same provider and its owned process exits', {
  skip: process.env.OPENBOT_NATIVE_MLX_SMOKE !== '1', timeout: 150000
}, async t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
  const { HardwareLocalRuntime } = require('../src/hardware-local-runtime');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-pcm-mlx-'));
  const runtime = new HardwareLocalRuntime({ port: 18804, logDir: path.join(dir, 'logs') });
  t.after(() => runtime.close());
  await runtime.start(); const pid = runtime.child.pid, started = performance.now();
  let firstMs, bytes = 0, count = 0;
  const hash = crypto.createHash('sha256');
  for await (const chunk of streamLocalPcm('我在呢，你慢慢说。', { port: 18804, onFirstAudio: e => { firstMs = e.elapsedMs; } })) {
    assert(chunk.length > 0 && chunk.length <= 3200 && chunk.length % 2 === 0);
    bytes += chunk.length; count++; hash.update(chunk);
  }
  const totalMs = Math.round(performance.now() - started);
  assert(bytes > 3200); assert(Number.isFinite(firstMs));
  await runtime.close(); assert.equal(runtime.phase, 'stopped');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const receipt = { realMlx: true, output: 'pcm-s16le-24000-mono', physicalPlaybackVerified: false,
    bytes, chunks: count, firstMsAfterWarmup: firstMs, totalMs, sha256: hash.digest('hex'), processExited: true, logDir: runtime.logDir };
  console.log(JSON.stringify(receipt));
  if (process.env.OPENBOT_NATIVE_MLX_EVIDENCE) fs.writeFileSync(path.join(process.env.OPENBOT_NATIVE_MLX_EVIDENCE, 'actual-native-pcm-tts.json'), JSON.stringify(receipt, null, 2) + '\n');
});
