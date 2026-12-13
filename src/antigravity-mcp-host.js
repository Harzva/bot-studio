'use strict';

// Host-side manager for Bot Studio <-> Antigravity Desktop (antigravity-botd).
// Persists private 0600 configuration under `<home>/antigravity-mcp/config.json`,
// drives the 6-verb loopback control plane, projects WAITING_HUMAN_APPROVAL to
// openbot.a2ui-card/1 approval surfaces, and maps botd events to @ag-ui/core.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventType } = require('@ag-ui/core');
const { buildApprovalCard } = require('./a2ui-interactive-cards');
const { redactSecrets } = require('./secret-redactor');
const {
  DESKTOP_BRIDGE_STATUS_SCHEMA,
  normalizeDesktopBridgeStatus,
  probeCodexDesktopBridgeStatus,
  buildCombinedDesktopBridgesStatus,
} = require('./desktop-bridge-status');
const {
  AntigravityMcpClient,
  botdError,
  discoverAntigravityBotdRuntime,
  probeOfflineInstallAndConfig,
} = require('./antigravity-mcp-client');
const {
  ANTIGRAVITY_BOT_ID,
  formatAntigravityProgressLine,
  formatAntigravityFinalReply,
} = require('./antigravity-desktop-bot');

const DELETE_KEYS = new Set(['delete', 'deleteconversation', 'delete_conversation']);
const ALLOWED_ANNOTATION_KEYS = new Set([
  'title',
  'pinned',
  'starred',
  'archived',
  'tags',
  'conversationGroupId',
]);
const SECRET_FIELD_RE = /(?:token|csrf|secret|password|passwd|apikey|api_key|authorization|credential|private_key)/i;
const SAFE_ID_CHARS_RE = /[^A-Za-z0-9._:/-]+/g;
const MUTATING_TOOL_RE = /(?:command|shell|bash|zsh|exec|run_command|write|edit|delete|remove|patch)/i;

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw botdError('BOTD_INVALID_STATE_DIR', 'Antigravity MCP 配置目录无效。');
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dirPath, 0o700); } catch (_) {}
  }
}

function writePrivateJson(filePath, data) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch (_) {}
  }
}

function readPrivateJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw botdError('BOTD_INVALID_CONFIG_FILE', 'Antigravity MCP 配置文件不能是符号链接。');
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function redactObject(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactSecrets(value).text;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(item => redactObject(item, depth + 1));
  if (typeof value !== 'object') return redactSecrets(String(value)).text;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (SECRET_FIELD_RE.test(key)) {
      if (val !== undefined && val !== null && val !== '') {
        out[key] = '[REDACTED]';
      }
      continue;
    }
    out[key] = redactObject(val, depth + 1);
  }
  return out;
}

function sanitizeProfile(profile = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw botdError('BOTD_INVALID_CONFIG', 'Antigravity 连接配置无效。');
  }
  const out = {
    allowedProjectIds: Array.isArray(profile.allowedProjectIds)
      ? [...new Set(profile.allowedProjectIds.map(v => String(v || '').trim()).filter(Boolean))]
      : [],
    autoPollEvents: profile.autoPollEvents !== false,
    updatedAt: Date.now(),
  };
  if (typeof profile.runtimePathOverride === 'string' && profile.runtimePathOverride.trim()) {
    out.runtimePathOverride = path.resolve(profile.runtimePathOverride.trim());
  }
  if (typeof profile.defaultProjectId === 'string' && profile.defaultProjectId.trim()) {
    out.defaultProjectId = profile.defaultProjectId.trim();
  }
  if (typeof profile.defaultConversationId === 'string' && profile.defaultConversationId.trim()) {
    out.defaultConversationId = profile.defaultConversationId.trim();
  }
  if (typeof profile.userHome === 'string' && profile.userHome.trim()) {
    out.userHome = path.resolve(profile.userHome.trim());
  }
  if (typeof profile.antigravityAppHome === 'string' && profile.antigravityAppHome.trim()) {
    out.antigravityAppHome = path.resolve(profile.antigravityAppHome.trim());
  }
  return out;
}

