'use strict';

// Host-owned adapter for the Git source already defined by the official DSH
// format-1 index. It accepts public GitHub commit archives only. No git client,
// checkout, package script, shell, or manifest-selected command is run.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { fileURLToPath } = require('node:url');
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_EXPANDED = 128 * 1024 * 1024;
const MAX_FILES = 12000;
const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
function failure(message, code = 'PLUGIN_GIT_INVALID') { return Object.assign(new Error(message), { code }); }
function fail(message, code) { throw failure(message, code); }
function github(source) {
  if (!source || source.type !== 'git' || !COMMIT.test(source.commit || '')) fail('Git source must pin a full commit.');
  let url;
  try { url = new URL(source.url); } catch { fail('Invalid Git repository URL.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || url.search || url.hash) fail('Only public GitHub HTTPS repositories are supported.');
  const match = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.pathname);
  if (!match || match[2] === '.' || match[2] === '..') fail('Invalid GitHub repository path.');
  const subpath = source.path === undefined ? '' : source.path;
  if (typeof subpath !== 'string' || subpath && subpath.split('/').some(part => !/^[A-Za-z0-9._@+-]+$/.test(part) || part === '.' || part === '..')) fail('Invalid Git package path.');
  return { source: { type: 'git', url: url.href, commit: source.commit, ...(subpath ? { path: subpath } : {}) },
    archiveUrl: `https://codeload.github.com/${match[1]}/${match[2]}/tar.gz/${source.commit}`, subpath };
}
function safeName(name) {
  if (!name || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name) || name.startsWith('/') || name.split('/').some(part => !part || part === '.' || part === '..') || /^[A-Za-z]:/.test(name)) fail('Archive path is unsafe.');
  return name;
}
function tarEntries(compressed, expectedCommit) {
  if (compressed.length > MAX_ARCHIVE) fail('Git archive exceeds the download limit.');
  let bytes;
  try { bytes = zlib.gunzipSync(compressed, { maxOutputLength: MAX_EXPANDED }); }
  catch { fail('Git archive is invalid or too large.'); }
  const entries = new Map(), seen = new Set(); let globalCommit = null;
  const str = buffer => buffer.toString('utf8').replace(/\0.*$/s, '');
  const octal = buffer => { const value = str(buffer).trim(); if (!/^[0-7]+$/.test(value)) fail('Invalid archive number.'); return parseInt(value, 8); };
  let ended = false, total = 0;
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512); offset += 512;
    if (header.every(value => value === 0)) { if (bytes.subarray(offset).some(value => value !== 0)) fail('Archive has trailing data.'); ended = true; break; }
    if (++total > MAX_FILES) fail('Git archive has too many entries.');
    const expected = octal(header.subarray(148, 156)); let actual = 0;
    for (let i = 0; i < 512; i++) actual += i >= 148 && i < 156 ? 32 : header[i];
    if (actual !== expected) fail('Git archive checksum mismatch.');
    const size = octal(header.subarray(124, 136));
    const type = header[156];
    if (![0, 48, 53, 103].includes(type) || str(header.subarray(157, 257))) fail('Archive links and special entries are forbidden.');
    let name = str(header.subarray(0, 100)); const prefix = str(header.subarray(345, 500));
    if (prefix) name = prefix + '/' + name;
    name = safeName(name.replace(/\/$/, ''));
    if (type === 103) {
      if (name !== 'pax_global_header' || globalCommit !== null || entries.size || size > 128 || offset + size > bytes.length) fail('Unsupported Git archive metadata.');
      const metadata = bytes.subarray(offset, offset + size).toString('utf8');
      const match = /^(\d+) comment=([a-f0-9]{40})\n$/.exec(metadata);
      if (!match || Number(match[1]) !== size || Buffer.byteLength(metadata) !== size) fail('Invalid Git archive commit metadata.');
      globalCommit = match[2]; offset += Math.ceil(size / 512) * 512; continue;
    }
    if (seen.has(name)) fail('Duplicate Git archive entry.'); seen.add(name);
    if (size > MAX_EXPANDED || offset + size > bytes.length || type === 53 && size) fail('Invalid Git archive entry size.');
    entries.set(name, { directory: type === 53, bytes: type === 53 ? null : Buffer.from(bytes.subarray(offset, offset + size)) });
    offset += Math.ceil(size / 512) * 512;
  }
  if (!ended) fail('Git archive is truncated.');
  for (const name of entries.keys()) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) if (entries.get(parts.slice(0, i).join('/'))?.directory === false) fail('Archive file is an ancestor of another entry.');
  }
  if (expectedCommit && globalCommit !== expectedCommit) fail('Git archive commit metadata differs from the selected pin.', 'PLUGIN_GIT_COMMIT_MISMATCH');
  return entries;
}
function selectedFiles(archive, subpath, expectedCommit) {
  const entries = tarEntries(archive, expectedCommit);
  const roots = new Set([...entries.keys()].map(name => name.split('/')[0]));
  if (roots.size !== 1) fail('Git archive needs one repository root.');
  const root = [...roots][0];
  const prefix = root + '/' + (subpath ? subpath + '/' : '');
  const files = new Map(); let bytes = 0;
  for (const [name, entry] of entries) {
    if (!name.startsWith(prefix)) continue;
    const relative = name.slice(prefix.length);
    if (!relative) continue;
    safeName(relative);
    if (relative.split('/').some(part => part === '.git' || part === 'node_modules')) fail('Git archive contains excluded package files.');
    if (relative === '.npmrc' || relative.endsWith('/.npmrc')) fail('Git package cannot supply npm configuration.');
    if (!entry.directory) { bytes += entry.bytes.length; if (bytes > MAX_EXPANDED) fail('Git package exceeds the size limit.'); files.set(relative, entry.bytes); }
  }
  if (!files.has('package.json')) fail('Git source package directory has no package.json.');
  return files;
}
function safeDependencies(manifest) {
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = manifest[field];
    if (deps === undefined) continue;
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) fail('Invalid package dependency declaration.');
    for (const [name, spec] of Object.entries(deps)) {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || typeof spec !== 'string' || !/^[~^<>=*0-9A-Za-z. |+-]+$/.test(spec) || /(?:file|git|http|workspace|link|npm):/i.test(spec)) fail('Only registry semver dependencies are supported.');
    }
  }
}
function canSkipDependencies(manifest) {
  if (Object.keys(manifest.dependencies || {}).length || Object.keys(manifest.optionalDependencies || {}).length) return false;
  const meta = manifest.peerDependenciesMeta;
  return Object.keys(manifest.peerDependencies || {}).every(name => meta && Object.getPrototypeOf(meta) === Object.prototype &&
    Object.hasOwn(meta, name) && meta[name] && Object.getPrototypeOf(meta[name]) === Object.prototype &&
    Object.hasOwn(meta[name], 'optional') && meta[name].optional === true);
}
function assertSharedPeerCompatibility(manifest, runtimeModule) {
  if (!runtimeModule) return;
  const req = createRequire(fileURLToPath(runtimeModule));
  const semver = createRequire(req.resolve('@deepseek-ai/dsh-plugin-market-index/package.json'))('semver');
  const dshVersion = req('@deepseek-ai/dsh/package.json').version;
  const declared = manifest.engines?.dsh;
  if (declared !== undefined && (typeof declared !== 'string' || !semver.satisfies(dshVersion, declared, { includePrerelease: true }))) {
    fail('Git bundle does not support the pinned DSH runtime.', 'PLUGIN_VERSION_UNAVAILABLE');
  }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, range] of Object.entries(manifest[field] || {})) {
      const optionalPeer = field === 'peerDependencies' && canSkipDependencies(manifest);
      if (optionalPeer && !semver.validRange(range, { includePrerelease: true })) fail('Git bundle has an invalid optional peer range.', 'PLUGIN_GIT_DEPENDENCIES');
      if (!optionalPeer && !name.startsWith('@deepseek-ai/')) continue;
      let installed;
      try { installed = req(name + '/package.json'); } catch (_) { continue; }
      if (installed?.name !== name || !semver.satisfies(installed.version, range, { includePrerelease: true })) {
        fail('Git bundle dependency conflicts with the shared DSH runtime.', 'PLUGIN_VERSION_UNAVAILABLE');
      }
    }
  }
}
function safeLock(bytes, manifest) {
  let lock; try { lock = JSON.parse(bytes.toString('utf8')); } catch { fail('Git package lock is invalid.'); }
  if (!Number.isInteger(lock.lockfileVersion) || lock.lockfileVersion < 2 || !lock.packages || typeof lock.packages !== 'object' ||
      lock.packages['']?.name !== manifest.name || lock.packages['']?.version !== manifest.version) fail('Git package lock differs from the package identity.');
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!entry || typeof entry !== 'object' || entry.link || name && !name.startsWith('node_modules/')) fail('Git package lock contains a link or unsupported entry.');
    if (!name) continue;
    let url; try { url = new URL(entry.resolved); } catch { fail('Git dependency lacks a registry URL.'); }
    if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org' || url.port || url.username || url.password || url.search || url.hash ||
        typeof entry.integrity !== 'string' || !/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity)) fail('Git dependency is not pinned to the fixed registry with strong integrity.');
  }
  return lock;
}
async function fetchArchive(fetchImpl, url, signal) {
  const response = await fetchImpl(url, { signal, redirect: 'error', credentials: 'omit', headers: { accept: 'application/gzip' } });
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_ARCHIVE || !response.body) fail('Git archive download failed or exceeded the size limit.', 'PLUGIN_GIT_FETCH');
  const reader = response.body.getReader(); const chunks = []; let size = 0;
  try { while (true) { signal?.throwIfAborted(); const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > MAX_ARCHIVE) fail('Git archive exceeds the download limit.', 'PLUGIN_GIT_FETCH'); chunks.push(value); } }
  catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
function privateDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid()) fail('Git artifact directory is unsafe.');
}
function regular(file, maximum = MAX_EXPANDED) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum || process.getuid && before.uid !== process.getuid()) fail('Git artifact file is unsafe.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev || current.size !== before.size || current.size > maximum) fail('Git artifact file changed during read.');
    const bytes = fs.readFileSync(fd);
    const after = fs.lstatSync(file);
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeMs !== before.mtimeMs) fail('Git artifact file changed during read.');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function treeHash(root) {
  const digest = createHash('sha256'); let count = 0, bytes = 0;
  if (!fs.existsSync(root)) return digest.digest('hex');
  function visit(dir, prefix = '') {
    for (const name of fs.readdirSync(dir).sort()) {
      const relative = prefix ? prefix + '/' + name : name;
      const target = path.join(dir, name), stat = fs.lstatSync(target);
      if (++count > 20000) fail('Dependency tree has too many entries.');
      if (stat.isDirectory() && !stat.isSymbolicLink()) { digest.update('d:' + relative + '\n'); visit(target, relative); }
      else if (stat.isFile() && stat.nlink === 1) { bytes += stat.size; if (bytes > 256 * 1024 * 1024) fail('Dependency tree is too large.'); const value = regular(target); digest.update(`f:${relative}:${value.length}:`); digest.update(value); }
      else fail('Dependency tree contains a link or special file.');
    }
  }
  visit(root); return digest.digest('hex');
}
async function npmDependencies(project, signal) {
  const manifest = JSON.parse(await fsp.readFile(path.join(project, 'package.json'), 'utf8'));
  const file = path.join(project, 'package-lock.json');
  const peers = manifest.peerDependencies || {};
  const hasPeers = Object.keys(peers).length > 0;
  // Optional peers do not cause npm to fetch anything when no other
  // dependencies exist. A source lock, when provided for a package with
  // peers, still uses the existing verified installation path.
  if (canSkipDependencies(manifest) && (!hasPeers || !fs.existsSync(file))) {
    if (fs.existsSync(file)) safeLock(regular(file, 16 * 1024 * 1024), manifest);
    else await fsp.writeFile(file, JSON.stringify({ name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: {
      '': { name: manifest.name, version: manifest.version,
        ...(hasPeers ? { peerDependencies: peers, peerDependenciesMeta: manifest.peerDependenciesMeta } : {}) },
    } }) + '\n', { mode: 0o600 });
    return;
  }
  if (!fs.existsSync(file)) fail('Git bundle dependencies require a checked-in package lock.', 'PLUGIN_GIT_DEPENDENCIES');
  let npm;
  try { npm = fs.realpathSync(path.join(path.dirname(process.execPath), 'npm')); }
  catch { fail('Git dependencies require an installed Node/npm pair.', 'PLUGIN_NPM_UNAVAILABLE'); }
  const originalLock = regular(path.join(project, 'package-lock.json'), 16 * 1024 * 1024);
  safeLock(originalLock, manifest);
  const home = path.join(path.dirname(project), 'npm-home'); await fsp.mkdir(home, { mode: 0o700 });
  const npmrc = path.join(home, 'npmrc'), globalNpmrc = path.join(home, 'global-npmrc');
  await fsp.writeFile(npmrc, '', { mode: 0o600 }); await fsp.writeFile(globalNpmrc, '', { mode: 0o600 });
  try {
    await new Promise((resolve, reject) => {
      let killed = false, killTimer;
      const child = spawn(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--no-audit', '--no-fund', '--fetch-retries=0', '--fetch-timeout=15000', '--registry=https://registry.npmjs.org/', `--userconfig=${npmrc}`, `--globalconfig=${globalNpmrc}`, `--cache=${path.join(home, 'cache')}`],
        { cwd: project, detached: process.platform !== 'win32', env: { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: home, TMPDIR: home, npm_config_ignore_scripts: 'true', npm_config_bin_links: 'false', npm_config_registry: 'https://registry.npmjs.org/', npm_config_userconfig: npmrc, npm_config_globalconfig: globalNpmrc }, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', () => {});
      const terminate = signalName => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signalName); else child.kill(signalName); } catch {} };
      const abort = () => { if (killed) return; killed = true; terminate('SIGTERM'); killTimer = setTimeout(() => terminate('SIGKILL'), 2000); killTimer.unref(); };
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      child.once('error', error => { signal?.removeEventListener('abort', abort); abort(); reject(error); });
      child.once('close', code => { signal?.removeEventListener('abort', abort); if (killed) terminate('SIGKILL'); clearTimeout(killTimer); if (killed) reject(signal?.reason || failure('Dependency installation cancelled.')); else if (code !== 0) reject(failure('npm could not install dependencies with scripts blocked.', 'PLUGIN_GIT_DEPENDENCIES')); else resolve(); });
    });
    const afterLock = regular(path.join(project, 'package-lock.json'), 16 * 1024 * 1024);
    if (sha(afterLock) !== sha(originalLock)) fail('npm changed the reviewed Git package lock.', 'PLUGIN_GIT_LOCK_CHANGED');
    safeLock(afterLock, manifest);
  } finally { await fsp.rm(home, { recursive: true, force: true }); }
}
function assertSignedGitPolicy({ requireSignedCatalog = process.env.OPENBOT_ENFORCE_SIGNED_CAS === '1', signedApproval = null } = {}) {
  if (!requireSignedCatalog) return true;
  if (!signedApproval || signedApproval.verified !== true || typeof signedApproval.keyId !== 'string' || !signedApproval.keyId.trim()) {
    fail('Production mode blocks unsigned direct Git plugin preparation; use a signed UnifiedCasPackSubstrate catalog release.', 'PLUGIN_GIT_UNSIGNED_BLOCKED');
  }
  return true;
}

