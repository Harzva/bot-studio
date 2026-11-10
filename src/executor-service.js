'use strict';

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { ExecutorDependencies } = require('./executor-dependencies');
const { leaseExecution } = require('./executor-task-trace');
const clone = value => structuredClone(value);
// 面向用户的错误码人话对照：聊天界面渲染 error.message，未显式传 message 的
// 拒绝按此表给出可读原因（错误码保持不变，供程序判断与测试使用）。
const FRIENDLY = Object.freeze({
  EXECUTOR_DENIED: '执行被权限策略拒绝：该操作超出此 Bot 的授权范围。可在设置中核对 Bot 权限后重试。',
  EXECUTOR_STALE_REVISION: '该 Bot 的执行配置已变更（绑定版本过期）；请刷新或重新选择后再试。',
  EXECUTOR_BUSY: '该 Bot 正在执行其他任务；请等待完成后再派发。',
  EXECUTOR_DRAIN_PENDING: '该 Bot 还有正在收尾的依赖任务；稍候再试。',
  EXECUTOR_INVALID_INPUT: '执行请求无效：请核对派发参数后重试。',
  EXECUTOR_STATE_INVALID: '执行器状态无法读取；请重启应用后再试，反复出现请反馈。',
  EXECUTOR_BINDING_INVALID: '执行器绑定数据无效：请重新绑定该 Bot 的执行器。',
  EXECUTOR_REQUEST_CONFLICT: '相同请求标识但内容不同：请更换请求标识后重试。',
  EXECUTOR_CHECKPOINT_INVALID: '执行检查点数据无效：已停止以保护任务状态。',
  EXECUTOR_HOST_REQUIRED: '执行器宿主未正确初始化：请重启应用。',
  EXECUTOR_AUTHORITY_CHANGED: 'Bot 的账号身份已变化，原会话不能继续；请重新绑定后派发。',
  EXECUTOR_BINDING_MIGRATION_REQUIRED: '该 Bot 绑定了工程工作区，需要先完成工程绑定迁移。',
  EXECUTOR_REVIEW_PROOF_INVALID: '恢复凭据无效：无法证明其对应未知结果的原始任务；已停止。',
  BOT_REMOVED: '该 Bot 已被删除。',
  ABORTED: '执行已取消。',
});
const fail = (code, message) => Object.assign(new Error(message ?? FRIENDLY[code] ?? code), { code });
const unknownOutcomeMessage = bot =>
  `上一轮执行结果未知：Bot「${bot.name || bot.id}」上一轮执行的实际结果尚未核对。为避免重复执行，本轮未开始，也不会自动重发。请先核查原任务的实际结果，再点击聊天输入区的执行器名称，在「切换执行器」中填写「核对记录」、勾选已检查实际结果，然后点击「记录核对结果」。`;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision = value => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);
function sync(value, code = 'EXECUTOR_HOST_REQUIRED') {
  if (value && typeof value.then === 'function') { Promise.resolve(value).catch(() => {}); throw fail(code); }
  return value;
}
function snapshot(value) {
  let bytes;
  try { bytes = JSON.stringify(value); } catch (_) { throw fail('EXECUTOR_CHECKPOINT_INVALID'); }
  if (!bytes || Buffer.byteLength(bytes) > 512 * 1024 || !value || typeof value !== 'object' || Array.isArray(value)) throw fail('EXECUTOR_CHECKPOINT_INVALID');
  return JSON.parse(bytes);
}

/** Host-owned admission and durable outcomes, shared by all execution engines.
 * The host commits binding and outcome in its existing bots.json transaction.
 * No task is replayed, and an abort never proves an external effect did not run.
 */
