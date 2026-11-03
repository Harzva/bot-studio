'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { assertJournalRecoveryAuthority, assertJournalInspectionAuthority, assertJournalOwnerWriteAuthority } = require('./app-use-bindings');

const MAX_INTENTS = 4096;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const MAX_INTENT_BYTES = 96 * 1024;
const malformedText = value => value.includes('\0') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
const boundedText = (value, max, empty = false) => typeof value === 'string' && (empty || value.length > 0) && value.length <= max && !malformedText(value);
// Count canonical JSON UTF-8 bytes while walking, rather than first allocating an
// unbounded serialized observation. Deep, cyclic and non-JSON evidence is rejected.
function boundedJson(value, maxBytes) {
  let bytes = 0;
  const add = count => { bytes += count; if (bytes > maxBytes) throw coded('APP_USE_INPUT_TOO_LARGE'); };
  function visit(node, depth) {
    if (depth > 32) throw coded('APP_USE_INTENT_INVALID');
    if (node === null || typeof node === 'boolean' || typeof node === 'number' && Number.isFinite(node)) { add(Buffer.byteLength(JSON.stringify(node))); return; }
    if (typeof node === 'string') { add(Buffer.byteLength(JSON.stringify(node))); return; }
    if (Array.isArray(node)) { add(2 + Math.max(0, node.length - 1)); for (const item of node) visit(item, depth + 1); return; }
    if (node && Object.getPrototypeOf(node) === Object.prototype) {
      const entries = Object.keys(node); add(2 + Math.max(0, entries.length - 1));
      for (const key of entries) { add(Buffer.byteLength(JSON.stringify(key)) + 1); visit(node[key], depth + 1); }
      return;
    }
    throw coded('APP_USE_INTENT_INVALID');
  }
  visit(value, 0);
  return bytes;
}
const STATES = new Set(['prepared', 'dispatching', 'dispatched_unconfirmed', 'observed_in_window', 'unknown', 'failed', 'canceled', 'expired', 'invalidated']);
const TERMINAL = new Set(['observed_in_window', 'failed', 'canceled', 'expired', 'invalidated']);
const coded = code => Object.assign(new Error(code), { code });
const clone = value => JSON.parse(JSON.stringify(value));
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  throw coded('APP_USE_INTENT_INVALID');
}
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
const text = value => typeof value === 'string' && value.length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const same = (a, b) => canonical(a) === canonical(b);
// Only settleUnknown can attach this override to its private candidate object.
const negativeWrites = new WeakMap();
const inspectionHandles = new WeakMap();
const ownerRequests = new WeakMap();
const ownerWrites = new WeakMap();
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
function assertJournalOwnerRequest(request, scope) {
  const issued = ownerRequests.get(request);
  if (!issued || Object.keys(scope).some(key => scope[key] !== request[key])) throw coded('APP_USE_OWNER_SCOPE_DENIED');
  const session = inspectionHandles.get(issued.journal);
  if (!session || session.authority !== issued.authority || session.handleNonce !== request.handleNonce) throw coded('APP_USE_OWNER_SCOPE_DENIED');
  issued.journal._inspection('journal.inspection.owner_request');
  if (!same(request.anchor, issued.journal.fence)) throw coded('APP_USE_ANCHOR_CONFLICT');
}


function ownerRequest(journal, kind, records, next, extra = {}) {
  const session = journal._inspection('journal.inspection.owner_request');
  const proposed = clone(next); proposed.sequence = journal.data.sequence + 1;
  journal._validate(proposed);
  const request = freeze({ kind, hostId: journal.hostId, bindingId: journal.bindingId, provenanceId: journal.provenanceId,
    ownerBotId: session.authority.ownerBotId, bindingRevision: session.authority.bindingRevision,
    handleNonce: session.handleNonce, anchor: clone(journal.fence), nextAnchor: journal._fence(proposed),
    records: records.map(rec => ({ intentRef: { journalEpoch: rec.intent.journalEpoch, requestId: rec.intent.requestId, digest: rec.digest },
      sourceRevision: rec.intent.bindingRevision, status: rec.status })), ...extra });
  ownerRequests.set(request, { journal, authority: session.authority, candidate: next });
  return request;
}

