'use strict';

const { randomUUID } = require('node:crypto');
const { executorBindingFromBot, assertFixedExecutorSelection } = require('./executor-catalog');
const { projectBotCapabilityManifest, makeCodeError } = require('./dsh-concept-manifest');
const { DEEPSEEK_L2_ENDPOINTS, redactSecrets } = require('./deepseek-l2-tools');
const { inspectDshWorkbench, runDshWorkbenchAction } = require('./dsh-workbench');
const { inspectDshSpecialization, runDshVerticalTask } = require('./dsh-vertical');
const { inspectDshCapabilities } = require('./dsh-agent');
const { canonical, sha256Hex, createDelegationTaskReceipt, verifyDelegationTaskReceipt } = require('./task-receipt');

const HEX64_RE = /^[a-f0-9]{64}$/;
const L2_BRIDGE_TOOL_MAP = Object.freeze({
  l2_search: 'search',
  l2_fetch: 'fetch',
  l2_v1_search: 'search',
  l2_v1_fetch: 'fetch',
  l2_ocr: 'ocr',
  l2_asr: 'asr',
  l2_tts: 'tts',
});
const BRIDGE_DELEGATION_TOOL = 'delegate_to_dsh_bot';
const ALLOWED_BRIDGE_TOOL_IDS = Object.freeze([...Object.keys(L2_BRIDGE_TOOL_MAP), BRIDGE_DELEGATION_TOOL]);

function assertDshPluginExecutor(bot, { instanceId = null } = {}) {
  const binding = executorBindingFromBot(bot);
  if (binding.executorId !== 'dsh') {
    throw makeCodeError(
      'DSH_PLUGIN_FLOW_UNAVAILABLE',
      `Executor "${binding.executorId}" cannot invoke DSH plugin flows directly.`,
    );
  }
  if (typeof instanceId === 'string' && instanceId.trim()) {
    throw makeCodeError(
      'DSH_INSTANCE_TEXT_ONLY',
      'Instance-scoped DSH runtime execution is text-only and forbids plugin/workbench flows.',
    );
  }
  return binding;
}

/**
 * Create an IPC-ready main-process controller connecting inspectDshWorkbench, runDshWorkbenchAction,
 * inspectDshSpecialization, runDshVerticalTask, and Five-State capability manifests.
 *
 * @param {object} [deps]
 */
