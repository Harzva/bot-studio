'use strict';

// Offline NAS package preparation. Reuses the existing publisher key and sealed
// desktop-plugin format; never publishes, generates keys, or activates a plugin.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pack, sign } = require('./desktop-plugin-release.cjs');
const { KEY_ID, PUBLISHER, scopedTrust, checkLocalNas, stageLocalNas } = require('../src/desktop-plugin-nas-install');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function prepareNas({ source, output, urlPrefix, keyFile, trustFile, sequence, lifetimeDays = 7 } = {}) {
  const selectedTrust = scopedTrust(readJson(trustFile));
  const manifest = readJson(path.join(source, 'desktop-plugin.json'));
  if (manifest.id !== 'nas' || !manifest.requiredHostCapabilities?.includes('nas.entry.v1')) throw new Error('NAS package must require the NAS host capability');
  const packed = pack(source, output, urlPrefix);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nas-sign-'));
  try {
    const selectedTrustFile = path.join(temporary, 'trust.json');
    fs.writeFileSync(selectedTrustFile, JSON.stringify(selectedTrust), { mode: 0o600, flag: 'wx' });
    const catalogFile = path.join(output, 'nas-desktop-plugin-catalog.json');
    const signed = sign({ keyFile, trustFile: selectedTrustFile, sequence, output: catalogFile, releaseFiles: [packed.file + '.release.json'], lifetimeDays });
    return { ...signed, archive: packed.file, archiveSha256: packed.release.artifact.sha256, bundleSha256: packed.release.artifact.bundleSha256, published: false };
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
if (require.main === module) {
  (async () => {
    const [operation, ...args] = process.argv.slice(2);
    let result;
    if (operation === 'prepare' && args.length === 7) {
      const [source, output, urlPrefix, keyFile, trustFile, sequence, lifetimeDays] = args;
      result = prepareNas({ source, output, urlPrefix, keyFile, trustFile, sequence: Number(sequence), lifetimeDays: Number(lifetimeDays) });
    } else if (operation === 'check' && args.length === 4) {
      const [catalogFile, archive, trustFile, hostFile] = args;
      const { envelope, release } = checkLocalNas({ catalogFile, archive, trust: readJson(trustFile), host: readJson(hostFile) });
      result = { publisher: envelope.payload.publisher, sequence: envelope.payload.sequence, plugin: release.manifest.id, version: release.manifest.version, archiveSha256: release.artifact.sha256, published: false };
    } else throw new Error('Usage: nas-plugin-release.cjs prepare SOURCE OUTPUT HTTPS_URL_PREFIX KEY TRUST SEQUENCE LIFETIME_DAYS | check CATALOG ARCHIVE TRUST HOST_JSON');
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  })().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}
module.exports = { KEY_ID, PUBLISHER, scopedTrust, checkLocalNas, stageLocalNas, prepareNas };
