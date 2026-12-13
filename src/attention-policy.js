'use strict';

// Attention is granted by the owner for a producer and category. A model's
// urgency label is data and is deliberately absent from this decision.
const { isAlgorithmSwitchEnabled } = require('./algorithm-lab');
const ID = /^[A-Za-z0-9_.:-]{1,180}$/;
function fail(code = 'ATTENTION_INVALID', message = 'Invalid attention policy.') { throw Object.assign(new Error(message), { code }); }
function identifier(value) { if (typeof value !== 'string' || !ID.test(value)) fail(); return value; }
function quietHours(value) {
  if (value == null) return null;
  if (!value || Object.keys(value).some(key => !['startHour', 'endHour', 'timeZone'].includes(key)) ||
      ![value.startHour, value.endHour].every(hour => Number.isInteger(hour) && hour >= 0 && hour < 24) ||
      value.startHour === value.endHour || typeof value.timeZone !== 'string') fail();
  new Intl.DateTimeFormat('en', { timeZone: value.timeZone }).format(0);
  return { startHour: value.startHour, endHour: value.endHour, timeZone: value.timeZone };
}
function normalizePolicy(input, ownerId, now) {
  if (!input || Object.keys(input).some(key => !['operationId', 'scopeId', 'sourceType', 'sourceId', 'categories', 'urgentCategories', 'eventId', 'expiresAt', 'quietHours', 'spaceId', 'sourceRevision', 'notBefore', 'sourcePayload'].includes(key))) fail();
  const categories = input.categories, urgent = input.urgentCategories || [];
  if (!Array.isArray(categories) || !categories.length || categories.length > 16 || new Set(categories).size !== categories.length ||
      !Array.isArray(urgent) || new Set(urgent).size !== urgent.length || urgent.some(category => !categories.includes(category))) fail();
  if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) fail();
  if (input.notBefore !== undefined && (!Number.isSafeInteger(input.notBefore) || input.notBefore < 0 || input.notBefore >= input.expiresAt)) fail();
  if (input.sourcePayload !== undefined && (!input.sourcePayload || Object.keys(input.sourcePayload).some(key => !['message', 'category'].includes(key)) ||
      typeof input.sourcePayload.message !== 'string' || !input.sourcePayload.message.trim() || input.sourcePayload.message.length > 2000 || input.sourcePayload.message.includes('\0') || !categories.includes(input.sourcePayload.category))) fail();
  return { operationId: identifier(input.operationId), ownerId: identifier(ownerId), scopeId: identifier(input.scopeId),
    sourceType: identifier(input.sourceType), sourceId: identifier(input.sourceId), categories: categories.map(identifier),
    urgentCategories: urgent.map(identifier), ...(input.eventId !== undefined ? { eventId: identifier(input.eventId) } : {}),
    expiresAt: input.expiresAt, quietHours: quietHours(input.quietHours),
    ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {}),
    ...(input.sourcePayload !== undefined ? { sourcePayload: { message: input.sourcePayload.message, category: input.sourcePayload.category } } : {}),
    ...(input.spaceId !== undefined ? { spaceId: identifier(input.spaceId) } : {}),
    ...(input.sourceRevision !== undefined ? { sourceRevision: Number.isSafeInteger(input.sourceRevision) && input.sourceRevision >= 0 ? input.sourceRevision : fail() } : {}) };
}
function quietUntil(hours, at) {
  if (!hours) return at;
  const format = new Intl.DateTimeFormat('en', { timeZone: hours.timeZone, hour: 'numeric', hourCycle: 'h23' });
  const within = time => {
    const hour = Number(format.format(time));
    return hours.startHour < hours.endHour ? hour >= hours.startHour && hour < hours.endHour : hour >= hours.startHour || hour < hours.endHour;
  };
  if (!within(at)) return at;
  if (!isAlgorithmSwitchEnabled('intervalScheduleSweep')) {
    // Walk real instants, rather than adding local clock hours across DST.
    for (let next = Math.floor(at / 60000) * 60000 + 60000; next <= at + 49 * 3600000; next += 60000) if (!within(next)) return next;
    fail('ATTENTION_CLOCK_UNAVAILABLE', 'Quiet hours cannot be resolved.');
  }
  // Because startHour and endHour are distinct whole hours, any non-quiet
  // window spans >= 60 minutes; step in 15-minute increments and bisect.
  const baseMinute = Math.floor(at / 60000) * 60000;
  const maxSteps = Math.floor((at + 49 * 3600000 - baseMinute) / 60000);
  const step = 15;
  let prevK = 0;
  for (let hiK = step; prevK < maxSteps; hiK += step) {
    const clampedHi = hiK > maxSteps ? maxSteps : hiK;
    if (!within(baseMinute + clampedHi * 60000)) {
      let lo = prevK + 1;
      let right = clampedHi;
      while (lo < right) {
        const mid = (lo + right) >>> 1;
        if (!within(baseMinute + mid * 60000)) right = mid;
        else lo = mid + 1;
      }
      return baseMinute + lo * 60000;
    }
    prevK = clampedHi;
  }
  fail('ATTENTION_CLOCK_UNAVAILABLE', 'Quiet hours cannot be resolved.');
}
function decision(policy, event, at) {
  if (!policy || policy.revokedAt != null || policy.expiresAt <= at || event.scopeId !== policy.scopeId ||
      event.sourceType !== policy.sourceType || event.sourceId !== policy.sourceId || !policy.categories.includes(event.category) ||
      policy.eventId !== undefined && policy.eventId !== event.eventId ||
      policy.spaceId !== undefined && policy.spaceId !== event.spaceId || policy.sourceRevision !== undefined && policy.sourceRevision !== event.sourceRevision) fail('ATTENTION_SCOPE_DENIED', 'Notification producer or category is outside the owner grant.');
  const urgent = policy.urgentCategories.includes(event.category);
  return { urgent, dueAt: Math.max(policy.notBefore || 0, urgent ? at : quietUntil(policy.quietHours, at)) };
}
module.exports = { normalizePolicy, quietUntil, decision, identifier };