function createDshStudioWorkbenchController(deps = {}) {
  const inspectWorkbench = deps.inspectWorkbench || inspectDshWorkbench;
  const runWorkbenchAction = deps.runWorkbenchAction || runDshWorkbenchAction;
  const inspectSpecialization = deps.inspectSpecialization || inspectDshSpecialization;
  const runVerticalTask = deps.runVerticalTask || runDshVerticalTask;
  const inspectCapabilities = deps.inspectCapabilities || inspectDshCapabilities;
  const checkApproval = typeof deps.checkApproval === 'function' ? deps.checkApproval : null;
  const resolveCallModel = typeof deps.resolveCallModel === 'function' ? deps.resolveCallModel : null;

  const botLocks = new Map();
  const nonceCache = new Map();
  const maxNonceEntries = 256;

  function withBotLock(botId, task) {
    const key = String(botId || '__default__');
    const prev = botLocks.get(key) || Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = next.then(
      () => { if (botLocks.get(key) === cleanup) botLocks.delete(key); },
      () => { if (botLocks.get(key) === cleanup) botLocks.delete(key); },
    );
    botLocks.set(key, cleanup);
    return next;
  }

  function rememberNonce(nonceKey, result) {
    if (nonceCache.size >= maxNonceEntries) {
      const oldest = nonceCache.keys().next().value;
      nonceCache.delete(oldest);
    }
    nonceCache.set(nonceKey, result);
  }

  async function getStudioWorkbenchView(options = {}) {
    assertDshPluginExecutor(options.bot, { instanceId: options.instanceId });
    const forward = { ...options };
    delete forward.bot;
    delete forward.invokedToolIds;
    delete forward.blockedReasons;
    delete forward.installChannels;

    const inventory = await inspectCapabilities(forward);
    let specialization = null;
    try {
      specialization = await inspectSpecialization(forward);
    } catch (error) {
      if (error?.code !== 'VERTICAL_SPECIALIZATION_REQUIRED') throw error;
    }
    const manifest = projectBotCapabilityManifest({
      bot: options.bot,
      inventory,
      invokedToolIds: options.invokedToolIds,
      blockedReasons: options.blockedReasons,
      installChannels: options.installChannels,
      instanceId: options.instanceId,
    });

    return Object.freeze({
      botId: inventory.botId,
      workbench: inventory.workbench,
      specialization,
      manifest,
    });
  }

  async function executeStudioWorkbenchAction(options = {}) {
    assertDshPluginExecutor(options.bot, { instanceId: options.instanceId });
    const botId = String(options.botId || options.bot?.id || '');
    if (!botId) {
      throw makeCodeError('DSH_REQUEST_INVALID', 'botId is required for Studio workbench actions');
    }
    if (typeof options.workbenchRevision !== 'string' || !HEX64_RE.test(options.workbenchRevision)) {
      throw makeCodeError('DSH_WORKBENCH_REVISION_INVALID', 'workbenchRevision must be a 64-character lowercase hex digest');
    }
    if (typeof options.panelId !== 'string' || !options.panelId.trim() ||
        typeof options.actionId !== 'string' || !options.actionId.trim()) {
      throw makeCodeError('DSH_REQUEST_INVALID', 'panelId and actionId are required');
    }

    const nonceKey = typeof options.actionNonce === 'string' && options.actionNonce.trim()
      ? `${botId}:${options.workbenchRevision}:${options.panelId}:${options.actionId}:${options.actionNonce.trim()}`
      : null;

    return withBotLock(botId, async () => {
      if (nonceKey && nonceCache.has(nonceKey)) {
        return nonceCache.get(nonceKey);
      }

      const forward = { ...options, botId };
      delete forward.bot;
      delete forward.actionNonce;

      const inspectOpts = { ...forward };
      delete inspectOpts.workbenchRevision;
      delete inspectOpts.panelId;
      delete inspectOpts.actionId;
      delete inspectOpts.arguments;

      const currentWorkbench = await inspectWorkbench(inspectOpts);
      if (!currentWorkbench || currentWorkbench.revision !== options.workbenchRevision) {
        throw makeCodeError(
          'DSH_WORKBENCH_STALE',
          'Workbench revision does not match current Bot snapshot',
        );
      }

      if (checkApproval) {
        const decision = await checkApproval({
          botId,
          workbenchRevision: options.workbenchRevision,
          panelId: options.panelId,
          actionId: options.actionId,
          arguments: options.arguments ?? {},
          actionNonce: options.actionNonce ?? null,
          approved: options.approved,
          confirmInHost: options.confirmInHost === true,
          ipcUntrusted: options.ipcUntrusted === true,
        });
        if (decision !== true && (!decision || decision.allowed !== true)) {
          throw makeCodeError('DSH_WORKBENCH_APPROVAL_REQUIRED', 'Host approval required for workbench action');
        }
        const rechecked = await inspectWorkbench(inspectOpts);
        if (!rechecked || rechecked.revision !== options.workbenchRevision) {
          throw makeCodeError('DSH_WORKBENCH_STALE', 'Workbench revision changed during approval');
        }
      }

      const result = await runWorkbenchAction(forward);
      if (nonceKey && result && result.ok === true) {
        rememberNonce(nonceKey, result);
      }
      return result;
    });
  }

  async function executeStudioVerticalTask(options = {}) {
    assertDshPluginExecutor(options.bot, { instanceId: options.instanceId });
    if (options.ipcUntrusted === true && options.callModel !== undefined) {
      throw makeCodeError('DSH_IPC_FUNCTION_FORBIDDEN', 'Renderer IPC payload must not supply callModel functions');
    }
    if (typeof options.taskId !== 'string' || !options.taskId.trim()) {
      throw makeCodeError('DSH_REQUEST_INVALID', 'taskId is required for vertical task execution');
    }

    const hostCallModel = typeof options.callModel === 'function'
      ? options.callModel
      : resolveCallModel
        ? await resolveCallModel({
          bot: options.bot,
          botId: options.botId || options.bot?.id,
          taskId: options.taskId,
          input: options.input,
          allowedTools: options.allowedTools,
        })
        : null;

    if (typeof hostCallModel !== 'function') {
      throw makeCodeError('DSH_VERTICAL_MODEL_UNAVAILABLE', 'Host callModel shim is required for vertical task execution');
    }

    const forward = { ...options, callModel: hostCallModel };
    delete forward.bot;
    delete forward.ipcUntrusted;
    return runVerticalTask(forward);
  }

  async function inspectStudioVertical(options = {}) {
    assertDshPluginExecutor(options.bot, { instanceId: options.instanceId });
    if (options.ipcUntrusted === true && options.callModel !== undefined) {
      throw makeCodeError('DSH_IPC_FUNCTION_FORBIDDEN', 'Renderer IPC payload must not supply callModel functions');
    }
    const forward = { ...options };
    delete forward.bot;
    delete forward.ipcUntrusted;
    return inspectSpecialization(forward);
  }

  return Object.freeze({
    getStudioWorkbenchView,
    executeStudioWorkbenchAction,
    executeStudioVerticalTask,
    inspectStudioVertical,
    getWorkbenchView: getStudioWorkbenchView,
    executeWorkbenchAction: executeStudioWorkbenchAction,
    inspectVertical: inspectStudioVertical,
    runVertical: executeStudioVerticalTask,
  });
}

