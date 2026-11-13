'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const acceptance = require('../src/bot-active-acceptance');

const budgetDigest = crypto.createHash('sha256').update('TASKBOARD_TEST_BUDGET').digest('hex');

function identity(overrides = {}) {
  return {
    ownerBotId: 'owner-bot',
    workerBotId: 'worker-bot',
    originConversationId: 'conversation-1',
    parentRunId: 'parent-run-1',
    runId: 'run-0',
    attempt: 0,
    ownerKind: 'taskboard',
    ownerRef: 'taskboard:owner',
    scopeRef: 'personal:test',
    logicalTarget: 'bot:worker-bot',
    ownerNamespace: 'taskboard:active-acceptance',
    authorityRevision: 7,
    budgetPolicyDigest: budgetDigest,
    ...overrides
  };
}

function requirements() {
  return [
    {
      id: 'artifact-exists',
      label: '产物已落盘',
      check: { type: 'file-exists', target: 'workspace/result.txt' }
    },
    {
      id: 'artifact-hash',
      label: '产物摘要一致',
      check: { type: 'file-sha256', target: 'workspace/result.txt', sha256: 'a'.repeat(64) }
    }
  ];
}

function contract(mode = 'repair', overrides = {}) {
  return acceptance.freezeAcceptanceContract({
    mode,
    identity: identity(overrides.identityOverrides),
    requirements: requirements(),
    ...overrides.contract
  });
}

function settlement(overrides = {}) {
  return {
    binding: identity(overrides.identityOverrides),
    settled: true,
    terminal: 'completed',
    approvalPending: false,
    expired: false,
    timedOut: false,
    environmentError: false,
    ...overrides.rest
  };
}

function evidence(resultOverrides = [], bindingOverrides = {}) {
  return {
    provenance: 'trusted-host',
    contractVersion: acceptance.CONTRACT_VERSION,
    contractDigest: contract().contractDigest,
    binding: identity(bindingOverrides),
    results: [
      {
        criterionId: 'artifact-exists',
        checkType: 'file-exists',
        status: 'passed',
        observed: { exists: true }
      },
      {
        criterionId: 'artifact-hash',
        checkType: 'file-sha256',
        status: 'passed',
        observed: { sha256: 'a'.repeat(64) }
      },
    ].map(row => resultOverrides.find(item => item.criterionId === row.criterionId) || row)
  };
}

test('normalizes modes and fails closed for legacy or unknown settings', () => {
  assert.equal(acceptance.normalizeBotAcceptanceMode(undefined), 'off');
  assert.equal(acceptance.normalizeBotAcceptanceMode({}), 'off');
  assert.equal(acceptance.normalizeBotAcceptanceMode('feedback'), 'feedback');
  assert.equal(acceptance.normalizeBotAcceptanceMode('repair'), 'repair');
  assert.equal(acceptance.normalizeBotAcceptanceMode('always-pass'), 'off');
  assert.equal(acceptance.normalizeBotAcceptanceMode({ activeAcceptance: { mode: 'feedback' } }), 'feedback');
});

test('freezes an immutable TaskBoard-bound contract without exposing scheduler duties', () => {
  const value = contract('feedback');
  assert.equal(value.mode, 'feedback');
  assert.equal(value.contractVersion, acceptance.CONTRACT_VERSION);
  assert.equal(value.maxRepairs, 0);
  assert.equal(value.identity.ownerKind, 'taskboard');
  assert.equal(value.identity.ownerRef, 'taskboard:owner');
  assert.match(value.contractDigest, /^[a-f0-9]{64}$/);
  assert.equal(Object.isFrozen(value), true);
  assert.equal(Object.isFrozen(value.identity), true);
  assert.equal(Object.isFrozen(value.requirements), true);
  const off = acceptance.freezeAcceptanceContract({
    mode: 'off', identity: identity({ attempt: 0 }), requirements: []
  });
  assert.equal(off.mode, 'off');
  assert.deepEqual(off.requirements, []);
  assert.equal(off.maxRepairs, 0);
});

