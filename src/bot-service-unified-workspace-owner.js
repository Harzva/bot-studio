'use strict';

const {
  ROUTER_VERSION,
  validateExecutionPlan,
  digest,
  resolveOwnerKind,
  classifyDispatchEvidence,
} = require('./bot-service-contract');

const fail = (code, message) => Object.assign(new Error(message || code), { code });
const nonEmpty = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const domainKeys = Object.freeze(['scopeRef', 'logicalTarget', 'ownerNamespace', 'kind', 'idempotencyKey']);
const PRE_COMMIT_REJECTIONS = new Set([
  'UW_WORKTREE_BUSY', 'UW_WORKTREE_INVALID', 'BOT_SERVICE_AUTHORITY_CHANGED',
  'BOT_SERVICE_PLAN_CHANGED', 'BOT_SERVICE_DENIED', 'OPERATION_CONFLICT',
  'WORKSPACE_ADMISSION_INVALID', 'UW_SCOPE_REVOKED', 'UW_THREAD_NOT_FOUND',
  'UW_INVALID_INPUT', 'SCOPE_DENIED',
]);
const sameDomain = (left, right) => domainKeys.every(key => left?.[key] === right?.[key]);
const unsupported = operation => Object.freeze({ status: 'unsupported', code: 'BOT_SERVICE_UNSUPPORTED',
  operation, promptCount: 0, dispatchCount: 0, keepLink: true });

function validAccepted(record, ownerKind, ownerRef) {
  const accepted = record?.acceptedCommand, ref = accepted?.acceptedRunRef;
  return !!accepted && accepted.schemaVersion === 1 && accepted.routerVersion === ROUTER_VERSION &&
    domainKeys.every(key => nonEmpty(accepted[key])) && accepted.kind === 'submit' &&
    hex(accepted.requestDigest) && hex(accepted.planHash) &&
    ref?.ownerKind === ownerKind && ref.ownerRef === ownerRef && nonEmpty(ref.runId) &&
    ref.generation === 0 && revision(ref.revision ?? 0);
}

function classifiedDispatch(run) {
  if (!run.dispatchEvidence || run.dispatchEvidence.trusted !== true) return null;
  const value = classifyDispatchEvidence(run.dispatchEvidence);
  return value.state;
}

function publicWorkspaceState(run, operation) {
  const terminal = ['done', 'failed', 'canceled', 'needs_review'].includes(run.status);
  const dispatchEvidence = classifiedDispatch(run);
  let dispatch = 'pending';
  if (dispatchEvidence) dispatch = dispatchEvidence;
  else if (terminal || operation?.steps?.some(step => step.status === 'dispatched')) dispatch = 'unknown';
  else if (run.status !== 'queued') dispatch = 'unknown';

  const terminalEvidence = run.nativeTerminalEvidence;
  const nativeTerminal = terminalEvidence?.trusted === true &&
    ['completed', 'failed', 'canceled', 'unknown'].includes(terminalEvidence.state) ? terminalEvidence.state :
    terminal ? 'unknown' : 'pending';
  if (terminalEvidence?.trusted === true && terminalEvidence.runId === run.id &&
      terminalEvidence.sessionId === run.nativeSessionId && terminalEvidence.turnId &&
      ['completed', 'failed', 'canceled'].includes(nativeTerminal)) dispatch = 'sent';
  const confirmed = run.status === 'done' && run.outputStatus === 'committed' &&
    operation?.status === 'confirmed' && Boolean(run.outputMessageId);
  return Object.freeze({
    status: run.status,
    revision: run.revision,
    outcome: Object.freeze({
      dispatch,
      nativeTerminal,
      hostDelivery: terminal ? (confirmed ? 'committed' : 'unknown') : 'pending',
      acceptance: 'pending',
      acknowledgedUnknown: run.unknownAcknowledged === true,
    }),
    errorCode: /^[A-Z][A-Z0-9_]{0,79}$/.test(run.error?.code || '') ? run.error.code : null,
  });
}

