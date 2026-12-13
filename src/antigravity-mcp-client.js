'use strict';

// Pure node:http loopback client and runtime discovery for antigravity-botd.
// Never uses ambient fetch/HTTP_PROXY/HTTPS_PROXY and never sends Origin or Sec-Fetch-* headers.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { findBin } = require('./agents');
const { redactSecrets } = require('./secret-redactor');
const {
  DESKTOP_BRIDGE_STATUS_SCHEMA,
  normalizeDesktopBridgeStatus,
} = require('./desktop-bridge-status');

const DEFAULT_BOTD_PORT = 19487;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;
const DELETE_ACTIONS = new Set(['delete', 'deleteconversation', 'delete_conversation']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SECRET_KEYS_RE = /(?:token|csrf|secret|password|passwd|apikey|api_key|authorization|credential|private_key)/i;
const INTERNAL_READ_TOKEN = Symbol('antigravity_internal_read_token');

function botdError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  for (const [key, val] of Object.entries(extra)) {
    if (key === 'token' || SECRET_KEYS_RE.test(key)) continue;
    err[key] = val;
  }
  return err;
}

function redactSecret(text, secret) {
  let out = redactSecrets(String(text ?? '')).text;
  if (secret && typeof secret === 'string' && secret.length >= 4) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function stripSecretsDeep(value, secret = '', depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactSecret(value, secret);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(item => stripSecretsDeep(item, secret, depth + 1));
  if (typeof value !== 'object') return redactSecret(String(value), secret);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (SECRET_KEYS_RE.test(k)) continue;
    out[k] = stripSecretsDeep(v, secret, depth + 1);
  }
  return out;
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname || '').trim().toLowerCase();
  if (!normalized) return false;
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  return false;
}

function validateLoopbackEndpoint(rawEndpoint) {
  let parsed;
  try {
    parsed = new URL(String(rawEndpoint || '').trim());
  } catch (_) {
    throw botdError('BOTD_INVALID_ENDPOINT', 'antigravity-botd 端点地址格式无效。');
  }
  if (parsed.protocol !== 'http:') {
    throw botdError('BOTD_INVALID_ENDPOINT', 'antigravity-botd 仅支持 http 回环端点。');
  }
  if (parsed.username || parsed.password) {
    throw botdError('BOTD_INVALID_ENDPOINT', 'antigravity-botd 端点不能包含凭据信息。');
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw botdError('BOTD_NON_LOOPBACK_ENDPOINT', `拒绝非回环 antigravity-botd 端点: ${parsed.hostname}`);
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw botdError('BOTD_INVALID_ENDPOINT', 'antigravity-botd 端口无效。');
  }
  const host = parsed.hostname === '::1' ? '[::1]' : parsed.hostname;
  return `http://${host}:${port}`;
}

function validateToken(token) {
  const clean = typeof token === 'string' ? token.trim() : '';
  if (!TOKEN_RE.test(clean)) {
    throw botdError('BOTD_INVALID_TOKEN', 'antigravity-botd Bearer 令牌缺失或格式无效。');
  }
  return clean;
}

const AGY_APP_HOME_SUFFIX = path.join('Library', 'Application Support', 'Antigravity Google', 'home');

function resolveAntigravityHomes(userHomeInput, overrideAppHome) {
  const rawHome = path.resolve(userHomeInput || os.homedir());
  const normalizedSuffix = `${path.sep}${AGY_APP_HOME_SUFFIX}`;
  let baseUserHome = rawHome;
  let agyAppHome = '';
  if (rawHome.endsWith(normalizedSuffix)) {
    baseUserHome = rawHome.slice(0, rawHome.length - normalizedSuffix.length) || path.parse(rawHome).root;
    agyAppHome = rawHome;
  } else {
    agyAppHome = path.join(rawHome, AGY_APP_HOME_SUFFIX);
  }
  if (typeof overrideAppHome === 'string' && overrideAppHome.trim()) {
    agyAppHome = path.resolve(overrideAppHome.trim());
  }
  return { baseUserHome, agyAppHome };
}

