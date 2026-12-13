'use strict';
const contract = require('./bot-service-contract');
const { DesktopBotServiceOwner } = require('./bot-service-desktop-owner');
const { createRunBudget, monotonicNow, budgetSnapshot, runtimeBudgetSample } = require('./execution-budget');
const { projectPlanBinding } = require('./chatgpt-plan-provider');
const fail = code => Object.assign(new Error(code), { code });

// Inputs are supplied by main after saved-message validation. No IPC caller can
// choose the scope, owner, authority callback or executable closure.
async function admitSavedDesktopChat({ host, steering, ownerStore, scopeRef, caller, botId,
  sourceMessageId, streamId, requestId, timeoutMs = 900000, getSnapshot, executor, authorize, completionProof }) {
  if (!host || !ownerStore || typeof getSnapshot !== 'function' || typeof authorize !== 'function')
    throw fail('BOT_SERVICE_HOST_REQUIRED');
  const ownerNamespace = 'desktop-chat', logicalTarget = 'bot:' + botId;
  const ownerKind = contract.resolveOwnerKind({ schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
    entrypoint: 'chat', scopeRef, kind: 'submit' });
  const intent = { botId, sourceMessageId, timeoutMs };
  const snapshot = () => {
    authorize(); ownerStore.assertCurrent();
    const value = structuredClone(getSnapshot());
    if (!value || value.bot?.id !== botId || value.source?.id !== sourceMessageId ||
        typeof value.source.text !== 'string' || !Number.isSafeInteger(value.source.ts) || value.source.ts < 1)
      throw fail('TASK_SOURCE_REQUIRED');
    return value;
  };
  const admitWall = Date.now(), admitMonotonic = monotonicNow();
  const build = () => {
    const value = snapshot(), start = value.source.ts;
    const budget = createRunBudget({ timeoutMs, startedAtWallMs: start,
      monotonicStartMs: Math.max(0, admitMonotonic - Math.max(0, admitWall - start)), source: 'desktop-chat' });
    return { schemaVersion: 1, entrypoint: 'chat', adapterId: value.binding.executorId,
      runtimeKind: value.binding.transport || value.binding.executorId, cwdIdentity: value.cwdIdentity,
      bindingSource: 'bot', resumePolicy: value.binding.transport === 'appserver' ? 'require-native-resume' : 'explicit-new',
      contextPolicyRevision: 'saved-desktop-message/1', authorityRevision: value.authorityRevision,
      budgetPolicy: budget.policy, binding: projectPlanBinding(value.binding), configurationDigest: value.configurationDigest,
      sourceDigest: contract.digest(value.source), intent };
  };
  const check = ({ plan }) => {
    if (contract.validateExecutionPlan(build()).planHash !== contract.validateExecutionPlan(plan).planHash)
      throw fail('BOT_SERVICE_PLAN_CHANGED');
    if (!budgetSnapshot({ policy: plan.budgetPolicy }, runtimeBudgetSample()).decision.promptAllowed)
      throw fail('BUDGET_EXPIRED');
    return true;
  };
  let proof = null;
  const port = steering.createBotServicePort({ assertIntegrity: () => ownerStore.assertCurrent(),
    verifyEvidence: (event, record) => proof ? proof.verify(event, record) : false });
  const owner = new DesktopBotServiceOwner({ ownerKind, scopeRef, port,
    getBot: id => id === botId ? snapshot().bot : null, buildPlan: () => build(),
    prepareAdmission: ({ plan }) => {
      // Keep the original accepted plan in a private host closure. A later
      // executor lease must not replace it with a snapshot of newer settings.
      const assertAcceptedPlan = () => check({ plan });
      assertAcceptedPlan();
      return { sourceMessageId, instructionHash: require('node:crypto').createHash('sha256').update(snapshot().source.text).digest('hex'),
        preferredStreamId: streamId, requestId,
        executor: async turn => {
          const result = await executor(turn, { schema: 1, policy: plan.budgetPolicy,
            startedAtWallMs: plan.budgetPolicy.startedAtWallMs, deadlineAtWallMs: plan.budgetPolicy.deadlineAtWallMs }, assertAcceptedPlan);
          if (typeof completionProof !== 'function') return;
          proof = completionProof({ envelope: result, plan, runRef: turn.runRef });
          if (!proof) return;
          for (const event of proof.events) {
            const current = await port.getRun(turn.runRef);
            if (current.integrity !== 'verified') throw fail('DESKTOP_INTEGRITY_UNCONFIRMED');
            const saved = await port.recordEvidence({ runRef: turn.runRef, expectedRevision: current.record.revision, event });
            if (!['recorded', 'duplicate'].includes(saved.status)) throw fail('DESKTOP_COMPLETION_CONFLICT');
          }
        } };
    }, checkAdmission: check });
  const domain = { scopeRef, logicalTarget, ownerNamespace, kind: 'submit', idempotencyKey: requestId };
  const prior = await port.findAccepted(domain);
  if (prior.integrity !== 'verified') throw fail('DESKTOP_INTEGRITY_UNCONFIRMED');
  const accepted = await host.submit({ owner, entrypoint: 'chat', scopeRef, logicalTarget, ownerNamespace, caller,
    requestId, idempotencyKey: requestId, intent,
    acceptedPlanHash: prior.status === 'found' ? prior.record.acceptedCommand.planHash : undefined,
    authorize: () => { const value = snapshot(); return { allowed: true, revision: value.authorityRevision }; } });
  if (accepted.status === 'acceptance-unknown') throw Object.assign(fail(accepted.code), { acceptance: accepted });
  const receipt = await port.getReceipt(accepted.acceptedRunRef);
  return { ...receipt, duplicate: accepted.duplicate, acceptedRunRef: accepted.acceptedRunRef };
}
module.exports = { admitSavedDesktopChat };
