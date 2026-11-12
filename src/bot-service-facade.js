'use strict';

const {
  BOT_SERVICE_PROTOCOL,
  ROUTER_VERSION,
  assertCommandEnvelope,
  resolveOwnerKind,
  validateExecutionPlan,
  digest,
} = require('./bot-service-contract');

const fail = (code, message) => Object.assign(new Error(message || code), { code });
const nonEmpty = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const OPERATIONS = Object.freeze([
  'describeCapabilities', 'resolvePlan', 'submit', 'inspect', 'observe',
  'cancel', 'reconcile', 'acknowledgeUnknown', 'respondApproval', 'steer',
]);

function assertCaller(caller, scopeRef) {
  if (!caller || !nonEmpty(caller.actorRef) || !nonEmpty(caller.authorityRef) ||
      !nonEmpty(caller.scopeRef) || caller.scopeRef !== scopeRef) {
    throw fail('CALLER_INVALID', '可信调用身份无效');
  }
  return Object.freeze({ actorRef: caller.actorRef, authorityRef: caller.authorityRef, scopeRef: caller.scopeRef });
}

function assertRunRef(runRef) {
  if (!runRef || !nonEmpty(runRef.ownerKind) || !nonEmpty(runRef.ownerRef) ||
      !nonEmpty(runRef.runId) || !revision(runRef.generation)) {
    throw fail('RUN_REF_INVALID', '运行引用无效');
  }
  return Object.freeze({
    ownerKind: runRef.ownerKind,
    ownerRef: runRef.ownerRef,
    runId: runRef.runId,
    generation: runRef.generation,
    ...(runRef.revision === undefined ? {} : { revision: runRef.revision }),
  });
}

function unsupported(operation) {
  return Object.freeze({
    status: 'unsupported',
    code: 'BOT_SERVICE_UNSUPPORTED',
    operation,
    promptCount: 0,
    dispatchCount: 0,
    keepLink: true,
  });
}

function submitDigest(envelope) {
  return digest({
    schemaVersion: envelope.schemaVersion,
    routerVersion: envelope.routerVersion,
    entrypoint: envelope.entrypoint,
    scopeRef: envelope.scopeRef,
    logicalTarget: envelope.logicalTarget,
    ownerNamespace: envelope.ownerNamespace,
    caller: envelope.caller,
    command: envelope.command,
  });
}

/**
 * Stateless command facade over existing durable owners. It intentionally has
 * no queue, lease store, retry loop, subscription authority or idempotency
 * cache. Every accepted reference, cursor and run state belongs to the routed
 * owner, so a lost facade process cannot invent an admission.
 */
class BotServiceFacade {
  constructor({ authority, getOwner, now = Date.now } = {}) {
    if (!authority || typeof authority.check !== 'function' || typeof getOwner !== 'function' ||
        typeof now !== 'function') throw fail('BOT_SERVICE_HOST_REQUIRED');
    this.authority = authority;
    this.getOwner = getOwner;
    this.now = now;
  }

  get protocol() { return BOT_SERVICE_PROTOCOL; }
  capabilities() { return Object.freeze([...OPERATIONS]); }

  async _authorize(action, caller, scopeRef, owner, runRef, context = {}) {
    const trusted = assertCaller(caller, scopeRef);
    const result = await this.authority.check(Object.freeze({
      action,
      caller: trusted,
      scopeRef,
      ownerRef: owner?.ownerRef,
      ownerKind: owner?.ownerKind,
      ...(runRef ? { runRef } : {}),
      at: this.now(),
      ...context,
    }));
    const allowed = result === true || result?.allowed === true;
    if (!allowed) throw fail(result?.code || 'BOT_SERVICE_DENIED', result?.message || '当前调用者无权执行此操作');
    return Object.freeze({
      actorRef: trusted.actorRef,
      authorityRef: trusted.authorityRef,
      revision: Number.isSafeInteger(result?.revision) ? result.revision : null,
      ...(typeof result?.evidenceRef === 'string' ? { evidenceRef: result.evidenceRef } : {}),
    });
  }

