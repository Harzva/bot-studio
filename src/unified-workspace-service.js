'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { openUnifiedWorkspaceStore, RELATION_TYPES } = require('./unified-workspace-store');
const { openUnifiedThreadStore } = require('./unified-thread-store');
const { tunedThreadBinding } = require('./thread-execution-profiles');
const { UnifiedFileService } = require('./unified-file-service');
const { readProjectGoalEvidence, sameProjectGoalEvidence } = require('./project-goal-evidence');
const { CodexHistoryService } = require('./codex-history-service');
const { readVaultHistoryProjection, searchVaultHistoryProjection } = require('./vault-history-projection');
const { publicTask } = require('./tasks');
const taskRelations = require('./task-delegation-tree');
const { readProjectTaskRecovery, recoverProjectTask, assertProjectTaskRetrySource } = require('./project-task-recovery');
const { projectSessionExecution, projectSessionSummary } = require('./session-execution-projection');
const { sha, botAssetToken, sessionIdentity, projectAgentSessionThreadId, modelEvidence, capabilityMatrix, assembleManifest } = require('./unified-provenance');
const { localDocumentRefs, parseLocalKnowledgeSource } = require('./knowledge-context');
const {
  validateLivingBriefContent,
  resolveFallbackHomeContext,
  scanLocalAgentHomesFallback,
  readProjectDistillationInputs,
  distillProjectLivingBrief,
  formatUntrustedBriefMessage
} = require('./project-living-brief');
const {
  RECEIPT_ACTION,
  RECEIPT_EVIDENCE_KIND,
  RECEIPT_PROTOCOL_VERSION,
  RECEIPT_PROJECTION_VERSION,
  autoTaskReceiptOperationId,
  buildTaskReceiptProjection,
  buildTaskReceiptSnapshot,
  receiptIdFor
} = require('./task-receipt');
// M4 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：对齐上游 acp-flavor——执行框架差异=声明式钩子表。
const executorFlavors = require('./executor-flavors');
// M14 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：执行器工具路由——执行中的模型自主调用适应能力。
const { buildExecutorTools } = require('./executor-tools');
const { compactContext } = require('./context-compact');
const { planContextBudget, estimateMessagesTokens } = require('./context-budget');
const { captureRunBudget, budgetSnapshot, runtimeBudgetSample } = require('./execution-budget');
const botServiceContract = require('./bot-service-contract');
const { summarizeRunUsage } = require('./usage-accounting');
const { SessionHandoffService } = require('./session-handoff-service');
const { agentMcpStrategy } = require('./agents');
const {
  MAX_DELEGATION_DEPTH,
  DelegationRegistry,
  WorktreeLockRegistry,
  pathsOverlap,
  assertCanDelegate,
  normalizeDelegationChain,
  normalizeDelegationNode,
  runWithDelegationContext,
} = require('./delegation-guard');
// M1 (OPENBOT-UPSTREAM-ADOPTION-PLAN): 对齐上游 AGENT_STARTED_OPEN_TASKS 的 BOT 自建会话开数上限。
const BOT_OPEN_THREAD_LIMIT = 8;
// M3 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：对齐上游 CONTEXT_COMPACTION_THRESHOLD 的提交上下文预算与保留条数。
const CONTEXT_COMPACTION_THRESHOLD_CHARS = 96 * 1024;
const CONTEXT_COMPACTION_KEEP_MESSAGES = 20;
const uid = type => type + '_' + crypto.randomUUID();
const clone = value => structuredClone(value);
const { filesystemIdentity, sameFilesystemIdentity } = require('./fs-identity');
const filesystemSignature = stat => [stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
const reference = entity => ({ type: entity.type, id: entity.id });
const actor = { sourceType: 'desktop-owner', storeId: 'local', nativeId: 'owner' };
const botServiceAdmissions = new WeakMap();
const BOT_SERVICE_ADMISSION = Symbol('openbot.botServiceAdmission');
const continuationAdmissions = new WeakSet();
const BOT_SERVICE_CONTINUATION = Symbol('openbot.workspaceContinuation');
const THREAD_INPUT_AUTHOR = Symbol('openbot.threadInputAuthor');
const WORKTREE_RESERVATION = Symbol('openbot.worktreeReservation');
const PROJECT_TASK_RETRY_SOURCE = Symbol('openbot.projectTaskRetrySource');
const CANCEL_RECEIPT_SCHEMA = 'openbot.bot-service.cancel-receipt/1';
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
function isReadOnlyApiBinding(binding) {
  if (!binding || typeof binding !== 'object') return false;
  const executorId = typeof binding.executorId === 'string' ? binding.executorId : '';
  if (!executorId || executorId.startsWith('agent:') || executorId.startsWith('agui:')) return false;
  return binding.transport == null || binding.transport === 'api';
}
const fields = entity => Object.fromEntries(Object.entries(entity).filter(([key]) => !['spaceId', 'schemaVersion', 'revision', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt'].includes(key)));
const unresolvedRun = run => Boolean(run && (run.outcomeUnknown === true ||
  (run.status === 'needs_review' && run.outcomeUnknown !== false)));
const nativeLinkKey = (spaceId, id) => String(spaceId) + '\u0000' + String(id);
const text = (value, max = 8192) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) fail('UW_INVALID_INPUT', '文字为空或超过长度上限');
  return value.trim();
};
const stableId = (type, ...parts) => type + '_' + sha(parts).slice(0, 40);
function vaultHistorySourceId(thread) {
  const imported = thread.importedSession;
  const id = imported?.sourceConversationId;
  if (imported?.schema === 'botstudio.local-vault-session/1' &&
      typeof id === 'string' && id.trim() && id.length <= 8192 && !id.includes('\0')) return id;
  return null;
}
function isIndexOnlyVaultHistory(thread) {
  const imported = thread.importedSession;
  if (imported?.schema !== 'botstudio.local-vault-session/1' || imported.transcript !== 'index-only' ||
      thread.historyHandoff?.status === 'ready') return false;
  const native = thread.nativeContinuation;
  return !(native?.selectionEvidence?.kind === 'explicit-owner-selection' && ['resume', 'fork'].includes(native.mode) &&
    [native.sourceId, native.sourceThreadId, native.nativeThreadId, native.cwd].every(value => typeof value === 'string' && value.trim()));
}
function contextRecoveryMessage(recovery, transport) {
  if (!recovery) return null;
  if (recovery.terminal !== true) {
    return '上下文可能超限，但结果未确认；本轮未自动重放，也未切换原生接续。请先核对本轮记录。';
  }
  if (transport === 'cli' || recovery.nextSessionMode === 'manual-cli-retry') {
    return '上下文超限，本轮未重放，记录已保留；CLI 没有可接续的原生会话，请人工重试。';
  }
  if (recovery.detached !== true || recovery.persistence === 'failed') {
    return '上下文超限，本轮未重放，记录已保留；未能确认原生接续已失效，请先核对运行详情。';
  }
  return transport === 'acp'
    ? '上下文超限，本轮未重放，记录已保留；下一轮将新建 ACP 会话。'
    : '上下文超限，本轮未重放，记录已保留；下一轮将使用新的原生上下文。';
}
function inspectWorktree(canonicalPath) {
  try {
    const git = execFileSync('git', ['-C', canonicalPath, 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { encoding: 'utf8', timeout: 300, maxBuffer: 32768, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
    if (git.length === 3) return { topLevel: fs.realpathSync(git[0]), gitDirectory: fs.realpathSync(git[1]), commonDirectory: fs.realpathSync(path.resolve(canonicalPath, git[2])), evidence: 'git-rev-parse' };
  } catch (_) { /* A plain folder is valid; unavailable Git metadata stays unknown. */ }
  return null;
}

// Desktop-owner API, never exposed to remote callers or model tools. Every
// public operation re-resolves the original space/BOT authority and only fixed
// commands reach metadata. IPC cannot provide SQL, an executable, or a path.
class UnifiedWorkspaceService {
  constructor({ dir, getSnapshot, getBot, getLegacyMessages, describeExecution, execute, prewarm = null, bindThreadExecution = null, resolveThreadExecution = null, runtimeGate = null, onChanged = () => {}, fileOptions = {}, startupSpaceIds = ['personal'], authorizeBotContextEntry = null, getMarketKnowledge = null, getMarketKnowledgeBinding = null, isLocalKnowledgeCurrent = null, codexHistoryOptions = {}, codexSubagents = null, agentConnections = null, contextCompaction = null, providerBudgets = null, onRunSettled = null, onTaskReflection = null, botService = null, delegationRegistry = null, worktreeLockRegistry = null, agentMcpChecker = null, handoffDraftGenerator = null, handoffColdStartConfirmer = null, nativeHandoffPreparer = null, sidecarAdvise = null }) {
    if (!path.isAbsolute(dir || '') || [getSnapshot, getBot, getLegacyMessages, describeExecution, execute].some(fn => typeof fn !== 'function')) fail('UW_HOST_POLICY_REQUIRED', '统一工作空间需要宿主权威与执行接口');
    this.dir = dir; this.getSnapshot = getSnapshot; this.getBot = getBot; this.getLegacyMessages = getLegacyMessages;
    this.describeExecution = describeExecution; this.execute = execute; this.prewarm = prewarm; this.onChanged = onChanged; this.runtimeGate = runtimeGate;
    this.bindThreadExecution = bindThreadExecution; this.resolveThreadExecution = resolveThreadExecution;
    this.delegationRegistry = delegationRegistry || new DelegationRegistry();
    this.worktreeLockRegistry = worktreeLockRegistry || new WorktreeLockRegistry();
    this.agentMcpChecker = typeof agentMcpChecker === 'function' ? agentMcpChecker : null;
    // M3：宿主可注入压缩预算（测试可覆写实例字段）。
    this.contextCompaction = contextCompaction;
    // M6 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：预算按 provider 分账（对齐上游 usage-limit-gate 分家记账）。
    this.providerBudgets = providerBudgets;
    // M14：RSI 结果端口——运行结算事件回传宿主 evaluator（对齐 RSI v0.2“接任务完成事件”）。
    this.onRunSettled = onRunSettled;
    this.onTaskReflection = onTaskReflection;
    this.authorizeBotContextEntry = authorizeBotContextEntry;
    this.getMarketKnowledge = getMarketKnowledge;
    this.getMarketKnowledgeBinding = getMarketKnowledgeBinding;
    this.isLocalKnowledgeCurrent = isLocalKnowledgeCurrent;
    this.botService = this.configureBotService(botService);
    this.codexHistoryOptions = codexHistoryOptions; this.codexHistory = null;
    this.codexSubagents = codexSubagents;
    this.agentConnections = agentConnections;
    this.historyRetirements = new Set();
    this.active = new Map(); this.threadRuns = new Map(); this.executionQueues = new Map(); this.fileProofs = new Map();
    // Thread detail reads are frequent during navigation. Keep the fully
    // validated projection for the transcript revision that produced it so a
    // second read in the same turn does not re-expand the same messages and
    // delegated result references from disk.
    this.messageProjectionCache = new Map();
    this.closed = false; this.closing = false;
    this.seenSpaces = new Set(startupSpaceIds);
    this.blockedNativeLinks = new Set();
    this.cancelReceiptUnknown = new Set();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.repository = openUnifiedWorkspaceStore({ file: path.join(dir, 'workspace.db'), authorize: input => this.authorize(input) });
    this.transcripts = openUnifiedThreadStore({ dir: path.join(dir, 'transcripts'), authorize: input => this.authorize(input) });
    this.handoffs = new SessionHandoffService({
      service: this,
      generateDraft: handoffDraftGenerator,
      confirmColdStart: handoffColdStartConfirmer,
      nativeHandoffPreparer,
      advise: sidecarAdvise,
    });
    try { this.startupRecovery = this.reconcileStartup(startupSpaceIds); }
    catch (error) { this.repository.close(); throw error; }
    this._worktreeConflictChecker = ({ realCwd, excludeOwnerId }) =>
      this.findUnresolvedWriteRunConflict({ realCwd, excludeOwnerId });
    this._unregisterWorktreeConflictChecker = this.worktreeLockRegistry.registerExternalConflictChecker(this._worktreeConflictChecker);
    this.files = new UnifiedFileService({ dir: path.join(dir, 'file-index'), ...fileOptions,
      authorizeRoot: async (spaceId, rootId) => this.root(spaceId, rootId),
      onChanged: event => this.fileChanged(event) });
  }
  configureBotService(botService) {
    if (!botService) return null;
    if (!botService.host || !botService.authority || !botService.ownerStore || typeof botService.caller !== 'function' ||
        typeof botService.authority.check !== 'function' || typeof botService.ownerStore.assertCurrent !== 'function' ||
        Number.isSafeInteger(botService.timeoutMs) === false || botService.timeoutMs < 1 ||
        botService.timeoutMs > 3600000) fail('BOT_SERVICE_HOST_POLICY_REQUIRED', '统一工作空间需要可信 BotService 宿主端口');
    return Object.freeze({ host: botService.host, caller: botService.caller,
      authority: botService.authority, ownerStore: botService.ownerStore,
      timeoutMs: botService.timeoutMs });
  }
  // Startup reconciliation consumes committed local evidence only. A missing
  // native receipt is never repaired by sending a prompt or inventing a reply.
  // The host supplies spaces it may currently access; revoked scopes are
  // reported without opening their messages or widening their authority.
  reconcileStartup(spaceIds = ['personal']) {
    if (!Array.isArray(spaceIds) || spaceIds.some(id => typeof id !== 'string')) fail('UW_INVALID_SCOPE', '恢复范围必须由宿主明确提供');
    const report = { automaticReplayAllowed: false, spaces: [], issues: [] };
    for (const spaceId of new Set(spaceIds)) {
      try {
        this.selection(spaceId);
        let pending = [];
        try { pending = this.repository.listPendingOperations({ spaceId }).filter(operation => operation.kind === 'thread-execution'); }
        catch (error) {
          if (error.code !== 'SCOPE_DENIED') throw error;
          // A revoked BOT can hide one old outbox. Continue with visible Runs,
          // but do not inspect that inaccessible operation through raw SQL.
          report.issues.push({ spaceId, code: error.code, recoveryAction: 'restore_authorized_source_then_reopen' });
        }
        const runs = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true }).filter(run => run.operationId);
        const ids = new Set(runs.map(run => run.id));
        let changed = 0;
        for (const run of runs) {
          if (run.contextRecovery?.persistence === 'failed' && typeof run.contextRecovery.blockedNativeSessionLinkId === 'string') {
            this.blockedNativeLinks.add(nativeLinkKey(spaceId, run.contextRecovery.blockedNativeSessionLinkId));
          }
          if (this.active.has(run.id)) continue;
          if (this.reconcileRecoveredRun(spaceId, run)) changed++;
        }
        for (const operation of pending) if (!ids.has(operation.intent.runId)) {
          // Older pre-atomic versions may have only an intent. Absence of a Run
          // is not proof of non-dispatch; retain the gap, expose it, never invent
          // a Thread, Run, model, native session or transcript from its hash.
          const receipt = { runId: operation.intent.runId, reason: 'missing_run_metadata', externalDispatch: 'unknown', automaticReplayAllowed: false };
          this.repository.recordOperationStep({ spaceId, operationId: operation.operationId, stepId: 'startup-missing-run-v1', status: 'needs_review', receipt });
          report.issues.push({ spaceId, operationId: operation.operationId, code: 'UW_RECOVERY_RUN_MISSING' });
        }
        report.spaces.push({ spaceId, status: 'reconciled', changed, pendingOperations: pending.length });
      } catch (error) {
        if (!['SCOPE_DENIED', 'UW_SCOPE_REVOKED', 'UW_BOT_REVOKED', 'UW_FORBIDDEN'].includes(error.code)) throw error;
        report.issues.push({ spaceId, code: error.code, recoveryAction: 'restore_authorized_source_then_reopen' });
        report.spaces.push({ spaceId, status: 'unavailable' });
      }
    }
    this.startupRecovery = report;
    return clone(report);
  }
  reconcileRecoveredRun(spaceId, run) {
    const operation = this.repository.getOperation({ spaceId, operationId: run.operationId });
    if (operation && operation.kind !== 'thread-execution') return false;
    if (operation && operation.intent.runId !== run.id) fail('UW_RECOVERY_CONFLICT', '执行与 outbox 身份不一致，需要核查原记录');
    const steps = operation?.steps || [];
    const result = steps.find(step => step.status === 'confirmed' && step.receipt?.runId === run.id && step.receipt?.messageId && /^[a-f0-9]{64}$/.test(step.receipt?.outputDigest || ''));
    const messages = this.transcripts.read({ spaceId, threadId: run.threadId }).messages;
    const output = messages.find(message => message.id === run.outputMessageId && message.runId === run.id && message.role === 'bot' && !message.resultRef);
    const confirmed = operation?.status === 'confirmed' && result && result.receipt.messageId === run.outputMessageId;
    const outputStatus = !output ? 'missing' : confirmed && sha(output.text) !== result.receipt.outputDigest ? 'corrupt' : 'available';
    const known = confirmed || run.status === 'done' && output;
    const hasDispatch = steps.some(step => step.status === 'dispatched');
    const original = this.repository.getHistory({ spaceId, ref: reference(run) })[0];
    const atomicPrepared = operation?.status === 'prepared' && !hasDispatch && !result &&
      operation.initialRunRef?.id === run.id && original?.revision === operation.initialRunRevision &&
      original.status === 'queued' && original.operationId === run.operationId;
    const interrupted = ['queued', 'running'].includes(run.status) || run.status === 'done' &&
      operation && ['prepared', 'dispatched', 'needs_review'].includes(operation.status) && !known;
    const recovered = run.startupRecovery;
    if (!known && !interrupted && !recovered) return false;
    // Store the classification once with the Run. If the process fails between
    // this metadata transaction and the outbox step, the same evidence/receipt
    // is reused on the next startup rather than reclassifying the half-success.
    const classification = known ? 'known_result' : recovered?.classification || (atomicPrepared ? 'not_dispatched' : 'unknown_outcome');
    const recovery = recovered || { schema: 1, classification, operationId: run.operationId,
      externalDispatch: classification === 'not_dispatched' ? false : classification === 'known_result' || hasDispatch ? true : 'unknown',
      automaticReplayAllowed: false };
    const patch = classification === 'known_result' ? { status: 'done', outcomeUnknown: false, outputStatus,
      outputError: outputStatus === 'available' ? null : { code: outputStatus === 'missing' ? 'UW_OUTPUT_MISSING' : 'UW_OUTPUT_CORRUPT',
        message: '执行已确认完成，但原输出缺失或摘要不匹配；未重建内容，也没有重新执行。' } } : {
      status: classification === 'not_dispatched' ? 'failed' : 'needs_review', outcomeUnknown: classification !== 'not_dispatched',
      externalDispatch: recovery.externalDispatch,
      error: { code: classification === 'not_dispatched' ? 'UW_INTERRUPTED_BEFORE_DISPATCH' : 'UW_INTERRUPTED_OUTCOME_UNKNOWN',
        message: classification === 'not_dispatched' ? '上次进程在提交执行前中断；没有自动重发。' : '上次进程中断，执行结果尚未确认；请核对原生回执，没有自动重发。' }
    };
    let task = run.taskRef ? this.read(spaceId, 'WorkTask', run.taskRef.id) : null;
    if (classification === 'known_result' && task?.parentWorkTaskId && task.returnThreadId && run.returnStatus !== 'returned') {
      patch.returnStatus = outputStatus === 'available' ? 'needs_repair' : 'blocked_missing_output';
      patch.returnError = patch.outputError || run.returnError || { code: 'UW_RETURN_INTERRUPTED', message: '执行结果已保存，回传元数据尚未确认；请显式修复回传。' };
    }
    const updated = { ...fields(run), ...patch, startupRecovery: recovery };
    const commands = [];
    if (sha(fields(run)) !== sha(updated)) commands.push({ kind: 'put', entity: updated, expectedRevision: run.revision });
    if (task && task.status === 'running') {
      // Another attempt may already have advanced this business task. An older
      // interrupted attempt must not overwrite the status of a later attempt.
      const later = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true }).some(candidate => candidate.taskRef?.id === task.id &&
        candidate.id !== run.id && this.repository.getHistory({ spaceId, ref: reference(candidate) })[0]?.revision > original.revision);
      const status = classification === 'known_result' && (!run.goalSupervision || run.goalSupervision.status === 'awaiting_review')
        ? 'awaiting_review' : classification === 'not_dispatched' ? 'failed' : 'waiting_input';
      if (!later) commands.push({ kind: 'put', entity: { ...fields(task), status }, expectedRevision: task.revision });
    }
    if (commands.length) this.write(spaceId, 'startup-recovery:' + sha([run.id, run.revision, commands]), commands);
    if (operation && !['confirmed', 'failed'].includes(operation.status)) {
      if (classification === 'known_result') {
        // Only a durable done Run plus its original output promotes an
        // unconfirmed outbox; an output-only JSON append is left uncertain.
        if (!output) fail('UW_RECOVERY_CONFLICT', '完成记录缺少可核对的原输出');
        this.repository.recordOperationStep({ spaceId, operationId: run.operationId, stepId: 'startup-result-v1', status: 'confirmed',
          receipt: { runId: run.id, messageId: output.id, outputDigest: sha(output.text), recoveredFrom: 'durable_done_run_and_output' } });
      } else this.repository.recordOperationStep({ spaceId, operationId: run.operationId, stepId: 'startup-interrupted-v1',
        status: classification === 'not_dispatched' ? 'failed' : 'needs_review', receipt: { runId: run.id, ...recovery } });
    }
    return commands.length > 0;
  }
  selection(spaceId) {
    if (this.closed) fail('UW_CLOSED', '工作空间已关闭');
    if (typeof spaceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(spaceId)) fail('UW_INVALID_SCOPE', '无效空间');
    const snapshot = this.getSnapshot(spaceId);
    if (spaceId === 'personal') { this.seenSpaces.add(spaceId); return { snapshot, name: '个人空间', bots: snapshot.bots || [] }; }
    const space = snapshot.spaces?.find(value => value.id === spaceId);
    if (!space) fail('UW_SCOPE_REVOKED', '空间已不存在或已撤销访问');
    this.seenSpaces.add(spaceId);
    return { snapshot, name: space.name, bots: (snapshot.bots || []).filter(bot => space.memberBotIds.includes(bot.id)) };
  }
  botId(spaceId, botRef) {
    const selected = this.selection(spaceId);
    if (!botRef || botRef.type !== 'BotInstanceRef') fail('UW_INVALID_BOT', '请选择明确的 BOT 实例');
    if (/^threadexec_[a-f0-9]{40}$/.test(botRef.id)) {
      const profile = this.read(spaceId, 'BotInstanceRef', botRef.id);
      if (profile.executionThreadId && profile.botId === 'thread_exec_' + profile.executionThreadId &&
          botRef.id === stableId('threadexec', spaceId, profile.executionThreadId)) return profile.botId;
      fail('UW_BOT_REVOKED', '会话执行身份已不可用');
    }
    const bot = selected.bots.find(bot => this.botReference(spaceId, bot.id).id === botRef.id);
    if (!bot) fail('UW_BOT_REVOKED', 'BOT 已删除或不在这个空间');
    return bot.id;
  }
  botReference(spaceId, botId) {
    const instance = spaceId === 'personal' ? null : this.getSnapshot(spaceId).instances?.find(value => value.spaceId === spaceId && value.botId === botId);
    return { type: 'BotInstanceRef', id: stableId('botref', spaceId, instance?.temporary ? instance.instanceId : botId) };
  }
  leaveTemporaryBots(spaceId, botIds) {
    for (const runtime of this.active.values()) if (runtime.spaceId === spaceId && botIds.includes(runtime.bot.id)) runtime.controller.abort();
    this.changed(spaceId);
  }
  authorize({ spaceId, ref, sourceRef }) {
    try {
      const selected = this.selection(spaceId);
      if ((sourceRef?.sourceType === 'unified-thread' && sourceRef.storeId?.startsWith('team-async:')) || ['team-artifact-root', 'team-derived-task'].includes(sourceRef?.sourceType)) return this.authorizeTeamSource?.({ spaceId, sourceRef }) === true;
      if (ref?.type === 'BotInstanceRef' && !/^threadexec_[a-f0-9]{40}$/.test(ref.id) && !selected.bots.some(bot => this.botReference(spaceId, bot.id).id === ref.id)) return false;
      if (sourceRef?.sourceType === 'bot-messages') return selected.bots.some(bot => bot.id === sourceRef.nativeId);
      if (sourceRef?.sourceType === 'legacy-task-messages') return selected.snapshot.legacyTasks?.some(task => task.id === sourceRef.nativeId && selected.bots.some(bot => bot.id === task.botId)) === true;
      if (sourceRef?.sourceType === 'unified-message-prefix') {
        const thread = this.thread(spaceId, sourceRef.storeId), separator = sourceRef.nativeId.indexOf(':'), count = Number(sourceRef.nativeId.slice(0, separator));
        const prefix = this.messages(spaceId, thread).filter(message => ['user','bot'].includes(message.role)).slice(0, count).map(message => ({ messageId: message.id || null, text: String(message.text) }));
        return count > 0 && prefix.length === count && sha(prefix) === sourceRef.nativeId.slice(separator + 1);
      }
      if (sourceRef?.sourceType === 'market-knowledge-reference') {
        const original = selected.bots.find(bot => sourceRef.storeId === spaceId + ':' + this.botReference(spaceId, bot.id).id);
        if (!original) return false;
        const bot = this.getBot({ spaceId, botId: original.id });
        const local = parseLocalKnowledgeSource(sourceRef.nativeId);
        if (local) return (!local.binding || this.getMarketKnowledgeBinding?.({ spaceId, bot }) === local.binding) &&
          this.isLocalKnowledgeCurrent?.({ spaceId, botId: bot.id }, local.refs) === true;
        return Boolean(sourceRef.nativeId && this.getMarketKnowledgeBinding?.({ spaceId, bot }) === sourceRef.nativeId);
      }
      if (['bot-context-item', 'bot-context-entry'].includes(sourceRef?.sourceType)) {
        if (sourceRef.storeId?.startsWith(spaceId + ':threadexec_')) {
          const profile = this.read(spaceId, 'BotInstanceRef', sourceRef.storeId.slice(spaceId.length + 1));
          if (!profile.executionThreadId || profile.id !== stableId('threadexec', spaceId, profile.executionThreadId)) return false;
          this.thread(spaceId, profile.executionThreadId);
          // A project profile has no owner BOT assets. Historical text remains
          // readable when a model credential is removed; new dispatch rechecks it.
          return false;
        }
        const original = selected.bots.find(bot => sourceRef.storeId === spaceId + ':' + this.botReference(spaceId, bot.id).id);
        if (!original) return false;
        if (sourceRef.sourceType === 'bot-context-entry') return typeof this.authorizeBotContextEntry === 'function' &&
          this.authorizeBotContextEntry({ spaceId, botId: original.id, nativeId: sourceRef.nativeId }) === true;
        const bot = this.getBot({ spaceId, botId: original.id });
        const candidates = [...(bot.files || []).map(value => ['file', value]), ...(bot.skills || []).map(value => ['skill', value]),
          ...(bot.memory?.profile ? [['memory-profile', String(bot.memory.profile).trim()]] : []), ...(bot.memory?.journal || []).map(value => ['memory-journal', value]),
          ...(bot.sharedAssets?.knowledge || []).map(knowledge => ['shared-knowledge', { version: bot.sharedAssets.version, digest: bot.sharedAssets.digest || '', knowledge }])];
        return candidates.some(([kind, value]) => botAssetToken(kind, value) === sourceRef.nativeId);
      }
      if (sourceRef?.sourceType === 'bot-context') {
        if (sourceRef.storeId?.startsWith(spaceId + ':threadexec_')) {
          const profile = this.read(spaceId, 'BotInstanceRef', sourceRef.storeId.slice(spaceId.length + 1));
          return profile.executionThreadId && profile.id === stableId('threadexec', spaceId, profile.executionThreadId) &&
            Boolean(this.thread(spaceId, profile.executionThreadId));
        }
        const original = selected.bots.find(bot => sourceRef.storeId === spaceId + ':' + this.botReference(spaceId, bot.id).id);
        if (!original) return false;
        const bot = this.getBot({ spaceId, botId: original.id });
        if (sourceRef.nativeId === 'memory') return Boolean(bot.memory?.profile || bot.memory?.journal?.length);
        if (sourceRef.nativeId === 'skills') return Boolean(bot.skills?.length);
        if (sourceRef.nativeId === 'files') return Boolean(bot.files?.length);
        return true;
      }
      if (sourceRef?.sourceType === 'org-conversation') return selected.bots.some(bot => {
        const instance = selected.snapshot.instances?.find(item => item.spaceId === spaceId && item.botId === bot.id);
        return sourceRef.nativeId === 'private:' + spaceId + ':' + bot.id ||
          sourceRef.nativeId === 'group:' + spaceId ||
          Boolean(instance?.temporary && sourceRef.nativeId === 'visit:' + instance.instanceId);
      });
      if (sourceRef?.sourceType === 'file') {
        const root = this.root(spaceId, sourceRef.storeId);
        const proof = this.fileProofs.get(JSON.stringify([spaceId, sourceRef.storeId, sourceRef.nativeId]));
        if (!proof || proof.rootRevision !== root.revision) return false;
        const canonical = fs.realpathSync(proof.path);
        if (!canonical.startsWith(root.canonicalPath + path.sep)) return false;
        const stat = fs.statSync(canonical, { bigint: true });
        return filesystemIdentity(stat) === proof.filesystemIdentity;
      }
      if (sourceRef?.sourceType === 'unified-message') {
        const thread = this.thread(spaceId, sourceRef.storeId);
        const message = this.transcripts.read({ spaceId, threadId: thread.id }).messages.find(message => message.id === sourceRef.nativeId);
        if (!message) return false;
        if (message.role === 'bot' && message.runId && this.read(spaceId, 'Run', message.runId).outputStatus === 'corrupt') return false;
        if (!message.resultRef) return true;
        const source = this.thread(spaceId, message.resultRef.threadId);
        return this.transcripts.read({ spaceId, threadId: source.id }).messages.some(item => item.id === message.resultRef.messageId && item.runId === message.resultRef.runId && !item.resultRef);
      }
      if (sourceRef?.sourceType === 'project-living-brief') {
        if (sourceRef.storeId !== spaceId) return false;
        const briefId = String(sourceRef.nativeId || '').split(':rev:')[0];
        if (!briefId) return false;
        const brief = this.read(spaceId, 'ProjectLivingBrief', briefId);
        if (!brief || brief.deletedAt || brief.archivedAt) return false;
        const project = this.read(spaceId, 'Project', brief.projectId);
        return Boolean(project && !project.deletedAt && !project.archivedAt);
      }
      if (sourceRef?.sourceType === 'legacy-message') {
        const thread = this.thread(spaceId, sourceRef.storeId);
        const messages = this.getLegacyMessages({ spaceId, thread });
        if (sha(messages) !== thread.messageDigest) return false;
        const anchor = this.repository.resolveLegacyMessage({ spaceId, sourceRef: thread.messageSourceRef, messageId: sourceRef.nativeId });
        return Boolean(anchor && !anchor.deletedAt);
      }
      return true;
    } catch (_) { return false; }
  }
  changed(spaceId, source = 'metadata', extra = {}) {
    try { if (!this.closed && spaceId) this.onChanged({ spaceId, source, revision: this.repository.getRevision({ spaceId }), ...extra }); }
    catch (_) { /* A late event cannot recreate access to a revoked space. */ }
  }
  fileChanged(event) {
    if (!event || !['progress', 'dirty', 'indexed', 'unavailable'].includes(event.type)) return;
    try { this.root(event.spaceId, event.rootId); }
    catch (_) { this.changed(event.spaceId, 'files'); return; }
    const fileEvent = { type: event.type, rootId: event.rootId, changed: event.changed === true };
    if (event.type === 'dirty' || event.type === 'unavailable') fileEvent.changed = true;
    if (event.coverage) {
      fileEvent.coverage = {};
      for (const key of ['rootId', 'status', 'indexRevision', 'updatedAt', 'scanning', 'discovered', 'nameCovered', 'contentCovered', 'directories', 'ignored', 'binary', 'tooLarge', 'unreadable', 'unsupportedEncoding', 'symlinkCount', 'unstable']) {
        if (Object.hasOwn(event.coverage, key)) fileEvent.coverage[key] = event.coverage[key];
      }
    }
    this.changed(event.spaceId, 'files', { fileEvent });
  }
  read(spaceId, type, id) { return this.repository.getEntity({ spaceId, ref: { type, id } }); }
  write(spaceId, operationId, commands, operationMetadata = null) {
    return this.repository.apply({ spaceId, operationId, actorRef: actor, commands,
      ...(operationMetadata === null ? {} : { operationMetadata }) });
  }
  put(spaceId, operationId, entity, previous) {
    return this.write(spaceId, operationId, [{ kind: 'put', entity, expectedRevision: previous?.revision || 0 }]).results[0].entity;
  }
  creationFields(spaceId, operationId, entityId) {
    // A replay must keep the original creator (including pre-feature absence).
    // This API is desktop-owner-only; caller-supplied creator data is never used.
    const prior = this.repository.getOperation({ spaceId, operationId });
    const previous = prior?.results?.find(result => result.entity?.id === entityId)?.entity;
    if (previous) return previous.creator ? { creator: clone(previous.creator) } : {};
    return { creator: { kind: 'human', id: 'human:desktop-owner:local:owner', name: 'Human', avatar: '', color: '',
      actorRef: clone(actor), evidence: { kind: 'desktop-owner-command' } } };
  }
  // TaskReceipt v0 evidence collection. This deliberately re-reads the
  // authoritative store instead of reusing detail's root/file availability
  // filters: an offline file worker must not look like changed evidence.
  taskReceiptEvidenceSet(spaceId, task) {
    const taskRef = reference(task);
    const runs = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true })
      .filter(run => run.taskRef?.type === 'WorkTask' && run.taskRef.id === task.id);
    const relations = new Map();
    for (const relation of this.repository.queryRelations({ spaceId, ref: taskRef, includeEnded: true })) relations.set(relation.id, relation);
    for (const run of runs) {
      for (const relation of this.repository.queryRelations({ spaceId, ref: reference(run), includeEnded: true })) relations.set(relation.id, relation);
    }
    const runIds = new Set(runs.map(run => run.id));
    const contextSnapshots = this.repository.listContextSnapshotReceiptEvidence({ spaceId })
      .filter(snapshot => runIds.has(snapshot.runId));
    // Run-only events are read separately: a Run activity is not guaranteed to
    // carry taskRef, and approvals are Run activities.
    const activities = new Map();
    for (const event of this.repository.listActivities({ spaceId, ref: taskRef })) activities.set(event.id, event);
    for (const run of runs) {
      for (const event of this.repository.listActivities({ spaceId, ref: reference(run) })) activities.set(event.id, event);
    }
    return { task: this.read(spaceId, 'WorkTask', task.id), runs, relations: [...relations.values()],
      contextSnapshots, activities: [...activities.values()] };
  }
  taskReceiptCompletionReceipts(spaceId, activities) {
    const receipts = {};
    for (const activity of activities) {
      if (activity.action !== 'task_completion_confirmed') continue;
      const runId = activity.evidence?.runId || activity.runRef?.id;
      const messageId = activity.evidence?.messageId;
      if (!runId || !messageId) continue;
      try {
        const run = this.read(spaceId, 'Run', runId);
        const operation = this.repository.getOperation({ spaceId, operationId: run.operationId });
        const receipt = operation?.steps?.find(step => step.status === 'confirmed' &&
          step.receipt?.runId === runId && step.receipt?.messageId === messageId &&
          /^[a-f0-9]{64}$/.test(step.receipt?.outputDigest || ''))?.receipt;
        if (receipt) receipts[activity.id] = { operationId: run.operationId || null, outputDigest: receipt.outputDigest };
      } catch (_) { /* Keep the completion indexed even when its receipt is unavailable. */ }
    }
    return receipts;
  }
  latestTaskReceiptAnchor(spaceId, taskId) {
    const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    return this.repository.listActivities({ spaceId, ref: { type: 'WorkTask', id: taskId } })
      .filter(event => event.action === RECEIPT_ACTION)
      .sort((a, b) => (b.revision - a.revision) ||
        compare(String(b.occurredAt || ''), String(a.occurredAt || '')) ||
        compare(String(b.id), String(a.id)))[0] || null;
  }
  taskReceiptProjection(spaceId, task) {
    const evidence = this.taskReceiptEvidenceSet(spaceId, task);
    return buildTaskReceiptProjection({ ...evidence,
      completionReceipts: this.taskReceiptCompletionReceipts(spaceId, evidence.activities),
      spaceRevision: this.repository.getRevision({ spaceId }),
      anchor: this.latestTaskReceiptAnchor(spaceId, task.id) });
  }
  taskReceiptAnchorEvent(spaceId, task, snapshot, { trigger, asOf }) {
    const receiptId = receiptIdFor({ spaceId, taskId: task.id, evidenceSetDigest: snapshot.evidenceSetDigest });
    return {
      id: receiptId,
      action: RECEIPT_ACTION,
      objectRef: { type: 'WorkTask', id: task.id },
      taskRef: { type: 'WorkTask', id: task.id },
      evidence: {
        kind: RECEIPT_EVIDENCE_KIND,
        protocolVersion: RECEIPT_PROTOCOL_VERSION,
        projectionVersion: RECEIPT_PROJECTION_VERSION,
        receiptId,
        scope: 'task',
        trigger,
        watermark: {
          spaceRevision: this.repository.getRevision({ spaceId }),
          taskRevision: task.revision,
          asOf,
          runSetDigest: snapshot.runSetDigest,
          evidenceSetDigest: snapshot.evidenceSetDigest
        },
        coverage: snapshot.coverage,
        unknownDomains: snapshot.unknownDomains,
        counts: snapshot.counts,
        overallCoverage: snapshot.overallCoverage,
        authorizationRef: null,
        projectionDigest: snapshot.projectionDigest
      }
    };
  }
  sealTaskReceipt({ spaceId, taskId, trigger, expectedEvidenceSetDigest, expectedTaskRevision, operationId }) {
    const task = this.read(spaceId, 'WorkTask', taskId);
    const hasExpectedTaskRevision = expectedTaskRevision !== undefined && expectedTaskRevision !== null;
    if (hasExpectedTaskRevision && (!Number.isSafeInteger(expectedTaskRevision) || expectedTaskRevision < 0)) {
      fail('UW_INVALID_INPUT', '任务版本格式无效');
    }
    const operationMetadata = {
      schema: 'openbot.task-receipt.seal-operation/1',
      operationKind: 'task_receipt_seal',
      taskId: task.id,
      trigger,
      expectedEvidenceSetDigest,
      expectedTaskRevisionPresent: hasExpectedTaskRevision,
      expectedTaskRevision: hasExpectedTaskRevision ? expectedTaskRevision : null
    };
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior?.results) {
      // A replay returns the first anchor even after evidence changed. It must
      // never recompute asOf, receiptId or digests from the current store.
      const anchor = prior.results.map(result => result.entity)
        .find(entity => entity?.type === 'ActivityEvent' && entity.action === RECEIPT_ACTION);
      const metadata = prior.operationMetadata;
      // A duplicate operation may point at an immutable anchor produced by an
      // earlier automatic trigger. Replay is bound to the saved request
      // metadata; the anchor keeps the trigger that actually created it.
      const sameMetadata = metadata && metadata.schema === operationMetadata.schema &&
        metadata.operationKind === operationMetadata.operationKind &&
        metadata.taskId === operationMetadata.taskId &&
        metadata.trigger === operationMetadata.trigger &&
        metadata.expectedEvidenceSetDigest === operationMetadata.expectedEvidenceSetDigest &&
        metadata.expectedTaskRevisionPresent === operationMetadata.expectedTaskRevisionPresent &&
        metadata.expectedTaskRevision === operationMetadata.expectedTaskRevision;
      if (!anchor || !sameMetadata ||
          anchor.taskRef?.id !== task.id ||
          (expectedEvidenceSetDigest !== undefined && anchor.evidence?.watermark?.evidenceSetDigest !== expectedEvidenceSetDigest) ||
          (hasExpectedTaskRevision && anchor.evidence?.watermark?.taskRevision !== expectedTaskRevision)) {
        fail('OPERATION_CONFLICT', '该操作标识对应另一请求');
      }
      return { anchor, duplicate: true, replayed: true };
    }
    if (hasExpectedTaskRevision) {
      if (task.revision !== expectedTaskRevision) fail('UW_RECEIPT_STALE', '任务在读取回执后已变化，请重新读取');
    }
    const evidence = this.taskReceiptEvidenceSet(spaceId, task);
    const snapshot = buildTaskReceiptSnapshot({ ...evidence,
      completionReceipts: this.taskReceiptCompletionReceipts(spaceId, evidence.activities) });
    if (expectedEvidenceSetDigest !== undefined && snapshot.evidenceSetDigest !== expectedEvidenceSetDigest) {
      fail('UW_RECEIPT_STALE', '证据已变化，请重新读取任务回执');
    }
    const receiptId = receiptIdFor({ spaceId, taskId: task.id, evidenceSetDigest: snapshot.evidenceSetDigest });
    const existing = this.repository.listActivities({ spaceId, ref: { type: 'WorkTask', id: task.id } })
      .find(event => event.action === RECEIPT_ACTION && event.id === receiptId);
    if (existing) {
      if (existing.evidence?.projectionDigest !== snapshot.projectionDigest) {
        fail('UW_RECEIPT_CONFLICT', '同一证据集得到不同投影摘要');
      }
      this.repository.recordOperationResult({
        spaceId,
        operationId,
        actorRef: actor,
        kind: 'task_receipt_seal',
        request: {
          taskId: task.id,
          trigger,
          expectedEvidenceSetDigest: snapshot.evidenceSetDigest,
          expectedTaskRevision: hasExpectedTaskRevision ? expectedTaskRevision : null
        },
        result: {
          operationId,
          revision: existing.revision,
          results: [{ entity: existing }],
          duplicate: true,
          replayed: false,
          operationMetadata
        }
      });
      return { anchor: existing, duplicate: true, replayed: false };
    }
    const asOf = new Date().toISOString();
    const event = this.taskReceiptAnchorEvent(spaceId, task, snapshot, { trigger, asOf });
    return { anchor: this.write(spaceId, operationId, [{ kind: 'activity', event }], operationMetadata).results[0].entity,
      duplicate: false, replayed: false };
  }
  trySealTaskReceipt(spaceId, taskId, trigger, runId = null) {
    // At-most-once automatic sealing: a failure is swallowed and never retried.
    // The visible result is `unsealed` or an older anchor turning `stale`.
    try {
      const task = this.read(spaceId, 'WorkTask', taskId);
      const evidence = this.taskReceiptEvidenceSet(spaceId, task);
      const snapshot = buildTaskReceiptSnapshot({ ...evidence,
        completionReceipts: this.taskReceiptCompletionReceipts(spaceId, evidence.activities) });
      const receiptId = receiptIdFor({ spaceId, taskId, evidenceSetDigest: snapshot.evidenceSetDigest });
      const existing = this.repository.listActivities({ spaceId, ref: { type: 'WorkTask', id: taskId } })
        .find(event => event.action === RECEIPT_ACTION && event.id === receiptId);
      if (existing) return existing;
      const operationId = autoTaskReceiptOperationId({ spaceId, taskId, trigger, runId,
        evidenceSetDigest: snapshot.evidenceSetDigest });
      if (this.repository.getOperation({ spaceId, operationId })?.results) return null;
      const event = this.taskReceiptAnchorEvent(spaceId, task, snapshot, { trigger, asOf: new Date().toISOString() });
      return this.write(spaceId, operationId, [{ kind: 'activity', event }]).results[0].entity;
    } catch (_) {
      return null;
    }
  }
  withCreator(spaceId, entity, selectedScope = null) {
    if (!['WorkTask', 'Thread'].includes(entity.type)) return entity;
    const unknown = reason => ({ kind: 'unknown', id: null, name: '', avatar: '', color: '', actorRef: null, evidence: { kind: reason } });
    if (entity.creator) {
      if (entity.creator.kind === 'bot') {
        try { this.botId(spaceId, entity.creator.actorRef); }
        catch (_) { return { ...entity, creator: unknown('creator-unavailable') }; }
      }
      return entity;
    }
    let source = entity.sourceProvenance;
    // Only a legacy task conversation inherits that source task's recorded
    // dispatch origin. New conversations may have a different human creator.
    if (entity.kind === 'legacy-task' && entity.primaryTaskId) {
      try { source = this.read(spaceId, 'WorkTask', entity.primaryTaskId).sourceProvenance; }
      catch (_) { /* Missing provenance stays unknown. */ }
    }
    // Older projections discarded contradictory fields before validation.
    // Only a freshly validated source group can establish a historical creator.
    if (source?.validationVersion !== 1) source = null;
    let creator = unknown('not-recorded');
    if (source?.dispatchSource === 'user' && !source.delegatorBotId) {
      // Historical records identify a human role, not a specific account.
      creator = { kind: 'human', id: null, name: 'Human', avatar: '', color: '', actorRef: null, evidence: { kind: 'recorded-human-role' } };
    } else if (source?.dispatchSource === 'bot' && source.delegatorBotId) {
      const selected = selectedScope || this.selection(spaceId);
      const bot = selected.bots.find(item => item.id === source.delegatorBotId);
      if (bot) {
        const instance = selected.snapshot.instances?.find(item => item.spaceId === spaceId && item.botId === bot.id);
        const actorRef = this.botReference(spaceId, bot.id);
        creator = { kind: 'bot', id: actorRef.id, name: instance?.name || bot.name || bot.id,
          avatar: instance?.avatar || bot.avatar || '', color: instance?.color || bot.color || '', actorRef,
          evidence: { kind: 'recorded-dispatch-source', display: 'current-authorized-profile' } };
      } else creator = unknown('creator-unavailable');
    }
    return { ...entity, creator };
  }
  ensure(spaceId, entity, sourceRef = null) {
    const projectionDigest = sourceRef ? sha(entity) : null;
    let previous;
    try { previous = this.read(spaceId, entity.type, entity.id); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    if (previous) entity = { ...fields(previous), ...entity,
      ...(entity.sourceRef && entity.type === 'WorkTask' ? { primaryProjectId: previous.primaryProjectId,
        ...(previous.sourceStatus === entity.sourceStatus ? { status: previous.status } : {}) } : {}) };
    if (entity.type === 'Run' && sourceRef) {
      const keys = ['threadId', 'adapterId', 'hostId', 'taskRef', 'executorBotRef', 'requestedModel', 'resolvedModel', 'nativeSessionLinkId', 'nativeSessionId'];
      const sourceIdentityObservation = Object.fromEntries(keys.map(key => [key, entity[key] ?? null]));
      entity = { ...entity, ...(previous ? { ...Object.fromEntries(keys.map(key => [key, previous[key] ?? null])), modelEvidence: previous.modelEvidence } : {}), sourceIdentityObservation };
    }
    if (sourceRef) {
      const sourceRevision = previous?.sourceProjectionDigest === projectionDigest ? previous.sourceObservationRevision : (previous?.sourceObservationRevision || 0) + 1;
      entity = { ...entity, sourceProjectionDigest: projectionDigest, sourceObservationRevision: sourceRevision };
      if (previous && sha(fields(previous)) === sha(entity)) return previous;
      return this.repository.putEntity({ spaceId, operationId: 'source:' + sha([sourceRef, sourceRevision]), actorRef: actor,
        entity, sourceRef, sourceRevision, expectedRevision: previous?.revision || 0 }).results[0].entity;
    }
    if (previous && sha(fields(previous)) === sha(entity)) return previous;
    return this.put(spaceId, 'project:' + uid('op'), entity, previous);
  }
  projectSources(spaceId) {
    const selected = this.selection(spaceId);
    this.ensure(spaceId, { type: 'Space', id: spaceId, name: selected.name });
    for (const bot of selected.bots) {
      const botRef = this.botReference(spaceId, bot.id);
      const instance = selected.snapshot.instances?.find(item => item.spaceId === spaceId && item.botId === bot.id);
      this.ensure(spaceId, { ...botRef, botId: bot.id, name: instance?.name || bot.name || bot.id,
        ...(spaceId === 'personal' ? { personalIdentityRef: { sourceType: 'bot', storeId: 'bots', nativeId: bot.id } } : { instanceId: instance?.instanceId || 'unresolved:' + spaceId + ':' + bot.id }),
        identityStatus: spaceId !== 'personal' && !instance ? 'unresolved' : 'resolved' }, { sourceType: spaceId === 'personal' ? 'bot' : 'bot-instance', storeId: spaceId, nativeId: instance?.instanceId || bot.id });
      const nativeId = spaceId === 'personal' ? bot.id : (instance?.temporary ? 'visit:' + instance.instanceId : 'private:' + spaceId + ':' + bot.id);
      const sourceRef = { sourceType: spaceId === 'personal' ? 'bot-messages' : 'org-conversation', storeId: spaceId, nativeId };
      this.ensure(spaceId, { type: 'Thread', id: stableId('daily', spaceId, instance?.temporary ? instance.instanceId : bot.id), kind: 'daily', title: (instance?.name || bot.name || bot.id) + ' · 日常会话',
        botRef, messageSourceRef: sourceRef, navigation: { kind: 'legacy-bot', botId: bot.id }, sourceStatus: 'referenced' }, sourceRef);
    }
    // Existing task.instanceId and parentTaskId are intentionally not mapped to
    // BOT identity or business parentage. Unknown project stays unassigned.
    for (const task of selected.snapshot.legacyTasks || []) {
      if (task.spaceId ? task.spaceId !== spaceId : spaceId !== 'personal') continue;
      if (task.botId && !selected.bots.some(bot => bot.id === task.botId)) continue;
      if (!task.botId && task.sourceType !== 'team-task') continue;
      const sourceRef = { sourceType: task.sourceType || 'legacy-task', storeId: task.storeId || 'tasks', nativeId: task.id };
      // Reuse the legacy writer's validated provenance group. readTasks() can
      // expose older raw JSON containing contradictory or invalid fields.
      const provenance = publicTask({ dispatchSource: task.dispatchSource, delegatorBotId: task.delegatorBotId, delegatorBotName: task.delegatorBotName });
      const status = { open: 'ready', claimed: 'ready', review: 'awaiting_review', queued: 'ready', running: 'running', done: task.sourceType === 'team-task' ? 'completed' : 'awaiting_review', failed: 'failed', canceled: 'canceled', interrupted: 'waiting_input' }[task.status] || 'waiting_input';
      const workTask = this.ensure(spaceId, { type: 'WorkTask', id: stableId('legacytask', sourceRef), goal: String(task.title || task.goal || '历史任务').slice(0, 8192),
        status, ownerBotRef: task.botId ? this.botReference(spaceId, task.botId) : null, ownerStatus: task.botId ? 'recorded' : 'unassigned', primaryProjectId: null, sourceRef, sourceStatus: task.status,
        sourceProvenance: { validationVersion: 1, dispatchSource: provenance.dispatchSource || null, delegatorBotId: provenance.delegatorBotId || null, runId: task.runId || null, outputMessageId: task.outputMessageId || null },
        legacyActionRef: task.parentTaskId ? { sourceType: 'action-ledger', storeId: 'actions', nativeId: task.parentTaskId } : null }, sourceRef);
      if (!task.botId) continue;
      const taskInstance = task.sourceType === 'team-task'
        ? selected.snapshot.instances?.find(item => item.spaceId === spaceId && item.botId === task.botId)
        : null;
      const threadSource = task.sourceType === 'team-task'
        ? { sourceType: 'org-conversation', storeId: spaceId, nativeId: taskInstance?.temporary ? 'visit:' + taskInstance.instanceId : 'private:' + spaceId + ':' + task.botId }
        : { sourceType: 'legacy-task-messages', storeId: 'tasks', nativeId: task.id };
      const thread = task.sourceType === 'team-task'
        ? this.read(spaceId, 'Thread', stableId('daily', spaceId, taskInstance?.temporary ? taskInstance.instanceId : task.botId))
        : this.ensure(spaceId, { type: 'Thread', id: stableId('legacythread', sourceRef), kind: 'legacy-task', title: workTask.goal.slice(0, 160),
          botRef: workTask.ownerBotRef, primaryTaskId: workTask.id, messageSourceRef: threadSource, navigation: { kind: 'legacy-bot', botId: task.botId }, sourceStatus: 'referenced' }, threadSource);
      const relationOp = 'source-task-thread:' + sha([workTask.id, thread.id]);
      this.write(spaceId, relationOp, [this.relationCommand(reference(workTask), 'task_uses_thread', reference(thread), relationOp)]);
      if (task.sourceType !== 'team-task' && (task.startedAt || task.endedAt || task.status !== 'queued')) {
        const runSource = { sourceType: 'legacy-task-run', storeId: 'tasks', nativeId: task.id };
        this.ensure(spaceId, { type: 'Run', id: stableId('legacyrun', sourceRef), threadId: thread.id, taskRef: reference(workTask), executorBotRef: workTask.ownerBotRef,
          adapterId: task.agentId || task.apiExecution?.harness || 'unknown', hostId: task.hostId || task.remoteExecution?.hostId || 'unknown', status: task.status,
          requestedModel: task.model || null, resolvedModel: task.apiExecution?.model || null,
          modelEvidence: modelEvidence({ adapterId: task.agentId || task.apiExecution?.harness || 'unknown', requestedModel: task.model || null, resolvedModel: task.apiExecution?.model || null, at: task.endedAt || task.startedAt || task.createdAt ? new Date(task.endedAt || task.startedAt || task.createdAt).toISOString() : null }),
          nativeSessionLinkId: null, nativeSessionId: null, sourceRef: runSource, evidence: { kind: 'legacy-execution-record', historicalContext: 'not-recorded', nativeSession: 'not-recorded' } }, runSource);
      }
    }
  }
  state(input) {
    const { spaceId, scopeRevision } = input; this.projectSources(spaceId);
    const selected = this.selection(spaceId);
    const list = type => this.repository.listEntities({ spaceId, type }).filter(entity => {
      if (type === 'BotInstanceRef' && entity.executionThreadId) return false;
      if (type === 'Thread' && entity.executionBinding) {
        try { this.validateThreadProject(spaceId, entity); } catch (_) { return false; }
      }
      return true;
    }).map(entity => this.withCreator(spaceId, entity, selected));
    const tasks = list('WorkTask'), threads = list('Thread');
    const botWaits = threads.filter(thread => thread.continuationIntent)
      .map(thread => ({ threadId: thread.id, title: thread.title, reason: thread.continuationIntent.reason || null,
        registeredAt: thread.continuationIntent.registeredAt, text: thread.continuationIntent.text }));
    // Reuse authorized metadata for the session list. No transcript, context
    // body, file preview or provider call is needed to explain its current state.
    const summaryRuns = this.projectRunOrder(spaceId, this.repository.listEntities({ spaceId, type: 'Run' }));
    const visibleThreadIds = new Set(threads.map(thread => thread.id));
    const readableRuns = summaryRuns.filter(run => visibleThreadIds.has(run.threadId));
    const summaryRelations = ['task_uses_thread', 'task_delegates_task'].flatMap(predicate =>
      this.repository.queryRelations({ spaceId, predicate }));
    const approvalEvents = this.repository.listActivities({ spaceId }).filter(event => event.evidence?.kind === 'native-approval');
    // Parent sessions must keep their explicitly delegated tasks' attention,
    // including a child that needs input before its first Run. The shared
    // projection selects exact task membership from authorized metadata only.
    const sessionSummaries = Object.fromEntries(threads.map(thread => [thread.id,
      projectSessionSummary({ thread, runs: readableRuns, tasks, relations: summaryRelations, botWaits, activities: approvalEvents })]));
    const projectWork = readableRuns.filter(run => run.projectRef?.type === 'Project' &&
      (['queued', 'running', 'waiting_input', 'approval', 'needs_review'].includes(run.status) || run.outcomeUnknown === true))
      .map(run => {
        const activeHere = this.hasActiveRun(spaceId, run) || Boolean(run.asyncAttempt && this.hasActiveTeamRun?.(spaceId, run.id));
        const dispatchStatus = activeHere ? this.runWithDispatchStatus(spaceId, run).dispatchStatus : null;
        return { id: run.id, projectRef: run.projectRef, threadId: run.threadId, taskRef: run.taskRef,
          executorBotRef: run.executorBotRef, adapterId: run.adapterId, status: run.status,
          outcomeUnknown: run.outcomeUnknown === true || run.asyncAttempt?.error?.outcomeUnknown === true,
          rootId: run.rootId, hostId: run.hostId, activeHere, dispatchStatus, createdAt: run.createdAt };
      });
    const projects = list('Project'), bots = list('BotInstanceRef');
    const projectIds = new Set(projects.map(project => project.id));
    const taskProjects = new Map(tasks.map(task => [task.id, task.primaryProjectId]));
    const projectThreads = new Map(threads.map(thread => [thread.id, thread.primaryProjectId || taskProjects.get(thread.primaryTaskId)])
      .filter(([, projectId]) => projectIds.has(projectId)));
    const visibleBotIds = new Set(bots.map(bot => bot.botId));
    let projectSubagents = [], projectSubagentsUnavailable = false;
    if (spaceId === 'personal' && projectThreads.size && this.codexSubagents?.activeStudio) {
      try {
        projectSubagents = this.codexSubagents.activeStudio(new Set(projectThreads.keys()))
          .filter(item => projectThreads.has(item.threadId) && visibleBotIds.has(item.botId))
          .map(item => ({ ...item, projectId: projectThreads.get(item.threadId) }));
      } catch (_) { projectSubagentsUnavailable = true; }
    }
    const rawPreferences = this.transcripts.preferences({ spaceId });
    const preferences = {
      ...rawPreferences,
      navigationView: rawPreferences.navigationView === 'projects' ? 'projects' : 'bots',
      experimentalMainPerspective: rawPreferences.experimentalMainPerspective === 'projects' ? 'projects' : 'bots',
    };
    return { ok: true, spaceId, scopeRevision, revision: this.repository.getRevision({ spaceId }), preferences,
      bots, projects, tasks, threads, sessionSummaries, projectWork, projectSubagents, projectSubagentsUnavailable,
      memoryProposals: list('MemoryProposal'),
      botMessages: list('BotMessage'),
      // M12 UI 补全：等待面板数据源（与 listBotWaits 同源）。
      botWaits,
      // 单行化 #4（PI-SESSION-SINGLELINE）：失败状态投影——pendingOperations 不含 failed，
      // 派发前/后失败的会话经最近 Run 投影为 failed 供渲染层显示错误芯片。
      threadRunStatuses: this.threadRunStatuses(spaceId, summaryRuns),
      roots: list('RootBinding').map(root => this.publicRoot(root)), pendingOperations: this.repository.listPendingOperations({ spaceId }),
      providerStats: [...this.active.values()].filter(runtime => runtime.spaceId === spaceId).reduce((stats, runtime) => {
        const adapterId = String(runtime.descriptor?.adapterId || 'unknown');
        const entry = stats.find(item => item.adapterId === adapterId) || (stats.push({ adapterId, activeRuns: 0 }), stats[stats.length - 1]);
        entry.activeRuns += 1;
        return stats;
      }, []),
      startupRecovery: { automaticReplayAllowed: false,
        spaces: (this.startupRecovery?.spaces || []).filter(item => item.spaceId === spaceId),
        issues: (this.startupRecovery?.issues || []).filter(item => item.spaceId === spaceId) } };
  }
  approvedMemories({ spaceId, botRef }) {
    // M8 宿主合并辅助（OPENBOT-UPSTREAM-ADOPTION-PLAN 遗留接线）：宿主 getBot 可把
    // 已批准记忆并入 bot.memory.journal，使审查通过的经验在下一次上下文组装时生效。
    // 合并点在宿主（保持宿主对真实数据的权威），服务只提供权威查询。
    this.selection(spaceId);
    if (!botRef || botRef.type !== 'BotInstanceRef') fail('UW_INVALID_BOT', '请选择明确的 BOT 实例');
    return this.repository.listEntities({ spaceId, type: 'MemoryProposal' })
      .filter(proposal => proposal.status === 'approved' && String(proposal.botRef?.id || '') === String(botRef.id))
      .map(proposal => ({ text: proposal.text, approvedAt: proposal.reviewedAt, proposalId: proposal.id }));
  }
  threadRunStatuses(spaceId, projectedRuns = null) {
    // 单行化 #6 修正：不可变创建序——createdAt（store 写入保留）为主；同毫秒并列用
    // getHistory()[0].revision（创建时首版 revision，永不变化；与 reconcileRecoveredRun 的
    // 恢复逻辑同源）。不再用当前 revision 作 tie-break：后续 put 会更新它，晚到的元数据
    // 更新曾把旧 failed 重新压过较新的 done。
    const latest = new Map();
    for (const run of projectedRuns || this.repository.listEntities({ spaceId, type: 'Run' })) {
      const key = String(run.threadId);
      const created = run.createdRevision ?? this.repository.getHistory({ spaceId, ref: reference(run) })[0]?.revision ?? run.revision;
      const current = latest.get(key);
      if (!current) { latest.set(key, { run, created }); continue; }
      const newer = String(run.createdAt || '') > String(current.run.createdAt || '')
        || (String(run.createdAt || '') === String(current.run.createdAt || '') && created > current.created);
      if (newer) latest.set(key, { run, created });
    }
    const result = {};
    for (const [threadId, entry] of latest) if (String(entry.run.status) === 'failed') {
      result[threadId] = { status: 'failed', errorCode: entry.run.error?.code || null, endedAt: entry.run.endedAt || null };
    }
    return result;
  }
  vaultHistoryKey(access = this.agentConnections?.snapshot()) {
    return access?.managed ? JSON.stringify([access.revision, access.homes]) : null;
  }
  historyService(spaceId, key, code, options) {
    this.selection(spaceId);
    if (spaceId !== 'personal') fail(code, '智能体历史仅在个人空间可见');
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    const access = this.agentConnections?.snapshot();
    const revision = this.vaultHistoryKey(access);
    const current = this[key];
    if (current && (current.vaultAccessKey ?? null) !== revision) {
      const closing = current.close();
      this.historyRetirements.add(closing);
      const forget = () => this.historyRetirements.delete(closing);
      closing.then(forget, forget);
      this[key] = null;
    }
    if (!this[key]) {
      const scopedHomes = key === 'codexHistory'
        ? access?.homes.map(({ path, label }) => ({ path, label }))
        : access?.homes;
      this[key] = new CodexHistoryService({ ...options(), ...(access?.managed ? { homes: scopedHomes } : {}),
        authorize: args => {
          if (args.spaceId !== 'personal') fail(code, '智能体历史仅在个人空间可见');
          this.selection(args.spaceId);
          if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
          if (revision !== this.vaultHistoryKey()) {
            fail('AGENT_HISTORY_ACCESS_CHANGED', 'Vault 的智能体连接已变化，请重新读取');
          }
        } });
      this[key].vaultAccessKey = revision;
    }
    return this[key];
  }
  agentHistoryService(spaceId) {
    return this.historyService(spaceId, 'agentHistory', 'AGENT_HISTORY_SCOPE_DENIED',
      () => this.agentConnections?.managed() ? {} : { homes: require('./agent-history-catalog').defaultAgentHomes() });
  }
  async readAgentHistory(input) {
    const service = this.agentHistoryService(input.spaceId);
    if (input.action === 'subagent') return this.readCodexHistory(input);
    return this.withAgentHistoryDetails(input, await service.read(input));
  }
  async kimiHistoryExecutionSource(input) {
    return this.agentHistoryService(input.spaceId).kimiExecutionSource(input);
  }
  async claudeHistoryExecutionSource(input) {
    return this.agentHistoryService(input.spaceId).claudeExecutionSource(input);
  }
  async agyHistoryExecutionSource(input) {
    return this.agentHistoryService(input.spaceId).agyExecutionSource(input);
  }
  codexHistoryService(spaceId) {
    return this.historyService(spaceId, 'codexHistory', 'CODEX_HISTORY_SCOPE_DENIED', () => this.codexHistoryOptions);
  }
  assertVaultContinuation(thread, root) {
    const source = thread.nativeContinuation;
    if (!source) return;
    this.agentConnections?.assertContinuation(source);
    if (source.vaultAgentConnectionId && (!root || root.hostId !== 'local' ||
        root.canonicalPath !== source.cwd || root.locatorRevision !== source.locatorRevision)) {
      fail('UW_NATIVE_SOURCE_CHANGED', '原 Codex 会话的授权工作树已变化，请重新选择');
    }
  }
  resolveCodexSubagentParent(nativeThreadId) {
    return this.codexHistoryService('personal').resolveNativeThread(nativeThreadId);
  }
  isAgentMcpSupported({ spaceId, thread, bot, descriptor } = {}) {
    return this.agentMcpChecker
      ? Boolean(this.agentMcpChecker({ spaceId, thread, bot, descriptor }))
      : agentMcpStrategy(descriptor?.spec, descriptor?.transport) !== 'none';
  }
  assertAgentMcpSupported(args = {}) {
    if (!this.isAgentMcpSupported(args)) {
      fail('AGENT_MCP_UNSUPPORTED', '当前会话执行器不支持注入 openbot-mcp');
    }
  }
  resolveRootCanonicalCwd(spaceId, rootId) {
    if (!rootId) return null;
    try {
      const r = this.root(spaceId, rootId);
      if (r?.hostId !== undefined && r.hostId !== 'local') return null;
      if (r?.path) return fs.realpathSync(r.path);
      if (r?.canonicalPath) return fs.realpathSync(r.canonicalPath);
    } catch (_) {
      try {
        const raw = this.read(spaceId, 'RootBinding', rootId);
        if (raw?.hostId !== undefined && raw.hostId !== 'local') return null;
        if (raw?.canonicalPath) {
          try { return fs.realpathSync(raw.canonicalPath); } catch (_) { return path.resolve(raw.canonicalPath); }
        }
      } catch (_) {}
    }
    return null;
  }
  isUnresolvedWriteRun(spaceId, other) {
    if (!other || !unresolvedRun(other)) return false;
    if (other.writeCapable === true) return true;
    if (other.writeCapable === false) return false;
    if (other.directDelegation) return true;
    if (!other.rootId) return false;
    if (other.adapterId === 'dsh' || other.adapterId === 'legacy') return false;
    if (other.adapterId === 'pi') {
      if (other.transport === 'api') return false;
      if (other.transport && other.transport !== 'api') return true;
      try {
        const th = other.threadId ? this.repository.getEntity({ spaceId, ref: { type: 'Thread', id: other.threadId } }) : null;
        if (th?.executionBinding?.executorId?.startsWith('agent:')) return true;
        if (th?.executionBinding && isReadOnlyApiBinding(th.executionBinding)) return false;
      } catch (_) {}
      return true;
    }
    return true;
  }
  findUnresolvedWriteRunConflict({ realCwd, excludeOwnerId = null } = {}) {
    if (this.closed || this.closing || !realCwd) return null;
    for (const spaceId of this.seenSpaces) {
      try {
        const runs = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true });
        for (const other of runs) {
          if (excludeOwnerId && other.id === excludeOwnerId) continue;
          if (!this.isUnresolvedWriteRun(spaceId, other)) continue;
          if (other.cwd && pathsOverlap(other.cwd, realCwd)) {
            return { ownerId: other.id, threadId: other.threadId || null, spaceId };
          }
        }
      } catch (_) {
        // Ignore unavailable/revoked spaces.
      }
    }
    return null;
  }
  activeDelegationChain(spaceId, thread, { descriptor = null, rootId = null, cwd = null } = {}) {
    const base = Array.isArray(thread?.delegationChain) && thread.delegationChain.length
      ? normalizeDelegationChain(thread.delegationChain)
      : [];
    const adapterId = descriptor?.adapterId ||
      (thread?.executionBinding?.executorId?.startsWith('agent:') ? thread.executionBinding.executorId.slice(6) : null) ||
      thread?.nativeContinuation?.adapterId ||
      null;
    const readOnlyApiSession = descriptor?.transport
      ? descriptor.transport === 'api' && !thread?.executionBinding?.executorId?.startsWith('agent:')
      : isReadOnlyApiBinding(thread?.executionBinding);
    const effectiveRootId = rootId || thread?.rootId || null;
    const effectiveCwd = cwd || this.resolveRootCanonicalCwd(spaceId, effectiveRootId);
    const currentNode = normalizeDelegationNode({
      kind: 'session',
      id: thread.id,
      ...(adapterId ? { adapterId } : {}),
      ...(effectiveRootId ? { rootId: effectiveRootId } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(readOnlyApiSession ? { readOnlyApiSession: true } : {}),
    });
    if (!base.length) return Object.freeze([currentNode]);
    const tail = base[base.length - 1];
    if (tail && tail.id === thread.id && ['session', 'thread', 'codex-thread', 'local-agent'].includes(tail.kind)) {
      if (!tail.cwd && effectiveCwd) {
        return Object.freeze([...base.slice(0, -1), normalizeDelegationNode({ ...tail, cwd: effectiveCwd })]);
      }
      return base;
    }
    // A delegated Bot's task thread hosts the same hop. Keep both identities so
    // the cycle guard still detects Bot re-entry and same-adapter worktree reuse.
    if (tail.kind === 'bot' && thread.kind === 'task' && thread.primaryTaskId &&
        thread.botRef?.id === this.botReference(spaceId, tail.id).id) {
      return Object.freeze([...base.slice(0, -1), normalizeDelegationNode({ ...currentNode, botId: tail.id })]);
    }
    return Object.freeze([...base, currentNode]);
  }
  resolveDelegationChainByNativeThreadId(nativeThreadId, { spaceId = 'personal' } = {}) {
    if (typeof nativeThreadId !== 'string' || !nativeThreadId.trim() || nativeThreadId.includes('\0')) return null;
    let matches;
    try {
      matches = this.repository.findThreadsByNativeThreadId({ spaceId, nativeThreadId, includeForkSources: false });
    } catch (_) {
      return null;
    }
    if (!matches.length) return null;
    const thread = [...matches].sort((a, b) =>
      ((Array.isArray(b.delegationChain) ? b.delegationChain.length : 0) -
       (Array.isArray(a.delegationChain) ? a.delegationChain.length : 0)) ||
      (b.updatedAt || '').localeCompare(a.updatedAt || '') ||
      b.revision - a.revision
    )[0];
    const adapterId = thread.executionBinding?.executorId?.startsWith('agent:')
      ? thread.executionBinding.executorId.slice(6)
      : (thread.nativeContinuation?.adapterId || null);
    const resolvedCwd = this.resolveRootCanonicalCwd(spaceId, thread.rootId || null);
    const chain = this.activeDelegationChain(spaceId, thread, {
      descriptor: adapterId ? { adapterId } : null,
      rootId: thread.rootId || null,
      cwd: resolvedCwd,
    });
    const tailCwd = chain[chain.length - 1]?.cwd || resolvedCwd || null;
    return {
      studioThreadId: thread.id,
      thread,
      delegationChain: [...chain],
      chain: [...chain],
      adapterId,
      rootId: thread.rootId || null,
      cwd: tailCwd,
      parentThreadRef: { kind: 'thread', id: thread.id, spaceId, nativeThreadId },
    };
  }
  readTaskDelegation(input) {
    if (this.closing || this.closed) fail('UW_CLOSING', '工作空间正在停止');
    return taskRelations.readTaskDelegation(this, input);
  }
  async readSessionSubagents(input) {
    if (this.closing || this.closed) fail('UW_CLOSING', '工作空间正在停止');
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
        Object.keys(input).some(k => !['spaceId', 'scopeRevision', 'threadId', 'sourceId', 'taskId'].includes(k))) {
      fail('UW_INVALID_INPUT', '会话关联 Bot 读取参数无效');
    }
    const { spaceId, scopeRevision, threadId, sourceId, taskId } = input;
    const selected = this.selection(spaceId);
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0) fail('UW_INVALID_SCOPE', '工作空间范围或版本无效');
    if (typeof threadId !== 'string' || !threadId || threadId.length > 512 || /[\0\r\n]/.test(threadId)) {
      fail('UW_INVALID_INPUT', '会话标识无效');
    }
    if (sourceId !== undefined && (typeof sourceId !== 'string' || !sourceId || sourceId.length > 512 || /[\0\r\n]/.test(sourceId))) {
      fail('UW_INVALID_INPUT', '来源标识无效');
    }
    if (taskId !== undefined && (typeof taskId !== 'string' || !/^clitask_[0-9a-f]{64}$/.test(taskId))) {
      fail('UW_INVALID_INPUT', '子任务标识无效');
    }
    const resolveBotInfo = botRef => {
      if (!botRef || botRef.type !== 'BotInstanceRef' || !botRef.id || /^threadexec_/.test(String(botRef.id))) return null;
      try {
        const botId = this.botId(spaceId, botRef);
        const found = selected.bots.find(item => item.id === botId || this.botReference(spaceId, item.id).id === botRef.id);
        return { kind: 'bot', botRef: clone(botRef), botId, name: found?.name || botId };
      } catch (_) {
        return null;
      }
    };
    const isCodexNative = Boolean(sourceId?.startsWith('codex-source-')) ||
      /^codex-source-[0-9a-f]{32}:thread:[0-9a-f-]{36}$/.test(threadId);
    if (isCodexNative) {
      if (spaceId !== 'personal') fail('AGENT_HISTORY_SCOPE_DENIED', '智能体历史仅在个人空间可见');
      const resolvedSourceId = sourceId || threadId.slice(0, threadId.indexOf(':thread:'));
      const proof = await this.codexHistoryService('personal').read({
        spaceId, scopeRevision, sourceId: resolvedSourceId, threadId, action: 'thread', limit: 1,
      });
      if (proof.readOnly !== true || proof.thread?.id !== threadId || proof.thread?.sourceId !== resolvedSourceId) {
        fail('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对子任务的来源会话');
      }
      if (taskId !== undefined) {
        if (!this.codexSubagents) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
        const task = this.codexSubagents.task(threadId, taskId);
        if (!task || task.id !== taskId) fail('CLI_TASK_NOT_FOUND', '任务不存在或不属于本机 CLI。');
        return {
          ok: true,
          spaceId,
          scopeRevision,
          threadId,
          sourceId: resolvedSourceId,
          task,
        };
      }
      let subagentTasks = [];
      let subagentTasksUnavailable = false;
      if (this.codexSubagents) {
        try { subagentTasks = this.codexSubagents.list(threadId) || []; }
        catch (_) { subagentTasksUnavailable = true; }
      }
      let responsibleBot = null;
      const nativeId = proof.thread?.nativeId;
      if (nativeId) {
        const linked = this.repository.findThreadsByNativeThreadId({ spaceId, nativeThreadId: nativeId })[0] || null;
        if (linked) {
          responsibleBot = resolveBotInfo(linked.participatingBotRef) || resolveBotInfo(linked.botRef);
        }
      }
      const byBotId = new Map();
      if (responsibleBot?.botId) byBotId.set(responsibleBot.botId, responsibleBot);
      for (const task of subagentTasks) {
        if (!task?.botId || byBotId.has(task.botId)) continue;
        byBotId.set(task.botId, { kind: 'bot', botId: task.botId, name: task.botName || task.botId });
      }
      return {
        ok: true,
        spaceId,
        scopeRevision,
        threadId,
        sourceId: resolvedSourceId,
        responsibleBot,
        participatingBots: [...byBotId.values()],
        subagentTasks,
        ...(subagentTasksUnavailable ? { subagentTasksUnavailable: true } : {}),
      };
    }
    const thread = this.thread(spaceId, threadId);
    if (sourceId !== undefined) {
      const allowedSources = [
        thread.nativeContinuation?.sourceId,
        thread.importedSession?.sourceId,
        thread.id,
      ].filter(Boolean);
      if (!allowedSources.includes(sourceId)) {
        fail('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对子任务的来源会话');
      }
    }
    const threadQueryKeys = () => {
      const linkIds = this.repository.listEntities({ spaceId, type: 'NativeSessionLink', includeArchived: true })
        .filter(link => link.threadId === thread.id)
        .flatMap(link => [link.nativeSessionId, link.sourceNativeThreadId])
        .filter(Boolean);
      return [...new Set([
        thread.id,
        thread.nativeContinuation?.sourceThreadId,
        thread.nativeContinuation?.nativeThreadId,
        ...linkIds,
      ].filter(Boolean))];
    };
    if (taskId !== undefined) {
      if (spaceId !== 'personal' || !this.codexSubagents) {
        fail('CLI_TASK_NOT_FOUND', '此会话没有对应任务。');
      }
      const queryKeys = threadQueryKeys();
      const task = this.codexSubagents.task(queryKeys, taskId);
      if (!task || task.id !== taskId) {
        fail('CLI_TASK_NOT_FOUND', '此会话没有对应任务。');
      }
      return {
        ok: true,
        spaceId,
        scopeRevision,
        threadId: thread.id,
        task,
      };
    }
    let responsibleBot = resolveBotInfo(thread.participatingBotRef) || resolveBotInfo(thread.botRef);
    if (!responsibleBot && thread.executionBinding) {
      responsibleBot = {
        kind: 'executor',
        executorId: thread.executionBinding.executorId || null,
        label: thread.executionBinding.label || '会话执行器',
        transport: thread.executionBinding.transport || null,
      };
    }
    const seenTaskIds = new Set();
    const subagentTasks = [];
    if (spaceId === 'personal' && this.codexSubagents) {
      const queryKeys = threadQueryKeys();
      for (const key of queryKeys) {
        let items = [];
        try { items = this.codexSubagents.list(key) || []; } catch (_) { items = []; }
        for (const item of items) {
          if (!item?.id || seenTaskIds.has(item.id)) continue;
          seenTaskIds.add(item.id);
          subagentTasks.push(item);
        }
      }
    }
    const childThreads = this.repository.listEntities({ spaceId, type: 'Thread', includeArchived: true })
      .filter(candidate => candidate.id !== thread.id && candidate.parentThreadRef?.id === thread.id);
    const childTasks = thread.primaryTaskId
      ? this.repository.listEntities({ spaceId, type: 'WorkTask', includeArchived: true })
        .filter(t => t.parentWorkTaskId === thread.primaryTaskId)
      : [];
    const runs = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true });
    const latestRunForThread = tid => runs.filter(r => r.threadId === tid)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0] || null;
    const byBotId = new Map();
    if (responsibleBot?.kind === 'bot' && responsibleBot.botId) byBotId.set(responsibleBot.botId, responsibleBot);
    for (const task of subagentTasks) {
      if (!task?.botId || byBotId.has(task.botId)) continue;
      byBotId.set(task.botId, { kind: 'bot', botId: task.botId, name: task.botName || task.botId });
    }
    for (const ct of childThreads) {
      const botInfo = resolveBotInfo(ct.participatingBotRef) || resolveBotInfo(ct.botRef);
      if (botInfo?.botId && !byBotId.has(botInfo.botId)) byBotId.set(botInfo.botId, botInfo);
      if (!seenTaskIds.has(ct.id)) {
        seenTaskIds.add(ct.id);
        const latestRun = latestRunForThread(ct.id);
        subagentTasks.push({
          id: ct.id,
          source: 'workspace-delegation',
          threadId: ct.id,
          title: ct.title,
          botId: botInfo?.botId || null,
          botName: botInfo?.name || ct.executionBinding?.label || ct.title,
          status: latestRun?.status || 'queued',
          createdAt: ct.createdAt,
          updatedAt: latestRun?.updatedAt || ct.updatedAt,
        });
      }
    }
    for (const wt of childTasks) {
      const botInfo = resolveBotInfo(wt.ownerBotRef);
      if (botInfo?.botId && !byBotId.has(botInfo.botId)) byBotId.set(botInfo.botId, botInfo);
      if (!seenTaskIds.has(wt.id)) {
        seenTaskIds.add(wt.id);
        subagentTasks.push({
          id: wt.id,
          source: 'workspace-delegation',
          taskId: wt.id,
          title: wt.goal,
          botId: botInfo?.botId || null,
          botName: botInfo?.name || '',
          status: wt.status,
          createdAt: wt.createdAt,
          updatedAt: wt.updatedAt,
        });
      }
    }
    return {
      ok: true,
      spaceId,
      scopeRevision,
      threadId: thread.id,
      responsibleBot,
      participatingBots: [...byBotId.values()],
      subagentTasks,
    };
  }
  async readCodexHistory(input) {
    const host = this.codexHistoryService(input.spaceId);
    if (input.action === 'subagent') {
      const { spaceId, scopeRevision, sourceId, threadId, taskId } = input;
      if (!this.codexSubagents || typeof taskId !== 'string' || !/^clitask_[0-9a-f]{64}$/.test(taskId) ||
          Object.keys(input).some(key => !['spaceId', 'scopeRevision', 'sourceId', 'threadId', 'taskId', 'action'].includes(key))) {
        fail('CODEX_HISTORY_INVALID_REQUEST', '子任务读取参数无效');
      }
      const proof = await host.read({ spaceId, scopeRevision, sourceId, threadId, action: 'thread', limit: 1 });
      if (proof.readOnly !== true || proof.thread?.id !== threadId || proof.thread?.sourceId !== sourceId) {
        fail('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对子任务的来源会话');
      }
      return { ok: true, spaceId, scopeRevision, task: this.codexSubagents.task(threadId, taskId) };
    }
    return this.withAgentHistoryDetails(input, await host.read(input));
  }
  withAgentHistoryDetails(input, result) {
    if (input.action === 'sources' && this.agentConnections?.managed()) {
      return { ...result, canConnectCodex: true };
    }
    if (!this.codexSubagents || input.action !== 'thread' || input.cursor || !input.sourceId?.startsWith('codex-source-') ||
        result.readOnly !== true || result.thread?.id !== input.threadId || result.thread?.sourceId !== input.sourceId) return result;
    try { return { ...result, subagentTasks: this.codexSubagents.list(input.threadId) }; }
    catch (_) { return { ...result, subagentTasksUnavailable: true }; }
  }
  runWithDispatchStatus(spaceId, run) {
    const operationId = run.operationId || run.asyncAttempt?.operationId;
    const operation = operationId ? this.repository.getOperation({ spaceId, operationId }) : null;
    const steps = (operation?.steps || []).filter(step => step.receipt?.runId === run.id);
    const submitted = steps.some(step => step.stepId === 'dispatch' && step.status === 'dispatched');
    const notSent = steps.some(step => step.receipt?.externalDispatch === false);
    return { ...run, dispatchStatus: submitted ? 'confirmed' : notSent ? 'not-sent' : 'unknown' };
  }
  hasActiveRun(spaceId, run) {
    const runtime = this.active.get(run.id);
    return runtime?.spaceId === spaceId && runtime.threadId === run.threadId &&
      this.threadRuns.get(spaceId + ':' + run.threadId) === run.id && !runtime.controller.signal.aborted;
  }
  currentProjectRuns(spaceId, projectId, rootId) {
    this.selection(spaceId);
    return [...this.active.values()]
      .filter(runtime => runtime.spaceId === spaceId && runtime.root?.id === rootId &&
        runtime.thread.primaryProjectId === projectId && !runtime.controller.signal.aborted)
      .map(runtime => this.read(spaceId, 'Run', runtime.runId))
      .filter(run => this.hasActiveRun(spaceId, run))
      .map(run => this.runWithDispatchStatus(spaceId, run));
  }
  developmentFacts(spaceId) {
    const selected = this.selection(spaceId);
    const list = type => this.repository.listEntities({ spaceId, type });
    const allowed = (action) => {
      try { return action(); }
      catch (error) {
        if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_FORBIDDEN', 'UW_BOT_REVOKED', 'UW_THREAD_DELETED',
          'UW_PROJECT_REVOKED', 'UW_ROOT_PROJECT_MISMATCH', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED',
          'UW_INVALID_DELEGATION_EXECUTOR', 'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE'].includes(error.code)) return null;
        throw error;
      }
    };
    const bots = selected.bots.map(bot => {
      const instance = this.botReference(spaceId, bot.id);
      const profile = allowed(() => this.read(spaceId, 'BotInstanceRef', instance.id));
      const configured = this.getBot({ spaceId, botId: bot.id });
      return { ...instance, botId: bot.id, name: profile?.name || bot.name,
        configuredHarnessId: configured?.executorBinding?.executorId || (configured?.agent?.id ? 'agent:' + configured.agent.id : configured?.harness) || null,
        configuredModel: configured?.executorBinding?.model || configured?.agent?.model || configured?.model || null };
    });
    const projects = list('Project');
    const projectIds = new Set(projects.map(project => project.id));
    const tasks = list('WorkTask');
    const taskIds = new Set(tasks.map(task => task.id));
    const liveRelations = list('Relation').filter(link => !link.endedAt);
    const profileProjects = this.profileProjectRelations(liveRelations);
    const relations = liveRelations.filter(link => link.predicate !== 'bot_participates_thread' ||
      link.evidence?.kind !== 'profile-project-association' || this.profileSessionRelation(spaceId, link, profileProjects));
    const projectRoots = new Set(relations.filter(link => link.predicate === 'project_binds_root' && projectIds.has(link.subjectRef.id)).map(link => link.objectRef.id));
    const roots = list('RootBinding').filter(root => projectRoots.has(root.id) && root.hostId === 'local')
      .map(root => allowed(() => this.root(spaceId, root.id))).filter(root => root?.status === 'online');
    const onlineRootIds = new Set(roots.map(root => root.id));
    const associatedThreads = new Set(relations.filter(link => link.predicate === 'task_uses_thread' && taskIds.has(link.subjectRef.id)).map(link => link.objectRef.id));
    const threads = list('Thread').filter(thread => (projectIds.has(thread.primaryProjectId) || (!thread.primaryProjectId && associatedThreads.has(thread.id))) &&
      (!thread.rootId || onlineRootIds.has(thread.rootId)))
      .map(thread => allowed(() => this.thread(spaceId, thread.id))).filter(Boolean);
    const threadIds = new Set(threads.map(thread => thread.id));
    const runs = list('Run').filter(run => threadIds.has(run.threadId) && (!run.rootId || onlineRootIds.has(run.rootId)))
      .map(run => this.runWithDispatchStatus(spaceId, run));
    const nativeLinks = list('NativeSessionLink').filter(link => threadIds.has(link.threadId));
    const runIds = new Set(runs.map(run => run.id));
    const files = list('FileRef').filter(file => onlineRootIds.has(file.rootId)).map(file => ({ id: file.id, rootId: file.rootId }));
    const activities = list('ActivityEvent').filter(event => runIds.has(event.runRef?.id) &&
      ['task_completion_confirmed', 'delegation_result_returned', 'file_produced_by_task'].includes(event.action));
    return { bots, projects, roots, relations, threads, runs, tasks, nativeLinks, files, activities };
  }
  async developmentPanorama(input) {
    const { spaceId, scopeRevision, includeHistory = false, relationshipMap = false } = input || {};
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0 || typeof includeHistory !== 'boolean' ||
        typeof relationshipMap !== 'boolean' || relationshipMap && !includeHistory) {
      fail('UW_INVALID_INPUT', '工程全景查询范围无效');
    }
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    if (includeHistory && spaceId !== 'personal') fail('AGENT_HISTORY_SCOPE_DENIED', '智能体历史仅在个人空间可见');
    const { projectExecutionPanorama } = require('./workspace-execution-panorama');
    const { projectDirectoryFacts } = require('./project-directory-facts');
    let facts = this.developmentFacts(spaceId);
    let history = { schemaVersion: 1, status: 'not-requested', harnesses: [] };
    if (includeHistory) {
      const { readHarnessHistoryInventory } = require('./harness-history-inventory');
      const rootSignature = roots => sha(roots.map(root => [root.id, root.filesystemIdentity, root.locatorRevision, root.canonicalPath])
        .sort(([left], [right]) => left.localeCompare(right)));
      const started = rootSignature(facts.roots);
      const historyAccess = this.vaultHistoryKey();
      history = await readHarnessHistoryInventory({ approvedRoots: facts.roots, relationshipMap,
        readHost: query => this.readAgentHistory({ ...query, spaceId, scopeRevision }) });
      if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
      if (this.vaultHistoryKey() !== historyAccess) fail('UW_SCOPE_CHANGED', '智能体连接已变化，请重新读取全景');
      facts = this.developmentFacts(spaceId);
      if (rootSignature(facts.roots) !== started) fail('UW_SCOPE_CHANGED', '工程目录授权已变化，请重新读取全景');
    }
    const aliases = history.harnesses.flatMap(harness => harness.sources.flatMap(source => source.projects.flatMap(project =>
      project.rootIds.map(rootId => ({ rootId, sourceId: source.sourceId, projectId: project.sourceProjectId, name: project.name, runtime: harness.id.slice(6) })))));
    return { ok: true, spaceId, scopeRevision, ...projectExecutionPanorama(facts), history,
      directoryFacts: projectDirectoryFacts({ spaceId, roots: facts.roots, aliases }) };
  }
  async developmentSessionMetrics(input) {
    const { spaceId, scopeRevision, threadId, includeHistory = false } = input || {};
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0 || typeof threadId !== 'string' || !threadId ||
        threadId.length > 200 || typeof includeHistory !== 'boolean') fail('UW_INVALID_INPUT', '会话统计查询范围无效');
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    if (includeHistory && spaceId !== 'personal') fail('AGENT_HISTORY_SCOPE_DENIED', '智能体历史仅在个人空间可见');
    const readThread = () => {
      const current = this.thread(spaceId, threadId);
      if (!current.primaryProjectId || current.archivedAt || current.messageSourceRef?.sourceType !== 'unified-thread') {
        fail('UW_PROFILE_SESSION_UNAVAILABLE', '请选择工程中的可读会话');
      }
      if (current.rootId) this.root(spaceId, current.rootId);
      return current;
    };
    const { countRecordedConversation, readNativeConversationMetrics } = require('./session-observation-metrics');
    let thread = readThread();
    let native = { source: 'native-visible-history', coverage: 'not-requested', userMessages: null, assistantMessages: null,
      observedNativeTurns: null, nativeTurnCount: null };
    if (includeHistory) {
      const historyAccess = this.vaultHistoryKey();
      const scopeNativeSource = current => {
        const binding = this.profileSessionRoot(spaceId, current.primaryProjectId, current);
        const source = current.nativeContinuation;
        const handoff = current.creationRequest?.historySource;
        return { sourceId: source?.sourceId || handoff.sourceStoreRef, threadId: source?.sourceThreadId || handoff.sourceConversationId,
          projectId: current.primaryProjectId, rootId: binding.id, locatorRevision: binding.locatorRevision, cwd: binding.canonicalPath };
      };
      const proof = scopeNativeSource(thread);
      try {
        native = await readNativeConversationMetrics({ sourceId: proof.sourceId, threadId: proof.threadId, expectedCwd: proof.cwd,
          readPage: query => this.readAgentHistory({ ...query, spaceId, scopeRevision }) });
      } catch (error) {
        if (!String(error.code || '').startsWith('SESSION_METRICS_') && !String(error.code || '').startsWith('CODEX_HISTORY_') &&
            !String(error.code || '').startsWith('AGENT_HISTORY_')) throw error;
        native = { ...native, coverage: 'unavailable', reason: error.code };
      }
      if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
      if (this.vaultHistoryKey() !== historyAccess) fail('UW_SCOPE_CHANGED', '智能体连接已变化，请重新读取统计');
      thread = readThread();
      if (sha(scopeNativeSource(thread)) !== sha(proof)) fail('UW_SCOPE_CHANGED', '会话来源已变化，请重新读取统计');
    }
    const transcript = this.transcripts.read({ spaceId, threadId });
    return { ok: true, schemaVersion: 1, spaceId, scopeRevision, threadId, projectId: thread.primaryProjectId,
      studio: countRecordedConversation(transcript.messages), native };
  }
  readImportedHistory(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['spaceId', 'scopeRevision', 'threadId', 'cursor', 'anchor'].includes(key)) ||
        !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0 ||
        typeof input.threadId !== 'string' || !input.threadId.trim() || input.threadId.length > 1024 || input.threadId.includes('\0') ||
        (input.cursor != null && (typeof input.cursor !== 'string' || input.cursor.length > 64)) ||
        (input.anchor != null && (input.cursor != null || typeof input.anchor !== 'string' || !input.anchor ||
          input.anchor.length > 128 || input.anchor.includes('\0')))) {
      fail('UW_INVALID_INPUT', '导入历史读取参数无效');
    }
    const { spaceId, scopeRevision, threadId } = input;
    this.selection(spaceId);
    if (spaceId !== 'personal') fail('UW_IMPORTED_HISTORY_SCOPE_DENIED', '导入历史仅在个人空间可见');
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    const thread = this.thread(spaceId, threadId);
    if (!vaultHistorySourceId(thread)) {
      fail('UW_IMPORTED_HISTORY_THREAD_REQUIRED', '该会话没有可读取的导入历史来源');
    }
    return { ok: true, spaceId, scopeRevision, threadId, ...readVaultHistoryProjection(this.dir, thread, input) };
  }
  // Host-only: binding comes from the admitted runtime, never from a user or MCP payload.
  // The existing owner search remains unchanged and does not confer runtime permissions.
  _boundImportedHistoryScope(input, binding) {
    if (!binding || binding.schema !== 'openbot.bound-history-read/1' ||
        typeof binding.spaceId !== 'string' || typeof binding.threadId !== 'string' ||
        typeof binding.botRefId !== 'string' || typeof binding.projectId !== 'string' ||
        typeof binding.rootId !== 'string' || !Number.isSafeInteger(binding.locatorRevision) ||
        typeof binding.filesystemIdentity !== 'string' || !binding.filesystemIdentity ||
        input?.spaceId !== binding.spaceId) {
      fail('UW_IMPORTED_HISTORY_SCOPE_DENIED', '缺少可信的历史查询范围');
    }
    const caller = this.thread(binding.spaceId, binding.threadId);
    const callerBot = caller.participatingBotRef || caller.botRef;
    if (caller.archivedAt || callerBot?.type !== 'BotInstanceRef' || callerBot.id !== binding.botRefId ||
        caller.primaryProjectId !== binding.projectId || caller.rootId !== binding.rootId) {
      fail('UW_IMPORTED_HISTORY_SCOPE_DENIED', '历史查询身份或工程已变化');
    }
    const root = this.root(binding.spaceId, binding.rootId);
    if (root.locatorRevision !== binding.locatorRevision || root.filesystemIdentity !== binding.filesystemIdentity) {
      fail('UW_IMPORTED_HISTORY_SCOPE_DENIED', '历史查询目录绑定已变化');
    }
    return thread => !thread.archivedAt &&
      (thread.participatingBotRef || thread.botRef)?.id === binding.botRefId &&
      thread.primaryProjectId === binding.projectId && thread.rootId === binding.rootId;
  }
  searchBoundImportedHistory(input, binding) {
    return this._searchImportedHistory(input, this._boundImportedHistoryScope(input,binding), true);
  }
  readBoundImportedHistoryAnchor(input, binding) {
    const allowed=this._boundImportedHistoryScope(input,binding);
    if (input.spaceId!=='personal' || Object.keys(input).some(key=>!['spaceId','scopeRevision','threadId','anchor'].includes(key)) ||
        typeof input.threadId!=='string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(input.threadId) ||
        typeof input.anchor!=='string' || !/^vault-history-[a-f0-9]{40}$/.test(input.anchor)) {
      fail('UW_INVALID_INPUT','请输入已授权的历史命中引用');
    }
    const thread = this.thread(input.spaceId,input.threadId);
    if(!allowed(thread)) fail('UW_IMPORTED_HISTORY_SCOPE_DENIED','历史命中不在当前 Bot 和工程范围内');
    const page=this.readImportedHistory(input);
    const exact=page.items.find(item=>item.id===input.anchor);
    if(!exact || page.anchorMessageId!==input.anchor) fail('UW_IMPORTED_HISTORY_ANCHOR_MISSING','历史命中已不可用');
    return {ok:true,threadId:thread.id,messageId:exact.id,role:exact.role,
      text:exact.text.slice(0,1600),truncated:exact.truncated||exact.text.length>1600,
      sourceType:'untrusted-history-data'};
  }
  // Private desktop owner action. This grants no background or runtime tool access.
  recallConversations(input) {
    return require('./conversation-recall').recallConversations(this, input);
  }
  searchImportedHistory(input) {
    return this._searchImportedHistory(input);
  }
  _searchImportedHistory(input, allowThread = () => true, useParticipatingOwner = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['spaceId', 'scopeRevision', 'query', 'limit'].includes(key)) ||
        !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0 ||
        typeof input.query !== 'string' || !input.query.trim() || input.query.length > 400 ||
        Array.from(input.query.trim()).length > 200 || input.query.includes('\0') ||
        (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50))) {
      fail('UW_INVALID_INPUT', '导入历史搜索参数无效');
    }
    const { spaceId, scopeRevision, limit } = input;
    const selected = this.selection(spaceId);
    if (spaceId !== 'personal') fail('UW_IMPORTED_HISTORY_SCOPE_DENIED', '导入历史仅在个人空间可见');
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    const bots = new Map(selected.bots.map(bot => [this.botReference(spaceId, bot.id).id, bot]));
    const visible = new Map();
    const threads = Object.create(null);
    for (const thread of this.repository.listEntities({ spaceId, type: 'Thread' })) {
      if (!allowThread(thread)) continue;
      const sourceId = vaultHistorySourceId(thread);
      const botRef=useParticipatingOwner?(thread.participatingBotRef||thread.botRef):thread.botRef;
      if (!sourceId || botRef?.type !== 'BotInstanceRef') continue;
      const bot = bots.get(botRef.id);
      if (!bot) continue;
      if (thread.executionBinding) {
        try { this.validateThreadProject(spaceId, thread); } catch (_) { continue; }
      }
      threads[thread.id] = sourceId;
      visible.set(thread.id, { title: thread.title, botRef, botName: bot.name });
    }
    const found = searchVaultHistoryProjection(this.dir, { spaceId, scopeRevision, query: input.query.trim(), limit, threads });
    return { ok: true, spaceId, scopeRevision, available: found.available, hasMore: found.hasMore,
      results: found.results.filter(hit => threads[hit.threadId] === hit.sourceConversationId).map(({ sourceConversationId, ...hit }) => ({
        ...hit, ...visible.get(hit.threadId)
      })) };
  }
  publicRoot(root) {
    let status = root.revokedAt ? 'revoked' : root.online === false || root.hostId !== 'local' ? 'offline' : 'online';
    if (status === 'online') try {
      const stat = fs.statSync(fs.realpathSync(root.canonicalPath), { bigint: true });
      if (!stat.isDirectory() || !sameFilesystemIdentity(filesystemIdentity(stat), root.filesystemIdentity)) status = 'replaced';
    } catch (error) { status = error.code === 'EACCES' ? 'denied' : 'offline'; }
    return { ...root, path: root.canonicalPath, status };
  }
  root(spaceId, rootId) {
    this.selection(spaceId);
    const root = this.read(spaceId, 'RootBinding', rootId);
    if (root.deletedAt || root.revokedAt) fail('UW_ROOT_REVOKED', '目录访问已撤销');
    let stat;
    try { stat = fs.statSync(fs.realpathSync(root.canonicalPath), { bigint: true }); }
    catch (error) { fail(error.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE', '目录不可访问；若已移动，请重新定位原目录'); }
    if (!stat.isDirectory() || !root.filesystemIdentity || !sameFilesystemIdentity(filesystemIdentity(stat), root.filesystemIdentity)) fail('UW_ROOT_REPLACED', '目录身份已变化，请重新绑定新目录');
    return this.publicRoot(root);
  }
  bindRoot({ spaceId, scopeRevision, projectId, operationId = uid('bind') }, chosenPath, hostAuthorizationRef = null, expectedDirectory = null) {
    this.selection(spaceId);
    let canonicalPath, stat;
    try {
      canonicalPath = fs.realpathSync(chosenPath);
      stat = fs.lstatSync(canonicalPath, { bigint: true });
    } catch (error) {
      fail(error.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE', '目录不可访问；请确认目录存在并具有访问权限');
    }
    if (!stat.isDirectory()) fail('UW_INVALID_ROOT', '请选择目录');
    const worktree = inspectWorktree(canonicalPath);
    const identity = filesystemIdentity(stat);
    if (expectedDirectory) {
      let recheckedPath;
      try { recheckedPath = fs.realpathSync(chosenPath); }
      catch (error) { fail(error.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE', '目录不可访问；请确认目录存在并具有访问权限'); }
      if (expectedDirectory.canonicalPath !== canonicalPath ||
          !sameFilesystemIdentity(expectedDirectory.filesystemIdentity, identity) || recheckedPath !== canonicalPath ||
          expectedDirectory.commonDirectory && worktree?.commonDirectory !== expectedDirectory.commonDirectory) {
        fail('UW_ROOT_REPLACED', '选中的工作树身份已变化，请重新扫描');
      }
    }
    const id = stableId('root', spaceId, operationId);
    const entity = { type: 'RootBinding', id, name: path.basename(canonicalPath), hostId: 'local', canonicalPath,
      locatorRevision: 1, filesystemIdentity: identity, authorizationRef: hostAuthorizationRef || { sourceType: 'native-directory-dialog', storeId: 'desktop', nativeId: operationId }, online: true, worktree };
    const commands = [{ kind: 'put', entity, expectedRevision: 0 }];
    if (projectId) commands.push(this.relationCommand({ type: 'Project', id: projectId }, 'project_binds_root', reference(entity), operationId));
    const root = this.write(spaceId, operationId, commands).results[0].entity;
    this.files.startIndex({ spaceId, rootId: id, scopeRevision }).catch(error => this.onChanged({ spaceId, code: error.code || 'INDEX_FAILED' }));
    this.changed(spaceId);
    return { ok: true, spaceId, scopeRevision, entity: this.publicRoot(root) };
  }
  async relocateRoot({ spaceId, scopeRevision, rootId, operationId }, chosenPath) {
    this.selection(spaceId);
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    if (typeof operationId !== 'string' || !operationId || operationId.length > 200) fail('UW_INVALID_INPUT', '操作缺少唯一标识');
    const previous = this.read(spaceId, 'RootBinding', rootId);
    if (previous.revokedAt || previous.deletedAt) fail('UW_ROOT_REVOKED', '目录访问已撤销，请新建绑定');
    if ([...this.active.values()].some(runtime => runtime.spaceId === spaceId && runtime.root?.id === rootId)) fail('UW_ROOT_BUSY', '请先停止使用此目录的任务');
    let canonicalPath, stat;
    try {
      canonicalPath = fs.realpathSync(chosenPath);
      stat = fs.statSync(canonicalPath, { bigint: true });
    } catch (error) {
      fail(error.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE', '目录不可访问；请确认目录存在并具有访问权限');
    }
    const liveIdentity = filesystemIdentity(stat);
    if (!stat.isDirectory() || !sameFilesystemIdentity(liveIdentity, previous.filesystemIdentity)) fail('UW_ROOT_IDENTITY_MISMATCH', '只能重新定位同一个原目录；其他目录请新建绑定');
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      const entity = prior.results?.[0]?.entity;
      if (entity?.type !== 'RootBinding' || entity.id !== rootId || entity.canonicalPath !== canonicalPath) fail('OPERATION_CONFLICT', '操作标识已用于另一请求');
      // The metadata commit and worker acknowledgement are separate. A retry
      // must finish the idempotent worker transition after a lost receipt.
      await this.files.invalidateRoot({ spaceId, rootId });
      this.files.startIndex({ spaceId, rootId, scopeRevision }).catch(error => this.onChanged({ spaceId, code: error.code || 'INDEX_FAILED' }));
      this.changed(spaceId);
      return { ok: true, duplicate: true, spaceId, scopeRevision, entity: this.publicRoot(this.read(spaceId, 'RootBinding', rootId)) };
    }
    const entity = { ...fields(previous), canonicalPath, filesystemIdentity: liveIdentity, locatorRevision: previous.locatorRevision + 1, online: true,
      authorizationRef: { sourceType: 'native-directory-dialog', storeId: 'desktop', nativeId: operationId }, worktree: inspectWorktree(canonicalPath) };
    const result = this.write(spaceId, operationId, [{ kind: 'put', entity, expectedRevision: previous.revision },
      { kind: 'activity', event: { action: 'root_relocated', objectRef: reference(previous), evidence: { kind: 'verified-filesystem-identity',
        operationId, previousPath: previous.canonicalPath, canonicalPath, filesystemIdentity: liveIdentity,
        ...(liveIdentity !== previous.filesystemIdentity ? { previousFilesystemIdentity: previous.filesystemIdentity } : {}) } } }]);
    // Invalidate previews and watchers, but retain the independent file identity
    // ledger. Re-enumerating the same physical directory keeps its file IDs.
    for (const key of this.fileProofs.keys()) if (JSON.parse(key)[0] === spaceId && JSON.parse(key)[1] === rootId) this.fileProofs.delete(key);
    await this.files.invalidateRoot({ spaceId, rootId });
    this.files.startIndex({ spaceId, rootId, scopeRevision }).catch(error => this.onChanged({ spaceId, code: error.code || 'INDEX_FAILED' }));
    this.changed(spaceId);
    return { ok: true, spaceId, scopeRevision, entity: this.publicRoot(result.results[0].entity) };
  }
  relate({ spaceId, operationId, subjectRef, predicate, objectRef }) {
    if (predicate === 'bot_links_project_root') fail('UW_INVALID_RELATION', '请通过 BOT Profile 关联工程目录');
    if (!RELATION_TYPES[predicate] || ['run_reads_file', 'run_modifies_file', 'run_in_root', 'file_produced_by_task'].includes(predicate)) fail('UW_INVALID_RELATION', '该关系需要实际执行回执');
    return this.repository.addRelation({ spaceId, operationId, actorRef: actor,
      relation: { subjectRef, predicate, objectRef, evidence: { kind: 'explicit-owner-action', operationId } } }).results[0].entity;
  }
  relationCommand(subjectRef, predicate, objectRef, operationId) {
    return { kind: 'relate', relation: { id: stableId('relation', operationId, subjectRef, predicate, objectRef), subjectRef, predicate, objectRef, evidence: { kind: 'explicit-owner-action', operationId } } };
  }
  thread(spaceId, id) {
    const thread = this.read(spaceId, 'Thread', id);
    if (thread.deletedAt) fail('UW_THREAD_DELETED', '会话已删除');
    this.botId(spaceId, thread.botRef);
    if (thread.executionBinding) this.validateThreadProject(spaceId, thread);
    if (thread.directDelegation) {
      this.botId(spaceId, thread.participatingBotRef);
      const task = this.read(spaceId, 'WorkTask', thread.primaryTaskId);
      const parent = this.read(spaceId, 'WorkTask', task.parentWorkTaskId);
      const owner = thread.participatingBotRef.id;
      if (task.ownerBotRef?.id !== owner || parent.ownerBotRef?.id !== owner ||
          task.primaryProjectId !== thread.primaryProjectId || parent.primaryProjectId !== thread.primaryProjectId ||
          task.deletedAt || task.archivedAt || parent.deletedAt || parent.archivedAt) {
        fail('UW_INVALID_DELEGATION_EXECUTOR', '负责 BOT、上级任务或工程已变化，请核对原委派');
      }
    }
    return thread;
  }
  projectAgentSessionIsLive(key) {
    const threadId = projectAgentSessionThreadId(key);
    if (!threadId || this.closed) return false;
    for (const spaceId of this.seenSpaces) {
      try {
        const thread = this.thread(spaceId, threadId);
        if (thread.archivedAt || !thread.executionBinding || thread.botRef.id !== stableId('threadexec', spaceId, threadId)) continue;
        const root = thread.rootId ? this.root(spaceId, thread.rootId) : null;
        const { bot, descriptor, sessionConfigIdentity } = this.threadExecution(spaceId, thread);
        const identity = sessionIdentity({ spaceId, botInstanceId: this.read(spaceId, 'BotInstanceRef', thread.botRef.id).instanceId,
          botId: bot.id, threadId, adapterId: descriptor.adapterId, hostId: descriptor.hostId, rootId: root?.id,
          locatorRevision: root?.locatorRevision, configIdentity: sessionConfigIdentity, sessionGeneration: thread.sessionGeneration || 0 });
        if (identity.sessionKey === key) return true;
      } catch (error) {
        if (!['NOT_FOUND', 'SCOPE_DENIED', 'UW_SCOPE_REVOKED', 'UW_BOT_REVOKED', 'UW_THREAD_DELETED',
          'UW_INVALID_DELEGATION_EXECUTOR', 'UW_PROJECT_REVOKED', 'UW_ROOT_PROJECT_MISMATCH', 'UW_ROOT_REVOKED',
          'UW_ROOT_REPLACED', 'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE', 'EXECUTOR_FIXED_BINDING', 'UW_EXECUTION_UNAVAILABLE'].includes(error.code)) throw error;
      }
    }
    return false;
  }
  projectRootRelations(spaceId, projectId) {
    const project = this.read(spaceId, 'Project', projectId);
    if (project.archivedAt || project.deletedAt) fail('UW_PROJECT_REVOKED', '关联工程已归档或不可用');
    return this.repository.queryRelations({ spaceId, ref: { type: 'Project', id: projectId }, predicate: 'project_binds_root' });
  }
  projectRoots(spaceId, projectId) {
    return this.projectRootRelations(spaceId, projectId).map(relation => relation.objectRef.id);
  }
  activeProjectRoots(spaceId, projectId) {
    return this.projectRoots(spaceId, projectId).filter(rootId => {
      try {
        const root = this.read(spaceId, 'RootBinding', rootId);
        return !root.revokedAt && !root.deletedAt && !root.archivedAt;
      } catch (_) {
        return false;
      }
    });
  }
  validateThreadProject(spaceId, thread) {
    if (!thread.primaryProjectId) fail('UW_PROJECT_REQUIRED', '工程会话缺少关联工程');
    const rootIds = this.projectRoots(spaceId, thread.primaryProjectId);
    if (thread.rootId && !rootIds.includes(thread.rootId)) fail('UW_ROOT_PROJECT_MISMATCH', '执行目录不属于关联工程');
    return rootIds;
  }
  profileSessionRoot(spaceId, projectId, thread, projectRoots = null) {
    const invalid = () => fail('UW_PROFILE_SESSION_UNAVAILABLE', '仅可关联已核对原目录的本机会话');
    if (thread.archivedAt || thread.primaryProjectId !== projectId || !thread.executionBinding ||
        !thread.rootId || thread.messageSourceRef?.sourceType !== 'unified-thread') invalid();
    const root = projectRoots ? projectRoots.get(thread.rootId) : this.root(spaceId, thread.rootId);
    if (!root || root.hostId !== 'local' || root.archivedAt || root.status !== 'online') invalid();
    const native = thread.nativeContinuation;
    const history = thread.creationRequest?.historySource;
    const handoff = thread.historyHandoff;
    const nativeSelection = native?.selectionEvidence?.kind === 'explicit-owner-selection' &&
      ['resume', 'fork'].includes(native.mode) && native.sourceId && native.sourceThreadId && native.nativeThreadId &&
      native.cwd === root.canonicalPath && (native.locatorRevision === undefined || native.locatorRevision === root.locatorRevision);
    const historySelection = history && history.locatorRevision === root.locatorRevision &&
      handoff?.status === 'ready' && handoff.selectionEvidence?.kind === 'explicit-owner-selection' &&
      handoff.sourceStoreRef === history.sourceStoreRef && handoff.sourceConversationId === history.sourceConversationId &&
      handoff.sourceRuntime === history.sourceRuntime && handoff.sourceSnapshotRef?.threadId === thread.id;
    if (!nativeSelection && !historySelection) invalid();
    return root;
  }
  profileProjectRelations(relations) {
    return relations.filter(relation => !relation.endedAt && relation.objectRef.type === 'Project' &&
      ['bot_owns_project', 'bot_participates_project'].includes(relation.predicate));
  }
  profileParentProject(spaceId, relation, projectRelations) {
    const { projectId, projectRelationId } = relation.evidence || {};
    if (spaceId !== 'personal' || relation.endedAt) return null;
    return projectRelations.find(project => project.id === projectRelationId && project.objectRef.id === projectId &&
      project.subjectRef.id === relation.subjectRef.id) || null;
  }
  profileProjectRoot(spaceId, bindings, rootId) {
    if (!bindings.some(relation => relation.objectRef.id === rootId)) fail('UW_ROOT_PROJECT_MISMATCH', '所选目录不属于关联工程');
    const selected = this.read(spaceId, 'RootBinding', rootId);
    if (selected.hostId !== 'local' || selected.archivedAt || selected.online === false) fail('UW_PROFILE_ROOT_UNAVAILABLE', '只能关联已授权的本机目录');
    const root = this.root(spaceId, rootId);
    if (root.status !== 'online') fail('UW_PROFILE_ROOT_UNAVAILABLE', '只能关联已授权的本机目录');
    return root;
  }
  profileRootRelation(spaceId, relation, projectRelations) {
    const { projectId, projectRootRelationId, locatorRevision } = relation.evidence || {};
    if (relation.evidence?.kind !== 'profile-worktree-association' || !this.profileParentProject(spaceId, relation, projectRelations)) return null;
    try {
      const bindings = this.projectRootRelations(spaceId, projectId).filter(binding => binding.id === projectRootRelationId);
      const root = this.profileProjectRoot(spaceId, bindings, relation.objectRef.id);
      return root.locatorRevision === locatorRevision ? root : null;
    } catch (error) {
      if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_PROJECT_REVOKED', 'UW_ROOT_PROJECT_MISMATCH', 'UW_PROFILE_ROOT_UNAVAILABLE',
        'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE'].includes(error.code)) return null;
      throw error;
    }
  }
  profileSessionRelation(spaceId, relation, projectRelations) {
    const { projectId, projectRootRelationId, rootId, locatorRevision } = relation.evidence;
    if (!this.profileParentProject(spaceId, relation, projectRelations)) return null;
    try {
      if (projectRootRelationId && !this.projectRootRelations(spaceId, projectId)
        .some(binding => binding.id === projectRootRelationId && binding.objectRef.id === rootId)) return null;
      const thread = this.thread(spaceId, relation.objectRef.id);
      const root = this.profileSessionRoot(spaceId, projectId, thread);
      return root.id === rootId && root.locatorRevision === locatorRevision ? { root, thread } : null;
    } catch (error) {
      if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_BOT_REVOKED', 'UW_THREAD_DELETED', 'UW_PROFILE_SESSION_UNAVAILABLE',
        'UW_PROJECT_REVOKED', 'UW_ROOT_PROJECT_MISMATCH', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED',
        'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE'].includes(error.code)) return null;
      throw error;
    }
  }
  attachProfileProject({ spaceId, operationId, botRef, projectId, threadIds, rootIds }) {
    if (spaceId !== 'personal') fail('UW_PROFILE_PROJECT_SCOPE', '请在当前个人资料库关联本机工程');
    const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(id);
    if (!validId(projectId) || !Array.isArray(threadIds) || threadIds.length > 24 ||
        rootIds !== undefined && (!Array.isArray(rootIds) || rootIds.length > 24 || [...rootIds].some(id => !validId(id))) ||
        [...threadIds].some(id => !validId(id)) || botRef?.type !== 'BotInstanceRef' || !validId(botRef.id) ||
        botRef.id.startsWith('threadexec_')) fail('UW_INVALID_INPUT', '请选择本资料库中的 Bot、工程、目录和已核对会话');
    this.botId(spaceId, botRef);
    const bindings = this.projectRootRelations(spaceId, projectId);
    const participant = reference(botRef), projectRef = { type: 'Project', id: projectId };
    const threadRefs = [...new Set(threadIds)].sort().map(id => ({ type: 'Thread', id }));
    const rootRefs = [...new Set(rootIds || [])].sort().map(id => ({ type: 'RootBinding', id }));
    const result = { projectRef, botRef: participant, threadRefs, ...(rootIds === undefined ? {} : { rootRefs }) };
    const metadata = { kind: 'profile-project-association', ...result };
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior && sha(prior.operationMetadata || null) !== sha(metadata)) fail('OPERATION_CONFLICT', '此操作已关联不同工程或会话');
    const threadRoots = threadRefs.map(ref => this.profileSessionRoot(spaceId, projectId, this.thread(spaceId, ref.id)));
    const roots = rootRefs.map(ref => this.profileProjectRoot(spaceId, bindings, ref.id));
    const relations = this.repository.queryRelations({ spaceId, ref: participant });
    const projectRelations = this.profileProjectRelations(relations);
    let projectRelation = projectRelations.find(relation => relation.objectRef.id === projectId);
    const links = new Set(relations.filter(relation => relation.predicate === 'bot_participates_thread' &&
      relation.evidence?.kind === 'profile-project-association' && relation.evidence.projectId === projectId &&
      this.profileSessionRelation(spaceId, relation, projectRelations)).map(relation => relation.objectRef.id));
    const linkedRoots = new Set(relations.filter(relation => relation.predicate === 'bot_links_project_root' &&
      relation.evidence?.projectId === projectId && this.profileRootRelation(spaceId, relation, projectRelations)).map(relation => relation.objectRef.id));
    if (prior) {
      if (!projectRelation || threadRefs.some(ref => !links.has(ref.id))) fail('UW_PROFILE_SESSION_UNAVAILABLE', '原关联已不可用，请重新核对');
      if (rootRefs.some(ref => !linkedRoots.has(ref.id))) fail('UW_PROFILE_ROOT_UNAVAILABLE', '原目录关联已不可用，请重新确认');
      return { ...result, duplicate: true };
    }
    const commands = [];
    if (!projectRelation) {
      const command = this.relationCommand(participant, 'bot_participates_project', projectRef, operationId + ':project');
      projectRelation = command.relation;
      commands.push(command);
    }
    threadRefs.forEach((ref, index) => {
      if (links.has(ref.id)) return;
      const root = threadRoots[index];
      const binding = bindings.find(relation => relation.objectRef.id === root.id);
      const command = this.relationCommand(participant, 'bot_participates_thread', ref, operationId + ':session');
      command.relation.evidence = { kind: metadata.kind, operationId, projectId, projectRelationId: projectRelation.id,
        projectRootRelationId: binding.id, rootId: root.id, locatorRevision: root.locatorRevision };
      commands.push(command);
    });
    roots.forEach(root => {
      if (linkedRoots.has(root.id)) return;
      const binding = bindings.find(relation => relation.objectRef.id === root.id);
      const command = this.relationCommand(participant, 'bot_links_project_root', reference(root), operationId + ':root');
      command.relation.evidence = { kind: 'profile-worktree-association', operationId, projectId, projectRelationId: projectRelation.id,
        projectRootRelationId: binding.id, locatorRevision: root.locatorRevision };
      commands.push(command);
    });
    const duplicate = !commands.length;
    commands.push({ kind: 'activity', event: { action: 'profile_project_associated', objectRef: projectRef,
      evidence: { kind: metadata.kind, operationId, botRef: participant, threadCount: threadRefs.length,
        ...(rootIds === undefined ? {} : { rootCount: rootRefs.length }) } } });
    this.write(spaceId, operationId, commands, metadata);
    return { ...result, duplicate };
  }
  threadForExecution(thread) {
    if (thread.switchedExecutionBinding) {
      return {
        ...thread,
        executionChoice: thread.switchedExecutionChoice || thread.switchedExecutionBinding.choiceId,
        executionBinding: clone(thread.switchedExecutionBinding)
      };
    }
    if (thread.pendingExecutionBinding == null) return thread;
    return { ...thread, executionBinding: tunedThreadBinding(thread.executionBinding, thread.pendingExecutionBinding) };
  }
  resolveThreadBot(spaceId, thread) {
    return this.resolveBoundThreadBot(spaceId, this.threadForExecution(thread));
  }
  resolveBoundThreadBot(spaceId, thread) {
    if (!thread.executionBinding) {
      const botId = this.botId(spaceId, thread.botRef);
      const bot = this.getBot({ spaceId, botId });
      if (!bot) fail('UW_BOT_REVOKED', 'BOT 已不可用');
      const cloned = clone(bot);
      if (thread.primaryProjectId) {
        // Feature 16 / Baseline 3: strictly isolate project threads from the
        // resident BOT's personal memory, files, skills, and global tool flags.
        return {
          ...cloned,
          memory: { profile: '', journal: [] },
          summary: null,
          files: [],
          skills: [],
          importedContexts: [],
          sharedAssets: null,
          unifiedContextItems: undefined,
          projectHandoffs: Array.isArray(cloned.projectHandoffs)
            ? cloned.projectHandoffs.filter(handoff => handoff?.projectId === thread.primaryProjectId)
            : [],
          toolsEnabled: false,
          containerEnabled: false,
          desktopEnabled: false,
        };
      }
      return cloned;
    }
    this.validateThreadProject(spaceId, thread);
    const isSwitchedProjectThread = Boolean(thread.switchedExecutionBinding);
    if (!isSwitchedProjectThread &&
        (thread.botRef?.id !== stableId('threadexec', spaceId, thread.id) ||
         this.botId(spaceId, thread.botRef) !== 'thread_exec_' + thread.id)) {
      fail('EXECUTOR_FIXED_BINDING', '工程会话的执行配置不能替换已有 BOT 的绑定');
    }
    if (isSwitchedProjectThread) {
      this.botId(spaceId, thread.botRef);
    }
    if (typeof this.resolveThreadExecution !== 'function') fail('UW_EXECUTION_UNAVAILABLE', '会话执行配置解析器不可用');
    const bot = this.resolveThreadExecution({ spaceId, binding: clone(thread.executionBinding), thread: clone(thread) });
    if (!bot || typeof bot !== 'object' || bot.id && bot.id !== 'thread_exec_' + thread.id) fail('UW_EXECUTION_UNAVAILABLE', '会话执行身份不可用');
    return { ...clone(bot), id: 'thread_exec_' + thread.id };
  }
  threadExecution(spaceId, frozenThread) {
    const thread = this.threadForExecution(frozenThread);
    const bot = this.resolveBoundThreadBot(spaceId, thread);
    const descriptor = clone(this.describeExecution({ spaceId, bot, thread }));
    let sessionConfigIdentity = descriptor.configIdentity;
    if (!frozenThread.switchedExecutionBinding &&
        descriptor.adapterId === 'codex' && descriptor.transport === 'appserver' &&
        thread.executionBinding?.model !== frozenThread.executionBinding?.model) {
      // Only the fixed project Thread's model changed. Reproduce its original
      // link fingerprint while keeping the tuned config for dispatch/guards.
      const original = this.resolveBoundThreadBot(spaceId, frozenThread);
      const frozen = this.describeExecution({ spaceId, bot: original, thread: frozenThread });
      if (frozen.adapterId !== descriptor.adapterId || frozen.transport !== descriptor.transport || frozen.hostId !== descriptor.hostId)
        fail('EXECUTOR_FIXED_BINDING', '此会话的执行入口已固定');
      sessionConfigIdentity = frozen.configIdentity;
    }
    return { thread, bot, descriptor, sessionConfigIdentity };
  }
  livingBriefId(spaceId, projectId) {
    return stableId('brief', spaceId, projectId);
  }
  getProjectLivingBrief({ spaceId, projectId }) {
    this.selection(spaceId);
    const project = this.read(spaceId, 'Project', projectId);
    if (project.deletedAt || project.archivedAt) fail('UW_PROJECT_REVOKED', '关联工程已归档或不可用');
    try {
      const brief = this.read(spaceId, 'ProjectLivingBrief', this.livingBriefId(spaceId, projectId));
      if (!brief || brief.deletedAt || brief.archivedAt) return null;
      return brief;
    } catch (error) {
      if (error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }
  async collectProjectSessionIdSets(spaceId, projectId) {
    const validProjectSessionIds = new Set();
    const crossProjectSessionIds = new Set();
    const briefs = this.repository.listEntities({ spaceId, type: 'ProjectLivingBrief' }).filter(b => b && !b.deletedAt && !b.archivedAt);
    for (const brief of briefs) {
      if (brief.projectId === projectId) continue;
      for (const sid of brief.sessionBacklinks || []) {
        if (typeof sid === 'string' && sid) crossProjectSessionIds.add(sid);
      }
    }
    const threads = this.repository.listEntities({ spaceId, type: 'Thread' }).filter(t => t && !t.deletedAt && !t.archivedAt);
    for (const t of threads) {
      if (t.primaryProjectId === projectId) validProjectSessionIds.add(t.id);
      else if (t.primaryProjectId) crossProjectSessionIds.add(t.id);
    }
    if (spaceId === 'personal') {
      const canon = p => {
        if (typeof p !== 'string' || !path.isAbsolute(p)) return null;
        try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); }
      };
      const targetRoots = new Set(
        this.projectRoots(spaceId, projectId).map(rootId => {
          try {
            const root = this.root(spaceId, rootId);
            return root.hostId === 'local' ? canon(root.canonicalPath) : null;
          } catch (_) { return null; }
        }).filter(Boolean)
      );
      const scanReader = async readerFn => {
        if (typeof readerFn !== 'function') return;
        try {
          const srcRes = await readerFn.call(this, { spaceId: 'personal', scopeRevision: 0, action: 'sources' });
          const sources = Array.isArray(srcRes?.sources) ? srcRes.sources : [];
          for (const src of sources) {
            const projRes = await readerFn.call(this, { spaceId: 'personal', scopeRevision: 0, action: 'projects', sourceId: src.id, limit: 200 }).catch(() => null);
            for (const proj of projRes?.projects || []) {
              const roots = (Array.isArray(proj.roots) ? proj.roots : [proj.cwd].filter(Boolean)).map(canon).filter(Boolean);
              const matchesTarget = roots.some(r => targetRoots.has(r));
              const thrRes = await readerFn.call(this, { spaceId: 'personal', scopeRevision: 0, action: 'threads', sourceId: src.id, projectId: proj.id, limit: 200 }).catch(() => null);
              for (const item of thrRes?.items || []) {
                const targetSet = matchesTarget ? validProjectSessionIds : crossProjectSessionIds;
                if (item.id) {
                  targetSet.add(item.id);
                  if (String(item.id).includes(':thread:')) {
                    targetSet.add(String(item.id).split(':thread:').pop());
                  }
                }
                if (item.nativeId) targetSet.add(item.nativeId);
              }
            }
          }
        } catch (_) {}
      };
      const fallbackCtx = resolveFallbackHomeContext(this, targetRoots);
      if (!fallbackCtx.skipHostEnvReaders) {
        await scanReader(this.readCodexHistory);
        await scanReader(this.readAgentHistory);
      }
      if (!fallbackCtx.managedVault && (fallbackCtx.siblingHomes.length > 0 || !this.readCodexHistory || !this.readAgentHistory || (validProjectSessionIds.size === 0 && crossProjectSessionIds.size === 0))) {
        for (const row of scanLocalAgentHomesFallback({ workspace: this, rootPaths: targetRoots, includeAllProjects: true })) {
          const targetSet = row.matchesTarget ? validProjectSessionIds : crossProjectSessionIds;
          if (row.threadId) targetSet.add(row.threadId);
          if (row.nativeId) targetSet.add(row.nativeId);
        }
      }
    }
    return { validProjectSessionIds, crossProjectSessionIds };
  }
  async saveProjectLivingBrief({ spaceId, scopeRevision, operationId, projectId, content, expectedRevision, editedByUser = true, sessionBacklinks = null, sourceEngines = null, redactions = 0, trigger = 'manual' }) {
    this.selection(spaceId);
    if (typeof projectId !== 'string' || !projectId) fail('UW_INVALID_INPUT', '缺少工程标识');
    if (typeof operationId !== 'string' || !operationId || operationId.length > 200 || operationId.includes('\0')) fail('UW_INVALID_INPUT', '操作缺少唯一标识');
    const project = this.read(spaceId, 'Project', projectId);
    if (project.deletedAt || project.archivedAt) fail('UW_PROJECT_REVOKED', '关联工程已归档或不可用');

    const requestDigest = sha(['saveProjectLivingBrief', projectId, String(content ?? ''), expectedRevision ?? null, Boolean(editedByUser)]);
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      if (prior.operationMetadata?.requestDigest !== requestDigest) {
        fail('OPERATION_CONFLICT', '操作标识已用于另一工程活大脑请求');
      }
      const saved = prior.results?.find(r => r.entity?.type === 'ProjectLivingBrief')?.entity || this.getProjectLivingBrief({ spaceId, projectId });
      return { brief: saved, entity: saved, duplicate: true };
    }

    const sessionSets = editedByUser ? await this.collectProjectSessionIdSets(spaceId, projectId) : {};
    const validated = validateLivingBriefContent(content, {
      enforceMinBytes: true,
      validProjectSessionIds: sessionSets.validProjectSessionIds || null,
      crossProjectSessionIds: sessionSets.crossProjectSessionIds || null
    });

    const existing = this.getProjectLivingBrief({ spaceId, projectId });
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      fail('UW_INVALID_INPUT', '保存工程活大脑必须提供有效的版本号 expectedRevision');
    }
    if (existing ? existing.revision !== expectedRevision : expectedRevision !== 0) {
      fail('REVISION_CONFLICT', '工程活大脑版本已变更，请重新读取后保存');
    }
    const casRev = expectedRevision;

    const nowIso = new Date().toISOString();
    const briefId = this.livingBriefId(spaceId, projectId);
    const briefEntity = {
      type: 'ProjectLivingBrief',
      id: briefId,
      projectId,
      content: validated.content,
      byteLength: validated.byteLength,
      contentDigest: validated.contentDigest,
      editedByUser: Boolean(editedByUser),
      sessionBacklinks: Array.isArray(sessionBacklinks) && sessionBacklinks.length
        ? [...new Set(sessionBacklinks)].slice(0, 100)
        : validated.sessionBacklinks,
      sourceEngines: Array.isArray(sourceEngines) && sourceEngines.length
        ? [...new Set(sourceEngines)].slice(0, 32)
        : (existing?.sourceEngines || []),
      redactions: Number(redactions || 0) + validated.redactions,
      trigger: String(trigger || (editedByUser ? 'manual' : 'on-demand')).slice(0, 64),
      distilledAt: editedByUser ? (existing?.distilledAt || nowIso) : nowIso,
      lastEditedAt: editedByUser ? nowIso : (existing?.lastEditedAt || null)
    };
    const result = this.write(spaceId, operationId, [
      { kind: 'put', entity: briefEntity, expectedRevision: casRev },
      {
        kind: 'activity',
        event: {
          action: editedByUser ? 'project_living_brief_edited' : 'project_living_brief_distilled',
          objectRef: { type: 'Project', id: projectId },
          evidence: { kind: 'explicit-owner-action', operationId, briefId, contentDigest: validated.contentDigest }
        }
      }
    ], { requestDigest });
    const saved = result.results[0].entity;
    return { brief: saved, entity: saved, duplicate: false };
  }
  async distillProjectLivingBriefAction({ spaceId, scopeRevision, operationId, projectId, trigger = 'on-demand', projectConversationService = null }) {
    this.selection(spaceId);
    if (typeof projectId !== 'string' || !projectId) fail('UW_INVALID_INPUT', '缺少工程标识');
    if (typeof operationId !== 'string' || !operationId || operationId.length > 200 || operationId.includes('\0')) fail('UW_INVALID_INPUT', '操作缺少唯一标识');
    const requestDigest = sha(['distillProjectLivingBrief', projectId, String(trigger || 'on-demand')]);
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      if (prior.operationMetadata?.requestDigest !== requestDigest) {
        fail('OPERATION_CONFLICT', '操作标识已用于另一工程活大脑蒸馏请求');
      }
      const saved = prior.results?.find(r => r.entity?.type === 'ProjectLivingBrief')?.entity || this.getProjectLivingBrief({ spaceId, projectId });
      return { brief: saved, entity: saved, duplicate: true };
    }
    const inputs = await readProjectDistillationInputs({
      workspace: this,
      projectConversationService,
      spaceId,
      scopeRevision,
      projectId
    });
    const distilled = distillProjectLivingBrief(inputs);
    const existing = this.getProjectLivingBrief({ spaceId, projectId });
    const nowIso = new Date().toISOString();
    const briefId = this.livingBriefId(spaceId, projectId);
    const briefEntity = {
      type: 'ProjectLivingBrief',
      id: briefId,
      projectId,
      content: distilled.content,
      byteLength: distilled.byteLength,
      contentDigest: distilled.contentDigest,
      editedByUser: false,
      sessionBacklinks: [...new Set(distilled.sessionBacklinks || [])].slice(0, 100),
      sourceEngines: [...new Set(distilled.sourceEngines || [])].slice(0, 32),
      redactions: Number(distilled.redactions || 0),
      trigger: String(trigger || 'on-demand').slice(0, 64),
      distilledAt: nowIso,
      lastEditedAt: existing?.lastEditedAt || null
    };
    const result = this.write(spaceId, operationId, [
      { kind: 'put', entity: briefEntity, expectedRevision: existing ? existing.revision : 0 },
      {
        kind: 'activity',
        event: {
          action: 'project_living_brief_distilled',
          objectRef: { type: 'Project', id: projectId },
          evidence: { kind: 'explicit-owner-action', operationId, briefId, contentDigest: distilled.contentDigest }
        }
      }
    ], { requestDigest });
    const saved = result.results[0].entity;
    return { brief: saved, entity: saved, duplicate: false };
  }
  shouldMountLivingBrief(spaceId, thread, descriptor, brief, previousNativeLink, currentRunId = null) {
    if (!thread?.primaryProjectId || !brief || brief.deletedAt || brief.archivedAt || brief.projectId !== thread.primaryProjectId) {
      return { mount: false, crossEngineSwitch: false };
    }
    const projectRuns = this.repository.listEntities({ spaceId, type: 'Run' })
      .filter(r => r.projectRef?.id === thread.primaryProjectId && r.id !== currentRunId);
    const threadRuns = this.projectRunOrder(spaceId, projectRuns.filter(r => r.threadId === thread.id))
      .sort((a, b) => (a.createdRevision || 0) - (b.createdRevision || 0));
    const lastThreadRun = threadRuns.at(-1) || null;
    const crossEngineSwitch = Boolean(
      (lastThreadRun && lastThreadRun.adapterId !== descriptor.adapterId) ||
      projectRuns.some(r => r.adapterId && r.adapterId !== descriptor.adapterId) ||
      brief.sourceEngines?.some(e => e !== descriptor.adapterId)
    );
    const isStatefulNative = Boolean(
      (descriptor.transport === 'appserver' && previousNativeLink) ||
      (descriptor.adapterId === 'kimi' && thread.nativeContinuation?.adapterId === 'kimi') ||
      (descriptor.adapterId === 'claude' && (thread.nativeContinuation?.adapterId === 'claude' || previousNativeLink)) ||
      (descriptor.adapterId === 'agy' && thread.nativeContinuation?.adapterId === 'agy')
    );
    if (isStatefulNative && lastThreadRun && lastThreadRun.adapterId === descriptor.adapterId) {
      const targetSourceId = `${brief.id}:rev:${brief.revision}`;
      const alreadyMountedThisRev = this.repository.listEntities({ spaceId, type: 'ContextSnapshot' }).some(snap =>
        snap.runId === lastThreadRun.id &&
        Array.isArray(snap.items) &&
        snap.items.some(it =>
          it.sourceKind === 'project-living-brief' &&
          it.sourceRef?.nativeId === targetSourceId &&
          it.briefRevision === brief.revision
        )
      );
      if (alreadyMountedThisRev) return { mount: false, crossEngineSwitch: false };
    }
    return { mount: true, crossEngineSwitch };
  }
  switchProjectThreadExecution({ spaceId, operationId, threadId, executionChoice }) {
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200 || threadId.includes('\0')) {
      fail('UW_INVALID_INPUT', '缺少会话标识');
    }
    if (typeof executionChoice !== 'string' || !executionChoice.trim() || executionChoice.length > 200 || executionChoice.includes('\0')) {
      fail('UW_INVALID_INPUT', '缺少目标执行引擎');
    }
    const choice = executionChoice.trim();
    const requestDigest = sha(['switchThreadExecution', threadId, choice]);
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      if (prior.operationMetadata?.requestDigest !== requestDigest) {
        fail('OPERATION_CONFLICT', '操作标识已用于另一执行引擎切换请求');
      }
      const saved = prior.results?.find(r => r.entity?.type === 'Thread')?.entity || this.thread(spaceId, threadId);
      return { entity: saved, duplicate: true };
    }
    const thread = this.thread(spaceId, threadId);
    if (!thread.primaryProjectId) fail('UW_PROJECT_REQUIRED', '仅工程内会话支持切换执行引擎');
    this._assertCommandControlEpoch(spaceId, thread, { expectedControlEpoch: arguments[0]?.expectedControlEpoch, controlEpoch: arguments[0]?.controlEpoch });
    this.handoffs.assertThreadExecutable(spaceId, thread);
    this.validateThreadProject(spaceId, thread);
    if (this.threadRuns.has(spaceId + ':' + thread.id)) fail('UW_THREAD_BUSY', '会话正在执行，待其结束后再切换执行引擎');
    if (typeof this.bindThreadExecution !== 'function') fail('UW_EXECUTION_UNAVAILABLE', '会话执行配置不可用');
    const binding = this.bindThreadExecution({ spaceId, executionChoice: choice, threadId: thread.id });
    if (!binding || typeof binding !== 'object' || Array.isArray(binding) || Buffer.byteLength(JSON.stringify(binding)) > 8192) {
      fail('UW_EXECUTION_UNAVAILABLE', '无效的会话执行配置');
    }
    const updated = {
      ...fields(thread),
      switchedExecutionChoice: choice,
      switchedExecutionBinding: clone(binding),
      switchedAt: new Date().toISOString()
    };
    const result = this.write(spaceId, operationId, [
      { kind: 'put', entity: updated, expectedRevision: thread.revision },
      {
        kind: 'activity',
        event: {
          action: 'thread_execution_switched',
          objectRef: reference(thread),
          evidence: { kind: 'explicit-owner-action', operationId, threadId: thread.id, executionChoice: choice, adapterId: binding.adapterId || null }
        }
      }
    ], { requestDigest });
    return { entity: result.results[0].entity, duplicate: false };
  }
  messages(spaceId, thread) {
    if (thread.messageSourceRef.sourceType === 'unified-thread') {
      const transcript = this.transcripts.read({ spaceId, threadId: thread.id });
      const repositoryRevision = this.repository.getRevision({ spaceId });
      const authorizationRevision = sha(this.selection(spaceId).bots.map(bot => [bot.id, bot.revokedAt || null, bot.archivedAt || null, bot.deletedAt || null]));
      const cacheKey = `${spaceId}:${thread.id}`;
      const cached = this.messageProjectionCache.get(cacheKey);
      if (cached && cached.revision === transcript.revision && cached.repositoryRevision === repositoryRevision &&
          cached.authorizationRevision === authorizationRevision) return clone(cached.messages);
      const projected = transcript.messages.map(message => {
      if (message.role === 'bot' && message.runId && this.read(spaceId, 'Run', message.runId).outputStatus === 'corrupt') return { ...message, text: '输出正文与已确认执行回执不一致，请从归档核查恢复。', outputStatus: 'corrupt', sourceAvailable: false };
      if (message.botMessageSource) {
        const origin = message.botMessageSource;
        try {
          const source = this.thread(spaceId, origin.sourceThreadId);
          const run = this.read(spaceId, 'Run', origin.runId);
          if (run.threadId !== source.id) fail('UW_MESSAGE_SOURCE_MISMATCH', '来源运行身份不一致');
          if (origin.projectId) this.read(spaceId, 'Project', origin.projectId);
          if (origin.taskId) this.read(spaceId, 'WorkTask', origin.taskId);
        } catch (_) {
          return { ...message, botMessageSource: { unavailable: true } };
        }
      }
      if (!message.resultRef) return message;
      try {
        const sourceThread = this.thread(spaceId, message.resultRef.threadId);
        if (sourceThread.messageSourceRef.sourceType !== 'unified-thread') fail('UW_INVALID_RESULT', '结果来源类型不可用');
        const source = this.transcripts.read({ spaceId, threadId: sourceThread.id }).messages.find(item => item.id === message.resultRef.messageId && item.runId === message.resultRef.runId && !item.resultRef);
        if (!source) fail('UW_RESULT_MISSING', '结果来源已不可用');
        if (this.read(spaceId, 'Run', message.resultRef.runId).outputStatus === 'corrupt') fail('UW_OUTPUT_CORRUPT', '结果正文与已确认回执不一致');
        return { ...message, text: message.text + '\n\n' + source.text, resultAvailable: true };
      } catch (_) { return { ...message, text: '委派结果来源已不可访问', resultAvailable: false }; }
      });
      this.messageProjectionCache.set(cacheKey, { revision: transcript.revision, repositoryRevision, authorizationRevision, messages: projected });
      if (this.messageProjectionCache.size > 128) this.messageProjectionCache.delete(this.messageProjectionCache.keys().next().value);
      return clone(projected);
    }
    const messages = this.getLegacyMessages({ spaceId, thread }) || [];
    // Sidecar anchor revision follows verified content, not wall clock or index.
    const previous = this.read(spaceId, 'Thread', thread.id);
    const digest = sha(messages), sourceRevision = previous.messageDigest === digest ? previous.messageRevision : (previous.messageRevision || 0) + 1;
    const mapped = this.repository.mapLegacyMessages({ spaceId, operationId: 'messages:' + thread.id + ':' + sourceRevision,
      sourceRef: thread.messageSourceRef, sourceRevision, messages });
    if (previous.messageDigest !== digest) this.put(spaceId, 'messages-meta:' + thread.id + ':' + sourceRevision,
      { ...fields(previous), messageDigest: digest, messageRevision: sourceRevision }, previous);
    return messages.map((message, index) => ({ ...message, id: mapped.anchors[index].messageId }));
  }
  projectTaskRecovery(input) { return readProjectTaskRecovery(this, input); }
  recoverProjectTask(input, options) { return recoverProjectTask(this, input, options); }

  async detail({ spaceId, scopeRevision, ref }) {
    this.selection(spaceId);
    const entity = ref.type === 'Thread' ? this.thread(spaceId, ref.id) : this.repository.getEntity({ spaceId, ref });
    if (entity.botRef) this.botId(spaceId, entity.botRef);
    if (ref.type === 'BotInstanceRef') this.botId(spaceId, ref);
    const readRelations = () => this.repository.queryRelations({ spaceId, ref, includeEnded: true })
      .filter(relation => ref.type === 'BotInstanceRef' || relation.predicate !== 'bot_links_project_root')
      .map(relation => ({ ...relation, subjectLabel: this.label(spaceId, relation.subjectRef), objectLabel: this.label(spaceId, relation.objectRef) }));
    let relations = readRelations();
    const associatedThreads = new Set();
    const profileRootLinks = new Map(), profileHistoryChoices = new Map();
    if (ref.type === 'BotInstanceRef') {
      const projectRelations = this.profileProjectRelations(relations);
      const rememberRoot = (root, projectId) => profileRootLinks.set(JSON.stringify([projectId, root.id]), {
        projectId, rootId: root.id, hostId: root.hostId, label: root.name || root.id
      });
      relations = relations.filter(relation => {
        if (relation.predicate === 'bot_links_project_root') {
          const root = this.profileRootRelation(spaceId, relation, projectRelations);
          if (!root) return false;
          rememberRoot(root, relation.evidence.projectId);
          return true;
        }
        if (relation.predicate !== 'bot_participates_thread' || relation.evidence?.kind !== 'profile-project-association') return true;
        const selected = this.profileSessionRelation(spaceId, relation, projectRelations);
        if (!selected) return false;
        const { root, thread } = selected;
        const { projectId } = relation.evidence;
        associatedThreads.add(thread.id);
        rememberRoot(root, projectId);
        if (thread.creationRequest?.historySource && thread.historyHandoff?.sourceSnapshotRef?.messageId) {
          profileHistoryChoices.set(thread.id, { id: thread.id, projectId, rootId: root.id,
            label: thread.title || thread.id, sourceRuntime: thread.historyHandoff.sourceRuntime });
        }
        return true;
      });
    }
    const allRuns = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true });
    const threadIds = ref.type === 'BotInstanceRef' ? this.repository.listEntities({ spaceId, type: 'Thread' })
      .filter(thread => thread.botRef?.id === ref.id || thread.participatingBotRef?.id === ref.id || associatedThreads.has(thread.id))
      .filter(thread => { try { this.thread(spaceId, thread.id); return true; } catch (_) { return false; } }).map(thread => thread.id)
      : ref.type === 'Thread' ? [ref.id] : ref.type === 'WorkTask' ? relations.filter(r => !r.endedAt && r.predicate === 'task_uses_thread').map(r => r.objectRef.id)
      : [];
    // Project provenance is captured at dispatch. Moving a task later must not
    // relabel its past executions as work performed for the destination project.
    const scopedThreadIds = new Set(threadIds);
    const runs = allRuns.filter(run => ref.type === 'Project' ? run.projectRef?.id === ref.id : ref.type === 'Run' ? run.id === ref.id : ref.type === 'BotInstanceRef' ? run.executorBotRef?.id === ref.id || scopedThreadIds.has(run.threadId) : ref.type === 'WorkTask' ? run.taskRef?.type === 'WorkTask' && run.taskRef.id === ref.id : scopedThreadIds.has(run.threadId) || run.taskRef?.id === ref.id || (ref.type === 'RootBinding' && run.rootId === ref.id));
    let snapshots = this.repository.listEntities({ spaceId, type: 'ContextSnapshot' }).filter(snapshot => runs.some(run => run.id === snapshot.runId));
    const sources = new Map(snapshots.flatMap(snapshot => snapshot.items).filter(item => item.sourceRef.sourceType === 'file').map(item => [JSON.stringify(item.sourceRef), item.sourceRef]));
    if (ref.type === 'WorkTask') {
      // Handoff selections can exist before any Run creates a FileRef entity.
      // Resolve those known context fields as well, without granting access.
      const contextRefs = [...(entity.delegationContextRefs || []), ...threadIds.flatMap(id => this.thread(spaceId, id).handoffContextRefs || [])];
      for (const context of contextRefs) if (context.type === 'FileRef') {
        const source = { sourceType: 'file', storeId: context.rootId, nativeId: context.id };
        sources.set(JSON.stringify(source), source);
      }
      for (const relation of relations) for (const endpoint of [relation.subjectRef, relation.objectRef]) {
        if (endpoint.type !== 'FileRef') continue;
        const file = this.repository.getEntity({ spaceId, ref: endpoint });
        const source = { sourceType: 'file', storeId: file.rootId, nativeId: file.id };
        sources.set(JSON.stringify(source), source);
      }
    }
    for (const source of ref.type === 'BotInstanceRef' ? [] : sources.values()) {
      const key = JSON.stringify([spaceId, source.storeId, source.nativeId]); this.fileProofs.delete(key);
      try {
        const root = this.root(spaceId, source.storeId);
        const preview = await this.files.resolve({ spaceId, rootId: source.storeId, fileId: source.nativeId, scopeRevision });
        this.fileProofs.set(key, this.verifiedFileProof(root, preview));
      } catch (error) {
        // WorkTask evidence may be unavailable, but infrastructure failures are
        // not evidence of revocation and must not be silently hidden.
        if (ref.type === 'WorkTask' && !['NOT_FOUND', 'SCOPE_DENIED', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'UW_FILE_REPLACED', 'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE', 'ROOT_PATH_CHANGED', 'ROOT_REPLACED', 'SCOPE_CHANGED', 'FILE_NOT_FOUND', 'FILE_REVISION_CHANGED', 'FILE_UNREADABLE', 'FILE_CHANGED', 'ENOENT', 'EACCES'].includes(error.code)) throw error;
      }
    }
    this.selection(spaceId);
    if (ref.type === 'WorkTask') {
      // Every item was obtained before file worker awaits. Re-read from the
      // authoritative store after the final await, including each endpoint.
      const current = this.repository.getEntity({ spaceId, ref });
      const rootAvailable = rootId => {
        try { this.root(spaceId, rootId); return true; }
        catch (error) {
          if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE'].includes(error.code)) return false;
          throw error;
        }
      };
      const fileAvailable = fileRef => {
        try {
          const file = this.repository.getEntity({ spaceId, ref: fileRef });
          this.root(spaceId, file.rootId);
          return this.authorize({ spaceId, sourceRef: { sourceType: 'file', storeId: file.rootId, nativeId: file.id } });
        } catch (error) {
          if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE'].includes(error.code)) return false;
          throw error;
        }
      };
      const visibleContextRefs = references => references.flatMap(context => {
        if (context.type === 'FileRef') return this.authorize({ spaceId,
          sourceRef: { sourceType: 'file', storeId: context.rootId, nativeId: context.id } }) ? [context] : [];
        if (context.type !== 'Thread') return [];
        try {
          const thread = this.thread(spaceId, context.id);
          const availableIds = new Set(this.messages(spaceId, thread).map(message => message.id));
          const messageIds = (context.messageIds || []).filter(id => availableIds.has(id));
          return messageIds.length ? [{ ...context, messageIds }] : [];
        } catch (error) {
          if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_BOT_REVOKED', 'UW_FORBIDDEN'].includes(error.code)) return [];
          throw error;
        }
      });
      const contextProjection = (value, field) => Object.hasOwn(value, field)
        ? { ...value, [field]: visibleContextRefs(value[field]) } : value;
      let freshRelations = this.repository.queryRelations({ spaceId, ref, includeEnded: true })
        .filter(relation => [relation.subjectRef, relation.objectRef].every(endpoint => endpoint.type !== 'FileRef' || fileAvailable(endpoint)))
        .map(relation => ({ ...relation, subjectLabel: this.label(spaceId, relation.subjectRef), objectLabel: this.label(spaceId, relation.objectRef) }));
      const currentRuns = this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true }).filter(run =>
        run.taskRef?.type === 'WorkTask' && run.taskRef.id === ref.id && (!run.rootId || rootAvailable(run.rootId)));
      const ids = new Set(currentRuns.map(run => run.id));
      freshRelations = freshRelations.filter(relation => [relation.subjectRef, relation.objectRef].every(endpoint => endpoint.type !== 'Run' || ids.has(endpoint.id)));
      const currentSnapshots = this.repository.listEntities({ spaceId, type: 'ContextSnapshot' }).filter(snapshot => ids.has(snapshot.runId)).map(snapshot => ({ ...snapshot,
        items: snapshot.items.map(item => item.redacted ? { redacted: true, reason: 'source_unavailable' } : item) }));
      const currentThreads = freshRelations.filter(r => !r.endedAt && r.predicate === 'task_uses_thread')
        .map(r => {
          const thread = contextProjection(this.withCreator(spaceId, this.thread(spaceId, r.objectRef.id)), 'handoffContextRefs');
          if (thread.rootId && !rootAvailable(thread.rootId)) thread.rootId = null;
          if (thread.creationRequest?.rootId && !rootAvailable(thread.creationRequest.rootId)) {
            thread.creationRequest = { ...thread.creationRequest, rootId: null };
          }
          return thread;
        });
      const activities = this.repository.listActivities({ spaceId, ref }).filter(event => {
        if (event.runRef && !ids.has(event.runRef.id)) return false;
        const file = event.evidence?.fileRef;
        if (!file) return true;
        return file.type === 'FileRef' && fileAvailable(file);
      });
      // Derived synchronously after the final await, from the same authoritative
      // store snapshot. Repeated reads must be byte-identical without new evidence.
      const taskReceipt = this.taskReceiptProjection(spaceId, current);
      return { ok: true, spaceId, scopeRevision, entity: contextProjection(this.withCreator(spaceId, current), 'delegationContextRefs'), relations: freshRelations,
        runs: this.projectRunOrder(spaceId, currentRuns), threads: currentThreads, activities, contextSnapshots: currentSnapshots, taskReceipt };
    }
    snapshots = snapshots.map(snapshot => this.repository.getEntity({ spaceId, ref: reference(snapshot) }));
    const extra = ref.type === 'Thread' ? {
      messages: this.messages(spaceId, entity),
      draft: this.transcripts.read({ spaceId, threadId: ref.id }).drafts.text || null,
      ...(entity.primaryProjectId ? {
        livingBrief: (() => {
          try { return this.getProjectLivingBrief({ spaceId, projectId: entity.primaryProjectId }); }
          catch (_) { return null; }
        })()
      } : {})
    } : {};
    let projectThreads = null;
    if (ref.type === 'Project') {
      extra.executionUsage = summarizeRunUsage(runs);
      extra.livingBrief = (() => {
        try { return this.getProjectLivingBrief({ spaceId, projectId: ref.id }); }
        catch (_) { return null; }
      })();
      // Re-read after the file evidence awaits. Historical runs remain on the
      // project, but only current membership makes a session a navigation link.
      relations = readRelations();
      const available = work => {
        try { return work(); }
        catch (error) {
          if (['NOT_FOUND', 'SCOPE_DENIED', 'UW_FORBIDDEN', 'UW_BOT_REVOKED', 'UW_THREAD_DELETED',
            'UW_ROOT_PROJECT_MISMATCH', 'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'UW_PROJECT_REVOKED', 'UW_PROFILE_SESSION_UNAVAILABLE',
            'ROOT_OFFLINE', 'ROOT_ACCESS_DENIED'].includes(error.code)) return null;
          throw error;
        }
      };
      const taskThreads = new Set(relations.filter(relation => !relation.endedAt && relation.predicate === 'task_in_project')
        .flatMap(relation => this.repository.queryRelations({ spaceId, ref: relation.subjectRef, predicate: 'task_uses_thread' }))
        .filter(relation => !relation.endedAt).map(relation => relation.objectRef.id));
      projectThreads = this.repository.listEntities({ spaceId, type: 'Thread' }).filter(thread =>
        thread.primaryProjectId ? thread.primaryProjectId === ref.id : taskThreads.has(thread.id))
        .map(thread => available(() => this.withCreator(spaceId, this.thread(spaceId, thread.id)))).filter(Boolean);
      extra.roots = [...new Set(relations.filter(relation => !relation.endedAt && relation.predicate === 'project_binds_root')
        .map(relation => relation.objectRef.id))].map(id => available(() => this.root(spaceId, id)))
        .filter(folder => folder?.status === 'online');
      if (spaceId === 'personal') {
        const roots = new Map(extra.roots.map(root => [root.id, root]));
        extra.profileAttachableThreadIds = projectThreads.filter(thread =>
          available(() => this.profileSessionRoot(spaceId, ref.id, thread, roots))).map(thread => thread.id);
      }
    }
    if (ref.type === 'BotInstanceRef') {
      extra.profileRootLinks = [...profileRootLinks.values()];
      extra.profileHistoryChoices = [...profileHistoryChoices.values()];
      // Profile links above select project sessions. Only explicit, live root
      // ownership allows the Bot to list folders and registered files.
      const directRootIds = relations.filter(relation => !relation.endedAt &&
        relation.predicate === 'bot_owns_root' && relation.subjectRef.id === ref.id &&
        relation.objectRef.type === 'RootBinding').map(relation => relation.objectRef.id);
      const rootIds = [...new Set(directRootIds)];
      extra.roots = rootIds.flatMap(id => { try { return [this.root(spaceId, id)]; } catch (_) { return []; } });
      const allowedRoots = new Set(extra.roots.map(root => root.id));
      const registered = this.repository.listEntities({ spaceId, type: 'FileRef' })
        .filter(file => allowedRoots.has(file.rootId));
      // Navigation is metadata only. Opening an individual FileRef performs the
      // existing worker identity/revision check; never hash all BOT files here.
      extra.filesTotal = registered.length;
      extra.filesTruncated = registered.length > 50;
      extra.files = registered.slice(0, 50).map(file => ({ ...this.withCreator(spaceId, file), verificationStatus: 'registered-unverified' }));

    }
    if (ref.type === 'FileRef') {
      const location = await this.files.resolve({ spaceId, rootId: entity.rootId, fileId: entity.id, scopeRevision });
      extra.fileLocation = { rootId: entity.rootId, fileId: entity.id, revision: location.revision, sourceRevision: entity.fileRevision,
        expectedRevision: location.revision, relativePath: location.relativePath, hostId: location.hostId, identityVerified: location.identityVerified };
    }
    const visibleRuns = ['BotInstanceRef', 'Thread', 'Project'].includes(ref.type) ? runs.map(run => ({
      ...this.runWithDispatchStatus(spaceId, run), activeHere: this.hasActiveRun(spaceId, run)
    })) : runs;
    const detail = { ok: true, spaceId, scopeRevision, entity: this.withCreator(spaceId, entity), relations, runs: ref.type === 'Thread' ? this.projectRunOrder(spaceId, visibleRuns) : visibleRuns, threads: projectThreads || threadIds.map(id => this.withCreator(spaceId, this.thread(spaceId, id))),
      activities: this.repository.listActivities({ spaceId, ref }), contextSnapshots: snapshots, ...extra };
    if (ref.type === 'Thread') detail.execution = this.sessionExecutionDetail(spaceId, detail);
    return detail;
  }
  sessionExecutionDetail(spaceId, detail) {
    // Presentation only: traverse existing, authorized task links without
    // executing work or resolving every related file. Navigation keeps using
    // the existing detail/file/approval entry points and their live checks.
    const thread = this.thread(spaceId, detail.entity.id);
    const unavailable = new Set(['NOT_FOUND', 'SCOPE_DENIED', 'UW_BOT_REVOKED', 'UW_FORBIDDEN', 'UW_THREAD_DELETED',
      'UW_ROOT_REVOKED', 'UW_ROOT_REPLACED', 'UW_PROJECT_REVOKED', 'UW_ROOT_PROJECT_MISMATCH', 'UW_PROJECT_REQUIRED',
      'ROOT_ACCESS_DENIED', 'ROOT_OFFLINE', 'ROOT_PATH_CHANGED', 'ROOT_REPLACED', 'ENOENT', 'EACCES']);
    let unavailableItems = 0;
    const readable = work => {
      try { return work(); }
      catch (error) { if (!unavailable.has(error.code)) throw error; unavailableItems += 1; return null; }
    };
    const visibleFile = fileRef => readable(() => {
      const file = this.repository.getEntity({ spaceId, ref: fileRef });
      this.root(spaceId, file.rootId);
      return this.authorize({ spaceId, sourceRef: { sourceType: 'file', storeId: file.rootId, nativeId: file.id } });
    });
    const visibleEvent = event => {
      const endpoints = [event.objectRef, event.taskRef, event.runRef, event.actorRef,
        event.evidence?.delegatorBotRef, event.evidence?.assigneeBotRef].filter(value => value?.type && value?.id);
      if (!endpoints.every(endpoint => endpoint.type === 'FileRef' ? Boolean(visibleFile(endpoint))
        : readable(() => this.repository.getEntity({ spaceId, ref: endpoint })))) return false;
      const file = event.evidence?.fileRef;
      return !file || file.type === 'FileRef' && Boolean(visibleFile(file));
    };
    const relations = new Map(), tasks = new Map(), taskQueue = [];
    const queueTask = (id, depth) => { if (typeof id === 'string' && !tasks.has(id) && !taskQueue.some(item => item.id === id)) taskQueue.push({ id, depth }); };
    const threadRelations = this.repository.queryRelations({ spaceId, ref: reference(thread), includeEnded: true });
    for (const relation of threadRelations) {
      relations.set(relation.id, relation);
      if (relation.predicate === 'task_uses_thread' && relation.subjectRef.type === 'WorkTask') queueTask(relation.subjectRef.id, 0);
    }
    queueTask(thread.primaryTaskId, 0);
    for (const run of detail.runs || []) if (run.taskRef?.type === 'WorkTask') queueTask(run.taskRef.id, 0);
    const taskLimit = 24, runLimit = 200, threadLimit = 48, eventLimit = 1000, messageLimit = 2000;
    let depthLimited = false;
    while (taskQueue.length && tasks.size < taskLimit) {
      const next = taskQueue.shift();
      if (tasks.has(next.id)) continue;
      const task = readable(() => this.read(spaceId, 'WorkTask', next.id));
      if (!task) continue;
      tasks.set(task.id, task);
      for (const relation of this.repository.queryRelations({ spaceId, ref: reference(task), includeEnded: true })) {
        relations.set(relation.id, relation);
        if (relation.predicate === 'task_delegates_task' && relation.subjectRef.id === task.id && relation.objectRef.type === 'WorkTask') {
          if (next.depth < 4) queueTask(relation.objectRef.id, next.depth + 1);
          else depthLimited = true;
        }
      }
    }
    const threads = new Map([[thread.id, thread]]), deniedThreads = new Set();
    const visibleRun = run => {
      if (run.threadId !== thread.id && !(run.taskRef?.type === 'WorkTask' && tasks.has(run.taskRef.id))) return false;
      if (deniedThreads.has(run.threadId)) return false;
      if (!threads.has(run.threadId)) {
        const related = readable(() => this.thread(spaceId, run.threadId));
        if (!related) { deniedThreads.add(run.threadId); return false; }
        threads.set(related.id, related);
      }
      return !run.rootId || Boolean(readable(() => this.root(spaceId, run.rootId)));
    };
    const candidates = this.projectRunOrder(spaceId, this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true }).filter(visibleRun));
    candidates.sort((a, b) => (a.createdRevision || 0) - (b.createdRevision || 0));
    const runs = candidates.slice(-runLimit), runIds = new Set(runs.map(run => run.id));
    const relevantThreads = [...new Set([thread.id, ...runs.map(run => run.threadId)])];
    const messages = [];
    for (const threadId of relevantThreads.slice(0, threadLimit)) {
      const sourceThread = threads.get(threadId);
      if (!sourceThread) continue;
      const visible = readable(() => this.messages(spaceId, sourceThread));
      if (!visible) continue;
      for (const message of visible) if (runIds.has(message.runId) || runIds.has(message.resultRef?.runId)) {
        // Timeline navigation needs stable locators, not a second copy of text.
        messages.push({ id: message.id, threadId, role: message.role, runId: message.runId, ts: message.ts,
          sourceAvailable: message.sourceAvailable, resultAvailable: message.resultAvailable, outputStatus: message.outputStatus,
          ...(message.resultRef && message.resultAvailable !== false ? { resultRef: message.resultRef } : {}) });
      }
    }
    const allEvents = this.repository.listActivities({ spaceId }).filter(event =>
      (event.runRef?.type === 'Run' && runIds.has(event.runRef.id)) ||
      (event.objectRef?.type === 'Run' && runIds.has(event.objectRef.id)) ||
      (event.taskRef?.type === 'WorkTask' && tasks.has(event.taskRef.id)) ||
      (event.objectRef?.type === 'WorkTask' && tasks.has(event.objectRef.id))).filter(visibleEvent);
    // present() rechecks source authority and redacts unavailable snapshot items.
    const contextSnapshots = this.repository.listEntities({ spaceId, type: 'ContextSnapshot' }).filter(snapshot => runIds.has(snapshot.runId));
    const botWaits = [...threads.values()].filter(value => value.continuationIntent).map(value => ({ threadId: value.id,
      reason: value.continuationIntent.reason || null, registeredAt: value.continuationIntent.registeredAt }));
    const visibleRelations = [...relations.values()].filter(relation => [relation.subjectRef, relation.objectRef]
      .every(endpoint => endpoint.type !== 'FileRef' || Boolean(visibleFile(endpoint))));
    const projection = projectSessionExecution({ thread, tasks: [...tasks.values()], runs, activities: allEvents.slice(-eventLimit),
      messages: messages.slice(-messageLimit), relations: visibleRelations, contextSnapshots, botWaits });
    projection.coverage = { ...projection.coverage, totalRuns: candidates.length, shownRuns: runs.length,
      runsTruncated: candidates.length > runs.length, relatedTasksTruncated: taskQueue.length > 0 || depthLimited,
      threadsTruncated: relevantThreads.length > threadLimit, eventsTruncated: allEvents.length > eventLimit,
      messagesTruncated: messages.length > messageLimit, unavailableRelatedItems: unavailableItems };
    return projection;
  }
  label(spaceId, ref) { const entity = this.repository.getEntity({ spaceId, ref }); return entity.name || entity.title || entity.goal || entity.id; }
  projectRunOrder(spaceId, runs) {
    return runs.map(run => ({ ...run, createdRevision: this.repository.getHistory({ spaceId, ref: reference(run) })[0]?.revision }));
  }
  verifyTaskCompletion(spaceId, task, input, taskRuns, pendingGoalLeaseRevision = null) {
    const reject = () => fail('UW_COMPLETION_STALE', '任务或结果已变化，请重新查看当前会话后确认完成');
    if (task.revision !== input.expectedRevision || task.status !== 'awaiting_review' || task.sourceRef ||
        task.asyncTeam || task.asyncParent || task.archivedAt || task.deletedAt) reject();
    const runs = taskRuns ?? this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true }).filter(run =>
      run.taskRef?.type === 'WorkTask' && run.taskRef.id === task.id);
    if (runs.some(run => ['queued', 'running', 'waiting_input', 'needs_review'].includes(run.status) || run.outcomeUnknown)) reject();
    const run = runs.find(value => value.id === input.expectedRunId);
    if (!run || run.status !== 'done' || run.outputMessageId !== input.expectedOutputMessageId || run.outputError ||
        run.error || run.asyncAttempt || run.archivedAt || run.deletedAt || ['missing', 'corrupt'].includes(run.outputStatus) ||
        run.returnStatus === 'blocked_missing_output') reject();
    // First revisions are monotonic repository order; timestamps can tie.
    const firstRevision = value => this.repository.getHistory({ spaceId, ref: reference(value) })[0]?.revision;
    const expectedOrder = firstRevision(run);
    if (!Number.isSafeInteger(expectedOrder) || runs.some(value => value.id !== run.id && firstRevision(value) > expectedOrder)) reject();
    if (task.goalSupervisionRunId) {
      if (task.goalSupervisionRunId !== run.id || run.goalSupervision?.status !== 'awaiting_review' ||
          !run.worktreeLeaseId) reject();
      const lease = this.read(spaceId, 'WorktreeLease', run.worktreeLeaseId);
      if (lease.runId !== run.id || lease.taskId !== task.id ||
          (lease.resolutionReason !== 'accepted:continue_local' &&
            (pendingGoalLeaseRevision !== lease.revision || lease.status !== 'settled')) ||
          !sameProjectGoalEvidence(run.goalSupervision.evidence, readProjectGoalEvidence(lease, run.goalSupervision.check))) reject();
    }
    const thread = this.thread(spaceId, run.threadId);
    if (thread.messageSourceRef?.sourceType !== 'unified-thread' ||
        String(thread.primaryTaskId || thread.taskId || '') !== String(task.id) || thread.kind === 'team-attempt') reject();
    const outputs = this.transcripts.read({ spaceId, threadId: thread.id }).messages.filter(message =>
      message.id === run.outputMessageId && message.runId === run.id && message.role === 'bot' && !message.resultRef);
    if (outputs.length !== 1 || typeof outputs[0].text !== 'string' || !outputs[0].text.trim()) reject();
    const operation = this.repository.getOperation({ spaceId, operationId: run.operationId });
    const receipt = operation?.steps?.find(step => step.status === 'confirmed' && step.receipt?.runId === run.id &&
      step.receipt?.messageId === run.outputMessageId && /^[a-f0-9]{64}$/.test(step.receipt?.outputDigest || ''))?.receipt;
    if (!operation || operation.kind !== 'thread-execution' || operation.intent?.runId !== run.id ||
        operation.status !== 'confirmed' || !receipt || sha(outputs[0].text) !== receipt.outputDigest) reject();
    // No await or external dispatch between these checks and repository CAS.
    return { run, output: outputs[0], outputDigest: receipt.outputDigest };
  }
  async cancelSessionSubagent(input) {
    if (this.closing || this.closed) fail('UW_CLOSING', '工作空间正在停止');
    const { spaceId, scopeRevision } = input || {};
    this.selection(spaceId);
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0) {
      fail('UW_INVALID_SCOPE', '工作空间范围或版本无效');
    }
    if (Object.keys(input).some(k => !['action', 'spaceId', 'scopeRevision', 'operationId', 'threadId', 'sourceId', 'taskId'].includes(k))) {
      fail('UW_INVALID_INPUT', '包含不支持的字段');
    }
    if (typeof input.threadId !== 'string' || !input.threadId || input.threadId.length > 512 || /[\0\r\n]/.test(input.threadId)) {
      fail('UW_INVALID_INPUT', '会话标识无效');
    }
    if (typeof input.taskId !== 'string' || !/^clitask_[0-9a-f]{64}$/.test(input.taskId)) {
      fail('UW_INVALID_INPUT', '子任务标识无效');
    }
    if (input.sourceId !== undefined && (typeof input.sourceId !== 'string' || !input.sourceId || input.sourceId.length > 512 || /[\0\r\n]/.test(input.sourceId))) {
      fail('UW_INVALID_INPUT', '来源标识无效');
    }
    if (spaceId !== 'personal' || !this.codexSubagents || typeof this.codexSubagents.cancel !== 'function') {
      fail('CLI_TASK_NOT_FOUND', '此会话没有可取消的子任务');
    }
    const isCodexNative = Boolean(input.sourceId?.startsWith('codex-source-')) ||
      /^codex-source-[0-9a-f]{32}:thread:[0-9a-f-]{36}$/.test(input.threadId);
    if (isCodexNative) {
      const resolvedSourceId = input.sourceId || input.threadId.slice(0, input.threadId.indexOf(':thread:'));
      if (!resolvedSourceId || !input.threadId.startsWith(resolvedSourceId + ':thread:')) {
        fail('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对子任务的来源会话');
      }
      const proof = await this.codexHistoryService('personal').read({
        spaceId, scopeRevision, sourceId: resolvedSourceId, threadId: input.threadId, action: 'thread', limit: 1,
      });
      if (proof.readOnly !== true || proof.thread?.id !== input.threadId || proof.thread?.sourceId !== resolvedSourceId) {
        fail('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对子任务的来源会话');
      }
      const verified = this.codexSubagents.task(input.threadId, input.taskId);
      if (!verified || verified.id !== input.taskId) {
        fail('CLI_TASK_NOT_FOUND', '此会话没有对应任务。');
      }
    } else {
      const thread = this.thread(spaceId, input.threadId);
      if (input.sourceId !== undefined) {
        const allowedSources = [
          thread.nativeContinuation?.sourceId,
          thread.importedSession?.sourceId,
          thread.id,
        ].filter(Boolean);
        if (!allowedSources.includes(input.sourceId)) {
          fail('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对子任务的来源会话');
        }
      }
      const linkIds = this.repository.listEntities({ spaceId, type: 'NativeSessionLink', includeArchived: true })
        .filter(link => link.threadId === thread.id)
        .flatMap(link => [link.nativeSessionId, link.sourceNativeThreadId])
        .filter(Boolean);
      const queryKeys = [...new Set([
        thread.id,
        thread.nativeContinuation?.sourceThreadId,
        thread.nativeContinuation?.nativeThreadId,
        ...linkIds,
      ].filter(Boolean))];
      const verified = this.codexSubagents.task(queryKeys, input.taskId);
      if (!verified || verified.id !== input.taskId) {
        fail('CLI_TASK_NOT_FOUND', '此会话没有对应任务。');
      }
    }
    return { ok: true, spaceId, scopeRevision, task: this.codexSubagents.cancel(input.taskId) };
  }
  command(input, { desktopSender, senderBotRef, historySource, senderRunId, delegationContext, autoOpenbotMcp = false, worktreeReservation = null, projectTaskRetrySource = null } = {}) {
    const { spaceId, scopeRevision, operationId, action } = input;
    this.selection(spaceId);
    if (['creator', 'createdBy', 'actorRef', 'author'].some(key => Object.hasOwn(input, key))) fail('UW_INVALID_INPUT', '署名只能由宿主记录');
    if (['createThread', 'botStartThread', 'delegateTask', 'continueThread'].includes(action) &&
        ['delegationChain', 'delegationDepth'].some(key => Object.hasOwn(input, key))) {
      fail('UW_INVALID_INPUT', '委派链路只能由宿主记录');
    }
    if (this.closing && action !== 'cancelRun') fail('UW_CLOSING', '工作空间正在停止，请稍后重试');
    if (typeof operationId !== 'string' || operationId.length > 200 || !operationId) fail('UW_INVALID_INPUT', '操作缺少唯一标识');
    const reply = result => { this.changed(spaceId); return { ok: true, spaceId, scopeRevision, ...result }; };
    switch (action) {
      case 'savePreferences': return { ok: true, spaceId, scopeRevision, ...this.transcripts.savePreferences(input) };
      case 'saveDraft': this.thread(spaceId, input.threadId); return { ok: true, spaceId, scopeRevision, ...this.transcripts.saveDraft(input) };
      case 'createProject': {
        const entity = { type: 'Project', id: stableId('project', operationId), name: text(input.name, 160),
          description: String(input.description || '').slice(0, 8192), status: 'active' };
        // Preserve the request digest for creates recorded before logos existed.
        if (input.logo != null) entity.logo = input.logo;
        return reply({ entity: this.put(spaceId, operationId, entity) });
      }
      case 'attachProfileProject': return reply(this.attachProfileProject(input));
      case 'updateProject': case 'updateTask': {
        const type = action === 'updateProject' ? 'Project' : 'WorkTask';
        const current = this.read(spaceId, type, input.id);
        const previous = this.repository.getHistory({ spaceId, ref: { type, id: input.id } }).find(entity => entity.revision === input.expectedRevision);
        if (!previous) fail('REVISION_CONFLICT', '对象版本不可用，请重新读取');
        if (previous.asyncTeam || previous.asyncParent) fail('UW_TEAM_COORDINATOR_REQUIRED', '团队任务仅由受限协作模块修改');
        const keys = type === 'Project' ? ['name', 'description', 'status', 'logo'] : ['goal', 'acceptanceCriteria', 'status', 'primaryProjectId'];
        if (!input.patch || Object.keys(input.patch).some(key => !keys.includes(key))) fail('UW_INVALID_INPUT', '不支持的对象字段');
        const entity = { ...fields(previous), ...input.patch }, commands = [{ kind: 'put', entity, expectedRevision: input.expectedRevision }];
        // The conversation's completion action is tied to the displayed output.
        // A queued Run does not yet bump the task revision, so CAS alone cannot
        // prevent accepting an older result while a newer attempt is queued.
        const completionProof = Object.hasOwn(input, 'expectedRunId') || Object.hasOwn(input, 'expectedOutputMessageId');
        if (type === 'WorkTask' && current.goalSupervisionRunId && input.patch.status === 'completed' && !completionProof) {
          fail('UW_COMPLETION_STALE', '请先在隔离工作树交付卡核对 Goal 验收并确认采纳。');
        }
        if (completionProof) {
          if (type !== 'WorkTask' || input.patch.status !== 'completed' || Object.keys(input.patch).length !== 1 ||
              ![input.expectedRunId, input.expectedOutputMessageId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('\0'))) {
            fail('UW_INVALID_INPUT', '完成确认必须指定原运行和对应输出');
          }
          // Replays still go through repository.apply's exact request digest.
          // Include the proof in that transaction so a reused operation ID
          // cannot silently refer to a different result.
          commands.push({ kind: 'activity', event: { action: 'task_completion_confirmed', objectRef: reference(previous),
            taskRef: reference(previous), runRef: { type: 'Run', id: input.expectedRunId },
            evidence: { kind: 'explicit-owner-task-completion', runId: input.expectedRunId, messageId: input.expectedOutputMessageId } } });
          if (!this.repository.getOperation({ spaceId, operationId })?.results) this.verifyTaskCompletion(spaceId, current, input);
        }
        if (type === 'WorkTask' && Object.hasOwn(input.patch, 'primaryProjectId') && previous.primaryProjectId !== input.patch.primaryProjectId) {
          const historical = this.repository.queryRelations({ spaceId, ref: reference(previous), predicate: 'task_in_project', includeEnded: true })
            .map(relation => this.repository.getHistory({ spaceId, ref: reference(relation) }).filter(version => version.revision <= input.expectedRevision).at(-1)).filter(relation => relation && !relation.endedAt);
          for (const relation of historical) {
            commands.push({ kind: 'endRelation', ref: reference(relation), expectedRevision: relation.revision, evidence: { kind: 'explicit-owner-action', operationId } });
          }
          if (input.patch.primaryProjectId) commands.push(this.relationCommand(reference(previous), 'task_in_project', { type: 'Project', id: input.patch.primaryProjectId }, operationId));
        }
        const applied = this.write(spaceId, operationId, commands);
        const written = applied.results[0].entity;
        // Completion confirmation commits first; automatic sealing is a
        // separate, non-blocking evidence record and never changes task status.
        if (!applied.replayed && type === 'WorkTask' && input.patch.status === 'completed') {
          this.trySealTaskReceipt(spaceId, written.id, 'task_completed');
          if (completionProof && typeof this.onTaskReflection === 'function') {
            try {
              const run = this.read(spaceId, 'Run', input.expectedRunId);
              this.notifyTaskReflection(spaceId, run.threadId, run.id, operationId);
            } catch (_) { /* The user's completion confirmation remains committed. */ }
          }
        }
        return reply({ entity: written });
      }
      case 'sealTaskReceipt': {
        if (typeof input.taskId !== 'string' || !input.taskId || input.taskId.length > 200) fail('UW_INVALID_INPUT', '缺少任务标识');
        if (typeof input.expectedEvidenceSetDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedEvidenceSetDigest)) {
          fail('UW_INVALID_INPUT', '封存前必须提供当前证据集摘要');
        }
        const trigger = input.trigger === undefined ? 'owner_requested' : input.trigger;
        if (trigger !== 'owner_requested') fail('UW_INVALID_INPUT', '显式封存只能使用 owner_requested');
        return reply(this.sealTaskReceipt({ spaceId, taskId: input.taskId, trigger,
          expectedEvidenceSetDigest: input.expectedEvidenceSetDigest,
          expectedTaskRevision: input.expectedTaskRevision, operationId }));
      }
      case 'createTask': {
        this.botId(spaceId, input.ownerBotRef);
        const entity = { type: 'WorkTask', id: stableId('task', operationId), goal: text(input.goal), acceptanceCriteria: String(input.acceptanceCriteria || '').slice(0, 8192),
          ownerBotRef: input.ownerBotRef, primaryProjectId: input.primaryProjectId || null, status: 'ready',
          ...this.creationFields(spaceId, operationId, stableId('task', operationId)) };
        const commands = [{ kind: 'put', entity, expectedRevision: 0 }];
        if (entity.primaryProjectId) commands.push(this.relationCommand(reference(entity), 'task_in_project', { type: 'Project', id: entity.primaryProjectId }, operationId));
        return reply({ entity: this.write(spaceId, operationId, commands).results[0].entity });
      }
      case 'createThread': {
        const id = stableId('thread', operationId);
        const projectId = input.primaryProjectId || null;
        const choiceId = input.executionChoice || 'default';
        if (input.openbotMcpEnabled !== undefined && typeof input.openbotMcpEnabled !== 'boolean') {
          fail('UW_INVALID_INPUT', 'openbot-mcp 开关必须是布尔值');
        }
        const creationRequest = { projectId, choiceId, rootId: input.rootId || null, taskId: input.taskId || null, title: input.title || '新会话',
          participatingBotRef: input.participatingBotRef || null,
          ...(input.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: input.openbotMcpEnabled } : {}),
          ...(input.requireNativeSource === true ? { requireNativeSource: true } : {}),
          ...(historySource ? { historySource: clone(historySource) } : {}) };
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior?.results) {
          const saved = prior.results.map(result => result.entity).find(entity => entity?.type === 'Thread' && entity.id === id);
          if (saved?.creationRequest) {
            if (sha(saved.creationRequest) !== sha(creationRequest)) fail('OPERATION_CONFLICT', '该操作标识对应另一请求');
            return reply({ entity: saved, duplicate: true });
          }
        }
        if (projectId && input.botRef) fail('UW_INVALID_INPUT', '工程执行配置不能同时指定 BOT');
        if (input.participatingBotRef) {
          // 执行器身份只允许出现在 botRef，不得充当参与 BOT，防止下游误读归属。
          if (/^threadexec_[a-f0-9]{40}$/.test(String(input.participatingBotRef.id || ''))) fail('UW_INVALID_BOT', '参与 BOT 不能是会话执行器身份');
          this.botId(spaceId, input.participatingBotRef);
        }
        if (!projectId && (input.executionChoice || input.rootId)) fail('UW_PROJECT_REQUIRED', '请选择关联工程');
        let binding = null, botRef = input.botRef, activeRoots = [];
        if (projectId) {
          if (typeof this.bindThreadExecution !== 'function') fail('UW_EXECUTION_UNAVAILABLE', '会话执行配置不可用');
          const allRoots = this.projectRoots(spaceId, projectId);
          activeRoots = this.activeProjectRoots(spaceId, projectId);
          if (input.rootId && !allRoots.includes(input.rootId)) fail('UW_ROOT_PROJECT_MISMATCH', '执行目录不属于关联工程');
          if (activeRoots.length > 1 && !input.rootId) fail('UW_SELECT_ROOT', '此项目有多个目录，请选择目录');
          if (input.rootId) this.root(spaceId, input.rootId);
          binding = this.bindThreadExecution({ spaceId, executionChoice: choiceId, threadId: id });
          if (!binding || typeof binding !== 'object' || Array.isArray(binding) || Buffer.byteLength(JSON.stringify(binding)) > 8192) fail('UW_EXECUTION_UNAVAILABLE', '无效的会话执行配置');
          binding = clone(binding);
          botRef = { type: 'BotInstanceRef', id: stableId('threadexec', spaceId, id) };
        } else this.botId(spaceId, botRef);
        if (input.taskId) {
          const task = this.read(spaceId, 'WorkTask', input.taskId);
          if (projectId && task.primaryProjectId !== projectId) fail('UW_TASK_PROJECT_MISMATCH', '任务不属于关联工程');
        }
        const effectiveRootId = projectId ? (input.rootId || activeRoots[0] || null) : null;
        const effectiveCwd = effectiveRootId ? this.resolveRootCanonicalCwd(spaceId, effectiveRootId) : null;
        let delegationChain;
        let parentThreadRef;
        if (delegationContext?.chain) {
          const adapterId = binding?.executorId?.startsWith('agent:')
            ? binding.executorId.slice(6)
            : (binding?.choice || binding?.executorId || null);
          const readOnlyApiSession = isReadOnlyApiBinding(binding);
          delegationChain = [...assertCanDelegate({
            chain: delegationContext.chain,
            targetNode: {
              kind: 'session',
              id,
              ...(adapterId ? { adapterId } : {}),
              ...(effectiveRootId ? { rootId: effectiveRootId } : {}),
              ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
              ...(readOnlyApiSession ? { readOnlyApiSession: true } : {}),
            },
            maxDepth: MAX_DELEGATION_DEPTH,
          })];
          if (delegationContext.parentThreadRef) parentThreadRef = clone(delegationContext.parentThreadRef);
          else if (delegationContext.parentThreadId) parentThreadRef = { kind: 'thread', id: delegationContext.parentThreadId, spaceId };
        }
        const entity = { type: 'Thread', id, kind: 'task', title: text(input.title || '新会话', 160), botRef,
          ...this.creationFields(spaceId, operationId, id),
          ...(projectId ? { primaryProjectId: projectId, rootId: effectiveRootId, executionBinding: binding, creationRequest } : {}),
          ...(input.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: input.openbotMcpEnabled } : {}),
          ...(delegationChain ? { delegationChain } : {}),
          ...(parentThreadRef ? { parentThreadRef } : {}),
          primaryTaskId: input.taskId || null, continuedFromThreadId: input.continuedFromThreadId || null,
          participatingBotRef: input.participatingBotRef || null,
          messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: id } };
        if (input.openbotMcpEnabled === true) {
          const execBot = binding && typeof this.resolveThreadExecution === 'function'
            ? { ...clone(this.resolveThreadExecution({ spaceId, binding: clone(binding), thread: clone(entity) })), id: 'thread_exec_' + id }
            : this.bot(spaceId, botRef);
          const descriptor = this.describeExecution({ spaceId, bot: execBot, thread: entity });
          this.assertAgentMcpSupported({ spaceId, thread: entity, bot: execBot, descriptor });
        }
        const commands = [];
        if (binding) commands.push({ kind: 'put', entity: { ...botRef, botId: 'thread_exec_' + id, instanceId: 'thread_exec_' + id,
          executionThreadId: id, name: binding.label || '会话执行器', identityStatus: 'resolved' }, expectedRevision: 0 });
        commands.push({ kind: 'put', entity, expectedRevision: 0 });
        if (input.taskId) commands.push(this.relationCommand({ type: 'WorkTask', id: input.taskId }, 'task_uses_thread', reference(entity), operationId));
        if (input.participatingBotRef) commands.push(this.relationCommand(input.participatingBotRef, 'bot_participates_thread', reference(entity), operationId + ':bot'));
        return reply({ entity: this.write(spaceId, operationId, commands).results[binding ? 1 : 0].entity });
      }
      case 'botStartThread': {
        // M1 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：对齐上游 start_task——BOT 自己发起任务会话，
        // participatingBotRef=发起 BOT，工程/目录归属复用三联系，幂等按操作标识。
        const id = stableId('thread', operationId);
        const projectId = input.primaryProjectId || null;
        const starterRef = input.botRef;
        if (!projectId) fail('UW_PROJECT_REQUIRED', '请选择关联工程');
        if (!starterRef || starterRef.type !== 'BotInstanceRef') fail('UW_INVALID_BOT', '请选择明确的 BOT 实例');
        if (/^threadexec_[a-f0-9]{40}$/.test(String(starterRef.id || ''))) fail('UW_INVALID_BOT', '发起 BOT 不能是会话执行器身份');
        if (input.openbotMcpEnabled !== undefined && typeof input.openbotMcpEnabled !== 'boolean') {
          fail('UW_INVALID_INPUT', 'openbot-mcp 开关必须是布尔值');
        }
        const creationRequest = { projectId, botRefId: String(starterRef.id), rootId: input.rootId || null,
          taskId: input.taskId || null, title: input.title || 'BOT 任务会话',
          ...(input.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: input.openbotMcpEnabled } : {}),
          ...(input.executionChoice !== undefined ? { executionChoice: input.executionChoice } : {}) };
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior?.results) {
          const saved = prior.results.map(result => result.entity).find(entity => entity?.type === 'Thread' && entity.id === id);
          if (saved?.creationRequest) {
            if (sha(saved.creationRequest) !== sha(creationRequest)) fail('OPERATION_CONFLICT', '该操作标识对应另一请求');
            return reply({ entity: saved, duplicate: true });
          }
        }
        this.botId(spaceId, starterRef);
        const openThreads = this.repository.listEntities({ spaceId, type: 'Thread' })
          .filter(thread => thread.participatingBotRef && String(thread.participatingBotRef.id) === String(starterRef.id) && !thread.archivedAt && !thread.deletedAt);
        if (openThreads.length >= BOT_OPEN_THREAD_LIMIT) fail('UW_BOT_THREAD_LIMIT', `每个 BOT 最多同时保持 ${BOT_OPEN_THREAD_LIMIT} 条未归档任务会话`);
        const project = this.read(spaceId, 'Project', projectId);
        if (project.archivedAt || project.deletedAt) fail('UW_PROJECT_REVOKED', '关联工程已归档或不可用');
        const allRoots = this.projectRoots(spaceId, projectId);
        const activeRoots = this.activeProjectRoots(spaceId, projectId);
        if (input.rootId && !allRoots.includes(input.rootId)) fail('UW_ROOT_PROJECT_MISMATCH', '执行目录不属于关联工程');
        if (activeRoots.length > 1 && !input.rootId) fail('UW_SELECT_ROOT', '此项目有多个目录，请选择目录');
        if (input.rootId) this.root(spaceId, input.rootId);
        if (input.taskId) {
          const task = this.read(spaceId, 'WorkTask', input.taskId);
          if (task.primaryProjectId !== projectId) fail('UW_TASK_PROJECT_MISMATCH', '任务不属于关联工程');
        }
        if (typeof this.bindThreadExecution !== 'function') fail('UW_EXECUTION_UNAVAILABLE', '会话执行配置不可用');
        let binding = this.bindThreadExecution({ spaceId, executionChoice: input.executionChoice || 'default', threadId: id });
        if (!binding || typeof binding !== 'object' || Array.isArray(binding) || Buffer.byteLength(JSON.stringify(binding)) > 8192) fail('UW_EXECUTION_UNAVAILABLE', '无效的会话执行配置');
        binding = clone(binding);
        const effectiveRootId = input.rootId || activeRoots[0] || null;
        const effectiveCwd = effectiveRootId ? this.resolveRootCanonicalCwd(spaceId, effectiveRootId) : null;
        let delegationChain;
        let parentThreadRef;
        if (delegationContext?.chain) {
          const adapterId = binding?.executorId?.startsWith('agent:')
            ? binding.executorId.slice(6)
            : (binding?.choice || binding?.executorId || null);
          const readOnlyApiSession = isReadOnlyApiBinding(binding);
          delegationChain = [...assertCanDelegate({
            chain: delegationContext.chain,
            targetNode: {
              kind: 'session',
              id,
              ...(adapterId ? { adapterId } : {}),
              ...(effectiveRootId ? { rootId: effectiveRootId } : {}),
              ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
              ...(readOnlyApiSession ? { readOnlyApiSession: true } : {}),
            },
            maxDepth: MAX_DELEGATION_DEPTH,
          })];
          if (delegationContext.parentThreadRef) parentThreadRef = clone(delegationContext.parentThreadRef);
          else if (delegationContext.parentThreadId) parentThreadRef = { kind: 'thread', id: delegationContext.parentThreadId, spaceId };
        }
        const botRef = { type: 'BotInstanceRef', id: stableId('threadexec', spaceId, id) };
        const entity = { type: 'Thread', id, kind: 'task', origin: 'bot', title: text(input.title || 'BOT 任务会话', 160), botRef,
          ...this.creationFields(spaceId, operationId, id),
          primaryProjectId: projectId, rootId: effectiveRootId, executionBinding: binding, creationRequest,
          ...(input.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: input.openbotMcpEnabled } : {}),
          ...(delegationChain ? { delegationChain } : {}),
          ...(parentThreadRef ? { parentThreadRef } : {}),
          primaryTaskId: input.taskId || null, continuedFromThreadId: null, participatingBotRef: starterRef,
          messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: id } };
        if (input.openbotMcpEnabled === true) {
          const execBot = typeof this.resolveThreadExecution === 'function'
            ? { ...clone(this.resolveThreadExecution({ spaceId, binding: clone(binding), thread: clone(entity) })), id: 'thread_exec_' + id }
            : this.bot(spaceId, starterRef);
          const descriptor = this.describeExecution({ spaceId, bot: execBot, thread: entity });
          this.assertAgentMcpSupported({ spaceId, thread: entity, bot: execBot, descriptor });
        }
        const commands = [
          { kind: 'put', entity: { ...botRef, botId: 'thread_exec_' + id, instanceId: 'thread_exec_' + id, executionThreadId: id, name: binding.label || '会话执行器', identityStatus: 'resolved' }, expectedRevision: 0 },
          { kind: 'put', entity, expectedRevision: 0 },
          { kind: 'activity', event: { action: 'thread_started_by_bot', objectRef: reference(entity), evidence: { kind: 'bot-agent-action', operationId, botRef: starterRef, primaryProjectId: projectId } } }
        ];
        if (input.taskId) commands.push(this.relationCommand({ type: 'WorkTask', id: input.taskId }, 'task_uses_thread', reference(entity), operationId));
        commands.push(this.relationCommand(starterRef, 'bot_participates_thread', reference(entity), operationId + ':bot'));
        return reply({ entity: this.write(spaceId, operationId, commands).results[1].entity });
      }
      case 'scheduleThreadContinuation': {
        // M2：登记续办意图——本会话下一次运行结算时自动派发下一轮（事件驱动，无计时器）。
        const thread = this.thread(spaceId, input.threadId);
        this._assertCommandControlEpoch(spaceId, thread, input);
        this.handoffs.assertThreadExecutable(spaceId, thread);
        const intent = { text: text(input.text || '继续未完成的任务', 32000), reason: String(input.reason || 'manual').slice(0, 120),
          sourceOperationId: operationId,
          // scopeRevision 缺失时存 null（store 的 canonical 校验拒绝 undefined 字段；
          // 唤醒时 intent.scopeRevision ?? scopeRevision 会回退到结算时的值）。
          scopeRevision: scopeRevision ?? null, registeredAt: new Date().toISOString() };
        return reply({ entity: this.put(spaceId, operationId, { ...fields(thread), continuationIntent: intent }, thread) });
      }
      case 'proposeBotMemory': {
        // M8 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：分域记忆审查（对齐上游 memory-hold/memory-review）——
        // BOT 提议的记忆先挂起，仅审查确认后才可进入上下文；宿主经 getBot 合并已批准条目。
        const botRef = input.botRef;
        if (!botRef || botRef.type !== 'BotInstanceRef') fail('UW_INVALID_BOT', '请选择明确的 BOT 实例');
        if (/^threadexec_[a-f0-9]{40}$/.test(String(botRef.id || ''))) fail('UW_INVALID_BOT', '记忆提案不能绑定会话执行器身份');
        this.botId(spaceId, botRef);
        const id = stableId('memory', operationId);
        // M14：重试返回第一次创建的提案（对齐上游幂等语义“重试返回首次结果”）；
        // proposedAt 时间戳不参与重放判定。
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior?.results) {
          const saved = prior.results.map(result => result.entity).find(entity => entity?.type === 'MemoryProposal' && entity.id === id);
          if (saved) return reply({ entity: saved, duplicate: true });
        }
        const entity = { type: 'MemoryProposal', id, botRef, text: text(input.text, 8192),
          status: 'held', origin: String(input.origin || 'bot').slice(0, 120), proposedAt: new Date().toISOString(),
          ...this.creationFields(spaceId, operationId, id) };
        return reply({ entity: this.put(spaceId, operationId, entity) });
      }
      case 'reviewBotMemory': {
        const proposal = this.read(spaceId, 'MemoryProposal', input.id);
        if (proposal.status !== 'held') fail('UW_INVALID_INPUT', '仅挂起状态的提案可审查');
        if (!['approve', 'reject'].includes(input.decision)) fail('UW_INVALID_INPUT', '审查决定必须是 approve 或 reject');
        const entity = { ...fields(proposal), status: input.decision === 'approve' ? 'approved' : 'rejected',
          reviewedAt: new Date().toISOString(), reviewEvidence: { kind: 'explicit-owner-action', operationId, decision: input.decision } };
        const saved = this.put(spaceId, operationId, entity, proposal);
        if (input.decision === 'approve') {
          // M13 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：批准的记忆通知进入该 BOT 参与的会话
          // （对齐上游 memory-changes-message）；单条通知失败不阻断审查。
          const notified = [];
          for (const relation of this.repository.queryRelations({ spaceId, ref: proposal.botRef, predicate: 'bot_participates_thread' }).slice(0, 10)) {
            try {
              const thread = this.thread(spaceId, relation.objectRef.id);
              this.transcripts.append({ spaceId, threadId: thread.id, operationId: operationId + ':notify:' + thread.id,
                messages: [{ id: stableId('message', operationId, thread.id), role: 'user', kind: 'memory-change', ts: Date.now(), runId: null,
                  text: '[记忆更新] 已批准新记忆：' + String(proposal.text).slice(0, 200) }] });
              notified.push(thread.id);
            } catch (_) { /* 单条通知失败不阻断审查 */ }
          }
          return reply({ entity: saved, notifiedThreads: notified });
        }
        return reply({ entity: saved });
      }
      case 'sendBotMessage': {
        // M10 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：跨 BOT 消息（对齐上游 send_message/expectsReply）。
        const fromRef = input.fromBotRef, toRef = input.toBotRef;
        for (const ref of [fromRef, toRef]) {
          if (!ref || ref.type !== 'BotInstanceRef') fail('UW_INVALID_BOT', '发件与收件 BOT 都必须是明确实例');
          if (/^threadexec_[a-f0-9]{40}$/.test(String(ref.id || ''))) fail('UW_INVALID_BOT', '会话执行器身份不能充当消息方');
        }
        this.botId(spaceId, fromRef); this.botId(spaceId, toRef);
        const body = text(input.text, 32000);
        const expectsReply = input.expectsReply === true;
        const id = stableId('botmessage', operationId);
        let sourceContext;
        if (senderRunId) {
          const senderRun = this.active.get(senderRunId);
          if (!senderRun || senderRun.spaceId !== spaceId) fail('UW_TOOL_RUN_INACTIVE', '发件运行已结束');
          const sourceThread = this.thread(spaceId, senderRun.threadId);
          if ((sourceThread.participatingBotRef || sourceThread.botRef).id !== fromRef.id) fail('UW_INVALID_BOT', '发件 BOT 与实际来源不一致');
          const run = this.read(spaceId, 'Run', senderRunId);
          sourceContext = { sourceThreadId: sourceThread.id, runId: run.id,
            ...(run.hostId ? { sourceHostId: run.hostId } : {}),
            ...(run.projectRef?.id ? { projectId: run.projectRef.id } : {}),
            ...(run.taskRef?.id ? { taskId: run.taskRef.id } : {}) };
        }
        const entity = { type: 'BotMessage', id, fromBotRef: fromRef, toBotRef: toRef, text: body,
          ...(sourceContext ? { sourceContext } : {}),
          expectsReply, replyToMessageId: input.replyToMessageId ? String(input.replyToMessageId).slice(0, 200) : null,
          status: 'delivered', sentAt: new Date().toISOString(), ...this.creationFields(spaceId, operationId, id) };
        const commands = [
          { kind: 'put', entity, expectedRevision: 0 },
          { kind: 'activity', event: { action: 'bot_message_sent', objectRef: reference(entity),
            evidence: { kind: 'bot-agent-action', operationId, fromBotRef: fromRef, toBotRef: toRef, expectsReply } } }
        ];
        let deliveredThread = null;
        if (input.threadId) {
          const thread = this.thread(spaceId, input.threadId);
          const ownerRef = thread.participatingBotRef || (/^threadexec_[a-f0-9]{40}$/.test(String(thread.botRef && thread.botRef.id || '')) ? null : thread.botRef);
          if (ownerRef && String(ownerRef.id) !== String(toRef.id)) fail('UW_INVALID_INPUT', '目标会话不属于收件 BOT');
          // 投递：消息进入收件会话转录（带发件方标识），下一次运行即进入其上下文。
          const senderBot = this.selection(spaceId).bots.find(bot => this.botReference(spaceId, bot.id).id === fromRef.id);
          this.transcripts.append({ spaceId, threadId: thread.id, operationId: operationId + ':deliver',
            messages: [{ id: stableId('message', id), role: 'user', kind: 'bot-message', ts: Date.now(), runId: null,
              text: '[来自 BOT ' + (senderBot ? senderBot.name : '未知') + '] ' + body,
              ...(sourceContext ? { botMessageSource: sourceContext } : {}) }] });
          deliveredThread = thread.id;
          if (expectsReply) {
            // 期望回复：登记续办意图——收件会话当前运行结算后自动唤醒回复（M2 联动）。
            const intent = { text: '回复来自其他 BOT 的消息：' + body.slice(0, 160), reason: 'bot-message', sourceOperationId: operationId, scopeRevision, registeredAt: new Date().toISOString() };
            commands.push({ kind: 'put', entity: { ...fields(thread), continuationIntent: intent }, expectedRevision: thread.revision });
          }
        }
        return reply({ entity: this.write(spaceId, operationId, commands).results[0].entity, threadId: deliveredThread });
      }
      case 'updateThreadExecutions': {
        // M11 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：BOT 调优其他 BOT 的执行配置
        // （对齐上游 update_agents：逐项校验、部分失败容忍、结果点名；人设不可批量改）。
        if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) fail('UW_INVALID_INPUT', '执行调优条目必须是 1-50 项');
        if (typeof this.bindThreadExecution !== 'function') fail('UW_EXECUTION_UNAVAILABLE', '会话执行配置不可用');
        const results = [], commands = [];
        for (const item of input.items) {
          try {
            if (!item || typeof item !== 'object' || Array.isArray(item) ||
                Object.keys(item).some(key => !['threadId', 'executionChoice', 'model'].includes(key)) ||
                typeof item.threadId !== 'string' || !item.threadId ||
                (Object.hasOwn(item, 'executionChoice') && (typeof item.executionChoice !== 'string' || !item.executionChoice)) ||
                (Object.hasOwn(item, 'model') && typeof item.model !== 'string') ||
                (item.executionChoice === undefined && item.model === undefined)) fail('UW_INVALID_INPUT', '无效的会话调优参数');
            const thread = this.thread(spaceId, String(item.threadId || ''));
            if (this.threadRuns.has(spaceId + ':' + thread.id)) fail('UW_THREAD_BUSY', '会话正在执行，待其结束后再调优');
            if (!thread.executionBinding || thread.botRef?.id !== stableId('threadexec', spaceId, thread.id))
              fail('EXECUTOR_FIXED_BINDING', '已有 BOT 的执行配置由原设置入口管理');
            const candidate = this.bindThreadExecution({ spaceId, executionChoice: item.executionChoice, model: item.model,
              fixedBinding: clone(thread.executionBinding), threadId: thread.id });
            const binding = tunedThreadBinding(thread.executionBinding, candidate);
            if (Buffer.byteLength(JSON.stringify(binding)) > 8192) fail('UW_EXECUTION_UNAVAILABLE', '无效的执行配置');
            // 对齐上游 pendingRuntime 语义：executionBinding 是冻结不变量，调优写入
            // pendingExecutionBinding，下一次执行解析时生效（不破坏 store 的不可变规则）。
            commands.push({ kind: 'put', entity: { ...fields(thread), pendingExecutionBinding: clone(binding),
              bindingChangedAt: new Date().toISOString(), bindingChangeEvidence: { kind: 'bot-agent-action', operationId } }, expectedRevision: thread.revision });
            results.push({ threadId: thread.id, ok: true, label: binding.label || null });
          } catch (error) {
            results.push({ threadId: String(item?.threadId || ''), ok: false, error: { code: error.code || 'UW_EXECUTION_UPDATE_FAILED', message: String(error.message).slice(0, 300) } });
          }
        }
        if (commands.length) this.write(spaceId, operationId, commands);
        return reply({ results });
      }
      case 'switchThreadExecution':
      case 'setThreadExecution':
      case 'updateThreadExecution': {
        return reply(this.switchProjectThreadExecution({
          spaceId,
          operationId,
          threadId: input.threadId,
          executionChoice: input.executionChoice
        }));
      }
      case 'distillLivingBrief':
      case 'generateLivingBrief':
      case 'distillProjectLivingBrief':
      case 'projectLivingBrief': {
        return this.distillProjectLivingBriefAction({
          spaceId,
          scopeRevision,
          operationId,
          projectId: input.projectId,
          trigger: input.trigger || 'on-demand'
        }).then(res => reply(res));
      }
      case 'saveLivingBrief':
      case 'updateLivingBrief':
      case 'putLivingBrief':
      case 'saveProjectLivingBrief': {
        const content = input.markdown ?? input.content ?? input.text;
        return this.saveProjectLivingBrief({
          spaceId,
          scopeRevision,
          operationId,
          projectId: input.projectId,
          content,
          expectedRevision: input.expectedRevision,
          editedByUser: true,
          trigger: 'manual'
        }).then(res => reply(res));
      }
      case 'listBotWaits': {
        // M12 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：跨 BOT 等待列表（对齐上游 list_waits）。
        const waits = this.repository.listEntities({ spaceId, type: 'Thread' })
          .filter(thread => thread.continuationIntent)
          .map(thread => ({ threadId: thread.id, title: thread.title,
            ownerBotRef: thread.participatingBotRef || thread.botRef,
            reason: thread.continuationIntent.reason || null,
            registeredAt: thread.continuationIntent.registeredAt, text: thread.continuationIntent.text }));
        return reply({ waits });
      }
      case 'closeBotWait': {
        // M12：关闭（消费）等待而不派发（对齐上游 close_wait；用户或收件方可取消）。
        const thread = this.thread(spaceId, input.threadId);
        if (!thread.continuationIntent) fail('UW_INVALID_INPUT', '此会话没有登记中的等待');
        return reply({ entity: this.put(spaceId, operationId, { ...fields(thread), continuationIntent: null }, thread) });
      }
      case 'relate': return reply({ entity: this.relate(input) });
      case 'endRelation': {
        let relation = this.read(spaceId, 'Relation', input.relationId);
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior) {
          const saved = prior.results?.[0]?.entity;
          if (saved?.type !== 'Relation' || saved.id !== input.relationId || !saved.endedAt) fail('OPERATION_CONFLICT', '操作标识已用于另一请求');
          relation = this.repository.getHistory({ spaceId, ref: reference(relation) }).filter(version => version.revision < saved.revision).at(-1);
        }
        return reply(this.repository.endRelation({ spaceId, operationId, actorRef: actor, ref: reference(relation), expectedRevision: relation.revision, evidence: { kind: 'explicit-owner-action', operationId } }));
      }
      case 'archive': {
        let entity = this.repository.getEntity({ spaceId, ref: input.ref });
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior) {
          const saved = prior.results?.[0]?.entity;
          if (saved?.type !== input.ref.type || saved.id !== input.ref.id || !saved.archivedAt) fail('OPERATION_CONFLICT', '操作标识已用于另一请求');
          entity = this.repository.getHistory({ spaceId, ref: reference(entity) }).filter(version => version.revision < saved.revision).at(-1);
        }
        return reply(this.repository.archiveEntity({ spaceId, operationId, actorRef: actor, ref: reference(entity), expectedRevision: entity.revision }));
      }
      case 'revokeRoot': {
        const invalidate = rootId => {
          // Tell visible previews/searches to drop revoked data immediately;
          // worker cleanup is asynchronous and emits no indexing event here.
          this.changed(spaceId, 'files', { fileEvent: { type: 'revoked', rootId, changed: true } });
          this.files.invalidateRoot({ spaceId, rootId }).catch(() => {});
        };
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior) {
          const entity = prior.results?.[0]?.entity;
          if (entity?.type !== 'RootBinding' || entity.id !== input.rootId || !entity.revokedAt) fail('OPERATION_CONFLICT', '撤销标识已用于另一请求');
          invalidate(entity.id);
          return reply({ entity, duplicate: true });
        }
        const root = this.read(spaceId, 'RootBinding', input.rootId);
        const entity = this.put(spaceId, operationId, { ...fields(root), revokedAt: new Date().toISOString() }, root);
        invalidate(root.id);
        return reply({ entity });
      }
      case 'sendThread': case 'startTask': {
        // The wire request never supplies an author. Only the desktop IPC host
        // or an active executor tool can attach one.
        if (action === 'sendThread' && desktopSender) {
          const account = desktopSender.account;
          input = { ...input, [THREAD_INPUT_AUTHOR]: {
            kind: 'human',
            accountId: typeof account?.id === 'string' ? account.id.slice(0, 200) : null,
            name: String(account?.displayName || account?.login || '').slice(0, 256)
          } };
        } else if (action === 'sendThread' && senderBotRef) {
          this.botId(spaceId, senderBotRef);
          input = { ...input, [THREAD_INPUT_AUTHOR]: { kind: 'bot', botRef: clone(senderBotRef) } };
        }
        if (worktreeReservation) {
          input = { ...input, [WORKTREE_RESERVATION]: worktreeReservation };
        }
        if (projectTaskRetrySource) input = { ...input, [PROJECT_TASK_RETRY_SOURCE]: projectTaskRetrySource };
        return this.botService ? this.admitBotServiceStart(input) : this.start(input);
      }
      case 'resolveUnknownRun': {
        const invalid = message => fail('UW_INVALID_INPUT', message);
        if (typeof input.runId !== 'string' || !input.runId || input.runId.length > 200 || input.runId.includes('\0')) invalid('缺少要确认的执行标识');
        if (typeof input.threadId !== 'string' || !input.threadId || input.threadId.length > 200 || input.threadId.includes('\0')) invalid('缺少执行所属的会话标识');
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior) {
          const saved = prior.results?.find(result => result.entity?.type === 'Run' && result.entity.id === input.runId)?.entity;
          if (!saved || saved.threadId !== input.threadId || saved.resolution !== 'user-confirmed-unknown') {
            fail('OPERATION_CONFLICT', '该操作标识已用于另一项执行确认');
          }
          return reply({ entity: saved, duplicate: true });
        }
        const run = this.read(spaceId, 'Run', input.runId);
        const thread = this.thread(spaceId, input.threadId);
        if (run.threadId !== thread.id) fail('UW_RUN_THREAD_MISMATCH', '执行不属于指定会话，未确认结果');
        if (!unresolvedRun(run)) fail('UW_RUN_NOT_UNKNOWN', '该执行结果已确认，无需再次确认');
        const endedAt = new Date().toISOString();
        const resolved = {
          ...fields(run), status: 'failed', outcomeUnknown: false,
          resolution: 'user-confirmed-unknown', resolvedAt: endedAt, endedAt
        };
        const execution = run.operationId ? this.repository.getOperation({ spaceId, operationId: run.operationId }) : null;
        const externalOperations = execution?.kind === 'thread-execution' && !['confirmed', 'failed'].includes(execution.status) ? [{
          operationId: run.operationId,
          action: 'step',
          stepId: 'unknown-resolved-v1',
          status: 'failed',
          receipt: { runId: run.id, threadId: thread.id, resolution: 'user-confirmed-unknown',
            resolvedByOperationId: operationId, automaticReplayAllowed: false }
        }] : [];
        const applied = this.repository.apply({
          spaceId, operationId, actorRef: actor,
          commands: [
            { kind: 'put', entity: resolved, expectedRevision: run.revision },
            { kind: 'activity', event: {
              action: 'run_outcome_unknown_resolved',
              objectRef: reference(run),
              runRef: reference(run),
              ...(run.taskRef ? { taskRef: run.taskRef } : {}),
              evidence: { kind: 'explicit-owner-action', operationId, runId: run.id, threadId: thread.id,
                previousStatus: run.status, resolution: 'user-confirmed-unknown', automaticReplayAllowed: false }
            } }
          ],
          externalOperations
        });
        return reply({ entity: applied.results[0].entity });
      }
      case 'cancelRun': {
        if (typeof input.runId !== 'string' || !input.runId || input.runId.length > 200 || input.runId.includes('\0')) {
          fail('UW_INVALID_INPUT', '缺少要停止的执行标识');
        }
        return reply({ runId: this.cancelRunBeforeAbort(input).runId });
      }
      case 'cancelSessionSubagent': return this.cancelSessionSubagent(input);
      case 'setThreadMcpEnabled': {
        if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0) {
          fail('UW_INVALID_SCOPE', '工作空间范围或版本无效');
        }
        if (Object.keys(input).some(k => !['action', 'spaceId', 'scopeRevision', 'operationId', 'threadId', 'enabled', 'expectedControlEpoch', 'controlEpoch'].includes(k))) {
          fail('UW_INVALID_INPUT', '包含不支持的字段');
        }
        if (typeof input.threadId !== 'string' || !input.threadId || input.threadId.length > 200 || input.threadId.includes('\0')) {
          fail('UW_INVALID_INPUT', '会话标识无效');
        }
        if (typeof input.enabled !== 'boolean') {
          fail('UW_INVALID_INPUT', 'openbot-mcp 开关必须是布尔值');
        }
        const opMeta = { schema: 'openbot.thread-mcp-toggle/1', threadId: input.threadId, enabled: input.enabled };
        const thread = this.thread(spaceId, input.threadId);
        this._assertCommandControlEpoch(spaceId, thread, input);
        this.handoffs.assertThreadExecutable(spaceId, thread);
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior) {
          if (sha(prior.operationMetadata || null) !== sha(opMeta)) fail('OPERATION_CONFLICT', '该操作标识对应另一请求');
          const savedThread = prior.results?.[0]?.entity;
          return reply({ thread: savedThread, entity: savedThread, duplicate: true });
        }
        if (this.threadRuns.has(spaceId + ':' + thread.id)) {
          fail('UW_THREAD_BUSY', '会话正在执行，请等待结束后再切换 openbot-mcp');
        }
        if (input.enabled === true) {
          const { bot, descriptor } = this.threadExecution(spaceId, thread);
          this.assertAgentMcpSupported({ spaceId, thread, bot, descriptor });
        }
        const updated = this.write(
          spaceId,
          operationId,
          [{ kind: 'put', entity: { ...fields(thread), openbotMcpEnabled: input.enabled }, expectedRevision: thread.revision }],
          opMeta
        ).results[0].entity;
        return reply({ thread: updated, entity: updated });
      }
      case 'delegateTask': return this.delegate(input, { delegationContext, autoOpenbotMcp });
      case 'continueThread': return this.continueThread(input);
      case 'attachArtifact': return this.attachArtifact(input);
      case 'repairReturn': {
        const prior = this.repository.getOperation({ spaceId, operationId });
        if (prior) {
          const entity = prior.results?.[0]?.entity;
          if (entity?.type !== 'Run' || entity.id !== input.runId || entity.returnStatus !== 'returned') fail('OPERATION_CONFLICT', '修复标识已用于另一请求');
          return reply({ entity, duplicate: true });
        }
        const run = this.read(spaceId, 'Run', input.runId), thread = this.thread(spaceId, run.threadId);
        if (run.status !== 'done' || !run.outputMessageId || !run.taskRef) fail('UW_RESULT_NOT_CONFIRMED', '此执行没有可回传的已确认结果');
        const output = this.transcripts.read({ spaceId, threadId: thread.id }).messages.find(message => message.id === run.outputMessageId && message.runId === run.id && message.role === 'bot' && !message.resultRef);
        if (!output) fail('UW_OUTPUT_MISSING', '已完成执行的输出正文缺失，请从归档恢复后再修复回传');
        const execution = this.repository.getOperation({ spaceId, operationId: run.operationId });
        const receipt = execution?.steps?.find(step => step.status === 'confirmed' && step.receipt?.runId === run.id)?.receipt;
        if (receipt?.outputDigest && receipt.outputDigest !== sha(output.text)) fail('UW_OUTPUT_CORRUPT', '输出正文与执行回执不一致，未回传');
        const task = this.read(spaceId, 'WorkTask', run.taskRef.id);
        const returned = this.returnDelegatedResult({ spaceId, threadId: thread.id, runId: run.id, operationId: run.operationId, thread, task }, run.outputMessageId);
        if (!returned) fail('UW_NOT_DELEGATED', '这不是委派任务');
        const current = this.read(spaceId, 'Run', run.id);
        return reply({ entity: this.put(spaceId, operationId, { ...fields(current), ...returned, returnStatus: 'returned', returnError: null }, current) });
      }
      case 'getThreadHealth': return this.getThreadHealth(input);
      case 'bumpControlEpoch': return this.bumpControlEpoch(input);
      case 'prepareHandoff': return this.prepareHandoff(input);
      case 'advanceHandoffDraft': return this.advanceHandoffDraft(input);
      case 'commitHandoff': return this.commitHandoff(input);
      case 'cancelHandoff': return this.cancelHandoff(input);
      case 'recoverHandoff': return this.recoverHandoff(input);
      case 'requestSidecarAdvice': return this.requestSidecarAdvice(input);
      default: fail('UW_UNKNOWN_ACTION', '不支持的工作空间操作');
    }
  }
  validDelegationReturnThread(spaceId, thread, parent) {
    if (!thread || thread.primaryTaskId !== parent.id || thread.messageSourceRef?.sourceType !== 'unified-thread') return false;
    if (thread.primaryProjectId && thread.primaryProjectId !== parent.primaryProjectId) return false;
    if (thread.botRef.id === parent.ownerBotRef?.id) return true;
    // Engineering sessions use a fixed synthetic execution identity. An
    // explicit return may target one only when it is bound to this exact task
    // in this project. It does not become the task owner or Bot assignee.
    return Boolean(parent.primaryProjectId && thread.primaryProjectId === parent.primaryProjectId && thread.executionBinding &&
      /^threadexec_[a-f0-9]{40}$/.test(thread.botRef.id) &&
      this.repository.queryRelations({ spaceId, ref: reference(parent), predicate: 'task_uses_thread' })
        .some(link => link.subjectRef.id === parent.id && link.objectRef.id === thread.id));
  }
  profileDelegationHistory(spaceId, { botRef, projectId, rootId, historyThreadId }) {
    const unavailable = () => fail('UW_PROFILE_SESSION_UNAVAILABLE', '请选择负责 BOT 已关联到此工程目录的历史节选');
    if (spaceId !== 'personal' || typeof historyThreadId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(historyThreadId)) unavailable();
    const relations = this.repository.queryRelations({ spaceId, ref: botRef });
    const projectRelations = this.profileProjectRelations(relations);
    const linked = relations.some(relation => !relation.endedAt && relation.predicate === 'bot_participates_thread' &&
      relation.objectRef.id === historyThreadId && relation.evidence?.kind === 'profile-project-association' &&
      relation.evidence.projectId === projectId && relation.evidence.rootId === rootId &&
      this.profileSessionRelation(spaceId, relation, projectRelations));
    if (!linked) unavailable();
    const thread = this.thread(spaceId, historyThreadId);
    const messageId = thread.historyHandoff?.sourceSnapshotRef?.messageId;
    if (!thread.creationRequest?.historySource || !messageId) unavailable();
    return { type: 'Thread', id: historyThreadId, messageIds: [messageId] };
  }
  delegate(input, { delegationContext = null, autoOpenbotMcp = false } = {}) {
    const { spaceId, operationId } = input;
    const parent = this.read(spaceId, 'WorkTask', input.taskId);
    if (parent.asyncTeam || parent.asyncParent) fail('UW_TEAM_COORDINATOR_REQUIRED', '团队任务仅由受限协作模块委派');
    if (input.openbotMcpEnabled !== undefined && typeof input.openbotMcpEnabled !== 'boolean') {
      fail('UW_INVALID_INPUT', 'openbot-mcp 开关必须是布尔值');
    }
    const direct = input.executionChoice !== undefined;
    const fromProfileHistory = input.historyThreadId !== undefined;
    if (fromProfileHistory && !direct) fail('UW_INVALID_DELEGATION_EXECUTOR', '历史节选须提交给当前任务已选定的执行器');
    const assigneeBotRef = direct ? parent.ownerBotRef : input.assigneeBotRef;
    if (direct && (typeof input.executionChoice !== 'string' || !input.executionChoice || input.executionChoice.length > 512 ||
        !parent.primaryProjectId || typeof input.rootId !== 'string' || !input.rootId ||
        (input.assigneeBotRef && input.assigneeBotRef.id !== assigneeBotRef?.id))) {
      fail('UW_INVALID_DELEGATION_EXECUTOR', '工程子任务必须在当前 BOT 下选择明确的执行器和授权目录');
    }
    this.botId(spaceId, assigneeBotRef);
    const requestDigest = sha([input.taskId, assigneeBotRef, input.goal, input.contextRefs || [], input.returnThreadId || null,
      ...(direct ? [input.executionChoice, input.rootId] : []), ...(fromProfileHistory ? [input.historyThreadId] : []),
      ...(input.openbotMcpEnabled !== undefined ? [input.openbotMcpEnabled] : [])]);
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      const child = prior.results?.[0]?.entity, thread = prior.results?.[direct ? 2 : 1]?.entity;
      if (!child || child.delegationRequestDigest !== requestDigest || !thread) fail('OPERATION_CONFLICT', '委派标识已用于另一请求');
      return { ok: true, spaceId, scopeRevision: input.scopeRevision, entity: child, thread, returnThreadId: child.returnThreadId, duplicate: true };
    }
    let returnThread;
    if (input.returnThreadId) {
      returnThread = this.thread(spaceId, input.returnThreadId);
      if (!this.validDelegationReturnThread(spaceId, returnThread, parent)) fail('UW_INVALID_RETURN_THREAD', '结果必须返回此任务的有效会话');
    } else {
      returnThread = this.repository.listEntities({ spaceId, type: 'Thread' }).find(thread => thread.primaryTaskId === parent.id && thread.botRef.id === parent.ownerBotRef.id && thread.messageSourceRef.sourceType === 'unified-thread');
    }
    const newReturnThread = !returnThread;
    if (!returnThread) {
      const id = stableId('thread', operationId + ':owner');
      returnThread = { type: 'Thread', id, kind: 'task', title: parent.goal.slice(0, 160), botRef: parent.ownerBotRef, primaryTaskId: parent.id,
        ...this.creationFields(spaceId, operationId, id),
        messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: id } };
    }
    const threadId = stableId('thread', operationId + ':thread');
    let executorRef = assigneeBotRef, binding;
    if (direct) {
      if (!this.projectRoots(spaceId, parent.primaryProjectId).includes(input.rootId)) fail('UW_ROOT_PROJECT_MISMATCH', '执行目录不属于关联工程');
      this.root(spaceId, input.rootId);
      if (typeof this.bindThreadExecution !== 'function') fail('UW_EXECUTION_UNAVAILABLE', '会话执行配置不可用');
      binding = this.bindThreadExecution({ spaceId, executionChoice: input.executionChoice, threadId });
      if (!binding || typeof binding !== 'object' || Array.isArray(binding) || Buffer.byteLength(JSON.stringify(binding)) > 8192) fail('UW_EXECUTION_UNAVAILABLE', '无效的会话执行配置');
      executorRef = { type: 'BotInstanceRef', id: stableId('threadexec', spaceId, threadId) };
    }
    const parentThread = delegationContext?.parentThreadId
      ? this.repository.listEntities({ spaceId, type: 'Thread', includeArchived: true }).find(t => t.id === delegationContext.parentThreadId) || null
      : (returnThread?.delegationChain ? returnThread : null);
    let baseChain = null;
    if (Array.isArray(delegationContext?.chain) && delegationContext.chain.length) {
      baseChain = normalizeDelegationChain(delegationContext.chain);
    } else if (Array.isArray(parentThread?.delegationChain) && parentThread.delegationChain.length) {
      baseChain = this.activeDelegationChain(spaceId, parentThread, { rootId: parentThread.rootId || null });
    } else if (Array.isArray(parent?.delegationChain) && parent.delegationChain.length) {
      baseChain = normalizeDelegationChain(parent.delegationChain);
    }
    const directAdapterId = direct
      ? (binding?.executorId?.startsWith('agent:') ? binding.executorId.slice(6) : (binding?.choice || binding?.executorId || null))
      : null;
    const directReadOnlyApi = direct && isReadOnlyApiBinding(binding);
    const directCwd = direct ? this.resolveRootCanonicalCwd(spaceId, input.rootId) : null;
    const targetNode = direct
      ? normalizeDelegationNode({
          kind: 'session',
          id: threadId,
          ...(directAdapterId ? { adapterId: directAdapterId } : {}),
          rootId: input.rootId,
          ...(directCwd ? { cwd: directCwd } : {}),
          ...(directReadOnlyApi ? { readOnlyApiSession: true } : {}),
        })
      : normalizeDelegationNode({ kind: 'bot', id: this.botId(spaceId, assigneeBotRef) });
    let childChain;
    if (baseChain !== null) {
      // Note: if local_agent_run already validated and appended targetNode into
      // delegationContext.chain (tail already equals targetNode), avoid double-counting!
      const tail = baseChain[baseChain.length - 1];
      if (tail && tail.kind === targetNode.kind && tail.id === targetNode.id) {
        childChain = [...baseChain];
      } else {
        childChain = [...assertCanDelegate({ chain: baseChain, targetNode, maxDepth: MAX_DELEGATION_DEPTH })];
      }
    } else {
      const ownerNode = parent.ownerBotRef
        ? normalizeDelegationNode({ kind: 'bot', id: this.botId(spaceId, parent.ownerBotRef) })
        : null;
      childChain = ownerNode ? [ownerNode, targetNode] : [targetNode];
    }
    const parentThreadRef = delegationContext?.parentThreadRef
      ? clone(delegationContext.parentThreadRef)
      : delegationContext?.parentThreadId
        ? { kind: 'thread', id: delegationContext.parentThreadId, spaceId }
        : (parent.ownerBotRef ? { kind: 'bot', id: this.botId(spaceId, parent.ownerBotRef) } : null);
    let context = this.contextRefs(input.contextRefs || []);
    if (fromProfileHistory) {
      const source = this.profileDelegationHistory(spaceId, {
        botRef: assigneeBotRef, projectId: parent.primaryProjectId, rootId: input.rootId, historyThreadId: input.historyThreadId
      });
      context = this.contextRefs([...context, source]);
    }
    const childEntity = { type: 'WorkTask', id: stableId('task', operationId), goal: text(input.goal), acceptanceCriteria: parent.acceptanceCriteria || '',
      ...this.creationFields(spaceId, operationId, stableId('task', operationId)),
      ownerBotRef: assigneeBotRef, parentWorkTaskId: parent.id, primaryProjectId: parent.primaryProjectId, status: 'ready', delegationRequestDigest: requestDigest, returnThreadId: returnThread.id,
      delegationChain: childChain,
      delegationContextRefs: context, ...(fromProfileHistory ? { delegationHistoryThreadId: input.historyThreadId } : {}) };
    const threadEntity = { type: 'Thread', id: threadId, kind: 'task', title: childEntity.goal.slice(0, 160),
      ...this.creationFields(spaceId, operationId, threadId),
      botRef: executorRef, primaryTaskId: childEntity.id,
      delegationChain: childChain,
      ...(parentThreadRef ? { parentThreadRef } : {}),
      ...(input.openbotMcpEnabled !== undefined ? { openbotMcpEnabled: input.openbotMcpEnabled } : {}),
      ...(direct ? { primaryProjectId: parent.primaryProjectId, rootId: input.rootId, executionBinding: clone(binding),
        participatingBotRef: assigneeBotRef, directDelegation: true } : {}),
      messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: threadId } };
    if (input.openbotMcpEnabled === true) {
      const execBot = direct && typeof this.resolveThreadExecution === 'function'
        ? { ...clone(this.resolveThreadExecution({ spaceId, binding: clone(binding), thread: clone(threadEntity) })), id: 'thread_exec_' + threadId }
        : this.bot(spaceId, assigneeBotRef);
      const descriptor = this.describeExecution({ spaceId, bot: execBot, thread: threadEntity });
      this.assertAgentMcpSupported({ spaceId, thread: threadEntity, bot: execBot, descriptor });
    } else if (input.openbotMcpEnabled === undefined && autoOpenbotMcp) {
      let supported = false;
      try {
        const execBot = direct && typeof this.resolveThreadExecution === 'function'
          ? { ...clone(this.resolveThreadExecution({ spaceId, binding: clone(binding), thread: clone(threadEntity) })), id: 'thread_exec_' + threadId }
          : this.bot(spaceId, assigneeBotRef);
        const descriptor = this.describeExecution({ spaceId, bot: execBot, thread: threadEntity });
        supported = this.isAgentMcpSupported({ spaceId, thread: threadEntity, bot: execBot, descriptor });
      } catch (_) {
        supported = false;
      }
      threadEntity.openbotMcpEnabled = supported;
    }
    const commands = [{ kind: 'put', entity: childEntity, expectedRevision: 0 }];
    if (direct) commands.push({ kind: 'put', entity: { ...executorRef, botId: 'thread_exec_' + threadId,
      instanceId: 'thread_exec_' + threadId, executionThreadId: threadId, name: binding.label || '会话执行器',
      identityStatus: 'resolved' }, expectedRevision: 0 });
    commands.push({ kind: 'put', entity: threadEntity, expectedRevision: 0 },
      this.relationCommand(reference(parent), 'task_delegates_task', reference(childEntity), operationId),
      this.relationCommand(reference(childEntity), 'task_uses_thread', reference(threadEntity), operationId),
      { kind: 'activity', event: { action: 'delegated', objectRef: reference(childEntity), taskRef: reference(parent), evidence: { kind: 'explicit-owner-action', operationId, delegatorBotRef: parent.ownerBotRef, assigneeBotRef, ...(direct ? { executionChoice: input.executionChoice } : {}) } } });
    if (direct) commands.push(this.relationCommand(assigneeBotRef, 'bot_participates_thread', reference(threadEntity), operationId + ':bot'));
    if (newReturnThread) commands.push({ kind: 'put', entity: returnThread, expectedRevision: 0 }, this.relationCommand(reference(parent), 'task_uses_thread', reference(returnThread), operationId + ':owner'));
    if (parent.primaryProjectId) commands.push(this.relationCommand(reference(childEntity), 'task_in_project', { type: 'Project', id: parent.primaryProjectId }, operationId));
    const result = this.write(spaceId, operationId, commands), child = result.results[0].entity, thread = result.results[direct ? 2 : 1].entity;
    this.changed(spaceId);
    return { ok: true, spaceId, scopeRevision: input.scopeRevision, entity: child, thread, returnThreadId: returnThread.id };
  }

  contextRefs(references) {
    if (!Array.isArray(references) || references.length > 30 || references.some(source => !source || !['Thread', 'FileRef'].includes(source.type))) fail('UW_INVALID_CONTEXT', '请选择最多 30 个明确的消息或文件引用');
    return clone(references);
  }
  async fileParticipation(input) {
    const { spaceId, scopeRevision, rootId, fileId, expectedRevision } = input || {};
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0 || expectedRevision == null) fail('UW_INVALID_INPUT', '请选择当前文件版本');
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    const initialRoot = this.root(spaceId, rootId), key = JSON.stringify([spaceId, rootId, fileId]);
    const verify = result => {
      const root = this.root(spaceId, rootId);
      if (root.revision !== initialRoot.revision) fail('UW_ROOT_CHANGED', '目录授权在读取期间变化，请重新选择');
      if (result.revision !== expectedRevision) fail('FILE_REVISION_CHANGED', '文件版本已变化，请重新读取');
      const proof = this.verifiedFileProof(root, result);
      this.fileProofs.set(key, proof);
      return proof;
    };
    const location = await this.files.resolve({ spaceId, scopeRevision, rootId, fileId });
    const proof = verify(location);
    // Recheck across the asynchronous worker boundary before collecting any
    // metadata. This is a projection: never materialize a missing FileRef.
    const finalLocation = await this.files.resolve({ spaceId, scopeRevision, rootId, fileId });
    const finalProof = verify(finalLocation);
    if (proof.filesystemIdentity !== finalProof.filesystemIdentity || proof.filesystemSignature !== finalProof.filesystemSignature) fail('UW_FILE_REPLACED', '文件在读取期间变化');
    this.selection(spaceId);
    const unavailable = error => ['NOT_FOUND', 'SCOPE_DENIED', 'UW_BOT_REVOKED'].includes(error.code);
    const visible = (type, id) => {
      try { const entity = this.read(spaceId, type, id); return entity.deletedAt ? null : entity; }
      catch (error) { if (unavailable(error)) return null; throw error; }
    };
    const file = visible('FileRef', fileId), byRun = new Map(), confirmations = new Map(), submitted = new Set();
    if (file && file.rootId !== rootId) fail('UW_FILE_REPLACED', '文件身份与目录不一致');
    const safeModel = model => model ? {
      requested: typeof model.requested === 'string' ? model.requested : null,
      resolved: typeof model.resolved === 'string' ? model.resolved : null,
      reported: typeof model.reported === 'string' ? model.reported : null,
      providerId: typeof model.providerId === 'string' ? model.providerId : null,
      adapterId: typeof model.adapterId === 'string' ? model.adapterId : null,
      observedAt: typeof model.observedAt === 'string' ? model.observedAt : null,
      evidence: { kind: typeof model.evidence?.kind === 'string' ? model.evidence.kind : 'unavailable' }
    } : null;
    const runRecord = (runId, action, occurredAt, sourceRevision, evidenceKind, rank) => {
      const run = visible('Run', runId);
      if (!run || run.taskRef && !visible('WorkTask', run.taskRef.id)) return;
      let actorRef = null, actorName = null, actorKind = 'unknown';
      if (run.executorBotRef) {
        const bot = visible('BotInstanceRef', run.executorBotRef.id);
        if (!bot) return;
        const botId = this.botId(spaceId, run.executorBotRef), selected = this.selection(spaceId);
        const instance = selected.snapshot.instances?.find(value => value.spaceId === spaceId && value.botId === botId);
        // A replaced scoped instance is not the historic executor even when
        // the host reuses its BOT ID. Never attribute that history to it.
        if (spaceId !== 'personal' && (!instance || bot.instanceId !== instance.instanceId ||
            run.sessionIdentity?.botInstanceId && run.sessionIdentity.botInstanceId !== instance.instanceId)) return;
        actorRef = reference(bot); actorName = bot.name || botId; actorKind = 'bot';
      }
      const previous = byRun.get(runId);
      if (previous && previous.rank >= rank) return;
      byRun.set(runId, { rank, run, record: {
        id: stableId('fileparticipation', spaceId, rootId, fileId, runId), actorRef, actorKind, actorName, action,
        occurredAt, runRef: reference(run), taskRef: run.taskRef ? clone(run.taskRef) : null,
        threadRef: run.threadId ? { type: 'Thread', id: String(run.threadId) } : null,
        adapterId: run.adapterId, modelEvidence: safeModel(run.modelEvidence), sourceRevision: sourceRevision ?? null, evidenceKind
      } });
    };
    if (file) {
      for (const snapshot of this.repository.listEntities({ spaceId, type: 'ContextSnapshot', includeArchived: true })) {
        const item = snapshot.items.find(item => !item.redacted && item.inclusion === 'submitted' &&
          item.sourceRef?.sourceType === 'file' && item.sourceRef.storeId === rootId && item.sourceRef.nativeId === fileId);
        if (!item) continue;
        submitted.add(snapshot.runId);
        runRecord(snapshot.runId, 'context_submitted', snapshot.createdAt, item.sourceRevision, 'submitted_context_snapshot', 1);
      }
      for (const relation of this.repository.queryRelations({ spaceId, ref: reference(file), includeEnded: true })) {
        const evidence = relation.evidence || {};
        if (['run_reads_file', 'run_modifies_file'].includes(relation.predicate) && relation.objectRef.id === fileId &&
            (evidence.kind === 'tool_receipt' && typeof evidence.eventId === 'string' && evidence.eventId.trim() ||
             evidence.kind === 'execution_receipt' && typeof evidence.receiptId === 'string' && evidence.receiptId.trim())) {
          if (evidence.runId && evidence.runId !== relation.subjectRef.id || evidence.rootId && evidence.rootId !== rootId ||
              evidence.fileId && evidence.fileId !== fileId || evidence.spaceId && evidence.spaceId !== spaceId ||
              evidence.sourceRef && !this.authorize({ spaceId, sourceRef: evidence.sourceRef })) continue;
          runRecord(relation.subjectRef.id, relation.predicate === 'run_modifies_file' ? 'file_modified' : 'file_read', relation.validFrom || relation.createdAt,
            evidence.sourceRevision ?? evidence.observedRevision, evidence.kind, relation.predicate === 'run_modifies_file' ? 3 : 2);
        } else if (relation.predicate === 'file_produced_by_task' && relation.subjectRef.id === fileId &&
            evidence.kind === 'manual_attestation' && evidence.attribution === 'owner-confirmed-deliverable; actual-file-writer-not-inferred' &&
            relation.actorRef?.sourceType === actor.sourceType && relation.actorRef.storeId === actor.storeId && relation.actorRef.nativeId === actor.nativeId) {
          if (evidence.runId && !visible('Run', evidence.runId)) continue;
          const dedupe = evidence.operationId || relation.id;
          confirmations.set(dedupe, { id: stableId('fileparticipation', spaceId, rootId, fileId, 'confirmation', dedupe),
            actorRef: clone(actor), actorKind: 'human', actorName: 'Human', action: 'deliverable_confirmed',
            occurredAt: relation.validFrom || relation.createdAt, runRef: evidence.runId ? { type: 'Run', id: evidence.runId } : null,
            taskRef: clone(relation.objectRef),
            threadRef: evidence.runId && visible('Run', evidence.runId)?.threadId
              ? { type: 'Thread', id: String(visible('Run', evidence.runId).threadId) } : null,
            adapterId: null, modelEvidence: null,
            sourceRevision: evidence.observedRevision ?? null, evidenceKind: 'manual_attestation' });
        }
      }
    }
    const workingRuns = new Set();
    for (const [runId, { run, record }] of byRun) {
      const runtime = this.active.get(runId);
      if (record.actorKind === 'bot' && submitted.has(runId) && run.status === 'running' && runtime?.sent === true &&
          !runtime.controller.signal.aborted && runtime.spaceId === spaceId && runtime.threadId === run.threadId &&
          runtime.thread.botRef.id === record.actorRef.id && runtime.identity.identitySha256 === run.sessionIdentity?.identitySha256) workingRuns.add(runId);
    }
    const all = [...byRun.values()].map(value => value.record).concat([...confirmations.values()]);
    const latest = (a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id);
    // Keep a long-running submitted context visible even when newer historical
    // confirmations fill the response. The selected records remain time-ordered.
    all.sort((a, b) => Number(workingRuns.has(b.runRef?.id)) - Number(workingRuns.has(a.runRef?.id)) || latest(a, b));
    const records = all.slice(0, 100).sort(latest), participants = new Map();
    // Counts/statuses describe only returned records. Older participants are
    // deliberately not implied when this bounded projection is truncated.
    for (const record of records) {
      if (record.actorKind !== 'bot') continue;
      const botId = this.botId(spaceId, record.actorRef), working = workingRuns.has(record.runRef.id);
      let participant = participants.get(record.actorRef.id);
      if (!participant) {
        participant = { key: record.actorRef.id, kind: 'bot', actorRef: clone(record.actorRef), name: record.actorName, botId,
          status: 'history', adapterIds: [], recordCount: 0, lastAt: record.occurredAt };
        participants.set(record.actorRef.id, participant);
      }
      if (working) participant.status = 'working_with_context';
      if (!participant.adapterIds.includes(record.adapterId)) participant.adapterIds.push(record.adapterId);
      participant.recordCount++;
    }
    this.selection(spaceId); verify(finalLocation);
    return { ok: true, spaceId, scopeRevision, rootId, fileId, revision: finalLocation.revision, observedAt: Date.now(),
      participants: [...participants.values()], records, truncated: all.length > records.length, totalRecords: all.length };
  }
  async worktreeChanges(input) {
    if (this.closing || this.closed) fail('UW_CLOSING', '工作空间正在停止');
    if (!input || typeof input !== 'object' || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
      fail('UW_INVALID_INPUT', '工作树变更查询参数无效');
    }
    const allowedKeys = ['spaceId', 'scopeRevision', 'rootId', 'maxEntries'];
    if (Object.keys(input).some(key => !allowedKeys.includes(key))) {
      fail('UW_INVALID_INPUT', '工作树变更查询包含无效字段');
    }
    const { spaceId, scopeRevision, rootId, maxEntries } = input;
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0) {
      fail('UW_INVALID_SCOPE', '工作空间范围或版本无效');
    }
    if (typeof rootId !== 'string' || !rootId.length || rootId.length > 240 || /[\0\r\n]/.test(rootId)) {
      fail('UW_INVALID_INPUT', '无效目录标识');
    }
    if (maxEntries !== undefined && (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 2000)) {
      fail('UW_INVALID_INPUT', '变更列表上限无效');
    }
    const initialRoot = this.root(spaceId, rootId);
    let real;
    try {
      real = fs.realpathSync(initialRoot.canonicalPath);
    } catch (error) {
      fail(error?.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE', '无法访问授权工作目录');
    }
    if (real !== initialRoot.canonicalPath) {
      fail('UW_ROOT_REPLACED', '目录身份已变化，请重新绑定新目录');
    }
    let result;
    try {
      result = await this.files.worktreeChanges(input);
    } catch (error) {
      if (['SCOPE_CHANGED', 'ROOT_PATH_CHANGED'].includes(error?.code)) {
        this.root(spaceId, rootId);
        fail('UW_ROOT_CHANGED', '目录授权在读取期间变化，请重新选择');
      }
      throw error;
    }
    const currentRoot = this.root(spaceId, rootId);
    if (currentRoot.revision !== initialRoot.revision ||
        currentRoot.locatorRevision !== initialRoot.locatorRevision ||
        currentRoot.canonicalPath !== initialRoot.canonicalPath ||
        currentRoot.filesystemIdentity !== initialRoot.filesystemIdentity) {
      fail('UW_ROOT_CHANGED', '目录授权在读取期间变化，请重新选择');
    }
    return result;
  }
  async attachArtifact(input) {
    const { spaceId, scopeRevision, operationId, taskId, rootId, fileId, revision, runId = null } = input;
    const task = this.read(spaceId, 'WorkTask', taskId), root = this.root(spaceId, rootId);
    if (runId) {
      const run = this.read(spaceId, 'Run', runId);
      if (run.taskRef?.id !== taskId || run.rootId !== rootId || run.status !== 'done') fail('UW_ARTIFACT_RUN_MISMATCH', '所选执行不属于此任务和目录，或尚未完成');
    }
    const requestDigest = sha([taskId, rootId, fileId, revision, runId]);
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      const relation = prior.results?.find(result => result.entity?.type === 'Relation')?.entity;
      if (relation?.evidence?.requestDigest !== requestDigest) fail('OPERATION_CONFLICT', '操作标识已用于另一交付引用');
      return { ok: true, duplicate: true, spaceId, scopeRevision, entity: prior.results[0].entity, relation };
    }
    const preview = await this.files.preview({ spaceId, scopeRevision, rootId, fileId, expectedRevision: revision, line: 1 });
    const currentRoot = this.root(spaceId, rootId);
    if (root.revision !== currentRoot.revision) fail('UW_ROOT_CHANGED', '目录在读取期间变化，请重新选择');
    const proof = this.verifiedFileProof(currentRoot, preview);
    this.fileProofs.set(JSON.stringify([spaceId, rootId, fileId]), proof);
    this.read(spaceId, 'WorkTask', taskId);
    const file = { type: 'FileRef', id: fileId, rootId, relativePath: preview.relativePath, fileRevision: preview.revision,
      digest: preview.digest || sha(preview.text), locatorEvidence: { kind: 'file-service-identity' } };
    const evidence = { kind: 'manual_attestation', operationId, requestDigest, observedRevision: preview.revision,
      observedDigest: file.digest, attribution: 'owner-confirmed-deliverable; actual-file-writer-not-inferred', runId };
    const result = this.write(spaceId, operationId, [
      { kind: 'put', entity: file, sourceRef: { sourceType: 'file', storeId: rootId, nativeId: fileId }, sourceRevision: preview.revision },
      { kind: 'relate', relation: { id: stableId('relation', operationId, fileId, taskId), subjectRef: reference(file), predicate: 'file_produced_by_task', objectRef: reference(task), evidence } },
      { kind: 'activity', event: { action: 'deliverable_confirmed', objectRef: reference(task), taskRef: reference(task),
        ...(runId ? { runRef: { type: 'Run', id: runId } } : {}), evidence: { ...evidence, fileRef: reference(file) } } }
    ]);
    this.changed(spaceId);
    return { ok: true, spaceId, scopeRevision, entity: result.results[0].entity, relation: result.results[1].entity };
  }
  _assertCommandControlEpoch(spaceId, thread, input) {
    if (!input || typeof input !== 'object') return;
    const hasExpected = Object.hasOwn(input, 'expectedControlEpoch') && input.expectedControlEpoch !== undefined && input.expectedControlEpoch !== null;
    const hasRaw = Object.hasOwn(input, 'controlEpoch') && input.controlEpoch !== undefined && input.controlEpoch !== null;
    if (!hasExpected && !hasRaw) return;
    if (hasExpected && hasRaw && input.expectedControlEpoch !== input.controlEpoch) {
      fail('UW_INVALID_INPUT', '控制代次参数不一致');
    }
    const supplied = hasExpected ? input.expectedControlEpoch : input.controlEpoch;
    this.handoffs.assertControlEpoch({ spaceId, threadId: thread.id, expectedEpoch: supplied });
  }
  _recordTurnCompaction(spaceId, threadId, operationId, contextCompaction) {
    try {
      const currentThread = this.thread(spaceId, threadId);
      const nextCount = (Number.isSafeInteger(currentThread.compactionCount) ? currentThread.compactionCount : 0) + 1;
      this.put(spaceId, operationId + ':compact-state', {
        ...fields(currentThread),
        contextCompaction,
        compactionCount: nextCount,
      }, currentThread);
    } catch (_) { /* 压缩记录失败不阻断本轮执行 */ }
  }
  recordCompaction(input) { return this.handoffs.recordCompaction(input); }
  getThreadHealth(input) { return this.handoffs.getThreadHealth(input); }
  assertControlEpoch(input) { return this.handoffs.assertControlEpoch(input); }
  bumpControlEpoch(input) { return this.handoffs.bumpControlEpoch(input); }
  prepareHandoff(input) { return this.handoffs.prepareHandoff(input); }
  advanceHandoffDraft(input) { return this.handoffs.advanceDraft(input); }
  advanceDraft(input) { return this.handoffs.advanceDraft(input); }
  commitHandoff(input) { return this.handoffs.commitHandoff(input); }
  cancelHandoff(input) { return this.handoffs.cancelHandoff(input); }
  recoverHandoff(input) { return this.handoffs.recoverHandoff(input); }
  requestSidecarAdvice(input) { return this.handoffs.requestSidecarAdvice(input); }
  continueThread(input) {
    const { spaceId, operationId, scopeRevision } = input;
    const prior = this.thread(spaceId, input.threadId);
    this._assertCommandControlEpoch(spaceId, prior, input);
    this.handoffs.assertThreadExecutable(spaceId, prior);
    this.botId(spaceId, input.botRef);
    const contextRefs = this.contextRefs(input.contextRefs || []);
    const id = stableId('thread', operationId);
    const entity = { type: 'Thread', id, kind: 'task', title: text(input.title || prior.title, 160), botRef: input.botRef,
      ...this.creationFields(spaceId, operationId, id),
      ...(prior.primaryProjectId ? { primaryProjectId: prior.primaryProjectId, rootId: prior.rootId || null } : {}),
      ...(prior.delegationChain ? { delegationChain: clone(prior.delegationChain) } : {}),
      ...(prior.parentThreadRef ? { parentThreadRef: clone(prior.parentThreadRef) } : {}),
      primaryTaskId: prior.primaryTaskId || null, continuedFromThreadId: prior.id, handoffContextRefs: contextRefs,
      participatingBotRef: prior.participatingBotRef || null,
      messageSourceRef: { sourceType: 'unified-thread', storeId: spaceId, nativeId: id } };
    const commands = [{ kind: 'put', entity, expectedRevision: 0 }, { kind: 'activity', event: { action: 'thread_continued', objectRef: reference(entity),
      evidence: { kind: 'explicit-owner-action', operationId, continuedFromThreadId: prior.id, fromBotRef: prior.botRef, toBotRef: input.botRef, contextRefs } } }];
    if (entity.primaryTaskId) commands.push(this.relationCommand({ type: 'WorkTask', id: entity.primaryTaskId }, 'task_uses_thread', reference(entity), operationId));
    if (entity.participatingBotRef) commands.push(this.relationCommand(entity.participatingBotRef, 'bot_participates_thread', reference(entity), operationId + ':bot'));
    const result = this.write(spaceId, operationId, commands); this.changed(spaceId);
    return { ok: true, spaceId, scopeRevision, entity: result.results[0].entity };
  }
  returnDelegatedResult(runtime, messageId) {
    const task = runtime.task;
    if (!task?.parentWorkTaskId || !task.returnThreadId) return null;
    const owner = this.thread(runtime.spaceId, task.returnThreadId);
    const parent = this.read(runtime.spaceId, 'WorkTask', task.parentWorkTaskId);
    if (!this.validDelegationReturnThread(runtime.spaceId, owner, parent)) fail('UW_INVALID_RETURN_THREAD', '委派回传目标已变化');
    const receipt = { threadId: runtime.threadId, messageId, runId: runtime.runId, taskId: task.id, executorBotRef: runtime.thread.botRef };
    const pointerId = stableId('message', runtime.runId, 'return');
    // Store a source reference, not a second copy of the subordinate's body.
    // Every read rechecks access to that original thread and message.
    this.transcripts.append({ spaceId: runtime.spaceId, threadId: owner.id, operationId: runtime.operationId + ':return-message',
      messages: [{ id: pointerId, role: 'system', text: '委派任务返回 · ' + task.id, ts: this.read(runtime.spaceId, 'Run', runtime.runId).endedAt ? Date.parse(this.read(runtime.spaceId, 'Run', runtime.runId).endedAt) : Date.now(), resultRef: receipt }] });
    this.repository.appendActivity({ spaceId: runtime.spaceId, operationId: runtime.operationId + ':return-activity', actorRef: runtime.thread.botRef,
      event: { action: 'delegation_result_returned', objectRef: reference(parent), taskRef: reference(task), runRef: { type: 'Run', id: runtime.runId },
        evidence: { kind: 'completed-run-output', ...receipt, returnThreadId: owner.id, returnMessageId: pointerId } } });
    return { returnThreadId: owner.id, returnMessageId: pointerId };
  }

  prepareStartCommand(input) {
    const { spaceId, scopeRevision, operationId, threadId } = input;
    if (this.closing) fail('UW_CLOSING', '工作空间正在停止');
    if (typeof operationId !== 'string' || !operationId || operationId.length > 200 || operationId.includes('\0')) fail('UW_INVALID_INPUT', '操作缺少唯一标识');
    if (['executionChoice', 'executionBinding', 'pendingExecutionBinding', 'executorId', 'transport',
      'codexHomeId', 'codexHomeIdentity', 'connectionId', 'connectionRevision', 'providerId', 'model', 'botRef',
      'botService', 'botServiceAdmission', 'admission', 'executionBudget', 'planHash', 'requestDigest', 'caller', 'authority'].some(key => Object.hasOwn(input, key)))
      fail('EXECUTOR_FIXED_BINDING', '单次请求不能覆盖会话的固定执行配置');
    const frozenThread = this.thread(spaceId, threadId);
    const recoverySource = input[PROJECT_TASK_RETRY_SOURCE];
    if (recoverySource) assertProjectTaskRetrySource(this, input, recoverySource);
    this._assertCommandControlEpoch(spaceId, frozenThread, input);
    this.handoffs.assertThreadExecutable(spaceId, frozenThread);
    const continuation = input[BOT_SERVICE_CONTINUATION];
    if (continuation && (!continuationAdmissions.has(continuation) || continuation.threadId !== threadId ||
        continuation.spaceId !== spaceId || continuation.revision !== frozenThread.revision ||
        continuation.intentDigest !== sha(frozenThread.continuationIntent))) {
      fail('UW_CONTINUATION_CHANGED', 'Continuation intent changed before admission');
    }
    const thread = this.threadForExecution(frozenThread);
    if (thread.creationRequest?.requireNativeSource && !thread.nativeContinuation) fail('UW_NATIVE_SELECTION_INCOMPLETE', '原生会话绑定尚未完成，请重试原历史接续操作');
    if (thread.creationRequest?.historySource && thread.historyHandoff?.status !== 'ready') {
      fail('UW_HISTORY_SELECTION_INCOMPLETE', '请先完成历史摘录接续再发送');
    }
    if (isIndexOnlyVaultHistory(thread)) {
      fail('UW_IMPORTED_HISTORY_INDEX_ONLY', '此导入会话仅有索引，请为同一 BOT 新建会话后发送');
    }
    if (thread.messageSourceRef.sourceType !== 'unified-thread') fail('UW_LEGACY_NAVIGATION', '请在原 BOT 会话中继续，或创建独立任务会话');
    const taskId = input.taskId || thread.primaryTaskId;
    const task = taskId ? this.read(spaceId, 'WorkTask', taskId) : null;
    if (task?.goalSupervisionRunId) fail('UW_GOAL_MANAGED_THREAD', '请从隔离工作树交付卡管理此 Goal 的执行。');
    if (task && !this.repository.queryRelations({ spaceId, ref: reference(task), predicate: 'task_uses_thread' }).some(relation => relation.objectRef.id === threadId)) fail('UW_TASK_THREAD_MISMATCH', '会话不属于此任务');
    if (task?.asyncTeam || task?.asyncParent || thread.kind === 'team-attempt') fail('UW_TEAM_COORDINATOR_REQUIRED', '团队会话仅由受限协作模块执行');
    const userText = text(input.text || (input.action === 'startTask' ? task?.goal : ''), 32000);
    const effectiveContextRefs = [...new Map(this.contextRefs([...(task?.delegationContextRefs || []), ...(thread.handoffContextRefs || []), ...(input.contextRefs || [])]).map(source => [sha(source), source])).values()];
    const controlEpoch = Number.isSafeInteger(frozenThread.controlEpoch) ? frozenThread.controlEpoch : 0;
    const hasExpectedEpoch = Object.hasOwn(input, 'expectedControlEpoch') && input.expectedControlEpoch !== undefined && input.expectedControlEpoch !== null;
    const hasRawEpoch = Object.hasOwn(input, 'controlEpoch') && input.controlEpoch !== undefined && input.controlEpoch !== null;
    return { input, spaceId, scopeRevision, operationId, threadId, frozenThread, thread, taskId, task,
      controlEpoch,
      userText, effectiveContextRefs, intent: { threadId, taskId: taskId || null,
        requestDigest: sha([userText, effectiveContextRefs, input.rootId || null]),
        runId: stableId('run', spaceId, operationId),
        ...(recoverySource ? { recoverySource } : {}),
        ...(hasExpectedEpoch ? { expectedControlEpoch: input.expectedControlEpoch } : {}),
        ...(hasRawEpoch ? { controlEpoch: input.controlEpoch } : {}),
        ...(continuation ? { continuationSource: { parentRunId: continuation.parentRunId,
          intentDigest: continuation.intentDigest, sourceOperationId: continuation.sourceOperationId } } : {}) } };
  }

  resolveStartExecution(prepared, { admissionChecks = true } = {}) {
    const { input, spaceId, operationId, threadId, frozenThread, thread, task } = prepared;
    if (admissionChecks) {
      if (this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true })
        .some(run => run.threadId === threadId && unresolvedRun(run))) {
        fail('UW_OUTCOME_UNKNOWN', '上一轮执行结果未知，请先在执行详情中确认处理后再发送；本次没有发送任务。');
      }
      const lane = spaceId + ':' + threadId;
      if (this.threadRuns.has(lane)) fail('UW_THREAD_BUSY', '这个会话正在执行，请先停止或等待完成');
    }
    const { bot, descriptor, sessionConfigIdentity } = this.threadExecution(spaceId, frozenThread);
    const botId = bot.id;
    if (admissionChecks && this.providerBudgets) {
      const budget = this.providerBudgets[descriptor.adapterId];
      if (budget && Number.isFinite(budget.maxActiveRuns) && budget.maxActiveRuns > 0) {
        const activeForAdapter = [...this.active.values()].filter(runtime => String(runtime.descriptor?.adapterId || '') === String(descriptor.adapterId)).length;
        if (activeForAdapter >= budget.maxActiveRuns) fail('UW_PROVIDER_BUDGET', '执行器 ' + descriptor.adapterId + ' 的并发预算已用满（' + activeForAdapter + '/' + budget.maxActiveRuns + '），请稍后重试或调高预算');
      }
    }
    const projectId = task?.primaryProjectId || thread.primaryProjectId || null;
    if (projectId) this.read(spaceId, 'Project', projectId);
    let root;
    if (thread.primaryProjectId) {
      const rootIds = this.validateThreadProject(spaceId, thread);
      const emitRootDenial = requestedRootId => {
        try {
          const denyOpId = operationId + ':deny:' + sha([threadId, requestedRootId || null, 'UW_ROOT_PROJECT_MISMATCH']);
          const actorRef = (thread.participatingBotRef && thread.participatingBotRef.type === 'BotInstanceRef') ? thread.participatingBotRef : thread.botRef;
          this.repository.appendActivity({
            spaceId,
            operationId: denyOpId,
            actorRef,
            event: {
              action: 'root_access_denied',
              objectRef: reference(thread),
              evidence: {
                kind: 'security-denial',
                code: 'UW_ROOT_PROJECT_MISMATCH',
                decision: 'denied',
                projectId: thread.primaryProjectId,
                requestedRootId: requestedRootId || null,
              },
            },
          });
        } catch (_) {}
      };
      if (input.rootId && thread.rootId && input.rootId !== thread.rootId) {
        emitRootDenial(input.rootId);
        fail('UW_ROOT_PROJECT_MISMATCH', '本会话已绑定其它执行目录');
      }
      const activeRootIds = this.activeProjectRoots(spaceId, thread.primaryProjectId);
      if (activeRootIds.length > 1 && !thread.rootId && !input.rootId) fail('UW_SELECT_ROOT', '此项目有多个目录，请为本次执行选择目录');
      const rootId = thread.rootId || input.rootId || activeRootIds[0];
      if (rootId && !rootIds.includes(rootId)) {
        emitRootDenial(rootId);
        fail('UW_ROOT_PROJECT_MISMATCH', '执行目录不属于关联工程');
      }
      if (rootId) root = this.root(spaceId, rootId);
      if (task && task.primaryProjectId !== thread.primaryProjectId) fail('UW_TASK_PROJECT_MISMATCH', '任务与会话工程不一致');
    } else if (input.rootId) root = this.root(spaceId, input.rootId);
    else if (task?.primaryProjectId) {
      const activeRootIds = this.activeProjectRoots(spaceId, task.primaryProjectId);
      if (activeRootIds.length > 1) fail('UW_SELECT_ROOT', '此项目有多个目录，请为本次执行选择目录');
      root = activeRootIds[0] ? this.root(spaceId, activeRootIds[0]) : undefined;
    }
    if (thread.creationRequest?.historySource && root?.locatorRevision !== thread.creationRequest.historySource.locatorRevision) {
      fail('UW_ROOT_CHANGED', '原工作目录绑定已变化，请重新选择历史与工程');
    }
    const kimiSource = descriptor.adapterId === 'kimi' && thread.nativeContinuation?.adapterId === 'kimi' ? thread.nativeContinuation : null;
    if (kimiSource && (descriptor.transport !== 'acp' || !root || root.hostId !== 'local' ||
        root.canonicalPath !== kimiSource.cwd || root.locatorRevision !== kimiSource.locatorRevision)) {
      fail('UW_NATIVE_SOURCE_CHANGED', '原 Kimi 会话的执行器或授权目录已变化');
    }
    const claudeSource = descriptor.adapterId === 'claude' && thread.nativeContinuation?.adapterId === 'claude' ? thread.nativeContinuation : null;
    if (claudeSource && (descriptor.transport !== 'cli' || !root || root.hostId !== 'local' ||
        root.canonicalPath !== claudeSource.cwd || root.locatorRevision !== claudeSource.locatorRevision)) {
      fail('UW_NATIVE_SOURCE_CHANGED', '原 Claude Code 会话的执行器或授权目录已变化');
    }
    const agySource = descriptor.adapterId === 'agy' && thread.nativeContinuation?.adapterId === 'agy' ? thread.nativeContinuation : null;
    if (agySource && (descriptor.transport !== 'acp' || !root || root.hostId !== 'local' ||
        root.canonicalPath !== agySource.cwd || root.locatorRevision !== agySource.locatorRevision)) {
      fail('UW_NATIVE_SOURCE_CHANGED', '原 Antigravity 会话的执行器或授权目录已变化');
    }
    this.assertVaultContinuation(thread, root);
    if (root?.hostId !== undefined && root.hostId !== 'local') fail('UW_REMOTE_UNSUPPORTED', '当前执行入口不支持远端目录');
    // No directory mutation occurs here. A private thread working directory is
    // created only after SQLite has committed the operation and initial Run.
    const cwd = root ? fs.realpathSync(root.path) : path.join(this.dir, 'thread-work', sha([spaceId, threadId]));
    const readOnly = !root || thread.discussionOnly === true || thread.kind === 'chat' || descriptor.transport === 'api';
    if (admissionChecks && root && !readOnly) {
      const excludeOwnerId = input?.[WORKTREE_RESERVATION]?.ownerId || null;
      this.worktreeLockRegistry.assertAvailable({ realCwd: cwd, rootId: root.id, threadId, readOnly: false, excludeOwnerId });
      const overlaps = candidate => typeof candidate === 'string' && (candidate === cwd ||
        candidate.startsWith(cwd + path.sep) || cwd.startsWith(candidate + path.sep));
      if (this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true })
            .some(other => overlaps(other.cwd) && this.isUnresolvedWriteRun(spaceId, other))) {
        fail('UW_WORKTREE_BUSY', '工作目录有正在执行或结果未知的任务，请等待核对或使用独立工作树');
      }
    }
    const debugSessionArgs = { spaceId, botInstanceId: this.read(spaceId, 'BotInstanceRef', thread.botRef.id).instanceId || thread.botRef.id,
      botId, threadId, adapterId: descriptor.adapterId, hostId: descriptor.hostId, rootId: root?.id,
      locatorRevision: root?.locatorRevision, configIdentity: sessionConfigIdentity, sessionGeneration: thread.sessionGeneration || 0 };
    const identity = sessionIdentity(debugSessionArgs);
    const dispatchIdentity = sessionConfigIdentity === descriptor.configIdentity ? identity : sessionIdentity({
      ...identity, botId, configIdentity: descriptor.configIdentity });
    return { bot, botId, descriptor, sessionConfigIdentity, projectId, root, cwd, identity, dispatchIdentity, readOnly };
  }

  botServiceCommandForInput(input) {
    if (!input || typeof input.spaceId !== 'string' || typeof input.operationId !== 'string' ||
        !input.operationId || input.operationId.length > 200 || input.operationId.includes('\0') ||
        typeof input.threadId !== 'string') fail('UW_INVALID_INPUT', 'BotService 受理缺少原 Thread 请求');
    const thread = this.thread(input.spaceId, input.threadId);
    if (!thread.botRef?.id) fail('UW_INVALID_THREAD', '原 Thread 缺少固定 BOT 归属');
    const scopeRef = 'workspace:' + input.spaceId;
    const logicalTarget = 'workspace-thread:' + thread.id + ':bot-ref:' + thread.botRef.id;
    const ownerNamespace = 'unified-workspace';
    const domain = { scopeRef, logicalTarget, ownerNamespace, kind: 'submit', idempotencyKey: input.operationId };
    const operationId = stableId('botcmd', domain);
    return { domain, ownerKind: botServiceContract.resolveOwnerKind({ schemaVersion: 1,
      routerVersion: botServiceContract.ROUTER_VERSION, entrypoint: 'workspace', scopeRef, kind: 'submit' }),
      ownerRef: 'workspace:owner:' + sha(this.dir).slice(0, 32), operationId,
      startInput: { ...clone(input), operationId,
        ...(input[THREAD_INPUT_AUTHOR] ? { [THREAD_INPUT_AUTHOR]: input[THREAD_INPUT_AUTHOR] } : {}),
        ...(input[PROJECT_TASK_RETRY_SOURCE] ? { [PROJECT_TASK_RETRY_SOURCE]: input[PROJECT_TASK_RETRY_SOURCE] } : {}),
        ...(input[BOT_SERVICE_CONTINUATION] ? { [BOT_SERVICE_CONTINUATION]: input[BOT_SERVICE_CONTINUATION] } : {}),
        ...(input[WORKTREE_RESERVATION] ? { [WORKTREE_RESERVATION]: input[WORKTREE_RESERVATION] } : {}) },
      requestId: input.operationId + ':bot-service' };
  }

  buildBotServicePlan(prepared, execution, budget, authorityRevision) {
    const { thread, task, effectiveContextRefs } = prepared;
    const { descriptor, root, sessionConfigIdentity } = execution;
    const binding = thread.executionBinding;
    const bindingSnapshot = binding ? {
      digest: sha(binding), schema: binding.schema || null, executorId: binding.executorId || null,
      transport: binding.transport || null, providerId: binding.providerId || null,
      model: binding.model || null, codexHomeId: binding.codexHomeId || null,
      definitionDigest: binding.definitionDigest || null, capabilityDigest: binding.capabilityDigest || null,
    } : null;
    const cwdIdentity = root ? sha([root.id, root.locatorRevision, root.filesystemIdentity, execution.cwd]) :
      sha(['unified-thread-work', this.dir, prepared.spaceId, thread.id]);
    return {
      schemaVersion: 1,
      entrypoint: 'workspace',
      adapterId: descriptor.adapterId,
      runtimeKind: descriptor.transport || descriptor.adapterId,
      cwdIdentity,
      bindingSource: binding ? 'workspace-thread-fixed-binding' : 'workspace-thread-bot',
      resumePolicy: descriptor.transport === 'appserver' || thread.nativeContinuation?.adapterId === 'kimi' || thread.nativeContinuation?.adapterId === 'claude' || thread.nativeContinuation?.adapterId === 'agy'
        ? 'require-native-resume' : 'explicit-new',
      contextPolicyRevision: 'unified-workspace-thread/1',
      authorityRevision,
      intent: prepared.intent,
      budgetPolicy: budget.policy,
      thread: { id: thread.id, kind: thread.kind, botRef: thread.botRef,
        primaryProjectId: thread.primaryProjectId || null, rootId: thread.rootId || null,
        sessionGeneration: thread.sessionGeneration || 0, messageSourceRef: thread.messageSourceRef,
        taskId: task?.id || null, handoffContextDigest: sha(effectiveContextRefs || []) },
      binding: bindingSnapshot,
      configurationDigest: descriptor.configIdentity,
      sessionConfigurationDigest: sessionConfigIdentity,
      adapterConfiguration: { hostId: descriptor.hostId, requestedModel: descriptor.requestedModel || null,
        resolvedModel: descriptor.resolvedModel || null, providerId: descriptor.providerId || null,
        modelCapabilityDigest: descriptor.modelCapability ? sha(descriptor.modelCapability) : null,
        capabilityDrift: descriptor.capabilityDrift ? sha(descriptor.capabilityDrift) : null },
    };
  }

  checkBotServiceAuthority(command, request = {}) {
    if (!this.botService) fail('BOT_SERVICE_HOST_POLICY_REQUIRED', 'BotService 宿主端口未启用');
    this.botService.ownerStore.assertCurrent();
    if (this.botServiceAcceptanceBlocked) fail('WORKSPACE_ACCEPTANCE_UNKNOWN', 'Workspace acceptance requires reconciliation');
    const caller = this.botService.caller(command.domain.scopeRef);
    if (!caller || caller.scopeRef !== command.domain.scopeRef) fail('BOT_SERVICE_CALLER_MISMATCH', '可信调用身份与工作空间不一致');
    const result = this.botService.authority.check({ ...request, action: request.action || 'submit',
      caller, scopeRef: command.domain.scopeRef, logicalTarget: command.domain.logicalTarget,
      ownerNamespace: command.domain.ownerNamespace, ownerRef: command.ownerRef,
      ownerKind: command.ownerKind });
    if (result && typeof result.then === 'function') throw fail('BOT_SERVICE_ASYNC_AUTHORITY_UNSUPPORTED', '统一工作空间原子受理需要同步权限复核');
    if (result !== true && result?.allowed !== true) throw fail(result?.code || 'BOT_SERVICE_DENIED', result?.message || '当前调用者无权执行此操作');
    if (!Number.isSafeInteger(result?.revision)) throw fail('BOT_SERVICE_AUTHORITY_REVISION_REQUIRED', '权限权威缺少可核对版本');
    const spaceId = command.domain.scopeRef.slice('workspace:'.length);
    this.selection(spaceId);
    const target = /^workspace-thread:([^:]+):bot-ref:(.+)$/.exec(command.domain.logicalTarget);
    const thread = target ? this.thread(spaceId, target[1]) : null;
    if (!thread || thread.botRef?.id !== target[2]) {
      throw fail('BOT_SERVICE_AUTHORITY_CHANGED', '权限版本与原 Thread 权威不一致');
    }
    return Object.freeze({ allowed: true, caller: clone(caller), revision: result.revision,
      evidenceRef: typeof result.evidenceRef === 'string' ? result.evidenceRef : undefined });
  }

  findAcceptedBotService(domain, expectedRequestDigest = null) {
    if (!domain || domain.scopeRef?.startsWith('workspace:') !== true || typeof domain.logicalTarget !== 'string' ||
        domain.ownerNamespace !== 'unified-workspace' || domain.kind !== 'submit') fail('WORKSPACE_DOMAIN_INVALID', 'BotService 域无效');
    domain = Object.fromEntries(['scopeRef', 'logicalTarget', 'ownerNamespace', 'kind', 'idempotencyKey'].map(key => [key, domain[key]]));
    const spaceId = domain.scopeRef.slice('workspace:'.length);
    const match = /^workspace-thread:([^:]+):bot-ref:(.+)$/.exec(domain.logicalTarget || '');
    const thread = match ? this.thread(spaceId, match[1]) : null;
    if (!thread || thread.botRef?.id !== match[2]) fail('WORKSPACE_DOMAIN_INVALID', 'BotService 目标不属于原 Thread');
    const operationId = stableId('botcmd', domain);
    const operation = this.repository.getOperation({ spaceId, operationId });
    if (!operation || operation.kind !== 'thread-execution') return null;
    const accepted = operation.intent?.botService?.acceptedCommand, budget = operation.intent?.botService?.executionBudget;
    if (!accepted || !budget || operation.intent.runId !== accepted.acceptedRunRef?.runId ||
        operation.initialRunRef?.id !== accepted.acceptedRunRef.runId ||
        Object.keys(domain).some(key => accepted[key] !== domain[key])) fail('WORKSPACE_RECORD_INVALID', 'BotService 原受理记录不完整');
    if (expectedRequestDigest !== null && accepted.requestDigest !== expectedRequestDigest) {
      throw fail('IDEMPOTENCY_CONFLICT', '同一 BotService 域已受理另一请求');
    }
    const run = this.read(spaceId, 'Run', accepted.acceptedRunRef.runId);
    if (run.operationId !== operationId || run.threadId !== match[1] ||
        String(run.executorBotRef?.id || '') !== match[2]) fail('WORKSPACE_RUN_REF_MISMATCH', 'Run 不属于原 Thread/BOT');
    const { botService: _, ...savedIntent } = operation.intent;
    return { ...clone(accepted), acceptedRunRef: clone(accepted.acceptedRunRef),
      executionBudget: captureRunBudget(budget), operationId, run, domain: clone(domain),
      intent: clone(savedIntent) };
  }

  botServiceOperationId(input) { return this.botServiceCommandForInput(input).operationId; }

  prepareBotServiceAdmission(input, budget, authorityRevision, envelope) {
    const command = this.botServiceCommandForInput(input);
    const prepared = this.prepareStartCommand(command.startInput);
    const authority = this.checkBotServiceAuthority(command);
    if (authority.revision !== authorityRevision) throw fail('BOT_SERVICE_AUTHORITY_CHANGED', '权限版本在受理前发生变化');
    const execution = this.resolveStartExecution(prepared);
    const plan = botServiceContract.validateExecutionPlan(this.buildBotServicePlan(prepared, execution, budget, authorityRevision));
    if (!envelope || envelope.command?.planHash !== plan.planHash) throw fail('BOT_SERVICE_PLAN_CHANGED', '受理计划与预览不一致');
    const acceptedCommand = { schemaVersion: 1, routerVersion: botServiceContract.ROUTER_VERSION,
      ...command.domain, requestDigest: require('./bot-service-facade').submitDigest(envelope), planHash: plan.planHash,
      acceptedRunRef: { ownerKind: command.ownerKind, ownerRef: command.ownerRef,
        runId: prepared.intent.runId, generation: 0, revision: 0 } };
    const operationIntent = { ...prepared.intent, botService: { acceptedCommand,
      executionBudget: captureRunBudget(budget) } };
    const admission = Object.freeze({ schema: 1, command, preparedIntent: clone(prepared.intent),
      plan: plan.plan, planHash: plan.planHash, authorityRevision,
      executionBudget: captureRunBudget(budget), operationIntent,
      startInputDigest: sha(command.startInput) });
    botServiceAdmissions.set(admission, true);
    return Object.freeze({ admission, startInput: Object.freeze({ ...command.startInput,
      [BOT_SERVICE_ADMISSION]: admission }), planHash: plan.planHash });
  }

  prepareBotServicePlan(input, budget, authorityRevision) {
    const command = this.botServiceCommandForInput(input);
    const authority = this.checkBotServiceAuthority(command);
    if (authority.revision !== authorityRevision) throw fail('BOT_SERVICE_AUTHORITY_CHANGED', '权限版本在计划构建期间发生变化');
    const prepared = this.prepareStartCommand(command.startInput);
    const execution = this.resolveStartExecution(prepared);
    const validated = botServiceContract.validateExecutionPlan(this.buildBotServicePlan(prepared, execution, budget, authorityRevision));
    return { plan: validated.plan, planHash: validated.planHash, intent: clone(prepared.intent), command };
  }

  startAdmittedBotService(input, admission) {
    if (!botServiceAdmissions.has(admission)) throw fail('WORKSPACE_ADMISSION_INVALID', '不能接受伪造的 BotService 受理载荷');
    return this.start(input);
  }

  readBotServiceRun(runRef, scopeRef, logicalTarget) {
    if (!runRef?.runId) fail('WORKSPACE_RUN_REF_MISMATCH', 'BotService Run 引用无效');
    if (scopeRef?.startsWith('workspace:') !== true) fail('WORKSPACE_DOMAIN_INVALID', 'BotService 空间无效');
    const spaceId = scopeRef.slice('workspace:'.length);
    const match = /^workspace-thread:([^:]+):bot-ref:(.+)$/.exec(logicalTarget || '');
    if (!match) fail('WORKSPACE_DOMAIN_INVALID', 'BotService 目标无效');
    const run = this.read(spaceId, 'Run', runRef.runId);
    if (run.threadId !== match[1] || String(run.executorBotRef?.id || '') !== match[2]) {
      fail('WORKSPACE_RUN_REF_MISMATCH', 'Run 不属于原 Thread/BOT');
    }
    const operation = this.repository.getOperation({ spaceId, operationId: run.operationId });
    const accepted = operation?.intent?.botService?.acceptedCommand;
    if (!operation || operation.kind !== 'thread-execution' || !accepted ||
        accepted.logicalTarget !== logicalTarget || accepted.scopeRef !== scopeRef ||
        accepted.ownerNamespace !== 'unified-workspace' || accepted.kind !== 'submit' ||
        accepted.acceptedRunRef.runId !== run.id || operation.initialRunRef?.id !== run.id ||
        accepted.acceptedRunRef.ownerKind !== runRef.ownerKind || accepted.acceptedRunRef.ownerRef !== runRef.ownerRef ||
        accepted.acceptedRunRef.generation !== runRef.generation) {
      fail('WORKSPACE_RECORD_INVALID', 'Run 缺少可核对的 BotService 原受理');
    }
    return { accepted, run, operation };
  }

  botServiceCancelReceipt(runRef, command) {
    const data = command.command, commandId = command.idempotencyKey;
    const payload = { kind: 'cancel', commandId, requestId: command.requestId,
      schemaVersion: command.schemaVersion, routerVersion: command.routerVersion,
      entrypoint: command.entrypoint, scopeRef: command.scopeRef, logicalTarget: command.logicalTarget,
      ownerNamespace: command.ownerNamespace, ownerKind: runRef.ownerKind, ownerRef: runRef.ownerRef,
      runId: runRef.runId, generation: runRef.generation,
      expectedRevision: command.expectedRevision, revision: data.revision };
    const payloadDigest = botServiceContract.digest(payload);
    return Object.freeze({
      commandId,
      operationId: stableId('botcancel', command.scopeRef, command.logicalTarget, command.ownerNamespace,
        runRef.ownerKind, runRef.ownerRef, runRef.runId, runRef.generation, commandId),
      payloadDigest,
      metadata: Object.freeze({
        schema: CANCEL_RECEIPT_SCHEMA,
        operationKind: 'bot_service_cancel',
        commandId,
        payloadDigest,
        scopeRef: command.scopeRef,
        logicalTarget: command.logicalTarget,
        ownerNamespace: command.ownerNamespace,
        ownerKind: runRef.ownerKind,
        ownerRef: runRef.ownerRef,
        runId: runRef.runId,
        generation: runRef.generation,
        expectedRevision: command.expectedRevision,
      }),
    });
  }

  _applyCancelReceipt({ spaceId, operationId, runId, expectedRevision, payloadDigest, metadata }) {
    const fenceKey = spaceId + '\u0000' + operationId;
    const run = this.read(spaceId, 'Run', runId);
    if (run.asyncAttempt) fail('UW_TEAM_COORDINATOR_REQUIRED', '团队执行仅由受限协作模块停止');
    let existing;
    try { existing = this.repository.getOperation({ spaceId, operationId }); }
    catch (_) { this.cancelReceiptUnknown.add(fenceKey); fail('WORKSPACE_CANCEL_UNKNOWN', '停止命令存储无法核对，未确认停止'); }
    if (existing) {
      if (existing.operationMetadata?.payloadDigest !== payloadDigest) {
        fail('OPERATION_CONFLICT', '该停止命令标识已用于另一请求');
      }
      return { duplicate: true, run };
    }
    if (this.cancelReceiptUnknown.has(fenceKey)) fail('WORKSPACE_CANCEL_UNKNOWN', '停止命令回执未确认，未执行停止；请重新读取运行状态');
    if (run.revision !== expectedRevision) fail('STALE_REVISION', 'Run 已变化，请重新读取');
    const patch = { ...fields(run), cancelReceipt: { operationId, payloadDigest,
      expectedRevision: run.revision, requestedAt: new Date().toISOString() } };
    let applied;
    try {
      applied = this.repository.apply({ spaceId, operationId, actorRef: actor,
        commands: [{ kind: 'put', entity: patch, expectedRevision: run.revision }], operationMetadata: metadata });
    } catch (error) {
      // A committed receipt remains authoritative even when the response path
      // failed. Only an exact read-back authorizes the single abort; a missing
      // or different record is fenced so a later retry cannot replay blindly.
      let saved;
      try { saved = this.repository.getOperation({ spaceId, operationId }); }
      catch (_) { this.cancelReceiptUnknown.add(fenceKey); fail('WORKSPACE_CANCEL_UNKNOWN', '停止命令回执读取失败，未确认停止'); }
      if (saved?.operationMetadata?.payloadDigest === payloadDigest) {
        return { duplicate: false, run: this.read(spaceId, 'Run', runId) };
      }
      if (saved) fail('OPERATION_CONFLICT', '该停止命令标识已用于另一请求');
      this.cancelReceiptUnknown.add(fenceKey);
      fail('WORKSPACE_CANCEL_UNKNOWN', '停止命令回执未确认，未执行停止；请重新读取运行状态');
    }
    if (applied.replayed === true) return { duplicate: true, run: this.read(spaceId, 'Run', runId) };
    return { duplicate: false, run: applied.results[0].entity };
  }

  cancelBotServiceRun(runRef, command, scopeRef, logicalTarget) {
    const value = this.readBotServiceRun(runRef, scopeRef, logicalTarget), run = value.run;
    const data = command?.command;
    if (!data || data.kind !== 'cancel' || data.runId !== runRef.runId || data.generation !== runRef.generation ||
        !Number.isSafeInteger(data.revision) || data.revision < 0 || command.expectedRevision !== data.revision) {
      fail('WORKSPACE_CANCEL_INVALID', '取消命令与原运行不匹配');
    }
    if (['scopeRef', 'logicalTarget', 'ownerNamespace'].some(key => command[key] !== value.accepted[key])) {
      fail('OWNER_SCOPE_MISMATCH', '取消命令不属于原受理域');
    }
    const receipt = this.botServiceCancelReceipt(runRef, command);
    const spaceId = scopeRef.slice('workspace:'.length);
    const applied = this._applyCancelReceipt({ spaceId, operationId: receipt.operationId, runId: run.id,
      expectedRevision: data.revision, payloadDigest: receipt.payloadDigest, metadata: receipt.metadata });
    const controller = this.active.get(run.id)?.controller;
    if (controller && !controller.signal.aborted) controller.abort();
    return { run: applied.run, duplicate: applied.duplicate };
  }

  cancelRunBeforeAbort(input) {
    const { spaceId, operationId, runId, scopeRevision } = input;
    const run = this.read(spaceId, 'Run', runId);
    if (run.goalSupervision) fail('UW_GOAL_MANAGED_THREAD', '请使用隔离工作树交付卡中的「停止监督」。');
    const execution = run.operationId ? this.repository.getOperation({ spaceId, operationId: run.operationId }) : null;
    const accepted = execution?.intent?.botService?.acceptedCommand;
    const scopeRef = 'workspace:' + spaceId;
    const logicalTarget = accepted?.logicalTarget || 'workspace-thread:' + run.threadId + ':bot-ref:' +
      String(run.executorBotRef?.id || '');
    const ownerNamespace = accepted?.ownerNamespace || 'unified-workspace';
    const ownerKind = accepted?.acceptedRunRef?.ownerKind || 'workspace:owner:desktop';
    const ownerRef = accepted?.acceptedRunRef?.ownerRef || 'workspace:owner:desktop:local';
    const generation = accepted?.acceptedRunRef?.generation ?? 0;
    const payload = { kind: 'cancel', commandId: operationId, entrypoint: 'workspace',
      scopeRef, logicalTarget, ownerNamespace, ownerKind, ownerRef, runId, generation,
      expectedRevision: input.expectedRevision ?? null, scopeRevision };
    const payloadDigest = botServiceContract.digest(payload);
    const receiptOperationId = stableId('botcancel', scopeRef, logicalTarget, ownerNamespace,
      ownerKind, ownerRef, runId, generation, operationId);
    const metadata = Object.freeze({ schema: CANCEL_RECEIPT_SCHEMA, operationKind: 'bot_service_cancel',
      commandId: operationId, payloadDigest, scopeRef, logicalTarget, ownerNamespace, ownerKind, ownerRef,
      runId, generation, expectedRevision: run.revision, scopeRevision });
    const applied = this._applyCancelReceipt({ spaceId, operationId: receiptOperationId, runId,
      expectedRevision: run.revision, payloadDigest, metadata });
    const controller = this.active.get(runId)?.controller;
    if (controller && !controller.signal.aborted) controller.abort();
    return { runId, run: applied.run };
  }

  async admitBotServiceStart(input, continuation) {
    if (!this.botService) return this.start(input);
    const { admitUnifiedWorkspaceThread } = require('./bot-service-workspace-admission');
    return admitUnifiedWorkspaceThread({ service: this, config: this.botService, input: { ...clone(input),
      ...(input[THREAD_INPUT_AUTHOR] ? { [THREAD_INPUT_AUTHOR]: input[THREAD_INPUT_AUTHOR] } : {}),
      ...(input[PROJECT_TASK_RETRY_SOURCE] ? { [PROJECT_TASK_RETRY_SOURCE]: input[PROJECT_TASK_RETRY_SOURCE] } : {}),
      ...(continuation ? { [BOT_SERVICE_CONTINUATION]: continuation } : {}),
      ...(input[WORKTREE_RESERVATION] ? { [WORKTREE_RESERVATION]: input[WORKTREE_RESERVATION] } : {}) } });
  }

  start(input) {
    const admission = input?.[BOT_SERVICE_ADMISSION];
    if (this.botService && !admission) fail('BOT_SERVICE_ADMISSION_REQUIRED', '统一 Thread 必须先经 BotService 异步门面受理');
    if (!this.botService && admission) fail('BOT_SERVICE_HOST_POLICY_REQUIRED', 'BotService 宿主端口未启用');
    if (admission && (!botServiceAdmissions.has(admission) || sha(input) !== admission.startInputDigest ||
        admission.command.operationId !== input.operationId)) fail('WORKSPACE_ADMISSION_INVALID', 'BotService 受理载荷不可信');
    const { spaceId, scopeRevision, operationId, threadId } = input;
    const prepared = this.prepareStartCommand(input);
    const thread = prepared.thread, task = prepared.task, effectiveContextRefs = prepared.effectiveContextRefs;
    let intent = prepared.intent, execution = null, runtimeBotService = null;
    if (admission) {
      const authority = this.checkBotServiceAuthority(admission.command);
      if (authority.revision !== admission.authorityRevision) throw fail('BOT_SERVICE_AUTHORITY_CHANGED', '权限版本在原子受理前发生变化');
      execution = this.resolveStartExecution(prepared);
      const current = botServiceContract.validateExecutionPlan(this.buildBotServicePlan(prepared, execution,
        admission.executionBudget, admission.authorityRevision));
      if (current.planHash !== admission.planHash) throw fail('BOT_SERVICE_PLAN_CHANGED', 'Thread/BOT/目录配置在原子受理前发生变化');
      intent = admission.operationIntent;
      runtimeBotService = { plan: clone(admission.plan), planHash: admission.planHash,
        authorityRevision: admission.authorityRevision, executionBudget: captureRunBudget(admission.executionBudget),
        command: clone(admission.command), base: clone(prepared) };
    }
    const prior = this.repository.getOperation({ spaceId, operationId });
    if (prior) {
      if (sha(prior.intent) !== sha(intent)) fail('OPERATION_CONFLICT', '该操作标识对应另一请求');
      return { ok: true, duplicate: true, spaceId, scopeRevision, runId: prior.intent.runId,
        operationId, operationStatus: prior.status, entity: prior.initialRun || null,
        ...(runtimeBotService ? { acceptedRunRef: runtimeBotService ? prior.intent.botService.acceptedCommand.acceptedRunRef : null } : {}),
        recoveryAction: 'inspect_existing_run' };
    }
    const lane = spaceId + ':' + threadId;
    if (!execution) execution = this.resolveStartExecution(prepared);
    const { bot, descriptor, projectId, root, cwd, identity, dispatchIdentity, readOnly } = execution;
    // Store only an intent fingerprint and stable IDs, never prompt text, in the
    // recovery outbox. No recovery routine submits a prompt automatically.
    const runId = intent.runId, userText = prepared.userText;
    let worktreeLease = null;
    if (root && !readOnly) {
      worktreeLease = this.worktreeLockRegistry.acquire({
        realCwd: cwd,
        rootId: root.id,
        ownerKind: 'workspace-run',
        ownerId: runId,
        threadId,
        readOnly: false,
        excludeOwnerId: input?.[WORKTREE_RESERVATION]?.ownerId || null,
      });
    }
    try { input?.[WORKTREE_RESERVATION]?.release?.(); } catch (_) {}
    const initialRun = { type: 'Run', id: runId, threadId, adapterId: descriptor.adapterId, hostId: descriptor.hostId,
      taskRef: task ? reference(task) : null, projectRef: projectId ? { type: 'Project', id: projectId } : null,
      executorBotRef: thread.botRef, status: 'queued', requestedModel: descriptor.requestedModel || null, resolvedModel: descriptor.resolvedModel || null,
      modelEvidence: modelEvidence({ ...descriptor }), nativeSessionLinkId: null, sessionIdentity: identity, cwd, rootId: root?.id || null,
      writeCapable: !readOnly,
      modelCapability: descriptor.modelCapability || null, ...(descriptor.capabilityDrift ? { capabilityDrift: descriptor.capabilityDrift } : {}),
      capabilities: capabilityMatrix(descriptor), operationId,
      ...(spaceId !== 'personal' && !bot.temporary && !bot.temporaryContext && bot.workspaceInstanceId && Number.isSafeInteger(bot.workspaceInstanceRevision)
        ? { reflectionOrigin: { instanceId: bot.workspaceInstanceId, instanceRevision: bot.workspaceInstanceRevision } } : {}),
      ...(thread.directDelegation ? { directDelegation: true, managingBotRef: thread.participatingBotRef } : {}),
      ...(runtimeBotService ? { executionBudget: runtimeBotService.executionBudget,
        botServicePlanHash: runtimeBotService.planHash } : {}), error: null };
    const continuation = input[BOT_SERVICE_CONTINUATION];
    const operationInput = { spaceId, operationId, kind: 'thread-execution', intent, initialRun };
    let run;
    try {
      const accepted = continuation ? this.repository.apply({ spaceId,
        operationId: operationId + ':consume', actorRef: actor,
        commands: [{ kind: 'put', expectedRevision: continuation.revision,
          entity: { ...fields(prepared.frozenThread), continuationIntent: null,
            continuationReceipt: { parentRunId: continuation.parentRunId, runId,
              sourceOperationId: continuation.sourceOperationId, intentDigest: continuation.intentDigest } } }],
        externalOperations: [{ ...operationInput, action: 'prepare' }]
      }).externalOperations[0] : this.repository.prepareOperation(operationInput);
      run = accepted.initialRun;
      if (runtimeBotService) {
        // Fail closed if the read-back after the SQLite transaction cannot prove
        // the exact atomic acceptance. No transcript or executor is queued.
        const saved = this.repository.getOperation({ spaceId, operationId });
        const savedRun = this.read(spaceId, 'Run', runId);
        if (!saved || saved.status !== 'prepared' || sha(saved.intent) !== sha(intent) ||
            saved.initialRunRef?.id !== runId || savedRun.operationId !== operationId ||
            sha(savedRun.executionBudget?.policy) !== sha(runtimeBotService.executionBudget.policy)) {
          throw fail('BOT_SERVICE_ACCEPTANCE_UNVERIFIED', 'SQLite 受理回读未确认，未派发执行');
        }
        run = savedRun;
      }
      try {
        if (!root) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
        const author = input[THREAD_INPUT_AUTHOR];
        this.transcripts.append({ spaceId, threadId, operationId: operationId + ':input', messages: [{
          id: stableId('message', runId, 'user'), role: 'user', text: userText, ts: Date.now(), runId,
          ...(continuation ? { kind: 'continuation' } : author ? { author } :
            input.action === 'startTask' ? { kind: 'task-brief' } : {})
        }] });
      } catch (error) {
        try {
          this.put(spaceId, operationId + ':input-failed', { ...fields(run), status: 'failed', outcomeUnknown: false,
            error: { code: error.code || 'UW_INPUT_WRITE_FAILED', message: '消息写入未确认，执行器尚未启动；请核查当前会话。' } }, run);
          this.repository.recordOperationStep({ spaceId, operationId, stepId: 'input-failed', status: 'failed', receipt: { runId, externalDispatch: false } });
        } catch (_) { /* The atomic initial Run remains inspectable after reopening. */ }
        throw error;
      }
      if (root) this.repository.addRelation({ spaceId, operationId: operationId + ':root', actorRef: thread.botRef,
        relation: { subjectRef: reference(run), predicate: 'run_in_root', objectRef: reference(root), evidence: { kind: 'execution-configuration', cwd, operationId } } });
    } catch (error) {
      try { worktreeLease?.release(); } catch (_) {}
      throw error;
    }
    const controller = new AbortController();
    const runtime = { runId, spaceId, threadId, controller, descriptor, identity, dispatchIdentity, bot, thread, task, root, cwd, operationId,
      controlEpoch: prepared.controlEpoch,
      worktreeLease,
      input: { ...input, contextRefs: effectiveContextRefs }, sent: false,
      ...(runtimeBotService ? { botService: runtimeBotService } : {}) };
    this.active.set(runId, runtime); this.threadRuns.set(lane, runId);
    // Even when an adapter only permits one native process per BOT, distinct
    // Threads queue with their own context/session identities. Nothing crosses.
    const queueKey = spaceId + ':' + thread.botRef.id;
    const previous = this.executionQueues.get(queueKey) || Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      if (!this.runtimeGate) return this.run(runtime);
      let entered = false;
      try {
        return await this.runtimeGate.runForWorkspaceBot({ spaceId, botRef: thread.botRef }, () => {
          entered = true; return this.run(runtime);
        }, { signal: controller.signal, ownerId: runId });
      } catch (error) {
        if (entered) throw error;
        runtime.admissionError = error;
        return this.run(runtime);
      }
    });
    runtime.promise = work;
    const tail = work.catch(() => {}); this.executionQueues.set(queueKey, tail);
    tail.finally(() => {
      this.releaseRuntime(runtime);
      if (this.executionQueues.get(queueKey) === tail) this.executionQueues.delete(queueKey);
      // M15：Run 结算即封存本次证据集。必须早于续办派发，否则下一轮 Run 会
      // 混入本次锚点；自动封存失败只表现为 unsealed/stale，不影响结算。
      if (runtime.task?.id) this.trySealTaskReceipt(spaceId, runtime.task.id, 'run_settled', runId);
      // M2 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：对齐上游 drain-scheduler——运行结算即事件唤醒，
      // 不靠轮询。会话若登记了续办意图，释放执行槽后立即派发下一轮。
      this.wakeContinuation(spaceId, threadId, runId, input.scopeRevision).catch(error => {
        this.lastContinuationError = { code: error.code || 'UW_CONTINUATION_FAILED', runId };
      });
      // M14：RSI 结果端口——结算后回传宿主 evaluator。
      this.notifyRunSettled(spaceId, threadId, runId);
      this.notifyTaskReflection(spaceId, threadId, runId);
    });
    this.changed(spaceId);
    return { ok: true, spaceId, scopeRevision, runId, operationId, entity: run,
      ...(runtimeBotService ? { acceptedRunRef: intent.botService.acceptedCommand.acceptedRunRef } : {}) };
  }
  // Opening or switching a project Thread may only establish a warm native
  // connection. It never creates a Run, binds a native session, writes a
  // transcript/activity entry, or reports a business change.
  async warmThread(input = {}) {
    if (this.closing || this.closed) fail('UW_CLOSING', '工作空间正在停止');
    const { spaceId, scopeRevision, threadId, visible } = input;
    if (typeof spaceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(spaceId) ||
        !Number.isSafeInteger(scopeRevision) || scopeRevision < 0 ||
        typeof threadId !== 'string' || !threadId || threadId.length > 200 || /[\x00-\x1f\x7f]/.test(threadId) ||
        typeof visible !== 'boolean') fail('UW_INVALID_INPUT', '预热请求格式无效');
    this.selection(spaceId);
    const { thread, bot, descriptor, sessionConfigIdentity } = this.threadExecution(spaceId, this.thread(spaceId, threadId));
    const skipped = reason => ({ ok: true, spaceId, scopeRevision, status: 'skipped', reason });
    if (thread.openbotMcpEnabled === true) return skipped('openbot-mcp-per-turn-token');
    if (thread.creationRequest?.historySource) return skipped('history-execution-explicit-send');
    if (!thread.executionBinding || descriptor.transport !== 'appserver' || descriptor.adapterId !== 'codex') return skipped('not-codex-appserver');
    if (typeof this.prewarm !== 'function') return skipped('prewarm-unavailable');
    let root = null;
    if (thread.primaryProjectId) {
      this.validateThreadProject(spaceId, thread);
      const activeRootIds = this.activeProjectRoots(spaceId, thread.primaryProjectId);
      if (activeRootIds.length > 1 && !thread.rootId) return skipped('root-required');
      const rootId = thread.rootId || activeRootIds[0];
      if (rootId) root = this.root(spaceId, rootId);
    }
    if (root && root.hostId !== undefined && root.hostId !== 'local') return skipped('root-required');
    this.assertVaultContinuation(thread, root);
    const cwd = root ? fs.realpathSync(root.path) : path.join(this.dir, 'thread-work', sha([spaceId, threadId]));
    const identity = sessionIdentity({ spaceId, botInstanceId: this.read(spaceId, 'BotInstanceRef', thread.botRef.id).instanceId || thread.botRef.id,
      botId: bot.id, threadId, adapterId: descriptor.adapterId, hostId: descriptor.hostId, rootId: root?.id,
      locatorRevision: root?.locatorRevision, configIdentity: descriptor.configIdentity, sessionGeneration: thread.sessionGeneration || 0 });
    const durableIdentity = sessionConfigIdentity === descriptor.configIdentity ? identity : sessionIdentity({
      ...identity, botId: bot.id, configIdentity: sessionConfigIdentity });
    const previousLink = this.repository.listEntities({ spaceId, type: 'NativeSessionLink' })
      .filter(link => link.threadId === threadId && link.identity?.identitySha256 === durableIdentity.identitySha256)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
    // Attaching a pending native continuation can create its fork. Defer that
    // first attachment to Send, but still warm a durable, usable native link.
    if (thread.nativeHandoffLinkId && previousLink?.id !== thread.nativeHandoffLinkId) return skipped('native-handoff-link-changed');
    if ((thread.nativeContinuation || thread.creationRequest?.requireNativeSource || thread.nativeHandoffLinkId) &&
        !this.nativeLinkUsable(spaceId, previousLink)) return skipped('native-continuation-explicit-send');
    if (!root) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    // Recheck authority after filesystem reads and before any warm side effect.
    this.selection(spaceId);
    this.thread(spaceId, threadId);
    let result;
    try {
      result = await this.prewarm({ spaceId, scopeRevision, threadId, visible,
        bot: clone(bot), thread: clone(thread), descriptor: clone(descriptor),
        sessionIdentity: clone(identity), previousLink: clone(previousLink),
        cwd, rootId: root?.id || null });
    } catch (error) {
      const code = String(error?.code || 'prewarm-failed');
      return skipped(/^[A-Za-z0-9_.:-]{1,80}$/.test(code) ? code : 'prewarm-failed');
    }
    // A revoked scope or replaced Thread cannot inherit a warm receipt.
    this.selection(spaceId);
    this.thread(spaceId, threadId);
    const status = result && ['attached', 'existing', 'skipped'].includes(result.status) ? result.status : 'skipped';
    const reason = result && typeof result.reason === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(result.reason) ? result.reason : undefined;
    return { ok: true, spaceId, scopeRevision, status, ...(reason ? { reason } : {}) };
  }
  async wakeContinuation(spaceId, threadId, completedRunId, scopeRevision) {
    if (this.closed || this.closing) return;
    let thread;
    try { thread = this.thread(spaceId, threadId); } catch (_) { return; }
    const intent = thread.continuationIntent;
    if (!intent || typeof intent.text !== 'string' || !intent.text.trim()) return;
    // A registration is an explicit next-turn intent. It never converts an
    // uncertain terminal/cancel request into authority for another execution.
    const previous = this.read(spaceId, 'Run', completedRunId);
    if (this.botService && (previous.outcomeUnknown === true || previous.nativeTerminalEvidence?.state !== 'completed' ||
        previous.nativeTerminalEvidence?.trusted !== true || previous.resourceState !== 'settled')) return;
    const continuation = Object.freeze({ spaceId, threadId, revision: thread.revision,
      parentRunId: completedRunId, sourceOperationId: intent.sourceOperationId,
      intentDigest: sha(intent) });
    continuationAdmissions.add(continuation);
    const request = { spaceId, scopeRevision: intent.scopeRevision ?? scopeRevision,
      operationId: stableId('cont', spaceId, completedRunId, intent.sourceOperationId, continuation.intentDigest),
      threadId, text: intent.text };
    try {
      if (this.botService) await this.admitBotServiceStart(request, continuation);
      else {
        // Compatibility-only standalone service still uses the same SQLite
        // transaction; production main always enables BotService.
        this.start({ ...request, [BOT_SERVICE_CONTINUATION]: continuation });
      }
    } catch (error) {
      // Keep the source intent when no acceptance committed. A committed
      // consume/Run pair is read on reopen; no automatic replay is scheduled.
      this.lastContinuationError = { spaceId, threadId, parentRunId: completedRunId,
        operationId: request.operationId, code: error.code || 'UW_CONTINUATION_FAILED' };
      try { this.changed(spaceId); } catch (_) {}
    }
  }
  notifyRunSettled(spaceId, threadId, runId) {
    // M14：RSI 结果端口——运行结算事件回传宿主 evaluator（对齐 RSI v0.2“接任务完成事件，
    // 建立宿主验证结果端口”）。端口失败不影响结算。
    if (typeof this.onRunSettled !== 'function') return;
    try {
      const run = this.read(spaceId, 'Run', runId);
      this.onRunSettled({ spaceId, threadId, runId, status: run.status, usage: run.usage || null, entity: clone(run) });
    } catch (_) { /* 端口失败不影响结算 */ }
  }

  notifyTaskReflection(spaceId, threadId, runId, reviewEventId = null, independent = null) {
    if (typeof this.onTaskReflection !== 'function') return;
    try {
      const run = this.read(spaceId, 'Run', runId);
      if (!['done', 'failed'].includes(run.status) || run.outcomeUnknown || !run.operationId) return;
      const thread = this.thread(spaceId, threadId);
      const botId = this.botId(spaceId, run.executorBotRef);
      const selected = this.selection(spaceId);
      const bot = selected.bots.find(item => item.id === botId);
      const instance = selected.snapshot.instances?.find(item => item.spaceId === spaceId && item.botId === botId);
      if (!bot || !run.taskRef || (spaceId === 'personal' && bot.taskReflectionEnabled === false) || instance?.temporary ||
          (spaceId !== 'personal' && instance?.instanceId !== run.reflectionOrigin?.instanceId)) return;
      const task = this.read(spaceId, 'WorkTask', run.taskRef.id);
      if (task.archivedAt || task.deletedAt || task.asyncTeam || task.asyncParent) return;
      const operation = this.repository.getOperation({ spaceId, operationId: run.operationId });
      if (operation?.kind !== 'thread-execution' || operation.intent?.runId !== runId) return;
      const completed = run.status === 'done';
      const messages = this.transcripts.read({ spaceId, threadId }).messages;
      const output = completed && messages.find(row => row.id === run.outputMessageId && row.runId === runId && row.role === 'bot' && !row.resultRef);
      const request = messages.find(row => row.runId === runId && row.role === 'user' && !row.resultRef);
      const receipt = operation.steps.find(step => completed
        ? step.status === 'confirmed' && step.receipt?.runId === runId && step.receipt?.messageId === run.outputMessageId && step.receipt?.outputDigest
        : step.status === 'failed' && step.receipt?.runId === runId)?.receipt;
      if (completed ? (operation.status !== 'confirmed' || !['committed', 'available'].includes(run.outputStatus) || !output ||
        !receipt || receipt.outputDigest !== sha(output.text)) : (!receipt || receipt.externalDispatch === false || reviewEventId || independent)) return;
      const criteria = task?.acceptanceCriteria;
      const event = {
        source: 'workspace', spaceId, botId, instanceId: instance?.instanceId,
        instanceRevision: run.reflectionOrigin?.instanceRevision,
        eventId: runId, runId, taskId: task?.id, canonicalTaskId: task?.id, title: task?.goal || thread.title,
        settledAt: Date.parse(run.endedAt), outcome: completed ? 'completed' : 'failed',
        evidenceDigest: completed ? receipt.outputDigest : sha(JSON.stringify(receipt)),
        planText: output?.text, requestPlan: request?.text || task?.goal,
        criteria: Array.isArray(criteria) ? criteria : typeof criteria === 'string' ? criteria.split(/\r?\n/) : [],
      };
      this.onTaskReflection(event);
      if (independent && independent.review.taskId === task.id && independent.review.sourceRunId === runId &&
          independent.review.outputDigest === receipt.outputDigest) {
        this.onTaskReflection({ ...event, ...independent, eventId: independent.review.receiptId, planText: undefined, requestPlan: undefined });
      }
      if (reviewEventId && task) {
        this.onTaskReflection({ ...event, eventId: 'owner-confirmation:' + sha(reviewEventId), settledAt: Date.now(),
          evidenceDigest: sha(JSON.stringify([reviewEventId, receipt.outputDigest])),
          review: { kind: 'owner-confirmation', status: 'passed', reviewerId: 'desktop-owner:local:owner',
            receiptId: 'owner-confirmation:' + sha(reviewEventId), taskId: task.id, sourceRunId: runId, outputDigest: receipt.outputDigest } });
      }
    } catch (_) { /* A reflection never changes the original run or receipt. */ }
  }

  readReflectionSource({ spaceId, botId }, runId) {
    try {
      if (spaceId === 'personal') return null;
      const run = this.read(spaceId, 'Run', runId);
      const bound = run.reflectionOrigin;
      if (!bound || run.status !== 'done' || run.archivedAt || run.deletedAt || run.outcomeUnknown || !['committed', 'available'].includes(run.outputStatus) ||
          this.botId(spaceId, run.executorBotRef) !== botId || !run.taskRef) return null;
      const snapshot = this.selection(spaceId).snapshot;
      if (!snapshot.instances?.some(item => !item.temporary && item.spaceId === spaceId &&
        item.botId === botId && item.instanceId === bound.instanceId)) return null;
      const operation = this.repository.getOperation({ spaceId, operationId: run.operationId });
      const receipt = operation?.steps.find(step => step.status === 'confirmed' && step.receipt?.runId === runId &&
        step.receipt?.messageId === run.outputMessageId)?.receipt;
      if (operation?.kind !== 'thread-execution' || operation.status !== 'confirmed' ||
          operation.intent?.runId !== runId || !receipt?.outputDigest) return null;
      const output = this.transcripts.read({ spaceId, threadId: run.threadId }).messages.find(row =>
        row.id === run.outputMessageId && row.runId === runId && row.role === 'bot' && !row.resultRef);
      if (!output || sha(output.text) !== receipt.outputDigest) return null;
      const task = this.read(spaceId, 'WorkTask', run.taskRef.id);
      if (task.archivedAt || task.deletedAt || task.sourceRef || task.asyncTeam || task.asyncParent ||
          !['awaiting_review', 'completed'].includes(task.status)) return null;
      const taskRuns = this.projectRunOrder(spaceId, this.repository.listEntities({ spaceId, type: 'Run', includeArchived: true })
        .filter(item => item.taskRef?.id === task.id));
      const sourceRevision = taskRuns.find(item => item.id === runId)?.createdRevision;
      if (!Number.isSafeInteger(sourceRevision) || taskRuns.some(item => item.createdRevision > sourceRevision || item.outcomeUnknown)) return null;
      return { spaceId, botId, runId, taskId: task.id, taskStatus: task.status, ...bound, status: 'done', mode: 'unified',
        output: output.text, outputDigest: receipt.outputDigest, criteriaDigest: sha(task.acceptanceCriteria || ''),
        title: task.goal.slice(0, 120), conversationId: run.threadId };
    } catch (_) { return null; }
  }

  recordNativeTerminal(runtime, result, rejected = false) {
    if (this.closed || this.active.get(runtime.runId) !== runtime) return;
    if (runtime.descriptor.adapterId === 'claude' && runtime.descriptor.transport === 'cli') {
      const evidence = result?.claudeTerminal;
      if (rejected || evidence?.kind !== 'claude-cli-result' || evidence.cwd !== runtime.cwd ||
          evidence.sessionId !== result.sessionId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(evidence.resultId || '')) return;
      const run = this.read(runtime.spaceId, 'Run', runtime.runId);
      if (!run.nativeSessionLinkId || run.nativeSessionId !== evidence.sessionId) return;
      const link = this.read(runtime.spaceId, 'NativeSessionLink', run.nativeSessionLinkId);
      if (link.threadId !== runtime.threadId || link.nativeSessionId !== evidence.sessionId ||
          link.identity?.identitySha256 !== runtime.identity.identitySha256 ||
          run.sessionIdentity?.identitySha256 !== runtime.identity.identitySha256) return;
      this.updateRun(runtime, { claudeResultId: evidence.resultId, nativeTerminalEvidence: {
        trusted: true, kind: evidence.kind, state: 'completed', runId: runtime.runId,
        sessionId: evidence.sessionId, turnId: evidence.resultId,
        evidenceRef: 'claude-cli-result:' + evidence.sessionId + ':' + evidence.resultId } },
      'native-terminal:' + sha([evidence.sessionId, evidence.resultId, 'completed']));
      return;
    }
    if (runtime.descriptor.transport !== 'appserver') return;
    if (rejected && result?.outcomeUnknown !== false) return;
    const source = rejected ? result?.nativeEvidence : result;
    const nativeStatus = result?.nativeTurnStatus;
    if (!source || !['completed', 'failed', 'interrupted'].includes(nativeStatus) ||
        typeof source.turnId !== 'string' || !source.turnId || source.sessionEvidence !== 'codex-app-server-thread-response') return;
    const run = this.read(runtime.spaceId, 'Run', runtime.runId);
    if (!run.nativeSessionLinkId || run.nativeSessionId !== source.sessionId) return;
    const link = this.read(runtime.spaceId, 'NativeSessionLink', run.nativeSessionLinkId);
    if (!source.environmentIdentity || link.nativeEnvironmentIdentity !== source.environmentIdentity ||
        link.threadId !== runtime.threadId || run.sessionIdentity?.identitySha256 !== runtime.identity.identitySha256) return;
    const state = nativeStatus === 'interrupted' ? 'canceled' : nativeStatus;
    // The original Codex adapter returns only after releasing its turn lease
    // or awaiting client.close(). This is a matched protocol receipt, never a
    // conclusion inferred from the model's text or an exit code.
    this.updateRun(runtime, { nativeTerminalEvidence: { trusted: true, state, runId: runtime.runId,
      sessionId: source.sessionId, turnId: source.turnId, environmentIdentity: source.environmentIdentity,
      evidenceRef: 'codex-app-server:' + source.sessionId + ':' + source.turnId }, resourceState: 'settled' },
      'native-terminal:' + sha([source.sessionId, source.turnId, state]));
  }

  guardBotService(runtime) {
    const admission = runtime.botService;
    if (!admission) return;
    const authority = this.checkBotServiceAuthority(admission.command);
    if (authority.revision !== admission.authorityRevision) {
      throw fail('BOT_SERVICE_AUTHORITY_CHANGED', '权限权威在执行期间发生变化，本轮停止');
    }
    const frozenThread = this.thread(runtime.spaceId, runtime.threadId);
    const currentPrepared = { ...admission.base, frozenThread,
      thread: this.threadForExecution(frozenThread),
      task: admission.base.task ? this.read(runtime.spaceId, 'WorkTask', admission.base.task.id) : null };
    const execution = this.resolveStartExecution(currentPrepared, { admissionChecks: false });
    const current = botServiceContract.validateExecutionPlan(this.buildBotServicePlan(currentPrepared,
      execution, admission.executionBudget, admission.authorityRevision));
    if (current.planHash !== admission.planHash) {
      throw fail('BOT_SERVICE_PLAN_CHANGED', '原 Thread/BOT/目录计划在执行期间发生变化');
    }

    // The accepted anchor never restarts. Read the high-water observation from
    // the same Run row, advance it synchronously, and fail before any prompt if
    // the wall/monotonic clock cannot be proven comparable.
    const run = this.read(runtime.spaceId, 'Run', runtime.runId);
    const observed = captureRunBudget({ ...admission.executionBudget,
      ...(run.executionBudget?.clockObservation ? { clockObservation: run.executionBudget.clockObservation } : {}) });
    if (sha(observed.policy) !== sha(admission.executionBudget.policy)) {
      throw fail('BOT_SERVICE_BUDGET_CHANGED', '执行预算与原受理锚点不一致');
    }
    const snapshot = budgetSnapshot(observed, runtimeBudgetSample());
    if (!snapshot.clockComparable || !snapshot.next || snapshot.decision.promptAllowed !== true ||
        snapshot.decision.newDispatchAllowed !== true) {
      throw fail(snapshot.decision.code || 'BOT_SERVICE_BUDGET_UNVERIFIED', '执行预算未通过原锚点复核');
    }
    const nextBudget = captureRunBudget({ ...observed, clockObservation: snapshot.next });
    this.updateRun(runtime, { executionBudget: nextBudget },
      'budget:' + sha(snapshot.next));
  }

  guard(runtime) {
    if (this.closed || runtime.controller.signal.aborted) fail('ABORTED', '已停止');
    const rawThread = this.thread(runtime.spaceId, runtime.threadId);
    this.handoffs.assertThreadExecutable(runtime.spaceId, rawThread);
    if (Number.isSafeInteger(runtime.controlEpoch)) {
      const currentEpoch = Number.isSafeInteger(rawThread.controlEpoch) ? rawThread.controlEpoch : 0;
      if (currentEpoch !== runtime.controlEpoch) fail('UW_STALE_CONTROL_EPOCH', '会话控制代次在执行期间发生变化，本轮已停止');
    }
    const thread = this.threadForExecution(rawThread);
    if (!runtime.sent) this.assertVaultContinuation(thread, runtime.root);
    if (runtime.task?.delegationHistoryThreadId) {
      const source = this.profileDelegationHistory(runtime.spaceId, { botRef: runtime.task.ownerBotRef,
        projectId: thread.primaryProjectId, rootId: thread.rootId, historyThreadId: runtime.task.delegationHistoryThreadId });
      if (!runtime.task.delegationContextRefs.some(ref => ref.type === 'Thread' && ref.id === source.id &&
          ref.messageIds?.length === 1 && ref.messageIds[0] === source.messageIds[0])) {
        fail('UW_PROFILE_SESSION_UNAVAILABLE', '历史节选已变化，请重新选择');
      }
    }
    for (const proof of runtime.selectedFileProofs || []) {
      const root = this.root(runtime.spaceId, proof.rootId), canonical = fs.realpathSync(proof.path), stat = fs.statSync(canonical, { bigint: true });
      if (root.revision !== proof.rootRevision || !canonical.startsWith(root.canonicalPath + path.sep) || filesystemIdentity(stat) !== proof.filesystemIdentity || (!runtime.sent && filesystemSignature(stat) !== proof.filesystemSignature)) fail('UW_FILE_REPLACED', '文件在提交前发生变化或访问已撤销');
    }
    const current = this.resolveBoundThreadBot(runtime.spaceId, thread);
    const actual = this.describeExecution({ spaceId: runtime.spaceId, bot: current, thread });
    if (actual.configIdentity !== runtime.descriptor.configIdentity) fail('UW_EXECUTION_CHANGED', 'BOT 配置已变化，本轮停止，历史记录保持');
    if (runtime.marketKnowledgeLocalRefs?.length &&
        this.isLocalKnowledgeCurrent?.({ spaceId: runtime.spaceId, botId: current.id }, runtime.marketKnowledgeLocalRefs) !== true)
      fail('UW_EXECUTION_CHANGED', '本次引用的本地资料已变化，请重新发送。');
    if (runtime.root) {
      const root = this.root(runtime.spaceId, runtime.root.id);
      if (root.locatorRevision !== runtime.root.locatorRevision || fs.realpathSync(root.path) !== runtime.cwd) fail('UW_ROOT_CHANGED', '执行目录身份已变化');
    }
    this.guardBotService(runtime);
  }
  nativeLinkUsable(spaceId, link) {
    return link?.canResume === true && !this.blockedNativeLinks.has(nativeLinkKey(spaceId, link.id));
  }
  updateRun(runtime, patch, suffix) {
    const previous = this.read(runtime.spaceId, 'Run', runtime.runId);
    return this.put(runtime.spaceId, runtime.operationId + ':' + suffix, { ...fields(previous), ...patch }, previous);
  }
  verifiedFileProof(root, result) {
    if (typeof result.filesystemIdentity !== 'string' || typeof result.filesystemSignature !== 'string') fail('UW_FILE_IDENTITY_MISSING', '文件服务没有提供身份回执');
    const target = fs.realpathSync(path.join(root.canonicalPath, result.relativePath));
    if (!target.startsWith(root.canonicalPath + path.sep)) fail('UW_ROOT_ESCAPE', '文件已移出授权目录');
    const stat = fs.statSync(target, { bigint: true });
    if (filesystemIdentity(stat) !== result.filesystemIdentity || filesystemSignature(stat) !== result.filesystemSignature) fail('UW_FILE_REPLACED', '文件在读取后发生变化，请重新选择');
    return { rootId: root.id, rootRevision: root.revision, path: target, filesystemIdentity: result.filesystemIdentity, filesystemSignature: result.filesystemSignature };
  }
  async selectedContext(runtime) {
    const items = [], references = runtime.input.contextRefs || [];
    if (!Array.isArray(references) || references.length > 30) fail('UW_INVALID_CONTEXT', '上下文引用过多或格式错误');
    for (const source of references) {
      this.guard(runtime);
      if (source.type === 'FileRef') {
        const result = await this.files.preview({ spaceId: runtime.spaceId, rootId: source.rootId, fileId: source.id,
          expectedRevision: source.revision, line: source.line || 1, scopeRevision: 0 });
        if (result.ok === false) fail(result.code, result.message);
        const authorizedRoot = this.root(runtime.spaceId, source.rootId);
        const proof = this.verifiedFileProof(authorizedRoot, result);
        this.fileProofs.set(JSON.stringify([runtime.spaceId, source.rootId, source.id]), proof);
        (runtime.selectedFileProofs ||= []).push(proof);
        const sourceRef = { sourceType: 'file', storeId: source.rootId, nativeId: source.id };
        this.repository.putEntity({ spaceId: runtime.spaceId, operationId: runtime.operationId + ':file:' + source.id, actorRef: runtime.thread.botRef,
          entity: { type: 'FileRef', id: source.id, rootId: source.rootId, relativePath: result.relativePath, fileRevision: result.revision, digest: result.digest || sha(result.text),
            locatorEvidence: { kind: 'file-service-identity' } }, sourceRef, sourceRevision: result.revision });
        items.push({ kind: 'file_fragment', sourceRef: { sourceType: 'file', storeId: source.rootId, nativeId: source.id }, sourceRevision: source.revision,
          range: { startLine: result.lineStart, endLine: result.lineEnd }, text: result.text.slice(0, 16000), truncated: result.truncated || result.text.length > 16000, evidence: 'authorized-preview' });
      } else if (source.type === 'Thread') {
        const sourceThread = this.thread(runtime.spaceId, source.id);
        // A relation does not grant model access. Only explicitly selected
        // messages of this handoff enter this prompt, never another BOT memory.
        const messages = this.messages(runtime.spaceId, sourceThread);
        if (!Array.isArray(source.messageIds) || source.messageIds.length > 30) fail('UW_INVALID_CONTEXT', '请选择具体消息');
        for (const id of source.messageIds) {
          const message = messages.find(item => item.id === id);
          if (!message) fail('UW_CONTEXT_MISSING', '引用消息已不存在');
          items.push({ kind: 'handoff', sourceRef: { sourceType: sourceThread.messageSourceRef.sourceType === 'unified-thread' ? 'unified-message' : 'legacy-message', storeId: source.id, nativeId: id }, text: message.text.slice(0, 16000), truncated: message.text.length > 16000, evidence: 'explicit-message-handoff' });
        }
      } else fail('UW_INVALID_CONTEXT', '仅支持明确的文件片段或消息交接');
    }
    return items;
  }
  snapshot(runtime, manifest, inclusion) {
    return this.repository.appendContextSnapshot({ spaceId: runtime.spaceId, operationId: runtime.operationId + ':context:' + inclusion, actorRef: runtime.thread.botRef,
      snapshot: { runId: runtime.runId, completeness: 'complete_submitted_manifest', executorInternalContext: 'unavailable', items: manifest.items.map(item => {
        const { kind, phase, revision, ...rest } = item;
        const sourceRevision = item.sourceRevision ?? revision;
        return { ...rest, sourceKind: kind, ...(sourceRevision === undefined ? {} : { sourceRevision }), inclusion, truncated: item.truncated === true };
      }) } });
  }
  async run(runtime) {
    const { spaceId, threadId, runId, operationId, bot, thread, descriptor, controller } = runtime;
    let delegationLease = null;
    try {
      if (runtime.admissionError) throw runtime.admissionError;
      this.guard(runtime);
      const contextItems = await this.selectedContext(runtime);
      this.guard(runtime);
      const allMessages = this.messages(spaceId, thread);
      const previousNativeLink = (descriptor.transport === 'appserver' || (descriptor.adapterId === 'claude' && descriptor.transport === 'cli'))
        ? this.repository.listEntities({ spaceId, type: 'NativeSessionLink' })
          .filter(link => link.threadId === threadId && link.identity?.identitySha256 === runtime.identity.identitySha256 && this.nativeLinkUsable(spaceId, link))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null : null;
      if (thread.nativeHandoffLinkId && previousNativeLink?.id !== thread.nativeHandoffLinkId) {
        fail('UW_NATIVE_HANDOFF_LINK_CHANGED', '未找到本次交接验证过的原生会话，未开启空白会话。');
      }
      const activeChain = this.activeDelegationChain(spaceId, thread, {
        descriptor,
        rootId: runtime.root?.id || thread.rootId || null,
        cwd: runtime.cwd,
      });
      const parentNativeThreadId = previousNativeLink?.nativeSessionId ||
        (thread.nativeContinuation?.mode !== 'fork' ? thread.nativeContinuation?.nativeThreadId : null) || null;
      let openbotMcp = null;
      if (thread.openbotMcpEnabled === true) {
        this.assertAgentMcpSupported({ spaceId, thread, bot, descriptor });
        delegationLease = this.delegationRegistry.issueToken({
          spaceId,
          parentThreadId: thread.id,
          parentNativeThreadId,
          parentRunId: runId,
          rootId: runtime.root?.id || null,
          cwd: runtime.cwd,
          originBotId: bot.id,
          originAdapterId: descriptor.adapterId,
          chain: activeChain,
          depth: activeChain.length,
        });
        runtime.delegationLease = delegationLease;
        openbotMcp = {
          enabled: true,
          token: delegationLease.token,
          parentThreadId: thread.id,
          parentNativeThreadId,
          chain: [...activeChain],
        };
      }
      const turnDelegationContext = {
        spaceId,
        parentThreadId: thread.id,
        parentNativeThreadId,
        parentRunId: runId,
        rootId: runtime.root?.id || null,
        cwd: runtime.cwd,
        originBotId: bot.id,
        originAdapterId: descriptor.adapterId,
        chain: activeChain,
        depth: activeChain.length,
      };
      const historySnapshotId = thread.creationRequest?.historySource && !previousNativeLink
        ? thread.historyHandoff?.sourceSnapshotRef?.messageId : null;
      // A native persistent session already owns its history. Submit this turn's
      // explicit input/context only, and record exactly that submitted manifest.
      const kimiSource = descriptor.adapterId === 'kimi' && thread.nativeContinuation?.adapterId === 'kimi' ? thread.nativeContinuation : null;
      const claudeSource = descriptor.adapterId === 'claude' && thread.nativeContinuation?.adapterId === 'claude' ? thread.nativeContinuation : null;
      const agySource = descriptor.adapterId === 'agy' && thread.nativeContinuation?.adapterId === 'agy' ? thread.nativeContinuation : null;
      const claudeStatefulResume = Boolean(claudeSource || (descriptor.adapterId === 'claude' && descriptor.transport === 'cli' && previousNativeLink?.canResume === true));
      const messages = descriptor.transport === 'appserver' || kimiSource || claudeStatefulResume || agySource
        ? allMessages.filter(message => (message.runId === runId && message.role === 'user') ||
          (message.kind === 'history-handoff' && message.id === historySnapshotId) ||
          (message.kind === 'session-handoff' && !previousNativeLink)) : allMessages;
      const query = messages.findLast(message => message.runId === runId && message.role === 'user')?.text;
      const marketKnowledge = this.getMarketKnowledge?.({ spaceId, bot, query, includeLocal: !runtime.task?.parentWorkTaskId && !thread.primaryProjectId });
      runtime.marketKnowledgeLocalRefs = localDocumentRefs(marketKnowledge);
      let livingBriefPayload = null;
      if (thread.primaryProjectId) {
        try {
          const brief = this.getProjectLivingBrief({ spaceId, projectId: thread.primaryProjectId });
          const mountPlan = this.shouldMountLivingBrief(spaceId, thread, descriptor, brief, previousNativeLink, runId);
          if (mountPlan.mount && brief) {
            livingBriefPayload = {
              ...brief,
              crossEngineSwitch: mountPlan.crossEngineSwitch,
              promptText: formatUntrustedBriefMessage(brief)
            };
          }
        } catch (_) {}
      }
      // Lineage is optional context. A missing historical anchor or offline
      // receipt store must not prevent an otherwise authorized conversation.
      let delegationSummary = '';
      try {
        delegationSummary = taskRelations.agentDelegationText(taskRelations.workspaceProjection(this, spaceId,
          { threadId: thread.id, agent: true }));
      } catch (_) {}
      const assembleForRun = (visibleMessages, contextOptions) => assembleManifest({
        spaceId, thread, botRef: thread.botRef, bot, messages: visibleMessages, task: runtime.task, fileItems: contextItems, contextOptions, marketKnowledge, livingBrief: livingBriefPayload, delegationSummary
      });
      // M3 (OPENBOT-UPSTREAM-ADOPTION-PLAN)：对齐上游 context-compaction——提交上下文超预算时
      // 确定性折叠旧消息（原文保留在会话存储，仅压缩提交给执行器的部分）。
      const policy = this.contextCompaction || { thresholdChars: CONTEXT_COMPACTION_THRESHOLD_CHARS, keepMessages: CONTEXT_COMPACTION_KEEP_MESSAGES };
      const budgetPlan = planContextBudget(descriptor.modelCapability || null,
        { ratio: policy.triggerRatio, protocolOverheadTokens: policy.protocolOverheadTokens });
      let contextBudget = { mode: budgetPlan.mode, model: descriptor.resolvedModel || descriptor.requestedModel || null,
        capabilityDigest: budgetPlan.capabilityDigest || null, capabilitySource: budgetPlan.source || 'unknown',
        contextWindowTokens: budgetPlan.contextWindowTokens ?? null, maxOutputTokens: budgetPlan.maxOutputTokens ?? null,
        outputReserveTokens: budgetPlan.outputReserveTokens ?? null, protocolOverheadTokens: budgetPlan.protocolOverheadTokens ?? null,
        effectiveInputTokens: budgetPlan.effectiveInputTokens ?? null, triggerTokens: budgetPlan.triggerTokens ?? null,
        estimator: budgetPlan.estimator, ...(budgetPlan.fallbackReason ? { fallbackReason: budgetPlan.fallbackReason } : {}) };
      runtime.contextBudget = contextBudget;
      let submittedMessages = messages, contextCompaction = null, manifest = null;
      if (budgetPlan.mode === 'token') {
        const contextOptions = { windowTurns: Math.max(32, messages.length + 1),
          charBudget: Math.max(9000, messages.reduce((sum, message) => sum + String(message.text || '').length, 0) + 10000) };
        manifest = assembleForRun(messages, contextOptions);
        const estimatedBefore = estimateMessagesTokens(manifest.messages);
        contextBudget.estimatedBefore = estimatedBefore;
        contextBudget.estimatedAfter = estimatedBefore;
        runtime.contextBudget = contextBudget;
        if (estimatedBefore > budgetPlan.triggerTokens && descriptor.transport !== 'appserver') {
          const emptyManifest = assembleManifest({ spaceId, thread, botRef: thread.botRef, bot, messages: [], task: runtime.task, fileItems: contextItems, contextOptions, livingBrief: livingBriefPayload });
          const fixedOverhead = estimateMessagesTokens(emptyManifest.messages);
          const currentUser = [...messages].reverse().find(message => message && message.role === 'user');
          const currentUserTokens = currentUser ? estimateMessagesTokens([currentUser]) : 0;
          if (currentUserTokens + fixedOverhead > budgetPlan.hardInputTokens) throw Object.assign(new Error(
            '当前用户输入估算 ' + currentUserTokens + ' token，加上必保留规则后超过本模型有效输入预算 '
              + budgetPlan.hardInputTokens + ' token；本轮未派发，也不会截断用户输入。'),
          { code: 'CONTEXT_BUDGET_EXCEEDED', details: { currentUserTokens, fixedOverhead,
            hardInputTokens: budgetPlan.hardInputTokens, contextWindowTokens: budgetPlan.contextWindowTokens } });
          const messageBudget = Math.max(1, budgetPlan.triggerTokens - fixedOverhead);
          let compacted;
          if (currentUserTokens > messageBudget) {
            contextBudget.compactionSkipped = 'current-input-over-trigger';
          } else {
            try {
              compacted = compactContext(messages, { maxTokens: messageBudget, keepRecent: policy.keepMessages, minKeep: 2 });
            } catch (error) {
              if (error.code !== 'CONTEXT_BUDGET_EXCEEDED') throw error;
              contextBudget.compactionError = 'CONTEXT_BUDGET_EXCEEDED';
            }
          }
          if (compacted && compacted.compacted) {
            let digest = null;
            if (compacted.summary) {
              digest = { id: stableId('message', runId, 'compaction'), role: 'user', kind: 'compaction', ts: Date.now(), runId,
                text: '[Bot Studio 上下文压缩] 提交上下文超过按模型窗口计算的触发阈值：此前 ' + compacted.originalCount
                  + ' 条消息（估算 ' + compacted.estimatedBefore + ' token）已折叠，保留 ' + compacted.keptCount
                  + ' 条。最终提交估算见运行详情；原文仍在会话存储中，可随时查阅。估算不是计费用量。' };
              try {
                // 摘要必须先落 transcript：manifest 按消息标识做 unified-message 授权校验，
                // 未落库的消息会让快照事务被拒（SCOPE_DENIED）。落库失败则放弃本轮压缩。
                this.transcripts.append({ spaceId, threadId, operationId: operationId + ':compact', messages: [digest] });
                contextBudget.summaryPersisted = true;
              } catch (_) { compacted = null; contextBudget.summaryPersisted = false; }
            }
            if (compacted) {
              submittedMessages = digest ? [digest, ...compacted.messages] : compacted.messages;
              manifest = assembleForRun(submittedMessages, contextOptions);
              const compactedManifestTokens = estimateMessagesTokens(manifest.messages);
              contextCompaction = { compactedAt: new Date().toISOString(), reason: 'context-token-threshold', mode: 'token',
                model: contextBudget.model, capabilityDigest: contextBudget.capabilityDigest, capabilitySource: contextBudget.capabilitySource,
                contextWindowTokens: contextBudget.contextWindowTokens, outputReserveTokens: contextBudget.outputReserveTokens,
                protocolOverheadTokens: contextBudget.protocolOverheadTokens, effectiveInputTokens: contextBudget.effectiveInputTokens,
                triggerTokens: contextBudget.triggerTokens, estimatedBefore, estimatedAfter: compactedManifestTokens,
                messageEstimatedBefore: compacted.estimatedBefore, messageEstimatedAfter: compacted.estimatedAfter,
                estimator: compacted.estimator,
                compactedMessages: compacted.originalCount - compacted.keptCount, keptMessages: compacted.keptCount, fallbackReason: null };
              contextBudget.compactedMessages = contextCompaction.compactedMessages;
              contextBudget.keptMessages = contextCompaction.keptMessages;
              contextBudget.uncompressed = false;
              this._recordTurnCompaction(spaceId, threadId, operationId, contextCompaction);
            }
          }
        }
        if (!manifest) manifest = assembleForRun(submittedMessages, contextOptions);
        const estimatedAfter = estimateMessagesTokens(manifest.messages);
        contextBudget.estimatedBefore = estimatedBefore;
        contextBudget.estimatedAfter = estimatedAfter;
        if (contextBudget.uncompressed !== false) {
          contextBudget.uncompressed = true;
          contextBudget.compactedMessages = 0;
          contextBudget.keptMessages = messages.length;
        }
        runtime.contextBudget = contextBudget;
        if (estimatedAfter > budgetPlan.hardInputTokens) throw Object.assign(new Error(
          '上下文估算 ' + estimatedAfter + ' token，超过本模型有效输入预算 ' + budgetPlan.hardInputTokens + ' token；本轮未派发。'),
        { code: 'CONTEXT_BUDGET_EXCEEDED', details: { estimatedAfter, hardInputTokens: budgetPlan.hardInputTokens,
          contextWindowTokens: budgetPlan.contextWindowTokens, outputReserveTokens: budgetPlan.outputReserveTokens } });
      } else {
        const totalChars = messages.reduce((sum, message) => sum + String(message.text || '').length, 0);
        contextBudget.thresholdChars = policy.thresholdChars || CONTEXT_COMPACTION_THRESHOLD_CHARS;
        contextBudget.keepMessages = policy.keepMessages || CONTEXT_COMPACTION_KEEP_MESSAGES;
        contextBudget.totalChars = totalChars;
        // Keep the before/after estimates on the same manifest basis. Estimator
        // versions and locally added protocol text must not make the two values
        // look comparable when they were measured from different shapes.
        manifest = assembleForRun(messages);
        contextBudget.estimatedBefore = estimateMessagesTokens(manifest.messages);
        if (descriptor.transport !== 'appserver' && messages.length > contextBudget.keepMessages && totalChars > contextBudget.thresholdChars) {
          const kept = messages.slice(-contextBudget.keepMessages);
          const compactedMessages = messages.length - kept.length;
          const keptChars = kept.reduce((sum, message) => sum + String(message.text || '').length, 0);
          const digest = { id: stableId('message', runId, 'compaction'), role: 'user', kind: 'compaction', ts: Date.now(), runId,
            text: '[Bot Studio 上下文压缩] 提交上下文超过字符回退预算：此前 ' + compactedMessages + ' 条消息（约 ' + (totalChars - keptChars) + ' 字符）已折叠，保留最近 ' + kept.length + ' 条。原文仍在会话存储中，可随时查阅。' };
          try {
            this.transcripts.append({ spaceId, threadId, operationId: operationId + ':compact', messages: [digest] });
            submittedMessages = [digest, ...kept];
            contextBudget.submittedChars = keptChars + digest.text.length;
            contextBudget.compactedMessages = compactedMessages;
            contextBudget.keptMessages = kept.length;
            contextBudget.uncompressed = false;
            contextCompaction = { compactedAt: new Date().toISOString(), reason: 'context-threshold', mode: 'char-fallback',
              fallbackReason: contextBudget.fallbackReason, thresholdChars: contextBudget.thresholdChars, totalChars,
              submittedChars: contextBudget.submittedChars, compactedMessages, keptMessages: kept.length };
            this._recordTurnCompaction(spaceId, threadId, operationId, contextCompaction);
          } catch (_) { contextBudget.summaryPersisted = false; }
        }
        if (contextBudget.uncompressed !== false) {
          contextBudget.uncompressed = true;
          contextBudget.compactedMessages = 0;
          contextBudget.keptMessages = messages.length;
          contextBudget.submittedChars = totalChars;
        }
        if (submittedMessages !== messages) manifest = assembleForRun(submittedMessages);
        contextBudget.estimatedAfter = estimateMessagesTokens(manifest.messages);
        runtime.contextBudget = contextBudget;
      }
      runtime.contextCompaction = contextCompaction;
      runtime.manifest = manifest; this.snapshot(runtime, manifest, 'planned');
      this.updateRun(runtime, { status: 'running', startedAt: new Date().toISOString(), contextBudget: runtime.contextBudget,
        ...(runtime.contextCompaction ? { contextCompaction: runtime.contextCompaction } : {}) }, 'running');
      if (runtime.task) {
        const task = this.read(spaceId, 'WorkTask', runtime.task.id);
        this.put(spaceId, operationId + ':task-running', { ...fields(task), status: 'running' }, task);
      }
      this.guard(runtime); this.changed(spaceId);
      const onSession = async result => {
        if (thread.nativeHandoffLinkId && (result.sessionId !== previousNativeLink?.nativeSessionId || result.resumed !== true ||
            (descriptor.adapterId === 'codex' && result.environmentIdentity !== previousNativeLink.nativeEnvironmentIdentity) ||
            (descriptor.adapterId === 'claude' && (!claudeSource || result.sessionEvidence !== 'claude-cli-resume' || result.cwd !== runtime.cwd)))) {
          fail('UW_RECEIPT_IDENTITY_MISMATCH', '原生会话确认不一致，未发送本轮任务。');
        }
        if (kimiSource && (result.sessionEvidence !== 'kimi-acp-session-load' || result.sessionId !== kimiSource.nativeThreadId ||
            result.cwd !== runtime.cwd || result.resumed !== true || !['loaded', 'reused'].includes(result.sessionMode))) {
          fail('UW_RECEIPT_IDENTITY_MISMATCH', 'Kimi 没有确认原会话或工作目录，未发送任务');
        }
        if (claudeSource && (result.sessionEvidence !== 'claude-cli-resume' || result.sessionId !== claudeSource.nativeThreadId ||
            result.cwd !== runtime.cwd || result.resumed !== true || !['loaded', 'reused'].includes(result.sessionMode))) {
          fail('UW_RECEIPT_IDENTITY_MISMATCH', 'Claude Code 没有确认原会话或工作目录，未发送任务');
        }
        if (agySource && (result.sessionId !== agySource.nativeThreadId ||
            result.cwd !== runtime.cwd || result.resumed !== true || !['loaded', 'reused'].includes(result.sessionMode))) {
          fail('UW_RECEIPT_IDENTITY_MISMATCH', 'Antigravity 没有确认原会话或工作目录，未发送任务');
        }
        if (!result.sessionId) {
          this.guard(runtime);
          this.updateRun(runtime, { nativeSessionId: null, nativeSessionMode: result.sessionMode,
            modelEvidence: modelEvidence({ ...descriptor, result }), capabilities: capabilityMatrix({ ...descriptor, result }) }, 'native-unreported');
          return;
        }
        // Recording a receipt is not admission to execute. Cancellation may
        // arrive after the child emitted its native session ID; retain that
        // observed identity while still rechecking the original scope and Run.
        if (this.closed || this.active.get(runId) !== runtime) fail('UW_STALE_RECEIPT', '执行回执已不属于活动运行');
        const authorizedThread = this.thread(spaceId, threadId);
        const originalRun = this.read(spaceId, 'Run', runId);
        if (authorizedThread.botRef.id !== thread.botRef.id || originalRun.threadId !== threadId ||
            originalRun.operationId !== operationId || originalRun.sessionIdentity?.identitySha256 !== runtime.identity.identitySha256 ||
            (originalRun.nativeSessionId && originalRun.nativeSessionId !== result.sessionId)) fail('UW_RECEIPT_IDENTITY_MISMATCH', '执行回执身份不匹配');
        const linkId = stableId('session', runtime.identity.identitySha256, result.sessionId || runId);
        let link;
        try { link = this.read(spaceId, 'NativeSessionLink', linkId); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
        const previousLink = this.repository.listEntities({ spaceId, type: 'NativeSessionLink' })
          .filter(value => value.threadId === threadId && value.id !== linkId &&
            value.identity?.identitySha256 === runtime.identity.identitySha256 && this.nativeLinkUsable(spaceId, value))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        const claudeCanResume = descriptor.adapterId === 'claude' && descriptor.transport === 'cli' &&
          Boolean(result.sessionId) && ['claude-cli-init', 'claude-cli-resume'].includes(result.sessionEvidence);
        if (!link) link = this.put(spaceId, operationId + ':native-link', { type: 'NativeSessionLink', id: linkId, threadId, adapterId: descriptor.adapterId, hostId: descriptor.hostId,
          nativeSessionId: result.sessionId || null, identity: runtime.identity,
          canResume: (['acp', 'appserver'].includes(descriptor.transport) && result.adapterState?.capabilities?.loadSession === true && Boolean(result.sessionId)) || claudeCanResume,
          ...(descriptor.transport === 'appserver' ? { nativeEnvironmentIdentity: result.environmentIdentity || null, sourceNativeThreadId: result.sourceThreadId || null } : {}),
          ...(kimiSource ? { sourceNativeThreadId: kimiSource.nativeThreadId, sessionScopeId: kimiSource.sourceId } : {}),
          ...(claudeSource ? { sourceNativeThreadId: claudeSource.nativeThreadId, sessionScopeId: claudeSource.sourceId } : {}),
          ...(agySource ? { sourceNativeThreadId: agySource.nativeThreadId, sessionScopeId: agySource.sourceId } : {}),
          continuedFromLinkId: previousLink?.id || null,
          continuationMode: descriptor.transport === 'appserver' ? 'native-' + result.sessionMode
            : (kimiSource || agySource || (descriptor.adapterId === 'claude' && result.resumed === true)) ? 'native-resume'
            : previousLink ? 'openbot-submitted-context' : 'new',
          evidence: { kind: result.sessionEvidence || (agySource ? 'antigravity-acp-session-load' : (result.transport === 'cli' ? 'native-cli-response' : 'native-session-response')), observedAt: new Date().toISOString() } });
        this.updateRun(runtime, { nativeSessionLinkId: link.id, nativeSessionId: result.sessionId || null,
          nativeSessionMode: result.sessionMode, modelEvidence: modelEvidence({ ...descriptor, result }), capabilities: capabilityMatrix({ ...descriptor, result }) }, 'native-known');
        if (kimiSource || claudeSource || agySource || thread.nativeHandoffLinkId) runtime.nativeSourceConfirmed = true;
      };
      const onDispatch = evidence => {
        this.guard(runtime);
        if (evidence !== undefined) {
          if (!evidence || evidence.trusted !== true ||
              evidence.adapterId !== descriptor.adapterId || typeof evidence.evidenceRef !== 'string' || !evidence.evidenceRef) {
            fail('UW_DISPATCH_EVIDENCE_INVALID', '执行通道提交证据不完整');
          }
          const classified = botServiceContract.classifyDispatchEvidence(evidence);
          this.updateRun(runtime, { dispatchEvidence: clone(evidence) }, 'dispatch-evidence');
          if (classified.state === 'not-sent') throw fail('UW_TRUSTED_NOT_SENT', '执行通道机械边界证明未发送');
        }
        if (thread.nativeHandoffLinkId && !runtime.nativeSourceConfirmed) fail('UW_RECEIPT_IDENTITY_MISMATCH', '未确认原生会话，未发送任务。');
        if (kimiSource && !runtime.nativeSourceConfirmed) fail('UW_RECEIPT_IDENTITY_MISMATCH', '未收到原 Kimi 会话的恢复回执，未发送任务');
        if (agySource && !runtime.nativeSourceConfirmed) fail('UW_RECEIPT_IDENTITY_MISMATCH', '未收到原 Antigravity 会话的恢复回执，未发送任务');
        if (!runtime.sent) {
          this.repository.recordOperationStep({ spaceId, operationId, stepId: 'dispatch', status: 'dispatched', receipt: { runId, at: new Date().toISOString() } });
          this.snapshot(runtime, manifest, 'submitted'); runtime.sent = true;
        }
      };
      let observation = 0;
      const observedApprovals = new Map();
      runtime.executorBoundaryEntered = true;
      const result = await runWithDelegationContext(turnDelegationContext, () => this.execute({ spaceId, bot, thread, runId, taskId: runtime.task?.id, cwd: runtime.cwd,
        sessionKey: runtime.identity.sessionKey, sessionIdentity: clone(runtime.dispatchIdentity), descriptor, messages: manifest.messages, signal: controller.signal,
        tools: buildExecutorTools(this, runtime),
        previousNativeLink,
        ...(openbotMcp ? { openbotMcp } : {}),
        beforeExecute: () => this.guard(runtime), onSession, onDispatch,
        onApproval: event => {
          if (!event || !['pending', 'resolved'].includes(event.phase) ||
              typeof event.approvalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(event.approvalId)) return;
          if (this.closed || this.active.get(runId) !== runtime) return;
          const currentThread = this.thread(spaceId, threadId), currentRun = this.read(spaceId, 'Run', runId);
          if (currentThread.botRef.id !== thread.botRef.id || currentRun.threadId !== threadId ||
              currentRun.operationId !== operationId || currentRun.sessionIdentity?.identitySha256 !== runtime.identity.identitySha256) return;
          const prior = observedApprovals.get(event.approvalId);
          if (prior === 'resolved' || prior === event.phase || event.phase === 'resolved' && prior !== 'pending') return;
          if (event.phase === 'pending') {
            if (currentRun.status !== 'running') return;
            this.guard(runtime);
          }
          const decision = event.phase === 'resolved' && ['allowed', 'denied', 'canceled', 'error'].includes(event.decision) ? event.decision : null;
          if (event.phase === 'resolved' && !decision) return;
          this.repository.appendActivity({ spaceId, operationId: operationId + ':approval:' + event.approvalId + ':' + event.phase,
            actorRef: thread.botRef, event: { action: event.phase === 'pending' ? 'native_approval_requested' : 'native_approval_resolved',
              objectRef: { type: 'Run', id: runId }, runRef: { type: 'Run', id: runId },
              ...(runtime.task ? { taskRef: { type: 'WorkTask', id: runtime.task.id } } : {}),
              evidence: { kind: 'native-approval', approvalId: event.approvalId, phase: event.phase, decision,
                title: String(event.title || '').slice(0, 200), code: String(event.code || '').slice(0, 80) } } });
          observedApprovals.set(event.approvalId, event.phase);
          this.changed(spaceId);
        },
        onProtocolEvidence: evidence => {
          this.guard(runtime);
          const model = modelEvidence({ ...descriptor, result: evidence });
          this.updateRun(runtime, { modelEvidence: model }, 'model:' + (++observation));
          this.repository.appendActivity({ spaceId, operationId: operationId + ':model-event:' + observation, actorRef: thread.botRef,
            event: { action: 'executor_model_observed', objectRef: { type: 'Run', id: runId }, runRef: { type: 'Run', id: runId }, evidence: { kind: 'protocol-receipt', ...model } } });
        }
      }));
      if (claudeSource && !runtime.nativeSourceConfirmed) {
        fail('UW_RECEIPT_IDENTITY_MISMATCH', '未收到原 Claude Code 会话的恢复回执');
      }
      this.recordNativeTerminal(runtime, result);
      this.guard(runtime);
      if (!runtime.sent) fail('UW_MISSING_DISPATCH_RECEIPT', '执行通道没有提交回执');
      if (typeof result?.text !== 'string' || !result.text.trim()) fail('UW_EMPTY_RESULT', '执行器没有返回文本');
      const messageId = stableId('message', runId, 'assistant');
      this.transcripts.append({ spaceId, threadId, operationId: operationId + ':output', messages: [{ id: messageId, role: 'bot', text: result.text, ts: Date.now(), runId }] });
      this.updateRun(runtime, { status: 'done', endedAt: new Date().toISOString(), outputMessageId: messageId, modelEvidence: modelEvidence({ ...descriptor, result }),
        ...(descriptor.transport === 'appserver' ? { nativeTurnId: result.turnId || null, nativeTurnStatus: result.nativeTurnStatus || null,
          nativeConfiguredModel: result.configuredModel || null, nativeSessionMode: result.sessionMode } : {}),
        capabilities: capabilityMatrix({ ...descriptor, result }), usage: result.usage || null }, 'done');
      if (runtime.task) {
        const task = this.read(spaceId, 'WorkTask', runtime.task.id);
        this.put(spaceId, operationId + ':task-review', { ...fields(task), status: 'awaiting_review' }, task);
      }
      this.repository.recordOperationStep({ spaceId, operationId, stepId: 'result', status: 'confirmed', receipt: { runId, messageId, outputDigest: sha(result.text) } });
      // The confirmed operation receipt plus the original transcript row above
      // are the only durable proof of host delivery; model prose alone is not.
      this.updateRun(runtime, { outputStatus: 'committed' }, 'output-committed');
      runtime.executionConfirmed = true;
      try {
        const returnReceipt = this.returnDelegatedResult(runtime, messageId);
        if (returnReceipt) this.updateRun(runtime, { ...returnReceipt, returnStatus: 'returned' }, 'returned');
      } catch (error) {
        this.updateRun(runtime, { returnStatus: 'needs_repair', returnError: { code: error.code || 'UW_RETURN_FAILED', message: String(error.message).slice(0, 1000) } }, 'return-failed');
      }
    } catch (error) {
      try { this.recordNativeTerminal(runtime, error, true); } catch (_) { /* Preserve original execution failure. */ }
      if (runtime.executionConfirmed) { runtime.persistenceError = error.code || 'UW_RETURN_FAILED'; return; }
      const canceled = controller.signal.aborted || error.code === 'ABORTED';
      try {
        let recovery = error.contextRecovery && error.contextRecovery.reason === 'CONTEXT_WINDOW_EXCEEDED'
          ? { ...error.contextRecovery } : null;
        if (recovery && recovery.terminal === true && descriptor.transport === 'appserver') {
          const link = this.repository.listEntities({ spaceId, type: 'NativeSessionLink' })
            .filter(value => value.threadId === threadId && value.identity?.identitySha256 === runtime.identity.identitySha256 &&
              this.nativeLinkUsable(spaceId, value))
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          if (link) {
            try {
              this.put(spaceId, operationId + ':native-invalidated', { ...fields(link), canResume: false,
                invalidatedAt: new Date().toISOString(), invalidationReason: 'CONTEXT_WINDOW_EXCEEDED',
                invalidatedByRunId: runId }, link);
              recovery = { ...recovery, detached: true, detachedAt: new Date().toISOString(),
                previousNativeSessionId: link.nativeSessionId, nextSessionMode: 'new-codex-thread', persistence: 'confirmed' };
            } catch (linkError) {
              this.blockedNativeLinks.add(nativeLinkKey(spaceId, link.id));
              runtime.persistenceError = linkError.code || 'UW_PERSISTENCE_FAILED';
              recovery = { ...recovery, detached: false, persistence: 'failed',
                blockedNativeSessionLinkId: link.id,
                persistenceError: { code: linkError.code || 'UW_PERSISTENCE_FAILED' } };
            }
          }
        }
        const terminalOverflow = !!recovery && recovery.terminal === true;
        const unknownOverflow = !!recovery && recovery.terminal !== true;
        const outcomeUnknown = recovery ? !terminalOverflow
          : ['appserver', 'agui'].includes(descriptor.transport) && typeof error.outcomeUnknown === 'boolean' ? error.outcomeUnknown : runtime.sent;
        const status = canceled ? 'canceled' : terminalOverflow ? 'failed' : unknownOverflow ? 'needs_review'
          : outcomeUnknown ? 'needs_review' : 'failed';
        const failureMessage = contextRecoveryMessage(recovery, descriptor.transport)
          || executorFlavors.turnFailureMessage(executorFlavors.flavorFor(descriptor), error,
            String(error.message).slice(0, 1000), descriptor.resolvedModel || null);
        this.updateRun(runtime, { status, endedAt: new Date().toISOString(),
          error: { code: error.code || 'UW_EXECUTION_FAILED',
            message: failureMessage.slice(0, 1000) },
          outcomeUnknown, ...(recovery ? { contextRecovery: recovery } : {}),
          ...(runtime.contextBudget ? { contextBudget: runtime.contextBudget } : {}),
          ...(runtime.contextCompaction ? { contextCompaction: runtime.contextCompaction } : {}),
          ...(descriptor.transport === 'appserver' && error.nativeEvidence ? {
            nativeTurnId: error.nativeEvidence.turnId || null, nativeTurnStatus: error.nativeTurnStatus || null,
            nativeConfiguredModel: error.nativeEvidence.configuredModel || null, usage: error.nativeEvidence.usage || null
          } : {}) }, 'failure');
        if (runtime.task) {
          const task = this.read(spaceId, 'WorkTask', runtime.task.id);
          this.put(spaceId, operationId + ':task-failed', { ...fields(task), status: canceled ? 'canceled' : outcomeUnknown ? 'waiting_input' : 'failed' }, task);
        }
        this.repository.recordOperationStep({ spaceId, operationId, stepId: 'failure', status: outcomeUnknown ? 'needs_review' : 'failed',
          receipt: { runId, code: error.code || 'UW_EXECUTION_FAILED',
          ...(!runtime.executorBoundaryEntered && !runtime.sent && !outcomeUnknown ? { externalDispatch: false } : {}),
          ...(recovery ? { contextRecovery: recovery.reason, terminal: recovery.terminal === true } : {}) } });
      } catch (persistError) { runtime.persistenceError = persistError.code || 'UW_PERSISTENCE_FAILED'; }
    } finally {
      try { delegationLease?.revoke(); } catch (_) {}
      this.releaseRuntime(runtime);
      try { this.changed(spaceId); } catch (_) {}
    }
  }
  releaseRuntime(runtime) {
    if (!runtime) return;
    try { runtime.worktreeLease?.release(); } catch (_) {}
    if (this.active.get(runtime.runId) === runtime) this.active.delete(runtime.runId);
    const lane = runtime.spaceId + ':' + runtime.threadId;
    if (this.threadRuns.get(lane) === runtime.runId) this.threadRuns.delete(lane);
  }
  async close({ timeoutMs = 10000 } = {}) {
    if (this.closed) return;
    this.closing = true;
    for (const run of this.active.values()) run.controller.abort();
    let timer;
    try {
      await Promise.race([Promise.allSettled([...this.active.values()].map(run => run.promise)), new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('任务尚未确认停止，请重试退出'), { code: 'UW_STOP_PENDING' })), timeoutMs); })]);
      if (this.codexHistory) await this.codexHistory.close();
      if (this.agentHistory) await this.agentHistory.close();
      await Promise.allSettled(this.historyRetirements);
      await this.files.close(); this.messageProjectionCache.clear(); this.repository.close(); this.closed = true;
      this._unregisterWorktreeConflictChecker?.();
    } finally { clearTimeout(timer); }
  }
}

module.exports = { UnifiedWorkspaceService, stableId, fields, inspectWorktree };
