'use strict';

const contract = require('./bot-service-contract');
const { submitDigest } = require('./bot-service-facade');
const { createRunBudget } = require('./execution-budget');
const { UnifiedWorkspaceBotServiceOwner } = require('./bot-service-unified-workspace-owner');

const fail = (code, message) => Object.assign(new Error(message || code), { code });
const admissions = new WeakMap();

// This helper is host-only. UnifiedWorkspaceService constructs it from its
// private configured port after IPC input validation; a renderer cannot supply
// the owner, authority, caller, budget, admission token, or executor closure.
async function admitUnifiedWorkspaceThread({ service, config, input }) {
  if (!service || !config?.host || service.botService?.host !== config.host) throw fail('BOT_SERVICE_HOST_POLICY_REQUIRED');
  const key = contract.digest(service.botServiceCommandForInput(input).domain);
  let slots = admissions.get(service);
  if (!slots) { slots = new Map(); admissions.set(service, slots); }
  const previous = slots.get(key);
  let release;
  const completed = new Promise(resolve => { release = resolve; });
  slots.set(key, completed);
  try {
    if (previous) await previous;
    return await admitWithinDomain({ service, config, input });
  } finally {
    release();
    if (slots.get(key) === completed) slots.delete(key);
  }
}

async function admitWithinDomain({ service, config, input }) {
  const command = service.botServiceCommandForInput(input);
  const caller = config.caller(command.domain.scopeRef);
  if (!caller || caller.scopeRef !== command.domain.scopeRef) throw fail('BOT_SERVICE_CALLER_MISMATCH');

  // Query the original SQLite owner before rebuilding current configuration.
  // A retry therefore returns the first Run even after later model tuning.
  let prior;
  try { prior = service.findAcceptedBotService(command.domain); }
  catch (error) { throw fail(error.code || 'WORKSPACE_ACCEPTANCE_UNKNOWN', error.message); }
  let budget = null, preview = null;
  let authorityRevision = null;
  if (!prior) {
    const authority = service.checkBotServiceAuthority(command);
    authorityRevision = authority.revision;
    budget = createRunBudget({ timeoutMs: config.timeoutMs, source: 'unified-workspace-thread' });
    preview = service.prepareBotServicePlan(input, budget, authority.revision);
  }
  const intent = preview ? preview.intent : service.prepareStartCommand(command.startInput).intent;
  if (prior && contract.digest(intent) !== contract.digest(prior.intent)) throw fail('IDEMPOTENCY_CONFLICT');
  const planHash = prior?.planHash || preview.planHash;
  const envelope = { schemaVersion: 1, routerVersion: contract.ROUTER_VERSION,
    entrypoint: 'workspace', requestId: command.requestId, idempotencyKey: command.domain.idempotencyKey,
    ...command.domain, caller, command: { kind: 'submit', planHash,
      ...(intent ? { intent } : {}) } };
  const requestDigest = submitDigest(envelope);
  if (prior && prior.requestDigest !== requestDigest) throw fail('IDEMPOTENCY_CONFLICT', '同一 BotService 域已受理另一请求');

  const owner = new UnifiedWorkspaceBotServiceOwner({ service, ownerKind: command.ownerKind,
    ownerRef: command.ownerRef, scopeRef: command.domain.scopeRef, logicalTarget: command.domain.logicalTarget,
    ownerNamespace: command.domain.ownerNamespace,
    buildPlan: () => {
      if (!budget) throw fail('WORKSPACE_DUPLICATE_PLAN_UNAVAILABLE', '重复请求必须复用原计划摘要');
      const current = service.prepareBotServicePlan(input, budget, authorityRevision);
      return current.plan;
    },
    prepareAdmission: ({ plan, authority }) => {
      if (!budget || !preview) throw fail('WORKSPACE_ADMISSION_INVALID', '重复请求不能创建新受理');
      const prepared = service.prepareBotServiceAdmission(input, budget, authority.revision, envelope);
      if (prepared.planHash !== contract.validateExecutionPlan(plan).planHash) throw fail('BOT_SERVICE_PLAN_CHANGED', '受理前计划发生变化');
      return prepared;
    } });
  const accepted = await config.host.submit({ owner, entrypoint: 'workspace',
    scopeRef: command.domain.scopeRef, logicalTarget: command.domain.logicalTarget,
    ownerNamespace: command.domain.ownerNamespace, caller, requestId: command.requestId,
    idempotencyKey: command.domain.idempotencyKey, intent,
    acceptedPlanHash: prior?.planHash,
    authorize: request => service.checkBotServiceAuthority(command, request) });
  if (accepted.status === 'acceptance-unknown') {
    throw Object.assign(fail(accepted.code || 'WORKSPACE_ACCEPTANCE_UNKNOWN'), { acceptance: accepted });
  }
  const run = service.read(command.domain.scopeRef.slice('workspace:'.length), 'Run', accepted.acceptedRunRef.runId);
  return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision,
    runId: run.id, entity: clone(run), duplicate: accepted.duplicate === true,
    acceptedRunRef: clone(accepted.acceptedRunRef) };
}

function clone(value) { return structuredClone(value); }

module.exports = { admitUnifiedWorkspaceThread };
