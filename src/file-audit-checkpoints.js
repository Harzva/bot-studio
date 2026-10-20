'use strict';

// A deliberately bounded, read-only workflow. This is not an agent replay engine.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const persistence = require('./persistence');

const SCHEMA = 1;
const KIND = 'read-only-file-audit';
const ALGORITHM_VERSION = 'sha256-structural-summary-v1';
const IMPLEMENTATION_VERSION = 'openbot-file-audit-v1:' + sha(fs.readFileSync(__filename));
const LIMITS = Object.freeze({ maxFiles: 256, maxEntries: 2048, maxDepth: 16,
  maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024,
  maxStateBytes: 1024 * 1024, maxPathBytes: 1024 });
const HEX = /^[a-f0-9]{64}$/;
const TOKEN = /^[a-f0-9]{32}$/;
const STEP_ERRORS = new Set(['INPUT_CHANGED', 'INPUT_UNREADABLE', 'INPUT_LIMIT', 'UNSAFE_PATH', 'PATH_UNAVAILABLE', 'STEP_FAILED', 'STATE_LIMIT']);

class FileAuditCheckpointError extends Error {
  constructor(code, message) { super(message); this.name = 'FileAuditCheckpointError'; this.code = code; }
}
function fail(code, message) { throw new FileAuditCheckpointError(code, message); }
function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
function digest(value) { return sha(canonical(value)); }
function stateDigestFor(state) { const { stateDigest, ...body } = state; return digest(body); }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function exact(value, keys) { return object(value) && Object.keys(value).sort().join('|') === [...keys].sort().join('|'); }
function integer(value, max = Number.MAX_SAFE_INTEGER) { return Number.isSafeInteger(value) && value >= 0 && value <= max; }
function inside(root, candidate) { return candidate === root || candidate.startsWith(root + path.sep); }
function stamp(stat) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'); }
function io(code, message, action) {
  try { return action(); } catch (error) {
    if (error instanceof FileAuditCheckpointError) throw error;
    fail(code, message);
  }
}

