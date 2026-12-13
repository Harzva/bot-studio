'use strict';

// Unified L0 Content-Addressed Storage (CAS) + Ed25519 + State-Generation Pack Substrate.
// Consolidates Bot Studio's 10+ parallel market/pack installers onto a single atomic,
// fail-closed verification engine with 5 explicit pack kinds:
//   1. static-ui         (L2 pure static HTML/CSS/image bundles, e.g. mcp-ui, skin-materials, dsh-skins, mobile-web)
//   2. trusted-plugin    (L1 official openbot root-signed pure-JS workers + trusted renderer bundles)
//   3. declarative-asset (L2/L3 zero-code JSON/MD/CSS/SVG/PNG packs: roles, skills, SOP playbooks, RPA selectors)
//   4. sandboxed-ui      (L3 third-party iframe sandbox="allow-scripts" cards/panels, zero preload/worker)
//   5. native-runtime    (Isolated heavy addon packs like cua / local-voice with strict Node ABI preflight)
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const semver = require('semver');
const {
  HOST_API_VERSION,
  FORBIDDEN_PATCH_FILENAME,
  plain,
  canonical,
  fields,
  id: validateId,
  relative: validateRelativePath,
  validateUiSlots,
  RENDERER_ASSET_KEY,
} = require('./desktop-plugin-contract');
const {
  auditSandboxedBundleHtml,
  auditSandboxedScript,
} = require('./sandboxed-slot-bridge');
const { readPinnedPluginFile } = require('./plugin-pinned-file');
const trustConfig = require('./desktop-plugin-trust.json');

const SUBSTRATE_SCHEMA = 'openbot.cas-pack/1';
const OFFICIAL_PUBLISHER = 'openbot';
const OFFICIAL_KEY_ID = RENDERER_ASSET_KEY;
const HASH_RE = /^[a-f0-9]{64}$/;
const SIG_B64_RE = /^[A-Za-z0-9+/]{86}==$/;
const RELEASE_LINK_RE = /^releases\/([a-f0-9]{64})$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_PACK_FILES = 1024;
const MAX_ASSET_FILE_BYTES = 32 * 1024 * 1024;

const PACK_KINDS = Object.freeze([
  'static-ui',
  'trusted-plugin',
  'declarative-asset',
  'sandboxed-ui',
  'native-runtime',
]);

// Canonical mapping of all legacy market/pack modules into the unified substrate.
const LEGACY_MARKET_CONSOLIDATION_MAP = Object.freeze({
  'mcp-ui-pack': 'static-ui',
  'skin-material-packs': 'static-ui',
  'dsh-skins': 'static-ui',
  'desktop-plugin-manager': 'trusted-plugin',
  'desktop-capture-plugin-manager': 'trusted-plugin',
  'office-runtime-manager': 'trusted-plugin',
  'agent-plugin-manager': 'trusted-plugin',
  'market-source': 'declarative-asset',
  'profile-package-market': 'declarative-asset',
  'team-bot-market': 'declarative-asset',
  'game-market': 'sandboxed-ui',
  'optional-runtime-pack-manager': 'native-runtime',
});

const EXTENSIONS_BY_KIND = Object.freeze({
  'static-ui': new Set(['.html', '.css', '.json', '.svg', '.webp', '.png', '.jpg', '.jpeg', '.woff2']),
  'trusted-plugin': new Set(['.js', '.cjs', '.mjs', '.json', '.css', '.html', '.svg', '.webp', '.png', '.md']),
  'declarative-asset': new Set(['.json', '.md', '.css', '.svg', '.webp', '.png', '.txt']),
  'sandboxed-ui': new Set(['.html', '.css', '.js', '.json', '.svg', '.webp', '.png', '.md']),
  'native-runtime': null, // Validated via exact manifest file pins + Node ABI preflight
});

const NATIVE_BINARY_EXTS = new Set(['.node', '.dylib', '.so', '.dll', '.exe', '.pkg', '.dmg', '.app', '.bin']);

function fail(code, message, extra = {}) {
  throw Object.assign(new Error(message), { code, ...extra });
}

function defaultPacksRoot() {
  return path.join(os.homedir(), '.openbot', 'packs');
}

