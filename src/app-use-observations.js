'use strict';

const crypto = require('node:crypto');
const { applicationIdentityDigest } = require('./app-use-wechat');

const LIFETIME = 30000;
const MAX_PER_BOT = 8;
const HEX = /^[a-f0-9]{64}$/;
const REF = /^active-observation:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fail = suffix => Object.assign(new Error('APP_USE_OBSERVATION_' + suffix), { code: 'APP_USE_OBSERVATION_' + suffix });
const finite = value => typeof value === 'number' && Number.isFinite(value);
const token = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value);

function fields(value, names, exact = false) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw fail('INVALID');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (names.some(name => !descriptors[name] || !Object.hasOwn(descriptors[name], 'value')) || exact &&
      (Reflect.ownKeys(descriptors).length !== names.length || Reflect.ownKeys(descriptors).some(name => !names.includes(name)))) throw fail('INVALID');
  return Object.fromEntries(names.map(name => [name, descriptors[name].value]));
}
function owner(value) {
  const result = fields(value, ['hostId', 'botId', 'runId']);
  if (!Object.values(result).every(token)) throw fail('INVALID');
  return result;
}
function bindingIdentity(value, authority) {
  const result = fields(value, ['bindingId', 'revision', 'application']);
  if (!token(result.bindingId) || !Number.isSafeInteger(result.revision) || result.revision < 1) throw fail('INVALID');
  for (const [name, expected] of [['hostId', authority.hostId], ['ownerBotId', authority.botId], ['status', 'active']]) {
    if (Object.hasOwn(value, name)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      if (!Object.hasOwn(descriptor, 'value')) throw fail('INVALID');
      if (descriptor.value !== expected) throw fail('SCOPE');
    }
  }
  const application = fields(result.application, ['bundleId', 'executablePath', 'authorizationId', 'persistable', 'installationDigest'], true);
  if (typeof application.authorizationId !== 'string' || typeof application.installationDigest !== 'string') throw fail('INVALID');
  let digest;
  try { digest = applicationIdentityDigest(application); } catch { throw fail('INVALID'); }
  return { bindingId: result.bindingId, revision: result.revision, applicationIdentityDigest: digest };
}
function clockValue(value) {
  const result = fields(value, ['source', 'includesSleep', 'continuousMilliseconds', 'bootId', 'sessionId'], true);
  if (result.source !== 'mach_continuous_time' || result.includesSleep !== true || !finite(result.continuousMilliseconds) ||
      result.continuousMilliseconds < 0 || result.continuousMilliseconds > Number.MAX_SAFE_INTEGER ||
      !token(result.bootId) || !token(result.sessionId)) throw fail('INVALID');
  return result;
}
function imageScope(observation, value) {
  const image = fields(observation, ['mode', 'imageSha256', 'width', 'height']);
  const eligibility = Object.getOwnPropertyDescriptor(observation, 'inputEligible');
  if (eligibility && (!Object.hasOwn(eligibility, 'value') || eligibility.value !== true) || image.mode !== 'active' ||
      Object.hasOwn(observation, 'passiveObservationId')) throw fail('INVALID');
  if (typeof image.imageSha256 !== 'string' || !HEX.test(image.imageSha256) || !Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height) ||
      image.width < 1 || image.height < 1 || image.width > 32768 || image.height > 32768) throw fail('INVALID');
  const scope = fields(value, ['schema', 'windowIdentityDigest', 'bounds', 'width', 'height', 'scaleX', 'scaleY', 'imageSha256'], true);
  const bounds = fields(scope.bounds, ['x', 'y', 'width', 'height'], true);
  if (scope.schema !== 1 || typeof scope.windowIdentityDigest !== 'string' || !HEX.test(scope.windowIdentityDigest) || !Object.values(bounds).every(finite) ||
      bounds.width <= 0 || bounds.height <= 0 || !finite(bounds.x + bounds.width) || !finite(bounds.y + bounds.height) ||
      scope.width !== image.width || scope.height !== image.height || scope.imageSha256 !== image.imageSha256 ||
      !finite(scope.scaleX) || !finite(scope.scaleY) || scope.scaleX <= 0 || scope.scaleY <= 0 ||
      scope.scaleX !== image.width / bounds.width || scope.scaleY !== image.height / bounds.height) throw fail('INVALID');
  return { ...scope, bounds };
}
function frozen(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') frozen(child);
  return Object.freeze(value);
}
const sameOwner = (record, authority) => record.hostId === authority.hostId && record.botId === authority.botId && record.runId === authority.runId;
const sameBinding = (record, binding) => record.bindingId === binding.bindingId && record.revision === binding.revision &&
  record.applicationIdentityDigest === binding.applicationIdentityDigest;
const sameBindingSlot = (record, authority, binding) => record.hostId === authority.hostId && record.botId === authority.botId && record.bindingId === binding.bindingId;
const expired = (record, clock) => record.clock.bootId !== clock.bootId || clock.continuousMilliseconds - record.clock.continuousMilliseconds >= LIFETIME;
function sameScope(left, right) {
  return ['schema', 'windowIdentityDigest', 'width', 'height', 'scaleX', 'scaleY', 'imageSha256'].every(key => left[key] === right[key]) &&
    ['x', 'y', 'width', 'height'].every(key => left.bounds[key] === right.bounds[key]);
}