function sanitizeCardControlText(raw, maxLen = 1800) {
  const cleaned = redactSecrets(String(raw ?? ''))
    .text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function sanitizeSafeIdSegment(raw, fallback = 'item') {
  const cleaned = String(raw || '').replace(SAFE_ID_CHARS_RE, '-').replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function projectApprovalCard(event, { botId = ANTIGRAVITY_BOT_ID } = {}) {
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : (event || {});
  const convId = sanitizeSafeIdSegment(
    event?.conversationId || event?.conversation_id || payload.conversationId || 'session',
    'session'
  ).slice(0, 48);
  const seq = sanitizeSafeIdSegment(event?.seq ?? payload.stepIndex ?? Date.now(), '0').slice(0, 24);
  const requestId = `agy-approval-${convId}-${seq}`.slice(0, 128);
  const toolName = sanitizeCardControlText(payload.toolName || payload.tool || 'antigravity_step', 120) || 'antigravity_step';
  const risk = MUTATING_TOOL_RE.test(toolName) || payload.risk === 'high' ? 'high' : 'confirm';
  const baseSummary = sanitizeCardControlText(
    payload.summary || payload.detail || payload.message ||
      `会话 ${convId} 在工具 ${toolName} 处等待确认` +
      (payload.stalledSeconds ? `（已等待 ${payload.stalledSeconds}s）` : ''),
    1400
  );
  const note = '最终确认请在 Antigravity 桌面端完成，或通过 Bot Studio 发送引导指令 / 软取消。';
  const summary = baseSummary ? `${baseSummary}\n${note}` : note;

  return buildApprovalCard({
    requestId,
    botId: sanitizeSafeIdSegment(botId, ANTIGRAVITY_BOT_ID).slice(0, 64),
    toolName,
    risk,
    title: sanitizeCardControlText(`Antigravity 审批 · ${toolName}`, 120),
    summary,
  });
}

function mapBotdEventToAguiEvents(event, {
  botId = ANTIGRAVITY_BOT_ID,
  threadId = '',
  runId = '',
} = {}) {
  if (!event || typeof event !== 'object') return [];
  const rawType = String(event.eventType || event.event_type || event.type || '').trim();
  const payload = event.payload && typeof event.payload === 'object' ? redactObject(event.payload) : {};
  const conversationId = String(event.conversationId || event.conversation_id || payload.conversationId || '').trim();
  const effectiveThreadId = threadId || conversationId || botId;
  const effectiveRunId = runId || `agy-run-${conversationId || botId}`;
  const timestamp = typeof event.ts === 'number' ? event.ts : Date.now();
  const out = [];

  switch (rawType) {
    case 'STEER_DISPATCHED':
    case 'STEER_ACCEPTED': {
      out.push({
        type: EventType.RUN_STARTED,
        threadId: effectiveThreadId,
        runId: effectiveRunId,
        conversationId,
        timestamp,
      });
      out.push({
        type: EventType.STEP_STARTED,
        stepName: 'antigravity-steer',
        threadId: effectiveThreadId,
        runId: effectiveRunId,
        conversationId,
        timestamp,
      });
      break;
    }

    case 'SESSION_PROGRESS':
    case 'ASSISTANT_DELTA': {
      const msgId = sanitizeSafeIdSegment(`agy-msg-${conversationId || 's'}-${event.seq ?? timestamp}`, 'agy-msg');
      const deltaText = sanitizeCardControlText(
        payload.delta ?? payload.text ?? payload.progress ?? payload.message ?? '',
        4000
      );
      if (payload.messageStart === true || rawType === 'SESSION_PROGRESS') {
        out.push({
          type: EventType.TEXT_MESSAGE_START,
          messageId: msgId,
          role: 'assistant',
          timestamp,
        });
      }
      if (deltaText) {
        out.push({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: msgId,
          delta: deltaText,
          timestamp,
        });
      }
      if (payload.messageEnd === true || rawType === 'SESSION_PROGRESS') {
        out.push({
          type: EventType.TEXT_MESSAGE_END,
          messageId: msgId,
          timestamp,
        });
      }
      break;
    }

    case 'TOOL_ACTIVITY': {
      const toolCallId = sanitizeSafeIdSegment(
        payload.toolCallId || `agy-tc-${event.seq ?? timestamp}`,
        'agy-tc'
      );
      const toolCallName = sanitizeCardControlText(payload.toolName || payload.tool || 'antigravity_tool', 120);
      const phase = String(payload.phase || '').toLowerCase();
      if (!phase || phase === 'start') {
        out.push({
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName,
          timestamp,
        });
      }
      if (payload.args !== undefined || payload.arguments !== undefined) {
        const argsRaw = payload.args ?? payload.arguments;
        const argsStr = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw);
        out.push({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta: redactSecrets(argsStr).text.slice(0, 2000),
          timestamp,
        });
      }
      if (!phase || phase === 'end' || phase === 'result') {
        out.push({
          type: EventType.TOOL_CALL_END,
          toolCallId,
          timestamp,
        });
      }
      if (payload.result !== undefined) {
        const resStr = typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result);
        out.push({
          type: EventType.TOOL_CALL_RESULT,
          messageId: `${toolCallId}-result`,
          toolCallId,
          content: redactSecrets(resStr).text.slice(0, 2000),
          timestamp,
        });
      }
      break;
    }

    case 'WAITING_HUMAN_APPROVAL': {
      const card = projectApprovalCard(event, { botId });
      out.push({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: `agy-approval-${card.requestId}`,
        activityType: 'a2ui-approval',
        content: {
          schema: card.schema,
          requestId: card.requestId,
          conversationId,
          toolName: card.toolName,
          risk: card.risk,
          summary: card.summary,
          actions: card.actions,
          a2uiSurface: card.a2uiSurface,
          card,
        },
        replace: true,
        timestamp,
      });
      break;
    }

    case 'LEASE_REVOKED_BY_HUMAN':
    case 'LEASE_RELEASED': {
      out.push({
        type: EventType.STATE_DELTA,
        delta: [
          { op: 'replace', path: '/controllerLease', value: 'HUMAN' },
          ...(conversationId ? [{ op: 'replace', path: '/conversationId', value: conversationId }] : []),
        ],
        timestamp,
      });
      break;
    }

    case 'SOFT_CANCEL_APPLIED': {
      out.push({
        type: EventType.RUN_FINISHED,
        threadId: effectiveThreadId,
        runId: effectiveRunId,
        outcome: 'cancelled',
        status: 'cancelled',
        conversationId,
        timestamp,
      });
      break;
    }

    case 'RECURSION_BLOCKED': {
      out.push({
        type: EventType.RUN_ERROR,
        message: '已拦截跨端递归回派请求 (BOT_STUDIO -> Antigravity -> Bot Studio)。',
        code: 'RECURSION_BLOCKED',
        conversationId,
        timestamp,
      });
      break;
    }

    case 'SESSION_IDLE': {
      out.push({
        type: EventType.STEP_FINISHED,
        stepName: 'antigravity-steer',
        threadId: effectiveThreadId,
        runId: effectiveRunId,
        conversationId,
        timestamp,
      });
      out.push({
        type: EventType.RUN_FINISHED,
        threadId: effectiveThreadId,
        runId: effectiveRunId,
        outcome: 'success',
        conversationId,
        timestamp,
      });
      break;
    }

    default: {
      out.push({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: `agy-ev-${sanitizeSafeIdSegment(event.seq ?? timestamp, '0')}`,
        activityType: 'generic',
        content: {
          eventType: rawType || 'UNKNOWN',
          conversationId,
          payload,
        },
        replace: true,
        timestamp,
      });
      break;
    }
  }

  return out;
}