/**
 * Create host-mediated Codex x DSH complementarity bridge without invoking any DSH agent loop.
 * Re-validates fixed executor binding and tool allowlist on BOTH construction and every invocation.
 *
 * @param {object} options
 */
function createCodexDshBridgeTools({
  bot,
  getBot = null,
  selection = {},
  getSelection = null,
  allowedBridgeTools = [],
  l2Client = null,
  sendBotTask = null,
  checkDelegationApproval = null,
  allowedRecipientBotIds = null,
  maxHops = 3,
  delegationState = null,
  delegationReceipts = null,
  onStateChanged = null,
  ipcUntrusted = false,
} = {}) {
  const resolveBot = () => (typeof getBot === 'function' ? getBot() : bot);
  const resolveSelection = () => (typeof getSelection === 'function' ? getSelection() : selection);

  function verifyFixedBinding() {
    const currentBot = resolveBot();
    const binding = executorBindingFromBot(currentBot);
    if (binding.executorId === 'dsh') {
      throw makeCodeError('EXECUTOR_FIXED_BINDING', 'Codex DSH bridge is reserved for non-DSH fixed executors');
    }
    assertFixedExecutorSelection(binding, resolveSelection());
    return { currentBot, binding };
  }

  const initial = verifyFixedBinding();
  const initialSet = new Set(Array.isArray(allowedBridgeTools) ? allowedBridgeTools : []);
  for (const id of initialSet) {
    if (!ALLOWED_BRIDGE_TOOL_IDS.includes(id)) {
      throw makeCodeError('CODEX_BRIDGE_TOOL_UNSUPPORTED', `Unsupported Codex bridge tool: ${id}`);
    }
  }

  const recipientAllowSet = Array.isArray(allowedRecipientBotIds)
    ? new Set(allowedRecipientBotIds.map(String))
    : null;
  const stateStore = delegationState && typeof delegationState === 'object' ? delegationState : {};
  const receiptCache = stateStore.receipts instanceof Map
    ? stateStore.receipts
    : (delegationReceipts instanceof Map ? delegationReceipts : new Map());
  const lineageByBotId = stateStore.lineageByBotId instanceof Map ? stateStore.lineageByBotId : new Map();
  const recordsByReceiptId = stateStore.recordsByReceiptId instanceof Map ? stateStore.recordsByReceiptId : new Map();

  function isDirectDshPluginAttempt(toolName) {
    return typeof toolName === 'string' && (
      toolName.startsWith('dsh_workbench:')
      || toolName.startsWith('dsh_plugin:')
      || toolName.startsWith('dsh_vertical:')
      || toolName === 'runDshWorkbenchAction'
      || toolName === 'runDshVerticalTask'
      || toolName === 'runDshAgent'
    );
  }

  async function invokeTool(toolName, args = {}) {
    const { currentBot, binding } = verifyFixedBinding();

    if (isDirectDshPluginAttempt(toolName)) {
      throw makeCodeError(
        'DSH_PLUGIN_FLOW_UNAVAILABLE',
        `Fixed executor "${binding.executorId}" cannot execute DSH plugin/workbench flows directly; use delegate_to_dsh_bot.`,
      );
    }
    if (!ALLOWED_BRIDGE_TOOL_IDS.includes(toolName)) {
      throw makeCodeError('DSH_PLUGIN_FLOW_UNAVAILABLE', `Unknown or DSH-only tool "${String(toolName)}" rejected on bridge`);
    }

    const activeAllowSet = new Set(
      Array.isArray(args.overrideBridgeTools)
        ? [] // Caller arguments cannot dynamically widen bridge allowlist
        : Array.from(initialSet),
    );
    if (!activeAllowSet.has(toolName)) {
      throw makeCodeError('CODEX_BRIDGE_TOOL_UNAUTHORIZED', `Bridge tool "${toolName}" is not enabled for this Bot`);
    }

    if (Object.hasOwn(L2_BRIDGE_TOOL_MAP, toolName)) {
      if (!l2Client || typeof l2Client.invoke !== 'function') {
        throw makeCodeError('DSH_L2_CLIENT_UNAVAILABLE', 'Host DeepSeek L2 tool client is not configured');
      }
      const l2Kind = L2_BRIDGE_TOOL_MAP[toolName];
      if (!Object.hasOwn(DEEPSEEK_L2_ENDPOINTS, l2Kind)) {
        throw makeCodeError('DSH_L2_TOOL_UNSUPPORTED', `Unsupported L2 endpoint ${l2Kind}`);
      }
      try {
        return await l2Client.invoke(l2Kind, args, {
          botId: currentBot.id,
          bot: currentBot,
          profileId: currentBot?.deepseekL2?.profileId || currentBot?.providerId || null,
        });
      } catch (error) {
        throw makeCodeError(error?.code || 'DSH_L2_TOOL_ERROR', redactSecrets(error?.message || 'L2 tool invocation failed'));
      }
    }

    // Cross-Bot asynchronous delegation via TaskReceipt (never spawns inline DSH agent loop)
    if (typeof sendBotTask !== 'function') {
      throw makeCodeError('BOT_DELEGATION_UNAVAILABLE', 'Host sendBotTask bridge is not configured');
    }
    const targetBotId = typeof args.targetBotId === 'string' ? args.targetBotId.trim() : '';
    if (!targetBotId || (recipientAllowSet && !recipientAllowSet.has(targetBotId))) {
      throw makeCodeError('BOT_DELEGATION_TARGET_FORBIDDEN', `Target Bot "${targetBotId}" is not permitted for cross-Bot delegation`);
    }
    if (currentBot?.id && targetBotId === currentBot.id) {
      throw makeCodeError('DELEGATION_SELF_LOOP_FORBIDDEN', `Bot "${currentBot.id}" cannot delegate a task to itself`);
    }

    const parentReceiptId = typeof args.parentReceiptId === 'string' && args.parentReceiptId.trim()
      ? args.parentReceiptId.trim()
      : null;
    const parentRecord = parentReceiptId ? recordsByReceiptId.get(parentReceiptId) || null : null;
    if (parentReceiptId && !parentRecord && ipcUntrusted) {
      throw makeCodeError('DELEGATION_PARENT_UNKNOWN', `Unknown parent delegation receipt: ${parentReceiptId}`);
    }
    const inboundLineage = currentBot?.id ? (lineageByBotId.get(String(currentBot.id)) || null) : null;
    const callerVisited = Array.isArray(args.visitedBotIds) ? args.visitedBotIds.map(String) : [];
    const effectiveVisited = new Set([
      ...(Array.isArray(parentRecord?.visitedBotIds) ? parentRecord.visitedBotIds.map(String) : []),
      ...(Array.isArray(inboundLineage?.visitedBotIds) ? inboundLineage.visitedBotIds.map(String) : []),
      ...(currentBot?.id ? [String(currentBot.id)] : []),
      ...callerVisited,
    ]);
    if (effectiveVisited.has(targetBotId)) {
      throw makeCodeError('DELEGATION_CYCLE_FORBIDDEN', `Target Bot "${targetBotId}" is already in the delegation chain`);
    }

    const effectiveMaxHops = Number.isInteger(maxHops) && maxHops > 0 ? maxHops : 3;
    const hostBaseHop = Math.max(
      Number.isInteger(parentRecord?.hopCount) ? parentRecord.hopCount : 0,
      Number.isInteger(inboundLineage?.hopCount) ? inboundLineage.hopCount : 0,
    );
    const callerBaseHop = Number.isInteger(args.hopCount) && args.hopCount >= 0 ? args.hopCount : 0;
    const hopCount = Math.max(hostBaseHop, callerBaseHop) + 1;
    if (hopCount > effectiveMaxHops) {
      throw makeCodeError('DELEGATION_HOP_LIMIT_EXCEEDED', `Delegation hop count ${hopCount} exceeds maxHops (${effectiveMaxHops})`);
    }

    const idempotencyKey = typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim()
      ? args.idempotencyKey.trim()
      : `${currentBot.id || 'codex'}:${targetBotId}:${randomUUID()}`;
    const scopedKey = `${currentBot.id || 'codex'}::${idempotencyKey}`;
    const taskText = typeof args.task === 'string' ? args.task.trim() : '';
    const requestDigest = sha256Hex(canonical({
      fromBotId: currentBot.id || null,
      targetBotId,
      task: taskText,
      input: args.input ?? {},
    }));

    const existingEntry = receiptCache.get(scopedKey) || receiptCache.get(idempotencyKey);
    if (existingEntry) {
      const existingReceipt = existingEntry.receipt || existingEntry;
      const storedDigest = existingEntry.requestDigest || null;
      if (storedDigest && storedDigest !== requestDigest) {
        throw makeCodeError('BRIDGE_IDEMPOTENCY_CONFLICT', 'Idempotency key already used for a different delegation payload');
      }
      const verifiedExisting = verifyDelegationTaskReceipt(existingReceipt);
      if (!verifiedExisting.ok || !verifiedExisting.verified) {
        throw makeCodeError(verifiedExisting.code || 'TASK_RECEIPT_INVALID', 'Stored delegation receipt failed verification');
      }
      return existingReceipt;
    }

    if (typeof checkDelegationApproval === 'function') {
      const approval = await checkDelegationApproval({
        fromBotId: currentBot.id || null,
        targetBotId,
        task: args.task,
        input: args.input ?? {},
        idempotencyKey,
        approved: args.approved === true,
        explicitlyRejected: args.approved === false,
        confirmInHost: args.confirmInHost === true,
        ipcUntrusted: ipcUntrusted === true,
      });
      if (approval !== true && (!approval || approval.allowed !== true)) {
        throw makeCodeError(
          approval?.code || 'BOT_DELEGATION_APPROVAL_REQUIRED',
          approval?.reason === 'USER_CANCELED'
            ? 'Delegation canceled by user'
            : 'Host approval required for cross-Bot delegation',
        );
      }
    }

    const nextVisited = Array.from(new Set([...effectiveVisited, targetBotId]));
    const delivery = await sendBotTask({
      fromBotId: currentBot.id || null,
      targetBotId,
      task: args.task,
      input: args.input ?? {},
      idempotencyKey,
      hopCount,
      maxHops: effectiveMaxHops,
      visitedBotIds: nextVisited,
    });

    const receipt = createDelegationTaskReceipt({
      kind: 'delegation',
      receiptId: `receipt_${randomUUID().replace(/-/g, '')}`,
      correlationId: delivery?.correlationId || `corr_${randomUUID().replace(/-/g, '')}`,
      status: delivery?.status || 'accepted',
      fromBotId: currentBot.id || null,
      targetBotId,
      idempotencyKey,
      hopCount,
      maxHops: effectiveMaxHops,
      fileSha256: typeof delivery?.fileSha256 === 'string' ? delivery.fileSha256 : null,
      acceptedAt: new Date().toISOString(),
    });
    const verification = verifyDelegationTaskReceipt(
      receipt,
      typeof delivery?.fileSha256 === 'string' && delivery.fileSha256
        ? { expectedFileSha256: delivery.fileSha256 }
        : {},
    );
    if (!verification.ok || !verification.verified) {
      throw makeCodeError(verification.code || 'TASK_RECEIPT_INVALID', 'Delegation receipt failed host verification');
    }

    receiptCache.set(scopedKey, { requestDigest, receipt });
    recordsByReceiptId.set(receipt.receiptId, {
      receiptId: receipt.receiptId,
      hopCount,
      visitedBotIds: nextVisited,
      fromBotId: currentBot.id || null,
      targetBotId,
    });
    lineageByBotId.set(targetBotId, {
      hopCount,
      visitedBotIds: nextVisited,
      lastReceiptId: receipt.receiptId,
      receiptId: receipt.receiptId,
    });
    if (typeof onStateChanged === 'function') {
      await onStateChanged({
        receipts: receiptCache,
        recordsByReceiptId,
        lineageByBotId,
      });
    }
    return receipt;
  }

  function describeCapabilities() {
    return Object.freeze({
      executorId: initial.binding.executorId,
      activeBridgeTools: Object.freeze(Array.from(initialSet)),
      allowedRecipientBotIds: Object.freeze(Array.from(recipientAllowSet || [])),
      blockedDshPluginFlows: Object.freeze({
        reasonCode: 'DSH_PLUGIN_FLOW_UNAVAILABLE',
        directDshAgentLoop: false,
      }),
    });
  }

  return Object.freeze({
    invokeTool,
    describeCapabilities,
  });
}