  _ownerFor(entrypoint, scopeRef, kind, logicalTarget, ownerNamespace) {
    const ownerKind = resolveOwnerKind({
      schemaVersion: 1,
      routerVersion: ROUTER_VERSION,
      entrypoint,
      scopeRef,
      kind,
    });
    let owner;
    try {
      owner = this.getOwner(Object.freeze({ ownerKind, entrypoint, scopeRef, logicalTarget, ownerNamespace, kind }));
    } catch (error) {
      throw fail('OWNER_UNAVAILABLE', '原记录权威当前不可用：' + (error?.message || error));
    }
    if (!owner || owner.ownerKind !== ownerKind || !nonEmpty(owner.ownerRef)) {
      throw fail('OWNER_UNAVAILABLE', '原记录权威身份不匹配或不可用');
    }
    return { ownerKind, owner };
  }

  async _read(operation, request, method, args = []) {
    const runRef = assertRunRef(request?.runRef);
    const owner = this.getOwner(Object.freeze({
      ownerKind: runRef.ownerKind,
      entrypoint: request.entrypoint,
      scopeRef: request.caller?.scopeRef,
      logicalTarget: runRef.ownerRef,
      ownerNamespace: runRef.ownerRef,
      // The durable runRef binds the owner kind selected by submit. Read and
      // control operations must not re-hash their own verb into a new owner.
      kind: 'submit',
    }));
    if (!owner || owner.ownerKind !== runRef.ownerKind || owner.ownerRef !== runRef.ownerRef) {
      throw fail('OWNER_UNAVAILABLE', '原记录权威身份不匹配');
    }
    const authority = await this._authorize(operation, request.caller, request.caller?.scopeRef, owner, runRef);
    if (typeof owner[method] !== 'function') return unsupported(operation);
    const result = await owner[method](runRef, ...args, Object.freeze({
      authority, signal: request.signal, scopeRef: request.caller?.scopeRef,
    }));
    return result;
  }

  async describeCapabilities(request = {}) {
    const caller = assertCaller(request.caller, request.scopeRef);
    const routed = this._ownerFor(request.entrypoint, request.scopeRef, 'submit', request.logicalTarget, request.ownerNamespace);
    const authority = await this._authorize('describeCapabilities', caller, request.scopeRef, routed.owner, null);
    if (typeof routed.owner.describeCapabilities !== 'function') return unsupported('describeCapabilities');
    return routed.owner.describeCapabilities(request.target, Object.freeze({ authority, signal: request.signal }));
  }

  async resolvePlan(request = {}) {
    const caller = assertCaller(request.caller, request.scopeRef);
    const routed = this._ownerFor(request.entrypoint, request.scopeRef, 'submit', request.logicalTarget, request.ownerNamespace);
    const authority = await this._authorize('resolvePlan', caller, request.scopeRef, routed.owner, null);
    if (typeof routed.owner.resolvePlan !== 'function') return unsupported('resolvePlan');
    const draft = await routed.owner.resolvePlan(request.intent, Object.freeze({ authority, signal: request.signal,
      caller, entrypoint: request.entrypoint, scopeRef: request.scopeRef,
      logicalTarget: request.logicalTarget, ownerNamespace: request.ownerNamespace }));
    if (draft?.status === 'unsupported') return draft;
    const validated = validateExecutionPlan(draft?.plan || draft);
    return Object.freeze({ status: 'planned', plan: validated.plan, planHash: validated.planHash,
      capabilityEvidenceRef: draft?.capabilityEvidenceRef || null, configRevision: draft?.configRevision ?? null,
      bindingRevision: draft?.bindingRevision ?? null });
  }

