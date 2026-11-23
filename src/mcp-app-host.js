'use strict';

const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { createHiddenFrameLru, DEFAULT_MAX_HIDDEN_FRAMES } = require('./view-guardrails');
const { createViewCallLimiter, MAX_CONCURRENT_CALLS_PER_VIEW } = require('./view-call-limiter');
const {
  MAX_PERSISTED_RESULT_BYTES,
  createAppDetailStore,
  guardPersistedResult,
  sanitizeJsonValue,
} = require('./result-payload-guard');
const { createUiModelContextStore, UI_CONTEXT_SOURCES } = require('./ui-model-context');
const { plain, validateValue } = require('./desktop-plugin-contract');

const MCP_APP_SCHEME = 'ui';
const MCP_APP_SLOTS = Object.freeze(['inspector.panel', 'stage.surface']);
const MCP_APP_PROTOCOL_VERSION = '2026-01-26';
const DEFAULT_MAX_CONCURRENT_PER_VIEW = MAX_CONCURRENT_CALLS_PER_VIEW;
const APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const CALLERS = new Set(['model', 'app']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\p{Bidi_Control}]/u;

function fail(message, code = 'MCP_APP_ERROR') {
  return Object.assign(new Error(message), { code });
}

function assertSlot(rawSlot, fallback = 'inspector.panel', code = 'MCP_APP_INVALID_APP') {
  if (rawSlot === undefined) return fallback;
  if (typeof rawSlot !== 'string' || !MCP_APP_SLOTS.includes(rawSlot)) {
    throw fail(`不支持的 MCP App 槽位: ${String(rawSlot)}`, code);
  }
  return rawSlot;
}

function assertPlainRecord(value, label = '参数') {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw fail(`${label}必须是纯 JSON 对象`, 'MCP_APP_INVALID_PARAMS');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || UNSAFE_KEYS.has(key)) {
      throw fail(`${label}包含不安全字段`, 'MCP_APP_INVALID_PARAMS');
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, 'value')) {
      throw fail(`${label}禁止使用访问器属性`, 'MCP_APP_INVALID_PARAMS');
    }
  }
  return value;
}

function assertAllowedKeys(record, allowed, required = []) {
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!allowed.includes(key)) {
      throw fail(`包含未授权字段: ${key}`, 'MCP_APP_INVALID_PARAMS');
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw fail(`缺少必需字段: ${key}`, 'MCP_APP_INVALID_PARAMS');
    }
  }
  return record;
}

function assertAppId(appId) {
  if (typeof appId !== 'string' || !APP_ID_RE.test(appId) || UNSAFE_KEYS.has(appId)) {
    throw fail('无效的 MCP App 标识', 'MCP_APP_INVALID_APP');
  }
  return appId;
}

function assertViewId(viewId) {
  if (typeof viewId !== 'string' || !VIEW_ID_RE.test(viewId) || UNSAFE_KEYS.has(viewId)) {
    throw fail('无效的 MCP App 视图标识', 'MCP_APP_INVALID_VIEW');
  }
  return viewId;
}

function normalizeVisibility(raw, fallback = ['model', 'app']) {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2) {
    throw fail('无效的可见性声明', 'MCP_APP_INVALID_APP');
  }
  const unique = [];
  for (const entry of raw) {
    if (!CALLERS.has(entry) || unique.includes(entry)) {
      throw fail('无效的可见性声明', 'MCP_APP_INVALID_APP');
    }
    unique.push(entry);
  }
  return unique;
}

function normalizeEntryPath(appId, entryUri) {
  if (entryUri === undefined) return '/index.html';
  if (typeof entryUri !== 'string' || !entryUri.trim() || entryUri.length > 512 || CONTROL_CHAR_RE.test(entryUri)) {
    throw fail('无效的 MCP App 入口地址', 'MCP_APP_INVALID_APP');
  }
  const trimmed = entryUri.trim();
  if (trimmed.includes('://')) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      throw fail('无效的 MCP App 入口 URI', 'MCP_APP_INVALID_APP');
    }
    if (parsed.protocol !== `${MCP_APP_SCHEME}:` || parsed.hostname !== appId ||
        parsed.username || parsed.password || parsed.port || parsed.hash) {
      throw fail('MCP App 入口仅允许绑定自身 ui:// 协议', 'MCP_APP_INVALID_APP');
    }
    return parsed.pathname === '/' ? '/index.html' : parsed.pathname;
  }
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes(':') ||
      trimmed.split('/').some(part => !part || part === '.' || part === '..')) {
    throw fail('MCP App 相对入口路径越界', 'MCP_APP_INVALID_APP');
  }
  return `/${trimmed}`;
}