// The existing UnifiedWorkspaceService SQLite operations and Run tables are the
// only durable owner. This adapter owns no JSON ledger, queue, prompt, or
// executor closure; every method delegates to a private host-owned port.
class UnifiedWorkspaceBotServiceOwner {
  constructor({ service, ownerKind, ownerRef, scopeRef, logicalTarget, ownerNamespace,
    buildPlan, prepareAdmission } = {}) {
    if (!service || !nonEmpty(ownerKind) || !nonEmpty(ownerRef) || !nonEmpty(scopeRef) ||
        !nonEmpty(logicalTarget) || !nonEmpty(ownerNamespace) || typeof buildPlan !== 'function' ||
        typeof prepareAdmission !== 'function') throw fail('WORKSPACE_OWNER_PORT_REQUIRED');
    if (ownerKind !== resolveOwnerKind({ schemaVersion: 1, routerVersion: ROUTER_VERSION,
      entrypoint: 'workspace', scopeRef, kind: 'submit' })) throw fail('WORKSPACE_OWNER_ROUTE_INVALID');
    Object.assign(this, { service, ownerKind, ownerRef, scopeRef, logicalTarget, ownerNamespace,
      buildPlan, prepareAdmission });
  }

  _domain(domain) {
    if (!domain || !domainKeys.every(key => nonEmpty(domain[key])) || domain.kind !== 'submit' ||
        domain.scopeRef !== this.scopeRef || domain.logicalTarget !== this.logicalTarget ||
        domain.ownerNamespace !== this.ownerNamespace) throw fail('OWNER_SCOPE_MISMATCH');
  }

  describeCapabilities() {
    return Object.freeze({ entrypoint: 'workspace', durableOwner: 'workspace.db',
      submit: true, inspect: true, observe: true, cancel: true, reconcile: true,
      respondApproval: false, steer: false, acknowledgeUnknown: false,
      nativeTerminalRequiresTrustedEvent: true });
  }

  async findAccepted(domain) {
    this._domain(domain);
    const found = this.service.findAcceptedBotService(domain);
    if (!found) return null;
    if (!validAccepted({ acceptedCommand: found }, this.ownerKind, this.ownerRef) ||
        !sameDomain(found, domain)) throw fail('WORKSPACE_RECORD_INVALID');
    return Object.freeze({ requestDigest: found.requestDigest,
      acceptedRunRef: Object.freeze({ ...found.acceptedRunRef }),
      evidenceRef: 'workspace-operation:' + found.operationId });
  }

  async resolvePlan(intent, context = {}) {
    if (context.scopeRef !== this.scopeRef) throw fail('OWNER_SCOPE_MISMATCH');
    const draft = this.buildPlan(intent, context);
    if (draft && typeof draft.then === 'function') {
      Promise.resolve(draft).catch(() => {});
      throw fail('WORKSPACE_ASYNC_PLAN_UNSUPPORTED');
    }
    const validated = validateExecutionPlan(draft?.plan || draft);
    if (!validated.plan.intent || digest(validated.plan.intent) !== digest(intent)) {
      throw fail('PLAN_INTENT_MISMATCH');
    }
    return { status: 'planned', plan: validated.plan, planHash: validated.planHash };
  }