function buildRuntimeCandidatePaths(options = {}) {
  const env = options.env || process.env;
  const { baseUserHome, agyAppHome } = resolveAntigravityHomes(
    options.userHome || os.homedir(),
    options.antigravityAppHome
  );

  const rawCandidates = [];
  if (typeof options.runtimePathOverride === 'string' && options.runtimePathOverride.trim()) {
    rawCandidates.push(options.runtimePathOverride.trim());
  }
  const envDataDir = typeof env.AGY_SUPERVISOR_DATA_DIR === 'string' ? env.AGY_SUPERVISOR_DATA_DIR.trim() : '';
  if (envDataDir) {
    rawCandidates.push(path.join(envDataDir, 'botd-runtime.json'));
  }
  rawCandidates.push(
    path.join(agyAppHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-supervisor', 'botd-runtime.json'),
    path.join(agyAppHome, '.gemini', 'antigravity', 'sidecar_data', 'antigravity-supervisor', 'botd', 'data', 'botd-runtime.json'),
    path.join(baseUserHome, '.gemini', 'config', 'plugin-data', 'antigravity-supervisor', 'botd-runtime.json')
  );

  const seen = new Set();
  const candidates = [];
  for (const item of rawCandidates) {
    const resolved = path.resolve(item);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      candidates.push(resolved);
    }
  }
  return candidates;
}

function validateRuntimeFile(runtimePath) {
  let stat;
  try {
    stat = fs.lstatSync(runtimePath);
  } catch (err) {
    return { ok: false, code: err?.code || 'ENOENT', reason: 'not_found' };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, code: 'BOTD_RUNTIME_UNSAFE_FILE', reason: stat.isSymbolicLink() ? 'symlink_rejected' : 'not_regular_file' };
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    return { ok: false, code: 'BOTD_RUNTIME_BAD_OWNER', reason: 'uid_mismatch' };
  }
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    return {
      ok: false,
      code: 'BOTD_RUNTIME_INSECURE_PERMS',
      reason: `insecure_mode_${(stat.mode & 0o777).toString(8).padStart(3, '0')}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  } catch (_) {
    return { ok: false, code: 'BOTD_RUNTIME_INVALID_JSON', reason: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'BOTD_RUNTIME_INVALID_SCHEMA', reason: 'json_object_required' };
  }

  let endpoint;
  try {
    const rawEp = parsed.endpoint || (parsed.host && parsed.port ? `http://${parsed.host}:${parsed.port}` : '');
    endpoint = validateLoopbackEndpoint(rawEp);
  } catch (err) {
    return { ok: false, code: err?.code || 'BOTD_INVALID_ENDPOINT', reason: 'invalid_endpoint' };
  }

  let token;
  try {
    token = validateToken(parsed.token);
  } catch (err) {
    return { ok: false, code: err?.code || 'BOTD_INVALID_TOKEN', reason: 'invalid_token' };
  }

  const parsedUrl = new URL(endpoint);
  return {
    ok: true,
    runtimePath,
    endpoint,
    host: parsedUrl.hostname,
    port: Number(parsedUrl.port),
    pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
    status: typeof parsed.status === 'string' ? parsed.status : 'running',
    hasToken: true,
    token,
  };
}

