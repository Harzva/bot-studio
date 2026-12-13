'use strict';

const crypto = require('node:crypto');
const { ROUTER_VERSION, assertCommandEnvelope, canonicalJson, digest } = require('./bot-service-contract');
const { assertCanDelegate, MAX_DELEGATION_DEPTH } = require('./delegation-guard');
const { validBotId } = require('./persistence');

const VERSION = 'openbot.delegated-read.v1';
const ACTION = 'execution.describe';
const READ_NAMESPACE = 'taskboard-delegated-read';
const SOURCE_NAMESPACE = 'taskboard-delegation-source';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_LIFETIME_MS = 60_000;

function denied(code = 'DELEGATION_CAPABILITY_INVALID') {
  return Object.assign(new Error(code), { code });
}

function hasShape(value, fields) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function id(value) {
  return typeof value === 'string' && ID.test(value);
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateCapability(value) {
  if (value?.version !== VERSION) throw denied('DELEGATION_VERSION_UNSUPPORTED');
  const fields = ['version', 'accountId', 'vaultId', 'sourceDeviceId', 'sourceOwnerId', 'sourceEpoch',
    'targetDeviceId', 'targetBotId', 'targetRevision', 'parentRunId', 'requestId', 'correlationId', 'chain',
    'hop', 'action', 'requestDigest', 'policyRevision', 'budget', 'issuedAt', 'deadlineAt', 'keyId'];
  if (!hasShape(value, fields) ||
      !['accountId', 'vaultId', 'sourceDeviceId', 'sourceOwnerId', 'sourceEpoch', 'targetDeviceId',
        'parentRunId', 'correlationId', 'keyId'].every(field => id(value[field])) ||
      !validBotId(value.targetBotId) || !UUID_V4.test(value.requestId) || value.action !== ACTION ||
      !HASH.test(value.requestDigest) || !['targetRevision', 'policyRevision', 'budget', 'issuedAt', 'deadlineAt'].every(field => integer(value[field])) ||
      value.budget < 1 || value.deadlineAt <= value.issuedAt || value.deadlineAt - value.issuedAt > MAX_LIFETIME_MS ||
      !Array.isArray(value.chain) || value.chain.length < 1 || value.chain.length >= MAX_DELEGATION_DEPTH ||
      value.hop !== value.chain.length + 1) throw denied();
  if (value.chain.some(node => !hasShape(node, ['deviceId', 'botId', 'runId']) ||
      !id(node.deviceId) || !id(node.runId) || !validBotId(node.botId))) throw denied();
  const last = value.chain.at(-1);
  if (last.deviceId !== value.sourceDeviceId || last.runId !== value.parentRunId) throw denied();
  const nodes = value.chain.map(node => ({ kind: 'bot', id: node.deviceId + '/' + node.botId }));
  if (new Set(nodes.map(node => node.id)).size !== nodes.length) throw denied('DELEGATION_LOOP');
  assertCanDelegate({ chain: nodes, targetNode: { kind: 'bot', id: value.targetDeviceId + '/' + value.targetBotId } });
}

function commandDigest(command) {
  // Validate before canonicalizing. The pilot accepts a parameter-free,
  // fixed read only. Existing text/submit intents still use the old routes.
  if (!hasShape(command, ['schemaVersion', 'routerVersion', 'entrypoint', 'requestId', 'idempotencyKey',
    'scopeRef', 'logicalTarget', 'ownerNamespace', 'caller', 'command'])) throw denied();
  assertCommandEnvelope(command);
  if (!hasShape(command.caller, ['actorRef', 'authorityRef', 'scopeRef']) ||
      !hasShape(command.command, ['kind', 'planHash', 'intent']) ||
      !hasShape(command.command.intent, ['action']) || command.command.intent.action !== ACTION ||
      command.command.kind !== 'submit' || command.ownerNamespace !== READ_NAMESPACE ||
      command.entrypoint !== 'taskboard' || command.idempotencyKey !== command.requestId) throw denied();
  return digest({ protocol: VERSION, command });
}

function validateBoundCommand(payload, command) {
  if (payload.requestId !== command.requestId ||
      command.scopeRef !== scopeRef(payload) || command.logicalTarget !== 'bot:' + payload.targetBotId ||
      command.caller.actorRef !== payload.sourceOwnerId || command.caller.authorityRef !== payload.keyId ||
      payload.requestDigest !== commandDigest(command)) throw denied('DELEGATION_REQUEST_MISMATCH');
}

function signCapability(payload, command, privateKey) {
  validateCapability(payload);
  validateBoundCommand(payload, command);
  if (privateKey?.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw denied();
  const encoded = Buffer.from(canonicalJson(payload));
  return { command, capability: payload, signature: crypto.sign(null, encoded, privateKey).toString('base64url') };
}

function verifyCapability(wire, publicKey, options = {}) {
  if (!hasShape(wire, ['command', 'capability', 'signature']) ||
      typeof wire.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(wire.signature) ||
      publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw denied();
  const { capability, command } = wire;
  validateCapability(capability);
  const signature = Buffer.from(wire.signature, 'base64url');
  if (signature.toString('base64url') !== wire.signature ||
      !crypto.verify(null, Buffer.from(canonicalJson(capability)), publicKey, signature)) {
    throw denied('DELEGATION_SIGNATURE_INVALID');
  }
  validateBoundCommand(capability, command);
  if (Number.isSafeInteger(options?.now)) {
    if (capability.issuedAt > options.now) throw denied('DELEGATION_NOT_YET_VALID');
    if (capability.deadlineAt <= options.now) throw denied('DELEGATION_EXPIRED');
  }
  return capability;
}

function scopeRef(value) {
  return 'local:delegation:' + digest([value.accountId, value.vaultId]);
}

function taskKey(value) {
  return digest([VERSION, value.accountId, value.vaultId, value.sourceDeviceId,
    value.sourceOwnerId, value.parentRunId, value.requestId]);
}

function capabilityDigest(capability) {
  return digest({ version: VERSION, capability });
}

function semanticRequestDigest(value) {
  if (!value || typeof value !== 'object') throw denied('DELEGATION_CAPABILITY_INVALID');
  return digest({
    version: VERSION,
    action: ACTION,
    commandKind: 'submit',
    ownerNamespace: READ_NAMESPACE,
    entrypoint: 'taskboard',
    accountId: value.accountId || '',
    vaultId: value.vaultId || '',
    targetDeviceId: value.targetDeviceId || '',
    targetBotId: value.targetBotId || '',
    targetRevision: Number.isSafeInteger(value.targetRevision) ? value.targetRevision : 0,
    policyRevision: Number.isSafeInteger(value.policyRevision) ? value.policyRevision : 0,
  });
}

function buildDelegatedReadCommand(payload, planHash = 'a'.repeat(64)) {
  const safeScope = scopeRef(payload);
  return {
    schemaVersion: 1,
    routerVersion: ROUTER_VERSION,
    entrypoint: 'taskboard',
    requestId: payload.requestId,
    idempotencyKey: payload.requestId,
    scopeRef: safeScope,
    logicalTarget: 'bot:' + payload.targetBotId,
    ownerNamespace: READ_NAMESPACE,
    caller: {
      actorRef: payload.sourceOwnerId,
      authorityRef: payload.keyId,
      scopeRef: safeScope,
    },
    command: {
      kind: 'submit',
      planHash,
      intent: { action: ACTION },
    },
  };
}

function evidenceSummary(capability) {
  validateCapability(capability);
  return {
    version: capability.version,
    action: capability.action,
    accountId: capability.accountId,
    vaultId: capability.vaultId,
    sourceDeviceId: capability.sourceDeviceId,
    sourceOwnerId: capability.sourceOwnerId,
    sourceEpoch: capability.sourceEpoch,
    targetDeviceId: capability.targetDeviceId,
    targetBotId: capability.targetBotId,
    targetRevision: capability.targetRevision,
    parentRunId: capability.parentRunId,
    requestId: capability.requestId,
    correlationId: capability.correlationId,
    requestDigest: capability.requestDigest,
    policyRevision: capability.policyRevision,
    keyId: capability.keyId,
    chainLength: capability.chain.length,
    hop: capability.hop,
    issuedAt: capability.issuedAt,
    deadlineAt: capability.deadlineAt,
    budget: capability.budget,
    scopeRef: scopeRef(capability),
    taskKey: taskKey(capability),
    capabilityDigest: capabilityDigest(capability),
  };
}

function narrowDelegatedReadCapability(parentWire, childSpec, privateKey, options = {}) {
  if (!parentWire || typeof parentWire !== 'object' || !childSpec || typeof childSpec !== 'object') {
    throw denied('DELEGATION_CAPABILITY_INVALID');
  }
  const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
  const parent = options.parentPublicKey
    ? verifyCapability(parentWire, options.parentPublicKey, { now })
    : parentWire.capability;
  if (!options.parentPublicKey) {
    validateCapability(parent);
    validateBoundCommand(parent, parentWire.command);
    if (Number.isSafeInteger(options.now) && parent.deadlineAt <= options.now) throw denied('DELEGATION_EXPIRED');
  }
  if (childSpec.action !== undefined && childSpec.action !== ACTION) {
    throw denied('DELEGATION_ACTION_WIDENING_DENIED');
  }
  if ((childSpec.accountId && childSpec.accountId !== parent.accountId) ||
      (childSpec.vaultId && childSpec.vaultId !== parent.vaultId)) {
    throw denied('DELEGATION_SCOPE_WIDENING_DENIED');
  }
  const chainEntry = {
    deviceId: parent.targetDeviceId,
    botId: parent.targetBotId,
    runId: childSpec.parentRunId,
  };
  const nextChain = [...parent.chain, chainEntry];
  const nextHop = nextChain.length + 1;
  if (nextChain.length >= MAX_DELEGATION_DEPTH) {
    throw denied('DELEGATION_DEPTH_EXCEEDED');
  }
  const seenNodes = new Set(
    [
      { deviceId: parent.sourceDeviceId, botId: parent.chain?.[0]?.botId || parent.sourceOwnerId },
      ...parent.chain,
      chainEntry,
    ].map(item => `${item.deviceId}/${item.botId}`)
  );
  if (seenNodes.has(`${childSpec.targetDeviceId}/${childSpec.targetBotId}`)) {
    throw denied('DELEGATION_LOOP');
  }

  const issuedAt = Number.isSafeInteger(childSpec.issuedAt) ? Math.max(childSpec.issuedAt, parent.issuedAt) : Math.max(now, parent.issuedAt);
  const rawDeadline = Number.isSafeInteger(childSpec.deadlineAt) ? childSpec.deadlineAt : parent.deadlineAt;
  const deadlineAt = Math.min(parent.deadlineAt, rawDeadline, issuedAt + MAX_LIFETIME_MS);
  if (deadlineAt <= issuedAt || (Number.isSafeInteger(options.now) && deadlineAt <= options.now)) {
    throw denied('DELEGATION_EXPIRED');
  }

  const parentUsed = Number.isSafeInteger(options.parentCallsUsed) ? options.parentCallsUsed : 1;
  const remainingBudget = parent.budget - Math.max(0, parentUsed);
  const requestedBudget = childSpec.budget ?? remainingBudget;
  if (!Number.isSafeInteger(requestedBudget) || requestedBudget < 1 || requestedBudget > remainingBudget) {
    throw denied('DELEGATION_BUDGET_EXCEEDED');
  }

  const basePayload = {
    version: VERSION,
    accountId: parent.accountId,
    vaultId: parent.vaultId,
    sourceDeviceId: parent.targetDeviceId,
    sourceOwnerId: childSpec.sourceOwnerId || parent.sourceOwnerId,
    sourceEpoch: childSpec.sourceEpoch || parent.sourceEpoch,
    targetDeviceId: childSpec.targetDeviceId,
    targetBotId: childSpec.targetBotId,
    targetRevision: Number.isSafeInteger(childSpec.targetRevision) ? childSpec.targetRevision : 1,
    parentRunId: childSpec.parentRunId,
    requestId: childSpec.requestId,
    correlationId: childSpec.correlationId || parent.correlationId,
    chain: nextChain,
    hop: nextHop,
    action: ACTION,
    requestDigest: '',
    policyRevision: Number.isSafeInteger(childSpec.policyRevision) ? childSpec.policyRevision : parent.policyRevision,
    budget: requestedBudget,
    issuedAt,
    deadlineAt,
    keyId: childSpec.keyId || parent.keyId,
  };
  const nextCommand = childSpec.command || buildDelegatedReadCommand(basePayload, childSpec.planHash);
  const payload = {
    ...basePayload,
    requestDigest: commandDigest(nextCommand),
  };
  return signCapability(payload, nextCommand, privateKey);
}

module.exports = { VERSION, ACTION, READ_NAMESPACE, SOURCE_NAMESPACE, MAX_LIFETIME_MS, UUID_V4,
  denied, hasShape, id, integer, commandDigest, signCapability, verifyCapability, scopeRef, taskKey,
  capabilityDigest, semanticRequestDigest, buildDelegatedReadCommand, evidenceSummary, narrowDelegatedReadCapability };
