'use strict';

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { ExecutorDependencies } = require('./executor-dependencies');
const { leaseExecution } = require('./executor-task-trace');
const planProvider = require('./chatgpt-plan-provider');
const { budgetSnapshot, runtimeBudgetSample, captureRunBudget, MAX_ADAPTER_TIMEOUT_MS } = require('./execution-budget');
const { classifyDispatchEvidence } = require('./bot-service-contract');
const { isSingleModelOutputLimit, isSingleStatelessModelFailure } = require('./llm');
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
  EXECUTOR_FIXED_BINDING: '此 Bot 的执行器和入口已固定；请使用对应的 Bot。',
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
  `上一轮执行结果未知：Bot「${bot.name || bot.id}」上一轮执行的实际结果尚未核对。为避免重复执行，本轮未开始，也不会自动重发。请先核查原任务的实际结果，再点击输入区旁的「核查上一轮」，填写「核对记录」、勾选确认，再点击「记录核对结果」。`;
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

// The existing Codex app-server adapter returns this structured native
// terminal from its run-bound protocol callback; a generic error flag alone
// does not prove the turn ended or that no effect occurred.
function isKnownNativeTerminal(error, binding) {
  const evidence = error?.nativeEvidence;
  return binding?.executorId === 'agent:codex' && binding.transport === 'appserver' && error?.outcomeUnknown === false &&
    ['failed', 'interrupted'].includes(error.nativeTurnStatus) &&
    (error.code === 'CODEX_TURN_FAILED' || error.code === 'ABORTED') &&
    ['codex-app-server', 'codex-app-server-thread-response'].includes(evidence?.sessionEvidence) && identifier(evidence.threadId) &&
    evidence.sessionId === evidence.threadId && identifier(evidence.turnId);
}

/** Host-owned admission and durable outcomes, shared by all execution engines.
 * The host commits binding and outcome in its existing bots.json transaction.
 * No task is replayed, and an abort never proves an external effect did not run.
 */