function discoverAntigravityBotdRuntime(options = {}) {
  const includeTokenInternal = options[INTERNAL_READ_TOKEN] === true;
  const candidates = buildRuntimeCandidatePaths(options);
  const rejected = [];

  for (const candidate of candidates) {
    const check = validateRuntimeFile(candidate);
    if (check.ok) {
      const publicView = {
        found: true,
        runtimePath: check.runtimePath,
        endpoint: check.endpoint,
        host: check.host,
        port: check.port,
        pid: check.pid,
        version: check.version,
        startedAt: check.startedAt,
        status: check.status,
        hasToken: true,
        checkedPaths: candidates,
        rejected,
      };
      if (includeTokenInternal) {
        return { ...publicView, token: check.token };
      }
      return publicView;
    }
    if (check.reason !== 'not_found') {
      rejected.push({ path: candidate, code: check.code, reason: check.reason });
    }
  }

  return {
    found: false,
    runtimePath: null,
    endpoint: null,
    host: null,
    port: null,
    pid: null,
    version: null,
    startedAt: null,
    status: 'offline',
    hasToken: false,
    checkedPaths: candidates,
    rejected,
  };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isExecutable(filePath) {
  try {
    if (!filePath) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function isSidecarEntryEnabled(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (entry.enabled === false) return false;
  return entry.enabled === true || Object.hasOwn(entry, 'projectId') || Object.hasOwn(entry, 'schemaVersion');
}

function buildSidecarConfigSnippet(projectId = '') {
  const entry = { enabled: true };
  const pid = String(projectId || '').trim();
  if (pid) entry.projectId = pid;
  return {
    sidecars: {
      'antigravity-supervisor/botd': entry,
    },
  };
}

function probeOfflineInstallAndConfig(options = {}) {
  const env = options.env || process.env;
  const { baseUserHome, agyAppHome } = resolveAntigravityHomes(
    options.userHome || os.homedir(),
    options.antigravityAppHome
  );

  // 1. Plugin directory + sidecars/botd/botd.py + plugin.json
  const pluginCandidates = [];
  if (typeof options.pluginDir === 'string' && options.pluginDir.trim()) {
    pluginCandidates.push(path.resolve(options.pluginDir.trim()));
  }
  pluginCandidates.push(
    path.join(agyAppHome, '.gemini', 'config', 'plugins', 'antigravity-supervisor'),
    path.join(baseUserHome, '.gemini', 'config', 'plugins', 'antigravity-supervisor')
  );

  let pluginDir = '';
  let botdScriptPath = '';
  let pluginManifest = null;
  let pluginVersion = '';

  for (const dir of [...new Set(pluginCandidates)]) {
    const botdPy = path.join(dir, 'sidecars', 'botd', 'botd.py');
    const manifestPath = path.join(dir, 'plugin.json');
    if (fs.existsSync(dir) && fs.existsSync(botdPy)) {
      pluginDir = dir;
      botdScriptPath = botdPy;
      pluginManifest = readJsonSafe(manifestPath);
      pluginVersion = typeof pluginManifest?.version === 'string' ? pluginManifest.version : '';
      break;
    }
  }
  if (!pluginDir) {
    for (const dir of [...new Set(pluginCandidates)]) {
      if (fs.existsSync(dir)) {
        pluginDir = dir;
        pluginManifest = readJsonSafe(path.join(dir, 'plugin.json'));
        pluginVersion = typeof pluginManifest?.version === 'string' ? pluginManifest.version : '';
        break;
      }
    }
  }

  const installed = Boolean(pluginDir && botdScriptPath);

  // 2. config.json sidecars["antigravity-supervisor/botd"]
  const configCandidates = [];
  if (typeof options.configPath === 'string' && options.configPath.trim()) {
    configCandidates.push(path.resolve(options.configPath.trim()));
  }
  configCandidates.push(
    path.join(agyAppHome, '.gemini', 'config', 'config.json'),
    path.join(baseUserHome, '.gemini', 'config', 'config.json')
  );

  let configPath = '';
  let sidecarEnabled = false;
  let sidecarDisabledExplicitly = false;
  let projectId = '';

  for (const cfgFile of [...new Set(configCandidates)]) {
    const cfg = readJsonSafe(cfgFile);
    if (!cfg) continue;
    if (!configPath) configPath = cfgFile;
    const sidecars = cfg.sidecars && typeof cfg.sidecars === 'object' ? cfg.sidecars : null;
    if (!sidecars) continue;
    const entry = sidecars['antigravity-supervisor/botd'] || sidecars.botd;
    if (entry && typeof entry === 'object') {
      configPath = cfgFile;
      if (typeof entry.projectId === 'string') projectId = entry.projectId;
      if (entry.enabled === false) {
        sidecarDisabledExplicitly = true;
        sidecarEnabled = false;
      } else if (isSidecarEntryEnabled(entry)) {
        sidecarEnabled = true;
        break;
      }
    }
  }

  // 3. agentapi binary
  const agentapiCandidates = [];
  if (typeof options.agentapiPath === 'string' && options.agentapiPath.trim()) {
    agentapiCandidates.push(options.agentapiPath.trim());
  }
  if (typeof env.ANTIGRAVITY_AGENTAPI_BIN === 'string' && env.ANTIGRAVITY_AGENTAPI_BIN.trim()) {
    agentapiCandidates.push(env.ANTIGRAVITY_AGENTAPI_BIN.trim());
  }
  if (typeof env.AGY_AGENTAPI_BIN === 'string' && env.AGY_AGENTAPI_BIN.trim()) {
    agentapiCandidates.push(env.AGY_AGENTAPI_BIN.trim());
  }
  const fromPath = findBin('agentapi', env.PATH);
  if (fromPath) agentapiCandidates.push(fromPath);
  agentapiCandidates.push(
    path.join(agyAppHome, '.gemini', 'antigravity', 'bin', 'agentapi'),
    path.join(baseUserHome, '.gemini', 'antigravity', 'bin', 'agentapi')
  );

  let agentapiPath = '';
  for (const candidate of agentapiCandidates) {
    if (isExecutable(candidate)) {
      agentapiPath = candidate;
      break;
    }
  }
  const agentapiAvailable = Boolean(agentapiPath);

  // 4. Runtime discovery (token-free public view)
  const runtime = discoverAntigravityBotdRuntime(options);
  const configured = Boolean(sidecarEnabled && agentapiAvailable);
  const sidecarSnippet = buildSidecarConfigSnippet(projectId);

  const checks = [
    {
      id: 'plugin_installed',
      label: 'Antigravity Supervisor 插件与 botd.py',
      stage: 'installed',
      status: installed ? 'pass' : 'fail',
      detail: installed
        ? `已安装 (${pluginVersion || 'unknown'}) · ${pluginDir}`
        : `未找到 antigravity-supervisor 插件或 sidecars/botd/botd.py`,
      ...(installed ? {} : { remediation: '请安装或同步 antigravity-supervisor 插件到 ~/.gemini/config/plugins/antigravity-supervisor。' }),
    },
    {
      id: 'sidecar_config',
      label: 'Sidecar 注册配置 (config.json)',
      stage: 'configured',
      status: sidecarEnabled ? 'pass' : 'fail',
      detail: sidecarEnabled
        ? `已在 ${configPath} 启用 sidecars["antigravity-supervisor/botd"]`
        : (sidecarDisabledExplicitly
          ? `在 ${configPath} 中被显式禁用 (enabled: false)`
          : 'config.json 中未注册 sidecars["antigravity-supervisor/botd"]'),
      ...(sidecarEnabled ? {} : { remediation: '请将下方 Sidecar 配置片段写入 Antigravity config.json 并重启 Antigravity。' }),
    },
    {
      id: 'agentapi_available',
      label: 'agentapi CLI 可执行文件',
      stage: 'configured',
      status: agentapiAvailable ? 'pass' : 'fail',
      detail: agentapiAvailable
        ? `已就绪: ${agentapiPath}`
        : '未找到可执行 agentapi 二进制文件',
      ...(agentapiAvailable ? {} : { remediation: '请确认 Antigravity 内置 bin/agentapi 存在或设置 ANTIGRAVITY_AGENTAPI_BIN。' }),
    },
    {
      id: 'daemon_health',
      label: 'botd 运行时描述符与守护进程',
      stage: 'connected',
      status: runtime.found ? 'warn' : 'fail',
      detail: runtime.found
        ? `发现运行时信标 ${runtime.endpoint} (离线检查未探测存活)`
        : (runtime.rejected.length
          ? `运行时信标被安全校验拒绝: ${runtime.rejected.map(r => r.reason).join(', ')}`
          : '未检测到 botd-runtime.json（botd 未运行或尚未启动）'),
      ...(runtime.found ? {} : { remediation: '请启动 Antigravity 2.0 桌面端以拉起 antigravity-botd sidecar。' }),
    },
  ];

  const overallState = !installed
    ? 'not_installed'
    : (!configured ? 'needs_config' : 'degraded');

  return normalizeDesktopBridgeStatus({
    schemaVersion: DESKTOP_BRIDGE_STATUS_SCHEMA,
    provider: 'antigravity',
    displayName: 'Antigravity Desktop',
    installed,
    configured,
    connected: false,
    overallState,
    endpoint: runtime.found
      ? {
          transport: 'loopback-http',
          url: runtime.endpoint,
          ...(runtime.pid ? { pid: runtime.pid } : {}),
        }
      : null,
    checks,
    sidecarSnippet,
    checkedAt: new Date().toISOString(),
  });
}

function sanitizeOutboundHeaders(extraHeaders = {}, { token = '', requireAuth = true } = {}) {
  const headers = {
    Accept: 'application/json',
  };
  if (extraHeaders && typeof extraHeaders === 'object' && !Array.isArray(extraHeaders)) {
    for (const [rawKey, rawVal] of Object.entries(extraHeaders)) {
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
      const lower = rawKey.trim().toLowerCase();
      if (!lower) continue;
      // Never send Origin or Sec-Fetch-* headers (botd rejects with 403 ORIGIN_FORBIDDEN).
      if (lower === 'origin' || lower.startsWith('sec-fetch-')) continue;
      if (lower === 'authorization' || lower === 'host' || lower === 'content-length') continue;
      if (/[\r\n\0]/.test(rawKey) || /[\r\n\0]/.test(rawVal)) continue;
      headers[rawKey.trim()] = rawVal.trim();
    }
  }
  if (requireAuth) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function directLoopbackHttpRequest(urlString, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 15000,
  signal,
  transportImpl = http,
} = {}) {
  const parsed = new URL(urlString);
  if (parsed.protocol !== 'http:' || !isLoopbackHostname(parsed.hostname)) {
    return Promise.reject(botdError('BOTD_NON_LOOPBACK_ENDPOINT', '仅允许向本机回环地址发起 antigravity-botd 请求。'));
  }

  const payload = body !== null && body !== undefined
    ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    : null;

  const requestHeaders = { ...headers };
  // Enforce zero Origin / Sec-Fetch-* even if caller supplied transport headers.
  for (const key of Object.keys(requestHeaders)) {
    const low = key.toLowerCase();
    if (low === 'origin' || low.startsWith('sec-fetch-')) {
      delete requestHeaders[key];
    }
  }
  if (payload) {
    requestHeaders['Content-Type'] = 'application/json';
    requestHeaders['Content-Length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(botdError('BOTD_ABORTED', 'Antigravity 请求已取消。'));
    }

    const req = transportImpl.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: requestHeaders,
      agent: false, // Bypass ambient HTTP_PROXY / HTTPS_PROXY / globalAgent.
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy(botdError('BOTD_RESPONSE_TOO_LARGE', 'antigravity-botd 响应超出安全体积限制。'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        cleanup();
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    const onAbort = () => {
      req.destroy(botdError('BOTD_ABORTED', 'Antigravity 请求已取消。'));
    };
    const timer = setTimeout(() => {
      req.destroy(botdError('BOTD_HTTP_TIMEOUT', `antigravity-botd 请求超时 (${timeoutMs}ms)。`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', err => {
      cleanup();
      if (err && err.code && String(err.code).startsWith('BOTD_')) return reject(err);
      const causeCode = err?.code || 'NETWORK';
      reject(botdError('BOTD_NETWORK_ERROR', `无法连接 antigravity-botd (${causeCode})。`, { causeCode }));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function assertNoDeleteInBatchBody(body) {
  if (!body || typeof body !== 'object') return;
  const actions = Array.isArray(body.actions) ? body.actions : [];
  for (const item of actions) {
    const act = typeof item?.action === 'string' ? item.action.trim().toLowerCase() : '';
    if (DELETE_ACTIONS.has(act)) {
      throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', {
        httpStatus: 403,
      });
    }
  }
}

class AntigravityMcpClient {
  #token;

  constructor({
    endpoint,
    token,
    timeoutMs = 15000,
    requestImpl = directLoopbackHttpRequest,
  } = {}) {
    this.endpoint = validateLoopbackEndpoint(endpoint);
    this.#token = validateToken(token);
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
    this.requestImpl = requestImpl;
  }

  static fromRuntime(options = {}) {
    const discovery = discoverAntigravityBotdRuntime({
      ...options,
      [INTERNAL_READ_TOKEN]: true,
    });
    if (!discovery.found) {
      const rejectedMsg = discovery.rejected.length
        ? `（已拒绝不安全或无效文件: ${discovery.rejected.map(r => `${r.path}: ${r.reason}`).join('; ')}）`
        : '';
      throw botdError(
        'BOTD_RUNTIME_NOT_FOUND',
        `未找到有效的 antigravity-botd 运行时描述符${rejectedMsg}。`,
        { checkedPaths: discovery.checkedPaths, rejected: discovery.rejected }
      );
    }
    return new AntigravityMcpClient({
      endpoint: discovery.endpoint,
      token: discovery.token,
      timeoutMs: options.timeoutMs,
      requestImpl: options.requestImpl,
    });
  }

  _redact(text) {
    return redactSecret(text, this.#token);
  }

  async _request(method, routePath, {
    body = null,
    requireAuth = true,
    timeoutMs,
    signal,
    headers: extraHeaders,
  } = {}) {
    const url = `${this.endpoint}${routePath}`;
    const headers = sanitizeOutboundHeaders(extraHeaders, {
      token: this.#token,
      requireAuth,
    });

    let response;
    try {
      response = await this.requestImpl(url, {
        method,
        headers,
        body,
        timeoutMs: timeoutMs ?? this.timeoutMs,
        signal,
      });
    } catch (err) {
      const code = err?.code || 'BOTD_NETWORK_ERROR';
      throw botdError(code, this._redact(err?.message || '连接 antigravity-botd 失败。'), {
        causeCode: err?.causeCode,
      });
    }

    let parsed = null;
    if (response.body) {
      try {
        parsed = JSON.parse(response.body);
      } catch (_) {
        parsed = null;
      }
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const serverErrCode = typeof parsed?.error === 'string' && parsed.error
        ? parsed.error
        : (response.statusCode === 401 || response.statusCode === 403 ? 'BOTD_AUTH_FAILED' : 'BOTD_HTTP_ERROR');
      const detailMsg = parsed?.message || parsed?.detail || parsed?.error || `HTTP ${response.statusCode}`;
      throw botdError(serverErrCode, this._redact(`antigravity-botd 请求失败: ${detailMsg}`), {
        httpStatus: response.statusCode,
        response: parsed ? stripSecretsDeep(parsed, this.#token) : null,
      });
    }

    if (!parsed || typeof parsed !== 'object') {
      throw botdError('BOTD_PROTOCOL_ERROR', 'antigravity-botd 返回了无效的 JSON 响应。');
    }

    return stripSecretsDeep(parsed, this.#token);
  }

  // 1. GET /v1/health (no Bearer required)
  async health(options = {}) {
    return this._request('GET', '/v1/health', {
      requireAuth: false,
      timeoutMs: options.timeoutMs ?? 3000,
      signal: options.signal,
    });
  }

  // 2. GET /v1/status
  async status(options = {}) {
    return this._request('GET', '/v1/status', {
      requireAuth: true,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
  }

  // 3. POST /v1/tool
  async tool(action, params = {}, options = {}) {
    const cleanAction = String(action || '').trim();
    if (!cleanAction) {
      throw botdError('ACTION_REQUIRED', '必须指定 tool action。');
    }
    if (DELETE_ACTIONS.has(cleanAction.toLowerCase())) {
      throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', {
        httpStatus: 403,
      });
    }
    if (params && typeof params === 'object') {
      const patch = params.patch && typeof params.patch === 'object' ? params.patch : null;
      if (Object.hasOwn(params, 'delete') || Object.hasOwn(params, 'DeleteConversation') ||
          (patch && (Object.hasOwn(patch, 'delete') || Object.hasOwn(patch, 'DeleteConversation')))) {
        throw botdError('DELETE_CONVERSATION_DISABLED', 'DeleteConversation 已在 AntigravityBot 中物理禁用。', {
          httpStatus: 403,
        });
      }
    }
    const payload = {
      ...(params && typeof params === 'object' && !Array.isArray(params) ? params : {}),
      action: cleanAction,
    };
    return this._request('POST', '/v1/tool', {
      body: payload,
      requireAuth: true,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
  }

  // 4. POST /v1/steer
  async steer(payload = {}, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw botdError('INVALID_PAYLOAD', 'steer 参数必须是对象。');
    }
    const conversationId = String(payload.conversationId || payload.conversation_id || '').trim();
    const prompt = String(payload.prompt || payload.message || '').trim();
    if (!conversationId) {
      throw botdError('INVALID_CONVERSATION_ID', 'steer 缺少 conversationId。');
    }
    if (!prompt) {
      throw botdError('PROMPT_REQUIRED', 'steer 缺少 prompt。');
    }
    return this._request('POST', '/v1/steer', {
      body: { ...payload, conversationId, prompt },
      requireAuth: true,
      timeoutMs: options.timeoutMs ?? Math.max(this.timeoutMs, 30000),
      signal: options.signal,
    });
  }

  // 5. GET /v1/events
  async events({ since = 0, limit = 50, wait_s } = {}, options = {}) {
    const safeSince = Number.isInteger(since) && since >= 0 ? since : Math.max(0, Number.parseInt(since, 10) || 0);
    const safeLimit = Math.max(1, Math.min(500, Number.parseInt(limit, 10) || 50));
    const params = new URLSearchParams({
      since: String(safeSince),
      limit: String(safeLimit),
    });
    if (wait_s !== undefined && wait_s !== null && Number.isFinite(Number(wait_s)) && Number(wait_s) >= 0) {
      params.set('wait_s', String(Math.min(30, Math.floor(Number(wait_s)))));
    }
    return this._request('GET', `/v1/events?${params.toString()}`, {
      requireAuth: true,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
  }

  // 6. POST /v1/batch
  async batch(body = {}, options = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw botdError('INVALID_PAYLOAD', 'batch 请求体必须是对象。');
    }
    assertNoDeleteInBatchBody(body);
    return this._request('POST', '/v1/batch', {
      body,
      requireAuth: true,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
    });
  }
}

module.exports = {
  DEFAULT_BOTD_PORT,
  AntigravityMcpClient,
  botdError,
  redactSecret,
  validateLoopbackEndpoint,
  validateToken,
  resolveAntigravityHomes,
  buildRuntimeCandidatePaths,
  discoverAntigravityBotdRuntime,
  probeOfflineInstallAndConfig,
  buildSidecarConfigSnippet,
  directLoopbackHttpRequest,
};