function defaultStateRoot() {
  return path.join(os.homedir(), '.openbot', 'state', 'plugins');
}

function defaultOfficialTrustKeys() {
  const keys = Array.isArray(trustConfig?.keys) ? trustConfig.keys : [];
  return Object.freeze(
    keys
      .filter(k => k && !k.revoked && k.publisher === OFFICIAL_PUBLISHER && k.id === OFFICIAL_KEY_ID)
      .map(k => Object.freeze({ id: k.id, publisher: k.publisher, publicKey: k.publicKey, revoked: false }))
  );
}

function hasBinaryMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const u32 = buf.readUInt32BE(0);
  if (u32 === 0x7f454c46 || u32 === 0xfeedface || u32 === 0xfeedfacf ||
      u32 === 0xcefaedfe || u32 === 0xcffaedfe || u32 === 0xcafebabe ||
      u32 === 0xbebafeca) {
    return true;
  }
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true;
  return false;
}

function assertValidPackKind(packKind) {
  if (typeof packKind !== 'string' || !PACK_KINDS.includes(packKind)) {
    fail('CAS_PACK_INVALID_KIND', `Unsupported packKind: ${String(packKind)}`);
  }
  return packKind;
}

function computeFilesDigest(filesSpec, meta = {}) {
  const normalizedFiles = {};
  for (const rel of Object.keys(filesSpec).sort()) {
    normalizedFiles[rel] = {
      bytes: filesSpec[rel].bytes,
      sha256: filesSpec[rel].sha256,
    };
  }
  return crypto.createHash('sha256').update(canonical({
    packKind: meta.packKind,
    packId: meta.packId,
    version: meta.version,
    stateSchemaMajor: meta.stateSchemaMajor,
    files: normalizedFiles,
  })).digest('hex');
}

function checkNativeRuntimeAbi(runtime, hostRuntime = {}) {
  const hostNode = hostRuntime.node || process.versions.node;
  const hostAbi = String(hostRuntime.abiModules ?? process.versions.modules ?? '');
  const hostPlatform = hostRuntime.platform || process.platform;
  const hostArch = hostRuntime.arch || process.arch;

  if (!runtime || typeof runtime !== 'object') {
    return { compatible: false, code: 'CAS_NATIVE_ABI_MISMATCH', reason: 'Missing native runtime metadata' };
  }
  if (Array.isArray(runtime.platforms) && !runtime.platforms.includes(hostPlatform)) {
    return { compatible: false, code: 'CAS_NATIVE_ABI_MISMATCH', reason: `Platform ${hostPlatform} not supported` };
  }
  if (Array.isArray(runtime.architectures) && !runtime.architectures.includes(hostArch)) {
    return { compatible: false, code: 'CAS_NATIVE_ABI_MISMATCH', reason: `Architecture ${hostArch} not supported` };
  }
  if (typeof runtime.node !== 'string' || !semver.validRange(runtime.node) || runtime.node === '*' || !semver.satisfies(hostNode, runtime.node)) {
    return { compatible: false, code: 'CAS_NATIVE_ABI_MISMATCH', reason: `Host Node ${hostNode} outside supported range ${runtime.node}` };
  }
  if (runtime.abiModules !== undefined && runtime.abiModules !== null) {
    const allowed = Array.isArray(runtime.abiModules) ? runtime.abiModules.map(String) : [String(runtime.abiModules)];
    if (!allowed.includes(hostAbi)) {
      return {
        compatible: false,
        code: 'CAS_NATIVE_ABI_MISMATCH',
        reason: `Host Node ABI module version ${hostAbi} does not match pack ABI [${allowed.join(', ')}]`,
      };
    }
  }
  return { compatible: true, hostNode, hostAbi, hostPlatform, hostArch };
}