async function prepareGit({ market, indexUrl, packageName, version, storeRoot, runtime, runtimeModule, fetchImpl = globalThis.fetch, signal, timeoutMs = 120000, requireSignedCatalog = process.env.OPENBOT_ENFORCE_SIGNED_CAS === '1', signedApproval = null }) {
  assertSignedGitPolicy({ requireSignedCatalog, signedApproval });
  const bounded = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...signal ? [signal] : []]);
  const index = await market.list({ indexUrl, signal: bounded });
  const selected = index.plugins.find(item => item.name === packageName)?.versions.find(item => item.version === version);
  if (!selected || selected.source.type !== 'git' || !selected.compatible) fail('Selected Git source is unavailable.', 'PLUGIN_VERSION_UNAVAILABLE');
  const { source, archiveUrl, subpath } = github(selected.source);
  const artifactId = sha(JSON.stringify([indexUrl, packageName, version, source]));
  await fsp.mkdir(storeRoot, { mode: 0o700, recursive: true }); privateDirectory(storeRoot);
  const artifacts = path.join(storeRoot, 'artifacts'), locks = path.join(storeRoot, 'locks');
  for (const dir of [artifacts, locks]) { await fsp.mkdir(dir, { mode: 0o700, recursive: true }); privateDirectory(dir); }
  const artifactDir = path.join(artifacts, artifactId), lockPath = path.join(locks, artifactId + '.lock');
  let lock;
  try { lock = await fsp.open(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') fail('Git plugin source is already being prepared.', 'PLUGIN_GIT_BUSY'); throw error; }
  const stage = path.join(storeRoot, 'stage-' + randomUUID());
  try {
    if (fs.existsSync(artifactDir)) return verifyGit(JSON.parse(regular(path.join(artifactDir, 'receipt.json'))), { storeRoot, runtime, indexUrl });
    const archive = await fetchArchive(fetchImpl, archiveUrl, bounded);
    const files = selectedFiles(archive, subpath, source.commit);
    let manifest; try { manifest = JSON.parse(files.get('package.json').toString('utf8')); } catch { fail('Git package manifest is invalid.'); }
    if (manifest.name !== packageName || manifest.version !== version) fail('Git package identity differs from the index.', 'PLUGIN_GIT_IDENTITY');
    safeDependencies(manifest);
    assertSharedPeerCompatibility(manifest, runtimeModule);
    await fsp.mkdir(stage, { mode: 0o700 }); const project = path.join(stage, 'project'); await fsp.mkdir(project, { mode: 0o700 });
    await fsp.writeFile(path.join(stage, 'archive.tgz'), archive, { mode: 0o600 });
    for (const [name, bytes] of files) { const target = path.join(project, name); await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await fsp.writeFile(target, bytes, { flag: 'wx', mode: 0o600 }); }
    await npmDependencies(project, bounded); bounded.throwIfAborted();
    const fingerprint = runtime.fingerprintBundle(project, { version });
    if (fingerprint.packageName !== packageName) fail('Git bundle package identity changed.', 'PLUGIN_GIT_IDENTITY');
    const lockSha256 = sha(regular(path.join(project, 'package-lock.json'), 16 * 1024 * 1024));
    const dependencySha256 = treeHash(path.join(project, 'node_modules'));
    const archiveSha256 = sha(archive);
    const receipt = { schema: 1, status: 'prepared', enabled: false, sourceType: 'git', artifactId, artifactDir, indexUrl, indexSha256: index.indexSha256,
      source, archiveUrl, archiveSha256, packageName, version, integrity: 'sha256-' + Buffer.from(archiveSha256, 'hex').toString('base64'),
      bundlePath: path.join(artifactDir, 'project'), bundleSha256: fingerprint.sha256, lockSha256, dependencySha256, lifecycleScripts: 'blocked', preparedAt: new Date().toISOString() };
    await fsp.writeFile(path.join(stage, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    await fsp.rename(stage, artifactDir); return receipt;
  } finally { await fsp.rm(stage, { recursive: true, force: true }); await lock.close(); await fsp.rm(lockPath, { force: true }); }
}
function verifyGit(receipt, { storeRoot, runtime, indexUrl }) {
  if (!receipt || receipt.schema !== 1 || receipt.status !== 'prepared' || receipt.enabled !== false || receipt.sourceType !== 'git' || receipt.lifecycleScripts !== 'blocked' ||
      receipt.indexUrl !== indexUrl || !HASH.test(receipt.indexSha256 || '') || !HASH.test(receipt.archiveSha256 || '') || !HASH.test(receipt.bundleSha256 || '') || !HASH.test(receipt.lockSha256 || '') || !HASH.test(receipt.dependencySha256 || '')) fail('Invalid Git receipt.', 'PLUGIN_GIT_RECEIPT');
  const { source, archiveUrl, subpath } = github(receipt.source);
  if (JSON.stringify(source) !== JSON.stringify(receipt.source) || archiveUrl !== receipt.archiveUrl ||
      receipt.integrity !== 'sha256-' + Buffer.from(receipt.archiveSha256, 'hex').toString('base64')) fail('Git source receipt differs from its pin.', 'PLUGIN_GIT_RECEIPT');
  const id = sha(JSON.stringify([indexUrl, receipt.packageName, receipt.version, source]));
  const artifactDir = path.join(storeRoot, 'artifacts', id), bundlePath = path.join(artifactDir, 'project');
  if (receipt.artifactId !== id || receipt.artifactDir !== artifactDir || receipt.bundlePath !== bundlePath) fail('Git receipt path differs from its source.', 'PLUGIN_GIT_RECEIPT');
  for (const dir of [storeRoot, path.join(storeRoot, 'artifacts'), artifactDir, bundlePath]) privateDirectory(dir);
  const persisted = JSON.parse(regular(path.join(artifactDir, 'receipt.json')));
  if (JSON.stringify(persisted) !== JSON.stringify(receipt)) fail('Git receipt changed.', 'PLUGIN_GIT_RECEIPT');
  const archive = regular(path.join(artifactDir, 'archive.tgz'), MAX_ARCHIVE);
  if (sha(archive) !== receipt.archiveSha256) fail('Git archive changed.', 'PLUGIN_GIT_CHANGED');
  const files = selectedFiles(archive, subpath, source.commit);
  const manifest = JSON.parse(files.get('package.json').toString('utf8'));
  if (manifest.name !== receipt.packageName || manifest.version !== receipt.version) fail('Git archive package identity changed.', 'PLUGIN_GIT_CHANGED');
  const fingerprint = runtime.fingerprintBundle(bundlePath, { version: receipt.version });
  for (const [name, bytes] of files) if (!regular(path.join(bundlePath, name), MAX_EXPANDED).equals(bytes)) fail('Installed Git package differs from its source archive.', 'PLUGIN_GIT_CHANGED');
  if (files.has('package-lock.json')) safeLock(files.get('package-lock.json'), manifest);
  else {
    const generated = safeLock(regular(path.join(bundlePath, 'package-lock.json'), 16 * 1024 * 1024), manifest);
    const peers = manifest.peerDependencies || {};
    const main = generated.packages[''];
    if (!canSkipDependencies(manifest) || Object.keys(generated.packages).length !== 1 ||
        Object.keys(peers).length && (JSON.stringify(main.peerDependencies) !== JSON.stringify(peers) ||
          JSON.stringify(main.peerDependenciesMeta) !== JSON.stringify(manifest.peerDependenciesMeta))) {
      fail('Generated Git package lock does not match the optional peers.', 'PLUGIN_GIT_CHANGED');
    }
  }
  if (fingerprint.bundlePath !== bundlePath || fingerprint.packageName !== receipt.packageName || fingerprint.sha256 !== receipt.bundleSha256 ||
      sha(regular(path.join(bundlePath, 'package-lock.json'), 16 * 1024 * 1024)) !== receipt.lockSha256 ||
      treeHash(path.join(bundlePath, 'node_modules')) !== receipt.dependencySha256) fail('Git package or dependencies changed.', 'PLUGIN_GIT_CHANGED');
  return receipt;
}
async function admitGit(receipt, review, options) {
  verifyGit(receipt, options);
  const rtPath = fileURLToPath(options.runtimeModule);
  const { normalizeWorkbenchContribution } = await import(require('node:url').pathToFileURL(path.join(path.dirname(rtPath), 'workbench.js')).href);
  const contribution = normalizeWorkbenchContribution(review.workbench, review.capabilities);
  return { id: review.id, version: receipt.version, bundlePath: receipt.bundlePath, sha256: receipt.bundleSha256, capabilities: structuredClone(review.capabilities),
    ...(contribution !== undefined ? { workbench: contribution } : {}) };
}
module.exports = { github, assertSignedGitPolicy, prepareGit, verifyGit, admitGit, selectedFiles };