class ExecutorService {
  constructor({ catalog, getState, commitState, isBusy = () => false, authorize = () => false,
    checkpoint, execute, closeSessions = async () => {}, reviewOutcome = async () => {}, describeReadOnlyRun = () => null, projectBinding, projectCompletion, now = Date.now, dependencyDrainTimeoutMs = 5000 } = {}) {
    if (!catalog || typeof catalog.preflight !== 'function' ||
        [getState, commitState, isBusy, authorize, checkpoint, closeSessions, reviewOutcome, describeReadOnlyRun, now].some(fn => typeof fn !== 'function') ||
        execute !== undefined && typeof execute !== 'function' || projectBinding !== undefined && typeof projectBinding !== 'function' || projectCompletion !== undefined && typeof projectCompletion !== 'function' ||
        !Number.isSafeInteger(dependencyDrainTimeoutMs) || dependencyDrainTimeoutMs < 1 || dependencyDrainTimeoutMs > 60000) throw fail('EXECUTOR_HOST_REQUIRED');
    Object.assign(this, { catalog, getState, commitState, isBusy, authorize, checkpoint, execute, closeSessions, reviewOutcome, describeReadOnlyRun, projectBinding, projectCompletion, now, dependencyDrainTimeoutMs });
    this.active = new Map(); this.faults = new Map(); this.dependencies = new Map();
  }

  _bot(botId) {
    if (!validBotId(botId)) throw fail('EXECUTOR_INVALID_INPUT');
    const state = this.getState();
    if (!state || !Array.isArray(state.bots)) throw fail('EXECUTOR_STATE_INVALID');
    const bot = state.bots.find(row => row.id === botId);
    if (!bot) throw fail('BOT_REMOVED');
    return bot;
  }

  _binding(bot) {
    if (bot.executorBinding !== undefined) {
      const b = bot.executorBinding;
      if (!b || b.schema !== 1 || !identifier(b.executorId) || !revision(b.revision) || !revision(b.generation) ||
          ![null, 'cli', 'acp', ...(b.executorId.startsWith('agui:') ? ['agui'] : []), ...(b.executorId === 'agent:codex' ? ['appserver'] : [])].includes(b.transport) || typeof b.model !== 'string' ||
          b.codexHomeId !== undefined && (b.executorId !== 'agent:codex' || b.transport !== 'appserver' || typeof b.codexHomeId !== 'string' || !/^[a-f0-9]{12}$/.test(b.codexHomeId) || typeof b.codexHomeIdentity !== 'string' || !/^\d+:\d+$/.test(b.codexHomeIdentity)) ||
          b.codexHomeId === undefined && b.codexHomeIdentity !== undefined) throw fail('EXECUTOR_BINDING_INVALID');
      if (b.executorId.startsWith('agui:') ? (!/^agui:[a-f0-9]{16}$/.test(b.executorId) || b.transport !== 'agui' || b.model !== '' || b.connectionId !== b.executorId.slice(5) || !revision(b.connectionRevision) || Object.keys(b).some(key => !['schema', 'executorId', 'transport', 'model', 'connectionId', 'connectionRevision', 'revision', 'generation'].includes(key))) : (b.connectionId !== undefined || b.connectionRevision !== undefined)) throw fail('EXECUTOR_BINDING_INVALID');
      return clone(b);
    }
    const project = this.catalog.bindingForBot || require('./executor-catalog').executorBindingFromBot;
    const b = project.call(this.catalog, bot);
    if (!b || !identifier(b.executorId)) throw fail('EXECUTOR_BINDING_INVALID');
    return { schema: 1, executorId: b.executorId, transport: b.transport || null, model: b.model || '', ...(b.connectionId ? { connectionId: b.connectionId, connectionRevision: b.connectionRevision } : {}), revision: 0, generation: 0 };
  }

  binding(botId) { return this._binding(this._bot(botId)); }

