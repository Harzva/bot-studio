'use strict';

// Private process-boundary fixture; these controls are not CLI/service options.
const fs = require('fs');
const crypto = require('crypto');
const service = require('../../src/file-audit-checkpoints');
const [mode, root, statePath, marker, releaseFile] = process.argv.slice(2);
const originalRename = fs.renameSync;
const originalUnlink = fs.unlinkSync;
const initialState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const seen = new Set(initialState.steps.filter((step) => step.status === 'confirmed').map((step) => step.id));
const inputHashes = new Set(initialState.manifest.map((file) => file.sha256));
const originalIterator = Buffer.prototype[Symbol.iterator];
const originalCreateHash = crypto.createHash;
const summaryBuffers = new WeakSet();
function inputHash(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  const hash = originalCreateHash('sha256').update(bytes).digest('hex');
  return inputHashes.has(hash) ? hash : null;
}
// Observe actual byte-iteration work, independently of checkpoint state writes.
Buffer.prototype[Symbol.iterator] = function (...args) {
  const hash = inputHash(this);
  const iterator = originalIterator.apply(this, args);
  if (!hash) return iterator;
  summaryBuffers.add(this);
  let scanned = 0;
  return {
    [Symbol.iterator]() { return this; },
    next(...nextArgs) {
      const next = iterator.next(...nextArgs);
      if (!next.done) scanned++;
      else fs.appendFileSync(marker + '.summary-scans', JSON.stringify({ pid: process.pid, sha256: hash, bytes: scanned }) + '\n');
      return next;
    },
  };
};
crypto.createHash = (...args) => {
  const hash = originalCreateHash(...args);
  const update = hash.update;
  hash.update = function (bytes, ...rest) {
    const input = inputHash(bytes);
    if (input) fs.appendFileSync(marker + '.hash-reads', JSON.stringify({ pid: process.pid, sha256: input, bytes: bytes.length, role: summaryBuffers.has(bytes) ? 'summary-output-sha' : 'input-validation-sha' }) + '\n');
    return update.call(this, bytes, ...rest);
  };
  return hash;
};
if (mode === 'dead-paused-lock') {
  fs.unlinkSync = (file, ...args) => file === statePath + '.lock' ? undefined : originalUnlink(file, ...args);
}
fs.renameSync = (from, to, ...args) => {
  const result = originalRename(from, to, ...args);
  if (to !== statePath) return result;
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (state.status === 'running') {
    fs.appendFileSync(marker + '.started', JSON.stringify({ pid: process.pid, step: state.steps.find((step) => step.status === 'running').id }) + '\n');
  }
  for (const step of state.steps) {
    if (step.status === 'confirmed' && !seen.has(step.id)) {
      seen.add(step.id);
      fs.appendFileSync(marker + '.executed', JSON.stringify({ pid: process.pid, step: step.id }) + '\n');
    }
  }
  if (state.status === 'running' && ['crash-running', 'hold-running'].includes(mode)) {
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, status: state.status }));
    if (mode === 'crash-running') process.kill(process.pid, 'SIGKILL');
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(releaseFile)) {
      if (Date.now() >= deadline) throw new Error('Fixture release timed out');
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  return result;
};
try {
  const view = mode === 'safe-pause' || mode === 'dead-paused-lock' ?
    service.runCheckpoint({ root, statePath, maxSteps: 1 }) :
    service.resumeCheckpoint({ root, statePath });
  process.stdout.write(JSON.stringify({ ok: true, ...view }) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ ok: false, code: error.code || 'FIXTURE_FAILURE' }) + '\n');
  process.exitCode = 1;
}
