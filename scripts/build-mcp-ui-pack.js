#!/usr/bin/env node
'use strict';

// Builds and Ed25519-signs an immutable static mcp-ui-pack containing all 3 MCP App cards
// with all 4 canonical skins pre-inlined. Zero native binaries, zero Electron rebuild.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonical } = require('../src/desktop-plugin-contract');
const uiModule = require('../src/cli-bridge-mcp-ui');
const {
  PACK_SCHEMA,
  PACK_ID,
  OFFICIAL_PUBLISHER,
  OFFICIAL_KEY_ID,
  VALID_UI_SKINS,
  HOST_CARD_SPECS,
  computeReleaseDigest,
  verifyPackDirectory,
} = require('../src/mcp-ui-pack-resolver');

function readPrivateKeyFile(filePath) {
  const st = fs.lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) {
    throw new Error('Signing private key must be an owner-only (0600) regular file');
  }
  const key = crypto.createPrivateKey(fs.readFileSync(filePath));
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Signing private key must be Ed25519');
  }
  return key;
}

function buildMcpUiPack({
  outDir,
  version,
  privateKey,
  keyId = OFFICIAL_KEY_ID,
  builtAt = new Date().toISOString(),
  cardOverrides = null,
} = {}) {
  if (!outDir || !path.isAbsolute(outDir)) throw new Error('outDir must be an absolute path');
  if (typeof version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  const key = typeof privateKey === 'string' ? readPrivateKeyFile(privateKey) : privateKey;
  if (!key || key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('A valid Ed25519 private key is required');
  }

  const defaultHtmlBuilders = {
    'ui://openbot/bot-directory': () => uiModule.buildBotDirectoryHtml({ initialSkin: 'studio' }),
    'ui://openbot/task-status': () => uiModule.buildTaskStatusHtml({ initialSkin: 'studio' }),
    'ui://openbot/space-workspace': () => uiModule.buildSpaceWorkspaceHtml({ initialSkin: 'studio' }),
  };

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const cards = {};
  for (const [uri, spec] of Object.entries(HOST_CARD_SPECS)) {
    const html = cardOverrides && Object.hasOwn(cardOverrides, uri)
      ? cardOverrides[uri]
      : defaultHtmlBuilders[uri]();
    const buf = Buffer.from(html, 'utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const dest = path.join(outDir, spec.file);
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    cards[uri] = {
      file: spec.file,
      bytes: buf.length,
      sha256,
      payloadSchemaVersion: `${spec.schemaPrefix}${spec.maxMajor}`,
    };
  }

  const releaseDigest = computeReleaseDigest(cards);
  const manifest = {
    schema: PACK_SCHEMA,
    packId: PACK_ID,
    publisher: OFFICIAL_PUBLISHER,
    keyId,
    version,
    releaseDigest,
    builtAt,
    skins: [...VALID_UI_SKINS],
    cards,
  };

  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestText, { mode: 0o600 });
  const sig = crypto.sign(null, Buffer.from(canonical(manifest)), key).toString('base64');
  fs.writeFileSync(path.join(outDir, 'manifest.sig'), sig + '\n', { mode: 0o600 });

  const pubPem = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
  const verified = verifyPackDirectory(outDir, {
    expectedDigest: releaseDigest,
    trustKeys: [{ id: keyId, publisher: OFFICIAL_PUBLISHER, publicKey: pubPem, revoked: false }],
  });

  return {
    outDir,
    version,
    keyId,
    releaseDigest: verified.releaseDigest,
    cards: Object.fromEntries(
      Object.entries(verified.cards).map(([u, c]) => [u, { file: c.file, bytes: c.bytes, sha256: c.sha256, payloadSchemaVersion: c.payloadSchemaVersion }])
    ),
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') opts.outDir = path.resolve(argv[++i]);
    else if (a === '--version') opts.version = argv[++i];
    else if (a === '--key') opts.privateKey = path.resolve(argv[++i]);
    else if (a === '--key-id') opts.keyId = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help || !opts.outDir || !opts.version || !opts.privateKey) {
      process.stdout.write('Usage: node scripts/build-mcp-ui-pack.js --out <absDir> --version <semver> --key <ed25519-priv.pem> [--key-id openbot-desktop-2026-10]\n');
      process.exit(opts.help ? 0 : 1);
    }
    const receipt = buildMcpUiPack(opts);
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`build-mcp-ui-pack failed: ${err?.message || err}\n`);
    process.exit(1);
  }
}

module.exports = { buildMcpUiPack };
