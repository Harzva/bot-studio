'use strict';

// Only image or PDF bytes cross the native boundary. The production helper and arguments
// are fixed; no executable, file path, or shell command comes from a tool request.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const LIMITS = Object.freeze({
  inputBytes: 16 * 1024 * 1024,
  outputBytes: 512 * 1024,
  pdfOutputBytes: 768 * 1024,
  imagePixels: 32 * 1024 * 1024,
  dimension: 16384,
  blocks: 256,
  blockText: 2048,
  totalText: 32768,
  timeoutMs: 15000,
  pdfTimeoutMs: 30000,
  pdfPages: 300,
  pdfText: 96000,
  reapTimeoutMs: 2000,
  concurrent: 2,
});
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function resolveHelperPath(directory = __dirname) {
  return path.join(directory, '..', 'native', 'browser-ocr')
    .replace(/\.asar([/\\])/g, '.asar.unpacked$1');
}

function imageSize(png) {
  if (!Buffer.isBuffer(png) || png.length < 33 || png.length > LIMITS.inputBytes
    || !png.subarray(0, 8).equals(PNG_SIGNATURE)
    || png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw failure('OCR_INVALID_IMAGE', 'OCR requires a bounded PNG image');
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height || width > LIMITS.dimension || height > LIMITS.dimension
    || width * height > LIMITS.imagePixels) {
    throw failure('OCR_INVALID_IMAGE', 'OCR image dimensions exceed the supported limit');
  }
  return { width, height };
}

function validateResult(value, expected) {
  const invalid = () => failure('OCR_INVALID_OUTPUT', 'OCR helper returned invalid output');
  if (!value || value.engine !== 'apple-vision' || value.width !== expected.width
    || value.height !== expected.height || !Array.isArray(value.blocks)
    || value.blocks.length > LIMITS.blocks) throw invalid();
  let textLength = 0;
  const blocks = value.blocks.map(block => {
    if (!block || typeof block.text !== 'string' || !block.text.trim()
      || block.text.length > LIMITS.blockText || !Number.isFinite(block.confidence)
      || block.confidence < 0 || block.confidence > 1 || !block.bounds) throw invalid();
    textLength += block.text.length;
    if (textLength > LIMITS.totalText) throw invalid();
    const { x, y, width, height } = block.bounds;
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0
      || width <= 0 || height <= 0 || x > 1 || y > 1 || width > 1 || height > 1
      || x + width > 1.000001 || y + height > 1.000001) throw invalid();
    return { text: block.text, confidence: block.confidence, bounds: { x, y, width, height } };
  });
  return { engine: 'apple-vision', width: value.width, height: value.height, blocks };
}

function validatePdfInput(pdf) {
  if (!Buffer.isBuffer(pdf) || pdf.length < 8 || pdf.length > LIMITS.inputBytes
    || pdf.toString('ascii', 0, 5) !== '%PDF-') {
    throw failure('OCR_INVALID_PDF', 'OCR requires a bounded PDF document');
  }
}

function validatePdfResult(value) {
  if (!value || !Array.isArray(value.pages) || value.pages.length === 0
    || value.pages.length > LIMITS.pdfPages
    || typeof value.limited !== 'boolean') throw new Error('Invalid PDF output');
  let textLength = 0;
  const pages = value.pages.map((page, index) => {
    if (!page || page.number !== index + 1 || typeof page.text !== 'string' ||
        (page.ocr !== undefined && typeof page.ocr !== 'boolean')) {
      throw new Error('Invalid PDF page');
    }
    textLength += page.text.length;
    if (textLength > LIMITS.pdfText) throw new Error('PDF text exceeds the supported limit');
    return { number: page.number, text: page.text, ...(page.ocr === undefined ? {} : { ocr: page.ocr }) };
  });
  return { pages, limited: value.limited };
}

