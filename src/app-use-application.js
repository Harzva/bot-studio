'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const failure = code => Object.assign(new Error(code), { code });
const stamp = info => [info.dev, info.ino, info.size, info.mode, info.mtimeNs, info.ctimeNs].map(String).join(':');

async function readAppUseInstallationStamp(identity, { signal } = {}) {
  if (signal?.aborted) throw failure('ABORTED');
  const resolved = await fs.promises.realpath(identity.executablePath);
  const info = await fs.promises.lstat(identity.executablePath, { bigint: true });
  if (resolved !== identity.executablePath || !info.isFile() || info.isSymbolicLink()) throw failure('APP_USE_INSTALLATION_CHANGED');
  if (signal?.aborted) throw failure('ABORTED');
  return stamp(info);
}

/** Read only a path already authenticated by the native host. The digest pins
 * this installation, not a PID. Never use a model-provided executable path. */
async function inspectAppUseApplication(identity, { signal } = {}) {
  const check = () => { if (signal?.aborted) throw failure('ABORTED'); };
  check();
  if (!identity || identity.persistable !== true || typeof identity.bundleId !== 'string' || !identity.bundleId ||
      !/^[a-f0-9]{64}$/.test(identity.authorizationId || '') || typeof identity.executablePath !== 'string' ||
      !path.isAbsolute(identity.executablePath) || identity.executablePath.includes('\0')) throw failure('APP_USE_APPLICATION_UNTRUSTED');
  const resolved = await fs.promises.realpath(identity.executablePath);
  if (resolved !== identity.executablePath) throw failure('APP_USE_INSTALLATION_CHANGED');
  const handle = await fs.promises.open(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > 1024n * 1024n * 1024n || (before.mode & 0o111n) === 0n) {
      throw failure('APP_USE_APPLICATION_UNTRUSTED');
    }
    const digest = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    while (true) {
      check();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      offset += bytesRead; digest.update(buffer.subarray(0, bytesRead));
      if (offset > 1024 * 1024 * 1024) throw failure('APP_USE_INSTALLATION_CHANGED');
    }
    check();
    const after = await handle.stat({ bigint: true });
    const current = await fs.promises.lstat(resolved, { bigint: true });
    if (stamp(before) !== stamp(after) || stamp(before) !== stamp(current) || BigInt(offset) !== before.size ||
        current.isSymbolicLink() || await fs.promises.realpath(resolved) !== resolved) throw failure('APP_USE_INSTALLATION_CHANGED');
    return { bundleId: identity.bundleId, executablePath: resolved, authorizationId: identity.authorizationId,
      persistable: true, installationDigest: crypto.createHash('sha256').update(JSON.stringify([
        resolved, identity.bundleId, identity.authorizationId, stamp(before), digest.digest('hex')])).digest('hex') };
  } finally { await handle.close(); }
}

module.exports = { inspectAppUseApplication, readAppUseInstallationStamp };