test('freezing rejects missing standards, model-only prose, duplicate IDs and foreign owners', () => {
  assert.throws(() => acceptance.freezeAcceptanceContract({
    mode: 'feedback', identity: identity(), requirements: []
  }), { code: 'ACCEPTANCE_REQUIREMENTS_REQUIRED' });
  assert.throws(() => acceptance.freezeAcceptanceContract({
    mode: 'feedback', identity: identity(), requirements: [{ id: 'looks-good', label: '看起来不错' }]
  }), { code: 'ACCEPTANCE_CHECK_UNAPPROVED' });
  assert.throws(() => acceptance.freezeAcceptanceContract({
    mode: 'feedback',
    identity: identity(),
    requirements: [
      { id: 'same', check: { type: 'file-exists', target: 'a' } },
      { id: 'same', check: { type: 'file-exists', target: 'b' } }
    ]
  }), { code: 'ACCEPTANCE_REQUIREMENT_INVALID' });
  assert.throws(() => acceptance.freezeAcceptanceContract({
    mode: 'feedback', identity: identity({ ownerRef: 'new-owner' }), requirements: requirements()
  }), { code: 'ACCEPTANCE_OWNER_MISMATCH' });
  assert.throws(() => acceptance.freezeAcceptanceContract({
    mode: 'repair', identity: identity({ budgetPolicyDigest: 'short' }), requirements: requirements()
  }), { code: 'ACCEPTANCE_BUDGET_INVALID' });
});

test('passes only with exact settlement, contract and trusted host observations', () => {
  const value = contract();
  const verdict = acceptance.evaluateAcceptance({
    contract: value,
    settlement: settlement(),
    evidence: evidence()
  });
  assert.equal(verdict.status, 'passed');
  assert.equal(verdict.settled, true);
  assert.deepEqual(verdict.passedCriteria, ['artifact-exists', 'artifact-hash']);
  assert.deepEqual(verdict.unmetCriteria, []);
  assert.deepEqual(verdict.feedback, []);
});

test('failed host criteria produce feedback while unknown evidence stays unverifiable', () => {
  const value = contract();
  const failed = acceptance.evaluateAcceptance({
    contract: value,
    settlement: settlement(),
    evidence: evidence([{
      criterionId: 'artifact-hash',
      checkType: 'file-sha256',
      status: 'unmet',
      reasonCode: 'HASH_MISMATCH',
      reason: '实际产物摘要与冻结摘要不同。',
      observed: { sha256: 'b'.repeat(64) }
    }])
  });
  assert.equal(failed.status, 'unmet');
  assert.deepEqual(failed.unmetCriteria, ['artifact-hash']);
  assert.deepEqual(failed.feedback, [{
    criterionId: 'artifact-hash',
    label: '产物摘要一致',
    checkType: 'file-sha256',
    reasonCode: 'HASH_MISMATCH',
    reason: '实际产物摘要与冻结摘要不同。'
  }]);

  const unknown = acceptance.evaluateAcceptance({
    contract: value,
    settlement: settlement(),
    evidence: evidence([{
      criterionId: 'artifact-hash',
      checkType: 'file-sha256',
      status: 'unverifiable',
      reasonCode: 'FS_TEMPORARILY_UNAVAILABLE'
    }])
  });
  assert.equal(unknown.status, 'unverifiable');
  assert.deepEqual(unknown.unmetCriteria, []);
  assert.deepEqual(unknown.unverifiableCriteria, ['artifact-hash']);
  assert.deepEqual(unknown.feedback, []);
});

test('wrong owner/run/attempt/contract binding and unknown settlement never become a pass or unmet', () => {
  const value = contract();
  const cases = [
    acceptance.evaluateAcceptance({
      contract: value,
      settlement: settlement(),
      evidence: evidence([], { workerBotId: 'other-worker' })
    }),
    acceptance.evaluateAcceptance({
      contract: value,
      settlement: settlement({ identityOverrides: { attempt: 1, runId: 'run-1' } }),
      evidence: evidence()
    }),
    acceptance.evaluateAcceptance({
      contract: value,
      settlement: settlement({ rest: { settled: false, terminal: 'unknown' } }),
      evidence: evidence()
    }),
    acceptance.evaluateAcceptance({
      contract: value,
      settlement: settlement({ rest: { approvalPending: true } }),
      evidence: evidence()
    }),
    acceptance.evaluateAcceptance({
      contract: value,
      settlement: settlement({ rest: { expired: true } }),
      evidence: evidence()
    })
  ];
  for (const verdict of cases) {
    assert.equal(verdict.status, 'unverifiable');
    assert.deepEqual(verdict.feedback, []);
  }
});

test('off mode never evaluates and canceled/unknown results are not criteria failures', () => {
  const off = acceptance.freezeAcceptanceContract({ mode: 'off', identity: identity(), requirements: [] });
  assert.equal(acceptance.evaluateAcceptance({
    contract: off, settlement: settlement(), evidence: evidence()
  }).status, 'not-run');
  for (const terminal of ['canceled', 'unknown']) {
    const verdict = acceptance.evaluateAcceptance({
      contract: contract(), settlement: settlement({ rest: { terminal } }), evidence: evidence()
    });
    assert.equal(verdict.status, 'unverifiable');
    assert.deepEqual(verdict.unmetCriteria, []);
  }
});

