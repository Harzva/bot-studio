'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function runtimeRoot(env = process.env, home = os.homedir(), installRoot = path.resolve(__dirname, '../../..')) {
  if (env.BOTSTUDIO_WEB_RUNTIME_ROOT) return path.resolve(env.BOTSTUDIO_WEB_RUNTIME_ROOT);
  // Preserve the first managed Web installation in place. Never create a
  // directory under a missing volume or pick up another installation's data.
  if (path.basename(installRoot) === 'botstudio-web-20261207') {
    const prior = path.join(installRoot, 'runtime');
    const stat = fs.lstatSync(prior, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
        throw new Error('Existing Web runtime must be a private directory owned by this user');
      }
      return prior;
    }
  }
  return process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'BotStudio Web', 'runtime')
    : path.join(home, '.local', 'share', 'botstudio-web', 'runtime');
}

module.exports = { runtimeRoot };
