'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AppUseObservations } = require('../src/app-use-observations');
const { applicationIdentityDigest } = require('../src/app-use-wechat');

const coded = suffix => error => error.code === 'APP_USE_OBSERVATION_' + suffix;
const copy = value => JSON.parse(JSON.stringify(value));
function fixture(bindingId = 'binding-a', runId = 'parent-a', botId = 'bot-a') {
  return {
    authority: { hostId: 'host-a', botId, runId },
    binding: { bindingId, revision: 1, ownerBotId: botId, hostId: 'host-a', status: 'active', application: {
      bundleId: 'test.controlled.app', executablePath: '/test/Controlled.app/Contents/MacOS/Controlled',
      authorizationId: 'a'.repeat(64), persistable: true, installationDigest: 'b'.repeat(64) } },
    observation: { mode: 'active', inputEligible: true, imageSha256: 'c'.repeat(64), width: 800, height: 600,
      snapshotId: 'private-native-snapshot', targetId: 'private-native-target', tree: 'synthetic private AX content' },
    scope: { schema: 1, windowIdentityDigest: 'd'.repeat(64), bounds: { x: -100, y: 40, width: 400, height: 300 },
      width: 800, height: 600, scaleX: 2, scaleY: 2, imageSha256: 'c'.repeat(64) },
    clock: { source: 'mach_continuous_time', includesSleep: true, continuousMilliseconds: 1000, bootId: 'test-boot', sessionId: 'child-1' },
  };
}
function consume(store, input, ticket = store.issue(input)) {
  return store.consume({ authority: input.authority, binding: input.binding, actionObservationRef: ticket.actionObservationRef });
}

