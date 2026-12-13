'use strict';

const { createHash, randomUUID } = require('node:crypto');

const modes = Object.freeze({ ASK: 'ask', HARVIS: 'harvis', AUTONOMOUS: 'autonomous' });
const outcomes = new Set(['allow', 'deny', 'escalate']);
const keys = ['botId', 'hostId', 'runId', 'callId', 'operation', 'operationDigest', 'targetRevision', 'authorityRevision'];
const token = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const hexDigest = /^[0-9a-f]{64}$/;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const validToken = value => typeof value === 'string' && token.test(value);
const terminal = reason => Object.freeze({ status: reason === 'REVIEW_UNAVAILABLE' ? 'needs-owner' : 'rejected', reason });

function approvalScope(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).length !== keys.length || !keys.every(k => own(input, k))) {
    throw new TypeError('Expected exact host approval scope');
  }
  const row = Object.fromEntries(keys.map(k => [k, input[k]]));
  if (!keys.slice(0, 5).every(k => validToken(row[k])) ||
      typeof row.operationDigest !== 'string' || !hexDigest.test(row.operationDigest) ||
      ![row.targetRevision, row.authorityRevision].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new TypeError('Invalid host approval scope');
  }
  return Object.freeze(row);
}

const fingerprint = row => createHash('sha256').update(JSON.stringify(row)).digest('hex');

