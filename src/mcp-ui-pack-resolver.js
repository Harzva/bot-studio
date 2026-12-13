'use strict';

// Content-addressed, Ed25519-signed static MCP App UI pack resolver.
// Resolves ui://openbot/* cards from ~/.openbot/packs/mcp-ui/current -> releases/<releaseDigest>
// with microsecond readlink() caching, zero native binaries, per-card payloadSchemaVersion gates,
// and automatic fail-closed fallback to the compiled-in Seed UI inside app.asar.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { plain, canonical, fields } = require('./desktop-plugin-contract');
const { readPinnedPluginFile } = require('./plugin-pinned-file');
const trustConfig = require('./desktop-plugin-trust.json');

const PACK_SCHEMA = 'openbot.mcp-ui-pack/1';
const PACK_ID = 'mcp-ui';
const OFFICIAL_PUBLISHER = 'openbot';
const OFFICIAL_KEY_ID = 'openbot-desktop-2026-10';
const HASH_RE = /^[a-f0-9]{64}$/;
const SIG_B64_RE = /^[A-Za-z0-9+/]{86}==$/;
const RELEASE_LINK_RE = /^releases\/([a-f0-9]{64})$/;
const HTML_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}\.html$/;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_HTML_BYTES = 4 * 1024 * 1024;

const VALID_UI_SKINS = Object.freeze(['studio', 'kimi', 'rail', 'terminal']);
const SKIN_LABELS = Object.freeze({
  studio: 'Studio 经典',
  kimi: 'Kimi 极简',
  rail: '紧凑胶囊',
  terminal: '极客终端',
});

const HOST_CARD_SPECS = Object.freeze({
  'ui://openbot/bot-directory': Object.freeze({
    cardId: 'bot-directory',
    file: 'bot-directory.html',
    schemaPrefix: 'openbot.mcp-ui.bot-directory/',
    minMajor: 1,
    maxMajor: 1,
  }),
  'ui://openbot/task-status': Object.freeze({
    cardId: 'task-status',
    file: 'task-status.html',
    schemaPrefix: 'openbot.mcp-ui.task-status/',
    minMajor: 1,
    maxMajor: 1,
  }),
  'ui://openbot/space-workspace': Object.freeze({
    cardId: 'space-workspace',
    file: 'space-workspace.html',
    schemaPrefix: 'openbot.mcp-ui.space-workspace/',
    minMajor: 1,
    maxMajor: 1,
  }),
});

const FORBIDDEN_EXTENSIONS = new Set([
  '.node', '.dylib', '.so', '.dll', '.exe', '.sh', '.command', '.bin', '.pkg', '.dmg', '.wasm', '.cjs', '.mjs', '.js', '.yml', '.yaml',
]);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function normalizeUiSkin(value) {
  if (typeof value !== 'string') return 'studio';
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SKIN_LABELS, key) ? key : 'studio';
}

function defaultOfficialTrustKeys() {
  const keys = Array.isArray(trustConfig?.keys) ? trustConfig.keys : [];
  return Object.freeze(
    keys
      .filter(k => k && !k.revoked && k.publisher === OFFICIAL_PUBLISHER && k.id === OFFICIAL_KEY_ID)
      .map(k => Object.freeze({ id: k.id, publisher: k.publisher, publicKey: k.publicKey, revoked: false }))
  );
}

function defaultPacksRoot() {
  return path.join(os.homedir(), '.openbot', 'packs', PACK_ID);
}

function hasBinaryMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const u32 = buffer.readUInt32BE(0);
  // ELF (\x7fELF), Mach-O 32/64 BE/LE, Universal Fat Mach-O, Windows PE (MZ)
  if (u32 === 0x7f454c46 || u32 === 0xfeedface || u32 === 0xfeedfacf ||
      u32 === 0xcefaedfe || u32 === 0xcffaedfe || u32 === 0xcafebabe ||
      u32 === 0xbebafeca) {
    return true;
  }
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return true;
  return false;
}

