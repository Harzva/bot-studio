'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { ROUTER_VERSION, digest } = require('../src/bot-service-contract');
const {
  VERSION,
  ACTION,
  READ_NAMESPACE,
  commandDigest,
  signCapability,
  verifyCapability,
  scopeRef,
  taskKey,
} = require('../src/delegation-capability');

const ids = {
  accountId: 'acct_01',
  vaultId: 'vault_01',
  sourceDeviceId: 'device_source',
  sourceOwnerId: 'owner_source',
  sourceEpoch: 'epoch_01',
  targetDeviceId: 'device_target',
  targetBotId: 'readonly_bot',
  targetRevision: 3,
  parentRunId: 'run_parent_01',
  requestId: '11111111-1111-4111-8111-111111111111',
  correlationId: 'corr_01',
  policyRevision: 7,
};

function command() {
  return {
    schemaVersion: 1,
    routerVersion: ROUTER_VERSION,
    entrypoint: 'taskboard',
    requestId: ids.requestId,
    idempotencyKey: ids.requestId,
    scopeRef: scopeRef(ids),
    logicalTarget: 'bot:' + ids.targetBotId,
    ownerNamespace: READ_NAMESPACE,
    caller: {
      actorRef: ids.sourceOwnerId,
      authorityRef: 'key_source_01',
      scopeRef: scopeRef(ids),
    },
    command: {
      kind: 'submit',
      planHash: 'a'.repeat(64),
      intent: { action: ACTION },
    },
  };
}

function capability(input = {}) {
  const base = {
    version: VERSION,
    accountId: ids.accountId,
    vaultId: ids.vaultId,
    sourceDeviceId: ids.sourceDeviceId,
    sourceOwnerId: ids.sourceOwnerId,
    sourceEpoch: ids.sourceEpoch,
    targetDeviceId: ids.targetDeviceId,
    targetBotId: ids.targetBotId,
    targetRevision: ids.targetRevision,
    parentRunId: ids.parentRunId,
    requestId: ids.requestId,
    correlationId: ids.correlationId,
    chain: [{ deviceId: ids.sourceDeviceId, botId: 'source_bot', runId: ids.parentRunId }],
    hop: 2,
    action: ACTION,
    requestDigest: commandDigest(command()),
    policyRevision: ids.policyRevision,
    budget: 1,
    issuedAt: 1000,
    deadlineAt: 5000,
    keyId: 'key_source_01',
  };
  return { ...base, ...input };
}

test('signs and verifies a parameter-free delegated read capability', () => {
  const keys = crypto.generateKeyPairSync('ed25519');
  const wire = signCapability(capability(), command(), keys.privateKey);
  assert.equal(verifyCapability(wire, keys.publicKey).targetBotId, ids.targetBotId);
  assert.equal(taskKey(capability()), taskKey(capability()));
});

test('rejects changed target, request digest, or parent chain', () => {
  const keys = crypto.generateKeyPairSync('ed25519');
  const wire = signCapability(capability(), command(), keys.privateKey);

  assert.throws(() => verifyCapability({
    ...wire,
    capability: { ...wire.capability, targetBotId: 'other_bot' },
  }, keys.publicKey), error => ['DELEGATION_SIGNATURE_INVALID', 'DELEGATION_REQUEST_MISMATCH', 'DELEGATION_CAPABILITY_INVALID'].includes(error.code));

  assert.throws(() => verifyCapability({
    ...wire,
    capability: { ...wire.capability, requestDigest: digest('changed') },
  }, keys.publicKey), error => error.code === 'DELEGATION_SIGNATURE_INVALID');

  assert.throws(() => verifyCapability({
    ...wire,
    command: { ...wire.command, logicalTarget: 'bot:other_bot' },
  }, keys.publicKey), error => error.code === 'DELEGATION_REQUEST_MISMATCH');

  assert.throws(() => verifyCapability({
    ...wire,
    capability: {
      ...wire.capability,
      chain: [{ deviceId: ids.sourceDeviceId, botId: 'source_bot', runId: 'other_run' }],
    },
  }, keys.publicKey), error => error.code === 'DELEGATION_CAPABILITY_INVALID');
});

