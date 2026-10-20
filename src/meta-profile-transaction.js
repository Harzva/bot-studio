'use strict';

// A deliberately narrow transaction: only bots.json and config.json participate.
// Call recovery before constructing any reader/runtime for this directory. The
// caller must not mutate either file concurrently, and only swaps memory after
// commitProfile returns ok. No shared persistence helper or .bak file is used.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const JOURNAL = '.meta-profile-transaction.json';
const FORMAT = 'openbot-meta-profile-transaction';
const TARGETS = ['bots.json', 'config.json'];
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 2 * Math.ceil(MAX_FILE_BYTES / 3) * 4 + 16384;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{32}$/;
const MESSAGES = {
  META_PROFILE_INVALID_INPUT: 'Meta Profile transaction input is invalid.',
  META_PROFILE_UNSAFE_PATH: 'Meta Profile transaction encountered an unsafe file.',
  META_PROFILE_TRANSACTION_PENDING: 'Meta Profile recovery is required before another import.',
  META_PROFILE_JOURNAL_INVALID: 'Meta Profile transaction journal is invalid; startup is blocked.',
  META_PROFILE_TRANSACTION_FAILED: 'Meta Profile import failed; previous configuration was restored.',
  META_PROFILE_RECOVERY_REQUIRED: 'Meta Profile recovery could not finish; startup and imports must remain blocked.'
};

function problem(code) {
  const error = new Error(MESSAGES[code]);
  error.code = code;
  return error;
}

function sanitized(error, fallback) {
  return problem(error && Object.hasOwn(MESSAGES, error.code) ? error.code : fallback);
}

function digest(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function fault(options, point) {
  if (options && typeof options.fault === 'function') options.fault(point);
}

function rootDirectory(dir, create) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) {
    throw problem('META_PROFILE_INVALID_INPUT');
  }
  const requested = path.resolve(dir);
  if (create) fs.mkdirSync(requested, { recursive: true, mode: 0o700 });
  let stat;
  try { stat = fs.lstatSync(requested); }
  catch (error) { if (!create && error.code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw problem('META_PROFILE_UNSAFE_PATH');
  // Ancestor aliases (for example macOS /var -> /private/var) are legitimate.
  // All subsequent fixed basenames are anchored in this canonical directory.
  return fs.realpathSync(requested);
}

function statFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw problem('META_PROFILE_UNSAFE_PATH');
  }
  return stat;
}

