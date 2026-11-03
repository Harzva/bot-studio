'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');

const MAX_BINDINGS = 4096; // Includes revoked tombstones and their journal anchors.
const BODY_NORMALIZATION = 'unicode-nfc-newlines-lf-v1';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const recoveryAuthorities = new WeakMap();
const inspectionAuthorities = new WeakMap();
const ownerWriteAuthorities = new WeakMap();
function assertJournalInspectionAuthority(authority, operation = 'journal.inspection.read') {
  const check = inspectionAuthorities.get(authority);
  if (!check || !operation.startsWith('journal.inspection.')) throw coded('APP_USE_INSPECTION_SCOPE_DENIED');
  check(operation);
}
function assertJournalOwnerWriteAuthority(authority, request) {
  if (ownerWriteAuthorities.get(authority) !== request) throw coded('APP_USE_OWNER_SCOPE_DENIED');
}

function assertJournalRecoveryAuthority(authority, request) {
  const issued = recoveryAuthorities.get(authority);
  if (!issued || !equal(issued, request)) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
}
const coded = code => Object.assign(new Error(code), { code });
const clone = value => JSON.parse(JSON.stringify(value));
function frozenClone(value) {
  const result = clone(value);
  const freeze = node => { if (node && typeof node === 'object') { Object.values(node).forEach(freeze); Object.freeze(node); } return node; };
  return freeze(result);
}
const text = value => typeof value === 'string' && value.length > 0;
const boundedText = (value, max) => text(value) && value.length <= max && !value.includes('\0') &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
function boundedBytes(value, max) {
  try { if (Buffer.byteLength(JSON.stringify(value), 'utf8') <= max) return; } catch {}
  throw coded('APP_USE_INPUT_TOO_LARGE');
}
const positive = value => Number.isSafeInteger(value) && value > 0;
const object = value => value && Object.getPrototypeOf(value) === Object.prototype;
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.keys(a).sort(); const right = Object.keys(b).sort();
  return left.length === right.length && left.every((key, i) => key === right[i] && equal(a[key], b[key]));
}
function application(value) {
  if (!keys(value, ['bundleId', 'executablePath', 'authorizationId', 'persistable', 'installationDigest']) ||
      !boundedText(value.bundleId, 255) || !boundedText(value.executablePath, 4096) || !path.isAbsolute(value.executablePath) ||
      typeof value.authorizationId !== 'string' || !HEX.test(value.authorizationId) || value.persistable !== true || typeof value.installationDigest !== 'string' || !HEX.test(value.installationDigest)) {
    throw coded('APP_USE_APPLICATION_INVALID');
  }
  return clone(value);
}
function capabilities(value) {
  if (!Array.isArray(value) || value.length > 32 || new Set(value).size !== value.length ||
      !value.every(v => typeof v === 'string' && /^[a-z][a-z0-9_.:-]{0,79}$/.test(v))) throw coded('APP_USE_CAPABILITIES_INVALID');
  return [...value].sort();
}
const validAdapter = value => typeof value === 'string' && (value === '' || /^[a-z][a-z0-9_.:-]{0,127}$/.test(value));

/**
 * Host-owned durable bindings and independent intent-journal CAS anchors.
 *
 * This directory MUST be outside every intent journal directory and its restore
 * domain. Keep it open as the sole writer for the host lifetime. Never feed this
 * class model-supplied host identity, an approval boolean, or a callback which
 * merely trusts confirmation fields. assertAuthority is a synchronous host check:
 * true or {authorized:true} permits ordinary operations; create additionally needs
 * {authorized:true, confirmationReceiptId:<matching host-verified receiptId>}.
 * It must validate that the approved receipt covers the owner, signed application,
 * capabilities and adapter presented in the create request. Only receiptId is saved.
 *
 * Creation atomically saves a new opaque binding AND an explicit uninitialized
 * anchor reservation. Only that reservation can return null to AppUseJournal's
 * initial CAS. An absent anchor is corruption, including for a revoked binding.
 * A crash before first initialization leaves that reservation resumable because
 * no intent has been dispatched. Once advanced it can never become null again.
 * A crash after anchor advancement but before journal persistence fails closed in
 * AppUseJournal; recover with a newly confirmed binding, never erase old anchors.
 *
 * No backup fallback/reset/deletion API exists. A pre-existing directory with its
 * store missing fails closed; initial provisioning should use a new directory.
 * This prevents accidental reset, not full-domain rollback: restoring this entire
 * host store together with every journal cannot be detected without a further
 * independent trusted anchor. The caller must preserve that recovery boundary.
 */
