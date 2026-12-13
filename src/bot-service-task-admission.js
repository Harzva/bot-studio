'use strict';
const contract = require('./bot-service-contract');
const { TaskBoardBotServiceOwner } = require('./bot-service-taskboard-owner');
const { createRunBudget, captureRunBudget, budgetSnapshot, runtimeBudgetSample } = require('./execution-budget');
const fail = code => Object.assign(new Error(code), { code });
const admissions = new WeakMap();

async function admitOwnerTask({ host, board, ownerStore, scopeRef, caller, requestId, intent,
  prepare, getSnapshot, authorize, timeoutMs, inheritedBudget, commitAdmission }) {
  if (!host || !ownerStore || !board || typeof prepare !== 'function') throw fail('BOT_SERVICE_HOST_REQUIRED');
  intent = structuredClone(intent);
  const ownerNamespace = 'taskboard', logicalTarget = 'bot:' + intent.task.botId;
  const domain = { scopeRef, logicalTarget, ownerNamespace, kind: 'submit', idempotencyKey: requestId };
  const key = contract.digest(domain);
  let slots = admissions.get(board);
  if (!slots) { slots = new Map(); admissions.set(board, slots); }
  const preceding = slots.get(key);
  let release;
  const finished = new Promise(resolve => { release = resolve; });
  slots.set(key, finished);
  // Serialize only this board and request domain until its acceptance is
  // known. Waiting calls still recheck caller, digest and integrity through
  // the original owner; this in-memory gate stores no receipt or work.
  try {
    if (preceding) await preceding;
    return await admitWithinDomain({ host, board, ownerStore, caller, requestId, intent,
      prepare, getSnapshot, authorize, timeoutMs, inheritedBudget, commitAdmission, domain });
  } finally {
    release();
    if (slots.get(key) === finished) slots.delete(key);
  }
}

async function admitWithinDomain({ host, board, ownerStore, caller, requestId, intent,
  prepare, getSnapshot, authorize, timeoutMs, inheritedBudget, commitAdmission, domain }) {
  const { scopeRef, logicalTarget, ownerNamespace } = domain;
  ownerStore.assertCurrent();
  let prior;
  try { prior = board.findAccepted(domain); }
  catch (error) { throw Object.assign(fail(error.code || 'TASK_ACCEPTANCE_UNKNOWN'), { acceptance: { status: 'acceptance-unknown', requestId, createNew: false } }); }
  const ownerKind = contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
    entrypoint: 'taskboard', scopeRef, kind: 'submit' });
  const budget = prior ? null : inheritedBudget ? captureRunBudget(inheritedBudget) : createRunBudget({ timeoutMs, source: 'taskboard' });
  const snapshot = () => { authorize(); ownerStore.assertCurrent(); return structuredClone(getSnapshot()); };
  const prepared = preview => {
    const out = prepare({ preview });
    if (out?.then) throw fail('TASK_ADMISSION_INVALID');
    if (!out || out.ok !== true || !out.task) throw Object.assign(fail(out?.code || 'TASK_ADMISSION_INVALID'), { message: out?.message || '任务无法准备' });
    return structuredClone(out.task);
  };
  const build = () => {
    if (!budget) throw fail('TASK_ACCEPTANCE_UNKNOWN');
    const current = snapshot(), task = prepared(true);
    const delegated = task.delegatedExecutor || null;
    return { schemaVersion: 1, entrypoint: 'taskboard',
      adapterId: delegated ? delegated.executorId : current.binding.executorId,
      runtimeKind: delegated ? delegated.transport : (current.binding.transport || current.binding.executorId),
      cwdIdentity: current.cwdIdentity,
      bindingSource: delegated ? 'delegated-native' : 'bot', resumePolicy: 'explicit-new', contextPolicyRevision: 'owner-task/1',
      authorityRevision: current.authorityRevision, binding: current.binding,
      configurationDigest: current.configurationDigest, budgetPolicy: budget.policy,
      taskDigest: contract.digest({ id: task.id, prompt: task.prompt, cwd: task.cwd,
        attach: task.attach, hostId: task.hostId, transport: task.transport, model: task.model,
        apiExecution: task.apiExecution || null, aguiExecution: task.aguiExecution || null,
        ...(delegated ? { delegatedExecutor: delegated } : {}),
        personalMemoryRevision: task.personalMemoryRevision ?? null,
        ...(task.workflowTrialOf ? { workflowTrialOf:task.workflowTrialOf } : {}),
        ...(task.activeAcceptance ? { activeAcceptance:task.activeAcceptance } : {}) }), intent };
  };
  // A trusted host may select another atomic transaction on the same original
  // board (continuation/cohort). It receives only the facade-validated admission
  // after the same final plan/authority/budget check; no IPC supplies this port.
  const ownerBoard = commitAdmission ? {
    accept: input => commitAdmission(input),
    findAccepted: input => board.findAccepted(input), get: id => board.get(id),
    cancel: (id, options) => board.cancel(id, options),
  } : board;
  const owner = new TaskBoardBotServiceOwner({ ownerKind, board: ownerBoard,
    getBot: id => { const current = snapshot(); return current.bot?.id === id ? current.bot : null; },
    buildPlan: () => build(), prepareAdmission({ plan, authority }) {
      if (contract.validateExecutionPlan(build()).planHash !== contract.validateExecutionPlan(plan).planHash ||
          snapshot().authorityRevision !== authority.revision) throw fail('BOT_SERVICE_PLAN_CHANGED');
      if (!budgetSnapshot(budget, runtimeBudgetSample()).decision.promptAllowed) throw fail('BUDGET_EXPIRED');
      const task = prepared(false);
      task.executionBudget = budget;
      return task;
    } });
  const accepted = await host.submit({ owner, entrypoint: 'taskboard', scopeRef, logicalTarget, ownerNamespace,
    caller, requestId, idempotencyKey: requestId, intent, acceptedPlanHash: prior?.planHash,
    authorize: () => ({ allowed: true, revision: snapshot().authorityRevision }) });
  if (accepted.status === 'acceptance-unknown') throw Object.assign(fail(accepted.code), { acceptance: accepted });
  let task;
  try { task = board.get(accepted.acceptedRunRef.runId); } catch (_) { /* Durable acceptance has already been returned. */ }
  return { task, acceptedRunRef: accepted.acceptedRunRef, duplicate: accepted.duplicate };
}
module.exports = { admitOwnerTask };