/**
 * Durable at-most-once intent ledger; it never performs an external action.
 *
 * `anchor` is a synchronous host-owned, independently durable CAS store:
 *   read({hostId,bindingId}) -> null | lastAnchor
 *   advance({expected: null | lastAnchor, next: newAnchor}) -> void
 * advance MUST durably compare-and-swap before returning. The host MUST provision
 * it outside this directory's backup/restore domain, and must never recreate a
 * missing anchor for an existing binding. Host/binding/provenance identities come
 * from the host, never from model arguments. The journal advances this fence
 * BEFORE writing. A crash between these writes fails closed on the next open;
 * availability is sacrificed rather than allowing an uncertain intent to replay.
 *
 * Restoring BOTH the directory and anchor cannot be detected here. No local
 * digest, backup file, timestamp or random token can solve a full-domain rollback.
 * Recovery after a mismatch requires a new host-confirmed binding identity; this
 * class deliberately offers no reset or automatic backup fallback.
 *
 * Fsync/atomic rename and stale-PID recovery follow persistence.js and the channel
 * DeliveryStore principles, with directory fsync and the independent fence added.
 * Channels retain their existing contracts; their files are not modified.
 */
class AppUseJournal {
  static openInspection({ dir, authority, now = Date.now }) {
    assertJournalInspectionAuthority(authority, 'journal.inspection.open');
    if (!text(dir) || typeof now !== 'function') throw coded('APP_USE_ANCHOR_REQUIRED');
    // Never call the normal constructor: it can initialize, expire and recover.
    const journal = Object.create(AppUseJournal.prototype);
    Object.assign(journal, { dir, hostId: authority.hostId, bindingId: authority.bindingId,
      provenanceId: authority.provenanceId, anchor: authority.anchor, now,
      file: path.join(dir, 'app-use-intents.json'), lock: path.join(dir, 'app-use.lock'),
      nonce: crypto.randomUUID(), closed: false, poisoned: false });
    inspectionHandles.set(journal, { authority, handleNonce: crypto.randomUUID() });
    try {
      journal.fence = authority.anchor.read(authority);
      if (journal.fence === null) throw coded('APP_USE_JOURNAL_UNINITIALIZED');
      journal._private(dir, true);
      journal._private(journal.file);
      journal._acquire();
      try { journal.data = JSON.parse(fs.readFileSync(journal.file, 'utf8')); }
      catch { throw coded('APP_USE_JOURNAL_INVALID'); }
      journal._validate(journal.data);
      journal._inspection('journal.inspection.opened');
      return journal;
    } catch (error) {
      journal.close();
      throw error.code ? error : coded('APP_USE_JOURNAL_INVALID');
    }
  }

  _normal() {
    if (inspectionHandles.has(this)) throw coded('APP_USE_INSPECTION_READ_ONLY');
  }

  _inspection(operation) {
    this._open();
    const session = inspectionHandles.get(this);
    if (!session) throw coded('APP_USE_INSPECTION_SCOPE_DENIED');
    assertJournalInspectionAuthority(session.authority, operation);
    this._assertHeldJournal();
    if (!same(session.authority.anchor.read(session.authority), this.fence)) {
      this.poisoned = true;
      throw coded('APP_USE_PROVENANCE_MISMATCH');
    }
    for (const rec of Object.values(this.data.intents)) {
      if (rec.intent.ownerBotId !== session.authority.ownerBotId || rec.intent.bindingRevision > session.authority.bindingRevision) {
        this.poisoned = true;
        throw coded('APP_USE_OWNER_SCOPE_DENIED');
      }
    }
    return session;
  }

  inspectionList() {
    this._inspection('journal.inspection.list');
    return Object.values(this.data.intents).map(rec => ({
      intentRef: { journalEpoch: rec.intent.journalEpoch, requestId: rec.intent.requestId, digest: rec.digest },
      status: rec.status, createdAt: rec.createdAt, updatedAt: rec.updatedAt, errorCode: rec.errorCode,
      sourceBindingRevision: rec.intent.bindingRevision, hasUserResolution: Boolean(rec.userResolution),
    }));
  }