function serializeCodexDshBridgeState(state = {}) {
  return {
    version: 1,
    receipts: Array.from(state.receipts instanceof Map ? state.receipts.entries() : []).slice(-500),
    recordsByReceiptId: Array.from(state.recordsByReceiptId instanceof Map ? state.recordsByReceiptId.entries() : []).slice(-500),
    lineageByBotId: Array.from(state.lineageByBotId instanceof Map ? state.lineageByBotId.entries() : []).slice(-200),
  };
}

function hydrateCodexDshBridgeState(parsed = null) {
  const nextState = {
    receipts: new Map(),
    recordsByReceiptId: new Map(),
    lineageByBotId: new Map(),
  };
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return nextState;
  const hydratedReceiptIds = new Set();
  for (const [scopedKey, entry] of Array.isArray(parsed.receipts) ? parsed.receipts : []) {
    if (typeof scopedKey !== 'string' || !scopedKey.trim() || !entry?.receipt) continue;
    const verified = verifyDelegationTaskReceipt(entry.receipt);
    if (verified.ok && verified.verified) {
      const frozenReceipt = Object.freeze({ ...entry.receipt });
      nextState.receipts.set(scopedKey, {
        requestDigest: typeof entry.requestDigest === 'string' ? entry.requestDigest : null,
        receipt: frozenReceipt,
      });
      if (typeof frozenReceipt.receiptId === 'string' && frozenReceipt.receiptId.trim()) {
        hydratedReceiptIds.add(frozenReceipt.receiptId.trim());
      }
    }
  }
  for (const [receiptId, record] of Array.isArray(parsed.recordsByReceiptId) ? parsed.recordsByReceiptId : []) {
    if (typeof receiptId === 'string' && receiptId.trim()
      && record && typeof record === 'object'
      && typeof record.fromBotId === 'string' && record.fromBotId.trim()
      && typeof record.targetBotId === 'string' && record.targetBotId.trim()
      && Number.isSafeInteger(record.hopCount) && record.hopCount >= 1 && record.hopCount <= 32
      && Array.isArray(record.visitedBotIds) && record.visitedBotIds.every(id => typeof id === 'string' && id.trim())
      && hydratedReceiptIds.has(receiptId.trim())) {
      nextState.recordsByReceiptId.set(receiptId.trim(), {
        receiptId: receiptId.trim(),
        hopCount: record.hopCount,
        visitedBotIds: record.visitedBotIds.map(id => id.trim()),
        fromBotId: record.fromBotId.trim(),
        targetBotId: record.targetBotId.trim(),
      });
    }
  }
  for (const [botId, lineage] of Array.isArray(parsed.lineageByBotId) ? parsed.lineageByBotId : []) {
    const lastReceiptId = typeof lineage?.lastReceiptId === 'string' && lineage.lastReceiptId.trim()
      ? lineage.lastReceiptId.trim()
      : (typeof lineage?.receiptId === 'string' && lineage.receiptId.trim() ? lineage.receiptId.trim() : '');
    if (typeof botId === 'string' && botId.trim()
      && lineage && typeof lineage === 'object'
      && lastReceiptId
      && Number.isSafeInteger(lineage.hopCount) && lineage.hopCount >= 0 && lineage.hopCount <= 32
      && Array.isArray(lineage.visitedBotIds) && lineage.visitedBotIds.every(id => typeof id === 'string' && id.trim())
      && hydratedReceiptIds.has(lastReceiptId)) {
      nextState.lineageByBotId.set(botId.trim(), {
        hopCount: lineage.hopCount,
        visitedBotIds: lineage.visitedBotIds.map(id => id.trim()),
        lastReceiptId,
        receiptId: lastReceiptId,
      });
    }
  }
  return nextState;
}

module.exports = {
  ALLOWED_BRIDGE_TOOL_IDS,
  createDshStudioWorkbenchController,
  createCodexDshBridgeTools,
  serializeCodexDshBridgeState,
  hydrateCodexDshBridgeState,
};