// Check every existing component: rejecting only a final symlink is insufficient.
function safePath(target, { missing = false, directory = false } = {}) {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = fs.lstatSync(current, { bigint: true }); } catch (error) {
      if (missing && error.code === 'ENOENT') return absolute;
      fail('PATH_UNAVAILABLE', 'An explicit root or state path does not exist or cannot be read.');
    }
    if (stat.isSymbolicLink()) fail('UNSAFE_PATH', 'Symlink paths are not permitted.');
    if (index < parts.length - 1 || directory) {
      if (!stat.isDirectory()) fail('UNSAFE_PATH', 'A required path component is not a directory.');
    } else if (!stat.isFile() || stat.nlink !== 1n) {
      fail('UNSAFE_PATH', 'File paths must be ordinary files with a single link.');
    }
  }
  return absolute;
}
function paths(options = {}, createParent = false) {
  if (!object(options) || typeof options.root !== 'string' || !options.root.trim() || typeof options.statePath !== 'string' || !options.statePath.trim()) {
    fail('EXPLICIT_PATHS_REQUIRED', 'Both root and statePath must be supplied explicitly.');
  }
  const root = fs.realpathSync.native(safePath(options.root, { directory: true }));
  let statePath = path.resolve(options.statePath);
  if (inside(root, statePath)) fail('STATE_INSIDE_INPUT', 'The state file must be outside the input root.');
  safePath(statePath, { missing: true });
  safePath(statePath + '.bak', { missing: true });
  // Resolve case aliases of existing ancestors before creating anything on a
  // case-insensitive filesystem. No symlink has been accepted above.
  let ancestor = statePath;
  const suffix = [];
  while (!fs.existsSync(ancestor)) { suffix.unshift(path.basename(ancestor)); ancestor = path.dirname(ancestor); }
  statePath = path.join(fs.realpathSync.native(ancestor), ...suffix);
  if (inside(root, statePath)) fail('STATE_INSIDE_INPUT', 'The state file must be outside the input root.');
  if (createParent) {
    io('STATE_PATH_UNAVAILABLE', 'The state directory cannot be created.', () => fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 }));
  }
  safePath(path.dirname(statePath), { directory: true });
  return { root, statePath };
}
function directorySync(file) {
  const fd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function readOrdinary(file, maxBytes, stateFile = false) {
  safePath(file, { directory: false });
  let fd;
  return io(stateFile ? 'STATE_UNREADABLE' : 'INPUT_UNREADABLE', 'A checkpoint or input file cannot be read safely.', () => {
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || (stateFile && before.nlink !== 1n)) fail('UNSAFE_PATH', 'Only ordinary files are permitted.');
    if (before.size > BigInt(maxBytes)) fail(stateFile ? 'STATE_LIMIT' : 'INPUT_LIMIT', 'A file exceeds the checkpoint size limit.');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (stamp(before) !== stamp(opened) || !opened.isFile()) fail('INPUT_CHANGED', 'A file changed while it was being opened.');
      // The fixed-size read prevents a concurrently growing file from defeating the byte cap.
      const buffer = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < buffer.length) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!count) fail('INPUT_CHANGED', 'A file changed while it was being read.');
        offset += count;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      safePath(file);
      const visible = fs.lstatSync(file, { bigint: true });
      if (stamp(opened) !== stamp(after) || stamp(after) !== stamp(visible)) fail('INPUT_CHANGED', 'A file changed while it was being read.');
      return buffer;
    } finally { fs.closeSync(fd); }
  });
}
function summarize(relative, bytes) {
  let lineFeeds = 0;
  let nulBytes = 0;
  for (const byte of bytes) { if (byte === 10) lineFeeds++; if (byte === 0) nulBytes++; }
  return { path: relative, sizeBytes: bytes.length, sha256: sha(bytes), summary: { lineFeeds, nulBytes } };
}
function inventory(root) {
  safePath(root, { directory: true });
  let entries = 0;
  let totalBytes = 0;
  const manifest = [];
  function walk(directory, depth) {
    if (depth > LIMITS.maxDepth) fail('INPUT_LIMIT', 'The input directory is too deep.');
    const before = fs.lstatSync(directory, { bigint: true });
    const children = io('INPUT_UNREADABLE', 'The input directory cannot be listed.', () => {
      const handle = fs.opendirSync(directory, { bufferSize: 32 });
      const names = [];
      try {
        let entry;
        while ((entry = handle.readSync())) {
          if (++entries > LIMITS.maxEntries) fail('INPUT_LIMIT', 'The input contains too many directory entries.');
          names.push(entry.name);
        }
      } finally { handle.closeSync(); }
      return names.sort();
    });
    for (const name of children) {
      if (name.includes('\uFFFD')) fail('UNSAFE_PATH', 'Input names must be valid UTF-8.');
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (Buffer.byteLength(relative) > LIMITS.maxPathBytes) fail('INPUT_LIMIT', 'An input path is too long.');
      const stat = io('INPUT_CHANGED', 'The input set changed during enumeration.', () => fs.lstatSync(absolute, { bigint: true }));
      if (stat.isSymbolicLink()) fail('UNSAFE_PATH', 'Input symlinks are not permitted.');
      if (stat.isDirectory()) walk(absolute, depth + 1);
      else {
        if (!stat.isFile()) fail('UNSAFE_PATH', 'Input entries must be ordinary files or directories.');
        if (manifest.length >= LIMITS.maxFiles || stat.size > BigInt(LIMITS.maxFileBytes)) fail('INPUT_LIMIT', 'The input exceeds the file count or per-file byte limit.');
        totalBytes += Number(stat.size);
        if (totalBytes > LIMITS.maxTotalBytes) fail('INPUT_LIMIT', 'The input exceeds the total byte limit.');
        const bytes = readOrdinary(absolute, LIMITS.maxFileBytes);
        manifest.push({ path: relative, sizeBytes: bytes.length, sha256: sha(bytes) });
      }
    }
    safePath(directory, { directory: true });
    if (stamp(before) !== stamp(fs.lstatSync(directory, { bigint: true }))) fail('INPUT_CHANGED', 'The input set changed during enumeration.');
  }
  walk(root, 0);
  manifest.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { manifest, inputFingerprint: digest(manifest) };
}
function validResult(result, file) {
  return exact(result, ['path', 'sizeBytes', 'sha256', 'summary']) && result.path === file.path &&
    result.sizeBytes === file.sizeBytes && result.sha256 === file.sha256 &&
    exact(result.summary, ['lineFeeds', 'nulBytes']) && integer(result.summary.lineFeeds, file.sizeBytes) &&
    integer(result.summary.nulBytes, file.sizeBytes) && result.summary.lineFeeds + result.summary.nulBytes <= file.sizeBytes;
}
function reportFor(steps) {
  const results = steps.map((step) => step.result);
  return { fileCount: results.length, totalBytes: results.reduce((sum, result) => sum + result.sizeBytes, 0),
    lineFeeds: results.reduce((sum, result) => sum + result.summary.lineFeeds, 0),
    filesWithNul: results.filter((result) => result.summary.nulBytes > 0).length,
    resultsSha256: digest(steps.map((step) => ({ path: step.path, resultDigest: step.resultDigest }))) };
}
function validate(state, root, snapshot) {
  if (!exact(state, ['schema', 'kind', 'id', 'root', 'implementationVersion', 'algorithmVersion', 'inputFingerprint', 'manifest', 'steps', 'status', 'revision', 'writer', 'report', 'reportDigest', 'stateDigest'])) fail('INVALID_STATE', 'The checkpoint schema is invalid.');
  if (state.schema !== SCHEMA || state.kind !== KIND) fail('INVALID_STATE', 'The checkpoint schema or workflow is unsupported.');
  if (state.implementationVersion !== IMPLEMENTATION_VERSION || state.algorithmVersion !== ALGORITHM_VERSION) fail('VERSION_MISMATCH', 'The checkpoint implementation or algorithm version differs or is missing.');
  if (!TOKEN.test(state.id) || state.root !== root || !integer(state.revision) || !exact(state.writer, ['pid', 'token']) || !Number.isSafeInteger(state.writer.pid) || state.writer.pid < 1 || !TOKEN.test(state.writer.token)) fail('INVALID_STATE', 'The checkpoint identity, root, revision or writer is invalid.');
  if (!HEX.test(state.stateDigest) || stateDigestFor(state) !== state.stateDigest) fail('STATE_DIGEST_MISMATCH', 'The checkpoint state digest does not match.');
  if (!Array.isArray(state.manifest) || !Array.isArray(state.steps) || state.manifest.length > LIMITS.maxFiles || state.manifest.length !== state.steps.length) fail('INVALID_STATE', 'The checkpoint input or step count is invalid.');
  if (!HEX.test(state.inputFingerprint) || state.inputFingerprint !== digest(state.manifest)) fail('INPUT_FINGERPRINT_MISMATCH', 'The stored input fingerprint does not match.');
  if (canonical(state.manifest) !== canonical(snapshot.manifest) || state.inputFingerprint !== snapshot.inputFingerprint) fail('INPUT_CHANGED', 'The input file set or file contents have changed.');
  let openStep = false;
  let uncertain = 0;
  for (let index = 0; index < state.steps.length; index++) {
    const step = state.steps[index];
    if (!exact(step, ['id', 'tool', 'path', 'status', 'result', 'resultDigest', 'errorCode']) || step.id !== 'file-' + index || step.tool !== 'file-audit.read-metadata' || step.path !== state.manifest[index].path || !['pending', 'running', 'confirmed', 'unknown'].includes(step.status)) fail('INVALID_STEP', 'A checkpoint step or read-only tool is invalid.');
    if (step.status === 'confirmed') {
      if (openStep || step.errorCode !== null || !HEX.test(step.resultDigest) || step.resultDigest !== digest(step.result) || !validResult(step.result, snapshot.manifest[index])) fail('RESULT_MISMATCH', 'A confirmed result is out of order or does not match its shape, digest and input manifest.');
    } else {
      openStep = true;
      if (step.result !== null || step.resultDigest !== null || (step.status !== 'unknown' && step.errorCode !== null) || (step.status === 'unknown' && !STEP_ERRORS.has(step.errorCode))) fail('INVALID_STEP', 'An unconfirmed step contains an invalid result.');
      if (step.status === 'running' || step.status === 'unknown') {
        if (++uncertain > 1 || state.steps.slice(index + 1).some((next) => next.status !== 'pending')) fail('INVALID_STEP', 'Uncertain execution must remain at one explicit boundary.');
      }
    }
  }
  const confirmed = state.steps.filter((step) => step.status === 'confirmed').length;
  const validStatus = state.status === 'created' ? confirmed === 0 && uncertain === 0 :
    state.status === 'paused' ? uncertain === 0 :
    state.status === 'completed' ? confirmed === state.steps.length && uncertain === 0 :
    state.status === 'running' ? state.steps.some((step) => step.status === 'running') && uncertain === 1 :
    state.status === 'unknown' ? state.steps.some((step) => step.status === 'unknown') && uncertain === 1 : false;
  if (!validStatus) fail('INVALID_STATE', 'The checkpoint status is inconsistent with its steps.');
  if (state.status === 'completed') {
    if (canonical(state.report) !== canonical(reportFor(state.steps)) || state.reportDigest !== digest(state.report)) fail('RESULT_MISMATCH', 'The aggregate report does not match the confirmed results.');
  } else if (state.report !== null || state.reportDigest !== null) fail('INVALID_STATE', 'Only completed checkpoints may have an aggregate report.');
  return state;
}
function load(statePath, root, snapshot) {
  const bytes = readOrdinary(statePath, LIMITS.maxStateBytes, true);
  const read = persistence.readJson(statePath, null, object);
  if (read.warning || !read.value) fail('STATE_CORRUPT', 'The primary state is unreadable or corrupt; backup recovery is never automatic.');
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { fail('STATE_CORRUPT', 'The primary state is corrupt; backup recovery is never automatic.'); }
  if (canonical(parsed) !== canonical(read.value)) fail('STATE_CHANGED', 'The state changed while being read.');
  validate(parsed, root, snapshot);
  return { state: parsed, bytesDigest: sha(bytes) };
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function lockDocument(lockPath) {
  const bytes = readOrdinary(lockPath, 4096, true);
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch (_) { fail('LOCK_INVALID', 'The checkpoint lock is corrupt and requires manual review.'); }
  if (!exact(value, ['schema', 'pid', 'token', 'checkpointId', 'revision', 'stateSha256']) || value.schema !== SCHEMA || !Number.isSafeInteger(value.pid) || value.pid < 1 || !TOKEN.test(value.token) || !TOKEN.test(value.checkpointId) || !integer(value.revision) || !(value.stateSha256 === null || HEX.test(value.stateSha256))) fail('LOCK_INVALID', 'The checkpoint lock credentials are invalid.');
  return { value, bytesDigest: sha(bytes), ino: fs.lstatSync(lockPath).ino };
}
function acquire(statePath, loaded, checkpointId) {
  const lockPath = statePath + '.lock';
  const recoveryPath = lockPath + '.recovery';
  const token = crypto.randomBytes(16).toString('hex');
  let recoveryFd;
  function writeNew() {
    safePath(lockPath, { missing: true });
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    const value = { schema: SCHEMA, pid: process.pid, token, checkpointId, revision: loaded ? loaded.state.revision : 0, stateSha256: loaded ? loaded.bytesDigest : null };
    try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    directorySync(lockPath);
    return { path: lockPath, value, ino: fs.lstatSync(lockPath).ino };
  }
  try {
    safePath(recoveryPath, { missing: true });
    if (fs.existsSync(recoveryPath)) fail('LOCKED', 'Checkpoint lock recovery is already in progress or needs manual review.');
    try { return writeNew(); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const prior = lockDocument(lockPath);
    if (alive(prior.value.pid)) fail('LOCKED', 'Another live process owns this checkpoint.');
    if (!loaded || prior.value.checkpointId !== loaded.state.id || prior.value.revision !== loaded.state.revision || prior.value.stateSha256 !== loaded.bytesDigest || prior.value.token !== loaded.state.writer.token || prior.value.pid !== loaded.state.writer.pid) fail('STALE_LOCK_MISMATCH', 'A dead-process lock does not match the state credentials; manual review is required.');
    try { recoveryFd = fs.openSync(recoveryPath, 'wx', 0o600); } catch (_) { fail('LOCKED', 'Another process is recovering this checkpoint lock.'); }
    fs.writeFileSync(recoveryFd, token);
    fs.fsyncSync(recoveryFd);
    const check = lockDocument(lockPath);
    const stateBytes = readOrdinary(statePath, LIMITS.maxStateBytes, true);
    if (check.ino !== prior.ino || check.bytesDigest !== prior.bytesDigest || sha(stateBytes) !== loaded.bytesDigest || alive(prior.value.pid)) fail('STALE_LOCK_MISMATCH', 'Lock or state credentials changed during recovery.');
    fs.unlinkSync(lockPath);
    return writeNew();
  } catch (error) {
    if (error instanceof FileAuditCheckpointError) throw error;
    fail('LOCK_UNAVAILABLE', 'The checkpoint lock cannot be acquired safely.');
  } finally {
    if (recoveryFd !== undefined) {
      // This process only removes the recovery credential it created.
      const owned = fs.fstatSync(recoveryFd);
      fs.closeSync(recoveryFd);
      if (fs.existsSync(recoveryPath) && fs.lstatSync(recoveryPath).ino === owned.ino && fs.readFileSync(recoveryPath, 'utf8') === token) fs.unlinkSync(recoveryPath);
    }
  }
}
function assertLock(lock) {
  const current = lockDocument(lock.path);
  if (current.ino !== lock.ino || canonical(current.value) !== canonical(lock.value)) fail('LOCK_LOST', 'The checkpoint lock changed; execution has stopped.');
}
function release(lock) {
  assertLock(lock);
  fs.unlinkSync(lock.path);
  directorySync(lock.path);
}
function save(statePath, state, lock) {
  assertLock(lock);
  safePath(statePath, { missing: true });
  safePath(statePath + '.bak', { missing: true });
  let prior = null;
  if (lock.value.stateSha256 !== null) {
    prior = readOrdinary(statePath, LIMITS.maxStateBytes, true);
    if (sha(prior) !== lock.value.stateSha256) fail('STATE_CHANGED', 'The checkpoint changed outside its owning process.');
  } else if (fs.existsSync(statePath)) fail('STATE_EXISTS', 'The state file already exists.');
  state.revision++;
  state.writer = { pid: process.pid, token: lock.value.token };
  state.stateDigest = stateDigestFor(state);
  if (Buffer.byteLength(JSON.stringify(state, null, 2) + '\n') > LIMITS.maxStateBytes) fail('STATE_LIMIT', 'The checkpoint exceeds the state byte limit.');
  io('STATE_WRITE_FAILED', 'The checkpoint could not be durably saved; it must be inspected before further execution.', () => {
    // The generic writer must never open the canonical .bak path. Give it a
    // fresh private staging directory, then install both files with rename.
    const staging = fs.mkdtempSync(path.join(path.dirname(statePath), '.file-audit-'));
    try {
      const stagedState = path.join(staging, 'state.json');
      persistence.writeJson(stagedState, state);
      const expected = Buffer.from(JSON.stringify(state, null, 2) + '\n');
      if (!readOrdinary(stagedState, LIMITS.maxStateBytes, true).equals(expected)) fail('STATE_WRITE_FAILED', 'The staged checkpoint does not match the intended confirmation.');
      function checkCurrent() {
        assertLock(lock);
        safePath(statePath, { missing: true });
        if (prior ? sha(readOrdinary(statePath, LIMITS.maxStateBytes, true)) !== lock.value.stateSha256 : fs.existsSync(statePath)) fail('STATE_CHANGED', 'The checkpoint changed during commit.');
      }
      checkCurrent();
      if (prior) {
        const stagedBackup = path.join(staging, 'previous.json');
        const backupFd = fs.openSync(stagedBackup, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeFileSync(backupFd, prior); fs.fsyncSync(backupFd); } finally { fs.closeSync(backupFd); }
        checkCurrent();
        // rename replaces a raced-in symlink itself; it never follows its target.
        fs.renameSync(stagedBackup, statePath + '.bak');
        directorySync(statePath);
      }
      checkCurrent();
      fs.renameSync(stagedState, statePath);
      directorySync(statePath);
      const committed = readOrdinary(statePath, LIMITS.maxStateBytes, true);
      if (!committed.equals(expected)) fail('STATE_WRITE_FAILED', 'The saved checkpoint does not match the intended confirmation.');
      assertLock(lock);
      lock.value.revision = state.revision;
      lock.value.stateSha256 = sha(committed);
      const fd = fs.openSync(lock.path, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
      try {
        if (fs.fstatSync(fd).ino !== lock.ino) fail('LOCK_LOST', 'The checkpoint lock changed during commit.');
        fs.ftruncateSync(fd, 0);
        fs.writeFileSync(fd, JSON.stringify(lock.value));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  });
}
function publicView(state, executedSteps = 0) {
  return { schema: SCHEMA, kind: KIND, id: state.id, status: state.status, revision: state.revision,
    implementationVersion: state.implementationVersion, algorithmVersion: state.algorithmVersion,
    inputFingerprint: state.inputFingerprint, fileCount: state.manifest.length,
    totalBytes: state.manifest.reduce((sum, item) => sum + item.sizeBytes, 0),
    confirmedSteps: state.steps.filter((step) => step.status === 'confirmed').length,
    pendingSteps: state.steps.filter((step) => step.status === 'pending').length,
    uncertainSteps: state.steps.filter((step) => ['running', 'unknown'].includes(step.status)).length,
    executedSteps, resumable: state.status === 'paused',
    steps: state.steps.map((step, index) => ({ id: step.id, status: step.status, pathSha256: sha(step.path),
      inputSha256: state.manifest[index].sha256, sizeBytes: state.manifest[index].sizeBytes,
      resultDigest: step.resultDigest, summary: step.result ? step.result.summary : null, errorCode: step.errorCode })),
    report: state.report, reportDigest: state.reportDigest };
}
function createCheckpoint(options) {
  const { root, statePath } = paths(options, true);
  if (fs.existsSync(statePath) || fs.existsSync(statePath + '.bak')) fail('STATE_EXISTS', 'The state or its backup already exists; creation will not replace it.');
  const snapshot = inventory(root);
  const id = crypto.randomBytes(16).toString('hex');
  const lock = acquire(statePath, null, id);
  let failure;
  try {
    const state = { schema: SCHEMA, kind: KIND, id, root, implementationVersion: IMPLEMENTATION_VERSION,
      algorithmVersion: ALGORITHM_VERSION, inputFingerprint: snapshot.inputFingerprint, manifest: snapshot.manifest,
      steps: snapshot.manifest.map((file, index) => ({ id: 'file-' + index, tool: 'file-audit.read-metadata', path: file.path, status: 'pending', result: null, resultDigest: null, errorCode: null })),
      status: 'created', revision: 0, writer: { pid: process.pid, token: lock.value.token }, report: null, reportDigest: null, stateDigest: '' };
    save(statePath, state, lock);
    return publicView(state);
  } catch (error) { failure = error; throw error; }
  finally { try { release(lock); } catch (error) { if (!failure) throw error; } }
}
function inspectCheckpoint(options) {
  const { root, statePath } = paths(options);
  return publicView(load(statePath, root, inventory(root)).state);
}
function executeCheckpoint(options, resume) {
  const { root, statePath } = paths(options);
  const maxSteps = options.maxSteps === undefined ? LIMITS.maxFiles : options.maxSteps;
  if (!integer(maxSteps, LIMITS.maxFiles)) fail('INVALID_MAX_STEPS', 'maxSteps must be an integer between 0 and ' + LIMITS.maxFiles + '.');
  const snapshot = inventory(root);
  const initial = load(statePath, root, snapshot);
  const lock = acquire(statePath, initial, initial.state.id);
  let state;
  let executedSteps = 0;
  let failure;
  try {
    const current = load(statePath, root, inventory(root));
    if (current.bytesDigest !== initial.bytesDigest) fail('STATE_CHANGED', 'The checkpoint changed before lock acquisition.');
    state = current.state;
    if (state.status === 'running' || state.status === 'unknown') fail('UNCERTAIN_EXECUTION', 'An execution boundary is uncertain. Manual review is required; pending replay is forbidden.');
    if (resume ? !['paused', 'completed'].includes(state.status) : state.status !== 'created') fail('EXPLICIT_RESUME_REQUIRED', resume ? 'Only an explicitly paused or completed checkpoint can be resumed.' : 'run only accepts a newly created checkpoint; use explicit resume after a safe pause.');
    if (state.status === 'completed') return publicView(state);
    for (let index = 0; index < state.steps.length; index++) {
      const step = state.steps[index];
      if (step.status === 'confirmed') continue;
      if (executedSteps >= maxSteps) break;
      step.status = 'running';
      state.status = 'running';
      save(statePath, state, lock); // Durable uncertainty boundary precedes the file operation.
      try {
        const result = summarize(step.path, readOrdinary(path.join(root, step.path), LIMITS.maxFileBytes));
        if (!validResult(result, snapshot.manifest[index])) fail('INPUT_CHANGED', 'An input changed during step execution.');
        step.result = result;
        step.resultDigest = digest(result);
        step.status = 'confirmed';
        state.status = 'paused';
        save(statePath, state, lock); // Only this confirmed, durably stored result may be skipped.
        executedSteps++;
      } catch (error) {
        step.status = 'unknown'; step.result = null; step.resultDigest = null;
        step.errorCode = error instanceof FileAuditCheckpointError ? error.code : 'STEP_FAILED';
        state.status = 'unknown';
        // If confirmation itself failed, do not overwrite ambiguous on-disk evidence.
        if (!(error instanceof FileAuditCheckpointError) || !['STATE_WRITE_FAILED', 'LOCK_LOST', 'STATE_CHANGED'].includes(error.code)) save(statePath, state, lock);
        throw error;
      }
    }
    if (inventory(root).inputFingerprint !== state.inputFingerprint) fail('INPUT_CHANGED', 'The input file set or contents changed before the safe boundary.');
    if (state.steps.every((step) => step.status === 'confirmed')) {
      state.status = 'completed'; state.report = reportFor(state.steps); state.reportDigest = digest(state.report);
    } else state.status = 'paused';
    save(statePath, state, lock);
    return publicView(state, executedSteps);
  } catch (error) { failure = error; throw error; }
  finally { try { release(lock); } catch (error) { if (!failure) throw error; } }
}
function runCheckpoint(options) { return executeCheckpoint(options, false); }
function resumeCheckpoint(options) { return executeCheckpoint(options, true); }

module.exports = { createCheckpoint, runCheckpoint, inspectCheckpoint, resumeCheckpoint,
  FileAuditCheckpointError, SCHEMA, KIND, IMPLEMENTATION_VERSION, ALGORITHM_VERSION, LIMITS };
