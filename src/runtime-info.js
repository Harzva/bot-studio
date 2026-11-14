'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fingerprint, hash } = require('./build-fingerprint');

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 1024 * 1024;
const BUILD_STATUS = new Set(['source-snapshot', 'manifest-recorded', 'manifest-missing', 'manifest-invalid', 'unavailable']);
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA = /^[a-f0-9]{64}$/;
const RUNTIME_ID = /^runtime_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const version = value => typeof value === 'string' && value.length <= 120 && VERSION.test(value);
const dimension = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,24}$/.test(value);
const iso = value => typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const unavailable = status => ({ status, scope: null, sourceSha256: null, builtAt: null });
const scopeFor = kind => kind + '-source-v1';

function readDocument(file, limit) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new Error('Invalid runtime document');
  const bytes = fs.readFileSync(file);
  if (bytes.length > limit) throw new Error('Invalid runtime document');
  return JSON.parse(bytes.toString('utf8'));
}

function sourceBuild(root, kind) {
  try {
    return { status: 'source-snapshot', scope: scopeFor(kind),
      sourceSha256: fingerprint(root, kind, { rejectSymlinks: true }).sourceSha256, builtAt: null };
  } catch (_) { return unavailable('unavailable'); }
}

function manifestBuild(root, appVersion) {
  let manifest;
  try { manifest = readDocument(path.join(root, 'build-info.json'), MAX_MANIFEST_BYTES); }
  catch (error) { return unavailable(error.code === 'ENOENT' ? 'manifest-missing' : 'manifest-invalid'); }
  try {
    if (!plain(manifest) || manifest.product !== 'Bot Studio' || manifest.version !== appVersion ||
        !SHA.test(manifest.sourceSha256) || !iso(manifest.builtAt) || !plain(manifest.files)) throw new Error();
    const entries = Object.entries(manifest.files);
    if (!entries.length || entries.length > 20000 || entries.some(([name, digest]) =>
      !name || name.includes('\\') || name.includes(':') || name.includes('\0') ||
      name.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
      typeof digest !== 'string' || !SHA.test(digest))) throw new Error();
    if (hash(JSON.stringify(manifest.files)) !== manifest.sourceSha256) throw new Error();
    // This records the embedded build declaration only. Packager rewrites the
    // package and removes its lockfile; full archive/dependency/signature
    // verification remains the existing release-check's responsibility.
    return { status: 'manifest-recorded', scope: scopeFor('desktop'),
      sourceSha256: manifest.sourceSha256, builtAt: manifest.builtAt };
  } catch (_) { return unavailable('manifest-invalid'); }
}

function freeze(info) { Object.freeze(info.build); return Object.freeze(info); }

function createRuntimeInfo(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, '..'));
  const kind = options.kind || 'node';
  if (!['desktop', 'node'].includes(kind)) throw Object.assign(new Error('运行信息类型无效'), { code: 'BAD_RUNTIME_INFO' });
  let pkg;
  try { pkg = readDocument(path.join(root, 'package.json'), MAX_PACKAGE_BYTES); } catch (_) {}
  const appVersion = options.appVersion === undefined ? pkg?.version : options.appVersion;
  if (!version(appVersion)) throw Object.assign(new Error('无法读取有效运行版本'), { code: 'RUNTIME_VERSION_UNAVAILABLE' });
  const versions = options.versions || process.versions;
  const info = {
    schema: 1, product: 'Bot Studio', kind, appVersion,
    runtimeId: 'runtime_' + crypto.randomUUID(), startedAt: Date.now(),
    platform: options.platform || process.platform, arch: options.arch || process.arch,
    nodeVersion: versions.node, electronVersion: versions.electron || null,
    build: options.packaged === true && kind === 'desktop' ? manifestBuild(root, appVersion) : sourceBuild(root, kind)
  };
  const sanitized = sanitizeRuntimeInfo(info);
  if (!sanitized) throw Object.assign(new Error('运行信息字段无效'), { code: 'BAD_RUNTIME_INFO' });
  return sanitized;
}

// Remote metadata is display evidence, never execution authority. Return a new
// finite record rather than exposing unknown fields, paths, manifests or keys.
function sanitizeRuntimeInfo(value) {
  try {
    if (!plain(value) || value.schema !== 1 || !['Bot Studio', 'OpenBot'].includes(value.product) || !['desktop', 'node'].includes(value.kind) ||
        !version(value.appVersion) || typeof value.runtimeId !== 'string' || !RUNTIME_ID.test(value.runtimeId) ||
        !Number.isSafeInteger(value.startedAt) || value.startedAt < 0 || !dimension(value.platform) || !dimension(value.arch) ||
        !version(value.nodeVersion) || value.electronVersion !== null && !version(value.electronVersion) || !plain(value.build)) return null;
    const build = value.build;
    if (!BUILD_STATUS.has(build.status)) return null;
    const recorded = ['source-snapshot', 'manifest-recorded'].includes(build.status);
    if (recorded) {
      if (build.scope !== scopeFor(value.kind) || typeof build.sourceSha256 !== 'string' || !SHA.test(build.sourceSha256)) return null;
      if (build.status === 'manifest-recorded' && (value.kind !== 'desktop' || !iso(build.builtAt))) return null;
      if (build.status === 'source-snapshot' && build.builtAt !== null) return null;
    } else if (build.scope !== null || build.sourceSha256 !== null || build.builtAt !== null) return null;
    return freeze({ schema: 1, product: value.product, kind: value.kind, appVersion: value.appVersion,
      runtimeId: value.runtimeId, startedAt: value.startedAt, platform: value.platform, arch: value.arch,
      nodeVersion: value.nodeVersion, electronVersion: value.electronVersion,
      build: { status: build.status, scope: build.scope, sourceSha256: build.sourceSha256, builtAt: build.builtAt } });
  } catch (_) { return null; }
}

module.exports = { createRuntimeInfo, sanitizeRuntimeInfo };
