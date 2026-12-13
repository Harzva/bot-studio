'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { digest } = require('./bot-service-contract');
const { assertNoSecretLiterals, redactSecrets } = require('./deepseek-l2-tools');
const { executorBindingFromBot } = require('./executor-catalog');
const { validBotId, writeJson } = require('./persistence');
const { checkAbort, failure, invalidExtraValue, validateExtraSchema } = require('./tools');
const { MAX_APP_DETAIL_BYTES, createAppDetailStore } = require('./result-payload-guard');

const SCHEMA = 'openbot.dsh2agent/1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REVISION = /^[0-9a-f]{64}$/;
const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PANEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ACTION_FIELDS = ['requestId', 'botId', 'workbenchRevision', 'panelId', 'actionId', 'arguments'];
const STATUS = new Set(['accepted', 'completed', 'failed', 'canceled', 'unknown']);
const PRIVATE_FIELDS = /^(?:__proto__|constructor|prototype|modulePath|bundlePath|pluginCatalog|configuration|config|environment|privateKey)$/i;
const JSON_LIMIT = 32 * 1024;
const MAX_ACTIVE = 4;
const UNKNOWN_TOOL_RESULTS = new Set([
  'TIMEOUT', 'ABORTED', 'DSH_PLUGIN_RESULT_INVALID', 'DSH_WORKBENCH_ACTION_INCOMPLETE', 'DSH2AGENT_ACTION_FAILED',
]);

