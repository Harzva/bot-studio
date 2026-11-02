'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function executable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch (_) { return false; }
}
function findPathBinary(bin, pathEnv, { platform = process.platform, exists = executable } = {}) {
  if (!bin) return '';
  if (bin.includes('/') || platform === 'win32' && bin.includes('\\')) return exists(bin) ? bin : '';
  for (const directory of String(pathEnv || '').split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
    const candidate = path.join(directory, bin + (platform === 'win32' ? '.cmd' : ''));
    if (exists(candidate)) return candidate;
  }
  return '';
}
// Shared desktop installation enumeration, preserving the existing App Server
// order. This module never imports agents, starts a child, or reads credentials.
function desktopCodexInstallations({ home = os.homedir(), applicationDirs } = {}) {
  const directories = applicationDirs || [path.join(home, 'Applications'), '/Applications'];
  return directories.flatMap(directory => ['Codex.app', 'ChatGPT.app'].flatMap(app => {
    const root = path.join(directory, app), resources = path.join(root, 'Contents/Resources');
    const runtime = path.join(resources, 'codex-cli');
    const modern = { appRoot: root, binary: path.join(runtime, 'CodexCLI.app/Contents/MacOS/codex'),
      wrapper: path.join(runtime, 'bin/codex'), helper: path.join(runtime, 'bin/codex-code-mode-host') };
    return app === 'Codex.app' ? [{ appRoot: root, binary: path.join(resources, 'codex'),
      wrapper: path.join(resources, 'codex'), helper: path.join(resources, 'codex-code-mode-host') }, modern] : [modern];
  }));
}
function pairedPaths(selected) {
  // An explicit path never borrows a helper from another installation.
  const directory = path.dirname(selected);
  if (path.basename(directory) === 'bin' && path.basename(path.dirname(directory)) === 'codex-cli') {
    return { binary: path.join(directory, '../CodexCLI.app/Contents/MacOS/codex'), helper: path.join(directory, 'codex-code-mode-host') };
  }
  if (directory.endsWith(path.join('codex-cli', 'CodexCLI.app', 'Contents', 'MacOS'))) {
    return { binary: selected, helper: path.resolve(directory, '../../../bin/codex-code-mode-host') };
  }
  return { binary: selected, helper: path.join(directory, 'codex-code-mode-host') };
}
function resolveCodexCliLaunch(options = {}) {
  const env = options.env || process.env, platform = options.platform || process.platform;
  const exists = options.exists || executable;
  const suppliedPath = options.pathEnv ?? env.PATH;
  const pathEnv = suppliedPath ?? '';
  const search = options.findBin || ((bin, value) => findPathBinary(bin, value, { platform, exists }));
  let selected = '', source = '';
  // opts.bin is an existing host contract. OPENBOT_CODEX_BIN is an explicit
  // native-CLI override; the App Server override remains a different contract.
  const override = options.bin !== undefined ? options.bin : env.OPENBOT_CODEX_BIN;
  if (override !== undefined) {
    if (typeof override !== 'string' || !override) return null;
    const requested = (override.includes('/') || platform === 'win32' && override.includes('\\')) && !path.isAbsolute(override)
      ? path.resolve(options.cwd || process.cwd(), override) : override;
    selected = search(requested, pathEnv);
    if (!selected) return null;
    source = 'explicit';
  } else {
    if (platform === 'darwin') {
      for (const install of desktopCodexInstallations(options)) {
        if (exists(install.wrapper) && exists(install.binary) && exists(install.helper)) {
          selected = install.wrapper; source = 'desktop'; break;
        }
      }
    }
    if (!selected) { selected = search('codex', pathEnv); source = 'path'; }
    if (!selected) return null;
  }
  let selectedTarget;
  try { selectedTarget = (options.realpath || fs.realpathSync)(selected); } catch (_) { return null; }
  const pair = pairedPaths(selectedTarget);
  const runtimeExists = exists(pair.binary);
  const complete = runtimeExists && exists(pair.helper);
  const helper = complete ? pair.helper : null;
  const prefix = helper ? path.dirname(helper) : null;
  const launchEnv = { ...env };
  // Prepend only the matched runtime directory. Keep the rest of PATH and every
  // HOME/CODEX_HOME/provider variable unchanged. Never modify process.env.
  if (prefix) {
    // A missing POSIX PATH previously uses the process launcher default search
    // path; keep system utilities available to the bundled shell wrapper. An
    // explicitly empty PATH remains empty after the paired prefix.
    const basePath = suppliedPath === undefined && platform !== 'win32' ? '/usr/bin:/bin' : pathEnv;
    const delimiter = platform === 'win32' ? ';' : ':';
    launchEnv.PATH = basePath === prefix || basePath.startsWith(prefix + delimiter)
      ? basePath : prefix + (basePath ? delimiter + basePath : '');
  }
  return { path: selected, command: selected, args: [], acpArgs: [], env: launchEnv,
    product: 'codex', source, runtimeBinary: runtimeExists ? pair.binary : selectedTarget,
    helperPath: helper, pathPrefix: prefix, complete,
    identityPaths: [...new Set([selected, ...(runtimeExists ? [pair.binary] : []), ...(helper ? [helper] : [])])] };
}
module.exports = { executable, findPathBinary, desktopCodexInstallations, resolveCodexCliLaunch };