function assertSafeHtmlContent(buffer, fileName) {
  if (hasBinaryMagic(buffer)) {
    fail('MCP_UI_PACK_BINARY_FORBIDDEN', `Native binary payload rejected in ${fileName}`);
  }
  if (buffer.includes(0)) {
    fail('MCP_UI_PACK_BINARY_FORBIDDEN', `Null-byte binary content rejected in ${fileName}`);
  }
  const text = buffer.toString('utf8');
  // Disallow remote script/stylesheet loading that violates default-src 'none' isolation.
  if (/<script\b[^>]*\bsrc\s*=/i.test(text)) {
    fail('MCP_UI_PACK_CSP_VIOLATION', `External script src forbidden in ${fileName}`);
  }
  if (/<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:|\/\/)/i.test(text)) {
    fail('MCP_UI_PACK_CSP_VIOLATION', `External stylesheet href forbidden in ${fileName}`);
  }
  if (!/<!doctype\s+html>/i.test(text) || !/<html\b/i.test(text)) {
    fail('MCP_UI_PACK_INVALID_HTML', `Card asset ${fileName} is not a complete HTML document`);
  }
  return text;
}

function computeReleaseDigest(cardsMap) {
  const normalized = {};
  for (const uri of Object.keys(cardsMap).sort()) {
    const entry = cardsMap[uri];
    normalized[uri] = {
      file: entry.file,
      bytes: entry.bytes,
      sha256: entry.sha256,
      payloadSchemaVersion: entry.payloadSchemaVersion,
    };
  }
  return crypto.createHash('sha256').update(canonical(normalized)).digest('hex');
}

function parseCardSchemaVersion(uri, versionStr) {
  const spec = HOST_CARD_SPECS[uri];
  if (!spec) fail('MCP_UI_PACK_UNKNOWN_CARD', `Unsupported MCP UI card URI: ${uri}`);
  if (typeof versionStr !== 'string' || !versionStr.startsWith(spec.schemaPrefix)) {
    fail('MCP_UI_PACK_SCHEMA_INCOMPATIBLE', `Invalid payloadSchemaVersion for ${uri}: ${versionStr}`);
  }
  const suffix = versionStr.slice(spec.schemaPrefix.length);
  if (!/^[1-9][0-9]{0,5}$/.test(suffix)) {
    fail('MCP_UI_PACK_SCHEMA_INCOMPATIBLE', `Invalid major schema version for ${uri}: ${versionStr}`);
  }
  const major = Number(suffix);
  if (major < spec.minMajor || major > spec.maxMajor) {
    fail('MCP_UI_PACK_SCHEMA_INCOMPATIBLE', `Incompatible payloadSchemaVersion ${versionStr} for ${uri} (supported: ${spec.minMajor}..${spec.maxMajor})`);
  }
  return major;
}