class AppUseBindings {
  constructor({ dir, hostId, assertAuthority, now = Date.now }) {
    if (!text(dir) || !boundedText(hostId, 256) || typeof assertAuthority !== 'function' || typeof now !== 'function') throw coded('APP_USE_BINDINGS_ARGUMENT_INVALID');
    Object.assign(this, { dir, hostId, assertAuthority, now });
    this.file = path.join(dir, 'app-use-bindings.json');
    this.lock = path.join(dir, 'app-use-bindings.lock');
    this.nonce = crypto.randomUUID();
    this.closed = false; this.poisoned = false;
    const existed = fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this._private(dir, true);
    this._acquire();
    try {
      if (!fs.existsSync(this.file)) {
        if (existed) throw coded('APP_USE_BINDINGS_MISSING');
        this.data = { version: 1, hostId, provenanceId: crypto.randomUUID(), sequence: 0, bindings: {}, anchors: {} };
        this._persist(this.data);
      } else {
        this._private(this.file);
        try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
        catch { throw coded('APP_USE_BINDINGS_INVALID'); }
        this._validate(this.data);
      }
    } catch (error) { this.close(); throw error.code ? error : coded('APP_USE_BINDINGS_INVALID'); }
  }

  _private(file, directory = false) {
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
        (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) throw coded('APP_USE_STORAGE_NOT_PRIVATE');
  }

