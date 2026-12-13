'use strict';

// Owner CLI/MCP headless settings control-plane: routes external owner
// configuration requests through Bot Studio's audited AG-Set host while
// enforcing a fail-closed two-tier approval boundary and issuing durable
// idempotent cryptographic receipts.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createAgentSettingsHost } = require('./agent-settings-host');
const { SETTINGS_CAPABILITIES } = require('./agent-settings-service');
const { readClassSettings } = require('./bot-settings-state');
const { primaryIdentity } = require('./primary-identity');
const { writeJson, validBotId } = require('./persistence');

const RECEIPT_SCHEMA = 'openbot.settings-receipt/1';
const LEDGER_SCHEMA = 'openbot.settings-receipt-ledger/1';
const LEDGER_FILE_NAME = 'settings-receipts.json';
const MAX_RECEIPTS = 500;
const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Tier 1: non-destructive, non-credential, non-privilege-escalating owner
// actions that may execute directly over the authenticated local owner bridge.
// bot.create / bot.create-with-executor are allowed directly ONLY when neither
// toolsEnabled nor containerEnabled is requested as true.
const OWNER_DIRECT_ACTIONS = Object.freeze(new Set([
  'bot.create',
  'bot.create-with-executor',
  'bot.hide',
  'bot.restore',
  'skills.add',
  'skills.update',
  'skills.remove',
  'skills.share',
  'files.read',
  'files.import',
  'files.remove',
  'files.share',
  'companion.set-enabled',
  'appearance.theme',
  'appearance.language',
  'appearance.chat-typography',
  'cli.configure',
  'connections.select',
  'connections.summary-model',
  'magpie.enable',
  'magpie.disable',
  'magpie.sync',
  'magpie.use-model',
  'memory.summarize',
]));

function fail(code, message, extra = {}) {
  throw Object.assign(new Error(message), { code, ...extra });
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
}

function canonicalValue(value, depth = 0) {
  if (depth > 16) return '[MAX_DEPTH]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalValue(item, depth + 1));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalValue(value[key], depth + 1);
  }
  return out;
}

function sha256Hex(value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(canonicalValue(value));
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

function sanitizeBridgeResult(value, depth = 0) {
  if (depth > 12) return '[过深]';
  if (typeof value === 'string') return value.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]');
  if (Array.isArray(value)) return value.slice(0, 500).map(item => sanitizeBridgeResult(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
      if (/api.?key|token|secret|password|authorization|credential|^auth$|^login$|^keys$|^env$/i.test(key)) {
        if (typeof item === 'boolean' && /^has/i.test(key)) out[key] = item;
        continue;
      }
      out[key] = sanitizeBridgeResult(item, depth + 1);
    }
    return out;
  }
  return value;
}

function isOwnerDirectDetail(detail) {
  const action = String(detail?.action || '');
  if (!OWNER_DIRECT_ACTIONS.has(action)) return false;
  if (action === 'bot.create' || action === 'bot.create-with-executor') {
    const args = detail?.arguments;
    if (args?.toolsEnabled === true || args?.containerEnabled === true) return false;
  }
  return true;
}

const CAPABILITY_MAP = new Map(SETTINGS_CAPABILITIES.map(item => [item.id, item]));

function bridgeTierForCapability(item) {
  if (!item || typeof item !== 'object') return 'desktop-confirm';
  const cap = CAPABILITY_MAP.get(item.id) || item;
  if (cap.operation === 'read' && cap.sensitive !== true) return 'read-only';
  if (OWNER_DIRECT_ACTIONS.has(cap.id)) return 'owner-direct';
  if (cap.adapter !== 'ownerAction' && cap.sensitive !== true) return 'owner-direct';
  return 'desktop-confirm';
}

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) {
    fail('PRIVATE_STATE_REQUIRED', 'CLI 桥目录权限不安全，必须仅当前用户可访问。', { httpStatus: 500 });
  }
}