  _outcome(bot) {
    const state = bot.executorState;
    if (state === undefined) return { status: 'idle' };
    if (!state || !['idle', 'running', 'unknown'].includes(state.status) ||
        state.status !== 'idle' && !identifier(state.runId)) throw fail('EXECUTOR_STATE_INVALID');
    if (state.status === 'running' && this.active.get(bot.id)?.runId !== state.runId) {
      return { ...clone(state), status: 'unknown', reason: 'EXECUTOR_RESTART_INTERRUPTED' };
    }
    return clone(state);
  }

  inspect(botId) {
    const bot = this._bot(botId);
    const pendingDependencies = this.dependencies.get(botId)?.pendingCount || 0;
    return { botId, binding: this._binding(bot), state: this._outcome(bot), busy: this.active.has(botId) || pendingDependencies > 0,
      ...(pendingDependencies ? { pendingDependencies } : {}),
      ...(this.faults.has(botId) ? { fault: this.faults.get(botId) } : {}) };
  }

  _identity(bot) {
    return digest([this._securityIdentity(bot), bot.settingsRevision]);
  }

  _securityIdentity(bot) {
    return digest([this._binding(bot), bot.agent, bot.harness, bot.model, bot.providerId,
      bot.permissionRevision, bot.toolsEnabled, bot.containerEnabled,
      bot.executionLocation, bot.nodeHostId, bot.workspaceBinding, bot.agentWorkspaceProfile, bot.agentWorkspaceNeedsSetup]);
  }

  _authorize(action, bot, binding, request, phase) {
    if (sync(this.authorize(action, { bot: clone(bot), binding: clone(binding), request, phase })) !== true) throw fail('EXECUTOR_DENIED');
  }

  _assertReady(bot, expectedRevision) {
    if (this.faults.has(bot.id)) throw fail(this.faults.get(bot.id));
    const binding = this._binding(bot);
    if (expectedRevision !== undefined && (!revision(expectedRevision) || expectedRevision !== binding.revision)) throw fail('EXECUTOR_STALE_REVISION');
    if (this._outcome(bot).status !== 'idle') throw fail('EXECUTOR_OUTCOME_UNKNOWN', unknownOutcomeMessage(bot));
    return binding;
  }

  // This proof comes only from the trusted host's live Supervisor/TaskBoard.
  // Caller options or persisted task flags alone never grant recovery.
  _readOnlyProof(options, bot) {
    const value = sync(this.describeReadOnlyRun(options));
    if (value == null) return null;
    if (value.kind !== 'supervision-text-review' || !identifier(value.missionId) ||
        value.taskId !== options.runId || value.ownerBotId !== bot.id ||
        typeof value.authority !== 'string' || !/^[a-f0-9]{64}$/.test(value.authority) ||
        value.retryOf !== null && !identifier(value.retryOf) || typeof value.interrupted !== 'boolean') throw fail('EXECUTOR_REVIEW_PROOF_INVALID');
    const binding = this._binding(bot);
    if (!['dsh', 'pi', 'legacy'].includes(binding.executorId) || binding.transport !== null) throw fail('EXECUTOR_REVIEW_PROOF_INVALID');
    return { kind: value.kind, missionId: value.missionId, taskId: value.taskId, ownerBotId: value.ownerBotId,
      authority: value.authority, retryOf: value.retryOf, interrupted: value.interrupted, identity: this._identity(bot) };
  }

  _sameReview(prior, proof, runId) {
    return prior?.kind === 'supervision-text-review' && prior.taskId === runId &&
      prior.missionId === proof.missionId && prior.ownerBotId === proof.ownerBotId &&
      prior.authority === proof.authority && prior.identity === proof.identity;
  }

  canRetryReadOnly(options) {
    try {
      if (this.active.has(options.botId) || this.dependencies.get(options.botId)?.pendingCount || this.faults.has(options.botId)) return false;
      const bot = this._bot(options.botId), proof = this._readOnlyProof(options, bot), state = this._outcome(bot);
      if (!proof?.interrupted) return false;
      // A queued review interrupted before acquiring a lease has no ambiguous
      // executor work to release. Unknown work needs its matching stored proof.
      return state.status === 'idle' || state.status === 'unknown' && state.runId === options.runId &&
        this._sameReview(state.readOnlyReview, proof, options.runId);
    } catch (_) { return false; }
  }