function normalizeCapabilities(raw) {
  if (raw === undefined) return {};
  const clean = plain(raw);
  return structuredClone(clean);
}

function normalizeToolDefinition(raw, defaultVisibility) {
  const tool = assertPlainRecord(raw, '工具声明');
  if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name) || UNSAFE_KEYS.has(tool.name)) {
    throw fail('无效的工具名称', 'MCP_APP_INVALID_APP');
  }
  const rawVis = tool.visibility !== undefined ? tool.visibility : tool._meta?.ui?.visibility;
  const visibility = normalizeVisibility(rawVis, defaultVisibility);
  const out = {
    name: tool.name,
    visibility,
  };
  if (tool.title !== undefined) {
    if (typeof tool.title !== 'string' || !tool.title.trim() || tool.title.length > 160 || CONTROL_CHAR_RE.test(tool.title)) {
      throw fail('无效的工具标题', 'MCP_APP_INVALID_APP');
    }
    out.title = tool.title.trim();
  }
  if (tool.description !== undefined) {
    if (typeof tool.description !== 'string' || tool.description.length > 1200) {
      throw fail('无效的工具描述', 'MCP_APP_INVALID_APP');
    }
    out.description = tool.description;
  }
  if (tool.inputSchema !== undefined) {
    out.inputSchema = structuredClone(plain(tool.inputSchema));
  }
  if (tool.capabilities !== undefined) {
    if (!Array.isArray(tool.capabilities) || tool.capabilities.some(c => typeof c !== 'string' || !c)) {
      throw fail('无效的工具能力声明', 'MCP_APP_INVALID_APP');
    }
    out.capabilities = [...tool.capabilities];
  }
  return out;
}

function normalizeFileGrant(raw) {
  if (typeof raw === 'string') {
    if (!raw) throw fail('无效的文件授权名', 'MCP_APP_INVALID_PARAMS');
    return { name: raw, writable: false };
  }
  const grant = assertPlainRecord(raw, '文件授权');
  assertAllowedKeys(grant, ['name', 'writable'], ['name']);
  if (typeof grant.name !== 'string' || !grant.name) {
    throw fail('无效的文件授权名', 'MCP_APP_INVALID_PARAMS');
  }
  if (grant.writable !== undefined && typeof grant.writable !== 'boolean') {
    throw fail('无效的文件写入权限声明', 'MCP_APP_INVALID_PARAMS');
  }
  return { name: grant.name, writable: Boolean(grant.writable) };
}