  inspectionGet(ref) {
    this._inspection('journal.inspection.get');
    if (!ref || !hex(ref.digest) || Object.keys(ref).some(key => !['journalEpoch', 'requestId', 'digest'].includes(key))) throw coded('APP_USE_INTENT_REFERENCE_INVALID');
    this._epoch(ref.journalEpoch);
    const rec = this.data.intents[ref.requestId];
    if (!rec) throw coded('APP_USE_INTENT_NOT_FOUND');
    if (rec.digest !== ref.digest) throw coded('APP_USE_INTENT_CONFLICT');
    return clone(rec);
  }


  ownerRecoveryRequest() {
    this._inspection('journal.inspection.recovery_request');
    const records = Object.values(this.data.intents).filter(rec => ['dispatching', 'dispatched_unconfirmed'].includes(rec.status));
    if (!records.length) return null;
    const next = clone(this.data), at = this.now();
    for (const rec of records) Object.assign(next.intents[rec.intent.requestId], {
      status: 'unknown', errorCode: 'APP_USE_DISPATCH_INTERRUPTED', updatedAt: at,
    });
    return ownerRequest(this, 'interrupted', records, next);
  }

  ownerResolutionRequest(ref, { resolution, statement }) {
    const rec = this.inspectionGet(ref);
    if (rec.status !== 'unknown' || !['dismissed', 'user_verified_observation'].includes(resolution) || !boundedText(statement, 4096)) throw coded('APP_USE_RESOLUTION_INVALID');
    if (rec.userResolution) {
      if (rec.userResolution.kind !== resolution || rec.userResolution.statement !== statement) throw coded('APP_USE_RESOLUTION_CONFLICT');
      return null;
    }
    const next = clone(this.data), at = this.now();
    Object.assign(next.intents[ref.requestId], { userResolution: { kind: resolution, statement, at }, updatedAt: at });
    return ownerRequest(this, 'resolution', [rec], next, { resolution, statement });
  }

  applyOwnerWrite(request, capability) {
    const session = this._inspection('journal.inspection.apply_owner_write');
    const issued = ownerRequests.get(request);
    if (!issued || issued.journal !== this || issued.authority !== session.authority) throw coded('APP_USE_OWNER_SCOPE_DENIED');
    assertJournalOwnerRequest(request, { hostId: this.hostId, bindingId: this.bindingId, provenanceId: this.provenanceId });
    assertJournalOwnerWriteAuthority(capability, request);
    // Only a privately constructed candidate for this exact held snapshot can
    // bypass the read-only anchor, and only with its own single-use capability.
    ownerWrites.set(issued.candidate, value => capability.advance({ ...value, ownerRequest: request }));
    try { this._persist(issued.candidate); } finally { ownerWrites.delete(issued.candidate); }
    return request.kind === 'resolution' ? this.inspectionGet(request.records[0].intentRef) : this.inspectionList();
  }

  constructor({ dir, hostId, bindingId, provenanceId, anchor, now = Date.now }) {
    if (!text(dir) || ![hostId, bindingId, provenanceId].every(value => boundedText(value, 256)) || !anchor ||
        typeof anchor.read !== 'function' || typeof anchor.advance !== 'function' || typeof now !== 'function') {
      throw coded('APP_USE_ANCHOR_REQUIRED');
    }
    Object.assign(this, { dir, hostId, bindingId, provenanceId, anchor, now });
    this.file = path.join(dir, 'app-use-intents.json');
    this.lock = path.join(dir, 'app-use.lock');
    this.nonce = crypto.randomUUID();
    this.closed = false;
    this.poisoned = false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this._private(dir, true);
    this._acquire();
    try {
      this.fence = anchor.read({ hostId, bindingId });
      if (this.fence && typeof this.fence.then === 'function') throw coded('APP_USE_ANCHOR_INVALID');
      if (!fs.existsSync(this.file)) {
        if (this.fence !== null) throw coded('APP_USE_PROVENANCE_MISMATCH');
        this.data = { version: 1, hostId, bindingId, provenanceId, journalEpoch: 1,
          retiredEpochHighWater: 0, sequence: 0, intents: {} };
        this._persist(this.data);
      } else {
        this._private(this.file);
        try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
        catch { throw coded('APP_USE_JOURNAL_INVALID'); }
        this._validate(this.data);
        if (!this.fence || !same(this.fence, this._fence(this.data))) throw coded('APP_USE_PROVENANCE_MISMATCH');
        const recovered = clone(this.data);
        let changed = false;
        for (const rec of Object.values(recovered.intents)) {
          if (['dispatching', 'dispatched_unconfirmed'].includes(rec.status)) {
            rec.status = 'unknown'; rec.errorCode = 'APP_USE_DISPATCH_INTERRUPTED'; rec.updatedAt = this.now(); changed = true;
          } else if (rec.status === 'prepared' && rec.intent.expiresAt <= this.now()) {
            rec.status = 'expired'; rec.updatedAt = this.now(); changed = true;
          }
        }
        if (changed) this._persist(recovered);
      }
    } catch (error) {
      this.close();
      throw error.code ? error : coded('APP_USE_JOURNAL_INVALID');
    }
  }

