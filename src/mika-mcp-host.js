'use strict';

// Host-side manager for Bot Studio <-> Mika / WeMika MCP phone linkage.
// Persists connection profiles & conversation mappings under `<home>/mika-mcp/config.json`
// with private (0600) permissions and manages active task lifecycles (wait, answer,
// steer, cancel, idempotent request_id recovery, optional Magpie reverse relay).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  DEFAULT_LOCAL_PORT,
  MikaMcpClient,
  mikaError,
  validatePackageName,
  validateSerial,
  validateToken,
  validateMcpUrl,
  ensureUsbConnection,
  execAdb,
  generateRequestId,
} = require('./mika-mcp-client');
const {
  MIKA_PHONE_BOT_ID,
  formatMikaProgressLine,
  formatMikaFinalReply,
} = require('./mika-phone-bot');
const {
  mikaFeedbackDedupeKey,
  mikaFeedbackContentFingerprint,
} = require('./mika-phone-tools');

const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);
const DEFAULT_WAIT_SLICE_SECONDS = 25;
const DEFAULT_MAX_RUN_MS = 15 * 60 * 1000;

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw mikaError('MIKA_INVALID_STATE_DIR', 'Mika 配置目录无效。');
  }
  try { fs.chmodSync(dirPath, 0o700); } catch (_) {}
}

function writePrivateJson(filePath, data) {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, filePath);
}

function readPrivateJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function sanitizeProfile(profile = {}) {
  if (!profile || typeof profile !== 'object') {
    throw mikaError('MIKA_INVALID_CONFIG', 'Mika 连接配置无效。');
  }
  const transport = profile.transport === 'http' || profile.transport === 'wifi' || profile.transport === 'relay'
    ? 'http'
    : 'usb';
  const out = {
    transport,
    autoUnlock: profile.autoUnlock === true,
    updatedAt: Date.now(),
  };
  if (transport === 'usb') {
    if (profile.serial) out.serial = validateSerial(profile.serial);
    if (profile.packageName) out.packageName = validatePackageName(profile.packageName);
    if (profile.localPort !== undefined && profile.localPort !== null && profile.localPort !== '') {
      const lp = Number(profile.localPort);
      if (!Number.isInteger(lp) || lp <= 0 || lp > 65535) {
        throw mikaError('MIKA_INVALID_CONFIG', 'localPort 必须是有效端口号。');
      }
      out.localPort = lp;
    }
    if (profile.magpieRelayPort === false) {
      out.magpieRelayPort = false;
    } else if (profile.magpieRelayPort === 'auto' || profile.magpieRelayPort === undefined || profile.magpieRelayPort === null || profile.magpieRelayPort === '') {
      out.magpieRelayPort = 'auto';
    } else {
      const p = Number(profile.magpieRelayPort);
      if (!Number.isInteger(p) || p <= 0 || p > 65535) {
        throw mikaError('MIKA_INVALID_CONFIG', 'magpieRelayPort 必须是有效端口号、auto 或 false。');
      }
      out.magpieRelayPort = p;
    }
  } else {
    out.url = validateMcpUrl(profile.url);
    out.token = validateToken(profile.token);
    if (profile.label) out.label = String(profile.label).trim().slice(0, 80);
  }
  return out;
}

function redactProfileForView(profile) {
  if (!profile) return null;
  const copy = { ...profile };
  if (copy.token) {
    copy.hasToken = true;
    delete copy.token;
  }
  return copy;
}

function detectFlavor({ serverInfo, tools = [], packageName = '' } = {}) {
  const toolNames = tools.map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
  if (packageName === 'com.botstudio.wemika' || toolNames.some(n => n.startsWith('wemika_'))) {
    return 'wemika';
  }
  if (typeof serverInfo?.title === 'string' && /wemika/i.test(serverInfo.title)) {
    return 'wemika';
  }
  return 'mika';
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h)) return true;
  if (/^::ffff:127\./.test(h)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)) return true;
  return false;
}

function callbackRegistrationKey({ transport, serial, port, url, token, remoteToken, boot }) {
  const tokenDigest = crypto.createHash('sha256').update(String(token || '')).digest('hex').slice(0, 16);
  const remoteDigest = remoteToken
    ? crypto.createHash('sha256').update(String(remoteToken)).digest('hex').slice(0, 16)
    : '';
  return JSON.stringify([transport || '', serial || '', port || '', url || '', tokenDigest, remoteDigest, boot || '']);
}