function createMcpAppHost(options = {}) {
  const {
    fileBroker = null,
    uiModelContext = createUiModelContextStore(),
    detailStore = createAppDetailStore(),
    viewLimiter = createViewCallLimiter({ maxConcurrentPerView: MAX_CONCURRENT_CALLS_PER_VIEW }),
    maxHiddenFrames = DEFAULT_MAX_HIDDEN_FRAMES,
    maxPersistedBytes = MAX_PERSISTED_RESULT_BYTES,
    assertOpen = () => {},
    botExists = () => true,
    guard = () => {},
  } = options;
  const ownsDetailStore = options.detailStore === undefined;
  const ownsViewLimiter = options.viewLimiter === undefined;
  const apps = new Map();
  const views = new Map();
  const tokenToViewId = new Map();
  let closed = false;

  function ensureOpen() {
    if (closed) throw fail('MCP App Host 已关闭', 'MCP_APP_HOST_CLOSED');
    assertOpen();
  }

  function teardownViewSync(viewId, entry, reason = 'closed') {
    if (!entry || entry.closed) return 0;
    entry.closed = true;
    views.delete(viewId);
    tokenToViewId.delete(entry.token);
    const abortedCalls = viewLimiter.abortView(viewId);
    try {
      fileBroker?.revokeView?.(viewId);
    } catch (_) {
      // Teardown must remain synchronous and non-throwing.
    }
    try {
      uiModelContext?.clear?.(entry.botId, viewId);
    } catch (_) {
      // Teardown must remain synchronous and non-throwing.
    }
    const app = apps.get(entry.appId);
    if (typeof app?.handlers?.onClose === 'function') {
      try {
        app.handlers.onClose({ appId: entry.appId, botId: entry.botId, viewId, reason });
      } catch (_) {}
    }
    return abortedCalls;
  }

  const hiddenLru = createHiddenFrameLru({
    maxHidden: maxHiddenFrames,
    onEvict(viewId, entry) {
      teardownViewSync(viewId, entry, 'evicted');
    },
  });

  function registerApp(raw) {
    ensureOpen();
    const spec = assertPlainRecord(raw, 'MCP App 注册配置');
    assertAllowedKeys(
      spec,
      ['appId', 'title', 'entryUri', 'visibility', 'slot', 'capabilities', 'tools', 'handlers', 'source', 'replace'],
      ['appId', 'handlers']
    );
    const appId = assertAppId(spec.appId);
    if (apps.has(appId) && spec.replace !== true) {
      throw fail(`MCP App 已注册: ${appId}`, 'MCP_APP_EXISTS');
    }
    if (spec.replace === true) {
      for (const [vid, entry] of views.entries()) {
        if (entry.appId === appId) {
          hiddenLru.close(vid);
        }
      }
    }
    const title = spec.title === undefined ? appId : spec.title;
    if (typeof title !== 'string' || !title.trim() || title.length > 160 || CONTROL_CHAR_RE.test(title)) {
      throw fail('无效的 MCP App 标题', 'MCP_APP_INVALID_APP');
    }
    const visibility = normalizeVisibility(spec.visibility, ['model', 'app']);
    const slot = assertSlot(spec.slot, 'inspector.panel', 'MCP_APP_INVALID_APP');
    const entryPath = normalizeEntryPath(appId, spec.entryUri);
    const capabilities = normalizeCapabilities(spec.capabilities);
    const source = spec.source === undefined ? 'plugin' : spec.source;
    if (!UI_CONTEXT_SOURCES.includes(source)) {
      throw fail('无效的 MCP App 上下文来源', 'MCP_APP_INVALID_APP');
    }

    if (!spec.handlers || typeof spec.handlers !== 'object' || Array.isArray(spec.handlers)) {
      throw fail('MCP App 缺少有效处理器对象', 'MCP_APP_INVALID_APP');
    }
    const handlers = {};
    for (const hook of ['toolsCall', 'readDetail', 'listTools', 'readUiResource', 'onOpen', 'onShow', 'onHide', 'onClose']) {
      if (spec.handlers[hook] !== undefined) {
        if (typeof spec.handlers[hook] !== 'function') {
          throw fail(`MCP App 处理器 ${hook} 必须是函数`, 'MCP_APP_INVALID_APP');
        }
        handlers[hook] = spec.handlers[hook];
      }
    }

    let tools = null;
    if (spec.tools !== undefined) {
      if (!Array.isArray(spec.tools) || spec.tools.length > 128) {
        throw fail('无效的工具列表', 'MCP_APP_INVALID_APP');
      }
      const seenNames = new Set();
      tools = spec.tools.map(t => {
        const normalized = normalizeToolDefinition(t, visibility);
        if (seenNames.has(normalized.name)) {
          throw fail(`重复声明的工具: ${normalized.name}`, 'MCP_APP_INVALID_APP');
        }
        seenNames.add(normalized.name);
        return normalized;
      });
    }

    const record = Object.freeze({
      appId,
      title: title.trim(),
      slot,
      entryPath,
      entryUri: `${MCP_APP_SCHEME}://${appId}${entryPath}`,
      visibility,
      capabilities,
      source,
      tools,
      handlers,
    });
    apps.set(appId, record);
    return {
      appId: record.appId,
      title: record.title,
      slot: record.slot,
      entryUri: record.entryUri,
      visibility: [...record.visibility],
      capabilities: structuredClone(record.capabilities),
    };
  }

  function unregisterApp(appId) {
    ensureOpen();
    assertAppId(appId);
    for (const [vid, entry] of views.entries()) {
      if (entry.appId === appId) {
        hiddenLru.close(vid);
      }
    }
    return apps.delete(appId);
  }

  function listApps() {
    ensureOpen();
    return [...apps.values()].map(app => ({
      appId: app.appId,
      title: app.title,
      slot: app.slot,
      entryUri: app.entryUri,
      visibility: [...app.visibility],
      capabilities: structuredClone(app.capabilities),
    }));
  }

  function toolsForApp(app) {
    if (Array.isArray(app.tools)) return app.tools;
    if (typeof app.handlers.listTools === 'function') {
      const dynamic = app.handlers.listTools({ appId: app.appId });
      if (!Array.isArray(dynamic)) return [];
      return dynamic.map(item => normalizeToolDefinition(item, app.visibility));
    }
    return [];
  }

  function listTools({ caller = 'model', appId } = {}) {
    ensureOpen();
    if (caller !== 'all' && !CALLERS.has(caller)) {
      throw fail('不支持的工具调用方', 'MCP_APP_INVALID_CALLER');
    }
    if (appId !== undefined) assertAppId(appId);
    const out = [];
    for (const app of apps.values()) {
      if (appId !== undefined && app.appId !== appId) continue;
      for (const tool of toolsForApp(app)) {
        if (caller !== 'all' && !tool.visibility.includes(caller)) continue;
        out.push({
          appId: app.appId,
          name: tool.name,
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.inputSchema ? { inputSchema: structuredClone(tool.inputSchema) } : {}),
          visibility: [...tool.visibility],
          ...(tool.capabilities ? { capabilities: [...tool.capabilities] } : {}),
        });
      }
    }
    return out;
  }

  function openView(raw) {
    ensureOpen();
    const req = assertPlainRecord(raw, '打开视图请求');
    assertAllowedKeys(req, ['appId', 'botId', 'viewId', 'slot', 'fileGrants', 'hidden'], ['appId', 'botId']);
    const appId = assertAppId(req.appId);
    const app = apps.get(appId);
    if (!app) throw fail(`找不到已注册的 MCP App: ${appId}`, 'MCP_APP_NOT_FOUND');

    const slot = assertSlot(req.slot, app.slot || 'inspector.panel', 'MCP_APP_INVALID_PARAMS');
    if (!validBotId(req.botId) || !botExists(req.botId)) {
      throw fail('找不到或无权访问指定 Bot', 'MCP_APP_BOT_UNAVAILABLE');
    }
    const botId = req.botId;
    const viewId = req.viewId === undefined
      ? `mcp:${appId}:${crypto.randomUUID()}`
      : assertViewId(req.viewId);
    if (views.has(viewId)) {
      throw fail(`视图标识已存在: ${viewId}`, 'MCP_APP_VIEW_EXISTS');
    }

    const resources = [];
    if (req.fileGrants !== undefined) {
      if (!Array.isArray(req.fileGrants) || req.fileGrants.length > 64) {
        throw fail('无效的文件授权列表', 'MCP_APP_INVALID_PARAMS');
      }
      if (req.fileGrants.length > 0 && (!fileBroker || typeof fileBroker.issue !== 'function')) {
        throw fail('当前宿主未配置文件代理', 'MCP_APP_FILE_BROKER_UNAVAILABLE');
      }
      try {
        for (const item of req.fileGrants) {
          const grant = normalizeFileGrant(item);
          resources.push(fileBroker.issue({
            viewId,
            botId,
            name: grant.name,
            writable: grant.writable,
          }));
        }
      } catch (error) {
        try { fileBroker?.revokeView?.(viewId); } catch (_) {}
        throw error;
      }
    }

    const token = crypto.randomBytes(24).toString('base64url');
    const cspNonce = crypto.randomBytes(16).toString('base64');
    const uri = `${MCP_APP_SCHEME}://${appId}/${token}${app.entryPath}`;
    const hostContext = {
      appId,
      botId,
      viewId,
      slot,
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      title: app.title,
      capabilities: structuredClone(app.capabilities),
      resources: resources.map(r => ({ ...r })),
    };

    const entry = {
      appId,
      botId,
      viewId,
      slot,
      token,
      cspNonce,
      uri,
      hostContext,
      closed: false,
      openedAt: Date.now(),
    };
    views.set(viewId, entry);
    tokenToViewId.set(token, viewId);

    const hidden = Boolean(req.hidden);
    hiddenLru.show(viewId, entry);

    if (typeof app.handlers.onOpen === 'function') {
      try {
        app.handlers.onOpen({ appId, botId, viewId, slot, uri, hostContext: structuredClone(hostContext), hidden });
      } catch (error) {
        hiddenLru.close(viewId);
        throw error;
      }
    }
    if (hidden) {
      hiddenLru.hide(viewId, entry);
    }

    return {
      appId,
      botId,
      viewId,
      slot,
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      token,
      uri,
      url: uri,
      state: hidden ? 'hidden' : 'visible',
      hostContext: structuredClone(hostContext),
    };
  }

  function requireActiveView(viewId) {
    assertViewId(viewId);
    const entry = views.get(viewId);
    if (!entry || entry.closed || !hiddenLru.has(viewId)) {
      throw fail('MCP App 视图不存在或已关闭', 'MCP_APP_VIEW_NOT_FOUND');
    }
    if (!botExists(entry.botId)) {
      hiddenLru.close(viewId);
      throw fail('视图绑定的 Bot 已不可用', 'MCP_APP_BOT_UNAVAILABLE');
    }
    return entry;
  }

  function showView(viewId) {
    ensureOpen();
    const entry = requireActiveView(viewId);
    hiddenLru.show(viewId, entry);
    const app = apps.get(entry.appId);
    if (typeof app?.handlers?.onShow === 'function') {
      try { app.handlers.onShow({ appId: entry.appId, botId: entry.botId, viewId }); } catch (_) {}
    }
    return {
      viewId,
      appId: entry.appId,
      botId: entry.botId,
      state: 'visible',
      hostContext: structuredClone(entry.hostContext),
    };
  }

  function hideView(viewId) {
    ensureOpen();
    const entry = requireActiveView(viewId);
    const evicted = hiddenLru.hide(viewId, entry);
    const app = apps.get(entry.appId);
    if (typeof app?.handlers?.onHide === 'function') {
      try { app.handlers.onHide({ appId: entry.appId, botId: entry.botId, viewId }); } catch (_) {}
    }
    return {
      viewId,
      appId: entry.appId,
      botId: entry.botId,
      state: 'hidden',
      evicted: evicted.map(item => ({
        viewId: item.viewId,
        appId: item.entry?.appId,
        botId: item.entry?.botId,
      })),
    };
  }

  function closeView(viewId) {
    assertViewId(viewId);
    const entry = views.get(viewId);
    const closedNow = hiddenLru.close(viewId);
    if (!closedNow && entry && !entry.closed) {
      teardownViewSync(viewId, entry, 'closed');
      return { closed: true, viewId };
    }
    return { closed: Boolean(closedNow), viewId };
  }

  function closeBotViews(botId) {
    if (!validBotId(botId)) return 0;
    let count = 0;
    for (const [viewId, entry] of [...views.entries()]) {
      if (entry.botId === botId) {
        if (closeView(viewId).closed) count++;
      }
    }
    try { fileBroker?.revokeBot?.(botId); } catch (_) {}
    try { detailStore?.revokeBot?.(botId); } catch (_) {}
    try { uiModelContext?.clearBot?.(botId); } catch (_) {}
    return count;
  }

  function getView(viewId) {
    ensureOpen();
    const entry = requireActiveView(viewId);
    return {
      appId: entry.appId,
      botId: entry.botId,
      viewId: entry.viewId,
      slot: entry.slot,
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      uri: entry.uri,
      state: hiddenLru.isHidden(viewId) ? 'hidden' : 'visible',
      hostContext: structuredClone(entry.hostContext),
    };
  }

  async function handleRpc(viewId, rawRequest, opts = {}) {
    ensureOpen();
    const entry = requireActiveView(viewId);
    const app = apps.get(entry.appId);
    if (!app) {
      hiddenLru.close(viewId);
      throw fail(`找不到已注册的 MCP App: ${entry.appId}`, 'MCP_APP_NOT_FOUND');
    }

    const request = assertPlainRecord(rawRequest, 'RPC 请求');
    assertAllowedKeys(request, ['method', 'params'], ['method']);
    if (typeof request.method !== 'string' || !request.method) {
      throw fail('无效的 RPC 方法名', 'MCP_APP_INVALID_PARAMS');
    }
    const params = request.params === undefined ? {} : assertPlainRecord(request.params, 'RPC 参数');

    const caller = opts.caller ?? 'app';
    if (!CALLERS.has(caller)) {
      throw fail('不支持的 RPC 调用方', 'MCP_APP_INVALID_CALLER');
    }
    guard();
    opts.guard?.();

    switch (request.method) {
      case 'ui/initialize': {
        assertAllowedKeys(params, ['appInfo', 'protocolVersion', 'appCapabilities'], []);
        if (params.appInfo !== undefined) assertPlainRecord(params.appInfo, '应用信息');
        if (params.appCapabilities !== undefined) assertPlainRecord(params.appCapabilities, '应用能力');
        if (params.protocolVersion !== undefined && (typeof params.protocolVersion !== 'string' || !params.protocolVersion)) {
          throw fail('无效的协议版本', 'MCP_APP_INVALID_PARAMS');
        }
        return {
          protocolVersion: MCP_APP_PROTOCOL_VERSION,
          hostInfo: { name: 'Bot Studio', version: '1.0' },
          hostCapabilities: {
            openLinks: {},
            serverTools: { listChanged: false },
            updateModelContext: {},
          },
          hostContext: structuredClone(entry.hostContext),
        };
      }

      case 'tools/list': {
        assertAllowedKeys(params, [], []);
        return { tools: listTools({ caller, appId: app.appId }) };
      }

      case 'tools/call': {
        assertAllowedKeys(params, ['name', 'arguments', '_meta'], ['name']);
        if (typeof params.name !== 'string' || !TOOL_NAME_RE.test(params.name) || UNSAFE_KEYS.has(params.name)) {
          throw fail('无效的工具名称', 'MCP_APP_INVALID_PARAMS');
        }
        const declared = toolsForApp(app);
        const hasDeclaredTools = Array.isArray(app.tools) || typeof app.handlers.listTools === 'function';
        let effectiveVis = app.visibility;
        let matchedTool = null;
        if (hasDeclaredTools) {
          matchedTool = declared.find(item => item.name === params.name) || null;
          if (!matchedTool) {
            throw fail(`工具未在 ${app.appId} 中声明: ${params.name}`, 'MCP_APP_TOOL_NOT_FOUND');
          }
          effectiveVis = matchedTool.visibility;
        }
        if (caller === 'model' && !effectiveVis.includes('model')) {
          throw fail('此功能仅限界面视图按需调用，不对模型暴露。', 'MCP_APP_APP_ONLY');
        }
        if (caller === 'app' && !effectiveVis.includes('app')) {
          throw fail('此功能仅限模型侧调用。', 'MCP_APP_MODEL_ONLY');
        }
        if (typeof app.handlers.toolsCall !== 'function') {
          throw fail(`MCP App ${app.appId} 未提供 tools/call 处理器`, 'MCP_APP_METHOD_UNSUPPORTED');
        }

        const rawArgs = params.arguments === undefined ? {} : assertPlainRecord(params.arguments, '工具参数');
        const args = matchedTool?.inputSchema?.type === 'object' &&
          matchedTool.inputSchema.additionalProperties === false &&
          matchedTool.inputSchema.properties
          ? validateValue(matchedTool.inputSchema, rawArgs)
          : plain(rawArgs);

        const lease = viewLimiter.acquire(viewId, { signal: opts.signal });
        try {
          lease.signal.throwIfAborted();
          const result = await app.handlers.toolsCall({
            appId: entry.appId,
            botId: entry.botId,
            viewId: entry.viewId,
            caller,
            name: params.name,
            arguments: args,
            signal: lease.signal,
            leaseAcquired: true,
            hostGuarded: true,
            hostContext: structuredClone(entry.hostContext),
          });
          lease.signal.throwIfAborted();
          ensureOpen();
          if (entry.closed || views.get(viewId) !== entry) {
            throw fail('视图已关闭，结果已丢弃。', 'VIEW_CLOSED_ABORTED');
          }
          guard();
          opts.guard?.();

          const safeResult = sanitizeJsonValue(result === undefined ? null : result);
          const guarded = guardPersistedResult(safeResult, {
            maxBytes: maxPersistedBytes,
            detailStore,
            scope: { appId: entry.appId, botId: entry.botId, viewId: entry.viewId },
          });
          return guarded.persisted;
        } finally {
          lease.release();
        }
      }

      case 'resources/read': {
        if (!fileBroker || typeof fileBroker.read !== 'function') {
          throw fail('当前宿主未配置文件代理', 'MCP_APP_FILE_BROKER_UNAVAILABLE');
        }
        assertAllowedKeys(params, ['uri', 'encoding'], ['uri']);
        if (typeof params.uri !== 'string' || !params.uri) {
          throw fail('无效的资源 URI', 'MCP_APP_INVALID_PARAMS');
        }
        return fileBroker.read(params.uri, {
          viewId: entry.viewId,
          ...(params.encoding !== undefined ? { encoding: params.encoding } : {}),
        });
      }

      case 'resources/write': {
        if (!fileBroker || typeof fileBroker.write !== 'function') {
          throw fail('当前宿主未配置文件代理', 'MCP_APP_FILE_BROKER_UNAVAILABLE');
        }
        assertAllowedKeys(params, ['uri', 'text', 'blob', 'expectedRev'], ['uri']);
        if (typeof params.uri !== 'string' || !params.uri) {
          throw fail('无效的资源 URI', 'MCP_APP_INVALID_PARAMS');
        }
        return fileBroker.write(params.uri, {
          viewId: entry.viewId,
          ...(params.text !== undefined ? { text: params.text } : {}),
          ...(params.blob !== undefined ? { blob: params.blob } : {}),
          ...(params.expectedRev !== undefined ? { expectedRev: params.expectedRev } : {}),
        });
      }

      case 'ui/update-model-context': {
        if (!uiModelContext || typeof uiModelContext.update !== 'function') {
          throw fail('当前宿主未配置模型上下文存储', 'MCP_APP_MODEL_CONTEXT_UNAVAILABLE');
        }
        assertAllowedKeys(params, ['content', 'structuredContent', 'title', 'source']);
        const source = params.source === undefined ? app.source : params.source;
        return uiModelContext.update({
          botId: entry.botId,
          viewId: entry.viewId,
          source,
          title: params.title === undefined ? app.title : params.title,
          content: params.content,
          structuredContent: params.structuredContent,
        });
      }

      case 'openbot/read-detail': {
        assertAllowedKeys(params, ['detailHandle', 'offset', 'limit'], ['detailHandle']);
        const scope = { appId: entry.appId, botId: entry.botId, viewId: entry.viewId };
        if (detailStore.has(params.detailHandle, { scope }) || typeof app.handlers.readDetail !== 'function') {
          return detailStore.read(params.detailHandle, {
            scope,
            ...(params.offset !== undefined ? { offset: params.offset } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          });
        }
        return app.handlers.readDetail({
          detailHandle: params.detailHandle,
          scope,
          appId: entry.appId,
          botId: entry.botId,
          viewId: entry.viewId,
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
      }

      default:
        throw fail(`不支持的 MCP App 方法: ${request.method}`, 'MCP_APP_METHOD_UNSUPPORTED');
    }
  }

  async function handleUiRequest(request) {
    const failHttp = (status, text) => new Response(text, {
      status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
    if (closed) return failHttp(404, 'Not Found');
    const method = String(request?.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return failHttp(405, 'Method Not Allowed');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(String(request?.url || ''));
    } catch {
      return failHttp(404, 'Not Found');
    }
    if (parsedUrl.protocol !== `${MCP_APP_SCHEME}:`) {
      return failHttp(404, 'Not Found');
    }
    const rawAppHost = String(parsedUrl.hostname || '').trim();
    const rawPathname = String(parsedUrl.pathname || '');
    if (!rawAppHost || !rawPathname || CONTROL_CHAR_RE.test(rawPathname) || /%(?:2e|2f|5c|00)/i.test(rawPathname) || rawPathname.includes('\\')) {
      return failHttp(404, 'Not Found');
    }
    const segments = rawPathname.replace(/^\/+/, '').split('/');
    const token = segments[0] || '';
    if (!token || CONTROL_CHAR_RE.test(token)) {
      return failHttp(404, 'Not Found');
    }
    const restSegments = [];
    for (const seg of segments.slice(1)) {
      if (!seg) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return failHttp(404, 'Not Found');
      }
      if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || CONTROL_CHAR_RE.test(decoded)) {
        return failHttp(404, 'Not Found');
      }
      restSegments.push(decoded);
    }
    const viewId = tokenToViewId.get(token);
    if (!viewId) return failHttp(404, 'Not Found');
    const entry = views.get(viewId);
    if (!entry || entry.closed || !hiddenLru.has(viewId) || entry.appId.toLowerCase() !== rawAppHost.toLowerCase() || !botExists(entry.botId)) {
      return failHttp(404, 'Not Found');
    }
    const app = apps.get(entry.appId);
    if (!app || typeof app.handlers.readUiResource !== 'function') {
      return failHttp(404, 'Not Found');
    }
    const resourcePath = restSegments.length > 0 ? `/${restSegments.join('/')}` : app.entryPath;
    let resource;
    try {
      resource = await app.handlers.readUiResource({
        appId: entry.appId,
        botId: entry.botId,
        viewId: entry.viewId,
        resourcePath,
        cspNonce: entry.cspNonce,
        hostContext: structuredClone(entry.hostContext),
      });
    } catch {
      return failHttp(404, 'Not Found');
    }
    if (!resource || typeof resource !== 'object') {
      return failHttp(404, 'Not Found');
    }
    const body = resource.html !== undefined ? String(resource.html) : (resource.body !== undefined ? resource.body : null);
    if (body == null) return failHttp(404, 'Not Found');
    const contentType = typeof resource.contentType === 'string' && resource.contentType ? resource.contentType : 'text/html; charset=utf-8';
    const csp = `default-src 'none'; script-src 'nonce-${entry.cspNonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;
    return new Response(method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        'content-type': contentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': csp,
      },
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    hiddenLru.clear();
    for (const [viewId, entry] of [...views.entries()]) {
      teardownViewSync(viewId, entry, 'host-closed');
    }
    if (ownsViewLimiter) viewLimiter.close();
    if (ownsDetailStore) detailStore.clear();
  }

  return Object.freeze({
    registerApp,
    unregisterApp,
    listApps,
    listTools,
    openView,
    showView,
    hideView,
    closeView,
    closeBotViews,
    getView,
    handleRpc,
    handleUiRequest,
    abortView: viewId => viewLimiter.abortView(assertViewId(viewId)),
    buildModelContext: botId => uiModelContext.buildContextMessage(botId),
    hiddenFrameIds: () => hiddenLru.hiddenIds(),
    visibleFrameIds: () => hiddenLru.visibleIds(),
    activeCallCount: viewId => viewLimiter.activeCount(viewId),
    close,
  });
}

module.exports = {
  MCP_APP_SCHEME,
  MCP_APP_SLOTS,
  MCP_APP_PROTOCOL_VERSION,
  DEFAULT_MAX_HIDDEN_FRAMES,
  DEFAULT_MAX_CONCURRENT_PER_VIEW,
  MAX_PERSISTED_RESULT_BYTES,
  createMcpAppHost,
};
