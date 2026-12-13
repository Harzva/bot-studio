'use strict';
const { QuietNotifications } = require('./quiet-notifications');
const CATEGORIES = Object.freeze(['completed', 'failed', 'blocked', 'approval']);
const copy = value => JSON.parse(JSON.stringify(value));
const denied = () => { throw Object.assign(new Error('Project watch attention authority changed.'), { code: 'ATTENTION_SCOPE_DENIED' }); };
function normalizeWatchAttention(value) {
  if (value === undefined || value === null) return null;
  if (!value || Object.keys(value).some(key => key !== 'urgentCategories') || !Array.isArray(value.urgentCategories) ||
      new Set(value.urgentCategories).size !== value.urgentCategories.length || value.urgentCategories.some(category => !CATEGORIES.includes(category))) denied();
  return { urgentCategories: value.urgentCategories.slice() };
}
function watchNoticeUrgent(watch, event) {
  return normalizeWatchAttention(watch.attention)?.urgentCategories.includes(event.category) === true;
}
// This port consumes actual ProjectWatchService events. Only an opaque context
// minted after current watch authorization can issue a matching inbox policy.
function createProjectWatchAttention({ dir, getWatch, authorizeWatch, assertWatch, now = Date.now, send, persist, notifications: sharedNotifications }) {
  if (typeof getWatch !== 'function' || typeof authorizeWatch !== 'function' || typeof assertWatch !== 'function') denied();
  const contexts = new WeakMap();
  async function current(policy) {
    try {
      const watch = getWatch({ spaceId: policy.spaceId, watchId: policy.sourceId });
      if (!watch || policy.authorizationRef?.type !== 'project-watch-owner' || policy.authorizationRef.id !== watch.grantRef?.identityDigest ||
          policy.authorizationRef.ownerId !== watch.ownerHostId || policy.authorizationRef.operationId !== policy.operationId || watch.generation !== policy.sourceRevision || watch.ownerHostId !== policy.ownerId ||
          ['stopped', 'paused', 'expired'].includes(watch.status) || watch.expiresAt <= now()) return false;
      if ((await authorizeWatch(watch)) !== true) return false;
      return { allowed: true, assertCurrent() {
        const fresh = getWatch({ spaceId: policy.spaceId, watchId: policy.sourceId });
        if (fresh.generation !== policy.sourceRevision || fresh.ownerHostId !== policy.ownerId ||
            ['stopped', 'paused', 'expired'].includes(fresh.status) || fresh.expiresAt <= now()) denied();
        assertWatch({ spaceId: fresh.spaceId, watchId: fresh.id }); return true;
      } };
    } catch (_) { return false; }
  }
  const notifications = sharedNotifications || new QuietNotifications({ dir, now, send, ...(persist ? { persist } : {}) });
  notifications.bindSourceAuthority('project-watch', { sourceCurrent: current,
    authorizePolicy: async (request, context) => {
      const capability = contexts.get(context);
      if (!capability || request.action !== 'create' || JSON.stringify(request.input) !== JSON.stringify(capability.input)) return { allowed: false };
      const authorizationRef = { type: 'project-watch-owner', id: capability.grantId, ownerId: capability.ownerId, operationId: capability.input.operationId };
      const authority = await current({ ...capability.input, ownerId: capability.ownerId, authorizationRef });
      if (!authority) return { allowed: false };
      return { ...authority, ownerId: capability.ownerId, authorizationRef };
    } });
  async function notify(watch, event, options = {}) {
    const fresh = getWatch({ spaceId: watch.spaceId, watchId: watch.id });
    if (!fresh || fresh.generation !== watch.generation || fresh.noticeReceipt?.eventKey !== event.key ||
        event.eventId !== 'watch_notice_' + event.key || !CATEGORIES.includes(event.category)) denied();
    if ((await authorizeWatch(fresh)) !== true) denied();
    assertWatch({ spaceId: fresh.spaceId, watchId: fresh.id });
    const prior = notifications.receipt({ scopeId: 'project-watch:' + fresh.id, sourceType: 'project-watch', sourceId: fresh.id, category: event.category, eventId: event.eventId });
    if (prior) return prior;
    const requested = normalizeWatchAttention(fresh.attention);
    const input = { operationId: fresh.id + ':attention:' + fresh.generation, scopeId: 'project-watch:' + fresh.id,
      sourceType: 'project-watch', sourceId: fresh.id, spaceId: fresh.spaceId, sourceRevision: fresh.generation,
      categories: CATEGORIES.slice(), urgentCategories: requested?.urgentCategories || [], quietHours: fresh.quietHours,
      expiresAt: fresh.expiresAt };
    const context = Object.freeze({}); contexts.set(context, { input: copy(input), ownerId: fresh.ownerHostId, grantId: fresh.grantRef.identityDigest });
    let policy;
    try { policy = await notifications.createPolicy(input, context); } finally { contexts.delete(context); }
    return notifications.notify({ kind: event.category, category: event.category, scopeId: input.scopeId, sourceType: input.sourceType,
      sourceId: input.sourceId, spaceId: input.spaceId, sourceRevision: input.sourceRevision, policyId: policy.id,
      eventId: event.eventId, message: event.message }, { ...options, enabled: event.enabled });
  }
  return { notify, recoverNotice: notify, tick: () => notifications.tick(), inbox: options => notifications.inbox(options),
    snapshot: () => notifications.snapshot(), notifications };
}
module.exports = { normalizeWatchAttention, watchNoticeUrgent, createProjectWatchAttention, CATEGORIES };
