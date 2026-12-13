'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { fingerprintBundle } = require('../vendor/dsh-magpie-openbot/src/bundle-fingerprint');
const { canonical, CATALOG_SCHEMA, MANIFEST_SCHEMA } = require('../src/desktop-plugin-contract');
const emptyInput = { type: 'object', properties: {}, additionalProperties: false };
function manifest(version = '1.0.0', extra = {}) {
  return { schema: MANIFEST_SCHEMA, id: 'example', name: 'Fixture extension', version,
    hostApi: '^1.0.0', platforms: ['darwin', 'linux', 'win32'], architectures: ['arm64', 'x64'], minimumOS: {},
    runtime: { kind: 'node-process', node: '>=22 <26', nativeAddons: false }, entry: 'worker.cjs', dataVersion: 1,
    capabilities: ['example.read'], contributions: { tools: [{ id: 'example.read', title: 'Read', method: 'read', input: emptyInput, capabilities: ['example.read'] }], actions: [], settings: [], panels: [] }, nativeHelpers: [], ...extra };
}
function keys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, keys: [{ id: 'test-key', publisher: 'test-publisher', publicKey: publicKey.export({ type: 'spki', format: 'pem' }), artifactOrigins: ['https://example.org'], pluginIds: ['example'], channels: ['stable'] }] };
}
function sign(privateKey, releases, overrides = {}, at = Date.now()) {
  const value = { schema: CATALOG_SCHEMA, keyId: 'test-key', payload: { publisher: 'test-publisher', channel: 'stable', sequence: 1, issuedAt: at - 1000, expiresAt: at + 3600000, releases, minimumVersions: {}, revocations: [], ...overrides } };
  return { ...value, signature: crypto.sign(null, Buffer.from(canonical(value)), privateKey).toString('base64') };
}
function unlock(dir) { for (const name of fs.readdirSync(dir)) { const p = path.join(dir,name), s=fs.lstatSync(p); if(s.isDirectory()&&!s.isSymbolicLink()){fs.chmodSync(p,0o700);unlock(p);} } }
async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dpk-')));
  const cleanup = [];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); unlock(root); fs.rmSync(root, { recursive: true, force: true }); });
  const signing = keys();
  function archive(version, options = {}) {
    const base = path.join(root, 'v-' + version + '-' + crypto.randomUUID()), pkg = path.join(base, 'package'); fs.mkdirSync(pkg, { recursive: true });
    const m = manifest(version, options.manifest);
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openbot/example', version, main: './worker.cjs', dsh: { bundle: { patch: 'patch.yml' } } }));
    fs.writeFileSync(path.join(pkg, 'desktop-plugin.json'), JSON.stringify(m)); fs.writeFileSync(path.join(pkg, 'patch.yml'), '{}\n');
    fs.writeFileSync(path.join(pkg, 'worker.cjs'), options.code || 'exports.createPlugin = async () => ({ invoke: async () => "' + version + '", close: async () => {} });');
    for (const [name, bytes] of Object.entries(options.files || {})) {
      if (!/^(?:renderer\/)?[a-z][a-z0-9.-]*$/.test(name)) throw new Error('Invalid fixture filename');
      const destination = path.join(pkg, name);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, bytes);
    }
    if (options.helper) fs.writeFileSync(path.join(pkg, 'helper'), options.helper);
    const file = path.join(base, 'plugin.tgz'); execFileSync('tar', ['--format=ustar', '-czf', file, '-C', base, 'package']);
    const bytes = fs.readFileSync(file), release = { manifest: m, packageName: '@openbot/example', artifact: { url: 'https://example.org/' + version + '.tgz', bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bundleSha256: fingerprintBundle(pkg).sha256 } };
    return { release, file, pkg };
  }
  return { root, home: path.join(root, 'home'), cleanup, ...signing, archive,
    sign: (releases, overrides, at) => sign(signing.privateKey, releases, overrides, at) };
}
module.exports = { manifest, keys, sign, fixture, emptyInput };