  _admitRun(bot, options, proof) {
    const state = this._outcome(bot);
    if (state.status === 'idle') return this._assertReady(bot, options.expectedRevision);
    if (this.faults.has(bot.id)) throw fail(this.faults.get(bot.id));
    const binding = this._binding(bot);
    if (options.expectedRevision !== undefined && options.expectedRevision !== binding.revision) throw fail('EXECUTOR_STALE_REVISION');
    if (state.status !== 'unknown' || !proof || proof.interrupted || proof.taskId === state.runId ||
        proof.retryOf !== state.runId || !this._sameReview(state.readOnlyReview, proof, state.runId)) throw fail('EXECUTOR_OUTCOME_UNKNOWN', proof
      ? `恢复被拒绝：受信任宿主提供的只读验收恢复凭据不满足 Bot「${bot.name || bot.id}」未知结果原始任务的恢复条件，本次运行未开始。请核对原任务的恢复入口；如需人工处理，请先核查实际结果，再通过「切换执行器」中的「记录核对结果」完成核对。`
      : unknownOutcomeMessage(bot));
    // Remain unknown until the new running checkpoint commits under this claim.
    return binding;
  }

  _save(botId, update) {
    const state = this.getState(), bot = this._bot(botId);
    const next = { ...clone(state), bots: state.bots.map(row => row.id === botId ? update(clone(bot)) : clone(row)) };
    let result;
    try { result = sync(this.commitState(next)); }
    catch (error) { this.faults.set(botId, 'EXECUTOR_COMMIT_UNKNOWN'); throw fail('EXECUTOR_COMMIT_UNKNOWN', '执行状态落盘失败，无法确认任务结果；已停止以避免重复执行。请检查磁盘状态后人工核查。'); }
    if (result?.ok !== true) { this.faults.set(botId, 'EXECUTOR_COMMIT_UNKNOWN'); throw fail('EXECUTOR_COMMIT_UNKNOWN', '执行状态落盘失败，无法确认任务结果；已停止以避免重复执行。请检查磁盘状态后人工核查。'); }
    return this._bot(botId);
  }

  _claim(botId, kind) {
    this._bot(botId);
    if (this.active.has(botId)) throw fail('EXECUTOR_BUSY');
    if (this.dependencies.get(botId)?.pendingCount) throw fail('EXECUTOR_DRAIN_PENDING');
    const op = { kind, controller: new AbortController(), runId: null, completion: null };
    if (kind === 'run') {
      op.dependencies = new ExecutorDependencies(() => {
        if (op.released && this.dependencies.get(botId) === op.dependencies) this.dependencies.delete(botId);
      });
      this.dependencies.set(botId, op.dependencies);
    }
    this.active.set(botId, op);
    return op;
  }

  _release(botId, op) {
    op.released = true;
    if (this.active.get(botId) === op) this.active.delete(botId);
    if (op.dependencies && !op.dependencies.pendingCount && this.dependencies.get(botId) === op.dependencies) this.dependencies.delete(botId);
  }

  _guard(botId, identity, op, action, request) {
    if (op.controller.signal.aborted) throw fail('ABORTED');
    if (this.active.get(botId) !== op || this.faults.has(botId)) throw fail('EXECUTOR_BUSY');
    const current = this._bot(botId);
    if (this._identity(current) !== identity) throw fail('EXECUTOR_AUTHORITY_CHANGED');
    const binding = this._binding(current);
    if (binding.transport === 'agui' && ['run', 'settle'].includes(action)) this.catalog.assertAguiConnection(binding.connectionId, binding.connectionRevision);
    this._authorize(action, current, binding, request, 'recheck');
    if (op.controller.signal.aborted) throw fail('ABORTED');
    return true;
  }

