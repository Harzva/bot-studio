'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findBin } = require('./agents');

// Desktop-managed history should use the installed desktop's server protocol.
// A PATH CLI can be older and unable to read the same native state. This is a
// pre-dispatch selection only: a failed resume never switches executables.
function codexAppServerBinary(env = process.env, { home = os.homedir(), platform = process.platform, exists = executable } = {}) {
  if (env.OPENBOT_CODEX_APP_SERVER_BIN !== undefined) {
    const selected = env.OPENBOT_CODEX_APP_SERVER_BIN;
    return typeof selected === 'string' && path.isAbsolute(selected) && exists(selected) ? selected : '';
  }
  if (platform === 'darwin') {
    for (const directory of [path.join(home, 'Applications'), '/Applications']) {
      for (const relative of ['Codex.app/Contents/Resources/codex',
        'Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
        'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex']) {
        const candidate = path.join(directory, relative);
        if (exists(candidate)) return candidate;
      }
    }
  }
  return findBin('codex', env.PATH || path.delimiter);
}
function executable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch (_) { return false; }
}
module.exports = { codexAppServerBinary };
