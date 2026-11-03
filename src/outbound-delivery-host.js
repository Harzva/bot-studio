'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AuthorizationStore } = require('./app-authorization-store');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { sendOutboundHttp } = require('./outbound-delivery-http');

const LIMITS = Object.freeze({ grants: 100, operations: 1000, audit: 2000, contentBytes: 8192 });
const validId = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const fail = code => Object.assign(new Error(code), { code });
function shape(value, allowed, required = allowed) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).every(k => typeof k === 'string' && allowed.includes(k) && 'value' in descriptors[k]) && required.every(k => Object.hasOwn(descriptors, k));
}
const identity = value => ['botId', 'spaceId', 'runId'].map(k => value[k]);
const identityKey = value => JSON.stringify(identity(value));
const operationKey = (scope, operationId) => hash(JSON.stringify([...identity(scope), operationId]));
const MARKER = '.outbound-initialized';

/**
 * Open a separately locked private store. The returned owner face belongs only
 * to the trusted owner IPC/composition boundary; inject only toolContext() into
 * a Bot. Model arguments cannot create a grant or opaque session.
 * No recipient, production account, or network destination is enabled by default.
 */
async function openOutboundDeliveryHost({ dir, passphrase, recipients = [], assertIdentity, timeoutMs = 5000, allowHttps = false } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof passphrase !== 'string' || !passphrase ||
      typeof assertIdentity !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 60000 || !Array.isArray(recipients) || recipients.length > LIMITS.grants) throw fail('OUTBOUND_INVALID_OPTIONS');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw fail('OUTBOUND_UNSAFE_HOME');
  const registry = new Map();
  for (const recipient of recipients) {
    if (!shape(recipient, ['id', 'url']) || !validId(recipient.id) || typeof recipient.url !== 'string' || recipient.url.length > 2048 || registry.has(recipient.id)) throw fail('OUTBOUND_INVALID_RECIPIENT');
    let url; try { url = new URL(recipient.url); } catch (_) { throw fail('OUTBOUND_INVALID_RECIPIENT'); }
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) || allowHttps === true && url.protocol === 'https:')) throw fail('OUTBOUND_INVALID_RECIPIENT');
    registry.set(recipient.id, { url, revision: hash(JSON.stringify([recipient.id, url.href])) });
  }
  const lock = await acquireNodeInstanceLock(dir);
  const store = new AuthorizationStore({ dir, passphrase });
  const sessions = new WeakMap(), active = new Map(), pending = new Set();
  let state, closing = false, closed = false, fault = false, closePromise;
  const save = next => {
    try { store.commit(next); state = next; }
    catch (_) { fault = true; throw fail('OUTBOUND_RECOVERY_REQUIRED'); }
  };
  const validState = s => shape(s, ['schema', 'storeId', 'grants', 'operations', 'audit']) && s.schema === 1 && validId(s.storeId) &&
    s.grants && Object.getPrototypeOf(s.grants) === Object.prototype && Object.keys(s.grants).length <= LIMITS.grants &&
    Object.entries(s.grants).every(([id, g]) => shape(g, ['id', 'botId', 'spaceId', 'runId', 'operation', 'recipientId', 'recipientRevision', 'revision', 'enabled']) &&
      g.id === id && identity(g).every(validId) && g.operation === 'message.send' && validId(g.recipientId) && /^[a-f0-9]{64}$/.test(g.recipientRevision) && integer(g.revision) && g.revision > 0 && typeof g.enabled === 'boolean') &&
    s.operations && Object.getPrototypeOf(s.operations) === Object.prototype && Object.keys(s.operations).length <= LIMITS.operations &&
    Object.entries(s.operations).every(([key, r]) => /^[a-f0-9]{64}$/.test(key) &&
      shape(r, ['operationId', 'botId', 'spaceId', 'runId', 'operation', 'recipientId', 'recipientRevision', 'grantId', 'grantRevision', 'payloadHash', 'state', 'receiptId', 'createdAt', 'finishedAt', 'remoteReceiptId'],
        ['operationId', 'botId', 'spaceId', 'runId', 'operation', 'recipientId', 'recipientRevision', 'grantId', 'grantRevision', 'payloadHash', 'state', 'receiptId', 'createdAt']) &&
      identity(r).every(validId) && validId(r.operationId) && key === operationKey(r, r.operationId) && r.operation === 'message.send' && validId(r.recipientId) && validId(r.grantId) &&
      integer(r.grantRevision) && r.grantRevision > 0 && /^[a-f0-9]{64}$/.test(r.recipientRevision) && /^[a-f0-9]{64}$/.test(r.payloadHash) && ['dispatching', 'sent', 'unknown'].includes(r.state) && validId(r.receiptId) && integer(r.createdAt) &&
      (r.finishedAt === undefined || integer(r.finishedAt)) && (r.remoteReceiptId === undefined || validId(r.remoteReceiptId))) &&
    Array.isArray(s.audit) && s.audit.length <= LIMITS.audit && s.audit.every(a => shape(a, ['kind', 'at', 'grantId', 'operationId', 'subjectRef', 'code'], ['kind', 'at']) &&
      ['grant', 'revoke', 'denied', 'claimed', 'sent', 'unknown', 'recovered-unknown'].includes(a.kind) && integer(a.at) &&
      ['grantId', 'operationId', 'subjectRef', 'code'].every(k => a[k] === undefined || typeof a[k] === 'string' && a[k].length <= 160));
  try {
    const marker = path.join(dir, MARKER), exists = fs.existsSync(marker);
    state = store.read();
    if (exists) {
      const m = fs.lstatSync(marker);
      if (!m.isFile() || m.isSymbolicLink() || m.nlink !== 1 || m.uid !== process.getuid() || (m.mode & 0o777) !== 0o600 || !state || fs.readFileSync(marker, 'utf8') !== state.storeId) throw fail('OUTBOUND_RECOVERY_REQUIRED');
    } else {
      if (state) throw fail('OUTBOUND_RECOVERY_REQUIRED');
      const storeId = 'out_' + crypto.randomBytes(16).toString('hex');
      const fd = fs.openSync(marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.writeFileSync(fd, storeId); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      save({ schema: 1, storeId, grants: {}, operations: {}, audit: [] });
    }
    if (!validState(state)) throw fail('OUTBOUND_RECOVERY_REQUIRED');
    if (Object.values(state.operations).some(row => row.state === 'dispatching')) {
      const next = copy(state);
      for (const row of Object.values(next.operations)) if (row.state === 'dispatching') { row.state = 'unknown'; row.finishedAt = Date.now(); }
      if (next.audit.length >= LIMITS.audit) throw fail('OUTBOUND_RECOVERY_REQUIRED');
      next.audit.push({ kind: 'recovered-unknown', at: Date.now() }); save(next);
    }
  } catch (error) { await lock.release(); throw fail('OUTBOUND_RECOVERY_REQUIRED'); }
  const check = () => {
    if (closing || closed) throw fail('OUTBOUND_CLOSED');
    if (fault) throw fail('OUTBOUND_RECOVERY_REQUIRED');
    try { store.read(); } catch (_) { fault = true; throw fail('OUTBOUND_RECOVERY_REQUIRED'); }
  };
  const audit = (kind, fields = {}, mutate) => {
    const next = copy(state);
    // Reserve space for revocation and settlement; never evict replay fences.
    if (next.audit.length >= (['revoke', 'sent', 'unknown'].includes(kind) ? LIMITS.audit : LIMITS.audit - 128)) throw fail('OUTBOUND_CAPACITY');
    mutate?.(next); next.audit.push({ kind, at: Date.now(), ...fields }); save(next);
  };
  const deny = (code, scope, operationId) => {
    audit('denied', { code, ...(scope ? { subjectRef: hash(identityKey(scope)) } : {}), ...(validId(operationId) ? { operationId } : {}) });
    throw fail(code);
  };
  const liveIdentity = scope => {
    let result;
    try { result = assertIdentity(Object.freeze({ botId: scope.botId, spaceId: scope.spaceId, runId: scope.runId })); }
    catch (_) { throw fail('OUTBOUND_SCOPE_DENIED'); }
    if (result?.then) Promise.resolve(result).catch(() => {});
    if (result !== true) throw fail('OUTBOUND_SCOPE_DENIED');
  };
  const resolve = token => {
    check(); const scope = token && sessions.get(token);
    if (!scope) return deny('OUTBOUND_SCOPE_DENIED');
    const grant = state.grants[scope.grantId], recipient = grant && registry.get(grant.recipientId);
    try { liveIdentity(scope); } catch (_) { return deny('OUTBOUND_SCOPE_DENIED', scope); }
    if (!grant?.enabled || grant.revision !== scope.grantRevision || identityKey(scope) !== identityKey(grant) || !recipient || recipient.revision !== grant.recipientRevision) return deny('OUTBOUND_SCOPE_DENIED', scope);
    return { scope, grant, recipient };
  };
  const publicReceipt = row => ({ ok: row.state === 'sent', state: row.state, operationId: row.operationId, receiptId: row.receiptId,
    botId: row.botId, spaceId: row.spaceId, runId: row.runId, operation: row.operation, recipientId: row.recipientId,
    payloadHash: row.payloadHash, grantRevision: row.grantRevision, recipientRevision: row.recipientRevision, ...(row.remoteReceiptId ? { remoteReceiptId: row.remoteReceiptId } : {}),
    ...(row.state === 'unknown' || row.state === 'dispatching' ? { retryAllowed: false, code: 'OUTBOUND_UNKNOWN' } : {}) });
  const deliver = async (token, input, { signal } = {}) => {
    const { scope, grant, recipient } = resolve(token);
    if (!shape(input, ['operationId', 'operation', 'recipientId', 'content']) || !validId(input.operationId) || typeof input.content !== 'string' || !input.content || input.content.includes('\0') || Buffer.byteLength(input.content) > LIMITS.contentBytes) return deny('OUTBOUND_INVALID_ARGUMENT', scope);
    if (input.operation !== grant.operation || input.recipientId !== grant.recipientId) return deny('OUTBOUND_SCOPE_DENIED', scope, input.operationId);
    input = copy(input);
    const payloadHash = hash(JSON.stringify([input.operation, input.recipientId, input.content]));
    const key = operationKey(scope, input.operationId), previous = state.operations[key];
    if (previous) {
      if (previous.payloadHash !== payloadHash) return deny('OUTBOUND_OPERATION_CONFLICT', scope, input.operationId);
      return { ...publicReceipt(previous), duplicate: true };
    }
    if (signal?.aborted) throw fail('ABORTED');
    if (Object.keys(state.operations).length >= LIMITS.operations || active.size >= 4) throw fail('OUTBOUND_CAPACITY');
    const row = { ...copy(scope), operationId: input.operationId, operation: grant.operation, recipientId: grant.recipientId, recipientRevision: recipient.revision,
      payloadHash, state: 'dispatching', receiptId: 'od_' + crypto.randomBytes(16).toString('hex'), createdAt: Date.now() };
    audit('claimed', { grantId: grant.id, operationId: input.operationId }, next => { next.operations[key] = row; });
    const controller = new AbortController(); active.set(key, { controller, grantId: grant.id });
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      resolve(token); if (combined.aborted) throw fail('ABORTED');
      const ack = await sendOutboundHttp(recipient.url, input, { signal: combined, timeoutMs });
      resolve(token); if (combined.aborted) throw fail('ABORTED');
      audit('sent', { grantId: grant.id, operationId: input.operationId }, next => {
        Object.assign(next.operations[key], { state: 'sent', finishedAt: Date.now(), remoteReceiptId: ack.receiptId });
      });
      return publicReceipt(state.operations[key]);
    } catch (_) {
      // The peer may already have accepted content. Neither cancellation nor a
      // missing response makes this operation safe to replay.
      audit('unknown', { grantId: grant.id, operationId: input.operationId }, next => {
        Object.assign(next.operations[key], { state: 'unknown', finishedAt: Date.now() });
      });
      return publicReceipt(state.operations[key]);
    } finally { active.delete(key); }
  };
  const runtime = Object.freeze({
    deliver(token, input, options) {
      const result = deliver(token, input, options); pending.add(result);
      result.then(() => pending.delete(result), () => pending.delete(result)); return result;
    },
    status(token, input) {
      const { scope } = resolve(token);
      if (!shape(input, ['operationId']) || !validId(input.operationId)) return deny('OUTBOUND_INVALID_ARGUMENT', scope);
      const row = state.operations[operationKey(scope, input.operationId)];
      return row ? publicReceipt(row) : { ok: true, state: 'not-found', operationId: input.operationId, retryAllowed: false };
    },
    toolContext(token) {
      // An authenticated run may expose the real operation before it has a
      // grant. Delivery will deny it against owner state, rather than replacing
      // the adapter with a fake deny-only tool or inheriting another run's grant.
      check(); const scope = token && sessions.get(token);
      if (!scope) return deny('OUTBOUND_SCOPE_DENIED');
      liveIdentity(scope);
      return Object.freeze({
        assertContext(context) {
          check();
          const spaces = [context?.spaceId, context?.orgSpaceId].filter(value => value !== undefined && value !== null && value !== '');
          if (context?.botId !== scope.botId || context?.runId !== scope.runId || spaces.some(value => value !== scope.spaceId) || !spaces.length && scope.spaceId !== 'personal') return deny('OUTBOUND_SCOPE_DENIED', scope);
          liveIdentity(scope); return true;
        },
        deliver: (input, options) => runtime.deliver(token, input, options), status: input => runtime.status(token, input)
      });
    }
  });
  const owner = Object.freeze({
    grant(input) {
      check();
      if (!shape(input, ['botId', 'spaceId', 'runId', 'operation', 'recipientId', 'expectedRevision']) || !identity(input).every(validId) || !integer(input.expectedRevision) || input.operation !== 'message.send' || !registry.has(input.recipientId)) throw fail('OUTBOUND_INVALID_GRANT');
      liveIdentity(input);
      const id = 'og_' + hash(JSON.stringify([...identity(input), input.operation, input.recipientId])).slice(0, 32), previous = state.grants[id];
      if (input.expectedRevision !== (previous?.revision || 0)) throw fail('OUTBOUND_STALE_GRANT');
      if (!previous && Object.keys(state.grants).length >= LIMITS.grants) throw fail('OUTBOUND_CAPACITY');
      if (input.expectedRevision === Number.MAX_SAFE_INTEGER) throw fail('OUTBOUND_CAPACITY');
      const grant = { id, ...Object.fromEntries(['botId', 'spaceId', 'runId', 'operation', 'recipientId'].map(k => [k, input[k]])), recipientRevision: registry.get(input.recipientId).revision, revision: input.expectedRevision + 1, enabled: true };
      audit('grant', { grantId: id }, next => { next.grants[id] = grant; });
      for (const value of active.values()) if (value.grantId === id) value.controller.abort();
      return copy(grant);
    },
    revoke(input) {
      check();
      if (!shape(input, ['grantId', 'expectedRevision']) || !validId(input.grantId) || !integer(input.expectedRevision)) throw fail('OUTBOUND_INVALID_GRANT');
      const grant = state.grants[input.grantId];
      if (!grant || grant.revision !== input.expectedRevision) throw fail('OUTBOUND_STALE_GRANT');
      if (!grant.enabled) return copy(grant);
      if (grant.revision === Number.MAX_SAFE_INTEGER) throw fail('OUTBOUND_CAPACITY');
      try { audit('revoke', { grantId: grant.id }, next => { next.grants[grant.id].enabled = false; next.grants[grant.id].revision++; }); }
      catch (error) { fault = true; for (const value of active.values()) value.controller.abort(); throw error; }
      for (const value of active.values()) if (value.grantId === grant.id) value.controller.abort();
      return copy(state.grants[grant.id]);
    },
    bindSession(input) {
      check();
      if (!shape(input, ['botId', 'spaceId', 'runId', 'grantId'], ['botId', 'spaceId', 'runId']) || !identity(input).every(validId)) return deny('OUTBOUND_SCOPE_DENIED');
      if (!Object.hasOwn(input, 'grantId')) {
        liveIdentity(input);
        const token = Object.freeze({}); sessions.set(token, { ...copy(input), grantId: null, grantRevision: 0 }); return token;
      }
      const grant = state.grants[input.grantId], recipient = grant && registry.get(grant.recipientId);
      if (!grant?.enabled || identityKey(input) !== identityKey(grant) || !recipient || recipient.revision !== grant.recipientRevision) return deny('OUTBOUND_SCOPE_DENIED', input);
      liveIdentity(input);
      const token = Object.freeze({}); sessions.set(token, { ...copy(input), grantRevision: grant.revision }); return token;
    },
    inspect() { check(); return copy(state); },
    close() {
      if (!closePromise) closePromise = (async () => {
        closing = true; for (const value of active.values()) value.controller.abort();
        await Promise.allSettled([...pending]); closed = true; await lock.release();
      })();
      return closePromise;
    }
  });
  return Object.freeze({ owner, runtime });
}
module.exports = { openOutboundDeliveryHost, LIMITS };