  _acquire() {
    const guard = this.lock + '.recovering';
    let guardFd;
    try { guardFd = fs.openSync(guard, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw coded('APP_USE_LOCK_RECOVERY_REQUIRED'); throw error; }
    try {
      fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, host: os.hostname() })); fs.fsyncSync(guardFd);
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
    if (!keys(data, ['version', 'hostId', 'provenanceId', 'sequence', 'bindings', 'anchors']) || data.version !== 1 ||
        data.hostId !== this.hostId || !UUID.test(data.provenanceId) || !positive(data.sequence) ||
        !object(data.bindings) || !object(data.anchors) || Object.keys(data.bindings).length > MAX_BINDINGS ||
        Object.keys(data.bindings).length !== Object.keys(data.anchors).length) throw coded('APP_USE_BINDINGS_INVALID');
    for (const [id, rec] of Object.entries(data.bindings)) {
      if (!UUID.test(id) || !keys(rec, ['bindingId', 'ownerBotId', 'hostId', 'application', 'capabilities', 'adapterId', 'revision', 'status',
        'bodyNormalization', 'createdAt', 'updatedAt', 'confirmationReceiptId']) || rec.bindingId !== id ||
          rec.hostId !== this.hostId || !validBotId(rec.ownerBotId) || !positive(rec.revision) ||
          !['active', 'revoked'].includes(rec.status) || rec.bodyNormalization !== BODY_NORMALIZATION ||
          !Number.isFinite(rec.createdAt) || !Number.isFinite(rec.updatedAt) || !boundedText(rec.confirmationReceiptId, 256) ||
          !validAdapter(rec.adapterId) || !equal(capabilities(rec.capabilities), rec.capabilities) ||
          !equal(application(rec.application), rec.application)) throw coded('APP_USE_BINDINGS_INVALID');
      boundedBytes(rec, 32 * 1024); // Canonical JSON byte size is key-order independent.
      const reservation = data.anchors[id];
      if (!reservation || !Number.isFinite(reservation.provisionedAt)) throw coded('APP_USE_BINDINGS_INVALID');
      if (reservation.state === 'uninitialized') {
        if (!keys(reservation, ['state', 'provisionedAt'])) throw coded('APP_USE_BINDINGS_INVALID');
      } else if (reservation.state === 'initialized') {
        if (!keys(reservation, ['state', 'provisionedAt', 'value'])) throw coded('APP_USE_BINDINGS_INVALID');
        this._anchorValue(reservation.value, id, data.provenanceId);
      } else throw coded('APP_USE_BINDINGS_INVALID');
    }
  }

  _anchorValue(value, bindingId, provenanceId = this.data.provenanceId) {
    if (!keys(value, ['hostId', 'bindingId', 'provenanceId', 'journalEpoch', 'retiredEpochHighWater', 'sequence', 'journalDigest']) ||
        value.hostId !== this.hostId || value.bindingId !== bindingId || value.provenanceId !== provenanceId ||
        !positive(value.journalEpoch) || value.retiredEpochHighWater !== value.journalEpoch - 1 || !positive(value.sequence) ||
        typeof value.journalDigest !== 'string' || !HEX.test(value.journalDigest)) throw coded('APP_USE_ANCHOR_INVALID');
  }

  _open() { if (this.closed || this.poisoned) throw coded('APP_USE_BINDINGS_CLOSED'); }

  _persist(candidate) {
    this._open();
    const next = clone(candidate); next.sequence = (this.data?.sequence || 0) + 1;
    this._validate(next);
    const tmp = this.file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(next) + '\n');
      fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, this.file);
      const dirFd = fs.openSync(this.dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      this.data = next;
    } catch (error) {
      this.poisoned = true;
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(tmp); } catch {}
      throw error.code ? error : coded('APP_USE_PERSIST_FAILED');
    }
  }

  _authorize(operation, ownerBotId, extra = {}, confirmation) {
    this._open();
    if (!validBotId(ownerBotId)) throw coded('APP_USE_BINDING_SCOPE_DENIED');
    let result;
    try { result = this.assertAuthority({ operation, hostId: this.hostId, ownerBotId, botId: ownerBotId,
      ...(extra.binding ? { bindingId: extra.binding.bindingId, revision: extra.binding.revision } : {}), ...clone(extra), ...(confirmation === undefined ? {} : { confirmation: clone(confirmation) }) }); }
    catch { throw coded('APP_USE_AUTHORITY_DENIED'); }
    if (result && typeof result.then === 'function') {
      // Reject async callbacks without leaving an unhandled rejected promise.
      result.catch?.(() => {});
      throw coded('APP_USE_AUTHORITY_DENIED');
    }
    if (confirmation !== undefined) {
      if (!object(result) || result.authorized !== true || result.confirmationReceiptId !== confirmation.receiptId) throw coded('APP_USE_CONFIRMATION_REQUIRED');
    } else if (result !== true && (!object(result) || result.authorized !== true)) throw coded('APP_USE_AUTHORITY_DENIED');
  }

  _record(bindingId, { botId, revision } = {}, active = false) {
    this._open();
    const rec = this.data.bindings[bindingId];
    if (!rec || !validBotId(botId) || rec.ownerBotId !== botId) throw coded('APP_USE_BINDING_SCOPE_DENIED');
    if (revision !== undefined && revision !== rec.revision) throw coded('APP_USE_BINDING_REVISION_MISMATCH');
    if (active && rec.status !== 'active') throw coded('APP_USE_BINDING_REVOKED');
    return rec;
  }

  create({ ownerBotId, application: selectedApplication, capabilities: selectedCapabilities, adapterId = '', confirmation }) {
    const app = application(selectedApplication); const caps = capabilities(selectedCapabilities);
    if (!validAdapter(adapterId)) throw coded('APP_USE_ADAPTER_INVALID');
    if (!object(confirmation) || !boundedText(confirmation.receiptId, 256)) throw coded('APP_USE_CONFIRMATION_REQUIRED');
    boundedBytes(confirmation, 16 * 1024);
    this._authorize('create', ownerBotId, { application: app, capabilities: caps, adapterId }, confirmation);
    if (Object.keys(this.data.bindings).length >= MAX_BINDINGS) throw coded('APP_USE_BINDINGS_FULL');
    const bindingId = crypto.randomUUID();
    const rec = { bindingId, ownerBotId, hostId: this.hostId, application: app, capabilities: caps, adapterId,
      revision: 1, status: 'active', bodyNormalization: BODY_NORMALIZATION, createdAt: this.now(), updatedAt: this.now(), confirmationReceiptId: confirmation.receiptId };
    const next = clone(this.data);
    next.bindings[bindingId] = rec;
    next.anchors[bindingId] = { state: 'uninitialized', provisionedAt: this.now() };
    this._persist(next);
    return clone(rec);
  }

  get(bindingId, scope) {
    const rec = this._record(bindingId, scope);
    this._authorize('get', rec.ownerBotId, { binding: rec });
    return clone(rec);
  }

  list({ botId }) {
    this._authorize('list', botId);
    return Object.values(this.data.bindings).filter(rec => rec.ownerBotId === botId).map(clone);
  }

  revise(bindingId, options) {
    if (object(options) && Object.hasOwn(options, 'application')) throw coded('APP_USE_APPLICATION_IMMUTABLE');
    if (!keys(options, ['botId', 'revision', 'capabilities', 'adapterId']) || !positive(options.revision)) throw coded('APP_USE_BINDING_REVISION_REQUIRED');
    const rec = this._record(bindingId, options, true);
    const caps = capabilities(options.capabilities);
    const adapterId = options.adapterId === undefined ? rec.adapterId : options.adapterId;
    if (!validAdapter(adapterId)) throw coded('APP_USE_ADAPTER_INVALID');
    this._authorize('revise', rec.ownerBotId, { binding: rec, capabilities: caps, adapterId });
    if (equal(caps, rec.capabilities) && adapterId === rec.adapterId) return clone(rec);
    if (rec.revision === Number.MAX_SAFE_INTEGER) throw coded('APP_USE_BINDING_REVISION_EXHAUSTED');
    const next = clone(this.data);
    Object.assign(next.bindings[bindingId], { capabilities: caps, adapterId, revision: rec.revision + 1, updatedAt: this.now() });
    this._persist(next);
    return clone(this.data.bindings[bindingId]);
  }

  revoke(bindingId, options) {
    if (!keys(options, ['botId', 'revision']) || !positive(options.revision)) throw coded('APP_USE_BINDING_REVISION_REQUIRED');
    const rec = this._record(bindingId, options);
    this._authorize('revoke', rec.ownerBotId, { binding: rec });
    if (rec.status === 'revoked') return clone(rec);
    if (rec.revision === Number.MAX_SAFE_INTEGER) throw coded('APP_USE_BINDING_REVISION_EXHAUSTED');
    const next = clone(this.data);
    Object.assign(next.bindings[bindingId], { status: 'revoked', revision: rec.revision + 1, capabilities: [], updatedAt: this.now() });
    this._persist(next);
    return clone(this.data.bindings[bindingId]); // Anchor and binding tombstone are retained forever.
  }

  journalAuthority(bindingId, scope) {
    const rec = this._record(bindingId, scope, true);
    this._authorize('journal.authority', rec.ownerBotId, { binding: rec });
    const revision = rec.revision;
    const check = operation => {
      const current = this._record(bindingId, { botId: rec.ownerBotId, revision }, true);
      this._authorize(operation, rec.ownerBotId, { binding: current });
      const reservation = this.data.anchors[bindingId];
      if (!reservation) throw coded('APP_USE_ANCHOR_MISSING');
      return reservation;
    };
    const anchor = {
      read: requested => {
        const reservation = check('journal.read');
        if (!requested || requested.hostId !== this.hostId || requested.bindingId !== bindingId) throw coded('APP_USE_ANCHOR_SCOPE_DENIED');
        return reservation.state === 'uninitialized' ? null : clone(reservation.value);
      },
      advance: ({ expected, next: nextValue }) => {
        const reservation = check('journal.advance');
        const prior = reservation.state === 'uninitialized' ? null : reservation.value;
        if (!equal(expected, prior)) throw coded('APP_USE_ANCHOR_CONFLICT');
        this._anchorValue(nextValue, bindingId);
        if (prior === null ? (nextValue.sequence !== 1 || nextValue.journalEpoch !== 1) :
          (nextValue.sequence !== prior.sequence + 1 || nextValue.journalEpoch < prior.journalEpoch || nextValue.journalEpoch > prior.journalEpoch + 1)) throw coded('APP_USE_ANCHOR_CONFLICT');
        const next = clone(this.data);
        next.anchors[bindingId] = { state: 'initialized', provisionedAt: reservation.provisionedAt, value: clone(nextValue) };
        this._persist(next);
      },
    };
    return { hostId: this.hostId, bindingId, provenanceId: this.data.provenanceId, anchor };
  }

  journalInspectionAuthority(bindingId, scope) {
    if (!keys(scope, ['botId', 'revision']) || !positive(scope.revision)) throw coded('APP_USE_BINDING_REVISION_REQUIRED');
    scope = frozenClone(scope);
    const rec = this._record(bindingId, scope);
    const check = operation => {
      const current = this._record(bindingId, scope);
      this._authorize(operation, current.ownerBotId, { binding: current });
      // Host assertions are synchronous but can re-enter host management. Do
      // not retain a pre-callback record if it revised/revoked/closed this store.
      this._record(bindingId, scope);
      const reservation = this.data.anchors[bindingId];
      if (!reservation) throw coded('APP_USE_ANCHOR_MISSING');
      return reservation;
    };
    check('journal.inspection.authority');
    const anchor = Object.freeze({
      read: requested => {
        const reservation = check('journal.inspection.read');
        if (!requested || requested.hostId !== this.hostId || requested.bindingId !== bindingId) throw coded('APP_USE_ANCHOR_SCOPE_DENIED');
        return reservation.state === 'uninitialized' ? null : clone(reservation.value);
      },
      advance: () => { throw coded('APP_USE_INSPECTION_READ_ONLY'); },
    });
    const authority = Object.freeze({ hostId: this.hostId, bindingId, provenanceId: this.data.provenanceId,
      ownerBotId: rec.ownerBotId, bindingRevision: rec.revision, anchor });
    inspectionAuthorities.set(authority, check);
    return authority;
  }

  journalOwnerWriteAuthority(bindingId, scope, request) {
    if (!keys(scope, ['botId', 'revision']) || !positive(scope.revision)) throw coded('APP_USE_BINDING_REVISION_REQUIRED');
    scope = frozenClone(scope);
    // The journal owns the request brand and exact candidate, including its handle.
    // A JSON clone, wrapped authority or caller-created next digest is insufficient.
    require('./app-use-journal').assertJournalOwnerRequest(request, {
      hostId: this.hostId, bindingId, provenanceId: this.data.provenanceId,
      ownerBotId: scope.botId, bindingRevision: scope.revision,
    });
    const check = operation => {
      const rec = this._record(bindingId, scope);
      if (request.ownerBotId !== rec.ownerBotId || request.bindingRevision !== rec.revision ||
          !request.records.length || request.records.some(record => !positive(record.sourceRevision) || record.sourceRevision > rec.revision)) {
        throw coded('APP_USE_OWNER_SCOPE_DENIED');
      }
      this._authorize(operation, rec.ownerBotId, { binding: rec, ownerRequest: request });
      this._record(bindingId, scope); // Recheck after a reentrant host assertion.
      const reservation = this.data.anchors[bindingId];
      if (!reservation || reservation.state !== 'initialized' || !equal(reservation.value, request.anchor)) throw coded('APP_USE_ANCHOR_CONFLICT');
      return reservation;
    };
    this._anchorValue(request.anchor, bindingId);
    this._anchorValue(request.nextAnchor, bindingId);
    if (request.nextAnchor.journalEpoch !== request.anchor.journalEpoch ||
        request.nextAnchor.retiredEpochHighWater !== request.anchor.retiredEpochHighWater ||
        request.nextAnchor.sequence !== request.anchor.sequence + 1 || request.nextAnchor.journalDigest === request.anchor.journalDigest) throw coded('APP_USE_ANCHOR_CONFLICT');
    check('journal.owner.authority');
    let consumed = false;
    const authority = Object.freeze({ request, advance: ({ expected, next: nextValue, ownerRequest }) => {
      if (consumed) throw coded('APP_USE_OWNER_CONSUMED');
      consumed = true; // Even a failed/ambiguous acknowledgement burns this CAS.
      if (ownerRequest !== request || !equal(expected, request.anchor) || !equal(nextValue, request.nextAnchor)) throw coded('APP_USE_OWNER_SCOPE_DENIED');
      require('./app-use-journal').assertJournalOwnerRequest(request, {
        hostId: this.hostId, bindingId, provenanceId: this.data.provenanceId,
        ownerBotId: scope.botId, bindingRevision: scope.revision,
      });
      const reservation = check('journal.owner.advance');
      const next = clone(this.data);
      next.anchors[bindingId] = { state: 'initialized', provisionedAt: reservation.provisionedAt, value: clone(nextValue) };
      this._persist(next);
    } });
    ownerWriteAuthorities.set(authority, request);
    return authority;
  }

  journalRecoveryAuthority(bindingId, scope, request) {
    if (!keys(scope, ['botId', 'revision']) || !positive(scope.revision) ||
        !keys(request, ['intentRef', 'anchor', 'ownerBotId', 'bindingRevision']) ||
        !keys(request.intentRef, ['journalEpoch', 'requestId', 'digest']) || !positive(request.intentRef.journalEpoch) ||
        typeof request.intentRef.requestId !== 'string' || !new RegExp('^app-use:' + request.intentRef.journalEpoch + ':[A-Za-z0-9_-]{1,128}$').test(request.intentRef.requestId) ||
        typeof request.intentRef.digest !== 'string' || !HEX.test(request.intentRef.digest) || request.ownerBotId !== scope.botId ||
        request.bindingRevision !== scope.revision) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
    const rec = this._record(bindingId, { botId: scope.botId });
    if (rec.ownerBotId !== request.ownerBotId || rec.revision < scope.revision) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
    boundedBytes(request, 4096);
    const captured = frozenClone(request), sourceRevision = scope.revision;
    this._anchorValue(captured.anchor, bindingId);
    if (captured.intentRef.journalEpoch !== captured.anchor.journalEpoch) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
    this._authorize('journal.recovery.authority', rec.ownerBotId, { binding: rec, sourceRevision, recoveryRequest: captured });
    const reservation = this.data.anchors[bindingId];
    if (!reservation || reservation.state !== 'initialized' || !equal(reservation.value, captured.anchor)) throw coded('APP_USE_ANCHOR_CONFLICT');
    let consumed = false;
    const advance = ({ expected, next: nextValue, recoveryRequest }) => {
      if (consumed) throw coded('APP_USE_RECOVERY_CONSUMED');
      consumed = true; // An ambiguous persistence acknowledgement cannot be retried.
      if (!recoveryRequest || !equal(recoveryRequest, captured)) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
      const current = this._record(bindingId, { botId: rec.ownerBotId });
      if (current.ownerBotId !== captured.ownerBotId || current.revision < sourceRevision) throw coded('APP_USE_RECOVERY_SCOPE_DENIED');
      this._authorize('journal.recovery.advance', current.ownerBotId, { binding: current, sourceRevision, recoveryRequest: captured });
      const prior = this.data.anchors[bindingId];
      if (!prior || prior.state !== 'initialized' || !equal(prior.value, captured.anchor) || !expected || !equal(expected, captured.anchor)) throw coded('APP_USE_ANCHOR_CONFLICT');
      this._anchorValue(nextValue, bindingId, captured.anchor.provenanceId);
      if (nextValue.journalEpoch !== captured.anchor.journalEpoch || nextValue.retiredEpochHighWater !== captured.anchor.retiredEpochHighWater ||
          nextValue.sequence !== captured.anchor.sequence + 1 || nextValue.journalDigest === captured.anchor.journalDigest) throw coded('APP_USE_ANCHOR_CONFLICT');
      const next = clone(this.data);
      next.anchors[bindingId] = { state: 'initialized', provisionedAt: prior.provisionedAt, value: clone(nextValue) };
      this._persist(next);
    };
    const authority = Object.freeze({ request: captured, advance });
    recoveryAuthorities.set(authority, captured);
    return authority;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { if (JSON.parse(fs.readFileSync(this.lock, 'utf8')).nonce === this.nonce) fs.unlinkSync(this.lock); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

module.exports = { assertJournalInspectionAuthority, assertJournalOwnerWriteAuthority, assertJournalRecoveryAuthority, AppUseBindings, APP_USE_MAX_BINDINGS: MAX_BINDINGS, APP_USE_BODY_NORMALIZATION: BODY_NORMALIZATION };
