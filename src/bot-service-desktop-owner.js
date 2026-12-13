'use strict';

const { validateExecutionPlan, digest } = require('./bot-service-contract');
const { submitDigest } = require('./bot-service-facade');
const fail = (code, message) => Object.assign(new Error(message || code), { code });
const nonEmpty = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const domainKeys = ['scopeRef', 'logicalTarget', 'ownerNamespace', 'kind', 'idempotencyKey'];
const sameDomain = (left, right) => domainKeys.every(key => left?.[key] === right?.[key]);
const unsupported = operation => Object.freeze({ status: 'unsupported', code: 'BOT_SERVICE_UNSUPPORTED', operation,
  promptCount: 0, dispatchCount: 0, keepLink: true });

function syncCheck(fn, request) {
  const value = fn(request);
  if (value && typeof value.then === 'function') {
    Promise.resolve(value).catch(() => {});
    throw fail('DESKTOP_ASYNC_GUARD_UNSUPPORTED');
  }
  if (value !== true) throw fail('DESKTOP_AUTHORITY_CHANGED');
}
function verifiedResult(result) {
  if (!result || result.integrity !== 'verified') throw fail('DESKTOP_INTEGRITY_UNCONFIRMED');
  return result;
}
function validRecord(record, ownerKind, scopeRef) {
  const a = record?.acceptedCommand, ref = a?.acceptedRunRef;
  return !!record && !!a && a.schema === 1 && a.routerVersion === 'openbot.bot-route.v1' &&
    domainKeys.every(key => nonEmpty(a[key])) && a.kind === 'submit' && a.scopeRef === scopeRef &&
    a.logicalTarget === 'bot:' + record.botId && hex(a.requestDigest) && hex(a.planHash) &&
    ref?.ownerRef === 'desktop-chat:owner' && ref.ownerKind === ownerKind && ref.runId === record.streamId &&
    ref.generation === 0 && ref.revision === 0 && revision(record.revision);
}
function matchesEvidence(proof, ref) {
  return proof?.trusted === true && proof.ownerRef === ref.ownerRef && proof.runId === ref.runId &&
    proof.generation === ref.generation && nonEmpty(proof.turnId) && nonEmpty(proof.evidenceRef);
}
function project(record) {
  const ref = record.acceptedCommand.acceptedRunRef;
  const binding = matchesEvidence(record.nativeBinding, ref) ? record.nativeBinding : null;
  const terminal = binding && matchesEvidence(record.terminalEvidence, ref) && record.terminalEvidence.turnId === binding.turnId &&
    ['completed', 'failed', 'canceled', 'unknown'].includes(record.terminalEvidence.state) ? record.terminalEvidence : null;
  const delivery = terminal?.state === 'completed' && matchesEvidence(record.deliveryEvidence, ref) &&
    record.deliveryEvidence.turnId === binding.turnId && ['committed', 'unknown'].includes(record.deliveryEvidence.state)
    ? record.deliveryEvidence : null;
  const ended = ['succeeded', 'failed', 'canceled', 'superseded', 'blocked', 'interrupted'].includes(record.status);
  return Object.freeze({ dispatch: terminal && terminal.state !== 'unknown' ? 'sent' : record.status === 'queued' ? 'pending' : 'unknown',
    nativeTerminal: terminal ? terminal.state : ended ? 'unknown' : 'pending',
    hostDelivery: delivery ? delivery.state : 'pending', acceptance: 'pending' });
}

