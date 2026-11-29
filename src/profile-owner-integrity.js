'use strict';

// An integrity envelope belongs to the existing owner file. It is not a
// second request/acceptance ledger. The checksum detects accidental/old-writer
// stripping; it is not authentication or an independently durable rollback
// counter. A coherent rehash/rollback before opening is outside this contract.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite } = require('./unified-thread-store');
const MARKER = '.unified-workspace-profile.json';
const PROFILE_SCHEMA = 'openbot.unified-profile/2';
const OWNER_SCHEMA = 'openbot.owner-store/1';
const OWNER_FILES = Object.freeze({
  'health-scheduler': 'bot-health-scheduler.json',
  'health-history': 'bot-health-history.json',
  taskboard: 'tasks.json',
  'desktop-steering': 'desktop-steering/desktop-steering.json',
});
const MAX_BYTES = 128 * 1024 * 1024;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw Object.assign(new Error(message), { code: 'UW_OWNER_INTEGRITY_REQUIRED' }); };
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function readBytes(file, maxBytes = MAX_BYTES) {
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
        before.uid !== process.getuid() || before.size > maxBytes) fail('Owner file is not a safe regular file');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd), buffer = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < buffer.length) { const got = fs.readSync(fd, buffer, count, buffer.length - count, null); if (!got) break; count += got; }
    const bytes = buffer.subarray(0, count), after = fs.fstatSync(fd), current = fs.lstatSync(file);
    if (opened.dev !== before.dev || opened.ino !== before.ino || after.size !== before.size ||
        bytes.length !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        current.dev !== before.dev || current.ino !== before.ino || current.isSymbolicLink()) fail('Owner file changed during read');
    return bytes;
  } catch (error) {
    if (error.code === 'ENOENT' && fd === undefined) return null;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function parse(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch (_) { return fail('Owner document is damaged; preserve its original bytes'); }
}

function readProfileMarker(home) {
  const bytes = readBytes(path.join(home, MARKER), 1024 * 1024);
  if (bytes === null) return null;
  const marker = parse(bytes);
  if (!object(marker) || !['openbot.unified-profile/1', PROFILE_SCHEMA].includes(marker.schema)) {
    throw Object.assign(new Error('This profile requires another Bot Studio version'), { code: 'UW_PROFILE_SCHEMA_UNSUPPORTED' });
  }
  if (marker.schema === PROFILE_SCHEMA) {
    if (!['migrating', 'ready'].includes(marker.state) || typeof marker.migrationId !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(marker.migrationId) || !object(marker.owners) ||
        Object.keys(marker.owners).sort().join(',') !== Object.keys(OWNER_FILES).sort().join(',') ||
        !object(marker.ownerReceipt) || !path.isAbsolute(marker.ownerReceipt.file || '') ||
        !validDigest(marker.ownerReceipt.sha256)) fail('Profile owner migration record is invalid');
    for (const [owner, file] of Object.entries(OWNER_FILES)) {
      const entry = marker.owners[owner];
      if (!object(entry) || entry.file !== file || entry.schema !== OWNER_SCHEMA ||
          typeof entry.incarnation !== 'string' || !/^[a-f0-9]{32}$/.test(entry.incarnation)) fail('Owner binding is invalid');
    }
  }
  return marker;
}

function emptyPayload(owner) {
  if (owner === 'health-scheduler') return { version: 3, config: { enabled: false }, state: { requests: {} } };
  if (owner === 'health-history') return { version: 1, events: [], runs: {} };
  if (owner === 'taskboard') return { version: 1, tasks: [] };
  if (owner === 'desktop-steering') return { schema: 'openbot.desktop-steering/1', records: [], blockedLanes: [] };
  return fail('Unknown profile owner');
}

// Preserve legacy payloads byte-for-value during sealing. Detailed record
// validators remain with their owners; no lossy load/serialize is run here.
function validPayload(owner, doc) {
  if (!object(doc)) return false;
  if (owner === 'health-history') return doc.version === 1 && Array.isArray(doc.events) && object(doc.runs);
  if (owner === 'taskboard') {
    try { return doc.version === 1 && Array.isArray(doc.tasks) && doc.tasks.every(object) && require('./tasks').validTaskIntegrityRows(doc.tasks); }
    catch (_) { return false; }
  }
  if (owner === 'desktop-steering') {
    try { return require('./desktop-steering').validateJournal(doc) === true; }
    catch (_) { return false; }
  }
  if (owner === 'health-scheduler') {
    if (![1, 2, 3].includes(doc.version) || !object(doc.config) || !object(doc.state)) return false;
    if (doc.config.enabled !== undefined && typeof doc.config.enabled !== 'boolean') return false;
    if (Object.entries(doc.config).some(([key, value]) => key !== 'enabled' &&
        ['intervalMinutes','minGapMinutes','maxPerCycle','dailyBudget','concurrency','backoffBaseMinutes','backoffMaxMinutes'].includes(key) &&
        (typeof value !== 'number' || !Number.isFinite(value)))) return false;
    if (doc.version === 3 && !object(doc.state.requests)) return false;
    if (doc.state.requests !== undefined && (!object(doc.state.requests) ||
        Object.entries(doc.state.requests).some(([id, row]) => !/^[a-f0-9]{32}$/.test(id) ||
          !object(row) || !['reserved', 'sent', 'unknown', 'released'].includes(row.status)))) return false;
    return true;
  }
  return false;
}

function normalizeLegacyPayload(owner, doc) {
  // The old desktop accepted both raw task arrays and an unversioned {tasks}
  // wrapper. Canonicalize only that wrapper; every task/accepted fact stays.
  if (owner === 'taskboard') {
    if (Array.isArray(doc)) return { version: 1, tasks: doc };
    if (object(doc) && doc.version === undefined && Array.isArray(doc.tasks)) return { ...doc, version: 1 };
  }
  return doc;
}

function ownerPath(home, owner, file = OWNER_FILES[owner]) {
  if (!path.isAbsolute(home || '') || !Object.hasOwn(OWNER_FILES,owner) || file !== OWNER_FILES[owner]) fail('Owner path does not match the profile contract');
  const target = path.join(home, file);
  let current = home;
  for (const piece of file.split('/').slice(0, -1)) {
    current = path.join(current, piece);
    try { const stat = fs.lstatSync(current); if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Owner parent is unsafe'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}

function envelopeCore(envelope) {
  return { schema: envelope.schema, owner: envelope.owner, incarnation: envelope.incarnation,
    revision: envelope.revision, payload: envelope.payload };
}
function sealOwner(owner, incarnation, revision, payload) {
  if (!validPayload(owner, payload) || !Number.isSafeInteger(revision) || revision < 0) fail('Invalid owner payload or revision');
  const core = { schema: OWNER_SCHEMA, owner, incarnation, revision, payload: structuredClone(payload) };
  return { ...core, checksum: digest(JSON.stringify(core)) };
}
function verifyOwner(envelope, owner, binding) {
  if (!object(envelope) || Object.keys(envelope).sort().join(',') !== 'checksum,incarnation,owner,payload,revision,schema' ||
      envelope.schema !== OWNER_SCHEMA || envelope.owner !== owner || envelope.incarnation !== binding.incarnation ||
      !Number.isSafeInteger(envelope.revision) || envelope.revision < 0 ||
      !validDigest(envelope.checksum) || envelope.checksum !== digest(JSON.stringify(envelopeCore(envelope))) ||
      !validPayload(owner, envelope.payload)) fail('Owner integrity or schema check failed; recovery is required');
  return envelope;
}

function validateProfileOwners(home, marker = readProfileMarker(home)) {
  if (marker?.schema !== PROFILE_SCHEMA || marker.state !== 'ready') fail('Profile owner migration is not ready');
  for (const [owner, file] of Object.entries(OWNER_FILES)) {
    const bytes = readBytes(ownerPath(home, owner, file));
    if (bytes === null) fail('A required owner file is missing');
    verifyOwner(parse(bytes), owner, marker.owners[owner]);
  }
  return true;
}

function createProfileOwnerStore({ home, owner, file = OWNER_FILES[owner], validate, write = atomicWrite } = {}) {
  const target = ownerPath(home, owner, file);
  let pin, incarnation, sealed = false, fault = null;
  const reject = error => { fault ||= error; throw fault; };
  function inspect() {
    if (fault) throw fault;
    try {
      const marker = readProfileMarker(home), required = marker?.schema === PROFILE_SCHEMA;
      if (required && marker.state !== 'ready') fail('Profile migration must finish before owner admission');
      if (sealed && !required) fail('Profile owner barrier was removed');
      if (required && incarnation && marker.owners[owner].incarnation !== incarnation) fail('Profile owner incarnation changed');
      const bytes = readBytes(ownerPath(home, owner, file));
      if (bytes === null && (required || readBytes(target + '.bak') !== null)) fail('Owner file is missing; backup fallback is forbidden');
      const envelope = required ? verifyOwner(parse(bytes), owner, marker.owners[owner]) : null;
      const payload = required ? envelope.payload : bytes === null ? emptyPayload(owner) : normalizeLegacyPayload(owner,parse(bytes));
      if (!validPayload(owner, payload) || validate && validate(payload) !== true) fail('Owner payload is invalid');
      const fingerprint = bytes === null ? null : digest(bytes);
      if (pin !== undefined && pin !== fingerprint) fail('Owner was changed by another writer; reopen only after reconciliation');
      pin = fingerprint; sealed = required; incarnation = required ? marker.owners[owner].incarnation : null;
      return { payload, envelope, required };
    } catch (error) { return reject(error); }
  }
  return Object.freeze({
    read() { return structuredClone(inspect().payload); },
    assertCurrent() { inspect(); return true; },
    write(payload) {
      const current = inspect();
      if (!validPayload(owner, payload) || validate && validate(payload) !== true) return reject(Object.assign(new Error('Invalid owner write'), { code: 'UW_OWNER_INTEGRITY_REQUIRED' }));
      const document = current.required ? sealOwner(owner, incarnation, current.envelope.revision + 1, payload) : payload;
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        const outcome = write(target, document);
        if (outcome && typeof outcome.then === 'function') { outcome.catch(() => {}); fail('Owner persistence must be synchronous'); }
        if (outcome === false || outcome?.ok === false) fail('Owner write did not commit');
        const bytes = readBytes(target);
        if (bytes === null || JSON.stringify(parse(bytes)) !== JSON.stringify(document)) fail('Owner commit could not be confirmed');
        pin = digest(bytes);
        inspect();
        return true;
      } catch (error) { return reject(error); }
    },
    get required() { return sealed; },
    get fault() { return fault; },
  });
}

module.exports = { PROFILE_SCHEMA, OWNER_SCHEMA, OWNER_FILES, readProfileMarker, readBytes, digest,
  parse, emptyPayload, validPayload, normalizeLegacyPayload, ownerPath, sealOwner, verifyOwner, validateProfileOwners, createProfileOwnerStore };