  _private(file, directory = false) {
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
        (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) throw coded('APP_USE_STORAGE_NOT_PRIVATE');
  }

  _acquire() {
    // As in DeliveryStore: serialize stale-PID repair, never guess a foreign owner.
    const guard = this.lock + '.recovering';
    let guardFd;
    try { guardFd = fs.openSync(guard, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw coded('APP_USE_LOCK_RECOVERY_REQUIRED'); throw error; }
    try {
      fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, host: os.hostname() }));
      fs.fsyncSync(guardFd);
      if (fs.existsSync(this.lock)) {
        this._private(this.lock);
        let prior;
        try { prior = JSON.parse(fs.readFileSync(this.lock, 'utf8')); } catch { throw coded('APP_USE_LOCKED'); }
        if (prior.host !== os.hostname() || !positive(prior.pid)) throw coded('APP_USE_LOCKED');
        try { process.kill(prior.pid, 0); throw coded('APP_USE_LOCKED'); }
        catch (error) { if (error.code !== 'ESRCH') throw coded('APP_USE_LOCKED'); }
        fs.unlinkSync(this.lock);
      }
      const fd = fs.openSync(this.lock, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: this.nonce })); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
    } finally { fs.closeSync(guardFd); fs.unlinkSync(guard); }
  }

  _validate(data) {
    if (!data || data.version !== 1 || data.hostId !== this.hostId || data.bindingId !== this.bindingId ||
        data.provenanceId !== this.provenanceId || !positive(data.journalEpoch) ||
        data.retiredEpochHighWater !== data.journalEpoch - 1 || !positive(data.sequence) ||
        !data.intents || Object.getPrototypeOf(data.intents) !== Object.prototype ||
        Object.keys(data.intents).length > MAX_INTENTS) throw coded('APP_USE_JOURNAL_INVALID');
    for (const [id, rec] of Object.entries(data.intents)) {
      if (!rec || !STATES.has(rec.status) || !hex(rec.digest) || !rec.intent ||
          rec.intent.journalEpoch !== data.journalEpoch || rec.intent.hostId !== this.hostId ||
          rec.intent.bindingId !== this.bindingId || rec.intent.requestId !== id ||
          !same(this._intent(rec.intent), rec.intent) || digest(rec.intent) !== rec.digest ||
          !Number.isFinite(rec.createdAt) || !Number.isFinite(rec.updatedAt) || !boundedText(rec.errorCode, 128, true) ||
          Object.keys(rec).some(key => !['intent', 'digest', 'status', 'createdAt', 'updatedAt', 'errorCode', 'evidence', 'userResolution'].includes(key)) ||
          (rec.userResolution && (rec.status !== 'unknown' ||
            !['dismissed', 'user_verified_observation'].includes(rec.userResolution.kind) ||
            !boundedText(rec.userResolution.statement, 4096) || !Number.isFinite(rec.userResolution.at) ||
            Object.keys(rec.userResolution).some(key => !['kind', 'statement', 'at'].includes(key))))) throw coded('APP_USE_JOURNAL_INVALID');
      if (rec.evidence !== undefined) boundedJson(rec.evidence, MAX_EVIDENCE_BYTES / 2);
    }
  }

  _fence(data) {
    return { hostId: this.hostId, bindingId: this.bindingId, provenanceId: this.provenanceId,
      journalEpoch: data.journalEpoch, retiredEpochHighWater: data.retiredEpochHighWater,
      sequence: data.sequence, journalDigest: digest(data) };
  }

  _open() { if (this.closed || this.poisoned) throw coded('APP_USE_JOURNAL_CLOSED'); }

  _persist(candidate) {
    this._open();
    if (inspectionHandles.has(this) && !ownerWrites.has(candidate)) throw coded('APP_USE_INSPECTION_READ_ONLY');
    const next = clone(candidate);
    next.sequence = (this.data?.sequence || 0) + 1;
    this._validate(next);
    const nextFence = this._fence(next);
    const tmp = this.file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    let fd;
    try {
      // This CAS must survive independently before a dispatch can become possible.
      const advance = ownerWrites.get(candidate) || negativeWrites.get(candidate);
      const result = advance ? advance({ expected: this.fence, next: nextFence }) : this.anchor.advance({ expected: this.fence, next: nextFence });
      if (result && typeof result.then === 'function') throw coded('APP_USE_ANCHOR_INVALID');
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(next) + '\n');
      fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, this.file);
      const dirFd = fs.openSync(this.dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      this.fence = nextFence;
      this.data = next;
    } catch (error) {
      // CAS or rename can have succeeded even if their acknowledgement was lost.
      // Never continue using in-memory state after any ambiguous persistence error.
      this.poisoned = true;
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(tmp); } catch {}
      throw error.code ? error : coded('APP_USE_PERSIST_FAILED');
    }
  }

  _epoch(epoch) { this._open(); if (epoch !== this.data.journalEpoch) throw coded('APP_USE_EPOCH_MISMATCH'); }

  _intent(input) {
    const { journalEpoch, nonce, ownerBotId, bindingRevision, appIdentityDigest, accountEvidence, conversationEvidence, body, expiresAt } = input;
    if (!positive(journalEpoch) || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce) ||
        !validBotId(ownerBotId) || !positive(bindingRevision) || !hex(appIdentityDigest) ||
        !accountEvidence || typeof accountEvidence !== 'object' || Array.isArray(accountEvidence) ||
        !conversationEvidence || typeof conversationEvidence !== 'object' || Array.isArray(conversationEvidence) ||
        !boundedText(body, 4096) || !Number.isSafeInteger(expiresAt) || expiresAt < 0) throw coded('APP_USE_INTENT_INVALID');
    boundedJson({ accountEvidence, conversationEvidence }, MAX_EVIDENCE_BYTES);
    const intent = { requestId: 'app-use:' + journalEpoch + ':' + nonce, journalEpoch, nonce,
      hostId: this.hostId, bindingId: this.bindingId, ownerBotId, bindingRevision, appIdentityDigest,
      accountEvidence, conversationEvidence, body, bodyDigest: crypto.createHash('sha256').update(body).digest('hex'),
      bodyNormalization: 'unicode-nfc-newlines-lf-v1',
      canonicalBodyDigest: crypto.createHash('sha256').update(body.replace(/\r\n?/g, '\n').normalize('NFC')).digest('hex'), expiresAt };
    boundedJson(intent, MAX_INTENT_BYTES);
    return clone(intent);
  }

  get journalEpoch() { this._open(); if (inspectionHandles.has(this)) this._inspection('journal.inspection.metadata'); return this.data.journalEpoch; }
  get retiredEpochHighWater() { this._open(); if (inspectionHandles.has(this)) this._inspection('journal.inspection.metadata'); return this.data.retiredEpochHighWater; }

  prepare(input) {
    this._normal();
    this._epoch(input.journalEpoch);
    const intent = this._intent(input);
    const intentDigest = digest(intent);
    const prior = this.data.intents[intent.requestId];
    if (prior) {
      if (prior.digest !== intentDigest) throw coded('APP_USE_INTENT_CONFLICT');
      return { duplicate: true, receipt: this.get({ journalEpoch: input.journalEpoch, requestId: intent.requestId, digest: intentDigest }) };
    }
    if (Object.keys(this.data.intents).length >= MAX_INTENTS) throw coded('APP_USE_JOURNAL_FULL');
    if (intent.expiresAt <= this.now()) throw coded('APP_USE_INTENT_EXPIRED');
    const next = clone(this.data);
    next.intents[intent.requestId] = { intent, digest: intentDigest, status: 'prepared', createdAt: this.now(), updatedAt: this.now(), errorCode: '' };
    this._persist(next);
    return { duplicate: false, receipt: clone(this.data.intents[intent.requestId]) };
  }

  get(ref) {
    this._normal();
    this._epoch(ref.journalEpoch);
    const rec = this.data.intents[ref.requestId];
    if (!rec) throw coded('APP_USE_INTENT_NOT_FOUND');
    if (ref.digest !== undefined && ref.digest !== rec.digest) throw coded('APP_USE_INTENT_CONFLICT');
    if (rec.status === 'prepared' && rec.intent.expiresAt <= this.now()) return this.transition({ ...ref, digest: rec.digest }, 'expired');
    return clone(rec);
  }

  list() {
    this._normal(); this._open();
    return Object.keys(this.data.intents).map(requestId => this.get({ journalEpoch: this.data.journalEpoch, requestId }));
  }

  beginDispatch(ref) {
    this._normal();
    if (!hex(ref.digest)) throw coded('APP_USE_INTENT_REFERENCE_INVALID');
    const rec = this.get(ref);
    if (rec.status !== 'prepared') return { started: false, receipt: rec };
    return { started: true, receipt: this.transition(ref, 'dispatching') };
  }

  transition(ref, status, { errorCode = '', evidence, sideEffectAbsent = false } = {}) {
    this._normal();
    this._epoch(ref.journalEpoch);
    const rec = this.data.intents[ref.requestId];
    if (!rec) throw coded('APP_USE_INTENT_NOT_FOUND');
    if (ref.digest !== rec.digest) throw coded('APP_USE_INTENT_CONFLICT');
    if (!boundedText(errorCode, 128, true)) throw coded('APP_USE_INTENT_INVALID');
    if (evidence !== undefined) boundedJson(evidence, MAX_EVIDENCE_BYTES / 2);
    if (status === rec.status) return clone(rec);
    const allowed = {
      prepared: ['dispatching', 'failed', 'canceled', 'expired', 'invalidated'],
      dispatching: ['dispatched_unconfirmed', 'unknown', 'failed'],
      dispatched_unconfirmed: ['observed_in_window', 'unknown'],
    };
    if (!allowed[rec.status]?.includes(status) ||
        (status === 'failed' && rec.status === 'dispatching' && sideEffectAbsent !== true) ||
        (status === 'expired' && rec.intent.expiresAt > this.now()) ||
        (status === 'dispatching' && rec.intent.expiresAt <= this.now())) throw coded('APP_USE_TRANSITION_INVALID');
    if (status === 'observed_in_window' && (!evidence || evidence.unique !== true || evidence.newBubble !== true ||
        !text(evidence.beforeObservationDigest) || !text(evidence.afterObservationDigest) ||
        evidence.beforeObservationDigest === evidence.afterObservationDigest ||
        !text(evidence.targetDigest) || !text(evidence.conversationDigest))) throw coded('APP_USE_OBSERVATION_INVALID');
    const next = clone(this.data);
    Object.assign(next.intents[ref.requestId], { status, errorCode, updatedAt: this.now() });
    if (evidence !== undefined) next.intents[ref.requestId].evidence = clone(evidence);
    this._persist(next);
    return clone(this.data.intents[ref.requestId]);
  }

  recoveryRequest(ref) {
    this._normal();
    if (!ref || typeof ref !== 'object') throw coded('APP_USE_INTENT_REFERENCE_INVALID');
    this._epoch(ref.journalEpoch);
    if (!hex(ref.digest)) throw coded('APP_USE_INTENT_REFERENCE_INVALID');
    const rec = this.data.intents[ref.requestId];
    if (!rec) throw coded('APP_USE_INTENT_NOT_FOUND');
    if (ref.digest !== rec.digest) throw coded('APP_USE_INTENT_CONFLICT');
    if (!['dispatching', 'dispatched_unconfirmed'].includes(rec.status)) throw coded('APP_USE_RECOVERY_STATE_INVALID');
    return clone({ intentRef: { journalEpoch: ref.journalEpoch, requestId: ref.requestId, digest: ref.digest },
      anchor: this.fence, ownerBotId: rec.intent.ownerBotId, bindingRevision: rec.intent.bindingRevision });
  }

  _assertHeldJournal() {
    try {
      this._private(this.lock);
      const lock = JSON.parse(fs.readFileSync(this.lock, 'utf8'));
      if (lock.nonce !== this.nonce || lock.pid !== process.pid || lock.host !== os.hostname()) throw coded('APP_USE_LOCKED');
      this._private(this.file);
      let disk;
      try { disk = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { throw coded('APP_USE_JOURNAL_INVALID'); }
      this._validate(disk);
      if (!same(this.fence, this._fence(disk)) || !same(this.data, disk)) throw coded('APP_USE_PROVENANCE_MISMATCH');
    } catch (error) { this.poisoned = true; throw error.code ? error : coded('APP_USE_JOURNAL_INVALID'); }
  }

  // Negative settlement retains the original lock and normal anchor. The host
  // supplies one separately authorized CAS for this exact existing intent/fence.
  settleUnknown(ref, recoveryAuthority, { errorCode = '' } = {}) {
    this._normal();
    const request = this.recoveryRequest(ref);
    if (!recoveryAuthority || !recoveryAuthority.request || typeof recoveryAuthority.advance !== 'function' ||
        !same(request, recoveryAuthority.request)) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
    assertJournalRecoveryAuthority(recoveryAuthority, request);
    if (!boundedText(errorCode, 128, true)) throw coded('APP_USE_INTENT_INVALID');
    this._assertHeldJournal();
    const next = clone(this.data);
    Object.assign(next.intents[ref.requestId], { status: 'unknown', errorCode, updatedAt: this.now() });
    negativeWrites.set(next, value => recoveryAuthority.advance({ ...value, recoveryRequest: request }));
    try { this._persist(next); } finally { negativeWrites.delete(next); }
    return clone(this.data.intents[ref.requestId]);
  }

  resolveUnknown(ref, { resolution, statement }) {
    this._normal();
    const rec = this.get(ref);
    if (ref.digest !== rec.digest || rec.status !== 'unknown' || !['dismissed', 'user_verified_observation'].includes(resolution) || !boundedText(statement, 4096)) throw coded('APP_USE_RESOLUTION_INVALID');
    if (rec.userResolution) {
      if (rec.userResolution.kind !== resolution || rec.userResolution.statement !== statement) throw coded('APP_USE_RESOLUTION_CONFLICT');
      return rec;
    }
    const next = clone(this.data);
    next.intents[ref.requestId].userResolution = { kind: resolution, statement, at: this.now() };
    next.intents[ref.requestId].updatedAt = this.now();
    this._persist(next);
    return clone(this.data.intents[ref.requestId]); // Still unknown; a user statement is not a delivery receipt.
  }

  rotateEpoch() {
    this._normal();
    const records = this.list(); // First durably expire any prepared intents.
    if (records.some(rec => !TERMINAL.has(rec.status) && !(rec.status === 'unknown' && rec.userResolution))) throw coded('APP_USE_EPOCH_UNRESOLVED');
    if (this.data.journalEpoch === Number.MAX_SAFE_INTEGER) throw coded('APP_USE_EPOCH_EXHAUSTED');
    const next = clone(this.data);
    next.retiredEpochHighWater = next.journalEpoch;
    next.journalEpoch++;
    next.intents = {};
    this._persist(next); // Epoch/highwater and removal are one atomic journal replacement.
    return { journalEpoch: this.data.journalEpoch, retiredEpochHighWater: this.data.retiredEpochHighWater };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (JSON.parse(fs.readFileSync(this.lock, 'utf8')).nonce === this.nonce) fs.unlinkSync(this.lock);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

module.exports = { assertJournalOwnerRequest, AppUseJournal, APP_USE_MAX_INTENTS: MAX_INTENTS };