function assertNoDeleteInParams(params = {}) {
  if (!params || typeof params !== 'object') return;
  for (const key of Object.keys(params)) {
    if (DELETE_KEYS.has(key.toLowerCase())) {
      throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', {
        httpStatus: 403,
      });
    }
  }
  if (params.patch && typeof params.patch === 'object') {
    for (const key of Object.keys(params.patch)) {
      if (DELETE_KEYS.has(key.toLowerCase())) {
        throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', {
          httpStatus: 403,
        });
      }
    }
  }
}

function sleepWithAbort(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAntigravityMcpHost({
  home,
  onEvent = () => {},
  onFeedback = () => {},
  clientFactory,
  probeCodexImpl = probeCodexDesktopBridgeStatus,
  discoverRuntimeImpl = discoverAntigravityBotdRuntime,
  probeOfflineImpl = probeOfflineInstallAndConfig,
} = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    throw botdError('BOTD_INVALID_HOST', 'Antigravity 宿主需要绝对路径配置目录。');
  }

  const dir = path.join(home, 'antigravity-mcp');
  const configFile = path.join(dir, 'config.json');
  const eventCursors = new Map(); // botId -> seq
  const seenEventKeys = new Set(); // bounded dedup set: seq:eventType:conversationId
  const eventWatchers = new Map(); // botId -> { controller, promise }

  function loadState() {
    try {
      const parsed = readPrivateJson(configFile);
      if (parsed && typeof parsed === 'object' && parsed.version === 1) {
        return {
          version: 1,
          profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
          conversations: parsed.conversations && typeof parsed.conversations === 'object' ? parsed.conversations : {},
        };
      }
    } catch (_) {}
    return { version: 1, profiles: {}, conversations: {} };
  }

  function saveState(state) {
    writePrivateJson(configFile, state);
  }

  function getProfile(botId = ANTIGRAVITY_BOT_ID) {
    const state = loadState();
    return state.profiles[botId] || state.profiles[ANTIGRAVITY_BOT_ID] || {
      allowedProjectIds: [],
      autoPollEvents: true,
    };
  }

  function configure({ botId = ANTIGRAVITY_BOT_ID, ...profile } = {}) {
    const clean = sanitizeProfile(profile);
    const state = loadState();
    state.profiles[botId] = clean;
    saveState(state);
    return redactObject(clean);
  }

  function getConfig({ botId = ANTIGRAVITY_BOT_ID } = {}) {
    const state = loadState();
    const profile = state.profiles[botId] || state.profiles[ANTIGRAVITY_BOT_ID] || null;
    return redactObject({
      version: 1,
      botId,
      configured: Boolean(profile),
      profile: profile || { allowedProjectIds: [], autoPollEvents: true },
      profiles: state.profiles,
      conversations: state.conversations,
    });
  }

  function getThreadBinding(threadId) {
    if (!threadId) return null;
    const state = loadState();
    return state.conversations[threadId] || null;
  }

  function saveThreadBinding(threadId, binding = {}) {
    if (!threadId) return;
    const state = loadState();
    const prev = state.conversations[threadId] || {};
    state.conversations[threadId] = {
      ...prev,
      ...binding,
      updatedAt: Date.now(),
    };
    saveState(state);
  }

  function resolveClient({ botId = ANTIGRAVITY_BOT_ID, runtimePathOverride, userHome, antigravityAppHome } = {}) {
    const profile = getProfile(botId);
    const discoveryOpts = {
      ...(runtimePathOverride || profile.runtimePathOverride
        ? { runtimePathOverride: runtimePathOverride || profile.runtimePathOverride }
        : {}),
      ...(userHome || profile.userHome ? { userHome: userHome || profile.userHome } : {}),
      ...(antigravityAppHome || profile.antigravityAppHome
        ? { antigravityAppHome: antigravityAppHome || profile.antigravityAppHome }
        : {}),
    };
    if (typeof clientFactory === 'function') {
      return clientFactory({ botId, profile, discoveryOpts });
    }
    return AntigravityMcpClient.fromRuntime(discoveryOpts);
  }

  function recordSeenEvent(ev) {
    const seq = ev?.seq ?? '';
    const type = ev?.eventType || ev?.event_type || ev?.type || '';
    const cid = ev?.conversationId || ev?.conversation_id || '';
    const key = `${seq}:${type}:${cid}`;
    if (seenEventKeys.has(key)) return false;
    seenEventKeys.add(key);
    if (seenEventKeys.size > 1000) {
      const oldest = seenEventKeys.values().next().value;
      if (oldest !== undefined) seenEventKeys.delete(oldest);
    }
    return true;
  }

  async function probe({
    botId = ANTIGRAVITY_BOT_ID,
    includeCodex = false,
    runtimePathOverride,
    userHome,
    antigravityAppHome,
    pluginDir,
    configPath,
    agentapiPath,
    env,
    codexOptions,
    signal,
  } = {}) {
    const profile = getProfile(botId);
    const offlineOpts = {
      ...(runtimePathOverride || profile.runtimePathOverride
        ? { runtimePathOverride: runtimePathOverride || profile.runtimePathOverride }
        : {}),
      ...(userHome || profile.userHome ? { userHome: userHome || profile.userHome } : {}),
      ...(antigravityAppHome || profile.antigravityAppHome
        ? { antigravityAppHome: antigravityAppHome || profile.antigravityAppHome }
        : {}),
      ...(pluginDir ? { pluginDir } : {}),
      ...(configPath ? { configPath } : {}),
      ...(agentapiPath ? { agentapiPath } : {}),
      ...(env ? { env } : {}),
    };

    const offlineStatus = probeOfflineImpl(offlineOpts);
    const runtimeDiscovery = discoverRuntimeImpl(offlineOpts);
    let antigravityStatus = offlineStatus;
    let projects = [];
    let lsReachable = false;

    let client = null;
    let clientErr = null;
    try {
      client = resolveClient({ botId, ...offlineOpts });
    } catch (err) {
      clientErr = err;
    }

    if (client) {
      const t0 = Date.now();
      try {
        await client.health({ signal });
        const latencyMs = Math.max(0, Date.now() - t0);
        const liveStatus = await client.status({ signal });
        projects = Array.isArray(liveStatus?.projects) ? redactObject(liveStatus.projects) : [];
        lsReachable = Boolean(liveStatus?.lsReachable ?? liveStatus?.connected?.lsReachable);
        const liveConnected = liveStatus?.connected && typeof liveStatus.connected === 'object'
          ? { ...liveStatus.connected, latencyMs: liveStatus.connected.latencyMs ?? latencyMs }
          : { ok: true, latencyMs, endpoint: runtimeDiscovery.endpoint, lsReachable };
        antigravityStatus = normalizeDesktopBridgeStatus({
          ...liveStatus,
          provider: 'antigravity',
          displayName: 'Antigravity Desktop',
          connected: liveConnected,
          sidecarSnippet: liveStatus?.configured?.configSnippet || offlineStatus.sidecarSnippet,
          checkedAt: new Date().toISOString(),
        });
      } catch (err) {
        const msg = redactSecrets(err?.message || 'botd 连接失败').text;
        const checks = (offlineStatus.checks || []).map(chk => (
          chk.id === 'daemon_health'
            ? { ...chk, status: 'fail', detail: `botd 探测失败: ${msg}` }
            : chk
        ));
        antigravityStatus = normalizeDesktopBridgeStatus({
          ...offlineStatus,
          connected: false,
          overallState: offlineStatus.installed && offlineStatus.configured ? 'degraded' : offlineStatus.overallState,
          checks,
          checkedAt: new Date().toISOString(),
        });
      }
    } else if (clientErr && runtimeDiscovery.rejected?.length) {
      const checks = (offlineStatus.checks || []).map(chk => (
        chk.id === 'daemon_health'
          ? { ...chk, status: 'fail', detail: redactSecrets(clientErr.message).text }
          : chk
      ));
      antigravityStatus = normalizeDesktopBridgeStatus({
        ...offlineStatus,
        checks,
      });
    }

    let codexStatus = null;
    let combined = null;
    if (includeCodex) {
      codexStatus = await probeCodexImpl({
        ...(userHome ? { userHome } : {}),
        ...(env ? { env } : {}),
        ...(codexOptions && typeof codexOptions === 'object' ? codexOptions : {}),
      });
      combined = buildCombinedDesktopBridgesStatus({
        antigravityStatus,
        codexStatus,
      });
    }

    return redactObject({
      ok: true,
      schemaVersion: DESKTOP_BRIDGE_STATUS_SCHEMA,
      ...antigravityStatus,
      antigravity: antigravityStatus,
      ...(codexStatus ? {
        codexhost: codexStatus,
        providers: combined.providers,
        items: combined.items,
      } : {}),
      projects,
      lsReachable,
      config: getConfig({ botId }),
    });
  }

  async function connect(opts = {}) {
    const botId = typeof opts.botId === 'string' && opts.botId.trim() ? opts.botId.trim() : ANTIGRAVITY_BOT_ID;
    const prev = getProfile(botId);
    const savedProfile = configure({
      botId,
      ...prev,
      ...opts,
    });
    if (opts.threadId && opts.conversationId) {
      saveThreadBinding(opts.threadId, {
        antigravityConversationId: String(opts.conversationId).trim(),
        ...(opts.projectId ? { projectId: String(opts.projectId).trim() } : {}),
        leaseController: 'BOT_STUDIO',
      });
    }
    const probed = await probe({
      botId,
      includeCodex: opts.includeCodex === true,
      runtimePathOverride: opts.runtimePathOverride,
      userHome: opts.userHome,
      antigravityAppHome: opts.antigravityAppHome,
      signal: opts.signal,
    });
    return {
      ok: true,
      botId,
      profile: savedProfile,
      status: probed.antigravity,
      overallState: probed.antigravity.overallState,
      connected: probed.antigravity.connected,
      projects: probed.projects,
      lsReachable: probed.lsReachable,
      ...(probed.codexhost ? { codexhost: probed.codexhost, items: probed.items } : {}),
    };
  }

  async function listSessions({ botId = ANTIGRAVITY_BOT_ID, pageSize = 60, includeArchived = true, projectId, tags, signal } = {}) {
    const client = resolveClient({ botId });
    return client.tool('list', {
      pageSize,
      includeArchived,
      ...(projectId ? { projectId } : {}),
      ...(Array.isArray(tags) ? { tags } : {}),
    }, { signal });
  }

  async function listProjects({ botId = ANTIGRAVITY_BOT_ID, signal } = {}) {
    const client = resolveClient({ botId });
    const res = await client.status({ signal });
    return {
      ok: true,
      projects: Array.isArray(res?.projects) ? redactObject(res.projects) : [],
      lsReachable: Boolean(res?.lsReachable ?? res?.connected?.lsReachable),
    };
  }

  async function createSession({
    botId = ANTIGRAVITY_BOT_ID,
    threadId,
    projectId,
    environmentId,
    title,
    prompt,
    model,
    tags,
    origin = 'botstudio',
    hop = 1,
    traceId,
    idempotencyKey,
    signal,
  } = {}) {
    const client = resolveClient({ botId });
    const res = await client.tool('create', {
      ...(projectId ? { projectId } : {}),
      ...(environmentId ? { environmentId } : {}),
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
      ...(Array.isArray(tags) ? { tags } : {}),
      origin,
      hop,
      ...(traceId ? { traceId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, { signal });
    if (threadId && res?.conversationId) {
      saveThreadBinding(threadId, {
        antigravityConversationId: res.conversationId,
        ...(projectId ? { projectId } : {}),
        leaseController: 'BOT_STUDIO',
      });
    }
    return res;
  }

  async function smartRename({ botId = ANTIGRAVITY_BOT_ID, conversationId, dryRun = false, force = false, idempotencyKey, signal } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid) throw botdError('INVALID_CONVERSATION_ID', 'smartRename 缺少 conversationId。');
    const client = resolveClient({ botId });
    return client.tool('smartRename', {
      conversationId: cid,
      dryRun: Boolean(dryRun),
      force: Boolean(force),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, { signal });
  }

  async function updateAnnotations({
    botId = ANTIGRAVITY_BOT_ID,
    conversationId,
    patch,
    title,
    pinned,
    starred,
    archived,
    tags,
    conversationGroupId,
    mergeWithCurrent = false,
    idempotencyKey,
    signal,
  } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid) throw botdError('INVALID_CONVERSATION_ID', 'updateAnnotations 缺少 conversationId。');
    assertNoDeleteInParams({ patch, title, pinned, starred, archived, tags, conversationGroupId });

    const nextPatch = {};
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      for (const [k, v] of Object.entries(patch)) {
        if (DELETE_KEYS.has(k.toLowerCase())) {
          throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', { httpStatus: 403 });
        }
        if (ALLOWED_ANNOTATION_KEYS.has(k)) {
          nextPatch[k] = v;
        }
      }
    }
    for (const [k, v] of Object.entries({ title, pinned, starred, archived, tags, conversationGroupId })) {
      if (v !== undefined && !Object.hasOwn(nextPatch, k)) {
        nextPatch[k] = v;
      }
    }

    const client = resolveClient({ botId });
    if (mergeWithCurrent) {
      const cur = await client.tool('get', { conversationId: cid }, { signal });
      const meta = cur?.conversation?.metadata || cur?.conversation || {};
      if (Array.isArray(meta.tags) && Array.isArray(nextPatch.tags)) {
        nextPatch.tags = [...new Set([...meta.tags, ...nextPatch.tags])];
      }
    }

    return client.tool('updateAnnotations', {
      conversationId: cid,
      patch: nextPatch,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, { signal });
  }

  async function proposeBatch({ botId = ANTIGRAVITY_BOT_ID, command, actions, signal } = {}) {
    if (Array.isArray(actions)) {
      for (const item of actions) {
        assertNoDeleteInParams(item);
        const act = typeof item?.action === 'string' ? item.action.trim().toLowerCase() : '';
        if (DELETE_KEYS.has(act)) {
          throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', { httpStatus: 403 });
        }
      }
    }
    const client = resolveClient({ botId });
    return client.batch({
      dryRun: true,
      ...(command ? { command } : {}),
      ...(Array.isArray(actions) ? { actions } : {}),
    }, { signal });
  }

  async function applyBatch({ botId = ANTIGRAVITY_BOT_ID, planHash, signal } = {}) {
    const hash = String(planHash || '').trim();
    if (!hash) throw botdError('PLAN_HASH_REQUIRED', 'applyBatch 缺少 planHash。');
    const client = resolveClient({ botId });
    return client.batch({ dryRun: false, planHash: hash }, { signal });
  }

  async function undoBatch({ botId = ANTIGRAVITY_BOT_ID, planHash, signal } = {}) {
    const hash = String(planHash || '').trim();
    if (!hash) throw botdError('PLAN_HASH_REQUIRED', 'undoBatch 缺少 planHash。');
    const client = resolveClient({ botId });
    return client.batch({ action: 'undo', planHash: hash }, { signal });
  }

  async function steerSession({
    botId = ANTIGRAVITY_BOT_ID,
    conversationId,
    prompt,
    idempotencyKey,
    holder = 'botstudio',
    title,
    forceLease = false,
    hop = 0,
    callerHop = 0,
    signal,
  } = {}) {
    const cid = String(conversationId || '').trim();
    const cleanPrompt = String(prompt || '').trim();
    if (!cid) throw botdError('INVALID_CONVERSATION_ID', 'steerSession 缺少 conversationId。');
    if (!cleanPrompt) throw botdError('PROMPT_REQUIRED', 'steerSession 缺少 prompt。');
    const client = resolveClient({ botId });
    return client.steer({
      conversationId: cid,
      prompt: cleanPrompt,
      holder,
      forceLease: Boolean(forceLease),
      hop,
      callerHop,
      ...(title ? { title } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, { signal });
  }

  async function releaseLease({ botId = ANTIGRAVITY_BOT_ID, conversationId, reason = 'bot_release', signal } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid) throw botdError('INVALID_CONVERSATION_ID', 'releaseLease 缺少 conversationId。');
    const client = resolveClient({ botId });
    return client.tool('releaseLease', { conversationId: cid, reason }, { signal });
  }

  async function requestSoftCancel({ botId = ANTIGRAVITY_BOT_ID, conversationId, signal } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid) throw botdError('INVALID_CONVERSATION_ID', 'requestSoftCancel 缺少 conversationId。');
    const client = resolveClient({ botId });
    return client.tool('requestSoftCancel', { conversationId: cid }, { signal });
  }

  async function pollEvents({
    botId = ANTIGRAVITY_BOT_ID,
    sinceSeq,
    since,
    limit = 50,
    waitSeconds,
    threadId = '',
    runId = '',
    signal,
  } = {}) {
    const client = resolveClient({ botId });
    const explicitCursor = sinceSeq ?? since;
    const cursor = Number.isInteger(explicitCursor) && explicitCursor >= 0
      ? explicitCursor
      : (eventCursors.get(botId) || 0);

    const res = await client.events({
      since: cursor,
      limit,
      ...(waitSeconds !== undefined ? { wait_s: waitSeconds } : {}),
    }, { signal });

    const rawEvents = Array.isArray(res?.events) ? res.events : [];
    const acceptedEvents = [];
    const aguiEvents = [];
    const approvals = [];

    for (const rawEv of rawEvents) {
      if (!recordSeenEvent(rawEv)) continue;
      const ev = redactObject(rawEv);
      acceptedEvents.push(ev);
      const mapped = mapBotdEventToAguiEvents(ev, { botId, threadId, runId });
      aguiEvents.push(...mapped);

      let approvalCard = null;
      const evType = String(ev?.eventType || ev?.event_type || ev?.type || '').trim();
      if (evType === 'WAITING_HUMAN_APPROVAL') {
        approvalCard = projectApprovalCard(ev, { botId });
        approvals.push(approvalCard);
        try {
          onFeedback({
            kind: 'approval',
            botId,
            conversationId: ev.conversationId || ev.conversation_id || '',
            card: approvalCard,
            event: ev,
            ts: Date.now(),
          });
        } catch (_) {}
      }

      try {
        onEvent({
          type: 'antigravity:event',
          botId,
          event: ev,
          aguiEvents: mapped,
          ...(approvalCard ? { approvalCard } : {}),
        });
      } catch (_) {}
    }

    const nextSince = Number.isInteger(res?.nextSince)
      ? res.nextSince
      : (acceptedEvents.length && Number.isInteger(acceptedEvents.at(-1)?.seq)
        ? acceptedEvents.at(-1).seq
        : cursor);
    eventCursors.set(botId, nextSince);

    return {
      ok: true,
      botId,
      events: acceptedEvents,
      aguiEvents,
      approvals,
      since: cursor,
      nextSince,
    };
  }

  function startEventWatch({
    botId = ANTIGRAVITY_BOT_ID,
    limit = 50,
    waitSeconds = 20,
    baseBackoffMs = 1000,
    maxBackoffMs = 5000,
  } = {}) {
    if (eventWatchers.has(botId)) return { ok: true, botId, watching: true };
    const controller = new AbortController();
    const backoffSteps = [baseBackoffMs, 2500, maxBackoffMs];
    let errorCount = 0;

    const promise = (async () => {
      while (!controller.signal.aborted) {
        try {
          await pollEvents({
            botId,
            limit,
            waitSeconds,
            signal: controller.signal,
          });
          errorCount = 0;
        } catch (err) {
          if (controller.signal.aborted || err?.code === 'BOTD_ABORTED') break;
          const delay = backoffSteps[Math.min(errorCount, backoffSteps.length - 1)];
          errorCount += 1;
          await sleepWithAbort(delay, controller.signal);
        }
      }
    })().finally(() => {
      if (eventWatchers.get(botId)?.controller === controller) {
        eventWatchers.delete(botId);
      }
    });

    eventWatchers.set(botId, { controller, promise });
    return { ok: true, botId, watching: true };
  }

  async function stopEventWatch({ botId = ANTIGRAVITY_BOT_ID } = {}) {
    const entry = eventWatchers.get(botId);
    if (!entry) return { ok: true, botId, watching: false };
    entry.controller.abort();
    await entry.promise.catch(() => {});
    return { ok: true, botId, watching: false };
  }

  async function runBotTurn({
    botId = ANTIGRAVITY_BOT_ID,
    threadId = '',
    conversationId = '',
    projectId = '',
    environmentId = '',
    title = '',
    text = '',
    prompt = '',
    idempotencyKey = '',
    requestId = '',
    signal,
    guard = () => {},
    onProgress = () => {},
    onDelta = () => {},
    onAguiEvent = () => {},
    onApproval = () => {},
    onLeaseRevoked = () => {},
    pollIntervalMs = 350,
    timeoutMs = 120000,
  } = {}) {
    const cleanPrompt = String(prompt || text || '').trim();
    if (!cleanPrompt) {
      throw botdError('PROMPT_REQUIRED', '发送给 Antigravity 的内容不能为空。');
    }

    const checkGuard = () => {
      if (signal?.aborted) throw botdError('BOTD_ABORTED', 'Antigravity 回合已取消。');
      const ok = guard();
      if (ok === false) throw botdError('BOTD_ABORTED', '当前回合已终止。');
    };
    checkGuard();

    const profile = getProfile(botId);
    const binding = threadId ? getThreadBinding(threadId) : null;
    let targetConversationId = String(
      conversationId || binding?.antigravityConversationId || profile.defaultConversationId || ''
    ).trim();
    const targetProjectId = String(
      projectId || binding?.projectId || profile.defaultProjectId || profile.allowedProjectIds?.[0] || ''
    ).trim();

    const effectiveRunId = `agy-run-${requestId || crypto.randomUUID().slice(0, 12)}`;
    const effectiveThreadId = threadId || targetConversationId || botId;
    const emitAgui = ev => {
      try { onAguiEvent(ev); } catch (_) {}
      try { onEvent({ type: 'antigravity:agui', botId, aguiEvent: ev }); } catch (_) {}
    };
    const emitLine = ev => {
      const line = formatAntigravityProgressLine(ev);
      if (line) {
        try { onDelta(`${line}\n`); } catch (_) {}
      }
      try { onProgress(ev); } catch (_) {}
    };

    emitLine({ phase: 'connecting' });
    const client = resolveClient({ botId });
    const idem = idempotencyKey || requestId || crypto.randomUUID();
    let initialTranscriptCursor = 0;

    if (targetConversationId) {
      try {
        const steerRes = await client.steer({
          conversationId: targetConversationId,
          prompt: cleanPrompt,
          idempotencyKey: idem,
          holder: 'botstudio',
          ...(title ? { title } : {}),
        }, { signal });
        initialTranscriptCursor = steerRes?.transcriptCursor || 0;
      } catch (err) {
        if (err?.code === 'LEASE_HELD_BY_HUMAN') {
          const revokeEv = {
            eventType: 'LEASE_REVOKED_BY_HUMAN',
            conversationId: targetConversationId,
            payload: err?.response || {},
          };
          for (const aguiEv of mapBotdEventToAguiEvents(revokeEv, {
            botId,
            threadId: effectiveThreadId,
            runId: effectiveRunId,
          })) {
            emitAgui(aguiEv);
          }
          try { onLeaseRevoked(revokeEv); } catch (_) {}
        }
        throw err;
      }
    } else {
      if (!targetProjectId) {
        throw botdError(
          'PROJECT_OR_CONVERSATION_REQUIRED',
          '请指定目标 Antigravity conversationId 或 projectId（或在连接配置中设置默认项目）。'
        );
      }
      const created = await createSession({
        botId,
        threadId,
        projectId: targetProjectId,
        environmentId,
        title,
        prompt: cleanPrompt,
        idempotencyKey: idem,
        signal,
      });
      targetConversationId = String(created?.conversationId || '').trim();
      if (!targetConversationId) {
        throw botdError('BOTD_CREATE_FAILED', '未能获取新创建的 Antigravity 会话 ID。');
      }
    }

    if (threadId && targetConversationId) {
      saveThreadBinding(threadId, {
        antigravityConversationId: targetConversationId,
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
        leaseController: 'BOT_STUDIO',
      });
    }

    // Emit initial RUN_STARTED + STEP_STARTED
    for (const aguiEv of mapBotdEventToAguiEvents({
      eventType: 'STEER_DISPATCHED',
      conversationId: targetConversationId,
      payload: { conversationId: targetConversationId, transcriptCursor: initialTranscriptCursor },
    }, { botId, threadId: effectiveThreadId, runId: effectiveRunId })) {
      emitAgui(aguiEv);
    }
    emitLine({ eventType: 'STEER_DISPATCHED', conversationId: targetConversationId });

    const deadline = Date.now() + Math.max(1000, timeoutMs);
    const assistantChunks = [];
    const emittedApprovalIds = new Set();
    let softCancelled = false;
    let leaseRevoked = false;
    let finished = false;
    let finalReason = '';

    const onAbortSoftCancel = () => {
      void requestSoftCancel({ botId, conversationId: targetConversationId }).catch(() => {});
    };
    signal?.addEventListener('abort', onAbortSoftCancel, { once: true });

    try {
      while (!finished) {
        checkGuard();
        if (Date.now() > deadline) {
          throw botdError('BOTD_TURN_TIMEOUT', `Antigravity 会话 ${targetConversationId} 等待超时，仍在桌面端运行。`, {
            conversationId: targetConversationId,
            outcomeUnknown: true,
          });
        }

        const polled = await pollEvents({
          botId,
          limit: 50,
          threadId: effectiveThreadId,
          runId: effectiveRunId,
          signal,
        });

        for (const ev of polled.events) {
          const evCid = String(ev.conversationId || ev.conversation_id || '').trim();
          if (evCid && evCid !== targetConversationId) continue;
          const evType = String(ev.eventType || ev.event_type || ev.type || '').trim();
          const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};

          emitLine(ev);
          const aguiMapped = mapBotdEventToAguiEvents(ev, {
            botId,
            threadId: effectiveThreadId,
            runId: effectiveRunId,
          });
          for (const aguiEv of aguiMapped) {
            emitAgui(aguiEv);
            if (aguiEv.type === EventType.TEXT_MESSAGE_CONTENT && aguiEv.delta) {
              assistantChunks.push(aguiEv.delta);
            }
          }

          if (evType === 'WAITING_HUMAN_APPROVAL') {
            const card = projectApprovalCard(ev, { botId });
            if (!emittedApprovalIds.has(card.requestId)) {
              emittedApprovalIds.add(card.requestId);
              try { onApproval(card, ev); } catch (_) {}
            }
          } else if (evType === 'LEASE_REVOKED_BY_HUMAN') {
            leaseRevoked = true;
            finished = true;
            saveThreadBinding(threadId, { leaseController: 'HUMAN' });
            try { onLeaseRevoked(ev); } catch (_) {}
            break;
          } else if (evType === 'SOFT_CANCEL_APPLIED') {
            softCancelled = true;
            finished = true;
            finalReason = 'soft_cancelled';
            break;
          } else if (evType === 'RECURSION_BLOCKED') {
            throw botdError('RECURSION_BLOCKED', '已拦截 Antigravity 反向递归回派 Bot Studio。', {
              conversationId: targetConversationId,
            });
          } else if (evType === 'SESSION_IDLE') {
            finished = true;
            break;
          } else if (evType === 'SESSION_PROGRESS' || evType === 'ASSISTANT_DELTA') {
            const chunk = sanitizeCardControlText(payload.delta || payload.text || '', 4000);
            if (chunk && !assistantChunks.includes(chunk)) {
              assistantChunks.push(chunk);
            }
          }
        }

        if (!finished) {
          await sleepWithAbort(pollIntervalMs, signal);
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbortSoftCancel);
    }

    const combinedText = assistantChunks.join('').trim();
    const reply = formatAntigravityFinalReply({
      text: combinedText,
      conversationId: targetConversationId,
      softCancelled,
      leaseRevoked,
      reason: finalReason,
    });

    return {
      ok: true,
      text: reply,
      model: 'antigravity-mcp',
      conversationId: targetConversationId,
      softCancelled,
      leaseRevoked,
      completion: {
        status: softCancelled ? 'cancelled' : (leaseRevoked ? 'lease_revoked' : 'confirmed'),
      },
    };
  }

  async function close() {
    const stops = [...eventWatchers.keys()].map(id => stopEventWatch({ botId: id }));
    await Promise.allSettled(stops);
  }

  return {
    configFile,
    getConfig,
    getProfile,
    configure,
    probe,
    connect,
    listSessions,
    listProjects,
    createSession,
    smartRename,
    updateAnnotations,
    proposeBatch,
    applyBatch,
    undoBatch,
    steerSession,
    releaseLease,
    requestSoftCancel,
    pollEvents,
    startEventWatch,
    stopEventWatch,
    isWatchingEvents: (botId = ANTIGRAVITY_BOT_ID) => eventWatchers.has(botId),
    runBotTurn,
    close,
  };
}

module.exports = {
  createAntigravityMcpHost,
  mapBotdEventToAguiEvents,
  projectApprovalCard,
  sanitizeProfile,
  redactObject,
};