test('enforces runtime expiry/not-yet-valid, wrong key, unsupported version, narrowing, and secret-free summary', () => {
  const {
    verifyCapability: verify,
    narrowDelegatedReadCapability,
    evidenceSummary,
    buildDelegatedReadCommand,
  } = require('../src/delegation-capability');
  const keys = crypto.generateKeyPairSync('ed25519');
  const otherKeys = crypto.generateKeyPairSync('ed25519');
  const baseCap = capability({ budget: 2, issuedAt: 1000, deadlineAt: 20_000 });
  const baseCmd = command();
  const wire = signCapability(baseCap, baseCmd, keys.privateKey);

  // Wrong public key
  assert.throws(() => verify(wire, otherKeys.publicKey), error => error.code === 'DELEGATION_SIGNATURE_INVALID');
  // Unsupported version
  assert.throws(() => verify({
    ...wire,
    capability: { ...wire.capability, version: 'openbot.delegated-read.v0' },
  }, keys.publicKey), error => error.code === 'DELEGATION_VERSION_UNSUPPORTED');
  // Simulated past / future now checks
  assert.throws(() => verify(wire, keys.publicKey, { now: wire.capability.issuedAt - 1 }),
    error => error.code === 'DELEGATION_NOT_YET_VALID');
  assert.throws(() => verify(wire, keys.publicKey, { now: wire.capability.deadlineAt }),
    error => error.code === 'DELEGATION_EXPIRED');

  // Narrowing child capability succeeds with intersected deadline & remaining budget
  const childWire = narrowDelegatedReadCapability(wire, {
    targetDeviceId: 'device_c',
    targetBotId: 'bot_c',
    parentRunId: 'run_target_b',
    requestId: '550e8400-e29b-41d4-a716-446655440099',
    deadlineAt: wire.capability.deadlineAt + 60_000,
    budget: 1,
  }, keys.privateKey, { parentPublicKey: keys.publicKey, parentCallsUsed: 1, now: wire.capability.issuedAt + 100 });
  assert.equal(childWire.capability.hop, 3);
  assert.equal(childWire.capability.deadlineAt, wire.capability.deadlineAt);
  assert.equal(childWire.capability.budget, 1);

  // Widening action/scope/budget or loop is rejected
  assert.throws(() => narrowDelegatedReadCapability(wire, {
    action: 'execution.write',
    targetDeviceId: 'device_c',
    targetBotId: 'bot_c',
    parentRunId: 'run_target_b',
    requestId: '550e8400-e29b-41d4-a716-446655440098',
  }, keys.privateKey, { now: wire.capability.issuedAt + 100 }), error => error.code === 'DELEGATION_ACTION_WIDENING_DENIED');

  assert.throws(() => narrowDelegatedReadCapability(wire, {
    targetDeviceId: 'device_c',
    targetBotId: 'bot_c',
    parentRunId: 'run_target_b',
    requestId: '550e8400-e29b-41d4-a716-446655440097',
    budget: 2,
  }, keys.privateKey, { parentCallsUsed: 1, now: wire.capability.issuedAt + 100 }), error => error.code === 'DELEGATION_BUDGET_EXCEEDED');

  assert.throws(() => narrowDelegatedReadCapability(wire, {
    targetDeviceId: ids.sourceDeviceId,
    targetBotId: 'source_bot',
    parentRunId: 'run_target_b',
    requestId: '550e8400-e29b-41d4-a716-446655440096',
  }, keys.privateKey, { parentCallsUsed: 1, now: wire.capability.issuedAt + 100 }), error => error.code === 'DELEGATION_LOOP');

  const summary = evidenceSummary(wire.capability);
  assert.equal(summary.signature, undefined);
  assert.equal(summary.token, undefined);
  assert.equal(buildDelegatedReadCommand(wire.capability).command.kind, 'submit');
});

test('rejects expired, expanded, and replay-shaped capabilities', () => {
  const keys = crypto.generateKeyPairSync('ed25519');
  assert.throws(() => signCapability(capability({ deadlineAt: 1000 }), command(), keys.privateKey));
  assert.throws(() => signCapability(capability({ deadlineAt: 70_001 }), command(), keys.privateKey));
  assert.throws(() => signCapability(capability({ hop: 1 }), command(), keys.privateKey));
  assert.throws(() => signCapability(capability({ budget: 0 }), command(), keys.privateKey));
  assert.throws(() => signCapability(capability({
    chain: [
      { deviceId: ids.sourceDeviceId, botId: 'source_bot', runId: ids.parentRunId },
      { deviceId: ids.sourceDeviceId, botId: 'source_bot', runId: ids.parentRunId },
    ],
    hop: 3,
  }), command(), keys.privateKey));
});