// Only the injected, integrity-checked original DesktopSteering port can own
// an admission. This adapter has no run store, stream-id hash, or retry loop.
class DesktopBotServiceOwner {
  constructor({ ownerKind, scopeRef, port, getBot, buildPlan, prepareAdmission, checkAdmission, checkControl } = {}) {
    if (!nonEmpty(ownerKind) || !nonEmpty(scopeRef) || !port || ['findAccepted', 'accept', 'getRun'].some(key => typeof port[key] !== 'function') ||
        typeof getBot !== 'function' || typeof buildPlan !== 'function' || typeof prepareAdmission !== 'function' ||
        typeof checkAdmission !== 'function' || checkControl !== undefined && typeof checkControl !== 'function') throw fail('DESKTOP_OWNER_PORT_REQUIRED');
    Object.assign(this, { ownerKind, ownerRef: 'desktop-chat:owner', scopeRef, port, getBot, buildPlan, prepareAdmission, checkAdmission, checkControl });
  }
  _domain(domain) {
    if (!domain || domainKeys.some(key => !nonEmpty(domain[key])) || domain.kind !== 'submit' || domain.scopeRef !== this.scopeRef) throw fail('OWNER_SCOPE_MISMATCH');
  }
  _record(record) {
    if (!validRecord(record, this.ownerKind, this.scopeRef)) throw fail('DESKTOP_RECORD_INVALID');
    return record;
  }
  _target(intent, target) {
    if (!intent || !nonEmpty(intent.botId) || !nonEmpty(intent.sourceMessageId) || target !== 'bot:' + intent.botId) throw fail('DESKTOP_TARGET_MISMATCH');
    const bot = this.getBot(intent.botId);
    if (!bot || bot.id !== intent.botId) throw fail('BOT_REMOVED');
    return bot;
  }
  async findAccepted(domain) {
    this._domain(domain);
    const found = verifiedResult(await this.port.findAccepted(domain));
    if (found.status === 'absent') return null;
    if (found.status !== 'found') throw fail('DESKTOP_RECORD_INVALID');
    const record = this._record(found.record), accepted = record.acceptedCommand;
    if (!sameDomain(accepted, domain)) throw fail('DESKTOP_RECORD_INVALID');
    return Object.freeze({ requestDigest: accepted.requestDigest, acceptedRunRef: Object.freeze({ ...accepted.acceptedRunRef }),
      evidenceRef: 'desktop-steering:' + record.streamId });
  }
  async resolvePlan(intent, context = {}) {
    if (!intent || !nonEmpty(intent.botId) || !nonEmpty(intent.sourceMessageId)) return unsupported('resolvePlan');
    const snapshot = structuredClone(intent), bot = this.getBot(snapshot.botId);
    if (!bot || bot.id !== snapshot.botId) throw fail('BOT_REMOVED');
    const draft = await this.buildPlan({ intent: snapshot, bot, context, scopeRef: this.scopeRef });
    const plan = validateExecutionPlan(draft?.plan || draft);
    if (digest(plan.plan.intent) !== digest(snapshot)) throw fail('PLAN_INTENT_MISMATCH');
    return { status: 'planned', plan: plan.plan, planHash: plan.planHash,
      configRevision: draft?.configRevision ?? null, bindingRevision: draft?.bindingRevision ?? null };
  }
  async submit(payload = {}) {
    const envelope = payload.envelope, intent = envelope?.command?.intent, plan = validateExecutionPlan(payload.plan);
    this._domain({ ...envelope, kind: 'submit' });
    if (envelope.entrypoint !== 'chat' || plan.plan.entrypoint !== 'chat' || payload.ownerKind !== this.ownerKind || payload.ownerRef !== this.ownerRef ||
        digest(plan.plan.intent) !== digest(intent) || plan.planHash !== payload.planHash ||
        plan.planHash !== envelope.command.planHash || submitDigest(envelope) !== payload.requestDigest) throw fail('PLAN_INTENT_MISMATCH');
    const bot = this._target(intent, envelope.logicalTarget);
    const prepared = this.prepareAdmission({ plan: plan.plan, intent, bot, envelope, authority: payload.authority, scopeRef: this.scopeRef });
    if (prepared && typeof prepared.then === 'function') Promise.resolve(prepared).catch(() => {});
    if (!prepared || typeof prepared.then === 'function' || Object.getPrototypeOf(prepared) !== Object.prototype ||
        prepared.sourceMessageId !== intent.sourceMessageId || !hex(prepared.instructionHash) || typeof prepared.executor !== 'function') throw fail('DESKTOP_ADMISSION_INVALID');
    let commitCalls = 0, commitError;
    const guard = phase => {
      if (!['initial', 'commit', 'launch'].includes(phase)) throw fail('DESKTOP_ADMISSION_INVALID');
      const current = this._target(intent, envelope.logicalTarget);
      try { syncCheck(this.checkAdmission, { phase, plan: plan.plan, intent, bot: current, envelope, authority: payload.authority }); }
      catch (error) { if (phase === 'commit') commitError = error; throw error; }
      if (phase === 'commit') commitCalls++;
      return true;
    };
    guard('initial');
    const domain = Object.fromEntries(domainKeys.map(key => [key, key === 'kind' ? 'submit' : envelope[key]]));
    let result;
    try { result = verifiedResult(await this.port.accept({ domain, ownerKind: this.ownerKind, requestDigest: payload.requestDigest,
      planHash: plan.planHash, botId: bot.id, sourceMessageId: prepared.sourceMessageId, instructionHash: prepared.instructionHash,
      ...(prepared.preferredStreamId === undefined ? {} : { preferredStreamId: prepared.preferredStreamId }),
      ...(prepared.requestId === undefined ? {} : { requestId: prepared.requestId }), executor: prepared.executor, guard })); }
    catch (error) {
      if (commitError) throw commitError;
      return { status: 'acceptance-unknown', code: error?.code || 'DESKTOP_ACCEPTANCE_UNKNOWN' };
    }
    if (result.status === 'conflict') return { status: 'conflict', code: 'IDEMPOTENCY_CONFLICT' };
    if (result.status === 'rejected' && result.noCommit === true &&
        ['DESKTOP_STREAM_CONFLICT', 'DESKTOP_REQUEST_CONFLICT'].includes(result.code)) throw fail(result.code);
    if (!['accepted', 'duplicate'].includes(result.status)) return { status: 'acceptance-unknown', code: 'DESKTOP_ACCEPTANCE_UNKNOWN' };
    let record;
    try { record = this._record(result.record); } catch (_) { return { status: 'acceptance-unknown', code: 'DESKTOP_RECORD_INVALID' }; }
    const accepted = record.acceptedCommand;
    if (!sameDomain(accepted, domain) || accepted.requestDigest !== payload.requestDigest || accepted.planHash !== plan.planHash ||
        record.sourceMessageId !== intent.sourceMessageId || record.instructionHash !== prepared.instructionHash ||
        result.status === 'accepted' && prepared.preferredStreamId !== undefined && record.streamId !== prepared.preferredStreamId ||
        result.status === 'accepted' && prepared.requestId !== undefined && record.requestId !== prepared.requestId ||
        result.status === 'accepted' && commitCalls !== 1) return { status: 'acceptance-unknown', code: 'DESKTOP_RECORD_INVALID' };
    return { status: result.status, acceptedRunRef: { ...accepted.acceptedRunRef }, evidenceRef: 'desktop-steering:' + record.streamId };
  }
  async _read(runRef, context = {}) {
    if (!runRef || runRef.ownerKind !== this.ownerKind || runRef.ownerRef !== this.ownerRef ||
        !nonEmpty(runRef.runId) || runRef.generation !== 0 || context.scopeRef !== this.scopeRef) throw fail('OWNER_MISMATCH');
    const found = verifiedResult(await this.port.getRun(runRef));
    if (found.status !== 'found') throw fail('DESKTOP_RUN_NOT_FOUND');
    const record = this._record(found.record);
    if (record.streamId !== runRef.runId || record.acceptedCommand.acceptedRunRef.generation !== runRef.generation) throw fail('OWNER_MISMATCH');
    return record;
  }
  _snapshot(record) {
    return Object.freeze({ status: record.status, revision: record.revision, outcome: project(record),
      errorCode: /^[A-Z][A-Z0-9_]{0,79}$/.test(record.error?.code || '') ? record.error.code : null });
  }
  async inspect(runRef, context) {
    const record = await this._read(runRef, context);
    return Object.freeze({ status: 'ok', runRef: Object.freeze({ ...record.acceptedCommand.acceptedRunRef, revision: record.revision }),
      state: this._snapshot(record), asOf: Date.now() });
  }
  async observe(runRef, cursor, subscriber, context) {
    const record = await this._read(runRef, context);
    return Object.freeze({ status: 'ok', snapshot: this._snapshot(record), cursor: 'desktop:' + record.streamId + ':' + record.revision,
      resync: true, asOf: Date.now() });
  }
  async cancel(runRef, command, options = {}, context = {}) {
    const record = await this._read(runRef, context), data = command?.command;
    if (!data || data.kind !== 'cancel' || data.runId !== runRef.runId || data.generation !== runRef.generation ||
        !revision(data.revision) || command.expectedRevision !== data.revision) throw fail('DESKTOP_CONTROL_INVALID');
    if (['scopeRef', 'logicalTarget', 'ownerNamespace'].some(key => command[key] !== record.acceptedCommand[key])) throw fail('OWNER_SCOPE_MISMATCH');
    if (typeof this.port.cancel !== 'function' || typeof this.checkControl !== 'function') return unsupported('cancel');
    let guardError;
    const guard = () => {
      try { syncCheck(this.checkControl, { action: 'cancel', runRef, authority: context.authority,
        scopeRef: context.scopeRef, record: this._snapshot(record) }); }
      catch (error) { guardError = error; throw error; }
      return true;
    };
    let result;
    try { result = verifiedResult(await this.port.cancel({ runRef, expectedRevision: data.revision, guard })); }
    catch (error) {
      if (guardError && error?.code !== 'DESKTOP_CONTROL_UNCERTAIN') throw guardError;
      return { status: 'unknown', code: error?.code || 'DESKTOP_CANCEL_UNKNOWN', terminalConfirmed: false, promptCount: 0 };
    }
    const latest = this._record(result.record);
    if (latest.streamId !== runRef.runId) throw fail('OWNER_MISMATCH');
    if (result.status === 'stale') return { status: 'stale', code: 'STALE_REVISION', revision: latest.revision, promptCount: 0 };
    if (result.status === 'terminal') return { status: 'terminal', revision: latest.revision, outcome: project(latest), promptCount: 0 };
    if (result.status !== 'requested') return { status: 'unknown', code: 'DESKTOP_CANCEL_UNKNOWN', terminalConfirmed: false, promptCount: 0 };
    return { status: 'requested', revision: latest.revision, terminalConfirmed: false, promptCount: 0 };
  }
  async reconcile(runRef, context) {
    const record = await this._read(runRef, context);
    return Object.freeze({ status: 'observed', state: this._snapshot(record), promptCount: 0, createNew: false, replayAuthorized: false });
  }
}
module.exports = { DesktopBotServiceOwner, projectDesktopOutcome: project };
