'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createPdfExtractor, LIMITS } = require('../src/browser-ocr');

const pdf = Buffer.from('%PDF-1.4\n');

function harness() {
  const calls = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = signal => queueMicrotask(() => child.emit('close', null, signal));
  const extract = createPdfExtractor({
    platform: 'darwin', helperPath: '/bundled/native/browser-ocr', accessHelper: () => {},
    spawnHelper(...args) { calls.push(args); return child; },
  });
  const complete = value => {
    child.stdout.write(JSON.stringify(value));
    child.emit('close', 0, null);
  };
  return { calls, child, extract, complete };
}

test('passes PDF bytes only via stdin in fixed PDF mode and preserves blank page numbers', async () => {
  const h = harness();
  const pending = h.extract(pdf);
  assert.deepEqual(h.calls, [['/bundled/native/browser-ocr', ['--pdf-text'], {
    shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  }]]);
  assert.deepEqual(h.child.stdin.read(), pdf);
  const result = { pages: [
    { number: 1, text: 'Embedded policy', ocr: false },
    { number: 2, text: '', ocr: true },
    { number: 3, text: '扫描条款', ocr: true },
  ], limited: true };
  h.complete(result);
  assert.deepEqual(await pending, result);
});

test('rejects oversized and mislabeled inputs before spawning', async () => {
  const h = harness();
  await assert.rejects(h.extract(Buffer.from('wrong format')), { code: 'OCR_INVALID_PDF' });
  const oversized = Buffer.alloc(LIMITS.inputBytes + 1);
  pdf.copy(oversized);
  await assert.rejects(h.extract(oversized), { code: 'OCR_INVALID_PDF' });
  assert.deepEqual(h.calls, []);
});

test('rejects lost page positions and unbounded or invalid output', async () => {
  for (const value of [
    { pages: [{ number: 2, text: 'lost first page' }], limited: false },
    { pages: [{ number: 1, text: null }], limited: false },
    { pages: [{ number: 1, text: 'x', ocr: 'true' }], limited: false },
    { pages: [{ number: 1, text: 'x'.repeat(LIMITS.pdfText + 1) }], limited: false },
    { pages: [], limited: 'true' },
    { pages: [], limited: false },
  ]) {
    const h = harness();
    const pending = h.extract(pdf);
    h.complete(value);
    await assert.rejects(pending, { code: 'OCR_INVALID_OUTPUT' });
  }
});

test('cancels an active PDF request through the native reaper', async () => {
  const h = harness();
  const controller = new AbortController();
  const pending = h.extract(pdf, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
});