function createCliBridgeSettings(options = {}) {
  const {
    home,
    getState,
    commitState,
    getOrganization = () => null,
    getWorkspaceService,
    config,
    pluginManager,
    ownerAction,
    desktopApprove,
    audit,
    assertOpen = () => {},
    clock = Date.now,
  } = options;

  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0') ||
      typeof getState !== 'function' || typeof commitState !== 'function') {
    fail('SETTINGS_HOST_INVALID', 'CLI 设置控制平面缺少合法的宿主适配器。', { httpStatus: 500 });
  }

  const hostHome = path.resolve(home);
  const bridgeDir = path.join(hostHome, 'cli-bridge');
  const receiptFile = path.join(bridgeDir, LEDGER_FILE_NAME);
  const receipts = new Map();
  const inFlight = new Set();
  const bridgeRuns = new Map();

  function loadLedger() {
    if (!fs.existsSync(receiptFile)) return;
    const stat = fs.lstatSync(receiptFile);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > MAX_LEDGER_BYTES) {
      fail('PRIVATE_STATE_REQUIRED', '设置回执账本权限或大小异常。', { httpStatus: 500 });
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
      const list = Array.isArray(parsed?.receipts) ? parsed.receipts : [];
      for (const entry of list.slice(-MAX_RECEIPTS)) {
        if (entry && typeof entry === 'object' && REQUEST_ID_RE.test(entry.requestId || '')) {
          receipts.set(entry.requestId, entry);
        }
      }
    } catch (_) {
      // Ignore corrupt trailing receipt ledger rather than blocking host startup.
    }
  }

  function saveLedger() {
    privateDirectory(bridgeDir);
    while (receipts.size > MAX_RECEIPTS) {
      const oldest = receipts.keys().next().value;
      if (oldest === undefined) break;
      receipts.delete(oldest);
    }
    writeJson(receiptFile, {
      schema: LEDGER_SCHEMA,
      version: 1,
      updatedAt: clock(),
      receipts: Array.from(receipts.values()),
    });
    fs.chmodSync(receiptFile, 0o600);
  }

  loadLedger();

  const settingsHost = createAgentSettingsHost({
    home: hostHome,
    getState,
    commitState,
    getOrganization,
    getWorkspaceService,
    config,
    pluginManager,
    ownerAction,
    assertOpen,
    audit: async event => {
      if (typeof audit === 'function') {
        await audit(event);
      }
    },
    approve: async (detail, ctx) => {
      const bridgeMeta = (ctx?.runId && bridgeRuns.get(ctx.runId)) || null;
      if (isOwnerDirectDetail(detail)) {
        if (bridgeMeta) bridgeMeta.approvalMode = 'owner-direct';
        return { approved: true };
      }
      if (bridgeMeta) bridgeMeta.approvalMode = 'desktop-confirm';
      if (bridgeMeta?.allowDesktopApproval !== true) {
        fail(
          'SETTINGS_DESKTOP_APPROVAL_REQUIRED',
          `高风险设置操作 "${detail?.action || 'unknown'}" 需要桌面端人工确认（未传入 allowDesktopApproval: true，已按无头安全策略拒绝）。`,
          { httpStatus: 403 }
        );
      }
      if (typeof desktopApprove !== 'function') {
        fail('SETTINGS_APPROVAL_REQUIRED', '当前宿主未接入桌面端交互确认通道，无法批准高风险设置。', { httpStatus: 403 });
      }
      const answer = await desktopApprove(detail, ctx);
      const approved = answer === true || answer?.approved === true;
      if (!approved) {
        fail('SETTINGS_APPROVAL_DENIED', '用户未在桌面端批准此高风险设置变更。', { httpStatus: 403 });
      }
      return { approved: true };
    },
  });

  function resolveOwnerActor() {
    assertOpen();
    const state = getState();
    const primary = primaryIdentity(state);
    if (primary.primaryStatus !== 'ready' || !primary.primaryBotId) {
      fail('SETTINGS_PRIMARY_UNAVAILABLE', '当前 Bot Studio 未配置主脑 Bot，无法执行拥有者设置控制平面操作。', { httpStatus: 409 });
    }
    return { botId: primary.primaryBotId, spaceId: null, mode: 'private' };
  }

  function actorDeps() {
    const actor = resolveOwnerActor();
    const runId = `cli_settings_${crypto.randomUUID()}`;
    return {
      actor,
      runId,
      deps: settingsHost.depsFor(actor, { runId }),
    };
  }

  function validateRequestId(requestId) {
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
      fail('INVALID_ARGUMENT', 'requestId 必须是小写 UUID v4。', { httpStatus: 400 });
    }
    return requestId;
  }

  function checkIdempotency(requestId, payloadHash) {
    if (inFlight.has(requestId)) {
      fail('SETTINGS_REQUEST_IN_FLIGHT', `请求 ${requestId} 正在处理中，请稍后使用 openbot_settings_receipt 查询回执。`, { httpStatus: 409 });
    }
    if (!receipts.has(requestId)) return null;
    const existing = receipts.get(requestId);
    if (existing.payloadSha256 !== payloadHash) {
      fail('SETTINGS_REQUEST_CONFLICT', 'requestId 已被不同的设置参数占用，请使用新的 UUID v4 或沿用原参数查询回执。', { httpStatus: 409 });
    }
    return {
      ok: existing.status === 'committed',
      ...(existing.status !== 'committed'
        ? {
          code: existing.errorCode || 'SETTINGS_REJECTED',
          message: existing.errorMessage || '原设置请求未提交。',
        }
        : {}),
      receipt: { ...existing, idempotentReplay: true },
    };
  }

  function safeReadClassRevision(botId) {
    if (!validBotId(botId)) return null;
    try {
      return readClassSettings(getState(), botId).revision;
    } catch (_) {
      return null;
    }
  }

  function buildAndPersistReceipt({
    requestId,
    operation,
    actionId,
    target,
    botId = null,
    spaceId = null,
    actorBotId,
    approvalMode,
    status,
    errorCode = null,
    errorMessage = null,
    beforeRevision = null,
    afterRevision = null,
    payloadSha256,
    result = null,
    auditRecorded = false,
    startedAt,
    committedAt,
  }) {
    const sanitizedResult = result === null ? null : sanitizeBridgeResult(result);
    const receipt = {
      schema: RECEIPT_SCHEMA,
      receiptId: 'setrcpt_' + sha256Hex(`${requestId}:${committedAt}`).slice(0, 24),
      requestId,
      channel: 'cli-bridge-control-plane',
      presentation: 'headless-receipt',
      operation,
      actionId,
      target,
      botId: botId || null,
      spaceId: spaceId || null,
      actor: { kind: 'owner', botId: actorBotId },
      approvalMode,
      status,
      errorCode,
      errorMessage,
      beforeRevision: Number.isSafeInteger(beforeRevision) ? beforeRevision : null,
      afterRevision: Number.isSafeInteger(afterRevision) ? afterRevision : null,
      payloadSha256,
      result: sanitizedResult,
      resultSha256: sha256Hex(sanitizedResult),
      auditRecorded: Boolean(auditRecorded),
      startedAt,
      committedAt,
      durationMs: Math.max(0, committedAt - startedAt),
      idempotentReplay: false,
    };
    receipts.delete(requestId);
    receipts.set(requestId, receipt);
    saveLedger();
    return receipt;
  }

  async function describe(input = {}) {
    if (!isPlainObject(input)) fail('SETTINGS_INVALID', 'describe 参数必须是对象。', { httpStatus: 400 });
    const clean = {};
    for (const key of ['domain', 'offset', 'limit', 'actionId', 'query']) {
      if (input[key] !== undefined) clean[key] = input[key];
    }
    const { deps } = actorDeps();
    const res = await deps.settingsDescribe(clean, {});
    const items = Array.isArray(res?.items)
      ? res.items.map(item => ({ ...item, bridgeTier: bridgeTierForCapability(item) }))
      : [];
    return { ...res, items };
  }

  async function read(input = {}) {
    if (!isPlainObject(input)) fail('SETTINGS_INVALID', 'read 参数必须是对象。', { httpStatus: 400 });
    const clean = {};
    for (const key of ['target', 'botId', 'spaceId']) {
      if (input[key] !== undefined) clean[key] = input[key];
    }
    const { deps } = actorDeps();
    return deps.settingsRead(clean, {});
  }

  async function runMutatingOperation({
    requestId,
    operation,
    actionId,
    target,
    botId,
    spaceId,
    beforeRevision,
    payloadForHash,
    allowDesktopApproval = false,
    initialApprovalMode = 'owner-direct',
    run,
    resolveAfter,
  }) {
    validateRequestId(requestId);
    if (allowDesktopApproval !== undefined && typeof allowDesktopApproval !== 'boolean') {
      fail('SETTINGS_INVALID', 'allowDesktopApproval 必须是布尔值。', { httpStatus: 400 });
    }
    const payloadSha256 = sha256Hex(payloadForHash);
    const replay = checkIdempotency(requestId, payloadSha256);
    if (replay) {
      if (!replay.ok) {
        const httpStatus = ['SETTINGS_DESKTOP_APPROVAL_REQUIRED', 'SETTINGS_APPROVAL_REQUIRED', 'SETTINGS_APPROVAL_DENIED', 'SETTINGS_SCOPE_DENIED'].includes(replay.code) ? 403 : 409;
        fail(replay.code, replay.message, { httpStatus, receipt: replay.receipt });
      }
      return replay;
    }

    const { actor, runId, deps } = actorDeps();
    const startedAt = clock();
    const bridgeMeta = { allowDesktopApproval: allowDesktopApproval === true, approvalMode: initialApprovalMode };
    bridgeRuns.set(runId, bridgeMeta);
    inFlight.add(requestId);
    try {
      const result = await run(deps);
      const committedAt = clock();
      const after = typeof resolveAfter === 'function' ? resolveAfter(result) : {};
      const status = result?.cancelled === true ? 'cancelled' : result?.ok === false ? 'rejected' : 'committed';
      const receipt = buildAndPersistReceipt({
        requestId,
        operation,
        actionId,
        target: after.target ?? target,
        botId: after.botId ?? botId ?? null,
        spaceId: after.spaceId ?? spaceId ?? null,
        actorBotId: actor.botId,
        approvalMode: bridgeMeta.approvalMode || initialApprovalMode,
        status,
        errorCode: status === 'committed' ? null : (typeof result?.code === 'string' ? result.code : status === 'cancelled' ? 'SETTINGS_CANCELLED' : 'SETTINGS_REJECTED'),
        errorMessage: status === 'committed' ? null : (typeof result?.message === 'string' ? result.message : null),
        beforeRevision,
        afterRevision: after.afterRevision ?? null,
        payloadSha256,
        result,
        auditRecorded: result?.auditWarning !== true,
        startedAt,
        committedAt,
      });
      if (status !== 'committed') {
        return {
          ok: false,
          code: receipt.errorCode,
          message: receipt.errorMessage || '设置操作未提交。',
          receipt,
        };
      }
      return { ok: true, receipt };
    } catch (error) {
      const committedAt = clock();
      const code = typeof error?.code === 'string' ? error.code : 'SETTINGS_BRIDGE_ERROR';
      const receipt = buildAndPersistReceipt({
        requestId,
        operation,
        actionId,
        target,
        botId: botId ?? null,
        spaceId: spaceId ?? null,
        actorBotId: actor.botId,
        approvalMode: bridgeMeta.approvalMode || initialApprovalMode,
        status: code === 'ABORTED' ? 'cancelled' : 'rejected',
        errorCode: code,
        errorMessage: String(error?.message || code),
        beforeRevision,
        afterRevision: null,
        payloadSha256,
        result: null,
        auditRecorded: false,
        startedAt,
        committedAt,
      });
      if (error && typeof error === 'object') {
        error.receipt = receipt;
      }
      throw error;
    } finally {
      bridgeRuns.delete(runId);
      inFlight.delete(requestId);
    }
  }

  async function update(input = {}) {
    if (!isPlainObject(input)) fail('SETTINGS_INVALID', 'update 参数必须是对象。', { httpStatus: 400 });
    const allowed = ['requestId', 'target', 'botId', 'spaceId', 'expectedRevision', 'patch', 'bindings', 'allowDesktopApproval'];
    if (Object.keys(input).some(key => !allowed.includes(key))) {
      fail('SETTINGS_INVALID', 'settings update 包含不支持的字段。', { httpStatus: 400 });
    }
    const targetKind = input.target || 'class';
    const settingsInput = {};
    for (const key of ['target', 'botId', 'spaceId', 'expectedRevision', 'patch', 'bindings']) {
      if (input[key] !== undefined) settingsInput[key] = input[key];
    }
    const beforeRevision = Number.isSafeInteger(input.expectedRevision) ? input.expectedRevision : null;
    return runMutatingOperation({
      requestId: input.requestId,
      operation: 'settings.update',
      actionId: `${targetKind}.update`,
      target: targetKind,
      botId: typeof input.botId === 'string' ? input.botId : null,
      spaceId: typeof input.spaceId === 'string' ? input.spaceId : null,
      beforeRevision,
      allowDesktopApproval: input.allowDesktopApproval,
      initialApprovalMode: 'owner-direct',
      payloadForHash: { operation: 'settings.update', ...settingsInput, allowDesktopApproval: input.allowDesktopApproval === true },
      run: (deps, ctx) => deps.settingsUpdate(settingsInput, ctx),
      resolveAfter: result => ({
        target: result?.target || targetKind,
        botId: result?.botId ?? (typeof input.botId === 'string' ? input.botId : null),
        spaceId: result?.spaceId ?? (typeof input.spaceId === 'string' ? input.spaceId : null),
        afterRevision: Number.isSafeInteger(result?.revision) ? result.revision : null,
      }),
    });
  }

  async function importSettings(input = {}) {
    if (!isPlainObject(input)) fail('SETTINGS_INVALID', 'import 参数必须是对象。', { httpStatus: 400 });
    const allowed = ['requestId', 'target', 'botId', 'spaceId', 'expectedRevision', 'json', 'sourceBotId', 'allowDesktopApproval'];
    if (Object.keys(input).some(key => !allowed.includes(key))) {
      fail('SETTINGS_INVALID', 'settings import 仅支持内联 json，不支持 url 或未授权字段。', { httpStatus: 400 });
    }
    if (input.json === undefined) {
      fail('SETTINGS_INVALID', 'headless settings import 需要提供 json 对象。', { httpStatus: 400 });
    }
    const targetKind = input.target || 'class';
    const settingsInput = {};
    for (const key of ['target', 'botId', 'spaceId', 'expectedRevision', 'json', 'sourceBotId']) {
      if (input[key] !== undefined) settingsInput[key] = input[key];
    }
    const beforeRevision = Number.isSafeInteger(input.expectedRevision) ? input.expectedRevision : null;
    return runMutatingOperation({
      requestId: input.requestId,
      operation: 'settings.import',
      actionId: `${targetKind}.import`,
      target: targetKind,
      botId: typeof input.botId === 'string' ? input.botId : null,
      spaceId: typeof input.spaceId === 'string' ? input.spaceId : null,
      beforeRevision,
      allowDesktopApproval: input.allowDesktopApproval,
      initialApprovalMode: 'owner-direct',
      payloadForHash: { operation: 'settings.import', ...settingsInput, allowDesktopApproval: input.allowDesktopApproval === true },
      run: (deps, ctx) => deps.settingsImport(settingsInput, ctx),
      resolveAfter: result => ({
        target: result?.target || targetKind,
        botId: result?.botId ?? (typeof input.botId === 'string' ? input.botId : null),
        spaceId: result?.spaceId ?? (typeof input.spaceId === 'string' ? input.spaceId : null),
        afterRevision: Number.isSafeInteger(result?.revision) ? result.revision : null,
      }),
    });
  }

  async function action(input = {}) {
    if (!isPlainObject(input)) fail('SETTINGS_INVALID', 'action 参数必须是对象。', { httpStatus: 400 });
    const allowed = ['requestId', 'actionId', 'args', 'allowDesktopApproval'];
    if (Object.keys(input).some(key => !allowed.includes(key))) {
      fail('SETTINGS_INVALID', 'settings action 包含不支持的字段。', { httpStatus: 400 });
    }
    if (typeof input.actionId !== 'string' || !input.actionId.trim()) {
      fail('SETTINGS_INVALID', 'actionId 不能为空。', { httpStatus: 400 });
    }
    const actionId = input.actionId.trim();
    const args = input.args === undefined ? {} : input.args;
    if (!isPlainObject(args)) {
      fail('SETTINGS_INVALID', 'args 必须是普通 JSON 对象。', { httpStatus: 400 });
    }
    const targetBotId = typeof args.botId === 'string' ? args.botId : null;
    const beforeRevision = targetBotId ? safeReadClassRevision(targetBotId) : null;
    const cap = CAPABILITY_MAP.get(actionId);
    const initialMode = isOwnerDirectDetail({ action: actionId, arguments: args })
      ? 'owner-direct'
      : (cap && cap.operation === 'read' && cap.sensitive !== true ? 'read-only' : 'desktop-confirm');

    return runMutatingOperation({
      requestId: input.requestId,
      operation: 'settings.action',
      actionId,
      target: 'owner-action',
      botId: targetBotId,
      spaceId: null,
      beforeRevision,
      allowDesktopApproval: input.allowDesktopApproval,
      initialApprovalMode: initialMode,
      payloadForHash: { operation: 'settings.action', actionId, args, allowDesktopApproval: input.allowDesktopApproval === true },
      run: deps => deps.settingsAction({ actionId, args }, {}),
      resolveAfter: result => {
        const resolvedBotId = typeof result?.botId === 'string' && result.botId
          ? result.botId
          : (actionId === 'bot.create' && typeof result?.id === 'string' ? result.id : targetBotId);
        let afterRevision = null;
        if (Number.isSafeInteger(result?.settingsRevision)) {
          afterRevision = result.settingsRevision;
        } else if (Number.isSafeInteger(result?.revision)) {
          afterRevision = result.revision;
        } else if (resolvedBotId) {
          afterRevision = safeReadClassRevision(resolvedBotId);
        }
        return {
          botId: resolvedBotId,
          afterRevision,
        };
      },
    });
  }

  function getReceipt(requestId) {
    validateRequestId(requestId);
    const found = receipts.get(requestId);
    if (!found) {
      fail('SETTINGS_RECEIPT_NOT_FOUND', `未找到请求 ${requestId} 对应的设置回执。`, { httpStatus: 404 });
    }
    return { ...found };
  }

  function listReceipts({ limit = 20 } = {}) {
    const n = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, 100) : 20;
    return Array.from(receipts.values()).slice(-n).reverse().map(entry => ({ ...entry }));
  }

  return Object.freeze({
    receiptFile,
    describe,
    read,
    update,
    importSettings,
    action,
    getReceipt,
    listReceipts,
  });
}

module.exports = {
  createCliBridgeSettings,
  OWNER_DIRECT_ACTIONS,
  RECEIPT_SCHEMA,
};
