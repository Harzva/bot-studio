'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The smoke server seeds private profile data. Never share its storage with
// another verifier, a pinned workspace, or a previous run's receipts.
function verificationRun(name) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid verification name');
  const base = process.env.BOTSTUDIO_WEB_VERIFICATION_ROOT || os.tmpdir();
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(base), 'botstudio-' + name + '-'));
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { mode: 0o700 });
  return {
    runtime,
    receipt: path.join(dir, name + '-receipt.json'),
    close() { fs.rmSync(runtime, { recursive: true, force: true }); },
  };
}

module.exports = { verificationRun };