function readPrivateFile(filePath, maxBytes, code = 'CAS_PACK_READ_FAILED') {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > maxBytes) {
      fail(code, `Unsafe regular file metadata: ${path.basename(filePath)}`);
    }
    if (process.getuid && st.uid !== process.getuid()) {
      fail('CAS_PACK_UNSAFE_OWNER', `File owner mismatch: ${path.basename(filePath)}`);
    }
    if (st.mode & 0o002) {
      fail('CAS_PACK_UNSAFE_MODE', `World-writable file rejected: ${path.basename(filePath)}`);
    }
    const buf = Buffer.alloc(st.size + 1);
    let len = 0;
    while (len < buf.length) {
      const n = fs.readSync(fd, buf, len, buf.length - len, null);
      if (!n) break;
      len += n;
    }
    if (len !== st.size) fail(code, `Concurrent file mutation detected: ${path.basename(filePath)}`);
    return buf.subarray(0, len);
  } catch (err) {
    if (err?.code?.startsWith('CAS_')) throw err;
    fail(code, `Failed reading ${path.basename(filePath)}: ${err?.code || err?.message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function listAllRegularFiles(rootDir) {
  const results = [];
  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.toLowerCase() === FORBIDDEN_PATCH_FILENAME) {
        fail('CORDIS_PATCH_FORBIDDEN', `cordis.patch.yml monkey-patches are strictly forbidden in CAS packs: ${relPrefix}${ent.name}`, {
          patchPath: `${relPrefix}${ent.name}`,
        });
      }
      if (ent.isSymbolicLink()) {
        fail('CAS_PACK_SYMLINK_FORBIDDEN', `Symlink forbidden inside CAS pack: ${relPrefix}${ent.name}`);
      }
      const abs = path.join(currentDir, ent.name);
      const rel = relPrefix + ent.name;
      if (ent.isDirectory()) {
        if (ent.name === '.git' || ent.name === 'node_modules') {
          fail('CAS_PACK_UNSAFE_DIR', `Disallowed directory inside CAS pack: ${rel}`);
        }
        walk(abs, rel + '/');
      } else if (ent.isFile()) {
        results.push({ rel, abs });
        if (results.length > MAX_PACK_FILES) {
          fail('CAS_PACK_TOO_MANY_FILES', `Pack exceeds ${MAX_PACK_FILES} file limit`);
        }
      } else {
        fail('CAS_PACK_UNEXPECTED_ENTRY', `Special filesystem entry forbidden: ${rel}`);
      }
    }
  }
  walk(rootDir, '');
  return results;
}

function validatePackDirectory(packDir) {
  const dirStat = fs.lstatSync(packDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    fail('CAS_PACK_UNSAFE_DIR', 'Pack directory must be a real directory');
  }
  if (process.getuid && dirStat.uid !== process.getuid()) {
    fail('CAS_PACK_UNSAFE_OWNER', 'Pack directory owner mismatch');
  }
  if (dirStat.mode & 0o002) {
    fail('CAS_PACK_UNSAFE_MODE', 'World-writable pack directory rejected');
  }
  const files = listAllRegularFiles(packDir);
  return { ok: true, packDir, files };
}

function assertKindFileSafety(packKind, relPath, buf) {
  if (path.posix.basename(relPath).toLowerCase() === FORBIDDEN_PATCH_FILENAME) {
    fail('CORDIS_PATCH_FORBIDDEN', `cordis.patch.yml monkey-patches are strictly forbidden in CAS packs: ${relPath}`, {
      patchPath: relPath,
    });
  }
  const ext = path.extname(relPath).toLowerCase();
  if (packKind !== 'native-runtime') {
    if (NATIVE_BINARY_EXTS.has(ext) || hasBinaryMagic(buf)) {
      fail('CAS_PACK_BINARY_FORBIDDEN', `Native binary forbidden in ${packKind} pack: ${relPath}`);
    }
    const allowed = EXTENSIONS_BY_KIND[packKind];
    if (allowed && !allowed.has(ext)) {
      fail('CAS_PACK_DISALLOWED_EXT', `Extension ${ext || '(none)'} disallowed in ${packKind} pack: ${relPath}`);
    }
  }
  if (packKind === 'static-ui') {
    if (ext === '.html') {
      const text = buf.toString('utf8');
      if (/<script\b[^>]*\bsrc\s*=/i.test(text) || /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:|\/\/)/i.test(text)) {
        fail('CAS_PACK_CSP_VIOLATION', `External script/stylesheet URL forbidden in ${relPath}`);
      }
    }
  }
  if (packKind === 'sandboxed-ui') {
    if (ext === '.html') {
      const audit = auditSandboxedBundleHtml(buf, relPath);
      if (!audit.ok) {
        const isCsp = audit.violations.some(v => v.code === 'SANDBOX_EXTERNAL_SCRIPT' || v.code === 'SANDBOX_EXTERNAL_STYLE');
        fail(
          isCsp ? 'CAS_PACK_CSP_VIOLATION' : 'CAS_PACK_SANDBOX_VIOLATION',
          `${audit.violations[0].message} (${relPath})`,
          { violations: audit.violations }
        );
      }
    } else if (ext === '.js') {
      const audit = auditSandboxedScript(buf, relPath);
      if (!audit.ok) {
        fail('CAS_PACK_SANDBOX_VIOLATION', `${audit.violations[0].message} (${relPath})`, {
          violations: audit.violations,
        });
      }
    }
  }
  if (packKind === 'declarative-asset' && ext === '.json') {
    try {
      plain(JSON.parse(buf.toString('utf8')));
    } catch (_) {
      fail('CAS_PACK_INVALID_ASSET', `Invalid declarative JSON asset: ${relPath}`);
    }
  }
}

function validateCasManifest(raw) {
  const m = plain(raw);
  canonical(m);
  const req = ['schema', 'packKind', 'packId', 'publisher', 'keyId', 'version', 'stateSchemaMajor', 'releaseDigest', 'builtAt', 'files'];
  fields(m, [...req, 'runtime', 'capabilities', 'slotContributions', 'csp', 'hostApi', 'uiSlots'], req);
  if (m.schema !== SUBSTRATE_SCHEMA) fail('CAS_PACK_INVALID_MANIFEST', `Unknown CAS pack schema: ${m.schema}`);
  assertValidPackKind(m.packKind);
  validateId(m.packId);
  validateId(m.publisher);
  validateId(m.keyId);
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) {
    fail('CAS_PACK_INVALID_MANIFEST', `Invalid semver version: ${m.version}`);
  }
  if (!Number.isSafeInteger(m.stateSchemaMajor) || m.stateSchemaMajor < 1 || m.stateSchemaMajor > 999) {
    fail('CAS_PACK_INVALID_MANIFEST', `Invalid stateSchemaMajor: ${m.stateSchemaMajor}`);
  }
  if (typeof m.releaseDigest !== 'string' || !HASH_RE.test(m.releaseDigest)) {
    fail('CAS_PACK_INVALID_MANIFEST', 'Invalid releaseDigest');
  }
  if (typeof m.builtAt !== 'string' || !Number.isFinite(Date.parse(m.builtAt))) {
    fail('CAS_PACK_INVALID_MANIFEST', 'Invalid builtAt timestamp');
  }
  if (m.hostApi !== undefined) {
    if (typeof m.hostApi !== 'string' || m.hostApi.length > 100 || !semver.validRange(m.hostApi) || m.hostApi === '*') {
      fail('CAS_PACK_INVALID_MANIFEST', `Invalid hostApi range: ${String(m.hostApi)}`);
    }
    if (!semver.satisfies(HOST_API_VERSION, m.hostApi)) {
      fail('CAS_PACK_HOST_API_INCOMPATIBLE', `Pack hostApi "${m.hostApi}" is incompatible with host ${HOST_API_VERSION}`);
    }
  }
  if (m.packKind === 'trusted-plugin' && (m.publisher !== OFFICIAL_PUBLISHER || m.keyId !== OFFICIAL_KEY_ID)) {
    fail('CAS_PACK_UNTRUSTED', 'trusted-plugin packs require official openbot root publisher key');
  }
  if (m.packKind === 'native-runtime') {
    if (!m.runtime || typeof m.runtime !== 'object' || m.runtime.nativeAddons !== true) {
      fail('CAS_PACK_INVALID_MANIFEST', 'native-runtime packs must declare runtime.nativeAddons === true');
    }
  } else if (m.runtime && m.runtime.nativeAddons === true) {
    fail('CAS_PACK_BINARY_FORBIDDEN', `${m.packKind} packs cannot declare nativeAddons: true`);
  }

  if (!m.files || Array.isArray(m.files) || typeof m.files !== 'object' || Object.keys(m.files).length === 0) {
    fail('CAS_PACK_INVALID_MANIFEST', 'CAS pack manifest must declare at least one pinned file');
  }
  if (Object.keys(m.files).length > MAX_PACK_FILES) {
    fail('CAS_PACK_TOO_MANY_FILES', 'Manifest exceeds maximum file count');
  }
  for (const [rel, pin] of Object.entries(m.files)) {
    validateRelativePath(rel);
    if (path.posix.basename(rel).toLowerCase() === FORBIDDEN_PATCH_FILENAME) {
      fail('CORDIS_PATCH_FORBIDDEN', `cordis.patch.yml cannot appear in manifest.files: ${rel}`, { patchPath: rel });
    }
    if (rel === 'manifest.json' || rel === 'manifest.sig') {
      fail('CAS_PACK_INVALID_MANIFEST', `Reserved filename cannot appear in manifest.files: ${rel}`);
    }
    fields(pin, ['bytes', 'sha256']);
    if (!Number.isSafeInteger(pin.bytes) || pin.bytes < 1 || pin.bytes > MAX_ASSET_FILE_BYTES || !HASH_RE.test(pin.sha256)) {
      fail('CAS_PACK_INVALID_MANIFEST', `Invalid file pin for ${rel}`);
    }
  }

  if (m.uiSlots !== undefined) {
    if (m.packKind !== 'sandboxed-ui') {
      fail('CAS_PACK_INVALID_MANIFEST', `uiSlots declarations are only valid for sandboxed-ui packs (got ${m.packKind})`);
    }
    const slots = validateUiSlots(m.uiSlots);
    for (const slot of slots) {
      if (!Object.hasOwn(m.files, slot.entry)) {
        fail('CAS_PACK_INVALID_MANIFEST', `uiSlot entry "${slot.entry}" must be pinned in manifest.files`);
      }
    }
  }

  const computed = computeFilesDigest(m.files, m);
  if (computed !== m.releaseDigest) {
    fail('CAS_PACK_DIGEST_MISMATCH', 'Manifest releaseDigest does not match canonical file pins');
  }
  return m;
}

function buildSignedPack({
  outDir,
  packKind,
  packId,
  version,
  stateSchemaMajor = 1,
  files,
  runtime = undefined,
  capabilities = undefined,
  slotContributions = undefined,
  hostApi = undefined,
  uiSlots = undefined,
  privateKey,
  keyId = OFFICIAL_KEY_ID,
  publisher = OFFICIAL_PUBLISHER,
  builtAt = new Date().toISOString(),
} = {}) {
  assertValidPackKind(packKind);
  validateId(packId);
  if (!outDir || !path.isAbsolute(outDir)) fail('CAS_PACK_INVALID_ARG', 'outDir must be absolute');
  if (!files || typeof files !== 'object' || Object.keys(files).length === 0) {
    fail('CAS_PACK_INVALID_ARG', 'files map is required');
  }
  if (!privateKey || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    fail('CAS_PACK_INVALID_ARG', 'Ed25519 privateKey is required');
  }

  for (const rel of Object.keys(files)) {
    validateRelativePath(rel);
    if (path.posix.basename(rel).toLowerCase() === FORBIDDEN_PATCH_FILENAME) {
      fail('CORDIS_PATCH_FORBIDDEN', `cordis.patch.yml is strictly forbidden in CAS packs: ${rel}`, { patchPath: rel });
    }
  }

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const filePins = {};
  for (const [rel, rawContent] of Object.entries(files)) {
    validateRelativePath(rel);
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8');
    assertKindFileSafety(packKind, rel, buf);
    const abs = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, buf, { mode: 0o600 });
    filePins[rel] = {
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  }

  const releaseDigest = computeFilesDigest(filePins, { packKind, packId, version, stateSchemaMajor });
  const manifest = {
    schema: SUBSTRATE_SCHEMA,
    packKind,
    packId,
    publisher,
    keyId,
    version,
    stateSchemaMajor,
    releaseDigest,
    builtAt,
    files: filePins,
    ...(runtime !== undefined ? { runtime } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(slotContributions !== undefined ? { slotContributions } : {}),
    ...(hostApi !== undefined ? { hostApi } : {}),
    ...(uiSlots !== undefined ? { uiSlots } : {}),
  };
  validateCasManifest(manifest);

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  const sig = crypto.sign(null, Buffer.from(canonical(manifest)), privateKey).toString('base64');
  fs.writeFileSync(path.join(outDir, 'manifest.sig'), sig + '\n', { mode: 0o600 });

  return { outDir, packKind, packId, version, stateSchemaMajor, releaseDigest, fileCount: Object.keys(filePins).length };
}

function verifyPack({
  packDir,
  expectedDigest = null,
  expectedKind = null,
  expectedId = null,
  trustKeys = defaultOfficialTrustKeys(),
  hostRuntime = {},
  checkAbi = true,
} = {}) {
  const { files: diskFiles } = validatePackDirectory(packDir);
  const manifestRaw = readPrivateFile(path.join(packDir, 'manifest.json'), MAX_MANIFEST_BYTES);
  let parsed;
  try {
    parsed = JSON.parse(manifestRaw.toString('utf8'));
  } catch (_) {
    fail('CAS_PACK_INVALID_MANIFEST', 'manifest.json is not valid JSON');
  }
  const manifest = validateCasManifest(parsed);

  if (expectedKind && manifest.packKind !== expectedKind) {
    fail('CAS_PACK_KIND_MISMATCH', `Expected packKind ${expectedKind}, got ${manifest.packKind}`);
  }
  if (expectedId && manifest.packId !== expectedId) {
    fail('CAS_PACK_ID_MISMATCH', `Expected packId ${expectedId}, got ${manifest.packId}`);
  }
  if (expectedDigest && manifest.releaseDigest !== expectedDigest) {
    fail('CAS_PACK_DIGEST_MISMATCH', `Directory digest ${expectedDigest} != manifest ${manifest.releaseDigest}`);
  }

  // Exact file set bijection: zero undeclared extra files allowed on disk.
  const expectedSet = new Set(['manifest.json', 'manifest.sig', ...Object.keys(manifest.files)]);
  for (const f of diskFiles) {
    if (!expectedSet.has(f.rel)) {
      fail('CAS_PACK_UNEXPECTED_ENTRY', `Undeclared file in CAS pack: ${f.rel}`);
    }
  }

  const sigText = readPrivateFile(path.join(packDir, 'manifest.sig'), 256, 'CAS_PACK_SIGNATURE_MISSING').toString('utf8').trim();
  if (!SIG_B64_RE.test(sigText)) {
    fail('CAS_PACK_SIGNATURE_INVALID', 'Malformed Ed25519 signature');
  }
  const trust = Array.isArray(trustKeys) && trustKeys.find(
    k => k && !k.revoked && k.id === manifest.keyId && k.publisher === manifest.publisher
  );
  if (!trust) {
    fail('CAS_PACK_UNTRUSTED', `Untrusted key ${manifest.publisher}/${manifest.keyId}`);
  }
  let publicKey;
  try {
    publicKey = crypto.createPublicKey(trust.publicKey);
  } catch (_) {
    fail('CAS_PACK_UNTRUSTED', 'Invalid trusted Ed25519 public key');
  }
  if (publicKey.asymmetricKeyType !== 'ed25519' ||
      !crypto.verify(null, Buffer.from(canonical(manifest)), publicKey, Buffer.from(sigText, 'base64'))) {
    fail('CAS_PACK_SIGNATURE_INVALID', 'Ed25519 signature verification failed');
  }

  if (manifest.packKind === 'native-runtime' && checkAbi) {
    const abi = checkNativeRuntimeAbi(manifest.runtime, hostRuntime);
    if (!abi.compatible) {
      fail(abi.code, abi.reason, { packId: manifest.packId, suspendedOnlyThisPack: true });
    }
  }

  const verifiedFiles = {};
  for (const [rel, pin] of Object.entries(manifest.files)) {
    const abs = path.join(packDir, rel);
    let data;
    try {
      data = readPinnedPluginFile(abs, pin);
    } catch (err) {
      fail('CAS_PACK_INTEGRITY_FAILED', `File integrity failed for ${rel}: ${err?.message || err}`);
    }
    assertKindFileSafety(manifest.packKind, rel, data);
    verifiedFiles[rel] = data;
  }

  return Object.freeze({
    manifest,
    packDir,
    packKind: manifest.packKind,
    packId: manifest.packId,
    version: manifest.version,
    stateSchemaMajor: manifest.stateSchemaMajor,
    releaseDigest: manifest.releaseDigest,
    files: Object.freeze(verifiedFiles),
  });
}

function fsyncPath(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicFlipSymlink(unitRoot, releaseDigest) {
  if (!HASH_RE.test(releaseDigest)) fail('CAS_PACK_INVALID_ARG', `Invalid releaseDigest: ${releaseDigest}`);
  const target = `releases/${releaseDigest}`;
  const tmpLink = path.join(unitRoot, `.current.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  const currentLink = path.join(unitRoot, 'current');
  fs.symlinkSync(target, tmpLink);
  try {
    fs.renameSync(tmpLink, currentLink);
  } catch (err) {
    try { fs.unlinkSync(tmpLink); } catch (_) {}
    throw err;
  }
  return { currentLink, target };
}

function installPack({
  fromDir,
  packsRoot = defaultPacksRoot(),
  trustKeys = defaultOfficialTrustKeys(),
  hostRuntime = {},
} = {}) {
  const src = path.resolve(fromDir);
  const pre = verifyPack({ packDir: src, trustKeys, hostRuntime });
  const unitRoot = path.join(packsRoot, pre.packKind, pre.packId);
  const releasesRoot = path.join(unitRoot, 'releases');
  fs.mkdirSync(releasesRoot, { recursive: true, mode: 0o700 });

  const finalDir = path.join(releasesRoot, pre.releaseDigest);
  if (!fs.existsSync(finalDir)) {
    const stageDir = path.join(releasesRoot, `.stage.${pre.releaseDigest.slice(0, 12)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(stageDir, { mode: 0o700 });
    try {
      const allRel = ['manifest.json', 'manifest.sig', ...Object.keys(pre.manifest.files)];
      for (const rel of allRel) {
        const dest = path.join(stageDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(src, rel), dest, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dest, 0o400);
        fsyncPath(dest);
      }
      verifyPack({ packDir: stageDir, expectedDigest: pre.releaseDigest, expectedKind: pre.packKind, expectedId: pre.packId, trustKeys, hostRuntime });
      fs.renameSync(stageDir, finalDir);
    } catch (err) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
  } else {
    verifyPack({ packDir: finalDir, expectedDigest: pre.releaseDigest, expectedKind: pre.packKind, expectedId: pre.packId, trustKeys, hostRuntime });
  }

  let previousDigest = null;
  try {
    const m = RELEASE_LINK_RE.exec(fs.readlinkSync(path.join(unitRoot, 'current')));
    if (m) previousDigest = m[1];
  } catch (_) {}

  const flipped = atomicFlipSymlink(unitRoot, pre.releaseDigest);
  return {
    ok: true,
    packKind: pre.packKind,
    packId: pre.packId,
    version: pre.version,
    stateSchemaMajor: pre.stateSchemaMajor,
    releaseDigest: pre.releaseDigest,
    previousDigest,
    currentTarget: flipped.target,
  };
}

function rollbackPack({
  packKind,
  packId,
  releaseDigest,
  packsRoot = defaultPacksRoot(),
  trustKeys = defaultOfficialTrustKeys(),
  hostRuntime = {},
} = {}) {
  assertValidPackKind(packKind);
  validateId(packId);
  if (!HASH_RE.test(releaseDigest || '')) fail('CAS_PACK_INVALID_ARG', 'Invalid rollback releaseDigest');
  const unitRoot = path.join(packsRoot, packKind, packId);
  const targetDir = path.join(unitRoot, 'releases', releaseDigest);
  const verified = verifyPack({ packDir: targetDir, expectedDigest: releaseDigest, expectedKind: packKind, expectedId: packId, trustKeys, hostRuntime });
  const flipped = atomicFlipSymlink(unitRoot, releaseDigest);
  return {
    ok: true,
    packKind,
    packId,
    version: verified.version,
    stateSchemaMajor: verified.stateSchemaMajor,
    releaseDigest,
    currentTarget: flipped.target,
  };
}

// Generational state directory: ~/.openbot/state/plugins/<packId>/s<stateSchemaMajor>/
// Guarantees atomic symlink rollbacks never crash on forward-incompatible state schemas.
function resolvePluginStateDir({ stateRoot = defaultStateRoot(), packId, stateSchemaMajor = 1, create = true } = {}) {
  validateId(packId);
  if (!Number.isSafeInteger(stateSchemaMajor) || stateSchemaMajor < 1 || stateSchemaMajor > 999) {
    fail('CAS_STATE_INVALID_MAJOR', `Invalid stateSchemaMajor: ${stateSchemaMajor}`);
  }
  const root = path.resolve(stateRoot);
  const target = path.join(root, packId, `s${stateSchemaMajor}`);
  if (create) {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  }
  if (fs.existsSync(target)) {
    const st = fs.lstatSync(target);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077)) {
      fail('CAS_STATE_UNSAFE_DIR', `Plugin state directory must be owner-private (0700): ${target}`);
    }
  }
  return target;
}

function createUnifiedCasPackSubstrate({
  packsRoot = defaultPacksRoot(),
  stateRoot = defaultStateRoot(),
  trustKeys = defaultOfficialTrustKeys(),
  hostRuntime = {},
} = {}) {
  const cache = new Map();

  function resolveActive(packKind, packId) {
    assertValidPackKind(packKind);
    validateId(packId);
    const unitRoot = path.join(packsRoot, packKind, packId);
    const currentLink = path.join(unitRoot, 'current');
    let linkTarget;
    try {
      linkTarget = fs.readlinkSync(currentLink);
    } catch (err) {
      if (err?.code === 'ENOENT') return { active: false, status: 'not-installed', packKind, packId };
      return { active: false, status: 'failed-closed', code: 'CAS_PACK_BAD_SYMLINK', packKind, packId, error: err?.message };
    }
    const m = RELEASE_LINK_RE.exec(linkTarget);
    if (!m) {
      return { active: false, status: 'failed-closed', code: 'CAS_PACK_UNSAFE_SYMLINK', packKind, packId, error: `Unsafe target ${linkTarget}` };
    }
    const digest = m[1];
    const cacheKey = `${packKind}/${packId}`;
    const hit = cache.get(cacheKey);
    if (hit && hit.releaseDigest === digest) {
      return { active: true, cached: true, ...hit };
    }
    try {
      const verified = verifyPack({
        packDir: path.join(unitRoot, 'releases', digest),
        expectedDigest: digest,
        expectedKind: packKind,
        expectedId: packId,
        trustKeys,
        hostRuntime,
      });
      const entry = {
        ...verified,
        stateDir: resolvePluginStateDir({ stateRoot, packId, stateSchemaMajor: verified.stateSchemaMajor, create: true }),
      };
      cache.set(cacheKey, entry);
      return { active: true, cached: false, ...entry };
    } catch (err) {
      return {
        active: false,
        status: err?.code === 'CAS_NATIVE_ABI_MISMATCH' ? 'suspended-abi-mismatch' : 'failed-closed',
        code: err?.code || 'CAS_PACK_VERIFY_FAILED',
        packKind,
        packId,
        releaseDigest: digest,
        error: String(err?.message || err),
        hostUnaffected: true,
      };
    }
  }

  return Object.freeze({
    packsRoot,
    stateRoot,
    installPack: opts => installPack({ packsRoot, trustKeys, hostRuntime, ...opts }),
    rollbackPack: opts => rollbackPack({ packsRoot, trustKeys, hostRuntime, ...opts }),
    resolveActive,
    resolveStateDir: (packId, stateSchemaMajor, create = true) =>
      resolvePluginStateDir({ stateRoot, packId, stateSchemaMajor, create }),
    clearCache: () => cache.clear(),
  });
}

module.exports = {
  SUBSTRATE_SCHEMA,
  PACK_KINDS,
  OFFICIAL_PUBLISHER,
  OFFICIAL_KEY_ID,
  LEGACY_MARKET_CONSOLIDATION_MAP,
  defaultPacksRoot,
  defaultStateRoot,
  defaultOfficialTrustKeys,
  computeFilesDigest,
  checkNativeRuntimeAbi,
  validatePackDirectory,
  validateCasManifest,
  buildSignedPack,
  verifyPack,
  installPack,
  rollbackPack,
  resolvePluginStateDir,
  createUnifiedCasPackSubstrate,
};