/** Short-lived host evidence, not an OS permission or a native input snapshot.
 * All arguments come from trusted service/driver composition. No callbacks, files,
 * timers, renderer evidence, or model-provided scope can create authority here. */
class AppUseObservations {
  #records = new Map();
  #proofs = new WeakMap();
  #proofRefs = new Set();
  #closed = false;

  #open() { if (this.#closed) throw fail('STALE'); }
  #invalidateProofs(predicate) {
    for (const reference of this.#proofRefs) {
      const proof = reference.deref();
      if (!proof) { this.#proofRefs.delete(reference); continue; }
      const state = this.#proofs.get(proof);
      if (state.revoked || predicate(proof)) { state.revoked = true; this.#proofRefs.delete(reference); }
    }
  }
  #prune(authority, clock) {
    const stale = record => record.hostId === authority.hostId && record.botId === authority.botId && expired(record, clock);
    for (const [reference, record] of this.#records) if (stale(record)) this.#records.delete(reference);
    this.#invalidateProofs(stale);
  }

  issue({ authority, binding, observation, scope, clock } = {}) {
    this.#open();
    const identity = owner(authority), selected = bindingIdentity(binding, identity), frame = imageScope(observation, scope), capturedClock = clockValue(clock);
    this.#prune(identity, capturedClock);
    const replaces = record => sameBindingSlot(record, identity, selected);
    const count = [...this.#records.values()].filter(record => record.hostId === identity.hostId && record.botId === identity.botId && !replaces(record)).length;
    if (count >= MAX_PER_BOT) throw fail('CAPACITY');
    for (const [reference, record] of this.#records) if (replaces(record)) this.#records.delete(reference);
    this.#invalidateProofs(replaces); // A new observe also supersedes an in-flight proof for this binding.
    const reference = 'active-observation:' + crypto.randomUUID();
    this.#records.set(reference, frozen({ ...identity, ...selected, scope: frame, clock: capturedClock }));
    return { actionObservationRef: reference, expiresInMilliseconds: LIFETIME };
  }

  consume({ authority, binding, actionObservationRef } = {}) {
    this.#open();
    const identity = owner(authority);
    if (actionObservationRef === undefined || actionObservationRef === null || actionObservationRef === '') throw fail('REQUIRED');
    if (typeof actionObservationRef !== 'string' || !REF.test(actionObservationRef)) throw fail('INVALID');
    const record = this.#records.get(actionObservationRef);
    if (!record) throw fail('REQUIRED');
    if (!sameOwner(record, identity)) throw fail('SCOPE'); // A foreign caller must not destroy the owner's reference.
    this.#records.delete(actionObservationRef); // Consume before binding validation, approvals, re-observation or input.
    const selected = bindingIdentity(binding, identity);
    if (!sameBinding(record, selected)) throw fail('SCOPE');
    this.#proofs.set(record, { revoked: false });
    this.#proofRefs.add(new WeakRef(record));
    return record;
  }

  assertMatch(proof, { authority, binding, observation, scope, clock } = {}) {
    this.#open();
    const state = proof && typeof proof === 'object' ? this.#proofs.get(proof) : undefined;
    if (!state) throw fail('INVALID');
    if (state.revoked) throw fail('STALE');
    const identity = owner(authority), selected = bindingIdentity(binding, identity);
    if (!sameOwner(proof, identity) || !sameBinding(proof, selected)) throw fail('SCOPE');
    const frame = imageScope(observation, scope), currentClock = clockValue(clock);
    const elapsed = currentClock.continuousMilliseconds - proof.clock.continuousMilliseconds;
    if (currentClock.bootId !== proof.clock.bootId || elapsed < 0 || elapsed >= LIFETIME || !sameScope(proof.scope, frame)) throw fail('STALE');
    // A different helper child session is expected; boot and process/window digest own continuity.
    return true;
  }

  clear(options) {
    const request = fields(options, ['botId']);
    if (!token(request.botId) || Reflect.ownKeys(options).some(key => !['botId', 'runId', 'bindingId'].includes(key))) throw fail('INVALID');
    for (const name of ['runId', 'bindingId']) if (Object.hasOwn(options, name)) {
      const descriptor = Object.getOwnPropertyDescriptor(options, name);
      if (!Object.hasOwn(descriptor, 'value') || !token(descriptor.value)) throw fail('INVALID');
      request[name] = descriptor.value;
    }
    const matches = record => record.botId === request.botId && (request.runId === undefined || record.runId === request.runId) &&
      (request.bindingId === undefined || record.bindingId === request.bindingId);
    for (const [reference, record] of this.#records) if (matches(record)) this.#records.delete(reference);
    this.#invalidateProofs(matches);
  }

  close() {
    this.#closed = true;
    this.#records.clear();
    this.#invalidateProofs(() => true);
  }
}

module.exports = { AppUseObservations };