function readPrivateRegularFile(filePath, maxBytes, code = 'MCP_UI_PACK_READ_FAILED') {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > maxBytes) {
      fail(code, `Invalid file metadata for ${path.basename(filePath)}`);
    }
    if (process.getuid && st.uid !== process.getuid()) {
      fail('MCP_UI_PACK_UNSAFE_OWNER', `Pack file owner mismatch: ${path.basename(filePath)}`);
    }
    if (st.mode & 0o002) {
      fail('MCP_UI_PACK_UNSAFE_MODE', `World-writable pack file rejected: ${path.basename(filePath)}`);
    }
    const buf = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== st.size) fail(code, `Concurrent file mutation detected: ${path.basename(filePath)}`);
    return buf.subarray(0, offset);
  } catch (err) {
    if (err?.code?.startsWith('MCP_UI_PACK_')) throw err;
    fail(code, `Cannot safely read ${path.basename(filePath)}: ${err?.code || err?.message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function validateManifestObject(raw) {
  const m = plain(raw);
  canonical(m);
  fields(m, ['schema', 'packId', 'publisher', 'keyId', 'version', 'releaseDigest', 'builtAt', 'skins', 'cards']);
  if (m.schema !== PACK_SCHEMA) fail('MCP_UI_PACK_INVALID_MANIFEST', `Unknown manifest schema: ${m.schema}`);
  if (m.packId !== PACK_ID) fail('MCP_UI_PACK_INVALID_MANIFEST', `Unexpected packId: ${m.packId}`);
  if (m.publisher !== OFFICIAL_PUBLISHER) fail('MCP_UI_PACK_UNTRUSTED', `Untrusted publisher: ${m.publisher}`);
  if (typeof m.keyId !== 'string' || !m.keyId.trim() || m.keyId.length > 100) {
    fail('MCP_UI_PACK_INVALID_MANIFEST', 'Invalid keyId');
  }
  if (typeof m.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(m.version)) {
    fail('MCP_UI_PACK_INVALID_MANIFEST', `Invalid semver version: ${m.version}`);
  }
  if (typeof m.releaseDigest !== 'string' || !HASH_RE.test(m.releaseDigest)) {
    fail('MCP_UI_PACK_INVALID_MANIFEST', 'Invalid releaseDigest');
  }
  if (typeof m.builtAt !== 'string' || !Number.isFinite(Date.parse(m.builtAt))) {
    fail('MCP_UI_PACK_INVALID_MANIFEST', 'Invalid builtAt timestamp');
  }
  if (!Array.isArray(m.skins) || VALID_UI_SKINS.some(s => !m.skins.includes(s)) || m.skins.length !== VALID_UI_SKINS.length) {
    fail('MCP_UI_PACK_INVALID_MANIFEST', 'Pack must declare all four canonical skins');
  }
  const expectedUris = Object.keys(HOST_CARD_SPECS).sort();
  fields(m.cards, expectedUris);
  const seenFiles = new Set();
  for (const uri of expectedUris) {
    const spec = HOST_CARD_SPECS[uri];
    const card = m.cards[uri];
    fields(card, ['file', 'bytes', 'sha256', 'payloadSchemaVersion']);
    if (card.file !== spec.file || !HTML_FILENAME_RE.test(card.file)) {
      fail('MCP_UI_PACK_INVALID_MANIFEST', `Unexpected card filename for ${uri}: ${card.file}`);
    }
    if (seenFiles.has(card.file)) fail('MCP_UI_PACK_INVALID_MANIFEST', `Duplicate card file: ${card.file}`);
    seenFiles.add(card.file);
    if (!Number.isSafeInteger(card.bytes) || card.bytes < 64 || card.bytes > MAX_HTML_BYTES) {
      fail('MCP_UI_PACK_INVALID_MANIFEST', `Invalid byte length for ${uri}`);
    }
    if (typeof card.sha256 !== 'string' || !HASH_RE.test(card.sha256)) {
      fail('MCP_UI_PACK_INVALID_MANIFEST', `Invalid sha256 for ${uri}`);
    }
    parseCardSchemaVersion(uri, card.payloadSchemaVersion);
  }
  const computed = computeReleaseDigest(m.cards);
  if (computed !== m.releaseDigest) {
    fail('MCP_UI_PACK_DIGEST_MISMATCH', 'Manifest releaseDigest does not match card pins');
  }
  return m;
}

function verifyPackDirectory(releaseDir, { expectedDigest = null, trustKeys = defaultOfficialTrustKeys() } = {}) {
  const dirStat = fs.lstatSync(releaseDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    fail('MCP_UI_PACK_UNSAFE_DIR', 'Release path must be a real directory');
  }
  if (process.getuid && dirStat.uid !== process.getuid()) {
    fail('MCP_UI_PACK_UNSAFE_OWNER', 'Release directory owner mismatch');
  }
  if (dirStat.mode & 0o002) {
    fail('MCP_UI_PACK_UNSAFE_MODE', 'World-writable release directory rejected');
  }

  // Strict directory entry allowlist: only manifest.json, manifest.sig, and exact declared HTML cards.
  // Automatically blocks .node, .dylib, cordis.patch.yml, subdirectories, symlinks, and hidden extras.
  const entries = fs.readdirSync(releaseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const allowedFiles = new Set(['manifest.json', 'manifest.sig', ...Object.values(HOST_CARD_SPECS).map(s => s.file)]);
  for (const ent of entries) {
    if (ent.name === 'cordis.patch.yml') {
      fail('MCP_UI_PACK_PATCH_FORBIDDEN', 'cordis.patch.yml is strictly forbidden in CAS UI packs');
    }
    const ext = path.extname(ent.name).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      fail('MCP_UI_PACK_BINARY_FORBIDDEN', `Disallowed file type in UI pack: ${ent.name}`);
    }
    if (!allowedFiles.has(ent.name) || ent.isSymbolicLink() || !ent.isFile()) {
      fail('MCP_UI_PACK_UNEXPECTED_ENTRY', `Unexpected or non-regular entry in UI pack: ${ent.name}`);
    }
  }

  const manifestBuf = readPrivateRegularFile(path.join(releaseDir, 'manifest.json'), MAX_MANIFEST_BYTES);
  let manifestJson;
  try {
    manifestJson = JSON.parse(manifestBuf.toString('utf8'));
  } catch (_) {
    fail('MCP_UI_PACK_INVALID_MANIFEST', 'manifest.json is not valid JSON');
  }
  const manifest = validateManifestObject(manifestJson);
  if (expectedDigest && manifest.releaseDigest !== expectedDigest) {
    fail('MCP_UI_PACK_DIGEST_MISMATCH', `Release directory digest ${expectedDigest} does not match manifest ${manifest.releaseDigest}`);
  }

  const sigText = readPrivateRegularFile(path.join(releaseDir, 'manifest.sig'), 256, 'MCP_UI_PACK_SIGNATURE_MISSING')
    .toString('utf8').trim();
  if (!SIG_B64_RE.test(sigText)) {
    fail('MCP_UI_PACK_SIGNATURE_INVALID', 'Malformed Ed25519 manifest signature');
  }
  const trust = Array.isArray(trustKeys) && trustKeys.find(
    k => k && !k.revoked && k.id === manifest.keyId && k.publisher === manifest.publisher
  );
  if (!trust) {
    fail('MCP_UI_PACK_UNTRUSTED', `No trusted official key found for ${manifest.publisher}/${manifest.keyId}`);
  }
  let publicKey;
  try {
    publicKey = crypto.createPublicKey(trust.publicKey);
  } catch (_) {
    fail('MCP_UI_PACK_UNTRUSTED', 'Invalid trusted Ed25519 public key');
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    fail('MCP_UI_PACK_UNTRUSTED', 'Trusted key must be Ed25519');
  }
  const verified = crypto.verify(
    null,
    Buffer.from(canonical(manifest)),
    publicKey,
    Buffer.from(sigText, 'base64')
  );
  if (!verified) {
    fail('MCP_UI_PACK_SIGNATURE_INVALID', 'Ed25519 signature verification failed for mcp-ui-pack');
  }

  const cards = {};
  for (const [uri, pin] of Object.entries(manifest.cards)) {
    const absFile = path.join(releaseDir, pin.file);
    let data;
    try {
      data = readPinnedPluginFile(absFile, { bytes: pin.bytes, sha256: pin.sha256 });
    } catch (err) {
      fail('MCP_UI_PACK_INTEGRITY_FAILED', `Card integrity verification failed for ${pin.file}: ${err?.message || err}`);
    }
    const html = assertSafeHtmlContent(data, pin.file);
    cards[uri] = Object.freeze({
      uri,
      file: pin.file,
      bytes: pin.bytes,
      sha256: pin.sha256,
      payloadSchemaVersion: pin.payloadSchemaVersion,
      html,
      bySkin: { studio: html },
    });
  }

  return Object.freeze({
    releaseDigest: manifest.releaseDigest,
    version: manifest.version,
    keyId: manifest.keyId,
    publisher: manifest.publisher,
    builtAt: manifest.builtAt,
    cards: Object.freeze(cards),
  });
}

function applyInitialSkin(html, initialSkin) {
  const target = normalizeUiSkin(initialSkin);
  if (target === 'studio') return html;
  const targetLabel = SKIN_LABELS[target];
  let out = html.replace(
    /<html lang="zh-CN" data-skin="(?:studio|kimi|rail|terminal)">/,
    `<html lang="zh-CN" data-skin="${target}">`
  );
  out = out.replace(
    /(<button id="btn-skin-switch"[^>]*>)皮肤 · [^<]+(<\/button>)/,
    `$1皮肤 · ${targetLabel}$2`
  );
  out = out.replace(
    /<button type="button" class="skin-option(?: is-active)?" role="menuitemradio" data-skin-option="(studio|kimi|rail|terminal)" aria-checked="(?:true|false)">/g,
    (_match, skinId) => {
      const active = skinId === target;
      return `<button type="button" class="skin-option${active ? ' is-active' : ''}" role="menuitemradio" data-skin-option="${skinId}" aria-checked="${active ? 'true' : 'false'}">`;
    }
  );
  return out;
}

function injectDevOverrideBanner(html, devDir) {
  const safePath = String(devDir || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const banner = `<div id="openbot-dev-override-banner" role="status" style="position:sticky;top:0;z-index:9999;padding:4px 10px;font:600 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.03em;background:#7c2d12;color:#fef3c7;border-bottom:1px solid #f59e0b;display:flex;justify-content:space-between;gap:8px;"><span>[DEV OVERRIDE] Unverified local MCP UI preview</span><span style="opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safePath}</span></div>`;
  if (/<body\b[^>]*>/i.test(html)) {
    return html.replace(/<body\b[^>]*>/i, match => `${match}\n${banner}`);
  }
  return `${banner}\n${html}`;
}

function createMcpUiPackResolver({
  packsRoot = defaultPacksRoot(),
  trustKeys = defaultOfficialTrustKeys(),
  seedBuilders = {},
  devDir = null,
  onAudit = null,
} = {}) {
  // Production NEVER honors environment variables such as OPENBOT_MCP_UI_DEV_DIR.
  // Dev override is only active when explicitly passed by the caller (e.g. single-process CLI flag).
  const resolvedDevDir = typeof devDir === 'string' && path.isAbsolute(devDir.trim()) ? path.resolve(devDir.trim()) : null;
  let cachedPack = null;
  let lastFailedDigest = null;

  function audit(event) {
    if (typeof onAudit === 'function') {
      try { onAudit(event); } catch (_) {}
    }
  }

  function renderSeed(uri, initialSkin, reason = 'no-pack-installed', extra = {}) {
    const builder = seedBuilders[uri];
    if (typeof builder !== 'function') {
      fail('MCP_UI_PACK_UNKNOWN_CARD', `No seed builder registered for ${uri}`);
    }
    return {
      html: builder({ initialSkin: normalizeUiSkin(initialSkin) }),
      source: 'seed',
      reason,
      releaseDigest: null,
      version: null,
      ...extra,
    };
  }

  function resolveDevOverride(uri, initialSkin) {
    const spec = HOST_CARD_SPECS[uri];
    if (!spec) fail('MCP_UI_PACK_UNKNOWN_CARD', `Unsupported card URI: ${uri}`);
    const entries = fs.readdirSync(resolvedDevDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === 'cordis.patch.yml') {
        fail('MCP_UI_PACK_PATCH_FORBIDDEN', 'cordis.patch.yml forbidden even in dev override');
      }
      const ext = path.extname(ent.name).toLowerCase();
      if (ext === '.node' || ext === '.dylib' || ext === '.so' || ext === '.dll' || ext === '.exe') {
        fail('MCP_UI_PACK_BINARY_FORBIDDEN', `Native binary forbidden in dev override: ${ent.name}`);
      }
    }
    const targetFile = path.join(resolvedDevDir, spec.file);
    const data = readPrivateRegularFile(targetFile, MAX_HTML_BYTES, 'MCP_UI_PACK_DEV_READ_FAILED');
    const safeHtml = assertSafeHtmlContent(data, spec.file);
    const skinned = applyInitialSkin(safeHtml, initialSkin);
    return {
      html: injectDevOverrideBanner(skinned, resolvedDevDir),
      source: 'dev-override',
      reason: 'explicit-dev-flag',
      releaseDigest: null,
      version: 'dev',
    };
  }

  function resolveCard(uri, { initialSkin = 'studio' } = {}) {
    const safeSkin = normalizeUiSkin(initialSkin);
    if (resolvedDevDir) {
      try {
        return resolveDevOverride(uri, safeSkin);
      } catch (err) {
        audit({
          level: 'warn',
          event: 'mcp_ui_dev_override_fallback',
          uri,
          code: err?.code || 'MCP_UI_PACK_DEV_ERROR',
          message: String(err?.message || err),
        });
        return renderSeed(uri, safeSkin, err?.code || 'MCP_UI_PACK_DEV_ERROR');
      }
    }

    const currentLink = path.join(packsRoot, 'current');
    let linkTarget;
    try {
      linkTarget = fs.readlinkSync(currentLink);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        cachedPack = null;
        return renderSeed(uri, safeSkin, 'no-pack-installed');
      }
      audit({
        level: 'warn',
        event: 'mcp_ui_pack_fallback',
        uri,
        code: 'MCP_UI_PACK_BAD_SYMLINK',
        message: `Failed to readlink current: ${err?.code || err?.message}`,
      });
      return renderSeed(uri, safeSkin, 'MCP_UI_PACK_BAD_SYMLINK');
    }

    const match = RELEASE_LINK_RE.exec(linkTarget);
    if (!match) {
      audit({
        level: 'warn',
        event: 'mcp_ui_pack_fallback',
        uri,
        code: 'MCP_UI_PACK_UNSAFE_SYMLINK',
        message: `Rejected non-CAS current symlink target: ${linkTarget}`,
      });
      return renderSeed(uri, safeSkin, 'MCP_UI_PACK_UNSAFE_SYMLINK');
    }

    const targetDigest = match[1];
    if (cachedPack && cachedPack.releaseDigest === targetDigest) {
      const card = cachedPack.cards[uri];
      if (card) {
        if (!Object.prototype.hasOwnProperty.call(card.bySkin, safeSkin)) {
          card.bySkin[safeSkin] = applyInitialSkin(card.html, safeSkin);
        }
        return {
          html: card.bySkin[safeSkin],
          source: 'cas-pack',
          cached: true,
          releaseDigest: cachedPack.releaseDigest,
          version: cachedPack.version,
          payloadSchemaVersion: card.payloadSchemaVersion,
        };
      }
    }

    const releaseDir = path.join(packsRoot, 'releases', targetDigest);
    try {
      const verified = verifyPackDirectory(releaseDir, { expectedDigest: targetDigest, trustKeys });
      cachedPack = verified;
      lastFailedDigest = null;
      const card = verified.cards[uri];
      if (!card) fail('MCP_UI_PACK_UNKNOWN_CARD', `Card ${uri} missing in verified pack`);
      if (!Object.prototype.hasOwnProperty.call(card.bySkin, safeSkin)) {
        card.bySkin[safeSkin] = applyInitialSkin(card.html, safeSkin);
      }
      audit({
        level: 'info',
        event: 'mcp_ui_pack_activated',
        releaseDigest: verified.releaseDigest,
        version: verified.version,
        keyId: verified.keyId,
      });
      return {
        html: card.bySkin[safeSkin],
        source: 'cas-pack',
        cached: false,
        releaseDigest: verified.releaseDigest,
        version: verified.version,
        payloadSchemaVersion: card.payloadSchemaVersion,
      };
    } catch (err) {
      const code = err?.code || 'MCP_UI_PACK_VERIFY_FAILED';
      if (lastFailedDigest !== `${targetDigest}:${code}`) {
        lastFailedDigest = `${targetDigest}:${code}`;
        audit({
          level: 'warn',
          event: 'mcp_ui_pack_fallback',
          uri,
          releaseDigest: targetDigest,
          code,
          message: String(err?.message || err),
        });
      }
      return renderSeed(uri, safeSkin, code, { failedDigest: targetDigest });
    }
  }

  return Object.freeze({
    resolveCard,
    resolveHtml: (uri, options) => resolveCard(uri, options).html,
    getState: () => ({
      packsRoot,
      devOverrideActive: Boolean(resolvedDevDir),
      activeReleaseDigest: cachedPack?.releaseDigest || null,
      activeVersion: cachedPack?.version || null,
    }),
    clearCache: () => {
      cachedPack = null;
      lastFailedDigest = null;
    },
  });
}

module.exports = {
  PACK_SCHEMA,
  PACK_ID,
  OFFICIAL_PUBLISHER,
  OFFICIAL_KEY_ID,
  VALID_UI_SKINS,
  HOST_CARD_SPECS,
  defaultOfficialTrustKeys,
  defaultPacksRoot,
  computeReleaseDigest,
  parseCardSchemaVersion,
  validateManifestObject,
  verifyPackDirectory,
  applyInitialSkin,
  injectDevOverrideBanner,
  createMcpUiPackResolver,
};
