'use strict';
const { digest } = require('./bot-service-contract');
const { admitOwnerTask } = require('./bot-service-task-admission');
const { effectiveBotPermissions, revisionOf } = require('./bot-permissions');
const tasks = require('./tasks');
const fail = code => Object.assign(new Error(code), { code });
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
// A successful run increments revision without changing this fixed executor.
// Generation and every actual identity/configuration field remain pinned.
function executionBindingIdentity(binding) {
  const { revision, ...identity } = binding;
  return identity;
}

// Only DesktopTools supplies the caller and tool context. Request text cannot
// select an authority, idempotency key, parent, or an execution closure.
async function admitOrganizationTask({ desktop, config, request, context, delegatorId, supervised }) {
  if (!config?.host || !config.ownerStore || typeof config.scopeRef !== 'string' ||
      typeof config.getSnapshot !== 'function' || typeof config.authorize !== 'function' ||
      !validId(delegatorId) || !validId(context.runId) ||
      !(supervised ? validId(context.supervisionDispatchId) : validId(context.callId))) {
    throw fail('ORGANIZATION_ADMISSION_CONTEXT_REQUIRED');
  }
  const provenance = { delegatorId, parentRunId: context.runId,
    parentTaskId: context.actionTaskId || context.taskId || null,
    callId: supervised ? null : context.callId,
    supervisionDispatchId: supervised ? context.supervisionDispatchId : null,
    approvalId: context.approvalId || null };
  const scopeRef = config.scopeRef + ':organization:' + digest([delegatorId, context.runId, provenance.parentTaskId]);
  const requestId = 'org_' + digest(provenance);
  const taskId = supervised ? context.supervisionDispatchId : 'bsvc_' + digest([scopeRef, request.botId, requestId]);
  const resolvedParent = !supervised && typeof config.resolveParent === 'function'
    ? config.resolveParent({ delegatorId, context }) : null;
  const parent = provenance.parentTaskId ? desktop.board.get(provenance.parentTaskId) : null;
  if (parent && (parent.botId !== delegatorId || parent.runId !== context.runId || !parent.conversationId))
    throw fail('ORGANIZATION_PARENT_MISMATCH');
  const conversationId = resolvedParent?.conversationId || parent?.conversationId || 'chat:' + delegatorId;
  const intent = { task: structuredClone(request), provenance, conversationId };
  const callerScope = context?.scope && typeof context.scope === 'object'
    ? context.scope
    : (typeof context?.primaryProjectId === 'string' && context.primaryProjectId.trim()
      ? { primaryProjectId: context.primaryProjectId.trim(), ...(context.boundRootPath ? { boundRootPath: context.boundRootPath } : {}) }
      : null);
  let expectedAuthority;
  const authorize = () => {
    if (context.signal?.aborted) throw fail('ABORTED');
    config.authorize();
    if (resolvedParent && digest(config.resolveParent({ delegatorId, context })) !== digest(resolvedParent))
      throw fail('ORGANIZATION_PARENT_MISMATCH');
    const caller = desktop.bot(delegatorId);
    if (supervised) {
      if (!desktop.supervisionAuthority || typeof desktop.supervisor?.assertDispatch !== 'function')
        throw fail('SUPERVISION_SCOPE_DENIED');
      desktop.supervisionAuthority.assertOwner(delegatorId);
      desktop.supervisionAuthority.assertWorker(request.botId);
      desktop.supervisor.assertDispatch(request, context, delegatorId);
    } else if (!effectiveBotPermissions(desktop.getState(), caller, callerScope).manageBots) throw fail('SCOPE_DENIED');
    const authority = digest([delegatorId, revisionOf(caller), desktop.getState().primaryBotId,
      supervised ? caller.supervisionEnabled === true : null]);
    if (expectedAuthority && expectedAuthority !== authority) throw fail('BOT_SERVICE_AUTHORITY_CHANGED');
    expectedAuthority ||= authority;
  };
  const getSnapshot = () => {
    authorize();
    const snapshot = config.getSnapshot(request.botId, delegatorId);
    return { ...snapshot, configurationDigest: digest([snapshot.configurationDigest, expectedAuthority]) };
  };
  const admitted = await admitOwnerTask({ host: config.host, board: desktop.board, ownerStore: config.ownerStore,
    scopeRef, caller: { actorRef: 'bot:' + delegatorId, authorityRef: config.authorityRef, scopeRef },
    requestId, intent, timeoutMs: tasks.LIMITS.timeoutMs, authorize, getSnapshot,
    prepare: () => {
      const task = desktop.prepareDispatch(request, context, delegatorId, { supervised, taskId, preview: true });
      const snapshot = getSnapshot();
      task.conversationId = conversationId;
      task.organizationAdmission = { schema: 2, delegatorId, callerPermissionRevision: revisionOf(desktop.bot(delegatorId)),
        bindingDigest: digest(executionBindingIdentity(snapshot.binding)), configurationDigest: snapshot.configurationDigest,
        authorityRevision: snapshot.authorityRevision, authorityDigest: expectedAuthority,
        ...(resolvedParent ? { parentOrigin: resolvedParent } : {}),
        supervised: Boolean(supervised) };
      return { ok: true, task };
    } });
  const ref = admitted.acceptedRunRef;
  let result = { id: ref.runId, botId: request.botId, acceptedRunRef: ref, duplicate: admitted.duplicate };
  try { result = { ...tasks.publicTask(admitted.task), acceptedRunRef: ref, duplicate: admitted.duplicate }; }
  catch (_) { result.projectionError = 'TASK_PROJECTION_UNAVAILABLE'; }
  if (!admitted.duplicate && typeof desktop.onTaskDispatched === 'function') {
    try { await desktop.onTaskDispatched(admitted.task || result, { delegatorId, supervised, ctx: context }); }
    catch (_) { result.subscriptionError = 'TASK_SUBSCRIPTION_FAILED'; }
  }
  return result;
}
function assertOrganizationTask(desktop, config, task) {
  const fact = task.organizationAdmission;
  if (!fact || ![1, 2].includes(fact.schema) || fact.delegatorId !== task.delegatorBotId ||
      typeof config?.getSnapshot !== 'function') throw fail('ORGANIZATION_ADMISSION_INVALID');
  config.authorize();
  const caller = desktop.bot(fact.delegatorId);
  if (revisionOf(caller) !== fact.callerPermissionRevision) throw fail('BOT_SERVICE_AUTHORITY_CHANGED');
  if (fact.supervised) {
    if (!desktop.supervisionAuthority || !desktop.supervisor) throw fail('SUPERVISION_SCOPE_DENIED');
    desktop.supervisionAuthority.assertOwner(caller.id);
    desktop.supervisionAuthority.assertWorker(task.botId);
    desktop.supervisor.assertTask(task);
  } else if (!effectiveBotPermissions(desktop.getState(), caller, fact.scope || null).manageBots) throw fail('SCOPE_DENIED');
  const authority = digest([caller.id, revisionOf(caller), desktop.getState().primaryBotId,
    fact.supervised ? caller.supervisionEnabled === true : null]);
  const current = config.getSnapshot(task.botId, caller.id);
  if (authority !== fact.authorityDigest || current.authorityRevision !== fact.authorityRevision ||
      digest(fact.schema === 2 ? executionBindingIdentity(current.binding) : current.binding) !== fact.bindingDigest ||
      digest([current.configurationDigest, authority]) !== fact.configurationDigest) throw fail('BOT_SERVICE_PLAN_CHANGED');
}
module.exports = { admitOrganizationTask, assertOrganizationTask, executionBindingIdentity };
