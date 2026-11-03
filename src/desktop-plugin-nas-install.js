'use strict';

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
const { boundedFile } = require('./desktop-plugin-local-install');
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
