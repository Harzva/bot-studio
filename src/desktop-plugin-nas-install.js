'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyCatalog, assertCompatible } = require('./desktop-plugin-contract');
const KEY_ID = 'openbot-nas-2026-10';
const PUBLISHER = 'openbot-nas';
const fail = message => Object.assign(new Error(message), { code: 'DESKTOP_PLUGIN_NAS_IMPORT' });
function scopedTrust(trust) {
  const key = trust?.keys?.find(key => key.id === KEY_ID);
  if (!key || key.publisher !== PUBLISHER || key.pluginIds?.length !== 1 || key.pluginIds[0] !== 'nas' || !key.channels?.includes('stable')) throw fail('The host must explicitly trust the scoped NAS publisher');
  return { schema: 1, keys: [key], catalogs: [] };
}
function boundedFile(file, maximum) {
  if (!path.isAbsolute(file || '')) throw fail('Local plugin paths must be absolute');
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) throw fail('Unsafe or oversized local plugin file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) throw fail('Local plugin file changed during open');
    const buffer = Buffer.alloc(opened.size + 1); let length = 0;
    while (length < buffer.length) { const count = fs.readSync(fd, buffer, length, buffer.length - length, null); if (!count) break; length += count; }
    const after = fs.lstatSync(file);
    if (length !== opened.size || after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw fail('Local plugin file changed during read');
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}
function checkLocalNas({ catalogFile, archive, trust, host } = {}) {
  const envelope = JSON.parse(boundedFile(catalogFile, 1024 * 1024).toString('utf8'));
  verifyCatalog(envelope, { keys: scopedTrust(trust).keys });
  if (envelope.keyId !== KEY_ID || envelope.payload.publisher !== PUBLISHER || envelope.payload.channel !== 'stable' || envelope.payload.releases.length !== 1 || envelope.payload.releases[0].manifest.id !== 'nas') throw fail('Local NAS imports require exactly one NAS release from the scoped publisher');
  const release = envelope.payload.releases[0];
  assertCompatible(release.manifest, host);
  const bytes = boundedFile(archive, 32 * 1024 * 1024);
  if (bytes.length !== release.artifact.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== release.artifact.sha256) throw fail('NAS archive size or digest differs from its signed release');
  return { envelope, release };
}
async function stageLocalNas(manager, input, { guard = () => {}, signal } = {}) {
  const current = () => { signal?.throwIfAborted(); guard(); };
  current();
  const { envelope, release } = checkLocalNas(input);
  current();
  await manager.service.acceptCatalog(envelope);
  current();
  const proposal = await manager.prepare('nas', manager.status('nas')?.installed ? 'update' : 'install', {
    sourcePath: input.archive, version: release.manifest.version, enabled: false, signal
  });
  try { current(); } catch (error) { manager.discard(proposal.token); throw error; }
  return proposal;
}
module.exports = { KEY_ID, PUBLISHER, scopedTrust, boundedFile, checkLocalNas, stageLocalNas };
