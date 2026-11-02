'use strict';
const fs = require('node:fs');
const path = require('node:path');
// Electron synthesizes a new inode for every ASAR stat. Identity checks must
// pin the real archive containing our launch code, using the physical fs API.
const physicalFs = process.versions.electron ? require('original-fs') : fs;

function executorFileIdentity(file) {
  let physical = file;
  const parts = path.resolve(file).split(path.sep);
  for (let i = 1; i < parts.length - 1; i++) {
    if (!parts[i].endsWith('.asar')) continue;
    const archive = parts.slice(0, i + 1).join(path.sep);
    if (physicalFs.statSync(archive).isFile()) {
      if (!fs.statSync(file).isFile()) throw Error('Not a launch component');
      physical = archive;
      break;
    }
  }
  const resolved = physicalFs.realpathSync(physical), stat = physicalFs.statSync(resolved);
  if (!stat.isFile()) throw Error('Not a launch component');
  return { path: resolved, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

function assertExecutorExecutable(identity) {
  try {
    const stat = physicalFs.statSync(identity.path);
    if (!stat.isFile() || physicalFs.realpathSync(identity.path) !== identity.path ||
        ['dev', 'ino', 'size', 'mtimeMs'].some(key => stat[key] !== identity[key])) throw Error('Changed executable');
  } catch (_) {
    throw Object.assign(Error('执行程序已变化，请重新检查'), { code: 'EXECUTOR_EXECUTABLE_CHANGED' });
  }
}

module.exports = { executorFileIdentity, assertExecutorExecutable };
