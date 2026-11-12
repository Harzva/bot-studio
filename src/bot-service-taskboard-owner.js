'use strict';

const { validateExecutionPlan, digest } = require('./bot-service-contract');
const { projectFourAxisOutcome } = require('./bot-service-workspace-owner');
const fail = (code, message) => Object.assign(new Error(message || code), { code });
const nonEmpty = value => typeof value === 'string' && value.length > 0 && value.length <= 512;

function publicTaskState(task) {
  return Object.freeze({ status: task.status, completionStatus: task.completionStatus || null,
    errorCode: task.errorCode || null, startedAt: task.startedAt || null, endedAt: task.endedAt || null,
    revision: Number.isSafeInteger(task.revision) ? task.revision : 0,
    resultPending: task.resultPending === true, outcome: projectFourAxisOutcome(task) });
}

// The existing TaskBoard is the only scheduler and durable task owner. The
// host must construct a task from current trusted binding/settings after the
// final authority check; caller-supplied task fields cannot select a runtime.
class TaskBoardBotServiceOwner {
  constructor({ ownerKind, board, getBot, buildPlan, prepareAdmission } = {}) {
    if (!nonEmpty(ownerKind) || !board || ['accept', 'findAccepted', 'get', 'cancel'].some(k => typeof board[k] !== 'function') ||
        typeof getBot !== 'function' || typeof buildPlan !== 'function' || typeof prepareAdmission !== 'function') throw fail('TASKBOARD_OWNER_INVALID');
    Object.assign(this, { ownerKind, ownerRef: 'taskboard:owner', board, getBot, buildPlan, prepareAdmission });
  }
  _own(runRef, context = {}) {
    if (!runRef || runRef.ownerKind !== this.ownerKind || runRef.ownerRef !== this.ownerRef) throw fail('OWNER_MISMATCH');
    const task = this.board.get(runRef.runId), accepted = task?.acceptedCommand;
    if (!accepted || task.runId !== runRef.runId || accepted.acceptedRunRef?.ownerKind !== this.ownerKind) throw fail('TASK_NOT_FOUND');
    if (accepted.acceptedRunRef.generation !== runRef.generation) throw fail('TASK_GENERATION_MISMATCH');
    if (context.scopeRef && accepted.scopeRef !== context.scopeRef) throw fail('OWNER_SCOPE_MISMATCH');
    return task;
  }
  async findAccepted(domain) {
    const record = this.board.findAccepted(domain);
    return record ? Object.freeze({ requestDigest: record.requestDigest,
      ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
      acceptedRunRef: Object.freeze({ ...record.acceptedRunRef }),
      evidenceRef: 'task:' + record.acceptedRunRef.runId + ':accepted' }) : null;
  }
  async resolvePlan(intent, context = {}) {
    if (!intent || !intent.task || !nonEmpty(intent.task.botId)) return { status: 'unsupported', code: 'TASK_INTENT_REQUIRED', promptCount: 0 };
    const bot = this.getBot(intent.task.botId);
    if (!bot || bot.id !== intent.task.botId) throw fail('BOT_REMOVED');
    const built = await this.buildPlan({ intent, bot, context });
    const validated = validateExecutionPlan(built?.plan || built);
    if (!validated.plan.intent || digest(validated.plan.intent) !== digest(intent)) throw fail('PLAN_INTENT_MISMATCH');
    return { status: 'planned', plan: validated.plan, planHash: validated.planHash,
      configRevision: built?.configRevision ?? null, bindingRevision: built?.bindingRevision ?? null };
  }
  async submit(payload) {
    const { plan, envelope } = payload || {};
    const intent = envelope?.command?.intent;
    if (!plan?.intent?.task || !intent || digest(plan.intent) !== digest(intent)) throw fail('PLAN_INTENT_MISMATCH');
    const bot = this.getBot(intent.task.botId);
    if (!bot || bot.id !== intent.task.botId) throw fail('BOT_REMOVED');
    // This callback must synchronously revalidate current binding, policy and
    // authority revision, and construct the task from trusted host settings.
    const taskInput = this.prepareAdmission({ plan, intent, bot, envelope, authority: payload.authority });
    if (!taskInput || typeof taskInput.then === 'function' || Object.getPrototypeOf(taskInput) !== Object.prototype || taskInput.botId !== bot.id) throw fail('TASK_ADMISSION_INVALID');
    return this.board.accept({ scopeRef: envelope.scopeRef, logicalTarget: envelope.logicalTarget,
      ownerNamespace: envelope.ownerNamespace, kind: 'submit', idempotencyKey: envelope.idempotencyKey,
      requestDigest: payload.requestDigest, planHash: payload.planHash, ownerKind: this.ownerKind,
      routerVersion: envelope.routerVersion, taskInput });
  }
  async inspect(runRef, context) {
    const task = this._own(runRef, context);
    return Object.freeze({ status: 'ok', runRef: Object.freeze({ ownerKind: this.ownerKind, ownerRef: this.ownerRef,
      runId: task.runId, generation: runRef.generation, revision: task.revision || 0 }), state: publicTaskState(task), asOf: Date.now() });
  }
  async observe(runRef, cursor, subscriber, context) {
    const task = this._own(runRef, context);
    return Object.freeze({ status: 'ok', snapshot: publicTaskState(task), cursor: 'task:' + task.id + ':' + (task.revision || 0), resync: true, asOf: Date.now() });
  }
  async cancel(runRef, command, options = {}, context) {
    const task = this._own(runRef, context), data = command?.command;
    if (!data || data.kind !== 'cancel' || data.runId !== runRef.runId || data.generation !== runRef.generation ||
        !Number.isSafeInteger(data.revision) || data.revision < 0 || command.expectedRevision !== data.revision) throw fail('TASK_CANCEL_INVALID');
    const commandId = typeof command.commandId === 'string' && command.commandId ? command.commandId
      : (typeof command.idempotencyKey === 'string' && command.idempotencyKey ? command.idempotencyKey : null);
    const inputDigest = digest({ kind: 'cancel', commandId, runId: data.runId,
      generation: data.generation, revision: data.revision });
    const result = this.board.cancel(runRef.runId, { expectedRevision: data.revision, commandId, inputDigest });
    if (!result?.ok) throw fail(result?.code || 'TASK_CANCEL_REFUSED', result?.message);
    return Object.freeze({ status: 'requested', terminalConfirmed: false, revision: task.revision, promptCount: 0,
      ...(result.duplicate === true ? { duplicate: true } : {}) });
  }
  async reconcile(runRef, context) {
    const task = this._own(runRef, context);
    return Object.freeze({ status: 'unknown', code: 'TRUSTED_RECONCILIATION_REQUIRED', state: publicTaskState(task), promptCount: 0, createNew: false });
  }
}
module.exports = { TaskBoardBotServiceOwner, publicTaskState };