function plain(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function title(value) {
  return typeof value === 'string' && value.trim() && value.length <= 300 && !/[\x00-\x1f\x7f\p{Bidi_Control}]/u.test(value);
}

function boundedJson(value, limit = JSON_LIMIT) {
  const text = JSON.stringify(value, (key, item) => {
    if ((typeof item === 'object' && item !== null && !Array.isArray(item) && !plain(item)) ||
        ['undefined', 'function', 'symbol', 'bigint'].includes(typeof item) ||
        (typeof item === 'number' && !Number.isFinite(item)) || PRIVATE_FIELDS.test(key)) {
      throw failure('仅允许公开的 JSON 数据。', 'INVALID_ARGUMENT');
    }
    return item;
  });
  if (!text || Buffer.byteLength(text) > limit) throw failure('工作台数据超过大小上限。', 'INVALID_ARGUMENT');
  const parsed = JSON.parse(text);
  assertNoSecretLiterals(parsed, 'workbench');
  if (redactSecrets(text) !== text) throw failure('工作台数据包含私有内容。', 'INVALID_ARGUMENT');
  return parsed;
}

function normalizeRequest(value) {
  if (!plain(value) || Object.keys(value).length !== ACTION_FIELDS.length ||
      !ACTION_FIELDS.every(key => Object.hasOwn(value, key)) ||
      typeof value.requestId !== 'string' || !UUID.test(value.requestId) ||
      !validBotId(value.botId) || typeof value.workbenchRevision !== 'string' || !REVISION.test(value.workbenchRevision) ||
      typeof value.panelId !== 'string' || !PANEL_ID.test(value.panelId) ||
      typeof value.actionId !== 'string' || !ACTION_ID.test(value.actionId) || !plain(value.arguments)) {
    throw failure('需要完整的工作台动作请求，不接受调用方审批字段。', 'INVALID_ARGUMENT');
  }
  return boundedJson(value);
}

function normalizeScope(scope) {
  if (scope === undefined) return undefined;
  const { consumerBotId, providerBotId, signal, guard } = scope || {};
  if (!validBotId(consumerBotId) || !validBotId(providerBotId) ||
      (signal !== undefined && !(signal instanceof AbortSignal)) || (guard !== undefined && typeof guard !== 'function')) {
    throw failure('需要有效的工作台调用范围。', 'DSH2AGENT_SCOPE_DENIED');
  }
  return { consumerBotId, providerBotId, signal, guard };
}

function matchesScope(receipt, scope) {
  return receipt.consumerBotId === scope?.consumerBotId && (!scope || receipt.botId === scope.providerBotId);
}

function publicAction(action) {
  if (typeof action?.id !== 'string' || !ACTION_ID.test(action.id) || !title(action.title) || typeof action.tool !== 'string' ||
      !/^[a-z][a-z0-9_]{0,99}$/.test(action.tool) || action.inputSchema?.type !== 'object') return null;
  try {
    const { id, title, tool, inputSchema } = boundedJson(action);
    validateExtraSchema(inputSchema);
    return { id, title, tool, inputSchema };
  } catch (_) {
    return null;
  }
}

function projectView(value, botId) {
  if (value?.botId !== botId || typeof value.revision !== 'string' || !REVISION.test(value.revision) || !Array.isArray(value.panels)) {
    throw failure('宿主未能解析工作台。', 'DSH2AGENT_WORKBENCH_UNAVAILABLE');
  }
  const panels = value.panels.flatMap(panel => {
    if (typeof panel?.id !== 'string' || !PANEL_ID.test(panel.id) || !title(panel.title) || !Array.isArray(panel.actions)) return [];
    const actions = panel.actions.map(publicAction).filter(Boolean);
    return actions.length ? [{ id: panel.id, title: panel.title, actions }] : [];
  });
  return boundedJson({ schema: SCHEMA, botId, revision: value.revision, panels });
}

function selectAction(view, request) {
  if (view.revision !== request.workbenchRevision) throw failure('工作台修订已变更。', 'DSH_WORKBENCH_STALE');
  const action = view.panels.find(panel => panel.id === request.panelId)?.actions.find(item => item.id === request.actionId);
  if (!action) throw failure('该动作当前不可用。', 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
  const issue = invalidExtraValue(action.inputSchema, request.arguments);
  if (issue) throw failure(issue, 'BAD_ARGS');
  return action;
}

function projectResult(data, detailScope = null, detailStore = null) {
  if (data === undefined) return {};
  try {
    const result = boundedJson(data, MAX_APP_DETAIL_BYTES);
    if (Buffer.byteLength(JSON.stringify(result, null, 2)) <= JSON_LIMIT) return { result };
    if (detailStore && detailScope) {
      const stored = detailStore.put(result, { scope: detailScope });
      if (stored) {
        return { resultOmitted: true, detailHandle: stored.handle, byteLength: stored.byteLength };
      }
    }
    return { resultOmitted: true };
  }
  catch (_) { return { resultOmitted: true }; }
}

function codeOf(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'DSH2AGENT_ACTION_FAILED';
}

function authorityDigest(bot) {
  return digest([
    executorBindingFromBot(bot), bot.executorBinding?.revision ?? null, bot.executorBinding?.generation ?? null,
    bot.settingsRevision ?? null, bot.permissionRevision ?? null, bot.toolsEnabled === true,
  ]);
}

function fsyncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function createDsh2AgentWorkbench(options = {}) {
  const {
    directory,
    getBot,
    inspect,
    execute,
    approve,
    assertOpen = () => {},
    track = promise => promise,
    detailStore: providedDetailStore,
  } = options;
  if (!path.isAbsolute(directory) || [getBot, inspect, execute, approve, assertOpen, track].some(fn => typeof fn !== 'function')) {
    throw failure('工作台需要本机宿主。', 'DSH2AGENT_INVALID_HOST');
  }
  const active = new Map();
  const detailStore = providedDetailStore || createAppDetailStore();
  const ownsDetailStore = options.detailStore === undefined;
  let closed = false;

  function ready(signal, guard) {
    checkAbort(signal);
    if (closed) throw failure('工作台已关闭。', 'SERVICE_CLOSED');
    assertOpen();
    const authorized = guard?.();
    if (authorized && typeof authorized.then === 'function') {
      Promise.resolve(authorized).catch(() => {});
      throw failure('工作台授权检查必须同步完成。', 'ASYNC_EXECUTION_GUARD');
    }
    if (authorized === false) throw failure('当前 Bot 的工作台授权已撤销。', 'DSH2AGENT_SCOPE_DENIED');
    checkAbort(signal);
  }

  function localBot(botId) {
    if (!validBotId(botId)) throw failure('需要明确的 Bot ID。', 'INVALID_ARGUMENT');
    const bot = getBot(botId);
    if (!bot || bot.id !== botId) throw failure('找不到指定 Bot。', 'BOT_NOT_FOUND');
    if ((bot.executionLocation ?? 'local') !== 'local' || executorBindingFromBot(bot).executorId !== 'dsh') {
      throw failure('该 Bot 无法运行本机 DSH 工作台动作。', 'DSH_PLUGIN_FLOW_UNAVAILABLE');
    }
    return bot;
  }

  function receiptPath(requestId) {
    if (typeof requestId !== 'string' || !UUID.test(requestId)) throw failure('无效的原请求 ID。', 'INVALID_ARGUMENT');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077)) throw failure('工作台回执目录权限不安全。', 'DSH2AGENT_JOURNAL_INVALID');
    return path.join(directory, requestId + '.json');
  }

  function readReceipt(file, requestId) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > JSON_LIMIT * 4) throw new Error('Invalid receipt file');
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const receipt = record?.receipt;
      if (receipt?.schema !== SCHEMA || receipt.requestId !== requestId || !validBotId(receipt.botId) ||
          (Object.hasOwn(receipt, 'consumerBotId') && !validBotId(receipt.consumerBotId)) ||
          typeof receipt.workbenchRevision !== 'string' || !REVISION.test(receipt.workbenchRevision) ||
          typeof receipt.panelId !== 'string' || !PANEL_ID.test(receipt.panelId) ||
          typeof receipt.actionId !== 'string' || !ACTION_ID.test(receipt.actionId) ||
          !Number.isSafeInteger(receipt.updatedAt) || !STATUS.has(receipt.status) ||
          typeof record.requestDigest !== 'string' || !REVISION.test(record.requestDigest)) {
        throw new Error('Invalid receipt data');
      }
      const { schema, botId, consumerBotId, workbenchRevision, panelId, actionId, status, updatedAt } = receipt;
      const receiptDetailScope = consumerBotId ? { consumerBotId, providerBotId: botId } : { owner: true, providerBotId: botId };
      const outcome = status === 'completed'
        ? (receipt.resultOmitted === true
          ? {
            resultOmitted: true,
            ...(typeof receipt.detailHandle === 'string' && detailStore.has(receipt.detailHandle, { scope: receiptDetailScope })
              ? { detailHandle: receipt.detailHandle, ...(Number.isSafeInteger(receipt.byteLength) ? { byteLength: receipt.byteLength } : {}) }
              : {}),
          }
          : projectResult(receipt.result))
        : status === 'accepted' ? {} : { code: codeOf(receipt) };
      return { requestDigest: record.requestDigest, receipt: { schema, requestId, botId, workbenchRevision,
        panelId, actionId, status, updatedAt, ...outcome,
        ...(consumerBotId ? { consumerBotId } : {}),
        ...(status === 'failed' && receipt.effectMayHaveStarted === true ? { effectMayHaveStarted: true } : {}) } };
    } catch (error) {
      if (error?.code === 'ENOENT' && !fs.existsSync(file + '.bak')) return null;
      throw failure('无法核对原工作台回执。', 'DSH2AGENT_JOURNAL_INVALID');
    }
  }

  function publicReceipt(receipt) {
    if (receipt.status === 'accepted' && !active.has(receipt.requestId)) {
      return { ...receipt, status: 'unknown', code: 'DSH2AGENT_RESTART_UNKNOWN' };
    }
    return receipt;
  }

  async function list(botId, callerScope) {
    const scope = normalizeScope(callerScope);
    ready(scope?.signal, scope?.guard);
    if (scope && scope.providerBotId !== botId) {
      throw failure('工作台提供者不在当前授权范围。', 'DSH2AGENT_SCOPE_DENIED');
    }
    const view = await inspect(localBot(botId), { ownOnly: scope?.consumerBotId === botId });
    ready(scope?.signal, scope?.guard);
    return projectView(view, botId);
  }

  function status(requestId, callerScope) {
    const scope = normalizeScope(callerScope);
    ready(scope?.signal, scope?.guard);
    const record = readReceipt(receiptPath(requestId), requestId);
    if (!record || (scope && !matchesScope(record.receipt, scope))) {
      throw failure('找不到原工作台回执。', 'DSH2AGENT_REQUEST_NOT_FOUND');
    }
    return publicReceipt(record.receipt);
  }

  async function deliver(request, signal, scope) {
    let effect = false;
    try {
      ready(signal, scope?.guard);
      const bindingDigest = authorityDigest(localBot(request.botId));
      const argumentsDigest = digest(request.arguments);
      const verifyLive = () => {
        ready(signal, scope?.guard);
        const bot = localBot(request.botId);
        if (authorityDigest(bot) !== bindingDigest) throw failure('Bot 执行器绑定或权限已变更。', 'EXECUTOR_FIXED_BINDING');
        return bot;
      };
      const originalView = await list(request.botId, scope);
      verifyLive();
      const original = selectAction(originalView, request);
      const approved = await approve({ ...request, arguments: structuredClone(request.arguments), signal,
        ...(scope ? { consumerBotId: scope.consumerBotId } : {}) });
      ready(signal, scope?.guard);
      if (approved !== true) {
        return { status: 'canceled', code: 'DSH_WORKBENCH_APPROVAL_CANCELED' };
      }
      const latestView = await list(request.botId, scope);
      const bot = verifyLive();
      const latest = selectAction(latestView, request);
      if (digest(latest) !== digest(original)) throw failure('动作声明已变更。', 'DSH_WORKBENCH_STALE');
      let toolApproved = false;
      const result = await execute({
        ...request, arguments: structuredClone(request.arguments), bot, signal, ownOnly: scope?.consumerBotId === request.botId,
        approve(tool) {
          verifyLive();
          checkAbort(tool.signal);
          toolApproved = !toolApproved && tool.name === original.tool && digest(tool.args) === argumentsDigest;
          return toolApproved;
        },
        onExecutionBoundary(boundary) {
          verifyLive();
          if (boundary.kind === 'harness-start' && !effect) return;
          if (!toolApproved || effect || boundary.kind !== 'tool-effect' || boundary.toolName !== original.tool) {
            throw failure('工具与已核准动作不一致。', 'DSH2AGENT_TOOL_MISMATCH');
          }
          effect = true;
        },
      });
      if (result?.ok === true && effect && result.botId === request.botId &&
          result.workbenchRevision === request.workbenchRevision && result.panelId === request.panelId && result.actionId === request.actionId) {
        const detailScope = scope
          ? { consumerBotId: scope.consumerBotId, providerBotId: scope.providerBotId }
          : { owner: true, providerBotId: request.botId };
        return { status: 'completed', ...projectResult(result.data, detailScope, detailStore) };
      }
      checkAbort(signal);
      const code = codeOf({ code: result?.code });
      if (result?.actionApplied || (effect && UNKNOWN_TOOL_RESULTS.has(code))) {
        return { status: 'unknown', code };
      }
      return { status: 'failed', code, ...(effect ? { effectMayHaveStarted: true } : {}) };
    } catch (error) {
      return { status: effect ? 'unknown' : signal.aborted ? 'canceled' : 'failed', code: codeOf(error) };
    }
  }

  async function invoke(input, callerScope) {
    const scope = normalizeScope(callerScope);
    ready(scope?.signal, scope?.guard);
    const request = normalizeRequest(input);
    const requestDigest = digest(request);
    const { requestId, botId, workbenchRevision, panelId, actionId } = request;
    if (scope && botId !== scope.providerBotId) {
      throw failure('工作台请求的提供者不在当前授权范围。', 'DSH2AGENT_SCOPE_DENIED');
    }
    const file = receiptPath(requestId);
    const original = () => {
      const record = readReceipt(file, requestId);
      if (!record) return null;
      if (!matchesScope(record.receipt, scope) || record.requestDigest !== requestDigest) {
        throw failure('原请求 ID 已用于其他动作或参数。', 'DSH2AGENT_REQUEST_CONFLICT');
      }
      return publicReceipt(record.receipt);
    };
    const prior = original();
    if (prior) return prior;
    if (active.size >= MAX_ACTIVE) throw failure('有多项工作台动作正在等待处理。', 'CLI_BUSY');
    localBot(botId);
    const receipt = { schema: SCHEMA, requestId, botId, workbenchRevision, panelId, actionId, status: 'accepted',
      updatedAt: Date.now(), ...(scope ? { consumerBotId: scope.consumerBotId } : {}) };
    let fd;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ requestDigest, receipt }));
      fs.fsyncSync(fd);
      fsyncDirectory(directory);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const existing = original();
        if (existing) return existing;
      }
      throw failure('未能保存工作台受理回执。', 'DSH2AGENT_JOURNAL_INVALID');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const controller = new AbortController();
    const signal = scope?.signal ? AbortSignal.any([controller.signal, scope.signal]) : controller.signal;
    const run = Promise.resolve().then(async () => {
      const terminal = await deliver(request, signal, scope);
      try { writeJson(file, { requestDigest, receipt: { ...receipt, ...terminal, updatedAt: Date.now() } }); }
      catch (_) { /* The durable accepted record becomes unknown on status reads. */ }
    }).finally(() => active.delete(requestId));
    active.set(requestId, { controller, run });
    track(run);
    return receipt;
  }

  function readResultDetail(detailHandle, callerScope, { offset, limit, providerBotId } = {}) {
    const scope = normalizeScope(callerScope);
    ready(scope?.signal, scope?.guard);
    if (scope) {
      return detailStore.read(detailHandle, {
        scope: { consumerBotId: scope.consumerBotId, providerBotId: scope.providerBotId },
        offset,
        limit,
      });
    }
    if (!validBotId(providerBotId)) throw failure('需要明确的 Bot ID。', 'INVALID_ARGUMENT');
    return detailStore.read(detailHandle, {
      scope: { owner: true, providerBotId },
      offset,
      limit,
    });
  }

  async function close() {
    closed = true;
    if (ownsDetailStore) detailStore.clear();
    const pending = [...active.values()];
    for (const { controller } of pending) controller.abort();
    await Promise.allSettled(pending.map(({ run }) => run));
  }

  return { list, invoke, status, readResultDetail, close, isBusy: () => active.size > 0 };
}