// Dependency injection is for host tests. Public requests cannot provide a helper or mode.
function createReader({
  platform = process.platform,
  helperPath = resolveHelperPath(),
  spawnHelper = spawn,
  accessHelper = file => fs.accessSync(file, fs.constants.X_OK),
  timeoutMs,
  reapTimeoutMs = LIMITS.reapTimeoutMs,
} = {}) {
  let active = 0;
  return async function read(bytes, { signal } = {}, pdf = false) {
    if (signal?.aborted) throw failure('ABORTED', 'OCR cancelled');
    if (platform !== 'darwin') throw failure('OCR_UNAVAILABLE', 'Apple Vision OCR is available on macOS');
    const expected = pdf ? validatePdfInput(bytes) : imageSize(bytes);
    const inputType = pdf ? 'PDF' : 'image';
    const outputLimit = pdf ? LIMITS.pdfOutputBytes : LIMITS.outputBytes;
    try { accessHelper(helperPath); } catch {
      throw failure('OCR_UNAVAILABLE', 'The bundled OCR helper is unavailable');
    }
    if (active >= LIMITS.concurrent) throw failure('OCR_BUSY', 'OCR is already processing requests');
    active += 1;
    let retainSlot = false;
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) { slotReleased = true; active -= 1; }
    };
    try {
      return await new Promise((resolve, reject) => {
        let child;
        let timer;
        let reapTimer;
        let settled = false;
        let closed = false;
        let pendingError;
        let outputBytes = 0;
        const output = [];
        const settle = (error, result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(reapTimer);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve(result);
        };
        const finish = (error, result) => {
          if (settled || pendingError) return;
          if (!error || !child || closed) { settle(error, result); return; }
          pendingError = error;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          // Keep the task and concurrency slot alive until native process close.
          // An exceptional missing close stays reserved until a late close arrives.
          reapTimer = setTimeout(() => {
            retainSlot = true;
            settle(failure('OCR_TERMINATION_FAILED', 'OCR helper termination could not be confirmed'));
          }, reapTimeoutMs);
          child.stdin?.destroy();
          child.kill('SIGKILL');
        };
        const abort = () => finish(failure('ABORTED', 'OCR cancelled'));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        try {
          child = spawnHelper(helperPath, pdf ? ['--pdf-text'] : [], { shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        } catch {
          finish(failure('OCR_FAILED', 'OCR helper could not start'));
          return;
        }
        timer = setTimeout(() => finish(failure('OCR_TIMEOUT', 'OCR timed out')),
          timeoutMs ?? (pdf ? LIMITS.pdfTimeoutMs : LIMITS.timeoutMs));
        child.once('error', () => finish(failure('OCR_FAILED', 'OCR helper could not start')));
        child.stdin.on('error', () => finish(failure('OCR_FAILED', `OCR helper could not read the ${inputType}`)));
        child.stdout.on('data', chunk => {
          if (settled || pendingError) return;
          outputBytes += chunk.length;
          if (outputBytes > outputLimit) {
            finish(failure('OCR_INVALID_OUTPUT', 'OCR helper output exceeds the supported limit'));
            return;
          }
          output.push(chunk);
        });
        child.once('close', (code, exitSignal) => {
          closed = true;
          if (retainSlot) releaseSlot();
          if (settled) return;
          if (pendingError) { settle(pendingError); return; }
          if (code !== 0 || exitSignal) {
            finish(failure('OCR_FAILED', `OCR helper failed to recognize the ${inputType}`));
            return;
          }
          let result;
          try {
            const value = JSON.parse(Buffer.concat(output).toString('utf8'));
            result = pdf ? validatePdfResult(value) : validateResult(value, expected);
          }
          catch { finish(failure('OCR_INVALID_OUTPUT', 'OCR helper returned invalid output')); return; }
          finish(null, result);
        });
        child.stdin.end(bytes);
      });
    } finally {
      if (!retainSlot) releaseSlot();
    }
  };
}

const reader = createReader();
const imageReader = read => (image, options) => read(image, options);
const pdfReader = read => (pdf, options) => read(pdf, options, true);

module.exports = {
  recognize: imageReader(reader),
  extractPdfText: pdfReader(reader),
  createRecognizer: options => imageReader(createReader(options)),
  createPdfExtractor: options => pdfReader(createReader(options)),
  resolveHelperPath,
  LIMITS,
};