function createMikaMcpHost({
  home,
  adbPath,
  ensureUsb = ensureUsbConnection,
  execAdbImpl = execAdb,
  createClient = opts => new MikaMcpClient(opts),
  getCallbackConfig = null,
  onEvent = () => {},
  onFeedback = () => {},
  waitSliceSeconds = DEFAULT_WAIT_SLICE_SECONDS,
  maxRunMs = DEFAULT_MAX_RUN_MS,
  minWaitSeconds = 5,
} = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    throw mikaError('MIKA_INVALID_HOST', 'Mika 宿主需要绝对路径配置目录。');
  }
  const dir = path.join(home, 'mika-mcp');
  const configFile = path.join(dir, 'config.json');
  const activeTasks = new Map(); // botId -> active record
  const trackedTasks = new Map(); // taskId / requestId -> tracked record
  const deliveredFeedbackKeys = new Set(); // dedupe keys (terminal: taskId:status; prompt: taskId:status:fp)
  const feedbackLog = [];
  const eventCursors = new Map(); // botId -> latest seq
  const eventWatchers = new Map(); // botId -> { controller, promise }
  const registeredCallbackKeys = new Map(); // botId -> registration signature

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

  function getProfile(botId = MIKA_PHONE_BOT_ID) {
    const state = loadState();
    return state.profiles[botId] || state.profiles[MIKA_PHONE_BOT_ID] || {
      transport: 'usb',
      magpieRelayPort: 'auto',
      autoUnlock: false,
    };
  }

  function isConfigured(botId = MIKA_PHONE_BOT_ID) {
    const state = loadState();
    return Boolean(
      state.profiles[botId] ||
      state.profiles[MIKA_PHONE_BOT_ID] ||
      (botId === MIKA_PHONE_BOT_ID && Object.values(state.profiles).some(Boolean))
    );
  }

  function emitFeedback(rawFeedback, { suppressDelivery = false } = {}) {
    if (!rawFeedback || typeof rawFeedback !== 'object' || !rawFeedback.taskId || !rawFeedback.status) return null;
    const waitingFor = rawFeedback.waitingFor ?? rawFeedback.waiting_for ?? null;
    const feedback = {
      id: `mikafb_${crypto.randomUUID().slice(0, 12)}`,
      ts: Date.now(),
      taskId: String(rawFeedback.taskId),
      status: String(rawFeedback.status),
      callerBotId: String(rawFeedback.callerBotId || rawFeedback.profileBotId || MIKA_PHONE_BOT_ID),
      callerRunId: rawFeedback.callerRunId || null,
      profileBotId: String(rawFeedback.profileBotId || MIKA_PHONE_BOT_ID),
      goal: String(rawFeedback.goal || ''),
      conversationId: rawFeedback.conversationId || null,
      answer: rawFeedback.answer ? String(rawFeedback.answer) : null,
      reason: rawFeedback.reason ? String(rawFeedback.reason) : null,
      question: rawFeedback.question ? String(rawFeedback.question) : null,
      options: Array.isArray(rawFeedback.options) ? rawFeedback.options : null,
      waitingFor: waitingFor ? String(waitingFor) : null,
      app: rawFeedback.app || null,
      message: rawFeedback.message || null,
      verified: rawFeedback.verified ?? null,
      source: rawFeedback.source || 'watcher',
      inlineDelivered: suppressDelivery === true,
    };
    const dedupeKey = mikaFeedbackDedupeKey(feedback);
    if (deliveredFeedbackKeys.has(dedupeKey)) return null;
    deliveredFeedbackKeys.add(dedupeKey);
    if (deliveredFeedbackKeys.size > 500) {
      const oldest = deliveredFeedbackKeys.values().next().value;
      if (oldest !== undefined) deliveredFeedbackKeys.delete(oldest);
    }
    const fp = mikaFeedbackContentFingerprint(feedback);
    if (fp) feedback.contentFingerprint = fp;
    feedbackLog.unshift(feedback);
    if (feedbackLog.length > 100) feedbackLog.length = 100;
    try { onEvent({ type: 'mika:feedback', ...feedback }); } catch (_) {}
    if (!suppressDelivery) {
      try { onFeedback(feedback); } catch (_) {}
    }
    return feedback;
  }

  function recentFeedback(limit = 20) {
    const bounded = Math.max(1, Math.min(100, Number(limit) || 20));
    return feedbackLog.slice(0, bounded);
  }

  function configure({ botId = MIKA_PHONE_BOT_ID, ...profile } = {}) {
    const clean = sanitizeProfile(profile);
    const state = loadState();
    state.profiles[botId] = clean;
    saveState(state);
    registeredCallbackKeys.delete(botId);
    return redactProfileForView(clean);
  }

  function getConversation(botId = MIKA_PHONE_BOT_ID) {
    const state = loadState();
    return state.conversations[botId]?.conversationId || null;
  }

  function saveConversation(botId, conversationId, lastTaskId) {
    if (!botId || !conversationId) return;
    const state = loadState();
    state.conversations[botId] = {
      conversationId,
      lastTaskId: lastTaskId || null,
      updatedAt: Date.now(),
    };
    saveState(state);
  }

  function resetConversation(botId = MIKA_PHONE_BOT_ID) {
    const state = loadState();
    delete state.conversations[botId];
    saveState(state);
    return { ok: true, botId };
  }

  async function resolveClient({ botId = MIKA_PHONE_BOT_ID, profileOverride, signal } = {}) {
    const profile = profileOverride ? sanitizeProfile(profileOverride) : getProfile(botId);
    let conn;
    if (profile.transport === 'usb') {
      conn = await ensureUsb({
        serial: profile.serial,
        packageName: profile.packageName,
        localPort: profile.localPort ?? null,
        magpieRelayPort: profile.magpieRelayPort ?? 'auto',
        adbPath,
        signal,
      });
    } else {
      conn = {
        transport: 'http',
        url: profile.url,
        token: profile.token,
        label: profile.label || null,
      };
    }

    const client = createClient({
      url: conn.url,
      token: conn.token,
      onReconnect: profile.transport === 'usb'
        ? async ({ signal: reconnectSignal } = {}) => {
          const reconnected = await ensureUsb({
            serial: conn.serial || profile.serial,
            packageName: conn.packageName || profile.packageName,
            localPort: conn.localPort ?? profile.localPort ?? null,
            magpieRelayPort: profile.magpieRelayPort ?? 'auto',
            adbPath,
            signal: reconnectSignal || signal,
          });
          registeredCallbackKeys.delete(botId);
          const cfg = typeof getCallbackConfig === 'function' ? (getCallbackConfig() || null) : null;
          if (reconnected?.transport === 'usb' && reconnected?.serial && cfg && Number.isInteger(cfg.port) && cfg.port > 0 && cfg.token) {
            void execAdbImpl(
              ['-s', reconnected.serial, 'reverse', `tcp:${cfg.port}`, `tcp:${cfg.port}`],
              { adbPath, signal: reconnectSignal || signal }
            ).catch(() => {});
          }
          return reconnected;
        }
        : null,
    });
    return { client, connection: conn, profile };
  }

  async function probe({ botId = MIKA_PHONE_BOT_ID, profileOverride, signal } = {}) {
    const { client, connection, profile } = await resolveClient({ botId, profileOverride, signal });
    const init = await client.initialize({ signal });
    const tools = await client.listTools({ signal });
    const toolNames = tools.map(t => t.name);
    const callbackSync = await maybeEnsureCallbackRegistered({ botId, client, connection, tools, signal, force: true });
    let deviceState = null;
    if (toolNames.includes('mika_device_state')) {
      try { deviceState = await client.deviceState({ signal }); } catch (_) {}
    }
    const flavor = detectFlavor({ serverInfo: init?.serverInfo, tools, packageName: connection.packageName });
    const active = activeTasks.get(botId) || null;
    return {
      ok: true,
      botId,
      connected: true,
      flavor,
      transport: connection.transport,
      url: connection.url,
      ...(connection.serial ? { serial: connection.serial } : {}),
      ...(connection.model ? { model: connection.model } : {}),
      ...(connection.packageName ? { packageName: connection.packageName } : {}),
      ...(connection.magpieRelayPort ? { magpieRelayPort: connection.magpieRelayPort } : {}),
      serverInfo: init?.serverInfo || null,
      protocolVersion: init?.protocolVersion || null,
      tools: toolNames,
      supportsSteer: toolNames.includes('mika_steer_task'),
      supportsUnlock: toolNames.includes('mika_unlock_device'),
      supportsWemikaTools: toolNames.some(n => n.startsWith('wemika_')),
      callbackRegistered: callbackSync?.ok === true,
      deviceState,
      conversationId: getConversation(botId),
      activeTask: active ? snapshotActive(active) : null,
      profile: redactProfileForView(profile),
    };
  }

  function snapshotActive(record) {
    if (!record) return null;
    return {
      botId: record.botId,
      taskId: record.taskId,
      requestId: record.requestId,
      conversationId: record.conversationId,
      status: record.status,
      step: record.step ?? null,
      progress: record.progress || '',
      question: record.question || null,
      options: record.options || null,
      waitingFor: record.waitingFor || null,
      app: record.app || null,
      answerable: record.status === 'waiting_for_answer',
      updatedAt: record.updatedAt,
    };
  }

  function getActiveTask(botId = MIKA_PHONE_BOT_ID) {
    return snapshotActive(activeTasks.get(botId) || null);
  }

  function findActiveByTaskOrBot({ botId, taskId } = {}) {
    if (taskId) {
      for (const rec of activeTasks.values()) {
        if (rec.taskId === taskId || rec.requestId === taskId) return rec;
      }
      for (const tracked of new Set(trackedTasks.values())) {
        if (tracked.taskId === taskId || tracked.requestId === taskId) return tracked;
      }
    }
    if (botId && activeTasks.has(botId)) return activeTasks.get(botId);
    const liveTracked = [...new Set(trackedTasks.values())].filter(t => !TERMINAL_STATUSES.has(t.status));
    if (botId) {
      const match = liveTracked.findLast(t => t.callerBotId === botId || t.profileBotId === botId);
      if (match) return match;
    }
    if (!botId && !taskId && activeTasks.size === 1) return [...activeTasks.values()][0];
    if (!taskId && liveTracked.length === 1) return liveTracked[0];
    return null;
  }

  async function answerActive({ botId, taskId, text, signal } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) throw mikaError('MIKA_INVALID_ANSWER', '回复内容不能为空。');
    const rec = findActiveByTaskOrBot({ botId, taskId });
    const targetBotId = rec?.botId || botId || MIKA_PHONE_BOT_ID;
    const targetTaskId = taskId || rec?.taskId;
    if (!targetTaskId) throw mikaError('MIKA_NO_ACTIVE_TASK', '当前没有等待回复的手机任务。');
    const client = rec?.client || (await resolveClient({ botId: targetBotId, signal })).client;
    const res = await client.answerTask(targetTaskId, cleanText, { signal });
    if (rec) {
      rec.status = 'running';
      rec.question = null;
      rec.options = null;
      rec.updatedAt = Date.now();
    }
    onEvent({ type: 'mika:answered', botId: targetBotId, taskId: targetTaskId });
    return { ok: true, botId: targetBotId, taskId: targetTaskId, ...res };
  }

  async function steerActive({ botId, taskId, text, signal } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText) throw mikaError('MIKA_INVALID_STEER', '补充指令不能为空。');
    const rec = findActiveByTaskOrBot({ botId, taskId });
    const targetBotId = rec?.botId || botId || MIKA_PHONE_BOT_ID;
    const targetTaskId = taskId || rec?.taskId;
    if (!targetTaskId) throw mikaError('MIKA_NO_ACTIVE_TASK', '当前没有正在运行的手机任务。');
    const client = rec?.client || (await resolveClient({ botId: targetBotId, signal })).client;
    const res = await client.steerTask(targetTaskId, cleanText, { signal });
    onEvent({ type: 'mika:steered', botId: targetBotId, taskId: targetTaskId, messageId: res?.message_id || null });
    return { ok: true, botId: targetBotId, taskId: targetTaskId, ...res };
  }

  async function cancelActive({ botId, taskId, signal } = {}) {
    const rec = findActiveByTaskOrBot({ botId, taskId });
    const targetBotId = rec?.botId || botId || MIKA_PHONE_BOT_ID;
    const targetTaskId = taskId || rec?.taskId;
    if (!targetTaskId) return { ok: true, cancelled: false, reason: 'no_active_task' };
    const client = rec?.client || (await resolveClient({ botId: targetBotId, signal })).client;
    const res = await client.cancelTask(targetTaskId, { signal });
    onEvent({ type: 'mika:cancelled', botId: targetBotId, taskId: targetTaskId });
    return { ok: true, botId: targetBotId, taskId: targetTaskId, ...res };
  }

  async function callMikaTool({ botId = MIKA_PHONE_BOT_ID, name, arguments: args = {}, signal } = {}) {
    if (typeof name !== 'string' || !name.trim()) {
      throw mikaError('MIKA_INVALID_TOOL', '工具名称不能为空。');
    }
    const { client } = await resolveClient({ botId, signal });
    const result = await client.callTool(name.trim(), args && typeof args === 'object' ? args : {}, { signal, allowReconnect: true });
    return { ok: true, botId, tool: name.trim(), result };
  }

  async function getWemikaSummary({ botId = MIKA_PHONE_BOT_ID, query, limit = 30, includeAnalysis = false, signal } = {}) {
    const { client } = await resolveClient({ botId, signal });
    const tools = await client.listTools({ signal });
    if (!tools.some(t => t.name === 'wemika_status')) {
      throw mikaError('MIKA_WEMIKA_REQUIRED', '当前连接的手机端为官方 Mika，未提供 WeMika 微信/CRM 扩展工具。');
    }
    const status = await client.callTool('wemika_status', {}, { signal, allowReconnect: true });
    const crmArgs = { limit: Math.max(1, Math.min(100, Number(limit) || 30)), include_analysis: includeAnalysis === true };
    if (typeof query === 'string' && query.trim()) crmArgs.query = query.trim();
    const crm = await client.callTool('wemika_crm_summary', crmArgs, { signal, allowReconnect: true });
    return { ok: true, botId, status, crm };
  }

  async function pollWemikaEvents({ botId = MIKA_PHONE_BOT_ID, sinceSeq, limit = 30, waitSeconds = 0, signal } = {}) {
    const { client } = await resolveClient({ botId, signal });
    const cursor = Number.isInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : (eventCursors.get(botId) || 0);
    const boundedWait = Math.max(0, Math.min(25, Math.floor(Number(waitSeconds) || 0)));
    const result = await client.callTool('wemika_events_poll', {
      since_seq: cursor,
      limit: Math.max(1, Math.min(100, Math.floor(Number(limit) || 30))),
      wait_s: boundedWait,
    }, { signal, timeoutMs: (boundedWait + 15) * 1000, allowReconnect: true });
    if (Number.isInteger(result?.next_seq)) {
      eventCursors.set(botId, result.next_seq);
    }
    if (Array.isArray(result?.events)) {
      for (const ev of result.events) {
        try { onEvent({ type: 'mika:wemika-event', botId, event: ev }); } catch (_) {}
      }
    }
    return { ok: true, botId, ...result };
  }

  function startWemikaEventWatch({ botId = MIKA_PHONE_BOT_ID } = {}) {
    if (eventWatchers.has(botId)) return { ok: true, botId, watching: true };
    const controller = new AbortController();
    const promise = (async () => {
      while (!controller.signal.aborted) {
        try {
          await pollWemikaEvents({ botId, waitSeconds: 20, signal: controller.signal });
        } catch (err) {
          if (controller.signal.aborted || err?.code === 'MIKA_ABORTED') break;
          await new Promise(resolve => {
            const t = setTimeout(resolve, 2500);
            controller.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
        }
      }
    })().finally(() => {
      if (eventWatchers.get(botId)?.controller === controller) eventWatchers.delete(botId);
    });
    eventWatchers.set(botId, { controller, promise });
    return { ok: true, botId, watching: true };
  }

  async function stopWemikaEventWatch({ botId = MIKA_PHONE_BOT_ID } = {}) {
    const entry = eventWatchers.get(botId);
    if (!entry) return { ok: true, botId, watching: false };
    entry.controller.abort();
    await entry.promise.catch(() => {});
    return { ok: true, botId, watching: false };
  }

  async function maybeEnsureCallbackRegistered({
    botId = MIKA_PHONE_BOT_ID,
    client,
    connection,
    tools,
    signal,
    force = false,
  } = {}) {
    const cfg = typeof getCallbackConfig === 'function' ? (getCallbackConfig() || null) : null;
    if (!cfg || !cfg.token) return { ok: false, skipped: true, reason: 'no_callback_config' };
    const toolList = Array.isArray(tools) ? tools : await client.listTools({ signal });
    if (!toolList.some(t => (typeof t === 'string' ? t : t?.name) === 'wemika_set_callback')) {
      return { ok: false, unsupported: true };
    }
    let callbackPort = null;
    let targetUrl = null;
    if (connection?.transport === 'usb') {
      if (!Number.isInteger(cfg.port) || cfg.port <= 0 || cfg.port > 65535) {
        return { ok: false, skipped: true, reason: 'invalid_callback_port' };
      }
      callbackPort = cfg.port;
      targetUrl = `http://127.0.0.1:${callbackPort}/v1/mika/callback`;
    } else {
      const explicitUrl = typeof cfg.url === 'string' ? cfg.url.trim() : '';
      if (!explicitUrl) return { ok: false, skipped: true, reason: 'http_loopback_unsupported' };
      let parsed;
      try {
        parsed = new URL(explicitUrl);
      } catch (_) {
        return { ok: false, skipped: true, reason: 'invalid_callback_url' };
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || isLoopbackHost(parsed.hostname)) {
        return { ok: false, skipped: true, reason: 'http_loopback_unsupported' };
      }
      targetUrl = parsed.toString();
    }
    const key = callbackRegistrationKey({
      transport: connection?.transport,
      serial: connection?.serial,
      port: callbackPort,
      url: targetUrl,
      token: cfg.token,
      remoteToken: connection?.token,
      boot: connection?.boot,
    });
    if (!force && registeredCallbackKeys.get(botId) === key) {
      return { ok: true, cached: true, ...(callbackPort ? { callbackPort } : {}), callbackUrl: targetUrl };
    }
    try {
      const res = await registerCallbackOnPhone({
        botId,
        callbackPort,
        callbackToken: cfg.token,
        callbackUrl: connection?.transport === 'usb' ? undefined : targetUrl,
        client,
        connection,
        tools: toolList,
        signal,
      });
      if (res?.ok) registeredCallbackKeys.set(botId, key);
      return res;
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function registerCallbackOnPhone({
    botId = MIKA_PHONE_BOT_ID,
    callbackPort,
    callbackToken,
    callbackUrl,
    client: existingClient,
    connection: existingConnection,
    tools: existingTools,
    signal,
  } = {}) {
    if (!callbackToken) return { ok: false, skipped: true, reason: 'missing_token' };
    const resolved = (existingClient && existingConnection)
      ? { client: existingClient, connection: existingConnection }
      : await resolveClient({ botId, signal });
    const { client, connection } = resolved;
    const tools = Array.isArray(existingTools) ? existingTools : await client.listTools({ signal });
    if (!tools.some(t => (typeof t === 'string' ? t : t?.name) === 'wemika_set_callback')) {
      return { ok: false, unsupported: true };
    }
    let targetUrl = null;
    if (connection.transport === 'usb') {
      if (!Number.isInteger(callbackPort) || callbackPort <= 0 || callbackPort > 65535) {
        return { ok: false, skipped: true, reason: 'invalid_callback_port' };
      }
      if (connection.serial) {
        await execAdbImpl(['-s', connection.serial, 'reverse', `tcp:${callbackPort}`, `tcp:${callbackPort}`], { adbPath, signal });
      }
      targetUrl = `http://127.0.0.1:${callbackPort}/v1/mika/callback`;
    } else {
      const rawUrl = typeof callbackUrl === 'string' ? callbackUrl.trim() : '';
      if (!rawUrl) {
        return { ok: false, skipped: true, reason: 'http_loopback_unsupported' };
      }
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch (_) {
        return { ok: false, skipped: true, reason: 'invalid_callback_url' };
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || isLoopbackHost(parsed.hostname)) {
        return { ok: false, skipped: true, reason: 'http_loopback_unsupported' };
      }
      targetUrl = parsed.toString();
    }
    const res = await client.callTool('wemika_set_callback', {
      url: targetUrl,
      token: String(callbackToken),
    }, { signal, allowReconnect: true });
    const key = callbackRegistrationKey({
      transport: connection.transport,
      serial: connection.serial,
      port: connection.transport === 'usb' ? callbackPort : null,
      url: targetUrl,
      token: String(callbackToken),
      remoteToken: connection.token,
      boot: connection.boot,
    });
    registeredCallbackKeys.set(botId, key);
    return { ok: true, ...(connection.transport === 'usb' ? { callbackPort } : {}), callbackUrl: targetUrl, ...res };
  }

  function findActiveDirectTask(taskId) {
    if (!taskId) return null;
    for (const rec of activeTasks.values()) {
      if (rec.taskId === taskId || rec.requestId === taskId) return rec;
    }
    return null;
  }

  function receiveCallback(payload = {}) {
    const taskId = String(payload.task_id || payload.taskId || '').trim();
    const status = String(payload.status || '').trim();
    if (!taskId || !status) {
      throw mikaError('MIKA_INVALID_CALLBACK', '回调缺少 task_id 或 status。');
    }
    const tracked = trackedTasks.get(taskId) || null;
    const activeDirect = tracked ? null : findActiveDirectTask(taskId);
    const conversationId = payload.conversation || payload.conversationId || tracked?.conversationId || activeDirect?.conversationId || null;
    const profileBotId = tracked?.profileBotId || activeDirect?.botId || MIKA_PHONE_BOT_ID;
    // C7: Never trust payload.caller_bot_id for unknown/untracked tasks.
    const callerBotId = tracked?.callerBotId || activeDirect?.botId || MIKA_PHONE_BOT_ID;
    if (conversationId) saveConversation(profileBotId, conversationId, tracked?.taskId || taskId);

    const rawFeedback = {
      taskId: tracked?.taskId || taskId,
      status,
      callerBotId,
      callerRunId: tracked?.callerRunId || null,
      profileBotId,
      goal: payload.goal || tracked?.goal || activeDirect?.goal || '',
      conversationId,
      answer: payload.answer || null,
      reason: payload.reason || null,
      question: payload.question || null,
      options: Array.isArray(payload.options) ? payload.options : null,
      waitingFor: payload.waiting_for ?? payload.waitingFor ?? null,
      app: payload.app || null,
      message: payload.message || null,
      verified: payload.verified ?? null,
      source: 'phone_callback',
    };

    // C3: Direct chat with Mika Bot already renders progress & final reply inline.
    if (activeDirect) {
      const feedback = emitFeedback(rawFeedback, { suppressDelivery: true });
      return { ok: true, accepted: true, duplicate: !feedback, suppressed: true, taskId, status, feedback };
    }

    // C5: Defer feedback emission while runAsTool(wait=true) is still settling Promise.race.
    if (tracked) {
      if (TERMINAL_STATUSES.has(status)) {
        tracked.status = status;
        if (!tracked.terminalState) tracked.terminalState = payload;
        if (!tracked.terminalFeedback) tracked.terminalFeedback = rawFeedback;
        tracked.watcherController?.abort();
        if (tracked.awaitingInline) {
          tracked.resolveDone?.(payload);
          return { ok: true, accepted: true, duplicate: false, deferred: true, taskId, status, feedback: null };
        }
        const feedback = emitFeedback(rawFeedback, { suppressDelivery: false });
        tracked.resolveDone?.(payload);
        return { ok: true, accepted: true, duplicate: !feedback, taskId, status, feedback };
      }
      if (status === 'waiting_for_answer' || status === 'waiting_on_phone') {
        tracked.status = status;
        if (tracked.awaitingInline) {
          if (!tracked.pendingPromptFeedback) {
            tracked.pendingPromptFeedback = rawFeedback;
            tracked.pendingPromptState = payload;
            tracked.resolveNeedsInput?.(payload);
          }
          return { ok: true, accepted: true, duplicate: false, deferred: true, taskId, status, feedback: null };
        }
      }
    }

    const feedback = emitFeedback(rawFeedback, { suppressDelivery: false });
    return { ok: true, accepted: true, duplicate: !feedback, taskId, status, feedback };
  }

  async function runAsTool({
    callerBotId,
    callerRunId = null,
    profileBotId = MIKA_PHONE_BOT_ID,
    goal,
    wait = true,
    waitSeconds = 180,
    newConversation = false,
    requestId,
    signal,
  } = {}) {
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw mikaError('MIKA_INVALID_GOAL', '任务目标不能为空。');
    const targetCaller = String(callerBotId || profileBotId || MIKA_PHONE_BOT_ID);
    const { client, connection } = await resolveClient({ botId: profileBotId, signal });
    await client.initialize({ signal });
    const tools = await client.listTools({ signal });
    await maybeEnsureCallbackRegistered({ botId: profileBotId, client, connection, tools, signal });

    const effectiveRequestId = (requestId && /^[0-9a-f-]{36}$/i.test(requestId) ? requestId.toLowerCase() : generateRequestId());
    const useConversation = newConversation ? undefined : (getConversation(profileBotId) || undefined);

    // C5: Pre-register tracked task BEFORE client.runTask so an instantaneous phone callback
    // arriving before runTask resolves is attributed to targetCaller and never misrouted.
    const watcherController = new AbortController();
    let resolveDone;
    const donePromise = new Promise(resolve => { resolveDone = resolve; });
    let resolveNeedsInput;
    const needsInputPromise = new Promise(resolve => { resolveNeedsInput = resolve; });
    const tracked = {
      taskId: effectiveRequestId,
      requestId: effectiveRequestId,
      callerBotId: targetCaller,
      callerRunId,
      profileBotId,
      goal: cleanGoal,
      conversationId: useConversation || null,
      status: 'starting',
      awaitingInline: wait === true,
      watcherController,
      donePromise,
      resolveDone,
      needsInputPromise,
      resolveNeedsInput,
      terminalState: null,
      terminalFeedback: null,
      pendingPromptState: null,
      pendingPromptFeedback: null,
      client,
    };
    trackedTasks.set(effectiveRequestId, tracked);

    let state;
    try {
      state = await client.runTask({ goal: cleanGoal, conversation: useConversation, requestId: effectiveRequestId }, { signal });
    } catch (err) {
      if (err?.code === 'MIKA_NETWORK_ERROR' || err?.code === 'MIKA_HTTP_TIMEOUT') {
        try {
          state = await client.taskStatus(effectiveRequestId, { signal });
        } catch (statusErr) {
          if (trackedTasks.get(effectiveRequestId) === tracked) trackedTasks.delete(effectiveRequestId);
          throw err;
        }
      } else if (err?.code === 'MIKA_TOOL_ERROR' && /conversation/i.test(err.message) && useConversation) {
        resetConversation(profileBotId);
        try {
          state = await client.runTask({ goal: cleanGoal, requestId: effectiveRequestId }, { signal });
        } catch (retryErr) {
          if (trackedTasks.get(effectiveRequestId) === tracked) trackedTasks.delete(effectiveRequestId);
          throw retryErr;
        }
      } else {
        if (trackedTasks.get(effectiveRequestId) === tracked) trackedTasks.delete(effectiveRequestId);
        throw err;
      }
    }

    const taskId = state.task_id || effectiveRequestId;
    const conversationId = state.conversation || tracked.conversationId || useConversation || null;
    tracked.taskId = taskId;
    tracked.conversationId = conversationId;
    if (!TERMINAL_STATUSES.has(tracked.status)) {
      tracked.status = state.status || tracked.status || 'starting';
    }
    if (TERMINAL_STATUSES.has(state.status) && !tracked.terminalState) {
      tracked.terminalState = state;
    }
    if (taskId !== effectiveRequestId) {
      trackedTasks.set(taskId, tracked);
    }
    if (conversationId) saveConversation(profileBotId, conversationId, taskId);

    const buildFeedbackFromState = cur => ({
      taskId,
      status: cur.status,
      callerBotId: targetCaller,
      callerRunId,
      profileBotId,
      goal: cleanGoal,
      conversationId: cur.conversation || tracked.conversationId,
      answer: cur.status === 'done' ? formatMikaFinalReply(cur) : (cur.answer || null),
      reason: cur.reason || null,
      question: cur.question || null,
      options: Array.isArray(cur.options) ? cur.options : null,
      waitingFor: cur.waiting_for ?? cur.waitingFor ?? null,
      app: cur.app || null,
      message: cur.message || null,
      verified: cur.verified ?? null,
      source: 'watcher',
    });

    // Resilient background watcher: guarantees completion feedback back to Bot Studio
    // for BOTH official Mika (no push callback) and WeMika (dual-path with callback).
    const watcherPromise = (async () => {
      let cur = tracked.terminalState || state;
      const deadline = Date.now() + maxRunMs;
      try {
        while (!TERMINAL_STATUSES.has(cur.status) && !watcherController.signal.aborted) {
          if (Date.now() > deadline) {
            cur = { task_id: taskId, status: 'failed', reason: '等待手机端任务完成超时。', conversation: tracked.conversationId };
            break;
          }
          if (cur.status === 'waiting_for_answer' || cur.status === 'waiting_on_phone') {
            const promptFb = buildFeedbackFromState(cur);
            if (tracked.awaitingInline) {
              if (!tracked.pendingPromptFeedback) {
                tracked.pendingPromptFeedback = promptFb;
                tracked.pendingPromptState = cur;
                resolveNeedsInput(cur);
              }
            } else {
              emitFeedback(promptFb, { suppressDelivery: false });
            }
          }
          const slice = Math.min(waitSliceSeconds, Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
          cur = await client.waitTask(taskId, { timeoutSeconds: slice, signal: watcherController.signal });
          if (tracked.terminalState) {
            cur = tracked.terminalState;
            break;
          }
          tracked.status = cur.status || tracked.status;
          if (cur.conversation) {
            tracked.conversationId = cur.conversation;
            saveConversation(profileBotId, cur.conversation, taskId);
          }
        }
        if (TERMINAL_STATUSES.has(cur.status)) {
          tracked.status = cur.status;
          if (!tracked.terminalState) tracked.terminalState = cur;
          const terminalFb = tracked.terminalFeedback || buildFeedbackFromState(cur);
          tracked.terminalFeedback = terminalFb;
          if (tracked.awaitingInline) {
            resolveDone(cur);
          } else {
            emitFeedback(terminalFb, { suppressDelivery: false });
            resolveDone(cur);
          }
        }
      } catch (err) {
        if (!watcherController.signal.aborted && !tracked.terminalState) {
          const failedState = { task_id: taskId, status: 'failed', reason: err?.message || '手机连接中断', conversation: tracked.conversationId };
          tracked.status = 'failed';
          tracked.terminalState = failedState;
          const failedFb = buildFeedbackFromState(failedState);
          tracked.terminalFeedback = failedFb;
          if (tracked.awaitingInline) {
            resolveDone(failedState);
          } else {
            emitFeedback(failedFb, { suppressDelivery: false });
            resolveDone(failedState);
          }
        }
      } finally {
        if (TERMINAL_STATUSES.has(tracked.status)) {
          setTimeout(() => {
            if (trackedTasks.get(tracked.taskId) === tracked) trackedTasks.delete(tracked.taskId);
            if (trackedTasks.get(tracked.requestId) === tracked) trackedTasks.delete(tracked.requestId);
          }, 60_000).unref?.();
        }
      }
    })();
    tracked.watcherPromise = watcherPromise;

    if (!wait) {
      return {
        ok: true,
        mode: 'async',
        status: tracked.status || state.status || 'starting',
        taskId,
        conversationId,
        feedbackTargetBotId: targetCaller,
        transport: connection.transport,
        message: '已将任务交给手机端 Mika 后台执行，完成后会自动向 Bot Studio 反馈结果。',
      };
    }

    // Synchronous tool mode: wait up to waitSeconds; if Mika needs human input or
    // exceeds waitSeconds, hand off cleanly to the background watcher so completion
    // message STILL feeds back into Bot Studio.
    const requestedWaitSec = Number(waitSeconds);
    const effectiveWaitSec = Number.isFinite(requestedWaitSec) && requestedWaitSec > 0 ? requestedWaitSec : 180;
    const clampedWaitMs = Math.max(minWaitSeconds, Math.min(600, effectiveWaitSec)) * 1000;
    let timer;
    const settled = await Promise.race([
      donePromise.then(finalState => ({ done: true, state: finalState })),
      needsInputPromise.then(promptState => ({ done: false, needsInput: true, state: promptState })),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ done: false, timedOut: true }), clampedWaitMs);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve({ done: false, aborted: true }); }, { once: true });
      }),
    ]);
    clearTimeout(timer);
    tracked.awaitingInline = false;

    if (settled.aborted) {
      watcherController.abort();
      void client.cancelTask(taskId).catch(() => {});
      throw mikaError('MIKA_ABORTED', '手机任务已取消。');
    }

    // C5: Prefer an already-settled terminal state over a concurrent timeout/needsInput tick
    // so terminal feedback is never lost in the Promise.race transition.
    const finalTerminalState = tracked.terminalState || (settled.done ? settled.state : null);
    if (finalTerminalState && TERMINAL_STATUSES.has(finalTerminalState.status)) {
      const fin = finalTerminalState;
      const terminalFb = tracked.terminalFeedback || buildFeedbackFromState(fin);
      emitFeedback(terminalFb, { suppressDelivery: true });
      if (fin.status === 'done') {
        return {
          ok: true,
          mode: 'sync',
          status: 'done',
          taskId,
          conversationId: fin.conversation || tracked.conversationId,
          answer: formatMikaFinalReply(fin),
          verified: fin.verified ?? null,
          feedbackRecorded: true,
        };
      }
      return {
        ok: false,
        mode: 'sync',
        status: fin.status,
        taskId,
        conversationId: fin.conversation || tracked.conversationId,
        reason: fin.reason || (fin.status === 'cancelled' ? '任务已取消' : '手机端执行失败'),
        feedbackRecorded: true,
      };
    }

    if (settled.needsInput && settled.state) {
      const prompt = settled.state;
      if (tracked.pendingPromptFeedback) {
        emitFeedback(tracked.pendingPromptFeedback, { suppressDelivery: true });
      }
      return {
        ok: true,
        mode: 'needs_input',
        status: prompt.status,
        taskId,
        conversationId: prompt.conversation || tracked.conversationId,
        question: prompt.question || null,
        options: Array.isArray(prompt.options) ? prompt.options : null,
        waitingFor: prompt.waiting_for || prompt.waitingFor || null,
        app: prompt.app || null,
        backgroundWatching: true,
        feedbackTargetBotId: targetCaller,
        message: prompt.status === 'waiting_for_answer'
          ? '手机端 Mika 需要补充确认，可调用 mika_phone_manage(action="answer") 回复；完成后会自动反馈结果到 Bot Studio。'
          : '手机端任务需要用户在手机上操作（如登录/验证码/支付）；操作完成后 Mika 会自动反馈结果到 Bot Studio。',
      };
    }

    if (tracked.pendingPromptFeedback) {
      emitFeedback(tracked.pendingPromptFeedback, { suppressDelivery: false });
    }
    return {
      ok: true,
      mode: 'handoff',
      status: tracked.status,
      taskId,
      conversationId: tracked.conversationId,
      backgroundWatching: true,
      feedbackTargetBotId: targetCaller,
      message: '手机端任务仍在执行，已转入后台监控；Mika 完成后会自动将结果消息反馈到 Bot Studio。',
    };
  }

  async function invokeAsTool(toolKind, args = {}, context = {}) {
    const profileBotId = args.botId || MIKA_PHONE_BOT_ID;
    const callerBotId = context.botId || profileBotId;
    if (toolKind === 'run') {
      return runAsTool({
        callerBotId,
        callerRunId: context.runId || null,
        profileBotId,
        goal: args.goal,
        wait: args.wait !== false,
        waitSeconds: args.waitSeconds ?? 180,
        newConversation: args.newConversation === true,
        signal: context.signal,
      });
    }
    const action = args.action;
    if (action === 'status') return probe({ botId: profileBotId, signal: context.signal });
    if (action === 'feedback') return { ok: true, items: recentFeedback(args.limit || 20) };
    if (action === 'task_status') {
      const { client } = await resolveClient({ botId: profileBotId, signal: context.signal });
      const targetId = args.taskId || activeTasks.get(profileBotId)?.taskId || [...trackedTasks.values()].at(-1)?.taskId;
      if (!targetId) throw mikaError('MIKA_NO_ACTIVE_TASK', '请提供 taskId 或先发起一个手机任务。');
      return { ok: true, task: await client.taskStatus(targetId, { signal: context.signal }) };
    }
    if (action === 'list_tasks') {
      const { client } = await resolveClient({ botId: profileBotId, signal: context.signal });
      return { ok: true, ...(await client.listTasks(args.limit || 10, { signal: context.signal })) };
    }
    if (action === 'answer') return answerActive({ botId: profileBotId, taskId: args.taskId, text: args.text, signal: context.signal });
    if (action === 'steer') return steerActive({ botId: profileBotId, taskId: args.taskId, text: args.text, signal: context.signal });
    if (action === 'cancel') return cancelActive({ botId: profileBotId, taskId: args.taskId, signal: context.signal });
    if (action === 'wemika_crm') return getWemikaSummary({ botId: profileBotId, query: args.query, limit: args.limit || 30, signal: context.signal });
    if (action === 'wemika_moments') return callMikaTool({ botId: profileBotId, name: 'wemika_moments_review', arguments: args.query ? { contact: args.query } : {}, signal: context.signal });
    if (action === 'wemika_events') return pollWemikaEvents({ botId: profileBotId, sinceSeq: args.sinceSeq, limit: args.limit || 30, waitSeconds: 0, signal: context.signal });
    throw mikaError('MIKA_INVALID_ACTION', `未知手机管理动作：${action}`);
  }

  async function close() {
    for (const tracked of trackedTasks.values()) {
      tracked.watcherController?.abort();
    }
    const stops = [...eventWatchers.keys()].map(id => stopWemikaEventWatch({ botId: id }));
    await Promise.allSettled(stops);
  }

  async function runBotTurn({
    botId = MIKA_PHONE_BOT_ID,
    text,
    requestId,
    conversation,
    newConversation = false,
    signal,
    guard = () => {},
    onProgress = () => {},
    onDelta = () => {},
    onQuestion = () => {},
    onTakeover = () => {},
    timeoutMs = maxRunMs,
  } = {}) {
    const goal = String(text || '').trim();
    if (!goal) throw mikaError('MIKA_INVALID_GOAL', '发送给手机端米卡的内容不能为空。');
    const checkGuard = () => {
      if (signal?.aborted) throw mikaError('MIKA_ABORTED', '手机任务已取消。');
      const ok = guard();
      if (ok === false) throw mikaError('MIKA_ABORTED', '当前回合已终止。');
    };

    checkGuard();
    if (activeTasks.has(botId)) {
      throw mikaError('MIKA_BOT_BUSY', '手机端米卡正在执行上一条任务，请等待完成、回复追问或先停止。');
    }

    const emitProgress = payload => {
      try { onProgress(payload); } catch (_) {}
      try { onEvent({ type: 'mika:progress', botId, ...payload }); } catch (_) {}
    };

    let lastRenderedLine = '';
    const emitLine = event => {
      const line = formatMikaProgressLine(event);
      if (line && line !== lastRenderedLine) {
        lastRenderedLine = line;
        try { onDelta(`${line}\n`); } catch (_) {}
      }
    };

    emitProgress({ phase: 'connecting', status: 'connecting', progress: '正在连接手机端 Mika / WeMika…' });
    emitLine({ status: 'connecting' });

    const { client, connection, profile } = await resolveClient({ botId, signal });
    checkGuard();
    await client.initialize({ signal });
    const tools = await client.listTools({ signal });
    await maybeEnsureCallbackRegistered({ botId, client, connection, tools, signal });
    checkGuard();

    const effectiveRequestId = (requestId && /^[0-9a-f-]{36}$/i.test(requestId) ? requestId.toLowerCase() : generateRequestId());
    const useConversation = newConversation ? undefined : (conversation || getConversation(botId) || undefined);

    const activeRecord = {
      botId,
      taskId: effectiveRequestId,
      requestId: effectiveRequestId,
      goal,
      conversationId: useConversation || null,
      status: 'starting',
      step: null,
      progress: '',
      question: null,
      options: null,
      waitingFor: null,
      app: null,
      client,
      updatedAt: Date.now(),
    };
    activeTasks.set(botId, activeRecord);

    let state;
    try {
      state = await client.runTask({
        goal,
        conversation: useConversation,
        requestId: effectiveRequestId,
      }, { signal });
    } catch (err) {
      // If a transient network error occurred after submission, check status by
      // idempotent request_id before giving up so we never double-submit.
      if (err?.code === 'MIKA_NETWORK_ERROR' || err?.code === 'MIKA_HTTP_TIMEOUT') {
        try {
          state = await client.taskStatus(effectiveRequestId, { signal });
        } catch (_) {
          activeTasks.delete(botId);
          throw err;
        }
      } else if (err?.code === 'MIKA_TOOL_ERROR' && /conversation/i.test(err.message) && useConversation) {
        // Stored conversation expired on phone (e.g. app reinstalled/cleared); retry fresh.
        resetConversation(botId);
        try {
          state = await client.runTask({ goal, requestId: effectiveRequestId }, { signal });
        } catch (retryErr) {
          activeTasks.delete(botId);
          throw retryErr;
        }
      } else {
        activeTasks.delete(botId);
        throw err;
      }
    }

    const taskId = state.task_id || effectiveRequestId;
    activeRecord.taskId = taskId;
    activeRecord.conversationId = state.conversation || useConversation || null;
    activeRecord.status = state.status || 'starting';
    activeRecord.step = state.step ?? null;
    activeRecord.progress = state.progress || '';
    activeRecord.question = state.question || null;
    activeRecord.options = state.options || null;
    activeRecord.waitingFor = state.waiting_for || null;
    activeRecord.app = state.app || null;
    activeRecord.updatedAt = Date.now();
    if (activeRecord.conversationId) {
      saveConversation(botId, activeRecord.conversationId, taskId);
    }

    let unlockAttempted = false;
    let lastQuestionEmitted = null;
    let lastTakeoverEmitted = null;
    const deadline = Date.now() + timeoutMs;

    const onAbortCancel = () => {
      void client.cancelTask(taskId).catch(() => {});
    };
    signal?.addEventListener('abort', onAbortCancel, { once: true });

    try {
      const updateFromState = current => {
        activeRecord.status = current.status || activeRecord.status;
        activeRecord.step = current.step ?? activeRecord.step;
        activeRecord.progress = current.progress || '';
        activeRecord.question = current.question || null;
        activeRecord.options = Array.isArray(current.options) ? current.options : null;
        activeRecord.waitingFor = current.waiting_for || null;
        activeRecord.app = current.app || null;
        if (current.conversation) {
          activeRecord.conversationId = current.conversation;
          saveConversation(botId, current.conversation, taskId);
        }
        activeRecord.updatedAt = Date.now();
        const progressPayload = {
          phase: activeRecord.status,
          status: activeRecord.status,
          taskId,
          requestId: effectiveRequestId,
          conversationId: activeRecord.conversationId,
          step: activeRecord.step,
          progress: activeRecord.progress,
          question: activeRecord.question,
          options: activeRecord.options,
          waitingFor: activeRecord.waitingFor,
          app: activeRecord.app,
          reason: current.reason || null,
          message: current.message || null,
          answerable: activeRecord.status === 'waiting_for_answer',
        };
        emitProgress(progressPayload);
        emitLine(progressPayload);

        if (activeRecord.status === 'waiting_for_answer' && activeRecord.question && activeRecord.question !== lastQuestionEmitted) {
          lastQuestionEmitted = activeRecord.question;
          try { onQuestion(progressPayload); } catch (_) {}
        }
        if (activeRecord.status === 'waiting_on_phone') {
          const takeoverKey = `${activeRecord.waitingFor || ''}:${current.app || ''}:${current.reason || ''}:${current.message || ''}`;
          if (takeoverKey !== lastTakeoverEmitted) {
            lastTakeoverEmitted = takeoverKey;
            try { onTakeover(progressPayload); } catch (_) {}
          }
        }
      };

      updateFromState(state);

      while (!TERMINAL_STATUSES.has(state.status)) {
        checkGuard();
        if (Date.now() > deadline) {
          throw mikaError('MIKA_TASK_TIMEOUT', `手机端任务 ${taskId} 等待超时，仍在手机上运行，可用任务 ID 继续查询。`, {
            taskId,
            outcomeUnknown: true,
          });
        }

        if (state.status === 'paused' && profile.autoUnlock && !unlockAttempted && tools.some(t => t.name === 'mika_unlock_device')) {
          unlockAttempted = true;
          try {
            await client.unlockDevice({ signal });
          } catch (_) {}
        }

        const remainingSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        const slice = Math.min(waitSliceSeconds, remainingSeconds);
        state = await client.waitTask(taskId, { timeoutSeconds: slice, signal });
        updateFromState(state);
      }

      if (state.status === 'cancelled') {
        emitFeedback({
          taskId,
          status: 'cancelled',
          callerBotId: botId,
          profileBotId: botId,
          goal,
          conversationId: state.conversation || activeRecord.conversationId || null,
          reason: '手机端米卡任务已取消。',
          source: 'direct_turn',
        }, { suppressDelivery: true });
        throw mikaError('MIKA_TASK_CANCELLED', '手机端米卡任务已取消。', { taskId });
      }
      if (state.status === 'failed') {
        emitFeedback({
          taskId,
          status: 'failed',
          callerBotId: botId,
          profileBotId: botId,
          goal,
          conversationId: state.conversation || activeRecord.conversationId || null,
          reason: state.reason || '手机端米卡执行失败。',
          source: 'direct_turn',
        }, { suppressDelivery: true });
        throw mikaError(
          'MIKA_TASK_FAILED',
          state.reason ? `手机端米卡执行失败：${state.reason}` : '手机端米卡执行失败。',
          { taskId, failureKind: state.failure_kind || null }
        );
      }

      const finalText = formatMikaFinalReply(state);
      emitFeedback({
        taskId,
        status: 'done',
        callerBotId: botId,
        profileBotId: botId,
        goal,
        conversationId: state.conversation || activeRecord.conversationId || null,
        answer: finalText,
        verified: state.verified ?? null,
        source: 'direct_turn',
      }, { suppressDelivery: true });
      return {
        text: finalText,
        model: `mika-mcp:${connection.packageName || 'remote'}`,
        mikaTaskId: taskId,
        mikaConversationId: state.conversation || activeRecord.conversationId || null,
        verified: state.verified ?? null,
        verificationNote: state.verification_note || null,
        unconfirmed: Array.isArray(state.unconfirmed) ? state.unconfirmed : [],
        files: Array.isArray(state.files) ? state.files : [],
        completion: { status: 'confirmed' },
      };
    } finally {
      signal?.removeEventListener('abort', onAbortCancel);
      activeTasks.delete(botId);
    }
  }

  return {
    configFile,
    getProfile,
    isConfigured,
    configure,
    getConversation,
    resetConversation,
    probe,
    getActiveTask,
    listActiveTasks: () => [...activeTasks.values()].map(snapshotActive),
    runBotTurn,
    runAsTool,
    invokeAsTool,
    registerCallbackOnPhone,
    receiveCallback,
    recentFeedback,
    answerActive,
    steerActive,
    cancelActive,
    callMikaTool,
    getWemikaSummary,
    pollWemikaEvents,
    startWemikaEventWatch,
    stopWemikaEventWatch,
    isWatchingEvents: (botId = MIKA_PHONE_BOT_ID) => eventWatchers.has(botId),
    close,
  };
}

module.exports = {
  createMikaMcpHost,
  sanitizeProfile,
  redactProfileForView,
  detectFlavor,
};