function readBounded(file, limit, privateFile = false) {
  const prior = statFile(file);
  if (!prior) return null;
  if (prior.size > limit || (privateFile && (prior.mode & 0o077) !== 0)) {
    throw problem('META_PROFILE_UNSAFE_PATH');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== prior.dev || opened.ino !== prior.ino ||
      opened.size > limit || (privateFile && (opened.mode & 0o077) !== 0)) {
      throw problem('META_PROFILE_UNSAFE_PATH');
    }
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fs.fstatSync(fd);
    const linked = statFile(file);
    if (length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs || !linked || linked.ino !== opened.ino ||
      linked.dev !== opened.dev || linked.size !== opened.size || length > limit) {
      throw problem('META_PROFILE_UNSAFE_PATH');
    }
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

function syncDirectory(root) {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writePrivate(file, bytes, reserved) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT |
    fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    if (reserved) reserved();
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function names(root, id, name) {
  return {
    target: path.join(root, name),
    stage: path.join(root, `.meta-profile-${id}-${name}.stage`),
    restore: path.join(root, `.meta-profile-${id}-${name}.rollback`)
  };
}

function markerPath(root, id) { return path.join(root, `.meta-profile-${id}.marker`); }

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function fileSize(value) { return Number.isSafeInteger(value) && value >= 0 && value <= MAX_FILE_BYTES; }

function journalCore(journal) {
  return { format: FORMAT, version: 1, id: journal.id, status: journal.status,
    files: journal.files.map(file => ({ name: file.name,
      before: file.before.exists ? { exists: true, bytes: file.before.bytes,
        size: file.before.size, sha256: file.before.sha256 } : { exists: false },
      after: { size: file.after.size, sha256: file.after.sha256 } })) };
}

function journalBytes(journal) {
  const core = journalCore(journal);
  return Buffer.from(JSON.stringify({ ...core, checksum: digest(JSON.stringify(core)) }) + '\n');
}

function readJournal(root) {
  const bytes = readBounded(path.join(root, JOURNAL), MAX_JOURNAL_BYTES, true);
  if (!bytes) return null;
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch (_) { throw problem('META_PROFILE_JOURNAL_INVALID'); }
  const invalid = () => { throw problem('META_PROFILE_JOURNAL_INVALID'); };
  if (!exactKeys(value, ['format', 'version', 'id', 'status', 'files', 'checksum']) ||
    value.format !== FORMAT || value.version !== 1 || !ID.test(value.id) ||
    !['pending', 'committed'].includes(value.status) || !HASH.test(value.checksum) ||
    !Array.isArray(value.files) || value.files.length !== TARGETS.length) invalid();
  for (let index = 0; index < TARGETS.length; index++) {
    const file = value.files[index];
    if (!exactKeys(file, ['name', 'before', 'after']) || file.name !== TARGETS[index] ||
      !exactKeys(file.after, ['size', 'sha256']) || !fileSize(file.after.size) || !HASH.test(file.after.sha256) ||
      !file.before || typeof file.before.exists !== 'boolean') invalid();
    if (!file.before.exists) {
      if (!exactKeys(file.before, ['exists'])) invalid();
    } else {
      if (!exactKeys(file.before, ['exists', 'bytes', 'size', 'sha256']) ||
        !fileSize(file.before.size) || !HASH.test(file.before.sha256) ||
        typeof file.before.bytes !== 'string' || file.before.bytes.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 ||
        file.before.bytes.length % 4 !== 0) invalid();
      // Canonical re-encoding also rejects non-base64 input, without a repeated
      // regexp whose engine stack could overflow on a large valid journal.
      const original = Buffer.from(file.before.bytes, 'base64');
      if (original.length !== file.before.size || original.toString('base64') !== file.before.bytes ||
        digest(original) !== file.before.sha256) invalid();
    }
  }
  if (digest(JSON.stringify(journalCore(value))) !== value.checksum) invalid();
  return value;
}

function matches(bytes, descriptor) {
  return bytes !== null && bytes.length === descriptor.size && digest(bytes) === descriptor.sha256;
}

function verifyAuxiliaryPaths(root, journal) {
  // Pending stages may be incomplete after a crash while writing; they are
  // never used by recovery. Their names/types must still be safe to remove.
  for (const file of journal.files) {
    const locations = names(root, journal.id, file.name);
    for (const filePath of [locations.stage, locations.restore]) {
      const stat = statFile(filePath);
      if (stat && (stat.size > MAX_FILE_BYTES || (stat.mode & 0o077) !== 0)) {
        throw problem('META_PROFILE_UNSAFE_PATH');
      }
    }
  }
  const marker = statFile(markerPath(root, journal.id));
  if (marker && (marker.size > MAX_JOURNAL_BYTES || (marker.mode & 0o077) !== 0)) {
    throw problem('META_PROFILE_UNSAFE_PATH');
  }
}

function verifyTargets(root, journal, committed) {
  for (const file of journal.files) {
    const current = readBounded(names(root, journal.id, file.name).target, MAX_FILE_BYTES);
    const isNew = matches(current, file.after);
    const isOld = file.before.exists ? matches(current, file.before) : current === null;
    if (committed ? !isNew : !isNew && !isOld) throw problem('META_PROFILE_RECOVERY_REQUIRED');
  }
}

function safeUnlink(file) {
  if (statFile(file)) fs.unlinkSync(file);
}

function cleanup(root, journal, options) {
  fault(options, 'before-cleanup');
  verifyAuxiliaryPaths(root, journal);
  for (const file of journal.files) {
    const locations = names(root, journal.id, file.name);
    safeUnlink(locations.stage);
    safeUnlink(locations.restore);
  }
  safeUnlink(markerPath(root, journal.id));
  syncDirectory(root);
  // Remove the authoritative record last; a crash before this is recoverable.
  safeUnlink(path.join(root, JOURNAL));
  syncDirectory(root);
}

function rollback(root, journal, options) {
  verifyAuxiliaryPaths(root, journal);
  verifyTargets(root, journal, false);
  for (const file of journal.files) {
    const locations = names(root, journal.id, file.name);
    // A previous rollback may have crashed writing this disposable temp file.
    safeUnlink(locations.restore);
    if (file.before.exists) writePrivate(locations.restore, Buffer.from(file.before.bytes, 'base64'));
  }
  syncDirectory(root);
  for (const file of journal.files) {
    fault(options, `before-rollback:${file.name}`);
    const locations = names(root, journal.id, file.name);
    statFile(locations.target);
    if (file.before.exists) {
      if (!matches(readBounded(locations.restore, MAX_FILE_BYTES, true), file.before)) {
        throw problem('META_PROFILE_RECOVERY_REQUIRED');
      }
      fs.renameSync(locations.restore, locations.target);
    } else safeUnlink(locations.target);
    fault(options, `after-rollback:${file.name}`);
  }
  syncDirectory(root);
  // Check precisely the old state, including absence, rather than accepting a
  // still-new target as verifyTargets(pending) necessarily does.
  for (const file of journal.files) {
    const current = readBounded(names(root, journal.id, file.name).target, MAX_FILE_BYTES);
    if (file.before.exists ? !matches(current, file.before) : current !== null) {
      throw problem('META_PROFILE_RECOVERY_REQUIRED');
    }
  }
  cleanup(root, journal, options);
}

function encodeDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem('META_PROFILE_INVALID_INPUT');
  const text = JSON.stringify(value, null, 2);
  if (typeof text !== 'string') throw problem('META_PROFILE_INVALID_INPUT');
  const encoded = JSON.parse(text);
  if (!encoded || typeof encoded !== 'object' || Array.isArray(encoded)) throw problem('META_PROFILE_INVALID_INPUT');
  const bytes = Buffer.from(text + '\n');
  if (bytes.length > MAX_FILE_BYTES) throw problem('META_PROFILE_INVALID_INPUT');
  return bytes;
}

function commitProfile(dir, payload, options = {}) {
  let root;
  let journal;
  let reserved = false;
  let markerPublished = false;
  let durableCommit = false;
  try {
    root = rootDirectory(dir, true);
    if (statFile(path.join(root, JOURNAL))) throw problem('META_PROFILE_TRANSACTION_PENDING');
    if (!payload || typeof payload !== 'object') throw problem('META_PROFILE_INVALID_INPUT');
    const staged = [encodeDocument(payload.state), encodeDocument(payload.configData)];
    const id = crypto.randomBytes(16).toString('hex');
    journal = { id, status: 'pending', files: TARGETS.map((name, index) => {
      const prior = readBounded(path.join(root, name), MAX_FILE_BYTES);
      return { name, before: prior === null ? { exists: false } : { exists: true,
        bytes: prior.toString('base64'), size: prior.length, sha256: digest(prior) },
      after: { size: staged[index].length, sha256: digest(staged[index]) } };
    }) };
    fault(options, 'before-journal');
    writePrivate(path.join(root, JOURNAL), journalBytes(journal), () => { reserved = true; });
    syncDirectory(root);
    fault(options, 'after-journal');
    fault(options, 'before-stage');
    for (let index = 0; index < journal.files.length; index++) {
      const file = journal.files[index];
      writePrivate(names(root, id, file.name).stage, staged[index]);
      fault(options, `after-stage:${file.name}`);
    }
    syncDirectory(root);
    verifyAuxiliaryPaths(root, journal);
    verifyTargets(root, journal, false);
    // Both staged JSON documents must be durable and hash-verified before the
    // first target is published. Recovery never promotes a staged document.
    for (const file of journal.files) {
      if (!matches(readBounded(names(root, id, file.name).stage, MAX_FILE_BYTES, true), file.after)) {
        throw problem('META_PROFILE_RECOVERY_REQUIRED');
      }
    }
    for (const file of journal.files) {
      fault(options, `before-publish:${file.name}`);
      const locations = names(root, id, file.name);
      statFile(locations.target);
      if (!matches(readBounded(locations.stage, MAX_FILE_BYTES, true), file.after)) {
        throw problem('META_PROFILE_RECOVERY_REQUIRED');
      }
      fs.renameSync(locations.stage, locations.target);
      fault(options, `after-publish:${file.name}`);
    }
    syncDirectory(root);
    verifyTargets(root, journal, true);
    fault(options, 'before-commit-marker');
    const finished = { ...journal, status: 'committed' };
    writePrivate(markerPath(root, id), journalBytes(finished));
    statFile(path.join(root, JOURNAL));
    fs.renameSync(markerPath(root, id), path.join(root, JOURNAL));
    markerPublished = true;
    syncDirectory(root);
    durableCommit = true;
    journal = finished;
    fault(options, 'after-commit-marker');
    cleanup(root, journal, options);
    return { ok: true, committed: true, cleanupPending: false };
  } catch (error) {
    if (!reserved) throw sanitized(error, 'META_PROFILE_INVALID_INPUT');
    if (markerPublished && !durableCommit) throw problem('META_PROFILE_RECOVERY_REQUIRED');
    if (durableCommit) {
      try {
        const persisted = readJournal(root);
        if (persisted) {
          if (persisted.id !== journal.id || persisted.status !== 'committed') throw problem('META_PROFILE_RECOVERY_REQUIRED');
          verifyAuxiliaryPaths(root, persisted);
          verifyTargets(root, persisted, true);
        } else verifyTargets(root, journal, true);
      } catch (_) { throw problem('META_PROFILE_RECOVERY_REQUIRED'); }
      return { ok: true, committed: true, cleanupPending: true };
    }
    try {
      const persisted = readJournal(root);
      if (!persisted || persisted.id !== journal.id || persisted.status !== 'pending') throw problem('META_PROFILE_RECOVERY_REQUIRED');
      rollback(root, persisted, options);
    } catch (_) { throw problem('META_PROFILE_RECOVERY_REQUIRED'); }
    throw problem('META_PROFILE_TRANSACTION_FAILED');
  }
}

function recoverProfileTransaction(dir, options = {}) {
  try {
    const root = rootDirectory(dir, false);
    if (!root) return { ok: true, recovered: false };
    const journal = readJournal(root);
    if (!journal) {
      TARGETS.forEach(name => statFile(path.join(root, name)));
      return { ok: true, recovered: false };
    }
    if (journal.status === 'committed') {
      verifyAuxiliaryPaths(root, journal);
      verifyTargets(root, journal, true);
      cleanup(root, journal, options);
      return { ok: true, recovered: true, status: 'committed' };
    }
    rollback(root, journal, options);
    return { ok: true, recovered: true, status: 'rolled-back' };
  } catch (error) {
    throw sanitized(error, 'META_PROFILE_RECOVERY_REQUIRED');
  }
}

module.exports = { commitProfile, recoverProfileTransaction };
