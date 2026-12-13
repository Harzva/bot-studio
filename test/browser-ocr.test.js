'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createRecognizer, resolveHelperPath, LIMITS } = require('../src/browser-ocr');

function png(width = 800, height = 600) {
  const data = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(data);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}
function result() {
  return { engine: 'apple-vision', width: 800, height: 600, blocks: [
    { text: 'OpenBot 浏览器', confidence: 0.95, bounds: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 } },
  ] };
}
function harness(overrides = {}) {
  const children = [];
  const calls = [];
  const recognize = createRecognizer({
    platform: 'darwin', helperPath: '/bundled/native/browser-ocr', accessHelper: () => {},
    spawnHelper(...args) {
      calls.push(args);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kills = [];
      child.autoCloseOnKill = true;
      child.kill = signal => {
        child.kills.push(signal);
        if (child.autoCloseOnKill) queueMicrotask(() => child.emit('close', null, signal));
        return true;
      };
      children.push(child);
      return child;
    },
    ...overrides,
  });
  const complete = (value = result(), index = children.length - 1) => {
    children[index].stdout.write(Buffer.from(JSON.stringify(value)));
    children[index].emit('close', 0, null);
  };
  return { recognize, children, calls, complete };
}

test('resolves only the bundled helper, including ASAR unpack path', () => {
  assert.equal(resolveHelperPath('/Applications/OpenBot.app/Contents/Resources/app.asar/src'),
    '/Applications/OpenBot.app/Contents/Resources/app.asar.unpacked/native/browser-ocr');
  assert.equal(resolveHelperPath('/source/src'), '/source/native/browser-ocr');
});

test('uses fixed executable and pipe bytes with no shell or arguments', async () => {
  const h = harness();
  const image = png();
  const pending = h.recognize(image);
  assert.deepEqual(h.calls[0], ['/bundled/native/browser-ocr', [],
    { shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }]);
  assert.deepEqual(h.children[0].stdin.read(), image);
  h.complete();
  assert.deepEqual(await pending, result());
});

test('empty OCR is valid', async () => {
  const h = harness();
  const pending = h.recognize(png());
  h.complete({ ...result(), blocks: [] });
  assert.deepEqual((await pending).blocks, []);
});

test('refuses unsupported hosts or missing helpers without spawning', async () => {
  for (const options of [{ platform: 'linux' }, { accessHelper: () => { throw new Error('private path'); } }]) {
    const h = harness(options);
    await assert.rejects(h.recognize(png()), { code: 'OCR_UNAVAILABLE' });
    assert.equal(h.calls.length, 0);
  }
});

test('refuses malformed, oversized, and decompression-bomb dimensions before spawn', async () => {
  const malformed = png();
  malformed.write('IEND', 12);
  const h = harness();
  for (const image of [null, 'image', Buffer.alloc(0), malformed,
    Buffer.alloc(LIMITS.inputBytes + 1), png(0, 600), png(16385, 1), png(10000, 10000)]) {
    await assert.rejects(h.recognize(image), { code: 'OCR_INVALID_IMAGE' });
  }
  assert.equal(h.calls.length, 0);
});

test('pre-cancelled requests never spawn; active cancellation kills helper', async () => {
  const h = harness();
  const first = new AbortController();
  first.abort();
  await assert.rejects(h.recognize(png(), { signal: first.signal }), { code: 'ABORTED' });
  assert.equal(h.calls.length, 0);
  const second = new AbortController();
  const pending = h.recognize(png(), { signal: second.signal });
  second.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  assert.deepEqual(h.children[0].kills, ['SIGKILL']);
  h.complete(); // A late close cannot resolve a cancelled request.
});

test('bounded helper timeout kills process', async () => {
  const h = harness({ timeoutMs: 10 });
  await assert.rejects(h.recognize(png()), { code: 'OCR_TIMEOUT' });
  assert.deepEqual(h.children[0].kills, ['SIGKILL']);
});

test('cancellation and timeout settle only after process close, retaining concurrency capacity', async () => {
  for (const reason of ['abort', 'timeout']) {
    const h = harness({ timeoutMs: reason === 'timeout' ? 10 : 1000 });
    const controller = new AbortController();
    const pending = h.recognize(png(), { signal: controller.signal });
    h.children[0].autoCloseOnKill = false;
    const other = h.recognize(png());
    h.children[1].autoCloseOnKill = false;
    other.catch(() => {});
    let settled = false;
    pending.catch(() => { settled = true; });
    if (reason === 'abort') controller.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(settled, false);
    assert.deepEqual(h.children[0].kills, ['SIGKILL']);
    await assert.rejects(h.recognize(png()), { code: 'OCR_BUSY' });
    h.children[0].emit('close', null, 'SIGKILL');
    await assert.rejects(pending, { code: reason === 'abort' ? 'ABORTED' : 'OCR_TIMEOUT' });
    if (reason === 'timeout') {
      h.children[1].emit('close', null, 'SIGKILL');
      await assert.rejects(other, { code: 'OCR_TIMEOUT' });
    }
    else { h.complete(result(), 1); await other; }
  }
});