test('issues only opaque v4 references and consumes into a copied deeply frozen private proof', () => {
  const store = new AppUseObservations(), input = fixture(), expected = copy(input);
  const ticket = store.issue(input);
  assert.match(ticket.actionObservationRef, /^active-observation:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(ticket.expiresInMilliseconds, 30000);
  input.scope.bounds.x = 999; input.observation.imageSha256 = 'e'.repeat(64); input.clock.continuousMilliseconds = 999999;
  input.binding.application.executablePath = '/changed';
  const proof = consume(store, expected, ticket);
  assert.equal(proof.applicationIdentityDigest, applicationIdentityDigest(expected.binding.application));
  for (const value of [proof, proof.scope, proof.scope.bounds, proof.clock]) assert.equal(Object.isFrozen(value), true);
  assert.throws(() => { proof.scope.bounds.x = 10; }, TypeError);
  assert.doesNotMatch(JSON.stringify(proof), /private-native|synthetic private|snapshotId|targetId/);
  assert.deepEqual(Reflect.ownKeys(store), []);
  assert.equal(store.assertMatch(proof, expected), true);
  assert.throws(() => consume(store, expected, ticket), coded('REQUIRED'));
  assert.throws(() => store.assertMatch({ ...proof }, expected), coded('INVALID'));
  assert.throws(() => new AppUseObservations().assertMatch(proof, expected), coded('INVALID'));
});

test('requires explicit active mode and refuses passive IDs, passive eligibility and malformed references', () => {
  for (const change of [value => { delete value.observation.mode; }, value => { value.observation.mode = 'passive'; },
    value => { value.observation.inputEligible = false; }, value => { value.observation.inputEligible = 'true'; },
    value => { value.observation.passiveObservationId = 'passive:nonce'; }]) {
    const value = fixture(); change(value);
    assert.throws(() => new AppUseObservations().issue(value), coded('INVALID'));
  }
  const store = new AppUseObservations(), input = fixture();
  for (const reference of ['passive:nonce', 'native:snapshot:1', 'active-observation:00000000-0000-1000-8000-000000000000', {}, 1]) {
    assert.throws(() => store.consume({ ...input, actionObservationRef: reference }), coded('INVALID'));
  }
  assert.throws(() => store.consume(input), coded('REQUIRED'));
  assert.throws(() => store.consume({ ...input, actionObservationRef: 'active-observation:00000000-0000-4000-8000-000000000000' }), coded('REQUIRED'));
});

test('foreign host, Bot or parent run cannot consume the owner reference', () => {
  for (const key of ['hostId', 'botId', 'runId']) {
    const store = new AppUseObservations(), input = fixture(), ticket = store.issue(input);
    const foreign = { ...input.authority, [key]: 'foreign' };
    assert.throws(() => store.consume({ authority: foreign, binding: input.binding, actionObservationRef: ticket.actionObservationRef }), coded('SCOPE'));
    const proof = consume(store, input, ticket);
    assert.equal(store.assertMatch(proof, input), true);
    assert.throws(() => store.assertMatch(proof, { ...input, authority: foreign }), coded('SCOPE'));
  }
});

test('matching owner consumes before binding/revision validation and cannot retry a failed attempt', () => {
  for (const change of [binding => { binding.bindingId = 'another-binding'; }, binding => { binding.revision++; },
    binding => { binding.application.authorizationId = 'e'.repeat(64); }, binding => { binding.ownerBotId = 'another-bot'; }]) {
    const store = new AppUseObservations(), input = fixture(), ticket = store.issue(input), changed = copy(input.binding);
    change(changed);
    assert.throws(() => store.consume({ authority: input.authority, binding: changed, actionObservationRef: ticket.actionObservationRef }), coded('SCOPE'));
    assert.throws(() => consume(store, input, ticket), coded('REQUIRED'));
  }
  const store = new AppUseObservations(), input = fixture(), ticket = store.issue(input);
  assert.throws(() => store.consume({ authority: input.authority, binding: null, actionObservationRef: ticket.actionObservationRef }), coded('INVALID'));
  assert.throws(() => consume(store, input, ticket), coded('REQUIRED'));
});

test('same PNG still refuses moved windows, changed scale/dimensions and process/window identity digest', () => {
  const changes = [value => { value.scope.bounds.x++; }, value => { value.scope.bounds.y++; },
    value => { value.scope.bounds.width = 500; value.scope.scaleX = value.scope.width / 500; },
    value => { value.scope.width = value.observation.width = 1600; value.scope.scaleX = 4; },
    value => { value.scope.windowIdentityDigest = 'e'.repeat(64); },
    value => { value.scope.imageSha256 = value.observation.imageSha256 = 'f'.repeat(64); }];
  for (const change of changes) {
    const store = new AppUseObservations(), original = fixture(), proof = consume(store, original), current = copy(original);
    change(current);
    assert.throws(() => store.assertMatch(proof, current), coded('STALE'));
  }
});

test('full signed application identity and binding revision remain in scope', () => {
  for (const [key, value] of [['bundleId', 'test.other.app'], ['executablePath', '/test/Other.app/Contents/MacOS/Other'],
    ['authorizationId', 'e'.repeat(64)], ['installationDigest', 'f'.repeat(64)]]) {
    const store = new AppUseObservations(), original = fixture(), proof = consume(store, original), current = copy(original);
    current.binding.application[key] = value;
    assert.throws(() => store.assertMatch(proof, current), coded('SCOPE'));
  }
  const store = new AppUseObservations(), original = fixture(), proof = consume(store, original), current = copy(original);
  current.binding.revision++;
  assert.throws(() => store.assertMatch(proof, current), coded('SCOPE'));
});

test('native sleep-inclusive expiry is strict at 30 seconds and permits a different child session', () => {
  const store = new AppUseObservations(), original = fixture(), proof = consume(store, original);
  for (const elapsed of [0, 1, 29999.999]) {
    const current = copy(original); current.clock.continuousMilliseconds += elapsed; current.clock.sessionId = 'new-child';
    assert.equal(store.assertMatch(proof, current), true);
  }
  for (const change of [value => { value.clock.continuousMilliseconds += 30000; }, value => { value.clock.continuousMilliseconds += 60000; },
    value => { value.clock.continuousMilliseconds--; }, value => { value.clock.bootId = 'new-boot'; }]) {
    const current = copy(original); change(current);
    assert.throws(() => store.assertMatch(proof, current), coded('STALE'));
  }
});

test('validates exact scope, bounds, dimensions, hashes, scales and native clock data', () => {
  const changes = [value => { value.scope.extra = true; }, value => { value.scope.bounds.extra = true; },
    value => { value.scope.schema = 2; }, value => { value.scope.windowIdentityDigest = 'not-a-hash'; },
    value => { value.scope.bounds.x = Infinity; }, value => { value.scope.bounds.width = 0; },
    value => { value.scope.bounds.height = -1; }, value => { value.scope.scaleX = 3; },
    value => { value.scope.scaleY = 0; }, value => { value.observation.width = 1.5; },
    value => { value.scope.width++; }, value => { value.scope.imageSha256 = 'e'.repeat(64); },
    value => { value.observation.imageSha256 = 'C'.repeat(64); }, value => { value.clock.source = 'Date.now'; },
    value => { value.clock.includesSleep = false; }, value => { value.clock.continuousMilliseconds = NaN; },
    value => { value.clock.continuousMilliseconds = -1; }, value => { value.clock.bootId = ''; },
    value => { value.clock.sessionId = ''; }, value => { value.clock.extra = true; },
    value => { value.binding.application.persistable = false; }, value => { value.binding.application.extra = true; }];
  for (const change of changes) {
    const value = fixture(); change(value);
    assert.throws(() => new AppUseObservations().issue(value), coded('INVALID'));
  }
  const value = fixture(); let calls = 0;
  Object.defineProperty(value.scope.bounds, 'x', { enumerable: true, get() { calls++; return 0; } });
  assert.throws(() => new AppUseObservations().issue(value), coded('INVALID'));
  assert.equal(calls, 0);
});

test('one eligible record per binding replaces across runs; eight-per-Bot capacity is not exceeded', () => {
  const store = new AppUseObservations(), inputs = Array.from({ length: 8 }, (_, i) => fixture('binding-' + i));
  const tickets = inputs.map(input => store.issue(input));
  const nextRun = fixture('binding-0', 'parent-b'), replacement = store.issue(nextRun);
  assert.throws(() => consume(store, inputs[0], tickets[0]), coded('REQUIRED'));
  assert.throws(() => store.issue(fixture('binding-8')), coded('CAPACITY'));
  consume(store, nextRun, replacement); // Consumption frees an eligible slot, even though the private proof can still be checked.
  assert.ok(store.issue(fixture('binding-8')).actionObservationRef);
  assert.ok(store.issue(fixture('binding-0', 'parent-a', 'bot-b')).actionObservationRef);
  const later = fixture('binding-after-expiry'); later.clock.continuousMilliseconds += 30000;
  assert.ok(store.issue(later).actionObservationRef);
});

test('replacement and scoped lifecycle clearing revoke pending references and in-flight private proofs', () => {
  const store = new AppUseObservations(), a = fixture(), proof = consume(store, a);
  const next = fixture('binding-a', 'parent-b'), ticket = store.issue(next);
  assert.throws(() => store.assertMatch(proof, a), coded('STALE'));
  const nextProof = consume(store, next, ticket), other = fixture('binding-b', 'parent-b'), otherTicket = store.issue(other);
  store.clear({ botId: 'bot-a', runId: 'parent-b', bindingId: 'binding-a' });
  assert.throws(() => store.assertMatch(nextProof, next), coded('STALE'));
  const otherProof = consume(store, other, otherTicket);
  assert.equal(store.assertMatch(otherProof, other), true);
  const foreign = fixture('binding-c', 'parent-b', 'bot-b'), foreignProof = consume(store, foreign);
  store.clear({ botId: 'bot-a', runId: 'parent-b' });
  assert.throws(() => store.assertMatch(otherProof, other), coded('STALE'));
  assert.equal(store.assertMatch(foreignProof, foreign), true);
  const pending = fixture('binding-pending'), pendingTicket = store.issue(pending);
  store.clear({ botId: 'bot-a' });
  assert.throws(() => consume(store, pending, pendingTicket), coded('REQUIRED'));
});

test('close revokes all pending and consumed evidence and prevents future issuance', () => {
  const store = new AppUseObservations(), input = fixture(), proof = consume(store, input), pending = fixture('binding-b'), ticket = store.issue(pending);
  store.close(); store.close();
  assert.throws(() => store.issue(input), coded('STALE'));
  assert.throws(() => consume(store, pending, ticket), coded('STALE'));
  assert.throws(() => store.assertMatch(proof, input), coded('STALE'));
});
