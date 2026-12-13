'use strict';

// Durable update journal + immutable DSH artifacts. Runtime orchestration is a
// separate host service; no downloaded code is imported by this store.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const semver = require('semver');
const { acquireNodeInstanceLock, LOCK_NAME } = require('./node-instance-lock');
const { installLocalDshBundle } = require('./local-dsh-bundle');
const { fingerprintBundle } = require('./desktop-plugin-fingerprint');
const contract = require('./desktop-plugin-contract');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const clone = x => JSON.parse(JSON.stringify(x));
const LIMIT = 8 * 1024 * 1024;
function fail(message, code = 'DESKTOP_PLUGIN_STORAGE') { throw Object.assign(new Error(message), { code }); }
function directory(dir, create = false) {
  if (!path.isAbsolute(dir) || path.normalize(dir) !== dir) fail('Plugin home must be an absolute physical path');
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat; try { stat = fs.lstatSync(current); } catch (e) { if (e.code !== 'ENOENT' || !create) throw e; fs.mkdirSync(current, { mode: 0o700 }); stat = fs.lstatSync(current); }
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Plugin directories cannot redirect through links');
  }
  const stat = fs.lstatSync(dir);
  if (stat.uid !== process.getuid() || stat.mode & 0o077 || fs.realpathSync(dir) !== dir) fail('Plugin directory must be private and owned by this user');
}
function readFile(file, maximum = LIMIT, privateFile = true) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.uid !== process.getuid() || privateFile && before.mode & 0o077 || before.size > maximum) fail('Unsafe plugin file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size) fail('Plugin file changed during open');
    const bytes = fs.readFileSync(fd), after = fs.lstatSync(file);
    if (bytes.length > maximum || after.ino !== opened.ino || after.dev !== opened.dev || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) fail('Plugin file changed during read');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function verifyFiles(bundle, release) {
  directory(bundle);
  let entries=0,totalBytes=0;
  const helpers = new Map(release.manifest.nativeHelpers.map(h => [h.path, h.sha256]));
  const rendererAssets = release.manifest.rendererAssets;
  const rendererPins = new Map(rendererAssets ? [...rendererAssets.scripts, ...rendererAssets.styles].map(asset => [asset.path, asset]) : []);
  function walk(dir, prefix = '') {
    if ((fs.lstatSync(dir).mode & 0o777) !== 0o500) fail('Plugin bundle directory seal changed');
    for (const name of fs.readdirSync(dir)) {
      if (++entries > 4000) fail('Plugin bundle entry limit exceeded');
      if (['node_modules', '.git'].includes(name)) fail('Desktop plugin bundles must be self-contained');
      const file = path.join(dir, name), rel = prefix + name, stat = fs.lstatSync(file);
      if (stat.isDirectory() && !stat.isSymbolicLink()) { directory(file); walk(file, rel + '/'); }
      else {
        if ((totalBytes += stat.size) > 32 * 1024 * 1024) fail('Plugin bundle size limit exceeded');
        const bytes = readFile(file, 32 * 1024 * 1024), mode = stat.mode & 0o777;
        if (stat.mode & 0o6000 || ![0o400, ...(helpers.has(rel) ? [0o500] : [])].includes(mode)) fail('Plugin bundle permissions changed');
        if (helpers.has(rel) && sha(bytes) !== helpers.get(rel)) fail('Native helper digest changed');
        const pin = rendererPins.get(rel);
        if (pin) {
          if (bytes.length !== pin.bytes || sha(bytes) !== pin.sha256) fail('Renderer asset differs from its signed pin');
          rendererPins.delete(rel);
        }
      }
    }
  }
  walk(bundle);
  if (rendererPins.size) fail('A signed renderer asset is missing from the package');
  for (const h of helpers.keys()) readFile(path.join(bundle, h));
  readFile(path.join(bundle, release.manifest.entry));
  const declared = JSON.parse(readFile(path.join(bundle, 'desktop-plugin.json')));
  if (contract.canonical(declared) !== contract.canonical(release.manifest)) fail('Package manifest differs from its signed release');
  const actual = fingerprintBundle(bundle, { version: release.manifest.version });
  if (actual.packageName !== release.packageName || actual.sha256 !== release.artifact.bundleSha256) fail('Installed plugin bytes differ from the signed release');
  return actual;
}
function syncAdmission(bundle) {
  function sync(file) {const fd=fs.openSync(file,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
  function walk(dir){for(const name of fs.readdirSync(dir)){const p=path.join(dir,name);fs.lstatSync(p).isDirectory()?walk(p):sync(p);}sync(dir);}
  walk(bundle);sync(path.join(path.dirname(bundle),'receipt.json'));sync(path.dirname(bundle));sync(path.dirname(path.dirname(bundle)));
}
const identity = release => `${release.manifest.id}@${release.manifest.version}@${release.artifact.bundleSha256}`;
const catalogKey = p => p.publisher + ':' + p.channel;
function newPlugin() { return { active: null, previous: null, enabled: false, epoch: 0, knownGood: [], pending: null, failures: {}, safeMode: false }; }

async function openDesktopPluginStore({ home, keys, host = {}, now = Date.now } = {}) {
  if (!Array.isArray(keys) || !keys.length || typeof now !== 'function') fail('Trusted publishers and a clock are required');
  keys = clone(keys); host = clone(host);
  directory(home, true);
  const lock = await acquireNodeInstanceLock(home);
  let lockBytes;
  try { lockBytes = readFile(path.join(home, LOCK_NAME)); } catch (e) { await lock.release(); throw e; }
  const file = path.join(home, 'desktop-plugins.json'), artifacts = path.join(home, 'artifacts');
  let state, savedBytes, closed = false, poisoned = false;
  function held() {
    if (closed || poisoned || !readFile(path.join(home, LOCK_NAME)).equals(lockBytes)) fail('Plugin store ownership is unavailable');
  }
  function unchanged() {
    held();
    const actual = fs.existsSync(file) ? readFile(file) : null;
    if ((actual === null) !== (savedBytes === null) || actual && !actual.equals(savedBytes)) fail('Plugin state changed outside this writer', 'DESKTOP_PLUGIN_CONFLICT');
  }
  function save(next) {
    unchanged();
    if (state.revision === Number.MAX_SAFE_INTEGER) fail('Plugin state revision exhausted');
    next.revision = state.revision + 1;
    const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
    if (bytes.length > LIMIT) fail('Plugin state exceeds its limit');
    const temp = path.join(home, '.desktop-plugins-' + crypto.randomUUID() + '.tmp');
    let renamed = false;
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      unchanged(); fs.renameSync(temp, file); renamed = true;
      const parent = fs.openSync(home, 'r'); try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      if (!readFile(file).equals(bytes)) fail('Plugin state commit was not confirmed');
      state = next; savedBytes = bytes;
    } catch (error) {
      if (renamed) poisoned = true; // Unknown durable outcome requires reopening.
      throw error;
    } finally { if (!renamed && fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  function mutate(fn, expectedRevision) {
    unchanged();
    if (expectedRevision !== undefined && expectedRevision !== state.revision) fail('Plugin approval became stale', 'DESKTOP_PLUGIN_CONFLICT');
    const next = clone(state), result = fn(next); save(next); return result;
  }
  function admitted(key) {
    held(); const record = state.releases[key]; if (!record) fail('Unknown admitted plugin version');
    contract.fields(record, ['release', 'receipt', 'publisher', 'channel', 'bundleId', 'admittedAt', 'signedCatalog']);
    const { release, receipt, publisher, channel } = record;
    const proof = contract.verifyCatalog(record.signedCatalog, { keys, now: record.admittedAt });
    if (proof.catalog.payload.publisher !== publisher || proof.catalog.payload.channel !== channel || !proof.releases.some(r => contract.canonical(r) === contract.canonical(release))) fail('Installed release lacks its publisher signature', 'DESKTOP_PLUGIN_SIGNATURE');
    contract.assertCompatible(release.manifest, host);
    const current = state.catalogs[publisher + ':' + channel];
    if (!current) fail('Admitted publisher catalog is missing');
    // Expiry prevents new downloads, not offline use of a previously admitted
    // package. Signature, revocation and compatibility are still checked.
    const catalog = contract.verifyCatalog(current.envelope, { keys, now: current.acceptedAt }).catalog.payload;
    if (catalog.minimumVersions[release.manifest.id] && semver.lt(release.manifest.version, catalog.minimumVersions[release.manifest.id]) ||
        catalog.revocations.some(r => r.id === release.manifest.id && r.version === release.manifest.version && r.bundleSha256 === release.artifact.bundleSha256)) fail('This installed plugin version has been revoked', 'DESKTOP_PLUGIN_REVOKED');
    const bundle = path.join(artifacts, record.bundleId, 'bundle');
    if (!/^[a-f0-9-]{36}$/.test(record.bundleId) || receipt.bundlePath !== bundle || identity(release) !== key || receipt.packageName !== release.packageName || receipt.version !== release.manifest.version || receipt.bundleSha256 !== release.artifact.bundleSha256 || receipt.sourceSha256 !== release.artifact.sha256) fail('Plugin receipt was redirected or changed');
    const diskReceipt = JSON.parse(readFile(path.join(path.dirname(bundle), 'receipt.json')));
    if (contract.canonical(diskReceipt) !== contract.canonical(receipt)) fail('Plugin admission receipt changed');
    verifyFiles(bundle, release);
    return clone(record);
  }
  try {
    directory(artifacts, true);
    savedBytes = fs.existsSync(file) ? readFile(file) : null;
    state = savedBytes ? JSON.parse(savedBytes) : { schema: 1, revision: 0, catalogs: {}, releases: {}, plugins: {} };
    contract.fields(state, ['schema', 'revision', 'catalogs', 'releases', 'plugins']);
    if (state.schema !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0) fail('Invalid plugin state');
    for (const name of ['catalogs', 'releases', 'plugins']) if (!state[name] || Array.isArray(state[name]) || typeof state[name] !== 'object' || Object.keys(state[name]).length > 256) fail('Invalid plugin state collection');
    // Validate JSON shape before any object lookup or recovery write.
    contract.plain(state);
    for (const [key, c] of Object.entries(state.catalogs)) {
      contract.fields(c, ['envelope', 'checkpoint', 'acceptedAt']);
      const verified = contract.verifyCatalog(c.envelope, { keys, now: c.acceptedAt });
      if (key !== catalogKey(verified.catalog.payload) || contract.canonical(c.checkpoint) !== contract.canonical(verified.checkpoint)) fail('Catalog checkpoint changed');
    }
    for (const [id, p] of Object.entries(state.plugins)) {
      contract.fields(p, ['active', 'previous', 'enabled', 'epoch', 'knownGood', 'pending', 'failures', 'safeMode']);
      if (!/^[a-z][a-z0-9.-]{0,99}$/.test(id) || typeof p.enabled !== 'boolean' || typeof p.safeMode !== 'boolean' || !Number.isSafeInteger(p.epoch) || p.epoch < 0 || !Array.isArray(p.knownGood) || new Set(p.knownGood).size !== p.knownGood.length || !p.failures || typeof p.failures !== 'object' || Array.isArray(p.failures)) fail('Invalid plugin lifecycle state');
      if ([p.active, p.previous].some(k => k !== null && typeof k !== 'string') || p.knownGood.some(k => typeof k !== 'string')) fail('Invalid plugin pointers');
      for (const [key, f] of Object.entries(p.failures)) {
        contract.fields(f, ['count', 'reason']);
        if (!state.releases[key] || state.releases[key].release.manifest.id !== id || !Number.isSafeInteger(f.count) || f.count < 1 || typeof f.reason !== 'string' || f.reason.length > 160) fail('Invalid plugin failure history');
      }
      for (const key of [p.active, p.previous, ...p.knownGood].filter(Boolean)) if (!state.releases[key] || state.releases[key].release.manifest.id !== id) fail('Invalid active plugin identity');
      if (p.pending) {
        contract.fields(p.pending, ['nonce', 'from', 'to', 'previousBefore', 'enabledBefore', 'phase', 'epoch']);
        const j = p.pending;
        if (!/^[a-f0-9-]{36}$/.test(j.nonce) || !['prepared', 'committed'].includes(j.phase) || typeof j.enabledBefore !== 'boolean' || !Number.isSafeInteger(j.epoch) || j.epoch !== p.epoch ||
            [j.from, j.previousBefore].some(k => k !== null && typeof k !== 'string') || typeof j.to !== 'string' ||
            [j.from, j.to, j.previousBefore].filter(Boolean).some(key => !state.releases[key] || state.releases[key].release.manifest.id !== id) || !j.to || p.active !== (j.phase === 'prepared' ? j.from : j.to)) fail('Invalid plugin update journal');
      }
    }
    // Do not execute code, restart tasks or erase data during recovery. Restore
    // the last usable pointer and the user's enable intent after interruption.
    if (Object.values(state.plugins).some(p => p.pending)) mutate(next => {
      for (const p of Object.values(next.plugins)) if (p.pending) {
        const j = p.pending; p.active = j.from; p.previous = j.previousBefore; p.enabled = !!j.from && j.enabledBefore;
        p.knownGood = p.knownGood.filter(k => k !== j.to || k === j.from);
        p.failures[j.to] = { count: (p.failures[j.to]?.count || 0) + 1, reason: 'interrupted-update' };
        if (p.epoch === Number.MAX_SAFE_INTEGER) fail('Plugin epoch exhausted'); p.epoch++; p.pending = null;
      }
    });
  } catch (error) { await lock.release(); throw error; }

  return Object.freeze({
    view() { unchanged(); return clone(state); },
    verify: admitted,
    acceptCatalog(envelope) {
      unchanged();
      // Verify before using publisher/channel as a state key.
      const first = contract.verifyCatalog(envelope, { keys, now: now() });
      const key = catalogKey(first.catalog.payload), checkpoint = state.catalogs[key]?.checkpoint;
      const verified = contract.verifyCatalog(envelope, { keys, checkpoint, now: now() });
      for (const r of verified.releases) if (Object.values(state.releases).some(old => old.release.manifest.id === r.manifest.id && old.release.manifest.version === r.manifest.version && contract.canonical(old.release) !== contract.canonical(r))) fail('Published plugin versions are immutable', 'DESKTOP_PLUGIN_VERSION_IMMUTABLE');
      if (checkpoint && checkpoint.sequence === verified.checkpoint.sequence) return clone(verified);
      mutate(next => { next.catalogs[key] = { envelope: verified.catalog, checkpoint: verified.checkpoint, acceptedAt: now() }; });
      return clone(verified);
    },
    async admit({ publisher, channel = 'stable', id, version, sourcePath } = {}) {
      unchanged();
      const catalog = state.catalogs[publisher + ':' + channel];
      if (!catalog) fail('A trusted current catalog is required');
      const verified = contract.verifyCatalog(catalog.envelope, { keys, checkpoint: catalog.checkpoint, now: now() });
      const release = verified.releases.find(r => r.manifest.id === id && r.manifest.version === version);
      if (!release) fail('Plugin version is absent from the signed catalog');
      contract.assertCompatible(release.manifest, host);
      const key = identity(release);
      if (state.releases[key]) return admitted(key);
      if (Object.keys(state.releases).length >= 128) fail('Retained plugin version limit reached');
      if (readFile(sourcePath, release.artifact.bytes, false).length !== release.artifact.bytes) fail('Plugin archive length differs');
      const receipt = await installLocalDshBundle({ sourcePath, runtimeModule: { fingerprintBundle }, storeRoot: artifacts, expectedPackageName: release.packageName, expectedVersion: version, expectedSourceSha256: release.artifact.sha256 });
      unchanged(); verifyFiles(receipt.bundlePath, release);
      if (state.releases[key]) fail('Concurrent admission of this version', 'DESKTOP_PLUGIN_CONFLICT');
      if (Object.keys(state.releases).length >= 128) fail('Retained plugin version limit reached');
      // A catalog change/revocation during asynchronous admission must not slip
      // into the installed set using the earlier authorization snapshot.
      if (contract.digest(state.catalogs[publisher + ':' + channel].envelope) !== contract.digest(catalog.envelope)) fail('Catalog changed during admission', 'DESKTOP_PLUGIN_CONFLICT');
      for (const helper of release.manifest.nativeHelpers) fs.chmodSync(path.join(receipt.bundlePath, helper.path), 0o500);
      syncAdmission(receipt.bundlePath);
      const record = { release, receipt, publisher, channel, bundleId: path.basename(path.dirname(receipt.bundlePath)), admittedAt: now(), signedCatalog: catalog.envelope };
      mutate(next => { next.releases[key] = record; next.plugins[id] ||= newPlugin(); });
      return admitted(key);
    },
    begin(id, target, { expectedRevision, approvedDigest, capabilities, rollback = false } = {}) {
      const record = admitted(target), before = state.plugins[id];
      if (!before || record.release.manifest.id !== id || before.pending || before.active === target) fail('Plugin transition is unavailable');
      if (expectedRevision !== state.revision || approvedDigest !== contract.digest(record.release) || contract.canonical(capabilities) !== contract.canonical(record.release.manifest.capabilities)) fail('Plugin approval does not bind this exact release', 'DESKTOP_PLUGIN_APPROVAL');
      if (before.active && state.releases[before.active].release.manifest.dataVersion !== record.release.manifest.dataVersion) fail('Data migration requires a separate backup/recovery protocol', 'DESKTOP_PLUGIN_MIGRATION_REQUIRED');
      if (rollback ? !before.knownGood.includes(target) : before.active && semver.lte(record.release.manifest.version, state.releases[before.active].release.manifest.version)) fail('Choose a newer version or an explicitly known-good rollback', 'DESKTOP_PLUGIN_VERSION');
      const nonce = crypto.randomUUID();
      mutate(next => { const p = next.plugins[id]; if (p.epoch === Number.MAX_SAFE_INTEGER) fail('Plugin epoch exhausted'); p.epoch++; p.pending = { nonce, from: p.active, to: target, previousBefore: p.previous, enabledBefore: p.enabled, phase: 'prepared', epoch: p.epoch }; }, expectedRevision);
      return clone(state.plugins[id].pending);
    },
    commit(id, nonce, { enabled } = {}) {
      if (typeof enabled !== 'boolean') fail('Activation must specify enable intent');
      const p = state.plugins[id]; if (!p?.pending || p.pending.nonce !== nonce || p.pending.phase !== 'prepared') fail('Stale plugin activation', 'DESKTOP_PLUGIN_CONFLICT');
      admitted(p.pending.to);
      mutate(next => { const p = next.plugins[id], j = p.pending; p.previous = j.from; p.active = j.to; p.enabled = enabled; p.safeMode = false; j.phase = 'committed'; });
      return clone(state.plugins[id]);
    },
    finish(id, nonce) {
      mutate(next => { const p = next.plugins[id]; if (!p?.pending || p.pending.nonce !== nonce || p.pending.phase !== 'committed') fail('Stale plugin cleanup', 'DESKTOP_PLUGIN_CONFLICT'); if (!p.knownGood.includes(p.active)) p.knownGood.push(p.active); delete p.failures[p.active]; p.pending = null; });
    },
    abort(id, nonce, reason = 'activation-failed') {
      mutate(next => { const p = next.plugins[id], j = p?.pending; if (!j || j.nonce !== nonce) fail('Stale plugin abort', 'DESKTOP_PLUGIN_CONFLICT'); p.active = j.from; p.previous = j.previousBefore; p.enabled = !!j.from && j.enabledBefore; p.failures[j.to] = { count: (p.failures[j.to]?.count || 0) + 1, reason: String(reason).slice(0,160) }; if (p.epoch === Number.MAX_SAFE_INTEGER) fail('Plugin epoch exhausted'); p.epoch++; p.pending = null; });
    },
    setEnabled(id, enabled) {
      if (typeof enabled !== 'boolean') fail('Invalid enable intent');
      const p = state.plugins[id]; if (!p?.active || p.pending) fail('Plugin is not ready');
      if (enabled) admitted(p.active);
      mutate(next => { const p = next.plugins[id]; if (p.epoch === Number.MAX_SAFE_INTEGER) fail('Plugin epoch exhausted'); p.enabled = enabled; p.epoch++; p.safeMode = false; });
    },
    recordCrash(id, key, epoch, reason = 'process-exit') {
      const p = state.plugins[id]; if (!p || p.active !== key || p.epoch !== epoch || p.pending) return false;
      mutate(next => { const p = next.plugins[id], count = (p.failures[key]?.count || 0) + 1; p.failures[key] = { count, reason: String(reason).slice(0,160) }; p.safeMode = count >= 3; }); return true;
    },
    uninstall(id, expectedRevision) {
      const p=state.plugins[id];if(!p||p.pending||p.enabled)fail('Disable and close the plugin before uninstalling');
      mutate(next=>{const p=next.plugins[id];if(p.epoch===Number.MAX_SAFE_INTEGER)fail('Plugin epoch exhausted');p.active=null;p.previous=null;p.safeMode=false;p.epoch++;},expectedRevision);
      // Immutable versions remain a recovery cache, never executable without a
      // fresh activation approval. User settings/media are not touched here.
    },
    async close() { if (closed) return; await lock.release(); closed = true; }
  });
}
module.exports = { openDesktopPluginStore, identity, verifyFiles };