  async submit(envelope) {
    const command = assertCommandEnvelope(envelope);
    if (command.command.kind !== 'submit') throw fail('COMMAND_INVALID', 'submit 只接受提交命令');
    let routed;
    try {
      routed = this._ownerFor(command.entrypoint, command.scopeRef, 'submit', command.logicalTarget, command.ownerNamespace);
    } catch (error) {
      if (error.code !== 'OWNER_UNAVAILABLE') throw error;
      return Object.freeze({
        status: 'acceptance-unknown',
        code: 'OWNER_UNAVAILABLE',
        requestId: command.requestId,
        idempotencyKey: command.idempotencyKey,
        retryWithSameDomain: true,
        createNew: false,
        reason: error.message,
      });
    }
    if (typeof routed.owner.resolvePlan !== 'function' || typeof routed.owner.submit !== 'function') return unsupported('submit');
    const authority = await this._authorize('submit', command.caller, command.scopeRef, routed.owner, null);
    const requestDigest = submitDigest(command);
    // The original acceptance belongs to the routed owner. Query it before
    // rebuilding a plan so a lost response, a config change or a new facade
    // process can never turn the same command into a different Run.
    if (typeof routed.owner.findAccepted === 'function') {
      let prior;
      try {
        prior = await routed.owner.findAccepted(Object.freeze({
          scopeRef: command.scopeRef,
          logicalTarget: command.logicalTarget,
          ownerNamespace: command.ownerNamespace,
          kind: 'submit',
          idempotencyKey: command.idempotencyKey,
          requestDigest,
        }));
      } catch (error) {
        return this._accepted({ status: 'acceptance-unknown', code: error?.code || 'OWNER_UNAVAILABLE' }, command, routed);
      }
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw fail('IDEMPOTENCY_CONFLICT');
        if (Number.isFinite(prior.expiresAt) && this.now() > prior.expiresAt) {
          throw fail('IDEMPOTENCY_EXPIRED_NEW_REQUEST_REQUIRED');
        }
        const rechecked = await this._authorize('submit', command.caller, command.scopeRef, routed.owner, null);
        if (authority.revision !== null && rechecked.revision !== authority.revision) throw fail('BOT_SERVICE_AUTHORITY_CHANGED');
        return this._accepted({ status: 'duplicate', acceptedRunRef: prior.acceptedRunRef,
          evidenceRef: prior.evidenceRef }, command, routed);
      }
    }
    let planDraft;
    try {
      planDraft = await routed.owner.resolvePlan(command.command.intent, Object.freeze({
        authority, phase: 'submit-recheck', caller: command.caller,
        entrypoint: command.entrypoint, scopeRef: command.scopeRef,
        logicalTarget: command.logicalTarget, ownerNamespace: command.ownerNamespace,
      }));
    } catch (error) {
      throw fail(error?.code || 'OWNER_UNAVAILABLE', error?.message || '原记录权威无法确认当前计划');
    }
    if (planDraft?.status === 'unsupported') return unsupported('submit');
    const validated = validateExecutionPlan(planDraft?.plan || planDraft);
    if (validated.planHash !== command.command.planHash) {
      throw fail('PLAN_STALE', '执行计划已变化，请重新预览后提交');
    }
    const rechecked = await this._authorize('submit', command.caller, command.scopeRef, routed.owner, null);
    if (authority.revision !== null && rechecked.revision !== authority.revision) throw fail('BOT_SERVICE_AUTHORITY_CHANGED');
    const accepted = await routed.owner.submit(Object.freeze({
      envelope: command,
      caller: command.caller,
      ownerKind: routed.ownerKind,
      ownerRef: routed.owner.ownerRef,
      plan: validated.plan,
      planHash: validated.planHash,
      requestDigest,
      authority: rechecked,
    }));
    return this._accepted(accepted, command, routed);
  }

  _accepted(accepted, command, routed) {
    if (accepted?.code === 'IDEMPOTENCY_CONFLICT') throw fail('IDEMPOTENCY_CONFLICT');
    if (accepted?.code === 'IDEMPOTENCY_EXPIRED_NEW_REQUEST_REQUIRED') throw fail('IDEMPOTENCY_EXPIRED_NEW_REQUEST_REQUIRED');
    if (!accepted || !['accepted', 'duplicate', 'acceptance-unknown'].includes(accepted.status)) {
      throw fail('ACCEPTANCE_INVALID', '原记录权威没有返回可核对的受理结果');
    }
    if (accepted.status === 'acceptance-unknown') {
      return Object.freeze({
        status: 'acceptance-unknown',
        code: accepted.code || 'ACCEPTANCE_UNKNOWN',
        requestId: command.requestId,
        idempotencyKey: command.idempotencyKey,
        ownerKind: routed.ownerKind,
        ownerRef: routed.owner.ownerRef,
        retryWithSameDomain: true,
        createNew: false,
        evidenceRef: accepted.evidenceRef || null,
      });
    }
    const ref = accepted.acceptedRunRef;
    if (!ref || !nonEmpty(ref.ownerRef) || !nonEmpty(ref.runId) || !revision(ref.generation)) {
      throw fail('ACCEPTANCE_INVALID', '受理引用无效');
    }
    if (ref.ownerRef !== routed.owner.ownerRef) throw fail('OWNER_ROUTE_MISMATCH', '受理引用没有落在原记录权威');
    return Object.freeze({
      status: accepted.status,
      acceptedRunRef: Object.freeze({
        ownerKind: routed.ownerKind,
        ownerRef: ref.ownerRef,
        runId: ref.runId,
        generation: ref.generation,
        revision: revision(ref.revision) ? ref.revision : null,
      }),
      requestId: command.requestId,
      idempotencyKey: command.idempotencyKey,
      duplicate: accepted.status === 'duplicate',
      createNew: false,
      evidenceRef: accepted.evidenceRef || null,
    });
  }

  async inspect(request = {}) {
    return this._read('inspect', request, 'inspect');
  }

  async observe(request = {}) {
    return this._read('observe', request, 'observe', [request.cursor, request.subscriber]);
  }

  async cancel(request = {}) {
    if (!request.envelope || request.envelope.command?.kind !== 'cancel') {
      throw fail('COMMAND_INVALID', 'cancel 必须绑定取消命令');
    }
    const command = assertCommandEnvelope(request.envelope);
    const runRef = assertRunRef({ ...request.runRef, ownerKind: request.runRef?.ownerKind });
    if (command.command.runId !== runRef.runId || command.command.generation !== runRef.generation) {
      throw fail('RUN_REF_MISMATCH', '取消命令与原运行不匹配');
    }
    return this._read('cancel', { ...request, caller: command.caller, entrypoint: command.entrypoint, runRef },
      'cancel', [command, { expectedRevision: command.expectedRevision }]);
  }

  async reconcile(request = {}) {
    return this._read('reconcile', request, 'reconcile');
  }

  async acknowledgeUnknown(request = {}) {
    if (!request.envelope || request.envelope.command?.kind !== 'acknowledge_unknown') {
      throw fail('COMMAND_INVALID', 'acknowledgeUnknown 必须绑定核销命令');
    }
    const command = assertCommandEnvelope(request.envelope);
    const runRef = assertRunRef(request.runRef);
    return this._read('acknowledgeUnknown', { ...request, caller: command.caller, entrypoint: command.entrypoint, runRef },
      'acknowledgeUnknown', [command, request.resolution]);
  }

  async respondApproval(request = {}) {
    if (!request.envelope || request.envelope.command?.kind !== 'respond_approval') {
      throw fail('COMMAND_INVALID', 'respondApproval 必须绑定审批命令');
    }
    const command = assertCommandEnvelope(request.envelope);
    const runRef = assertRunRef(request.runRef);
    if (command.command.runId !== runRef.runId || command.command.generation !== runRef.generation) {
      throw fail('RUN_REF_MISMATCH', '审批命令与原运行不匹配');
    }
    return this._read('respondApproval', { ...request, caller: command.caller, entrypoint: command.entrypoint, runRef },
      'respondApproval', [command, command.command.choice]);
  }

  async steer(request = {}) {
    if (!request.envelope || request.envelope.command?.kind !== 'steer') {
      throw fail('COMMAND_INVALID', 'steer 必须绑定更正命令');
    }
    const command = assertCommandEnvelope(request.envelope);
    const runRef = assertRunRef(request.runRef);
    if (command.command.runId !== runRef.runId || command.command.generation !== runRef.generation) {
      throw fail('RUN_REF_MISMATCH', '更正命令与原运行不匹配');
    }
    return this._read('steer', { ...request, caller: command.caller, entrypoint: command.entrypoint, runRef },
      'steer', [command, request.input]);
  }

  async close() {
    // The facade owns no durable records or native links. Closing it does not
    // cancel a Run, delete a session or delete cursors held by an owner.
    return Object.freeze({ ok: true, nativeLinksRetained: true, runsCanceled: 0, promptsSent: 0 });
  }
}

module.exports = { BotServiceFacade, submitDigest, assertCaller, assertRunRef };
