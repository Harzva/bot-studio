'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { readJson, writeJson, validBotId } = require('./persistence');
const { modes } = require('./bot-approval-policy');

const MAX_AGE = 30 * 60_000;
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 0;

function matchesTarget(grant, description) {
  return !!grant && !!description && grant.botId === description.botId && grant.hostId === description.hostId &&
    grant.application === description.application && grant.window === description.window &&
    grant.cuaPolicyDigest === description.cuaPolicyDigest &&
    revision(grant.authorityRevision) && grant.authorityRevision === description.authorityRevision;
}

function matchesReviewer(grant, reviewer) {
  return grant?.mode === modes.HARVIS && !!reviewer && grant.reviewerId === reviewer.id &&
    digest(grant.reviewerIdentity) && grant.reviewerIdentity === reviewer.identity;
}

function createObservationSettings(directory, clock = Date.now) {
  const file = path.join(directory, 'workstation-observation-approvals.json');
  const validate = value => value?.version === 1 && Array.isArray(value.grants) && value.grants.length <= 100 &&
    new Set(value.grants.map(g => g?.botId)).size === value.grants.length &&
    value.grants.every(g => g && validBotId(g.botId) && identity(g.hostId) && identity(g.id) &&
      label(g.application) && label(g.window) && digest(g.cuaPolicyDigest) && [modes.HARVIS, modes.AUTONOMOUS].includes(g.mode) &&
      identity(g.reviewerId) && (g.authorityRevision === undefined || revision(g.authorityRevision)) &&
      (g.reviewerIdentity === undefined || (g.mode === modes.HARVIS && digest(g.reviewerIdentity))) &&
      Number.isSafeInteger(g.createdAt) && g.createdAt >= 0 &&
      Number.isSafeInteger(g.expiresAt) && g.expiresAt === g.createdAt + MAX_AGE);
  function read() {
    const result = readJson(file, { version: 1, grants: [] }, validate);
    if (result.warning) throw new Error('Observation settings need verification');
    return result.value;
  }
  function current(botId) {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) return null;
    const grant = read().grants.find(g => g.botId === botId);
    return grant && grant.createdAt <= at && at < grant.expiresAt ? Object.freeze(grant) : null;
  }
  function set(mode, description, reviewer, expectedGrantId) {
    if (!validBotId(description?.botId) || !Object.values(modes).includes(mode) ||
        (mode !== modes.ASK && (!identity(description.hostId) || !label(description.application) ||
          !label(description.window) || !digest(description.cuaPolicyDigest) || !revision(description.authorityRevision) ||
          !validBotId(reviewer?.id) || reviewer.id === description.botId ||
          (mode === modes.HARVIS && !digest(reviewer.identity)))))
      throw new TypeError('Invalid workstation observation authorization');
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0 || at > Number.MAX_SAFE_INTEGER - MAX_AGE) throw new TypeError('Invalid clock');
    const previous = read();
    const previousGrant = previous.grants.find(g => g.botId === description.botId && g.createdAt <= at && at < g.expiresAt);
    if ((previousGrant?.id ?? null) !== expectedGrantId) throw new Error('Observation authorization has changed');
    if (previous.grants.some(g => g.createdAt > at)) throw new Error('Observation authorization clock is behind');
    const grants = previous.grants.filter(g => g.botId !== description.botId && at < g.expiresAt);
    if (mode !== modes.ASK) grants.push({
      id: randomUUID(), botId: description.botId, hostId: description.hostId,
      application: description.application, window: description.window, cuaPolicyDigest: description.cuaPolicyDigest,
      mode, reviewerId: reviewer.id, authorityRevision: description.authorityRevision,
      ...(mode === modes.HARVIS ? { reviewerIdentity: reviewer.identity } : {}), createdAt: at, expiresAt: at + MAX_AGE,
    });
    const next = { version: 1, grants };
    if (!validate(next)) throw new Error('Observation authorization could not be saved');
    writeJson(file, next);
    return current(description.botId);
  }
  return Object.freeze({ current, set });
}

module.exports = { createObservationSettings, matchesTarget, matchesReviewer, MAX_AGE };
