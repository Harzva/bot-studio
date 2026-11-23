'use strict';

/**
 * Download, verify, atomically install, and uninstall externalized optional
 * runtime packs under `<userData>/desktop-plugins-v1/packs/<packId>`.
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { fetchDesktopCapture } = require('./desktop-capture-download');
const {
  OPTIONAL_PACK_IDS,
  OPTIONAL_PACK_MANIFEST_FILE,
  OPTIONAL_PACKS_SUBDIR,
  OPTIONAL_RUNTIME_PACKS,
  packDirectoryFor,
  verifyInstalledOptionalPack,
  listOptionalPackStatuses,
  getOptionalPackStatus,
} = require('./optional-runtime-packs');

const execFileAsync = promisify(execFile);

const ALLOWED_PACK_ORIGINS = Object.freeze([
  'https://github.com',
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
  'https://github-releases.githubusercontent.com',
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HASH_RE = /^[a-f0-9]{64}$/;
const CUA_TEAM_ID = 'YCK386LBJ7';
const CUA_SIGNED_FILES = Object.freeze([
  'bin/cua-driver',
  'node_modules/@trycua/cua-driver-darwin-arm64/libcua_driver_sdk.dylib',
  'node_modules/@trycua/cua-driver-darwin-arm64/cua_driver_node_runtime.node',
]);

const BUNDLED_RELEASE = (() => {
  const releaseFile = path.join(__dirname, 'optional-runtime-packs-release.json');
  if (!fs.existsSync(releaseFile)) return null;
  return JSON.parse(fs.readFileSync(releaseFile, 'utf8'));
})();

function packMgrError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function assertPackId(packId) {
  if (typeof packId !== 'string' || !OPTIONAL_PACK_IDS.includes(packId)) {
    throw packMgrError('OPTIONAL_PACK_INVALID', `Unknown optional runtime pack: ${String(packId)}`);
  }
  return packId;
}

function trustedPackUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw packMgrError('OPTIONAL_PACK_UNTRUSTED', 'Invalid optional pack download URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !ALLOWED_PACK_ORIGINS.includes(url.origin)) {
    throw packMgrError('OPTIONAL_PACK_UNTRUSTED', `Optional pack URL origin is not trusted: ${url.origin}`);
  }
  return url;
}

function validateReleaseEntry(packId, entry) {
  if (!entry || typeof entry !== 'object') {
    throw packMgrError('OPTIONAL_PACK_UNAVAILABLE', `No release metadata available for optional pack "${packId}"`);
  }
  trustedPackUrl(entry.url);
  if (!Number.isSafeInteger(entry.archiveBytes) || entry.archiveBytes < 1 || entry.archiveBytes > 256 * 1024 * 1024) {
    throw packMgrError('OPTIONAL_PACK_INVALID', `Invalid archive byte count for "${packId}"`);
  }
  if (!HASH_RE.test(entry.archiveSha256 || '') || !HASH_RE.test(entry.manifestSha256 || '')) {
    throw packMgrError('OPTIONAL_PACK_INVALID', `Invalid archive digest pins for "${packId}"`);
  }
  return entry;
}

function ensurePrivateDirChain(baseDir, segments) {
  const normalized = path.resolve(baseDir);
  if (!fs.existsSync(normalized)) {
    fs.mkdirSync(normalized, { recursive: true, mode: 0o700 });
  }
  let cursor = fs.realpathSync(normalized);
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (!fs.existsSync(cursor)) {
      fs.mkdirSync(cursor, { mode: 0o755 });
    }
    const st = fs.lstatSync(cursor);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw packMgrError('OPTIONAL_PACK_UNTRUSTED', `Unsafe symlink or non-directory in optional pack root: ${cursor}`);
    }
    if ((st.mode & 0o022) !== 0 || (st.uid !== process.getuid() && st.uid !== 0)) {
      throw packMgrError('OPTIONAL_PACK_UNTRUSTED', `Unsafe directory ownership or permissions: ${cursor}`);
    }
  }
  return cursor;
}

function sanitizeArchiveMemberPath(rawName) {
  if (typeof rawName !== 'string' || !rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Invalid archive entry path: ${String(rawName)}`);
  }
  let normalized = rawName.replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized === './pack' || normalized === 'pack') {
    return { isRoot: true, relPath: '' };
  }
  if (normalized.startsWith('./pack/')) normalized = normalized.slice(2);
  if (!normalized.startsWith('pack/')) {
    throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Archive entry escapes pack/ root: ${rawName}`);
  }
  const relPath = normalized.slice('pack/'.length);
  if (!relPath || relPath.startsWith('/') || relPath.includes(':')) {
    throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Invalid archive relative path: ${relPath}`);
  }
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p === '.git')) {
    throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Forbidden archive path traversal segment: ${relPath}`);
  }
  return { isRoot: false, relPath };
}

function readTarField(header, start, length) {
  return header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
}

async function extractTarGzSafe(archiveFile, destDir, expectedUnpackedBytes, signal) {
  const limit = Math.max(4 * 1024 * 1024, (Number(expectedUnpackedBytes) || 256 * 1024 * 1024) + 16 * 1024 * 1024);
  const compressed = await fsp.readFile(archiveFile);
  signal?.throwIfAborted();
  const tar = zlib.gunzipSync(compressed, { maxOutputLength: limit });
  signal?.throwIfAborted();

  let offset = 0;
  let extractedBytes = 0;
  const seenFolded = new Set();

  while (offset + 512 <= tar.length) {
    signal?.throwIfAborted();
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(b => b === 0)) break;

    const savedSum = parseInt(readTarField(header, 148, 8).trim(), 8);
    let calcSum = 0;
    for (let i = 0; i < 512; i++) calcSum += (i >= 148 && i < 156) ? 32 : header[i];
    if (!Number.isFinite(savedSum) || savedSum !== calcSum) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Corrupt tar header checksum in optional pack archive');
    }

    const typeFlag = header[156] === 0 ? 48 : header[156];
    if (typeFlag !== 48 && typeFlag !== 53) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Unsupported tar entry type (${String.fromCharCode(typeFlag)}) in optional pack archive`);
    }

    const namePart = readTarField(header, 0, 100);
    const prefixPart = readTarField(header, 345, 155);
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart;
    const sizeOct = readTarField(header, 124, 12).trim();
    const modeOct = readTarField(header, 100, 8).trim();
    const size = sizeOct ? parseInt(sizeOct, 8) : 0;
    const tarMode = modeOct ? (parseInt(modeOct, 8) & 0o777) : 0o644;
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Invalid tar entry size for ${fullName}`);
    }

    const { isRoot, relPath } = sanitizeArchiveMemberPath(fullName);
    if (typeFlag === 53) {
      if (size !== 0) {
        throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Directory entry cannot have payload: ${fullName}`);
      }
      if (!isRoot) {
        const targetDir = path.join(destDir, ...relPath.split('/'));
        fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
      }
      continue;
    }

    if (isRoot || !relPath) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Unexpected root file entry: ${fullName}`);
    }
    const folded = relPath.normalize('NFD').toLowerCase();
    if (seenFolded.has(folded)) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Duplicate case-folded archive entry: ${relPath}`);
    }
    seenFolded.add(folded);

    extractedBytes += size;
    if (extractedBytes > limit) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Optional pack archive exceeded unpacked byte budget');
    }
    if (offset + size > tar.length) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Truncated tar entry payload: ${relPath}`);
    }

    const targetFile = path.join(destDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o755 });
    const fileMode = (tarMode & 0o100) ? 0o755 : 0o644;
    const payload = tar.subarray(offset, offset + size);
    fs.writeFileSync(targetFile, payload, { flag: 'wx', mode: fileMode });
    offset += Math.ceil(size / 512) * 512;
  }
}

async function defaultVerifyCuaCodesign(packDir) {
  if (process.platform !== 'darwin') return;
  for (const rel of CUA_SIGNED_FILES) {
    const file = path.join(packDir, ...rel.split('/'));
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw packMgrError('OPTIONAL_PACK_UNTRUSTED', `CUA file is not a regular file: ${rel}`);
    }
    await execFileAsync('/usr/bin/codesign', ['--verify', '--strict', file], { timeout: 10000 });
    const details = await execFileAsync('/usr/bin/codesign', ['--display', '--verbose=4', file], {
      timeout: 10000,
      encoding: 'utf8',
    }).then(r => `${r.stdout || ''}${r.stderr || ''}`, err => {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Failed to inspect CUA signature for ${rel}: ${err.message}`);
    });
    if (!new RegExp(`^TeamIdentifier=${CUA_TEAM_ID}$`, 'm').test(details) ||
        !new RegExp(`^Authority=Developer ID Application: Cua AI, Inc\\. \\(${CUA_TEAM_ID}\\)$`, 'm').test(details)) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `CUA signing identity mismatch for ${rel}`);
    }
  }
}

async function streamArchiveFromNetwork(url, destFile, expectedBytes, expectedSha256, { fetchImpl, timeoutMs, signal, onProgress }) {
  let current = trustedPackUrl(url);
  let response;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(packMgrError('OPTIONAL_PACK_TIMEOUT', 'Optional pack download timed out')), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;

  let reader;
  try {
    for (let hop = 0; hop <= 5; hop++) {
      combined.throwIfAborted();
      response = await fetchImpl(current.href, { redirect: 'manual', signal: combined });
      if (!REDIRECT_STATUSES.has(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location || hop === 5) {
        throw packMgrError('OPTIONAL_PACK_DOWNLOAD', 'Too many download redirects for optional pack');
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, current);
      } catch {
        throw packMgrError('OPTIONAL_PACK_DOWNLOAD', 'Invalid redirect location for optional pack');
      }
      current = trustedPackUrl(nextUrl.href);
    }

    if (!response || !response.ok || !response.body) {
      await response?.body?.cancel?.().catch(() => {});
      throw packMgrError('OPTIONAL_PACK_DOWNLOAD', `Optional pack download returned HTTP ${response ? response.status : 'unknown'}`);
    }

    const contentLength = response.headers.get('content-length');
    if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) !== expectedBytes)) {
      await response.body.cancel().catch(() => {});
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Optional pack archive size does not match pinned release');
    }

    reader = response.body.getReader();
    const fd = fs.openSync(destFile, 'wx', 0o600);
    const hasher = crypto.createHash('sha256');
    let downloaded = 0;
    try {
      while (true) {
        combined.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        downloaded += chunk.length;
        if (downloaded > expectedBytes) {
          throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Optional pack download exceeded pinned archiveBytes');
        }
        hasher.update(chunk);
        let written = 0;
        while (written < chunk.length) {
          written += fs.writeSync(fd, chunk, written, chunk.length - written);
        }
        onProgress(downloaded, expectedBytes);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    combined.throwIfAborted();
    if (downloaded !== expectedBytes) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Optional pack download terminated early');
    }
    const actualSha256 = hasher.digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Optional pack archive SHA-256 mismatch (expected ${expectedSha256}, got ${actualSha256})`);
    }
  } finally {
    clearTimeout(timer);
    if (reader) {
      await reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch {}
    }
  }
}

function copyVerifiedLocalArchive(sourcePath, destFile, expectedBytes, expectedSha256) {
  const resolved = path.resolve(String(sourcePath || ''));
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile() || st.size !== expectedBytes) {
    throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Local optional pack archive must be an exact-size regular non-symlink file');
  }
  const bytes = fs.readFileSync(resolved);
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== expectedSha256) {
    throw packMgrError('OPTIONAL_PACK_INTEGRITY', 'Local optional pack archive SHA-256 mismatch');
  }
  fs.writeFileSync(destFile, bytes, { flag: 'wx', mode: 0o600 });
}

function createOptionalRuntimePackManager({
  userDataDir,
  release = BUNDLED_RELEASE,
  fetchImpl = fetchDesktopCapture,
  timeoutMs = 180000,
  onChanged = () => {},
  verifyCuaCodesign = defaultVerifyCuaCodesign,
} = {}) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw packMgrError('OPTIONAL_PACK_UNTRUSTED', 'Optional pack manager requires an absolute userDataDir');
  }
  const resolvedUserData = path.resolve(userDataDir);
  const runtimeState = new Map();
  const activeOps = new Map();
  let closed = false;

  const notify = () => {
    try { onChanged(); } catch {}
  };

  function enrichStatus(baseStatus) {
    const rel = release?.packs?.[baseStatus.packId] || null;
    const spec = OPTIONAL_RUNTIME_PACKS[baseStatus.packId] || null;
    const rt = runtimeState.get(baseStatus.packId);
    const downloading = Boolean(rt && rt.phase);
    return {
      id: baseStatus.packId,
      ...baseStatus,
      description: spec?.description || '',
      releaseVersion: rel?.version || null,
      archiveBytes: rel?.archiveBytes || 0,
      unpackedBytes: rel?.unpackedBytes || 0,
      downloadAvailable: Boolean(rel?.url && rel?.archiveSha256 && rel?.archiveBytes),
      downloading,
      phase: rt?.phase || null,
      downloadedBytes: rt?.downloadedBytes || 0,
      totalBytes: rt?.totalBytes || rel?.archiveBytes || 0,
      error: rt?.error || baseStatus.error || null,
      errorCode: rt?.errorCode || baseStatus.errorCode || null,
    };
  }

  function status(packId) {
    if (packId !== undefined) {
      assertPackId(packId);
      const base = getOptionalPackStatus(packId, { userDataDir: resolvedUserData });
      return enrichStatus(base);
    }
    return listOptionalPackStatuses({ userDataDir: resolvedUserData }).map(enrichStatus);
  }

  async function install(packId, { sourcePath, signal } = {}) {
    assertPackId(packId);
    if (closed) throw packMgrError('OPTIONAL_PACK_UNAVAILABLE', 'Optional pack manager is closed');
    if (activeOps.has(packId)) throw packMgrError('OPTIONAL_PACK_BUSY', `Optional pack "${packId}" already has an operation in progress`);
    const rel = validateReleaseEntry(packId, release?.packs?.[packId]);

    const controller = new AbortController();
    const relay = () => controller.abort(signal.reason || packMgrError('OPTIONAL_PACK_CANCELLED', 'Cancelled'));
    if (signal) {
      if (signal.aborted) relay();
      else signal.addEventListener('abort', relay, { once: true });
    }

    const work = (async () => {
      let stageRoot;
      try {
        ensurePrivateDirChain(resolvedUserData, OPTIONAL_PACKS_SUBDIR.split(path.sep));
        const packsDirReal = fs.realpathSync(path.join(fs.realpathSync(resolvedUserData), OPTIONAL_PACKS_SUBDIR));
        stageRoot = fs.mkdtempSync(path.join(packsDirReal, `.stage-${packId}-`));
        fs.chmodSync(stageRoot, 0o700);

        const archiveFile = path.join(stageRoot, 'archive.tgz');
        if (sourcePath !== undefined && sourcePath !== null) {
          runtimeState.set(packId, { phase: 'verifying', downloadedBytes: rel.archiveBytes, totalBytes: rel.archiveBytes, error: null, errorCode: null });
          notify();
          copyVerifiedLocalArchive(sourcePath, archiveFile, rel.archiveBytes, rel.archiveSha256);
        } else {
          runtimeState.set(packId, { phase: 'downloading', downloadedBytes: 0, totalBytes: rel.archiveBytes, error: null, errorCode: null });
          notify();
          await streamArchiveFromNetwork(rel.url, archiveFile, rel.archiveBytes, rel.archiveSha256, {
            fetchImpl,
            timeoutMs,
            signal: controller.signal,
            onProgress(downloaded, total) {
              const cur = runtimeState.get(packId);
              if (cur) {
                cur.downloadedBytes = downloaded;
                cur.totalBytes = total;
              }
            },
          });
        }

        runtimeState.set(packId, { phase: 'installing', downloadedBytes: rel.archiveBytes, totalBytes: rel.archiveBytes, error: null, errorCode: null });
        notify();

        const stageUd = path.join(stageRoot, 'verify-ud');
        const stagePacks = ensurePrivateDirChain(stageUd, OPTIONAL_PACKS_SUBDIR.split(path.sep));
        fs.chmodSync(stageUd, 0o755);
        fs.chmodSync(path.dirname(stagePacks), 0o755);
        fs.chmodSync(stagePacks, 0o755);
        const stagePackDir = path.join(stagePacks, packId);
        fs.mkdirSync(stagePackDir, { mode: 0o755 });

        await extractTarGzSafe(archiveFile, stagePackDir, rel.unpackedBytes, controller.signal);

        const stagedManifestPath = path.join(stagePackDir, OPTIONAL_PACK_MANIFEST_FILE);
        if (!fs.existsSync(stagedManifestPath)) {
          throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Missing ${OPTIONAL_PACK_MANIFEST_FILE} in downloaded optional pack`);
        }
        const manifestSha = crypto.createHash('sha256').update(fs.readFileSync(stagedManifestPath)).digest('hex');
        if (manifestSha !== rel.manifestSha256) {
          throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Pack manifest SHA-256 mismatch for "${packId}"`);
        }

        const verified = verifyInstalledOptionalPack(packId, { userDataDir: stageUd, checkCompatibility: true });
        if (!verified.installed || !verified.verified) {
          throw packMgrError('OPTIONAL_PACK_INTEGRITY', `Optional pack "${packId}" failed integrity verification`);
        }
        if (packId === 'cua') {
          await verifyCuaCodesign(stagePackDir);
        }

        const targetPackDir = packDirectoryFor(fs.realpathSync(resolvedUserData), packId);
        if (fs.existsSync(targetPackDir)) {
          const st = fs.lstatSync(targetPackDir);
          if (st.isSymbolicLink()) {
            throw packMgrError('OPTIONAL_PACK_UNTRUSTED', `Refusing symlink at pack target: ${targetPackDir}`);
          }
          await fsp.rm(targetPackDir, { recursive: true, force: false });
        }
        fs.renameSync(stagePackDir, targetPackDir);
        runtimeState.delete(packId);
        notify();
        return status(packId);
      } catch (error) {
        runtimeState.set(packId, {
          phase: null,
          downloadedBytes: 0,
          totalBytes: rel.archiveBytes,
          error: error.message || String(error),
          errorCode: error.code || 'OPTIONAL_PACK_INSTALL_FAILED',
        });
        notify();
        throw error;
      } finally {
        if (stageRoot) {
          await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
        }
        signal?.removeEventListener('abort', relay);
        activeOps.delete(packId);
      }
    })();

    activeOps.set(packId, { controller, work });
    return work;
  }

  async function uninstall(packId) {
    assertPackId(packId);
    if (closed) throw packMgrError('OPTIONAL_PACK_UNAVAILABLE', 'Optional pack manager is closed');
    if (activeOps.has(packId)) throw packMgrError('OPTIONAL_PACK_BUSY', `Optional pack "${packId}" has an operation in progress`);
    const target = packDirectoryFor(fs.existsSync(resolvedUserData) ? fs.realpathSync(resolvedUserData) : resolvedUserData, packId);
    if (fs.existsSync(target)) {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) {
        throw packMgrError('OPTIONAL_PACK_UNTRUSTED', `Refusing symlink at pack target: ${target}`);
      }
      await fsp.rm(target, { recursive: true, force: false });
    }
    runtimeState.delete(packId);
    notify();
    return status(packId);
  }

  function cancel(packId) {
    assertPackId(packId);
    const active = activeOps.get(packId);
    if (!active) return { canceled: false };
    active.controller.abort(packMgrError('OPTIONAL_PACK_CANCELLED', `Optional pack "${packId}" operation cancelled`));
    return { canceled: true };
  }

  async function close() {
    closed = true;
    for (const active of activeOps.values()) {
      active.controller.abort(packMgrError('OPTIONAL_PACK_CANCELLED', 'Application is shutting down'));
    }
    await Promise.allSettled([...activeOps.values()].map(a => a.work));
  }

  return Object.freeze({
    status,
    install,
    uninstall,
    cancel,
    close,
  });
}

module.exports = {
  ALLOWED_PACK_ORIGINS,
  createOptionalRuntimePackManager,
};