class ExecutorService {
  constructor({ catalog, getState, commitState, isBusy = () => false, authorize = () => false,
    checkpoint, execute, closeSessions = async () => {}, reviewOutcome = async () => {}, describeReadOnlyRun = () => null, describeDelegatedRun = () => null, projectBinding, projectCompletion,
    prepareApiSource, now = Date.now, dependencyDrainTimeoutMs = 5000 } = {}) {
    if (!catalog || typeof catalog.preflight !== 'function' ||
        [getState, commitState, isBusy, authorize, checkpoint, closeSessions, reviewOutcome, describeReadOnlyRun, describeDelegatedRun, now].some(fn => typeof fn !== 'function') ||
        execute !== undefined && typeof execute !== 'function' || projectBinding !== undefined && typeof projectBinding !== 'function' || projectCompletion !== undefined && typeof projectCompletion !== 'function' ||
        prepareApiSource !== undefined && typeof prepareApiSource !== 'function' ||
        !Number.isSafeInteger(dependencyDrainTimeoutMs) || dependencyDrainTimeoutMs < 1 || dependencyDrainTimeoutMs > 60000) throw fail('EXECUTOR_HOST_REQUIRED');
    Object.assign(this, { catalog, getState, commitState, isBusy, authorize, checkpoint, execute, closeSessions, reviewOutcome, describeReadOnlyRun, describeDelegatedRun, projectBinding, projectCompletion, prepareApiSource, now, dependencyDrainTimeoutMs });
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
    const modelSource = planProvider.assertPlanBinding(bot);
    if (bot.executorBinding !== undefined) {
      const b = bot.executorBinding;
      if (!b || b.schema !== 1 || !identifier(b.executorId) || !revision(b.revision) || !revision(b.generation) ||
          ![null, 'cli', 'acp', ...(b.executorId.startsWith('agui:') ? ['agui'] : []), ...(b.executorId === 'agent:codex' ? ['appserver'] : [])].includes(b.transport) || typeof b.model !== 'string' ||
          b.codexHomeMode !== undefined && (b.executorId !== 'agent:codex' || b.transport !== 'appserver' || b.codexHomeId !== undefined || b.codexHomeMode !== 'default') ||
          b.codexHomeId !== undefined && (b.executorId !== 'agent:codex' || b.transport !== 'appserver' || typeof b.codexHomeId !== 'string' || !/^[a-f0-9]{12}$/.test(b.codexHomeId) || typeof b.codexHomeIdentity !== 'string' || !/^\d+:\d+$/.test(b.codexHomeIdentity)) ||
          b.codexHomeId === undefined && b.codexHomeIdentity !== undefined) throw fail('EXECUTOR_BINDING_INVALID');
      if (b.executorId.startsWith('agui:') ? (!/^agui:[a-f0-9]{16}$/.test(b.executorId) || b.transport !== 'agui' || b.model !== '' || b.connectionId !== b.executorId.slice(5) || !revision(b.connectionRevision) || Object.keys(b).some(key => !['schema', 'executorId', 'transport', 'model', 'connectionId', 'connectionRevision', 'revision', 'generation'].includes(key))) : (b.connectionId !== undefined || b.connectionRevision !== undefined)) throw fail('EXECUTOR_BINDING_INVALID');
      if (typeof this.catalog.bindingForBot === 'function') {
        const projected = this.catalog.bindingForBot(bot);
        if (!projected || projected.executorId !== b.executorId || (projected.transport || null) !== b.transport ||
            projected.model !== b.model || (projected.codexHomeId || null) !== (b.codexHomeId || null) || (modelSource && !planProvider.sameSource(modelSource, projected.modelSource))) throw fail('EXECUTOR_BINDING_INVALID');
      }
      return clone(b);
    }
    if (!bot.agent?.id && (typeof bot.harness !== 'string' || !bot.harness)) throw fail('EXECUTOR_BINDING_INVALID');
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
      ? `恢复被拒绝：受信任宿主提供的只读验收恢复凭据不满足 Bot「${bot.name || bot.id}」未知结果原始任务的恢复条件，本次运行未开始。请核对原任务的恢复入口；如需人工处理，请在原 Bot 的聊天中点击「核查上一轮」，核对实际结果后点击「记录核对结果」。`
      : unknownOutcomeMessage(bot));
    // Remain unknown until the new running checkpoint commits under this claim.
    return binding;
  }

  _delegatedBinding(options, bot, binding) {
    const value = sync(this.describeDelegatedRun(options));
    if (value == null) return null;
    const validated = require('./tasks').validateDelegatedExecutor(value);
    if (validated.authority !== require('./executor-catalog').localAgentDelegationAuthority(bot, binding)) {
      throw fail('EXECUTOR_BINDING_CHANGED', 'Bot 派单权限或执行配置已变化，请重新发起任务');
    }
    return Object.freeze({
      schema: 1,
      executorId: validated.executorId,
      transport: validated.transport,
      model: '',
      ...(validated.codexHomeMode ? { codexHomeMode: validated.codexHomeMode } : {}),
      revision: binding.revision,
      generation: binding.generation,
    });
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

  _guard(botId, identity, op, action, request, settledAbort = false) {
    if (!settledAbort && op.controller.signal.aborted) throw fail('ABORTED');
    if (this.active.get(botId) !== op || this.faults.has(botId)) throw fail('EXECUTOR_BUSY');
    const current = this._bot(botId);
    let currentIdentity;
    try { currentIdentity = this._identity(current); } catch (_) { throw fail('EXECUTOR_AUTHORITY_CHANGED'); }
    if (currentIdentity !== identity) throw fail('EXECUTOR_AUTHORITY_CHANGED');
    const binding = this._binding(current);
    if (binding.transport === 'agui' && ['run', 'settle'].includes(action)) this.catalog.assertAguiConnection(binding.connectionId, binding.connectionRevision);
    this._authorize(action, current, binding, request, 'recheck');
    if (!settledAbort && op.controller.signal.aborted) throw fail('ABORTED');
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
    const currentBinding = this._assertReady(bot);
    const changeSource = Object.hasOwn(request, 'providerId');
    if (changeSource && (!this.prepareApiSource || !['dsh', 'pi', 'legacy'].includes(currentBinding.executorId) ||
        bot.agent?.id || typeof request.providerId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(request.providerId) ||
        typeof request.model !== 'string' || !request.model.trim() || request.model !== request.model.trim())) {
      throw fail('EXECUTOR_INVALID_INPUT');
    }
    const assertSelection = require('./executor-catalog').assertFixedExecutorSelection;
    assertSelection(currentBinding, request, { allowCodexHomeSwitch: true });
    if (prior?.requestId === request.requestId) {
      if (prior.inputHash !== inputHash) throw fail('EXECUTOR_REQUEST_CONFLICT');
      if (prior.from !== prior.to) throw fail('EXECUTOR_FIXED_BINDING');
      this._authorize('switch', bot, this._binding(bot), request, 'duplicate');
      return { ok: true, ...this.inspect(botId), duplicate: true };
    }
    const binding = this._assertReady(bot, request.expectedRevision);
    if (sync(this.isBusy(botId))) throw fail('EXECUTOR_BUSY');
    let assertSourceCurrent;
    const identity = this._identity(bot), guard = () => this._guard(botId, identity, op, 'switch', request);
    guard();
    if (changeSource) {
      assertSourceCurrent = await this.prepareApiSource({ bot: clone(bot), binding, providerId: request.providerId,
        model: request.model, signal: op.controller.signal });
      if (typeof assertSourceCurrent !== 'function') throw fail('EXECUTOR_HOST_REQUIRED');
      guard();
      assertSourceCurrent();
    }
    const wantDefaultHome = binding.executorId === 'agent:codex' && (request.codexHomeMode === 'default' || request.codexHomeId === '');
    const targetCodexHomeId = wantDefaultHome ? undefined : (request.codexHomeId || binding.codexHomeId);
    const targetTransport = binding.executorId === 'agent:codex' && request.transport === 'appserver' ? 'appserver' : binding.transport;
    const prepared = await this.catalog.preflight({ executorId: binding.executorId, model: request.model !== undefined ? request.model : binding.model,
      ...(targetTransport ? { transport: targetTransport } : {}),
      ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
      ...(request.executionMode !== undefined ? { executionMode: request.executionMode } : {}),
      ...(wantDefaultHome ? { codexHomeMode: 'default' } : targetCodexHomeId ? { codexHomeId: targetCodexHomeId } : {}) }, { purpose: 'switch',
      bot: { ...clone(bot), ...(changeSource ? { providerId: request.providerId } : {}) } });
    guard();
    assertSourceCurrent?.();
    if (!prepared || prepared.id !== binding.executorId) throw fail('EXECUTOR_FIXED_BINDING');
    if (changeSource && prepared.kind !== 'api') throw fail('EXECUTOR_FIXED_BINDING');
    const targetProviderId = changeSource ? request.providerId : bot.providerId;
    const modelSource = planProvider.reserved(targetProviderId)
      ? planProvider.sourceBinding(planProvider.assertPrepared(prepared.modelSource, targetProviderId, prepared.model)) : null;
    if (!modelSource && prepared.modelSource || !changeSource && binding.modelSource && !planProvider.sameSource(binding.modelSource, modelSource)) throw fail('EXECUTOR_BINDING_CHANGED');
    assertSelection(binding, { executorId: prepared.id, transport: prepared.transport || null,
      codexHomeId: prepared.codexHome?.id || null, codexHomeIdentity: prepared.codexHome?.identity || null,
      connectionId: prepared.connection?.id || null, connectionRevision: prepared.connection?.revision ?? null }, { allowCodexHomeSwitch: true });
    const files = snapshot(await this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard })); guard();
    await this._drain(botId, op); guard();
    if (sync(this.isBusy(botId))) throw fail('EXECUTOR_BUSY');
    assertSourceCurrent?.();
    const nextBinding = { schema: 1, executorId: prepared.id, transport: prepared.transport || null,
      model: prepared.agent ? prepared.agent.model || '' : prepared.model || '',
      ...(modelSource ? { modelSource } : {}),
      ...(prepared.connection ? { connectionId: prepared.connection.id, connectionRevision: prepared.connection.revision } : {}),
      ...(prepared.codexHome ? { codexHomeId: prepared.codexHome.id, codexHomeIdentity: prepared.codexHome.identity }
        : prepared.codexHomeMode === 'default' ? { codexHomeMode: 'default' } : {}), revision: binding.revision + 1, generation: binding.generation };
    const at = this.now();
    this._save(botId, current => {
      guard();
      if (prepared.connection) this.catalog.assertAguiConnection(prepared.connection.id, prepared.connection.revision);
      // This is a same-executor settings update, not a migration. Preserve the
      // existing workspace, authorization and legacy configuration verbatim.
      const nextAgent = prepared.agent ? (() => {
        const base = { ...current.agent, model: prepared.agent.model || '' };
        if (base.transport && base.transport !== prepared.transport) base.transport = prepared.transport;
        if (prepared.codexHome) base.codexHomeId = prepared.codexHome.id;
        else delete base.codexHomeId;
        if (request.reasoningEffort !== undefined) {
          if (request.reasoningEffort) base.reasoningEffort = request.reasoningEffort;
          else delete base.reasoningEffort;
        }
        if (request.executionMode !== undefined) {
          if (request.executionMode) base.executionMode = request.executionMode;
          else delete base.executionMode;
        }
        return base;
      })() : null;
      const projected = { ...current,
        ...(nextAgent ? { agent: nextAgent } : {}),
        ...(prepared.kind === 'api' ? { model: prepared.model } : {}),
        ...(changeSource ? { providerId: request.providerId } : {}),
        ...(modelSource ? { routingPolicy: planProvider.fixedRouting() } : {}),
        settingsRevision: (current.settingsRevision || 0) + 1 };
      if (prepared.id === 'agent:codex' && prepared.transport === 'appserver' &&
          current.workspaceBinding && typeof current.workspaceBinding.workspaceId === 'string' &&
          current.workspaceBinding.workspaceId.startsWith('aw_')) {
        projected.executorOrigin = {
          workspaceBinding: clone(current.workspaceBinding),
          agentId: current.agent?.id || 'codex'
        };
        delete projected.workspaceBinding;
        delete projected.agentWorkspaceProfile;
        delete projected.agentWorkspaceNeedsSetup;
      }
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
    let budget = null, budgetObservation = null, budgetDecision = null, budgetFailure = null;
    let budgetTimer = null, approvalPending = false, interruptionCode = null, cleanupError = null, cleanupAttempted = false;
    let binding = null, delegatedBinding = null, runBinding = null, previousUnknown = null, dispatchAttemptId = null, dispatchState = 'prepared', dispatchBoundary = null, dispatchEvidenceRef = null;
    let preparedAt = 0, notSentEvidence = null, invalidatedNotSentEvidence = null, terminalRevision = 0, terminalTurnId = null, terminalEvidenceRef = null;
    const counts = { model: 0, tool: 0, plugin: 0 };
    let settlePlanStop = () => {};
    let modelOutputLimit = null, statelessModelFailure = null;
    let nativeTerminalCurrent = () => false, dshOutputLimitCurrent = () => false, statelessModelFailureCurrent = () => false, nativePreEffectCurrent = () => false;
    const terminalState = (state, extra = {}) => ({ schema: 1, state, revision: ++terminalRevision, at: this.now(), ...extra });
    const dispatchRecord = () => ({ schema: 1, attemptId: dispatchAttemptId, state: dispatchState,
      ...(dispatchBoundary ? { boundary: dispatchBoundary } : {}), ...(dispatchEvidenceRef ? { evidenceRef: dispatchEvidenceRef } : {}),
      ...(notSentEvidence ? { notSentEvidence } : invalidatedNotSentEvidence ? { notSentEvidence: invalidatedNotSentEvidence, notSentInvalidated: true } : {}),
      modelCalls: counts.model, toolCalls: counts.tool, pluginCalls: counts.plugin, preparedAt, at: this.now() });
    const trustedNotSent = () => !!notSentEvidence && dispatchState === 'not-sent' && dispatchBoundary === 'before-business-write' &&
      counts.model === 0 && counts.tool === 0 && counts.plugin === 0;
    const checkBudgetClock = () => {
      if (!budget) return;
      if (budgetFailure) throw fail('EXECUTOR_BUDGET_CLOCK_UNVERIFIED', '执行预算时钟无法核对');
      const checked = budgetSnapshot(budget, runtimeBudgetSample({ wallMs: this.now(), approvalPending }), budgetObservation);
      budgetDecision = checked.decision;
      if (checked.decision.expired) {
        interruptionCode = checked.decision.code || 'RUN_DEADLINE_EXPIRED';
        op.controller.abort(fail(interruptionCode, '执行预算已到期'));
        throw fail('BUDGET_EXPIRED', '执行预算已到期');
      }
      if (!checked.decision.promptAllowed || !checked.clockComparable) {
        budgetFailure = checked.decision;
        interruptionCode = 'EXECUTOR_BUDGET_CLOCK_UNVERIFIED';
        op.controller.abort(fail(interruptionCode, '执行预算时钟无法核对'));
        throw fail(interruptionCode, '执行预算时钟无法核对');
      }
      budgetObservation = checked.next;
    };
    const armBudgetTimer = () => {
      if (budgetTimer) clearTimeout(budgetTimer);
      budgetTimer = null;
      if (!budget || op.controller.signal.aborted) return;
      const hardDeadline = budget.policy.deadlineAtWallMs;
      const deadline = approvalPending && Number.isFinite(budget.policy.approvalWaitDeadlineAtMs)
        ? Math.min(hardDeadline, budget.policy.approvalWaitDeadlineAtMs) : hardDeadline;
      const expire = () => {
        if (op.controller.signal.aborted) return;
        interruptionCode = approvalPending && deadline < hardDeadline ? 'APPROVAL_WAIT_EXPIRED' : 'RUN_DEADLINE_EXPIRED';
        op.controller.abort(fail(interruptionCode, '执行预算已到期'));
      };
      const delay = deadline - this.now();
      if (delay <= 0) expire();
      else { budgetTimer = setTimeout(expire, delay); if (typeof budgetTimer.unref === 'function') budgetTimer.unref(); }
    };
    try {
      if (typeof execute !== 'function') throw fail('EXECUTOR_HOST_REQUIRED');
      if (options.budget !== undefined) {
        try { budget = captureRunBudget(options.budget); } catch (_) { throw fail('EXECUTOR_INVALID_INPUT', '执行预算无效'); }
      }
      // Mission rounds belong to the supervising owner; this lease cannot
      // enforce their cross-run accounting from a local snapshot alone.
      if (budget?.policy.mission) throw fail('EXECUTOR_BUDGET_MISSION_UNSUPPORTED');
      if (budget) {
        const initial = budgetSnapshot(budget, runtimeBudgetSample({ wallMs: this.now() }));
        if (!initial.decision.promptAllowed || !initial.clockComparable) {
          throw fail(initial.decision.expired ? 'BUDGET_EXPIRED' : 'EXECUTOR_BUDGET_CLOCK_UNVERIFIED', '执行预算到期或时钟无法核对');
        }
        budgetObservation = initial.next; budgetDecision = initial.decision;
      }
      const bot = clone(this._bot(botId)), readOnlyReview = this._readOnlyProof(options, bot);
      terminalRevision = Math.max(revision(bot.executorState?.nativeTerminal?.revision) ? bot.executorState.nativeTerminal.revision : 0,
        revision(bot.executorState?.terminalRevisionHighWater) ? bot.executorState.terminalRevisionHighWater : 0);
      const priorOutcome = this._outcome(bot);
      if (priorOutcome.status === 'unknown') previousUnknown = priorOutcome;
      binding = this._admitRun(bot, options, readOnlyReview);
      require('./executor-catalog').assertFixedExecutorSelection(binding, options);
      delegatedBinding = this._delegatedBinding(options, bot, binding);
      runBinding = delegatedBinding || binding;
      let identity = this._identity(bot), completionOnly = false, authorityReceipt;
      if (options.signal) {
        const abort = () => { op.callerStopRequested = true; op.controller.abort(); };
        if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true });
        removeAbort = () => options.signal.removeEventListener('abort', abort);
      }
      armBudgetTimer();
      const guard = () => {
        if (completionOnly) throw fail('EXECUTOR_COMPLETION_ONLY');
        if (readOnlyReview && digest(this._readOnlyProof(options, this._bot(botId))) !== digest(readOnlyReview)) throw fail('EXECUTOR_REVIEW_PROOF_INVALID');
        checkBudgetClock();
        return this._guard(botId, identity, op, 'run', options);
      };
      const settlementGuard = () => {
        if (readOnlyReview && digest(this._readOnlyProof(options, this._bot(botId))) !== digest(readOnlyReview)) throw fail('EXECUTOR_REVIEW_PROOF_INVALID');
        checkBudgetClock();
        return this._guard(botId, identity, op, completionOnly ? 'settle' : 'run', options);
      };
      // A requested stop can settle a matched native terminal, but never
      // relaxes the original owner, identity, budget or dependency fences.
      nativeTerminalCurrent = error => {
        if (previousUnknown || interruptionCode || budgetFailure || cleanupError ||
            op.dependencies.pendingCount || op.dependencies.timedOut || op.dependencies.cleanupError ||
            !(op.abortedForFailure || op.callerStopRequested) || !isKnownNativeTerminal(error, runBinding)) return false;
        try {
          checkBudgetClock();
          this._guard(botId, identity, op, completionOnly ? 'settle' : 'run', options, true);
          const current = this._bot(botId);
          return current.executorState?.runId === op.runId && current.executorState.status === 'running';
        } catch (_) { return false; }
      };
      const modelOnly = () => dispatchState === 'unknown' && dispatchBoundary === 'model-request' &&
        counts.model === 1 && counts.tool === 0 && counts.plugin === 0;
      dshOutputLimitCurrent = error => {
        if (!modelOutputLimit || previousUnknown || completionOnly || interruptionCode || budgetFailure || cleanupError ||
            op.dependencies.pendingCount || op.dependencies.timedOut || op.dependencies.cleanupError ||
            !op.abortedForFailure || op.callerStopRequested || !modelOnly() ||
            !isSingleModelOutputLimit(op.controller.signal, modelOutputLimit.receipt, modelOutputLimit.error) ||
            !require('./dsh-agent').isVerifiedDshOutputLimit(error, op.controller.signal, modelOutputLimit.error)) return false;
        try {
          checkBudgetClock();
          this._guard(botId, identity, op, 'run', options, true);
          const state = this._bot(botId).executorState, dispatch = state?.dispatch;
          return state?.runId === op.runId && state.status === 'running' && dispatch?.attemptId === dispatchAttemptId &&
            dispatch.state === 'unknown' && dispatch.boundary === 'model-request' &&
            dispatch.modelCalls === 1 && dispatch.toolCalls === 0 && dispatch.pluginCalls === 0;
        } catch (_) { return false; }
      };
      statelessModelFailureCurrent = error => {
        if (!statelessModelFailure || previousUnknown || completionOnly || interruptionCode || budgetFailure || cleanupError ||
            op.dependencies.pendingCount || op.dependencies.timedOut || op.dependencies.cleanupError ||
            !op.abortedForFailure || op.callerStopRequested || !modelOnly() ||
            !isSingleStatelessModelFailure(op.controller.signal, statelessModelFailure.receipt, statelessModelFailure.error)) return false;
        if (runBinding.executorId === 'dsh' &&
            !require('./dsh-agent').isVerifiedDshZeroEffectError(error, op.controller.signal, statelessModelFailure.error)) return false;
        try {
          checkBudgetClock();
          this._guard(botId, identity, op, 'run', options, true);
          const state = this._bot(botId).executorState, dispatch = state?.dispatch;
          return state?.runId === op.runId && state.status === 'running' && dispatch?.attemptId === dispatchAttemptId &&
            dispatch.state === 'unknown' && dispatch.boundary === 'model-request' &&
            dispatch.modelCalls === 1 && dispatch.toolCalls === 0 && dispatch.pluginCalls === 0;
        } catch (_) { return false; }
      };
      nativePreEffectCurrent = error => {
        if (!savedRunning || !prepared || prepared.kind !== 'native' || previousUnknown || completionOnly || interruptionCode || budgetFailure || cleanupError ||
            op.dependencies.pendingCount || op.dependencies.timedOut || op.dependencies.cleanupError ||
            !op.abortedForFailure || op.callerStopRequested || counts.tool !== 0 || counts.plugin !== 0 ||
            !require('./agents').isVerifiedNativePreEffectTerminal(error, op.controller.signal)) return false;
        try {
          checkBudgetClock();
          this._guard(botId, identity, op, 'run', options, true);
          const state = this._bot(botId).executorState, dispatch = state?.dispatch;
          return state?.runId === op.runId && state.status === 'running' && dispatch?.attemptId === dispatchAttemptId &&
            dispatch.toolCalls === 0 && dispatch.pluginCalls === 0;
        } catch (_) { return false; }
      };
      // Only the trusted host callback receives this function. It may recognize
      // an already committed settings receipt after dependencies have drained;
      // it never extends authority to another model request or tool effect.
      const acknowledgeAuthorityChange = verify => {
        if (completionOnly || typeof verify !== 'function' || op.controller.signal.aborted) throw fail('EXECUTOR_AUTHORITY_CHANGED');
        const current = this._bot(botId);
        let currentSecurity;
        try { currentSecurity = this._securityIdentity(current); } catch (_) { throw fail('EXECUTOR_AUTHORITY_CHANGED'); }
        if (currentSecurity !== this._securityIdentity(bot)) throw fail('EXECUTOR_AUTHORITY_CHANGED');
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
      const awaitPhase = promise => budget
        ? op.dependencies.waitExecution(Promise.resolve(promise), op.controller.signal, this.dependencyDrainTimeoutMs)
        : promise;
      const prepared = await awaitPhase(delegatedBinding
        ? this.catalog.preflight({
          executorId: runBinding.executorId,
          model: runBinding.model,
          ...(runBinding.transport ? { transport: runBinding.transport } : {}),
          ...(runBinding.codexHomeMode ? { codexHomeMode: runBinding.codexHomeMode } : {})
        }, { purpose: 'delegated-run', bot: clone(bot), sessionKey: options.nativeSessionKey, signal: op.controller.signal })
        : this.catalog.preflight({ executorId: binding.executorId, model: binding.model,
          ...(binding.transport ? { transport: binding.transport } : {}),
          ...(binding.codexHomeId ? { codexHomeId: binding.codexHomeId } : {}) }, { purpose: 'run', bot: clone(bot), sessionKey: options.nativeSessionKey, signal: op.controller.signal })); guard();
      const before = snapshot(await awaitPhase(this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard }))); guard();
      op.runId = options.runId || crypto.randomUUID();
      if (!identifier(op.runId)) throw fail('EXECUTOR_INVALID_INPUT');
      const executionRecord = leaseExecution(runBinding, prepared, op.runId);
      dispatchAttemptId = 'dispatch_' + op.runId.slice(0, 90) + ':' + crypto.randomUUID();
      preparedAt = this.now();
      const saveDispatch = () => {
        this._save(botId, current => {
          if (current.executorState?.runId !== op.runId || current.executorState.status !== 'running') throw fail('EXECUTOR_AUTHORITY_CHANGED');
          return { ...current, executorState: { ...current.executorState, dispatch: dispatchRecord(),
            ...(budget && current.executorState.budget ? { budget: { ...current.executorState.budget,
              clockObservation: budgetObservation, clockCheck: { state: budgetDecision.state, code: budgetDecision.code || null, checkedAtWallMs: this.now() } } } : {}),
            updatedAt: this.now() } };
        });
      };
      const markExecutionBoundary = ({ kind } = {}) => {
        if (!['harness-start', 'model-request', 'tool-effect', 'plugin-effect'].includes(kind)) throw fail('DISPATCH_BOUNDARY_INVALID');
        guard();
        if (kind === 'model-request') counts.model++;
        if (kind === 'tool-effect') counts.tool++;
        if (kind === 'plugin-effect') counts.plugin++;
        // Entering a boundary is not a provider ACK. Preserve the attempt and
        // its count, but keep delivery uncertain until trusted positive proof.
        if (notSentEvidence) invalidatedNotSentEvidence = notSentEvidence;
        dispatchState = 'unknown'; dispatchBoundary = kind; notSentEvidence = null;
        saveDispatch(); guard();
      };
      const markAcknowledged = ({ evidenceRef } = {}) => {
        guard();
        if (dispatchState === 'not-sent') {
          invalidatedNotSentEvidence = notSentEvidence;
          dispatchState = 'unknown'; dispatchBoundary = 'ack-after-not-sent'; notSentEvidence = null; saveDispatch();
          throw fail('DISPATCH_EVIDENCE_INVALID');
        }
        if (!identifier(evidenceRef) || !(counts.model || counts.tool || counts.plugin)) throw fail('DISPATCH_EVIDENCE_INVALID');
        dispatchState = 'sent'; dispatchEvidenceRef = evidenceRef; notSentEvidence = null; saveDispatch(); guard();
      };
      const markModelOutputLimit = (receipt, error) => {
        if (runBinding.executorId !== 'dsh' || prepared.kind !== 'api' || !modelOnly() ||
            !isSingleModelOutputLimit(op.controller.signal, receipt, error)) return;
        guard();
        modelOutputLimit = { receipt, error };
      };
      const markStatelessModelFailure = (receipt, error) => {
        if (prepared.kind !== 'api' || !modelOnly() ||
            !isSingleStatelessModelFailure(op.controller.signal, receipt, error)) return;
        guard();
        statelessModelFailure = { receipt, error };
      };
      const classifyNotSent = evidence => {
        const fields = ['boundary', 'businessBytesWritten', 'partialWrite', 'backpressure', 'writeThrew', 'firstAck',
          'modelRequestCount', 'toolEffectCount', 'sideEffectHooksEntered'];
        const candidate = { trusted: true, adapterId: runBinding.executorId, attemptPersisted: true, persistedBeforeBusinessBytes: true,
          ...(evidence && identifier(evidence.evidenceRef) ? { evidenceRef: evidence.evidenceRef } : {}),
          ...Object.fromEntries(fields.filter(key => evidence && Object.hasOwn(evidence, key)).map(key => [key, evidence[key]])) };
        const valid = evidence && evidence.adapterId === runBinding.executorId && evidence.pluginEffectCount === 0 &&
          dispatchState === 'prepared' && counts.model === 0 && counts.tool === 0 && counts.plugin === 0 &&
          classifyDispatchEvidence(candidate).state === 'not-sent';
        if (notSentEvidence && !valid) invalidatedNotSentEvidence = notSentEvidence;
        dispatchState = valid ? 'not-sent' : 'unknown';
        dispatchBoundary = valid ? 'before-business-write' : 'unproven';
        dispatchEvidenceRef = candidate.evidenceRef || null;
        notSentEvidence = valid ? Object.freeze({ ...candidate, pluginEffectCount: 0 }) : null;
        return Boolean(valid);
      };
      const markDispatchNotSent = evidence => {
        guard();
        const valid = classifyNotSent(evidence);
        saveDispatch(); guard();
        return valid;
      };
      // A canceled local preflight has no remote terminal. Classify only the
      // original host error, after all work drained, in the final state write.
      settlePlanStop = error => {
        if (!savedRunning || prepared.kind !== 'api' || runBinding.modelSource?.kind !== 'chatgpt-plan' ||
            delegatedBinding || previousUnknown || completionOnly || readOnlyReview || interruptionCode ||
            budgetFailure || cleanupError || !op.callerStopRequested || op.abortedForFailure ||
            op.dependencies.pendingCount || op.dependencies.timedOut || op.dependencies.cleanupError ||
            dispatchState !== 'prepared' || dispatchBoundary || dispatchEvidenceRef || terminalTurnId || terminalEvidenceRef ||
            counts.model || counts.tool || counts.plugin ||
            !require('./chatgpt-plan-direct').isPlanPreDriverStop(error, op.controller.signal, dispatchAttemptId, runBinding)) return;
        try {
          checkBudgetClock();
          this._guard(botId, identity, op, 'run', options, true);
          const state = this._bot(botId).executorState;
          const persisted = state?.dispatch;
          if (state?.runId !== op.runId || state.status !== 'running' || state.nativeTerminal?.state !== 'pending' ||
              persisted?.attemptId !== dispatchAttemptId || persisted.state !== 'prepared' ||
              persisted.boundary || persisted.evidenceRef || persisted.notSentEvidence || persisted.notSentInvalidated ||
              persisted.modelCalls !== 0 || persisted.toolCalls !== 0 || persisted.pluginCalls !== 0) return;
          classifyNotSent({ adapterId: runBinding.executorId, evidenceRef: 'plan-pre-driver-stop:' + dispatchAttemptId,
            boundary: 'before-business-write', businessBytesWritten: false, partialWrite: false, backpressure: false,
            writeThrew: false, firstAck: 'not-started', modelRequestCount: 0, toolEffectCount: 0,
            pluginEffectCount: 0, sideEffectHooksEntered: false });
        } catch (_) { /* Unverified stops keep the original unknown outcome. */ }
      };
      const markDispatchUnknown = () => {
        guard(); if (notSentEvidence) invalidatedNotSentEvidence = notSentEvidence;
        dispatchState = 'unknown'; dispatchBoundary = 'unobserved'; notSentEvidence = null; saveDispatch(); guard();
      };
      this._save(botId, current => {
        const executorState = { ...current.executorState, status: 'running', runId: op.runId, execution: executionRecord,
          readOnlyReview, checkpoint: before, startedAt: this.now(), dispatch: dispatchRecord(),
          nativeTerminal: terminalState('pending'), updatedAt: this.now() };
        if (budget) executorState.budget = { ...budget, clockObservation: budgetObservation,
          clockCheck: { state: budgetDecision.state, code: budgetDecision.code || null, checkedAtWallMs: this.now() } };
        else delete executorState.budget;
        return { ...current, executorBinding: binding, executorState };
      });
      savedRunning = true; guard();
      // Dispatch is the conservative effect boundary. Adapter-local preflight
      // failures after this point cannot establish that no external work ran.
      started = true;
      const trackDependency = promise => {
        if (op.released) throw fail('EXECUTOR_TURN_SETTLED');
        return op.dependencies.track(promise);
      };
      const drainDependencies = () => op.dependencies.drain(this.dependencyDrainTimeoutMs);
      const setApprovalPending = value => {
        if (typeof value !== 'boolean') throw fail('EXECUTOR_INVALID_INPUT');
        guard(); approvalPending = value; checkBudgetClock(); armBudgetTimer();
      };
      const remainingTimeoutMs = (fallbackMs, deadlineAtMs) => {
        if (!Number.isSafeInteger(fallbackMs) || fallbackMs < 1) throw fail('EXECUTOR_INVALID_INPUT');
        guard();
        if (!budget) return fallbackMs;
        const remaining = Math.floor(Math.min(budgetDecision.remainingMs,
          Number.isFinite(deadlineAtMs) ? deadlineAtMs - this.now() : Infinity, fallbackMs, MAX_ADAPTER_TIMEOUT_MS));
        if (remaining < 1) throw fail('BUDGET_EXPIRED');
        return remaining;
      };
      const onExecutionOutcome = info => {
        if (!info || typeof info !== 'object') return;
        guard();
        if (dispatchState === 'not-sent') {
          invalidatedNotSentEvidence = notSentEvidence;
          dispatchState = 'unknown'; dispatchBoundary = 'outcome-after-not-sent'; notSentEvidence = null;
        }
        for (const [key, target] of [['modelCalls', 'model'], ['toolCalls', 'tool'], ['pluginCalls', 'plugin']]) {
          if (Number.isSafeInteger(info[key]) && info[key] >= 0) counts[target] = Math.max(counts[target], info[key]);
        }
        if (counts.model || counts.tool || counts.plugin) {
          if (dispatchState !== 'sent') dispatchState = 'unknown';
          notSentEvidence = null;
        }
        if (identifier(info.turnId)) terminalTurnId = info.turnId;
        if (identifier(info.evidenceRef)) terminalEvidenceRef = info.evidenceRef;
        saveDispatch(); guard();
      };
      let result, executionError;
      try {
        const execution = Promise.resolve().then(() => {
          guard();
          return execute({ binding: clone(binding), effectiveBinding: clone(runBinding), prepared, execution: clone(executionRecord), bot: clone(this._bot(botId)),
            options: { ...options, ...(budget ? { budget } : {}), onExecutionBoundary: markExecutionBoundary,
              onDispatchNotSent: markDispatchNotSent, onExecutionOutcome },
            signal: op.controller.signal, guard, markStarted: guard, acknowledgeAuthorityChange, trackDependency, drainDependencies,
            budget: budget || undefined, setApprovalPending, remainingTimeoutMs,
            dispatch: Object.freeze({ attemptId: dispatchAttemptId, markSent: markExecutionBoundary,
              markAcknowledged, markModelOutputLimit, markStatelessModelFailure, markNotSent: markDispatchNotSent, markUnknown: markDispatchUnknown }) });
        });
        result = await op.dependencies.waitExecution(execution, op.controller.signal, this.dependencyDrainTimeoutMs);
      } catch (error) { executionError = error; op.abortedForFailure = !op.controller.signal.aborted; op.controller.abort(); }
      try { await drainDependencies(); }
      catch (error) { executionError = error; op.controller.abort(); }
      const knownNativeTerminal = nativeTerminalCurrent(executionError);
      if ((executionError || op.controller.signal.aborted) && !knownNativeTerminal) {
        cleanupAttempted = true;
        try { await this._boundedCloseSessions(botId, op); } catch (error) { cleanupError = error; }
      }
      if (executionError) throw executionError;
      settlementGuard();
      if (dispatchState === 'not-sent') {
        invalidatedNotSentEvidence = notSentEvidence;
        dispatchState = 'unknown'; dispatchBoundary = 'completed-after-not-sent'; notSentEvidence = null; saveDispatch();
        throw fail('EXECUTOR_DISPATCH_CONFLICT', '执行结果与未发送证据冲突');
      }
      // Each adapter owns its protocol's terminal receipt. Stop vocabularies
      // differ between harnesses; a generic service must not guess them.
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw fail('EXECUTOR_RESULT_UNCONFIRMED');
      const after = snapshot(await this.checkpoint(clone(this._bot(botId)), { signal: op.controller.signal, guard: settlementGuard })); settlementGuard();
      const receipt = { runId: op.runId, executorId: runBinding.executorId, generation: binding.generation,
        execution: executionRecord,
        revision: binding.revision + 1, completedAt: this.now(), outcome: 'completed',
        ...(typeof result.text === 'string' ? { output: { bytes: Buffer.byteLength(result.text),
          sha256: crypto.createHash('sha256').update(result.text).digest('hex') } } : {}),
        ...(authorityReceipt ? { authorityChange: authorityReceipt } : {}) };
      const completedTerminal = terminalState('completed', { ownerRef: 'executor:bot:' + botId, runId: op.runId,
        generation: binding.generation, source: 'executor-service', evidenceRef: terminalEvidenceRef || 'receipt:' + op.runId,
        ...(terminalTurnId ? { turnId: terminalTurnId } : {}) });
      this._save(botId, current => {
        settlementGuard();
        if (current.executorState?.runId !== op.runId || current.executorState.status !== 'running') throw fail('EXECUTOR_AUTHORITY_CHANGED');
        const projected = this.projectCompletion ? sync(this.projectCompletion(clone(current), clone(result), clone(receipt))) : current;
        if (!projected || projected.id !== botId || this._securityIdentity(projected) !== this._securityIdentity(current)) throw fail('EXECUTOR_AUTHORITY_CHANGED');
        settlementGuard();
        return { ...projected, executorBinding: { ...binding, revision: binding.revision + 1 },
          executorState: { ...current.executorState, status: 'idle', checkpoint: after, receipt,
            dispatch: { ...dispatchRecord(), state: dispatchState === 'prepared' ? 'unknown' : dispatchState },
            nativeTerminal: completedTerminal,
            ...(budget && current.executorState.budget ? { budget: { ...current.executorState.budget,
              clockObservation: budgetObservation, clockCheck: { state: budgetDecision.state, code: budgetDecision.code || null, checkedAtWallMs: this.now() } } } : {}),
            updatedAt: this.now() } };
      });
      return { ...result, executorReceipt: receipt, executorCheckpoint: after };
    } catch (error) {
      let knownNative = nativeTerminalCurrent(error);
      let knownDsh = !interruptionCode && !previousUnknown && !counts.tool && !counts.plugin &&
        runBinding?.executorId === 'dsh' && error?.code === 'ABORTED' &&
        require('./dsh-agent').isVerifiedDshCancellation(error, op.controller.signal);
      if ((knownNative || knownDsh) && trustedNotSent()) {
        invalidatedNotSentEvidence = notSentEvidence; notSentEvidence = null;
        dispatchState = 'unknown'; dispatchBoundary = 'native-terminal-after-not-sent'; knownNative = false; knownDsh = false;
      }
      if (savedRunning && !cleanupAttempted && !knownNative && (interruptionCode || op.controller.signal.aborted)) {
        cleanupAttempted = true;
        try { await this._boundedCloseSessions(botId, op); } catch (cleanup) { cleanupError = cleanup; }
      }
      if (!knownNative && !knownDsh) settlePlanStop(error);
      const knownOutputLimit = savedRunning ? dshOutputLimitCurrent(error) : false;
      const knownStatelessApi = savedRunning && !knownOutputLimit ? statelessModelFailureCurrent(error) : false;
      const knownNativePreEffect = savedRunning && !knownOutputLimit && !knownStatelessApi ? nativePreEffectCurrent(error) : false;
      const outputLimitEvidenceRef = knownOutputLimit ? 'model-output-limit:' + dispatchAttemptId : null;
      const statelessEvidenceRef = knownStatelessApi ? 'stateless-api-failure:' + dispatchAttemptId : null;
      const nativePreEffectEvidenceRef = knownNativePreEffect ? 'native-pre-effect:' + dispatchAttemptId : null;
      let failureRecordSaved = false;
      if (savedRunning) {
        try { this._save(botId, current => {
          if (current.executorState?.runId !== op.runId) throw fail('EXECUTOR_AUTHORITY_CHANGED');
          const safeNotSent = !cleanupError && trustedNotSent();
          const knownTerminal = !cleanupError && (knownNative || knownDsh || knownOutputLimit || knownStatelessApi || knownNativePreEffect);
          const terminal = knownTerminal ? terminalState(knownOutputLimit || knownStatelessApi || knownNativePreEffect || error.nativeTurnStatus === 'failed' ? 'failed' : 'canceled', {
            ownerRef: 'executor:bot:' + botId, runId: op.runId, generation: binding.generation,
            source: (knownNative && 'codex-app-server') || (knownNativePreEffect && runBinding.executorId) || (knownStatelessApi && (runBinding.executorId + '-api')) || 'dsh-runtime',
            ...(knownNative ? { turnId: error.nativeEvidence.turnId } : {}),
            evidenceRef: outputLimitEvidenceRef || statelessEvidenceRef || nativePreEffectEvidenceRef || (knownNative ? 'native-turn:' + error.nativeEvidence.turnId : 'dsh-clean-stop:' + dispatchAttemptId) })
            : safeNotSent ? terminalState('pending') : terminalState('unknown', {
              ownerRef: 'executor:bot:' + botId, runId: op.runId, generation: binding.generation,
              source: 'executor-service', ...(terminalTurnId ? { turnId: terminalTurnId } : {}),
              evidenceRef: terminalEvidenceRef || 'dispatch:' + dispatchAttemptId });
          if (safeNotSent && previousUnknown) {
            return { ...current, executorState: { ...previousUnknown, status: 'unknown',
              terminalRevisionHighWater: terminal.revision,
              retryNotSent: { runId: op.runId, dispatch: dispatchRecord(), nativeTerminal: terminal,
                ...(budget && current.executorState.budget ? { budget: current.executorState.budget } : {}), at: this.now() } } };
          }
          return { ...current, executorState: { ...current.executorState, status: safeNotSent || knownTerminal ? 'idle' : 'unknown',
            reason: cleanupError?.code || interruptionCode || error.code || (op.controller.signal.aborted && !op.abortedForFailure ? 'ABORTED' : 'EXECUTOR_FAILED'),
            effectMayHaveStarted: !safeNotSent && !knownOutputLimit && !knownStatelessApi && !knownNativePreEffect && started,
            dispatch: { ...dispatchRecord(), ...(knownOutputLimit ? { state: 'sent', evidenceRef: outputLimitEvidenceRef }
              : knownStatelessApi ? { state: 'sent', evidenceRef: statelessEvidenceRef }
              : knownNativePreEffect ? { state: 'not-sent', evidenceRef: nativePreEffectEvidenceRef }
              : { state: safeNotSent ? 'not-sent' : dispatchState === 'prepared' ? 'unknown' : dispatchState }) },
            nativeTerminal: terminal,
            ...(budget && current.executorState.budget && budgetDecision ? { budget: { ...current.executorState.budget,
              clockObservation: budgetObservation, clockCheck: { state: budgetDecision.state, code: budgetDecision.code || null, checkedAtWallMs: this.now() } } } : {}),
            updatedAt: this.now() } };
        }); failureRecordSaved = true; } catch (_) { this.faults.set(botId, 'EXECUTOR_COMMIT_UNKNOWN'); }
      }
      if (savedRunning || this.faults.has(botId)) {
        // TaskBoard and Supervisor must not interpret ambiguous execution as
        // an ordinary failure that may automatically launch a new attempt.
        const safe = failureRecordSaved && !cleanupError && (trustedNotSent() || knownNative || knownDsh || knownOutputLimit || knownStatelessApi || knownNativePreEffect);
        const reported = Object.assign(new Error(cleanupError?.message || error?.message || String(error)), {
          code: cleanupError?.code || interruptionCode || error?.code || 'EXECUTOR_FAILED', completionStatus: safe ? 'failed' : 'unknown', cause: error,
          outcomeUnknown: !safe,
          ...(error?.remediation ? { remediation: error.remediation } : {}),
          ...(safe && knownNative ? { nativeTurnStatus: error.nativeTurnStatus, nativeEvidence: clone(error.nativeEvidence) } : {}),
          ...(typeof error?.partialOutput === 'string' ? { partialOutput: error.partialOutput } : {}),
          ...(Array.isArray(error?.partialFiles) ? { partialFiles: error.partialFiles } : {})
        });
        throw reported;
      }
      if (interruptionCode && error?.code !== 'EXECUTOR_DRAIN_PENDING') throw fail('BUDGET_EXPIRED', '执行预算已到期，未开始执行器');
      throw error;
    } finally { removeAbort(); if (budgetTimer) clearTimeout(budgetTimer); }
  }

  async _boundedCloseSessions(botId, op) {
    let timer;
    const cleanup = Promise.resolve().then(() => this.closeSessions(botId, { operation: 'cancel', runId: op.runId }));
    // The physical close remains a dependency after a timeout. It cannot be
    // forgotten merely because the bounded wait has ended.
    op.dependencies.track(cleanup);
    try {
      await Promise.race([cleanup, new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail('EXECUTOR_CLEANUP_TIMEOUT', '执行器清理未确认，结果保持未知')), this.dependencyDrainTimeoutMs);
      })]);
    } catch (error) {
      throw error?.code ? error : fail('AGENT_CLEANUP_FAILED', error?.message || '执行器清理失败');
    } finally { if (timer) clearTimeout(timer); }
  }

  async stop(botId) {
    const op = this.active.get(botId);
    if (!op) {
      if (this.dependencies.get(botId)?.pendingCount) throw fail('EXECUTOR_DRAIN_PENDING');
      return this.inspect(botId);
    }
    if (op.kind !== 'run') throw fail('EXECUTOR_BUSY');
    op.callerStopRequested = true;
    op.controller.abort();
    try { await op.completion; }
    catch (error) { if (['AGENT_CLEANUP_FAILED', 'DESKTOP_CLEANUP_FAILED', 'EXECUTOR_COMMIT_UNKNOWN', 'EXECUTOR_DRAIN_PENDING', 'EXECUTOR_CLEANUP_TIMEOUT'].includes(error.code)) throw error; }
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

  async reconcileVerifiedNotSent(botId) {
    try {
      const bot = this._bot(botId);
      if (this.faults.has(botId) || this.active.has(botId) || this.dependencies.get(botId)?.pendingCount) return false;
      if (sync(this.isBusy(botId))) return false;
      if (bot.executorState?.status !== 'unknown') return false;
      const binding = this._binding(bot);
      const state = this._outcome(bot);
      if (state.status !== 'unknown' || !identifier(state.runId)) return false;
      const disp = bot.executorState?.dispatch;
      if (!disp || disp.state !== 'not-sent' || disp.boundary !== 'before-business-write') return false;
      if (!disp.notSentEvidence || typeof disp.notSentEvidence !== 'object' || disp.notSentInvalidated === true) return false;
      if (!Number.isInteger(disp.modelCalls) || disp.modelCalls !== 0 ||
          !Number.isInteger(disp.toolCalls) || disp.toolCalls !== 0 ||
          !Number.isInteger(disp.pluginCalls) || disp.pluginCalls !== 0) return false;
      await this.resolveUnknown({
        botId,
        expectedRevision: binding.revision,
        runId: state.runId,
        confirmed: true,
        note: '执行器核对：上一轮保有业务写入前未发送证据且调用计数为 0，已安全恢复空闲就绪态。'
      });
      return true;
    } catch (_) {
      return false;
    }
  }
}

module.exports = { ExecutorService };