test('unconfirmed termination is bounded, reserves its slot, and recovers on late close', async () => {
  const h = harness({ reapTimeoutMs: 10 });
  const controllers = [new AbortController(), new AbortController()];
  const pending = controllers.map(controller => h.recognize(png(), { signal: controller.signal }));
  h.children.forEach(child => { child.autoCloseOnKill = false; });
  const rejected = pending.map(request => assert.rejects(request, { code: 'OCR_TERMINATION_FAILED' }));
  controllers.forEach(controller => controller.abort());
  await Promise.all(rejected);
  await assert.rejects(h.recognize(png()), { code: 'OCR_BUSY' });
  h.children[0].emit('close', null, 'SIGKILL');
  const recovered = h.recognize(png());
  h.complete(result(), 2);
  await recovered;
  h.children[1].emit('close', null, 'SIGKILL');
});

test('limits concurrent work and releases capacity after completion', async () => {
  const h = harness();
  const one = h.recognize(png());
  const two = h.recognize(png());
  await assert.rejects(h.recognize(png()), { code: 'OCR_BUSY' });
  h.complete(result(), 0);
  await one;
  const three = h.recognize(png());
  h.complete(result(), 1);
  h.complete(result(), 2);
  await Promise.all([two, three]);
  assert.equal(h.calls.length, 3);
});

test('spawn exceptions and process/pipe failures reveal no stderr or underlying details', async () => {
  const throwing = harness({ spawnHelper: () => { throw new Error('private secret'); } });
  await assert.rejects(throwing.recognize(png()), error => error.code === 'OCR_FAILED' && !error.message.includes('secret'));
  for (const kind of ['error', 'stdin', 'exit', 'signal']) {
    const h = harness();
    const pending = h.recognize(png());
    const child = h.children[0];
    if (kind === 'error') child.emit('error', new Error('private secret'));
    if (kind === 'stdin') child.stdin.emit('error', new Error('private secret'));
    if (kind === 'exit') child.emit('close', 1, null);
    if (kind === 'signal') child.emit('close', 0, 'SIGTERM');
    await assert.rejects(pending, error => error.code === 'OCR_FAILED' && !error.message.includes('secret'));
  }
});

test('caps native output bytes and rejects malformed JSON', async () => {
  for (const output of [Buffer.alloc(LIMITS.outputBytes + 1), Buffer.from('not json')]) {
    const h = harness();
    const pending = h.recognize(png());
    h.children[0].stdout.write(output);
    h.children[0].emit('close', 0, null);
    await assert.rejects(pending, { code: 'OCR_INVALID_OUTPUT' });
    assert.deepEqual(h.children[0].kills, output.length > LIMITS.outputBytes ? ['SIGKILL'] : []);
  }
});

test('rejects mismatched dimensions, invalid geometry/confidence, and excess text', async () => {
  const block = result().blocks[0];
  const invalid = [
    { ...result(), engine: 'other' }, { ...result(), width: 801 },
    { ...result(), height: '600' }, { ...result(), blocks: null },
    { ...result(), blocks: Array(LIMITS.blocks + 1).fill(block) },
    { ...result(), blocks: Array(17).fill({ ...block, text: 'a'.repeat(2048) }) },
    ...[null, { ...block, text: '' }, { ...block, text: ' ' }, { ...block, text: 4 },
      { ...block, text: 'a'.repeat(LIMITS.blockText + 1) }, { ...block, confidence: -0.1 },
      { ...block, confidence: 1.1 }, { ...block, confidence: null }, { ...block, bounds: null },
      ...[{ x: -0.1 }, { y: 1.1 }, { width: 0 }, { height: -1 }, { x: 0.8, width: 0.5 },
        { y: 0.99, height: 0.1 }, { x: null }, { width: '0.1' }].map(bounds => ({ ...block, bounds: { ...block.bounds, ...bounds } })),
    ].map(b => ({ ...result(), blocks: [b] })),
  ];
  for (const value of invalid) {
    const h = harness();
    const pending = h.recognize(png());
    h.complete(value);
    await assert.rejects(pending, { code: 'OCR_INVALID_OUTPUT' });
  }
});