// The owner supplies live grants and current target state. This process-local
// broker is never an execution capability: a durable successful write comes
// before a positive decision, and pending state is not restored after restart.
function createBotApprovalPolicy({ getAuthority, readCurrentScope, writeReceipt, clock = Date.now, ttlMs = 60_000, maxPending = 128 }) {
  if (![getAuthority, readCurrentScope, writeReceipt, clock].every(fn => typeof fn === 'function') ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 120_000 ||
      !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 1024) {
    throw new TypeError('Invalid approval policy dependencies');
  }
  const pending = new Map();
  const live = new Map();
  const escalated = new Set();
  const deciding = new Set();

  function remove(entry) {
    pending.delete(entry.id);
    if (!deciding.has(entry.id) && live.get(entry.digest) === entry.id) live.delete(entry.digest);
    escalated.delete(entry.id);
  }
  function now() {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - ttlMs) throw new TypeError('Invalid approval clock');
    return value;
  }
  function issue(scopeInput, mode = modes.ASK) {
    if (!Object.values(modes).includes(mode)) throw new TypeError('Invalid approval mode');
    const scope = approvalScope(scopeInput);
    const createdAt = now();
    for (const entry of pending.values()) if (entry.expiresAt <= createdAt) remove(entry);
    const digest = fingerprint(scope);
    if (live.has(digest)) throw new Error('Approval already pending for this scope');
    if (pending.size >= maxPending) throw new Error('Approval pending limit reached');
    const entry = Object.freeze({ id: randomUUID(), scope, digest, mode, createdAt, expiresAt: createdAt + ttlMs });
    pending.set(entry.id, entry);
    live.set(digest, entry.id);
    return entry;
  }

  function decide(decision = {}) {
    const id = decision?.id;
    if (!validToken(id)) return terminal('APPROVAL_DECISION_INVALID');
    if (deciding.has(id)) return terminal('APPROVAL_IN_PROGRESS');
    deciding.add(id);
    try { return decideOnce(decision); }
    finally {
      deciding.delete(id);
      if (!pending.has(id)) {
        for (const [digest, activeId] of live) if (activeId === id) live.delete(digest);
      }
    }
  }

  function decideOnce({ id, digest, actor, outcome } = {}) {
    const entry = pending.get(id);
    if (!entry) return terminal('APPROVAL_NOT_PENDING');
    if (digest !== entry.digest || !outcomes.has(outcome) || !actor || !validToken(actor.id) ||
        !['owner', 'harvis', 'bot'].includes(actor.type)) return terminal('APPROVAL_DECISION_INVALID');
    const decisionActor = Object.freeze({ type: actor.type, id: actor.id });
    if (escalated.has(entry.id) && actor.type !== 'owner') return terminal('REVIEW_UNAVAILABLE');
    if (actor.type === 'owner' && outcome === 'escalate') return terminal('APPROVAL_DECISION_INVALID');
    if (actor.type === 'harvis' && actor.id === entry.scope.botId) return terminal('SELF_APPROVAL');
    if (actor.type === 'bot' && (entry.mode !== modes.AUTONOMOUS || actor.id !== entry.scope.botId || outcome !== 'allow')) {
      return terminal('ACTOR_OUT_OF_SCOPE');
    }
    let at;
    try { at = now(); }
    catch (_) { return terminal('APPROVAL_CLOCK_UNAVAILABLE'); }
    if (at < entry.createdAt || at >= entry.expiresAt) {
      remove(entry);
      return terminal('APPROVAL_EXPIRED');
    }
    let authority;
    let current;
    try {
      authority = getAuthority({ entry, actor: decisionActor, outcome });
      current = approvalScope(readCurrentScope(entry.scope));
    } catch (_) {
      if (pending.get(id) !== entry) return terminal('APPROVAL_NOT_PENDING');
      escalated.add(id);
      return terminal('REVIEW_UNAVAILABLE');
    }
    if (pending.get(id) !== entry) return terminal('APPROVAL_NOT_PENDING');
    if (current.authorityRevision !== entry.scope.authorityRevision || fingerprint(current) !== entry.digest) {
      remove(entry);
      return terminal('APPROVAL_STALE');
    }
    let commitAt;
    try { commitAt = now(); } catch (_) { return terminal('APPROVAL_CLOCK_UNAVAILABLE'); }
    if (pending.get(id) !== entry) return terminal('APPROVAL_NOT_PENDING');
    if (commitAt < at || commitAt >= entry.expiresAt) {
      remove(entry);
      return terminal('APPROVAL_EXPIRED');
    }
    if (!authority || authority.allowed !== true || !validToken(authority.grantId) ||
        authority.revision !== entry.scope.authorityRevision ||
        (authority.oneTime === true && (!Number.isSafeInteger(authority.expiresAt) || authority.expiresAt <= commitAt ||
          authority.expiresAt - commitAt > 120_000))) return terminal('ACTOR_OUT_OF_SCOPE');

    // Hold both request and scope reservations throughout persistence.
    // A callback can cancel the pending request but cannot issue a substitute
    // before this settlement returns. The audit describes the decision,
    // not any operation or external acknowledgement.
    const receipt = Object.freeze({
      id, digest, scope: entry.scope, mode: entry.mode, actor: decisionActor,
      grantId: authority.grantId, outcome, decidedAt: commitAt,
      ...(authority.oneTime === true ? { grantExpiresAt: authority.expiresAt } : {}),
    });
    try {
      if (writeReceipt(receipt) !== true) throw new Error('approval receipt not published');
    } catch (_) {
      remove(entry);
      return terminal('APPROVAL_RECEIPT_NOT_SAVED');
    }
    function rejectAfterDecision(reason) {
      remove(entry);
      return Object.freeze({ ...terminal(reason), receipt, executionAuthorized: false });
    }
    if (pending.get(id) !== entry) return rejectAfterDecision('APPROVAL_NOT_PENDING');
    let publishedAt;
    try {
      publishedAt = now();
      if (pending.get(id) !== entry) return rejectAfterDecision('APPROVAL_NOT_PENDING');
      if (publishedAt < commitAt || publishedAt >= entry.expiresAt ||
          (receipt.grantExpiresAt !== undefined && publishedAt >= receipt.grantExpiresAt))
        return rejectAfterDecision('APPROVAL_EXPIRED');
      const finalScope = approvalScope(readCurrentScope(entry.scope));
      if (pending.get(id) !== entry) return rejectAfterDecision('APPROVAL_NOT_PENDING');
      if (fingerprint(finalScope) !== entry.digest) return rejectAfterDecision('APPROVAL_STALE');
    } catch (_) {
      return rejectAfterDecision('APPROVAL_FINAL_SCOPE_UNAVAILABLE');
    }
    if (outcome === 'escalate') escalated.add(entry.id);
    else remove(entry);
    return Object.freeze({
      status: outcome === 'allow' ? 'approved' : outcome === 'deny' ? 'denied' : 'needs-owner',
      receipt,
    });
  }
  return Object.freeze({ issue, decide, cancel(id) { const entry = pending.get(id); if (entry) remove(entry); return Boolean(entry); } });
}

module.exports = { createBotApprovalPolicy, modes };