  async submit(payload = {}) {
    const envelope = payload.envelope, intent = envelope?.command?.intent, plan = validateExecutionPlan(payload.plan);
    this._domain({ ...envelope, kind: 'submit' });
    if (envelope.entrypoint !== 'workspace' || plan.plan.entrypoint !== 'workspace' ||
        payload.ownerKind !== this.ownerKind || payload.ownerRef !== this.ownerRef ||
        digest(plan.plan.intent) !== digest(intent) || plan.planHash !== payload.planHash ||
        plan.planHash !== envelope.command.planHash) throw fail('PLAN_INTENT_MISMATCH');

    const prepared = this.prepareAdmission({ plan: plan.plan, intent, envelope,
      authority: payload.authority, scopeRef: this.scopeRef });
    if (prepared && typeof prepared.then === 'function') {
      Promise.resolve(prepared).catch(() => {});
      throw fail('WORKSPACE_ASYNC_ADMISSION_UNSUPPORTED');
    }
    if (!prepared || typeof prepared.then === 'function' || Object.getPrototypeOf(prepared) !== Object.prototype ||
        !prepared.admission || !prepared.startInput || !hex(prepared.planHash)) {
      throw fail('WORKSPACE_ADMISSION_INVALID');
    }
    let result;
    try {
      result = this.service.startAdmittedBotService(prepared.startInput, prepared.admission);
    } catch (error) {
      // A committed operation is still authoritative even when a post-commit
      // side effect or response path failed. Never turn that into a new Run.
      let committed = null;
      let lookupFailed = false;
      try {
        committed = this.service.findAcceptedBotService(Object.fromEntries(domainKeys.map(key =>
          [key, key === 'kind' ? 'submit' : envelope[key]])), payload.requestDigest);
      } catch (_) {
        lookupFailed = true;
        this.service.botServiceAcceptanceBlocked = true;
      }
      if (committed) return { status: 'accepted', acceptedRunRef: committed.acceptedRunRef,
        evidenceRef: 'workspace-operation:' + committed.operationId };
      if (!lookupFailed && PRE_COMMIT_REJECTIONS.has(error?.code)) {
        throw error;
      }
      this.service.botServiceAcceptanceBlocked = true;
      return { status: 'acceptance-unknown', code: 'WORKSPACE_ACCEPTANCE_UNKNOWN' };
    }
    if (result?.duplicate) return { status: 'duplicate', acceptedRunRef: result.acceptedRunRef,
      evidenceRef: 'workspace-operation:' + result.operationId };
    return { status: 'accepted', acceptedRunRef: result.acceptedRunRef,
      evidenceRef: 'workspace-operation:' + result.operationId };
  }

  async _read(runRef, context = {}) {
    if (!runRef || runRef.ownerKind !== this.ownerKind || runRef.ownerRef !== this.ownerRef ||
        context.scopeRef !== this.scopeRef) throw fail('OWNER_MISMATCH');
    const value = this.service.readBotServiceRun(runRef, context.scopeRef, this.logicalTarget);
    if (!validAccepted({ acceptedCommand: value.accepted }, this.ownerKind, this.ownerRef)) {
      throw fail('WORKSPACE_RECORD_INVALID');
    }
    return value;
  }

  _snapshot(value) {
    return Object.freeze({ status: 'ok', runRef: Object.freeze({ ...value.accepted.acceptedRunRef,
      revision: value.run.revision }), state: publicWorkspaceState(value.run, value.operation), asOf: Date.now() });
  }

  async inspect(runRef, context) {
    return this._snapshot(await this._read(runRef, context));
  }

  async observe(runRef, cursor, subscriber, context) {
    const value = await this._read(runRef, context);
    return Object.freeze({ ...this._snapshot(value), cursor: 'workspace:' + value.run.id + ':' + value.run.revision,
      resync: true });
  }

  async cancel(runRef, command, options = {}, context = {}) {
    const value = await this._read(runRef, context), data = command?.command;
    if (!data || data.kind !== 'cancel' || data.runId !== runRef.runId || data.generation !== runRef.generation ||
        !revision(data.revision) || command.expectedRevision !== data.revision) throw fail('WORKSPACE_CANCEL_INVALID');
    if (['scopeRef', 'logicalTarget', 'ownerNamespace'].some(key => command[key] !== value.accepted[key])) {
      throw fail('OWNER_SCOPE_MISMATCH');
    }
    const current = this.service.cancelBotServiceRun(runRef, command, context.scopeRef, this.logicalTarget);
    return Object.freeze({ status: 'requested', terminalConfirmed: false,
      revision: current.run.revision, promptCount: 0, nativeLinksRetained: true,
      ...(current.duplicate === true ? { duplicate: true } : {}) });
  }

  async reconcile(runRef, context) {
    const value = await this._read(runRef, context);
    return Object.freeze({ status: 'observed', state: publicWorkspaceState(value.run, value.operation),
      promptCount: 0, createNew: false, replayAuthorized: false, nativeLinksRetained: true });
  }

  async acknowledgeUnknown() { return unsupported('acknowledgeUnknown'); }
  async respondApproval() { return unsupported('respondApproval'); }
  async steer() { return unsupported('steer'); }
}

module.exports = { UnifiedWorkspaceBotServiceOwner, publicWorkspaceState };
