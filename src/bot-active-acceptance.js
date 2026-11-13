'use strict';

const crypto = require('node:crypto');

/**
 * Pure acceptance policy helpers for later TaskBoard main-process wiring.
 *
 * This module deliberately has no scheduler, IPC surface, fs access, shell
 * execution, model call or repair runner.  The trusted host owns admission,
 * evidence collection and dispatch; these functions only decide whether a
 * frozen, host-verifiable contract is satisfied and whether another bounded
 * repair run may be planned.
 */

const CONTRACT_VERSION = 'openbot.bot-active-acceptance.v1';
const MODES = Object.freeze(['off', 'feedback', 'repair']);
const CHECK_TYPES = Object.freeze(['file-exists', 'file-contains', 'file-sha256', 'output-contains']);
const EVIDENCE_STATES = Object.freeze(['passed', 'unmet', 'unverifiable']);
const OWNER_KIND = 'taskboard';
const OWNER_REF = 'taskboard:owner';
const MAX_REQUIREMENTS = 16;
const MAX_REPAIRS = 2;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

const fail = (code, message) => Object.assign(new Error(message || code), { code });
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const plainObject = value => isObject(value) && Object.getPrototypeOf(value) === Object.prototype;
const validId = value => typeof value === 'string' && ID_RE.test(value);
const validText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const safeNonNegative = value => Number.isSafeInteger(value) && value >= 0;

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (!isObject(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

function sha256Json(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const item of Object.values(value)) deepFreeze(item, seen);
  return Object.freeze(value);
}

/**
 * Return `off`, `feedback` or `repair`.  Missing/legacy settings and unknown
 * values fail closed to `off`; this function never throws.
 */
function normalizeBotAcceptanceMode(value) {
  const raw = typeof value === 'string' ? value
    : plainObject(value) ? (value.acceptanceMode || value.botAcceptanceMode ||
        (plainObject(value.activeAcceptance) ? value.activeAcceptance.mode : undefined))
    : undefined;
  return MODES.includes(raw) ? raw : 'off';
}

function validateIdentity(input, mode) {
  if (!plainObject(input)) throw fail('ACCEPTANCE_IDENTITY_INVALID');
  const required = ['ownerBotId', 'workerBotId', 'originConversationId', 'parentRunId', 'runId',
    'ownerKind', 'ownerRef', 'scopeRef', 'logicalTarget', 'ownerNamespace'];
  for (const key of required) {
    if (!validId(input[key])) throw fail('ACCEPTANCE_IDENTITY_INVALID', '验收身份字段无效：' + key);
  }
  if (input.ownerKind !== OWNER_KIND || input.ownerRef !== OWNER_REF) {
    throw fail('ACCEPTANCE_OWNER_MISMATCH', '只接受原 TaskBoard owner/workspace 身份');
  }
  if (!safeNonNegative(input.attempt) || input.attempt > MAX_REPAIRS) {
    throw fail('ACCEPTANCE_ATTEMPT_INVALID');
  }
  if (mode === 'repair') {
    if (!safeNonNegative(input.authorityRevision)) throw fail('ACCEPTANCE_AUTHORITY_INVALID');
    if (typeof input.budgetPolicyDigest !== 'string' || !SHA256_RE.test(input.budgetPolicyDigest)) {
      throw fail('ACCEPTANCE_BUDGET_INVALID');
    }
  }
  // Freeze only the typed identity fields. Unknown caller metadata cannot
  // broaden owner, worker, workspace, run or authority binding.
  const identity = {};
  for (const key of [...required, 'attempt', 'authorityRevision', 'budgetPolicyDigest']) {
    if (input[key] !== undefined) identity[key] = input[key];
  }
  return deepFreeze(identity);
}

function validateRequirement(input, index, seen) {
  if (!plainObject(input) || !validId(input.id) || seen.has(input.id)) {
    throw fail('ACCEPTANCE_REQUIREMENT_INVALID', '验收标准缺少可信唯一 ID：' + index);
  }
  seen.add(input.id);
  if (!plainObject(input.check) || !CHECK_TYPES.includes(input.check.type)) {
    throw fail('ACCEPTANCE_CHECK_UNAPPROVED', '未批准的验收检查类型：' + index);
  }
  const check = { type: input.check.type };
  if (!validText(input.check.target, 2048)) throw fail('ACCEPTANCE_CHECK_TARGET_INVALID');
  check.target = input.check.target;
  if (['file-contains','output-contains'].includes(input.check.type)) {
    if (!validText(input.check.contains, 8192)) throw fail('ACCEPTANCE_CHECK_EXPECTATION_INVALID');
    check.contains = input.check.contains;
  } else if (input.check.type === 'file-sha256') {
    if (typeof input.check.sha256 !== 'string' || !SHA256_RE.test(input.check.sha256)) {
      throw fail('ACCEPTANCE_CHECK_EXPECTATION_INVALID');
    }
    check.sha256 = input.check.sha256;
  }
  for (const key of Object.keys(input.check)) {
    if (!['type', 'target', 'contains', 'sha256'].includes(key)) throw fail('ACCEPTANCE_CHECK_FIELD_INVALID');
  }
  return deepFreeze({
    id: input.id,
    label: validText(input.label, 300) ? input.label : input.id,
    check
  });
}

function contractPayload(contract) {
  return {
    contractVersion: CONTRACT_VERSION,
    mode: contract.mode,
    identity: contract.identity,
    requirements: contract.requirements,
    maxRepairs: contract.maxRepairs
  };
}

/**
 * Freeze an explicit acceptance contract. `off` never runs and requires no
 * criteria. `feedback`/`repair` require at least one approved, host-verifiable
 * check; prose-only “criteria” are rejected rather than inferred or run.
 */
function freezeAcceptanceContract(input = {}) {
  if (!plainObject(input)) throw fail('ACCEPTANCE_CONTRACT_INVALID');
  const mode = normalizeBotAcceptanceMode(input.mode);
  if (!MODES.includes(mode) || mode === 'off' && input.mode !== 'off') {
    throw fail('ACCEPTANCE_MODE_INVALID');
  }
  const identity = validateIdentity(input.identity, mode);
  const rawRequirements = input.requirements;
  if (mode === 'off') {
    if (rawRequirements !== undefined && (!Array.isArray(rawRequirements) || rawRequirements.length)) {
      throw fail('ACCEPTANCE_OFF_HAS_REQUIREMENTS');
    }
  } else {
    if (!Array.isArray(rawRequirements) || !rawRequirements.length || rawRequirements.length > MAX_REQUIREMENTS) {
      throw fail('ACCEPTANCE_REQUIREMENTS_REQUIRED', '缺少可验证标准时不运行验收');
    }
  }
  const seen = new Set();
  const requirements = mode === 'off' ? [] : rawRequirements.map((item, index) => validateRequirement(item, index, seen));
  const contract = deepFreeze({
    contractVersion: CONTRACT_VERSION,
    mode,
    identity,
    requirements,
    maxRepairs: mode === 'repair' ? MAX_REPAIRS : 0
  });
  return deepFreeze({ ...contract, contractDigest: sha256Json(contractPayload(contract)) });
}

function isCurrentContract(contract) {
  return plainObject(contract) && Object.isFrozen(contract) &&
    contract.contractVersion === CONTRACT_VERSION &&
    typeof contract.contractDigest === 'string' &&
    contract.contractDigest === sha256Json(contractPayload(contract)) &&
    Object.isFrozen(contract.identity) && Object.isFrozen(contract.requirements);
}

function requireCurrentContract(contract, modes = MODES) {
  if (!isCurrentContract(contract) || !modes.includes(contract.mode)) {
    throw fail('ACCEPTANCE_CONTRACT_MISMATCH');
  }
  return contract;
}

function sameBinding(binding, identity) {
  if (!plainObject(binding)) return false;
  return Object.keys(identity).every(key => binding[key] === identity[key]);
}

function settlementBlocker(contract, settlement) {
  if (!plainObject(settlement) || !sameBinding(settlement.binding, contract.identity)) {
    return 'SETTLEMENT_BINDING_MISMATCH';
  }
  if (settlement.settled !== true) return 'RUN_NOT_SETTLED';
  if (!['completed', 'failed', 'canceled', 'unknown'].includes(settlement.terminal)) {
    return 'RUN_SETTLEMENT_UNKNOWN';
  }
  if (settlement.approvalPending !== false) return 'RUN_APPROVAL_PENDING';
  if (settlement.expired === true || settlement.timedOut === true) return 'RUN_EXPIRED_OR_TIMEOUT';
  if (settlement.environmentError === true) return 'RUN_ENVIRONMENT_ERROR';
  if (settlement.terminal === 'unknown' || settlement.terminal === 'canceled') return 'RUN_RESULT_NOT_USABLE';
  return null;
}

function evidenceResults(evidence) {
  if (Array.isArray(evidence.results)) {
    return evidence.results.filter(plainObject).map(item => ({ ...item, criterionId: item.criterionId || item.id }));
  }
  if (plainObject(evidence.checks)) {
    return Object.entries(evidence.checks).filter(([, item]) => plainObject(item))
      .map(([criterionId, item]) => ({ ...item, criterionId }));
  }
  return [];
}

function evidenceResult(contract, requirement, raw) {
  if (!raw || raw.criterionId !== requirement.id || raw.checkType !== requirement.check.type) {
    return typedUnknown(requirement, 'EVIDENCE_MISSING_OR_MISMATCHED');
  }
  if (!EVIDENCE_STATES.includes(raw.status)) return typedUnknown(requirement, 'EVIDENCE_STATE_INVALID');
  if (raw.status === 'unverifiable') {
    return typedUnknown(requirement, validText(raw.reasonCode, 100) ? raw.reasonCode : 'HOST_UNVERIFIABLE', raw.reason);
  }
  const observed = plainObject(raw.observed) ? raw.observed : null;
  if (!observed) return typedUnknown(requirement, 'EVIDENCE_OBSERVATION_MISSING');
  let consistent;
  if (requirement.check.type === 'file-exists') {
    consistent = typeof observed.exists === 'boolean' && observed.exists === (raw.status === 'passed');
  } else if (['file-contains','output-contains'].includes(requirement.check.type)) {
    consistent = typeof observed.matched === 'boolean' && observed.matched === (raw.status === 'passed');
  } else {
    consistent = typeof observed.sha256 === 'string' && SHA256_RE.test(observed.sha256) &&
      (observed.sha256 === requirement.check.sha256) === (raw.status === 'passed');
  }
  if (!consistent) return typedUnknown(requirement, 'EVIDENCE_INCONSISTENT');
  if (raw.status === 'unmet' && (!validText(raw.reasonCode, 100) || !validText(raw.reason, 1000))) {
    return typedUnknown(requirement, 'UNMET_FEEDBACK_INCOMPLETE');
  }
  return deepFreeze({
    id: requirement.id,
    label: requirement.label,
    checkType: requirement.check.type,
    status: raw.status,
    reasonCode: raw.status === 'unmet' ? raw.reasonCode : null,
    reason: raw.status === 'unmet' ? raw.reason : null,
    observed
  });
}

function typedUnknown(requirement, reasonCode, reason) {
  return deepFreeze({
    id: requirement.id,
    label: requirement.label,
    checkType: requirement.check.type,
    status: 'unverifiable',
    reasonCode,
    reason: validText(reason, 1000) ? reason : '宿主无法验证该标准；不按未通过处理。',
    observed: null
  });
}

/**
 * Evaluate trusted host evidence against a frozen contract.
 *
 * Returns `passed`, `unmet` or `unverifiable`; missing evidence and host
 * environment/unknown results are always `unverifiable`, never `unmet`.
 * `mode: off` returns `not-run` without consulting evidence.
 */
function evaluateAcceptance(input = {}) {
  const contract = requireCurrentContract(input.contract, ['off', 'feedback', 'repair']);
  if (contract.mode === 'off') {
    return deepFreeze({ status: 'not-run', code: 'ACCEPTANCE_OFF', feedback: [] });
  }
  const blocker = settlementBlocker(contract, input.settlement);
  const identity = contract.identity;
  const base = {
    contractVersion: contract.contractVersion,
    contractDigest: contract.contractDigest,
    mode: contract.mode,
    identity,
    settled: blocker ? false : true,
    settlementTerminal: blocker ? null : input.settlement.terminal
  };
  if (blocker) {
    return deepFreeze({ ...base, status: 'unverifiable', code: blocker, criteria: [],
      passedCriteria: [], unmetCriteria: [], unverifiableCriteria: [], feedback: [] });
  }

  const evidence = input.evidence;
  const evidenceReady = plainObject(evidence) && evidence.provenance === 'trusted-host' &&
    evidence.contractVersion === contract.contractVersion &&
    evidence.contractDigest === contract.contractDigest &&
    sameBinding(evidence.binding, identity);
  const all = evidenceReady ? evidenceResults(evidence) : [];
  const byId = new Map();
  for (const item of all) byId.set(item.criterionId, byId.has(item.criterionId) ? null : item);
  const criteria = contract.requirements.map(requirement => evidenceReady
    ? evidenceResult(contract, requirement, byId.get(requirement.id))
    : typedUnknown(requirement, 'EVIDENCE_BINDING_MISMATCH'));
  const passed = criteria.filter(item => item.status === 'passed');
  const unmet = criteria.filter(item => item.status === 'unmet');
  const unverifiable = criteria.filter(item => item.status === 'unverifiable');
  let status = unverifiable.length ? 'unverifiable' : unmet.length ? 'unmet' : 'passed';
  let code = null;
  if (status === 'passed' && input.settlement.terminal === 'failed') {
    status = 'unverifiable';
    code = 'RUN_SETTLEMENT_FAILED';
  } else if (status === 'unverifiable' && !unmet.length) {
    code = unverifiable[0].reasonCode;
  } else if (status === 'unmet') {
    code = 'HOST_CRITERIA_UNMET';
  }
  const feedback = unmet.map(item => deepFreeze({
    criterionId: item.id,
    label: item.label,
    checkType: item.checkType,
    reasonCode: item.reasonCode,
    reason: item.reason
  }));
  return deepFreeze({
    ...base,
    status,
    code,
    criteria,
    passedCriteria: passed.map(item => item.id),
    unmetCriteria: unmet.map(item => item.id),
    unverifiableCriteria: unverifiable.map(item => item.id),
    feedback
  });
}

function sameScopeIdentity(left, right) {
  const keys = ['ownerBotId', 'workerBotId', 'originConversationId', 'parentRunId',
    'ownerKind', 'ownerRef', 'scopeRef', 'logicalTarget', 'ownerNamespace'];
  return plainObject(left) && plainObject(right) && keys.every(key => left[key] === right[key]);
}

function repairBlocker(contract, verdict, current, previous) {
  if (contract.mode !== 'repair') return 'REPAIR_MODE_DISABLED';
  if (verdict?.contractDigest !== contract.contractDigest || verdict?.settled !== true ||
      verdict?.status !== 'unmet' || !Array.isArray(verdict.unmetCriteria) || !verdict.unmetCriteria.length) {
    return 'REPAIR_NOT_INDICATED';
  }
  const known = new Set(contract.requirements.map(item => item.id));
  if (!verdict.unmetCriteria.every(id => known.has(id)) || (verdict.unverifiableCriteria?.length || 0) > 0) {
    return 'UNKNOWN_RESULT_CANNOT_REPLAY';
  }
  if (!sameBinding(current?.identity, contract.identity) || current.settled !== true ||
      !['completed', 'failed'].includes(current.terminal)) return 'CURRENT_RUN_NOT_SETTLED';
  if (!sameScopeIdentity(previous?.identity, contract.identity) ||
      !safeNonNegative(previous.attempt) || !safeNonNegative(previous.repairsUsed) ||
      previous.attempt !== previous.repairsUsed || previous.attempt !== contract.identity.attempt) return 'PREVIOUS_RUN_IDENTITY_MISMATCH';
  if (previous.repairsUsed >= MAX_REPAIRS) return 'REPAIR_LIMIT_REACHED';
  if (previous.result !== 'unmet') return 'PREVIOUS_RESULT_UNKNOWN';
  for (const source of [current, previous]) {
    if (source.canceled !== false || source.approvalPending !== false || source.expired !== false ||
        source.timedOut !== false || source.unknown !== false || source.progressed !== false) {
      return 'REPAIR_STATE_BLOCKED';
    }
  }
  if (current.authorityAllowed !== true || !safeNonNegative(current.authorityRevision) ||
      current.authorityRevision !== previous.authorityRevision ||
      (contract.identity.authorityRevision !== undefined &&
        current.authorityRevision !== contract.identity.authorityRevision)) {
    return 'REPAIR_AUTHORITY_CHANGED';
  }
  if (current.budgetAllowed !== true || current.budgetPolicyDigest !== contract.identity.budgetPolicyDigest ||
      current.budgetPolicyDigest !== previous.budgetPolicyDigest) {
    return 'REPAIR_BUDGET_UNCONFIRMED';
  }
  if (current.workerBotId !== contract.identity.workerBotId ||
      previous.workerBotId !== contract.identity.workerBotId) {
    return 'REPAIR_WORKER_IDENTITY_MISMATCH';
  }
  return null;
}

/**
 * Plan, but do not create, one bounded repair run.
 *
 * The host must allocate the new `runId`, admit it through its existing
 * TaskBoard owner, then freeze/evaluate a next-attempt contract with the same
 * identity scope. A plan contains only criteria whose trusted evidence was
 * `unmet`; passed and unverifiable items are never replayed.
 */
function planAcceptanceRepair(input = {}) {
  const contract = requireCurrentContract(input.contract);
  const blocked = repairBlocker(contract, input.verdict, input.current, input.previous);
  if (blocked) return deepFreeze({ allowed: false, code: blocked, repair: null });
  const ids = [...new Set(input.verdict.unmetCriteria)];
  const requirements = contract.requirements.filter(item => ids.includes(item.id));
  const previousAttempt = input.previous.repairsUsed;
  return deepFreeze({
    allowed: true,
    code: null,
    repair: {
      contractVersion: contract.contractVersion,
      previousContractDigest: contract.contractDigest,
      ownerKind: contract.identity.ownerKind,
      ownerRef: contract.identity.ownerRef,
      ownerBotId: contract.identity.ownerBotId,
      workerBotId: contract.identity.workerBotId,
      originConversationId: contract.identity.originConversationId,
      parentRunId: contract.identity.parentRunId,
      attempt: previousAttempt + 1,
      criterionIds: ids,
      requirements,
      authorityRevision: input.current.authorityRevision,
      budgetPolicyDigest: input.current.budgetPolicyDigest,
      maxRepairs: MAX_REPAIRS
    }
  });
}

module.exports = {
  CONTRACT_VERSION,
  MODES,
  CHECK_TYPES,
  EVIDENCE_STATES,
  MAX_REPAIRS,
  normalizeBotAcceptanceMode,
  freezeAcceptanceContract,
  evaluateAcceptance,
  planAcceptanceRepair
};