function repairInputs(attempt = 0) {
  const identityOverrides = {runId:'run-' + attempt, attempt};
  const value = contract('repair', {identityOverrides});
  const verdict = acceptance.evaluateAcceptance({
    contract: value,
    settlement: settlement({identityOverrides}),
    evidence: {...evidence([{
      criterionId: 'artifact-hash',
      checkType: 'file-sha256',
      status: 'unmet',
      reasonCode: 'HASH_MISMATCH',
      reason: '实际产物摘要与冻结摘要不同。',
      observed: { sha256: 'b'.repeat(64) }
    }],identityOverrides),contractDigest:value.contractDigest}
  });
  const current = {
    identity: identity(identityOverrides),
    settled: true,
    terminal: 'completed',
    workerBotId: 'worker-bot',
    authorityRevision: 7,
    authorityAllowed: true,
    budgetPolicyDigest: budgetDigest,
    budgetAllowed: true,
    canceled: false,
    approvalPending: false,
    expired: false,
    timedOut: false,
    unknown: false,
    progressed: false
  };
  const previous = {
    identity: identity(identityOverrides),
    workerBotId: 'worker-bot',
    attempt,
    repairsUsed: attempt,
    result: 'unmet',
    authorityRevision: 7,
    budgetPolicyDigest: budgetDigest,
    canceled: false,
    approvalPending: false,
    expired: false,
    timedOut: false,
    unknown: false,
    progressed: false
  };
  return { value, contract:value, verdict, current, previous };
}

test('repair plan is a new parent-bound attempt containing only failed criteria', () => {
  const { value, verdict, current, previous } = repairInputs();
  const planned = acceptance.planAcceptanceRepair({ contract: value, verdict, current, previous });
  assert.equal(planned.allowed, true);
  assert.equal(planned.repair.attempt, 1);
  assert.equal(planned.repair.parentRunId, 'parent-run-1');
  assert.equal(planned.repair.ownerBotId, 'owner-bot');
  assert.equal(planned.repair.workerBotId, 'worker-bot');
  assert.deepEqual(planned.repair.criterionIds, ['artifact-hash']);
  assert.deepEqual(planned.repair.requirements.map(item => item.id), ['artifact-hash']);
  assert.equal('runId' in planned.repair, false, 'host owns new run allocation');
});

test('repair refuses feedback, unknown replay, changed authority/budget, foreign worker and unsafe state', () => {
  const base = repairInputs();
  assert.deepEqual(acceptance.planAcceptanceRepair({
    contract: contract('feedback'), verdict: base.verdict, current: base.current, previous: base.previous
  }), { allowed: false, code: 'REPAIR_MODE_DISABLED', repair: null });

  const unknown = repairInputs();
  unknown.verdict = { ...unknown.verdict, unverifiableCriteria: ['artifact-exists'] };
  assert.equal(acceptance.planAcceptanceRepair(unknown).code, 'UNKNOWN_RESULT_CANNOT_REPLAY');

  const authority = repairInputs();
  authority.current.authorityRevision = 8;
  assert.equal(acceptance.planAcceptanceRepair(authority).code, 'REPAIR_AUTHORITY_CHANGED');

  const budget = repairInputs();
  budget.current.budgetAllowed = false;
  assert.equal(acceptance.planAcceptanceRepair(budget).code, 'REPAIR_BUDGET_UNCONFIRMED');

  const worker = repairInputs();
  worker.current.workerBotId = 'other-worker';
  assert.equal(acceptance.planAcceptanceRepair(worker).code, 'REPAIR_WORKER_IDENTITY_MISMATCH');

  const approval = repairInputs();
  approval.current.approvalPending = true;
  assert.equal(acceptance.planAcceptanceRepair(approval).code, 'REPAIR_STATE_BLOCKED');

  const progressed = repairInputs();
  progressed.previous.progressed = true;
  assert.equal(acceptance.planAcceptanceRepair(progressed).code, 'REPAIR_STATE_BLOCKED');

  const exhausted = repairInputs(2);
  assert.equal(acceptance.planAcceptanceRepair(exhausted).code, 'REPAIR_LIMIT_REACHED');
});

test('a second repair is allowed once, then the bounded repair limit stops replay', () => {
  const first = repairInputs();
  const firstPlan = acceptance.planAcceptanceRepair(first);
  assert.equal(firstPlan.allowed, true);

  const second = repairInputs(1);
  const secondPlan = acceptance.planAcceptanceRepair(second);
  assert.equal(secondPlan.allowed, true);
  assert.equal(secondPlan.repair.attempt, 2);

  const third = repairInputs(2);
  assert.equal(acceptance.planAcceptanceRepair(third).code, 'REPAIR_LIMIT_REACHED');
});
