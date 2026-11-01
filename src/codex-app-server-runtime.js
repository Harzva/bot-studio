'use strict';
const os = require('node:os');
const path = require('node:path');
const { executable, findPathBinary, desktopCodexInstallations } = require('./codex-runtime-resolver');

// Desktop-managed history should use the installed desktop's server protocol.
// Pre-dispatch selection only: a failed resume never switches executables.
function codexAppServerBinary(env = process.env, { home = os.homedir(), platform = process.platform,
  exists = executable, findBin = findPathBinary, applicationDirs } = {}) {
  if (env.OPENBOT_CODEX_APP_SERVER_BIN !== undefined) {
    const selected = env.OPENBOT_CODEX_APP_SERVER_BIN;
    return typeof selected === 'string' && path.isAbsolute(selected) && exists(selected) ? selected : '';
  }
  if (platform === 'darwin') {
    const installs = desktopCodexInstallations({ home, applicationDirs });
    // Prefer a same-install helper for new sessions. If no complete runtime
    // exists, retain the legacy binary-only selection order for older CLIs.
    for (const install of installs) {
      if (exists(install.binary) && exists(install.helper)) return install.binary;
    }
    for (const install of installs) {
      if (exists(install.binary)) return install.binary;
    }
  }
  return findBin('codex', env.PATH || path.delimiter);
}
module.exports = { codexAppServerBinary };
