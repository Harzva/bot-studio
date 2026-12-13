'use strict';
const { randomUUID } = require('node:crypto');
const { identifier } = require('./attention-policy');
const denied = () => { throw Object.assign(new Error('The native owner attention port is unavailable.'), { code: 'ATTENTION_SCOPE_DENIED' }); };

// Construct this boundary only in the first-party owner composition, with the
// current local owner's identity. The owner endpoint is never a model tool.
// Producer endpoints cannot mint its private capability or author alarm copy.
function createAttentionOwnerPort({ notifications, ownerId, scopeId, now = Date.now }) {
  identifier(ownerId); identifier(scopeId);
  if (!notifications || typeof notifications.bindSourceAuthority !== 'function') denied();
  const ownerCapability = Object.freeze(Object.create(null)); let active = true;
  const assertOwner = () => { if (!active) denied(); return true; };
  const isSource = policy => active && policy.ownerId === ownerId && policy.scopeId === scopeId && policy.sourceType === 'alarm' &&
    typeof policy.eventId === 'string' && Number.isSafeInteger(policy.notBefore) && !!policy.sourcePayload &&
    policy.authorizationRef?.type === 'local-owner-attention' && policy.authorizationRef.ownerId === ownerId &&
    typeof policy.authorizationRef.id === 'string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(policy.authorizationRef.id) && policy.authorizationRef.operationId === policy.operationId;
  notifications.bindSourceAuthority('alarm', {
    authorizePolicy(request, capability) {
      if (capability !== ownerCapability || !active) return { allowed: false };
      const value = request.action === 'create' ? request.input : request.policy;
      if (value.scopeId !== scopeId || value.sourceType !== 'alarm') return { allowed: false };
      if (request.action === 'revoke' && value.ownerId !== ownerId) return { allowed: false };
      return { allowed: true, ownerId, assertCurrent: assertOwner,
        authorizationRef: { type: 'local-owner-attention', id: 'owner_authorization_' + randomUUID(), ownerId, operationId: value.operationId } };
    },
    sourceCurrent(policy) {
      return { allowed: isSource(policy), assertCurrent() { if (!isSource(policy)) denied(); return true; } };
    }
  });
  function read(id) {
    const policy = notifications.snapshot().policies.find(item => item.id === id);
    if (!policy || !isSource(policy)) denied();
    return policy;
  }
  async function emit(policy) {
    assertOwner();
    if (now() < policy.notBefore) return { state: 'not_due', dueAt: policy.notBefore, attempted: false };
    // Identity, timing, category and body all originate in the owner record.
    return notifications.notify({ kind: policy.sourcePayload.category === 'alarm' ? 'approval' : 'blocked',
      category: policy.sourcePayload.category, policyId: policy.id, scopeId, sourceType: 'alarm', sourceId: policy.sourceId,
      eventId: policy.eventId, message: policy.sourcePayload.message });
  }
  const owner = Object.freeze({
    async createOccurrence(input) {
      assertOwner();
      if (!input || Object.keys(input).some(key => !['operationId', 'sourceId', 'occurrenceId', 'category', 'message', 'dueAt', 'expiresAt', 'quietHours', 'allowUrgent'].includes(key)) ||
          !['alarm', 'reminder'].includes(input.category) || input.allowUrgent !== undefined && typeof input.allowUrgent !== 'boolean' || input.allowUrgent && input.category !== 'alarm') denied();
      return notifications.createPolicy({ operationId: input.operationId, scopeId, sourceType: 'alarm', sourceId: input.sourceId,
        eventId: input.occurrenceId, categories: [input.category], urgentCategories: input.allowUrgent === true ? [input.category] : [],
        notBefore: input.dueAt, expiresAt: input.expiresAt, quietHours: input.quietHours,
        sourcePayload: { message: input.message, category: input.category } }, ownerCapability);
    },
    revoke(id) { assertOwner(); read(id); return notifications.revokePolicy(id, ownerCapability); }
  });
  const producer = Object.freeze({
    // An untrusted model may request an existing occurrence. Its own body,
    // urgency, source and category are never forwarded to the delivery service.
    async request(input) { return emit(read(input?.policyId)); },
    async tick() {
      assertOwner(); const results = [];
      for (const policy of notifications.snapshot().policies.filter(isSource)) if (policy.revokedAt == null && policy.expiresAt > now() && policy.notBefore <= now()) results.push(await emit(policy));
      await notifications.tick(); return results;
    }
  });
  return Object.freeze({ owner, producer, inbox: options => {
    const allowed = new Set(notifications.snapshot().policies.filter(policy => policy.ownerId === ownerId && policy.scopeId === scopeId).map(policy => policy.id));
    return notifications.inbox(options).filter(row => allowed.has(row.policyId));
  }, close() { active = false; } });
}
module.exports = { createAttentionOwnerPort };