  async recover() {
    const ids = this.getState().bots.filter(bot => bot.executorState?.status === 'running' && !this.active.has(bot.id)).map(bot => bot.id);
    for (const id of ids) this._save(id, bot => ({ ...bot, executorState: { ...bot.executorState,
      status: 'unknown', reason: 'EXECUTOR_RESTART_INTERRUPTED', updatedAt: this.now() } }));
    return ids.map(id => this.inspect(id));
  }

  switch(request) {
    let op;
    try {
      if (!request || !revision(request.expectedRevision) || !identifier(request.executorId) || !identifier(request.requestId)) throw fail('EXECUTOR_INVALID_INPUT');
      request = clone(request); op = this._claim(request.botId, 'switch');
    } catch (error) { return Promise.reject(error); }
    op.completion = this._switch(request, op).finally(() => this.active.delete(request.botId))
      .then(result => ({ ...result, ...this.inspect(request.botId) }));
    return op.completion;
  }

  async _switch(request, op) {
    const { botId } = request;
    const bot = this._bot(botId), inputHash = digest(request), prior = bot.executorState?.switchReceipt;
    this._assertReady(bot);
    if (prior?.requestId === request.requestId) {
      if (prior.inputHash !== inputHash) throw fail('EXECUTOR_REQUEST_CONFLICT');
      this._authorize('switch', bot, this._binding(bot), request, 'duplicate');
      return { ok: true, ...this.inspect(botId), duplicate: true };
    }
    const binding = this._assertReady(bot, request.expectedRevision);
    if (sync(this.isBusy(botId))) throw fail('EXECUTOR_BUSY');
    if (bot.workspaceBinding && !this.projectBinding) throw fail('EXECUTOR_BINDING_MIGRATION_REQUIRED');
    const identity = this._identity(bot), guard = () => this._guard(botId, identity, op, 'switch', request);
    guard();
    const prepared = await this.catalog.preflight({ executorId: request.executorId,
      ...(request.model !== undefined ? { model: request.model } : {}), ...(request.transport !== undefined ? { transport: request.transport } : {}),
      ...(request.codexHomeId !== undefined ? { codexHomeId: request.codexHomeId } : {}) }, { purpose: 'switch', bot: clone(bot) });
    guard();
    const files = snapshot(await this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard })); guard();
    await this._drain(botId, op); guard();
    if (sync(this.isBusy(botId))) throw fail('EXECUTOR_BUSY');
    const nextBinding = { schema: 1, executorId: prepared.id, transport: prepared.transport || null,
      model: prepared.agent ? prepared.agent.model || '' : prepared.model || '',
      ...(prepared.connection ? { connectionId: prepared.connection.id, connectionRevision: prepared.connection.revision } : {}),
      ...(prepared.codexHome ? { codexHomeId: prepared.codexHome.id, codexHomeIdentity: prepared.codexHome.identity } : {}), revision: binding.revision + 1, generation: binding.generation + 1 };
    const at = this.now();
    this._save(botId, current => {
      guard();
      if (prepared.connection) this.catalog.assertAguiConnection(prepared.connection.id, prepared.connection.revision);
      const projected = this.projectBinding ? sync(this.projectBinding(clone(current), prepared))
        : { ...current, agent: prepared.agent ? clone(prepared.agent) : null, harness: prepared.harness || '', model: prepared.model,
          ...(prepared.kind === 'agui' ? { providerId: '', toolsEnabled: false, containerEnabled: false } : {}) };
      if (!projected || projected.id !== botId) throw fail('EXECUTOR_BINDING_INVALID');
      return { ...projected, executorBinding: nextBinding, executorState: { ...current.executorState, status: 'idle',
        checkpoint: files, updatedAt: at, switchReceipt: { requestId: request.requestId, inputHash, from: binding.executorId, to: nextBinding.executorId, at } } };
    });
    return { ok: true, ...this.inspect(botId), duplicate: false };
  }

  run(options, executeOverride) {
    let op;
    try { op = this._claim(options?.botId, 'run'); }
    catch (error) { return Promise.reject(error); }
    op.completion = this._run({ ...options }, op, executeOverride || this.execute).finally(() => this._release(options.botId, op));
    return op.completion;
  }

  async _run(options, op, execute) {
    const { botId } = options;
    let started = false, savedRunning = false, removeAbort = () => {};
    try {
      if (typeof execute !== 'function') throw fail('EXECUTOR_HOST_REQUIRED');
      const bot = clone(this._bot(botId)), readOnlyReview = this._readOnlyProof(options, bot),
        binding = this._admitRun(bot, options, readOnlyReview);
      let identity = this._identity(bot), completionOnly = false, authorityReceipt;
      if (options.signal) {
        const abort = () => op.controller.abort();
        if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true });
        removeAbort = () => options.signal.removeEventListener('abort', abort);
      }
      const guard = () => {
        if (completionOnly) throw fail('EXECUTOR_COMPLETION_ONLY');
        if (readOnlyReview && digest(this._readOnlyProof(options, this._bot(botId))) !== digest(readOnlyReview)) throw fail('EXECUTOR_REVIEW_PROOF_INVALID');
        return this._guard(botId, identity, op, 'run', options);
      };
      const settlementGuard = () => {
        if (readOnlyReview && digest(this._readOnlyProof(options, this._bot(botId))) !== digest(readOnlyReview)) throw fail('EXECUTOR_REVIEW_PROOF_INVALID');
        return this._guard(botId, identity, op, completionOnly ? 'settle' : 'run', options);
      };
      // Only the trusted host callback receives this function. It may recognize
      // an already committed settings receipt after dependencies have drained;
      // it never extends authority to another model request or tool effect.
      const acknowledgeAuthorityChange = verify => {
        if (completionOnly || typeof verify !== 'function' || op.controller.signal.aborted) throw fail('EXECUTOR_AUTHORITY_CHANGED');
        const current = this._bot(botId);
        if (this._securityIdentity(current) !== this._securityIdentity(bot)) throw fail('EXECUTOR_AUTHORITY_CHANGED');
        const proof = sync(verify(clone(current), clone(bot)));
        if (!proof || proof.kind !== 'settings-committed' || !revision(proof.settingsRevision) ||
            proof.settingsRevision !== current.settingsRevision || proof.settingsRevision <= (bot.settingsRevision || 0) ||
            typeof proof.receipt !== 'string' || !proof.receipt.trim() || proof.receipt.length > 4000) throw fail('EXECUTOR_AUTHORITY_CHANGED');
        this._authorize('settle', current, binding, options, 'settings-committed');
        authorityReceipt = { kind: proof.kind, settingsRevision: proof.settingsRevision,
          sha256: crypto.createHash('sha256').update(proof.receipt).digest('hex') };
        identity = this._identity(current); completionOnly = true;
        return true;
      };
      guard();
      const prepared = await this.catalog.preflight({ executorId: binding.executorId, model: binding.model,
        ...(binding.transport ? { transport: binding.transport } : {}),
        ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId } : {}) }, { purpose: 'run', bot: clone(bot) }); guard();
      const before = snapshot(await this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard })); guard();
      op.runId = options.runId || crypto.randomUUID();
      if (!identifier(op.runId)) throw fail('EXECUTOR_INVALID_INPUT');
      const executionRecord = leaseExecution(binding, prepared, op.runId);
      this._save(botId, current => ({ ...current, executorBinding: binding, executorState: { ...current.executorState,
        status: 'running', runId: op.runId, execution: executionRecord, readOnlyReview, checkpoint: before, startedAt: this.now(), updatedAt: this.now() } }));
      savedRunning = true; guard();
      // Dispatch is the conservative effect boundary. Adapter-local preflight
      // failures after this point cannot establish that no external work ran.
      started = true;
      const trackDependency = promise => {
        if (op.released) throw fail('EXECUTOR_TURN_SETTLED');
        return op.dependencies.track(promise);
      };
      const drainDependencies = () => op.dependencies.drain(this.dependencyDrainTimeoutMs);
      let result, executionError;
      try {
        const execution = Promise.resolve().then(() => {
          guard();
          return execute({ binding: clone(binding), prepared, execution: clone(executionRecord), bot: clone(this._bot(botId)), options,
            signal: op.controller.signal, guard, markStarted: guard, acknowledgeAuthorityChange, trackDependency, drainDependencies });
        });
        result = await op.dependencies.waitExecution(execution, op.controller.signal, this.dependencyDrainTimeoutMs);
      } catch (error) { executionError = error; op.abortedForFailure = !op.controller.signal.aborted; op.controller.abort(); }
      try { await drainDependencies(); }
      catch (error) { executionError = error; op.controller.abort(); }
      if (executionError) throw executionError;
      settlementGuard();
      // Each adapter owns its protocol's terminal receipt. Stop vocabularies
      // differ between harnesses; a generic service must not guess them.
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw fail('EXECUTOR_RESULT_UNCONFIRMED');
      const after = snapshot(await this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard: settlementGuard })); settlementGuard();
      const receipt = { runId: op.runId, executorId: binding.executorId, generation: binding.generation,
        execution: executionRecord,
        revision: binding.revision + 1, completedAt: this.now(), outcome: 'completed',
        ...(typeof result.text === 'string' ? { output: { bytes: Buffer.byteLength(result.text),
          sha256: crypto.createHash('sha256').update(result.text).digest('hex') } } : {}),
        ...(authorityReceipt ? { authorityChange: authorityReceipt } : {}) };
      this._save(botId, current => {
        settlementGuard();
        if (current.executorState?.runId !== op.runId || current.executorState.status !== 'running') throw fail('EXECUTOR_AUTHORITY_CHANGED');
        const projected = this.projectCompletion ? sync(this.projectCompletion(clone(current), clone(result), clone(receipt))) : current;
        if (!projected || projected.id !== botId || this._securityIdentity(projected) !== this._securityIdentity(current)) throw fail('EXECUTOR_AUTHORITY_CHANGED');
        settlementGuard();
        return { ...projected, executorBinding: { ...binding, revision: binding.revision + 1 },
          executorState: { ...current.executorState, status: 'idle', checkpoint: after, receipt, updatedAt: this.now() } };
      });
      return { ...result, executorReceipt: receipt, executorCheckpoint: after };
    } catch (error) {
      const knownNoEffect = error?.outcomeUnknown === false && !this.faults.has(botId);
      if (savedRunning) {
        try { this._save(botId, current => {
          if (current.executorState?.runId !== op.runId) throw fail('EXECUTOR_AUTHORITY_CHANGED');
          if (knownNoEffect) {
            return { ...current, executorState: { ...current.executorState, status: 'idle', updatedAt: this.now() } };
          }
          return { ...current, executorState: { ...current.executorState, status: 'unknown',
            reason: error.code || (op.controller.signal.aborted && !op.abortedForFailure ? 'ABORTED' : 'EXECUTOR_FAILED'),
            effectMayHaveStarted: started, updatedAt: this.now() } };
        }); } catch (_) { this.faults.set(botId, 'EXECUTOR_COMMIT_UNKNOWN'); }
      }
      if ((savedRunning && !knownNoEffect) || this.faults.has(botId)) {
        // TaskBoard and Supervisor must not interpret ambiguous execution as
        // an ordinary failure that may automatically launch a new attempt.
        const reported = Object.assign(new Error(error?.message || String(error)), {
          code: error?.code || 'EXECUTOR_FAILED', completionStatus: 'unknown', cause: error,
          ...(typeof error?.partialOutput === 'string' ? { partialOutput: error.partialOutput } : {}),
          ...(Array.isArray(error?.partialFiles) ? { partialFiles: error.partialFiles } : {})
        });
        throw reported;
      }
      throw error;
    } finally { removeAbort(); }
  }

  async stop(botId) {
    const op = this.active.get(botId);
    if (!op) {
      if (this.dependencies.get(botId)?.pendingCount) throw fail('EXECUTOR_DRAIN_PENDING');
      return this.inspect(botId);
    }
    if (op.kind !== 'run') throw fail('EXECUTOR_BUSY');
    op.controller.abort();
    try { await op.completion; }
    catch (error) { if (['AGENT_CLEANUP_FAILED', 'DESKTOP_CLEANUP_FAILED', 'EXECUTOR_COMMIT_UNKNOWN', 'EXECUTOR_DRAIN_PENDING'].includes(error.code)) throw error; }
    return this.inspect(botId);
  }

  async _drain(botId, op) {
    try { await this.closeSessions(botId, { operation: op.kind }); }
    catch (error) {
      // Failed session cleanup cannot reopen admission even when no new task
      // was dispatched. Persist the blockage so restart does not remove it.
      const prior = this._outcome(this._bot(botId));
      const runId = op.runId || (prior.status === 'unknown' ? prior.runId : null) || 'drain:' + crypto.randomUUID();
      try { this._save(botId, bot => ({ ...bot, executorState: { ...bot.executorState, status: 'unknown', runId,
        reason: error.code || 'AGENT_CLEANUP_FAILED', updatedAt: this.now() } })); }
      catch (_) { this.faults.set(botId, 'EXECUTOR_COMMIT_UNKNOWN'); }
      throw error;
    }
  }

  resolveUnknown(request) {
    let op;
    try {
      if (!request || request.confirmed !== true || !revision(request.expectedRevision) || !identifier(request.runId) ||
          typeof request.note !== 'string' || !request.note.trim() || request.note.length > 2000) throw fail('EXECUTOR_RESOLUTION_REQUIRED');
      request = clone(request); op = this._claim(request.botId, 'resolve');
    } catch (error) { return Promise.reject(error); }
    op.completion = this._resolve(request, op).finally(() => this.active.delete(request.botId))
      .then(result => ({ ...result, ...this.inspect(request.botId) }));
    return op.completion;
  }

  async _resolve(request, op) {
    const { botId } = request, bot = this._bot(botId), binding = this._binding(bot), state = this._outcome(bot);
    if (this.faults.has(botId)) throw fail(this.faults.get(botId));
    if (binding.revision !== request.expectedRevision) throw fail('EXECUTOR_STALE_REVISION');
    if (state.status !== 'unknown' || state.runId !== request.runId) throw fail('EXECUTOR_RESOLUTION_REQUIRED');
    if (sync(this.isBusy(botId))) throw fail('EXECUTOR_BUSY');
    const identity = this._identity(bot), guard = () => this._guard(botId, identity, op, 'resolve', request);
    guard(); await this._drain(botId, op); guard();
    const checkpoint = snapshot(await this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard })); guard();
    await this.reviewOutcome(botId, clone(request), { guard, signal: op.controller.signal }); guard();
    if (sync(this.isBusy(botId))) throw fail('EXECUTOR_BUSY');
    this._save(botId, current => {
      guard();
      if (current.executorState?.runId !== request.runId) throw fail('EXECUTOR_AUTHORITY_CHANGED');
      return { ...current, executorBinding: { ...binding, revision: binding.revision + 1, generation: binding.generation + 1 },
        executorState: { ...current.executorState, status: 'idle', checkpoint, updatedAt: this.now(),
          resolution: { runId: request.runId, note: request.note.trim(), confirmed: true, at: this.now() } } };
    });
    return { ok: true, ...this.inspect(botId) };
  }
}

module.exports = { ExecutorService };