function asMcpAppHandlers(workbench, {
  providerBotId,
  consumerBotId,
  appId = 'dsh2agent-workbench',
  title = 'DSH Workbench',
} = {}) {
  if (!workbench || typeof workbench.list !== 'function' || typeof workbench.invoke !== 'function') {
    throw failure('工作台 MCP 适配器需要有效工作台实例。', 'DSH2AGENT_INVALID_HOST');
  }
  if (!validBotId(providerBotId)) {
    throw failure('工作台 MCP 适配器需要有效提供者 Bot ID。', 'INVALID_ARGUMENT');
  }
  const baseScope = consumerBotId ? { consumerBotId, providerBotId } : undefined;
  return {
    appId,
    title,
    entryUri: `ui://${appId}/index.html`,
    visibility: ['model', 'app'],
    source: 'workbench',
    handlers: {
      listTools: () => [
        {
          name: 'dsh_workbench_list',
          title: 'List DSH Workbench Actions',
          visibility: ['model', 'app'],
        },
        {
          name: 'dsh_workbench_invoke',
          title: 'Invoke DSH Workbench Action',
          visibility: ['model', 'app'],
        },
        {
          name: 'dsh_workbench_status',
          title: 'Check DSH Workbench Status',
          visibility: ['model', 'app'],
        },
      ],
      toolsCall: async ({ name, arguments: args = {}, signal }) => {
        const callerScope = baseScope ? { ...baseScope, signal } : undefined;
        if (name === 'dsh_workbench_list') {
          return workbench.list(providerBotId, callerScope);
        }
        if (name === 'dsh_workbench_status') {
          return workbench.status(args.requestId, callerScope);
        }
        if (name === 'dsh_workbench_invoke') {
          if (args.botId !== undefined && args.botId !== providerBotId) {
            throw failure('工作台请求的提供者不在当前授权范围。', 'DSH2AGENT_SCOPE_DENIED');
          }
          return workbench.invoke({ ...args, botId: providerBotId }, callerScope);
        }
        throw failure(`未知工作台动作: ${name}`, 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
      },
      readDetail: ({ detailHandle, offset, limit }) => workbench.readResultDetail(
        detailHandle,
        baseScope,
        { providerBotId, offset, limit }
      ),
    },
  };
}

module.exports = { createDsh2AgentWorkbench, asMcpAppHandlers };
