'use strict';
// A macOS filesystem fence for the staged TeamAI child. This is not a general
// hostile-code sandbox: networking and system IPC need a separate threat model.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const fail = () => { throw Object.assign(new Error('TeamAI filesystem fence unavailable'), {code:'HT_SANDBOX_UNAVAILABLE'}); };
function fencedCommand({workspace, backend, storageRoot, readPaths=[]}) {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) fail();
  const real = p => fs.realpathSync(p);
  const stage = real(workspace), storage = real(storageRoot);
  if (!stage.startsWith(storage + path.sep)) fail();
  const quoted = p => JSON.stringify(p);
  const subpaths = paths => [...new Set(paths)].map(p => `(subpath ${quoted(p)})`).join(' ');
  const denied = ['/Users', '/Volumes', '/private/var/folders', real(os.homedir()), storage];
  const readable = [stage, path.dirname(real(process.execPath)), real(path.resolve(path.dirname(backend), '../..')), ...readPaths.map(real)];
  // Caller-supplied readPaths are local host configuration, never HTTP inputs.
  // The child can mutate only its disposable staging directory and device IO.
  const profile = `(version 1)(allow default)(deny file-write*)(deny file-read* ${subpaths(denied)})(allow file-read-metadata)(allow file-read* ${subpaths(readable)})(allow file-write* (subpath ${quoted(stage)})(subpath "/dev"))`;
  return {command:'/usr/bin/sandbox-exec', prefix:['-p',profile,real(process.execPath)]};
}
module.exports = {fencedCommand};
