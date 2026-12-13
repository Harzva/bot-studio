'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { findBin } = require('./agents');
const { resolveCodexCliLaunch } = require('./codex-runtime-resolver');
const { CodexHomeBridge } = require('./codexhome-bridge');
const { CodexAppServerClient } = require('./codex-app-server');
const { redactSecrets } = require('./secret-redactor');

const DESKTOP_BRIDGE_STATUS_SCHEMA = 'desktop-bridge-status/1';

const VALID_OVERALL_STATES = new Set(['ready', 'degraded', 'needs_config', 'not_installed']);
const VALID_STAGES = new Set(['installed', 'configured', 'connected']);
const VALID_CHECK_STATUSES = new Set(['pass', 'warn', 'fail']);
const SECRET_FIELD_RE = /(?:token|csrf|secret|password|passwd|apikey|api_key|authorization|credential|private_key|cookie|session_key)/i;

const CAPABILITY_LABELS = Object.freeze({
  hardCancelRpc: '底层硬取消 RPC',
  softCancelAtToolBoundary: '工具边界软取消 (PreToolUse)',
  approveGuiDialog: '桌面弹窗直接点击放行',
  focusTab: 'IDE 标签页聚焦',
  projectCrud: '项目增删改 (CRUD)',
  deleteSession: '删除对话 (DeleteConversation)',
  smartRename: '智能会话重命名',
  crossProjectCreate: '跨项目创建受控会话',
  steerExistingSession: '单控租约引导 (Steer)',
});

function sanitizeString(value, maxLen = 400) {
  if (value === null || value === undefined) return '';
  const redacted = redactSecrets(String(value)).text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

function sanitizeUrlWithoutSecrets(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(input);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch (_) {
    return '';
  }
}

function stripSecretsDeep(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return sanitizeString(value, 1000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 100).map(item => stripSecretsDeep(item, depth + 1));
  if (typeof value !== 'object') return sanitizeString(value, 200);
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (SECRET_FIELD_RE.test(key)) continue;
    out[key] = stripSecretsDeep(val, depth + 1);
  }
  return out;
}

function inferCheckStage(id) {
  const key = String(id || '').toLowerCase();
  if (
    key.includes('install') ||
    key.includes('plugin_files') ||
    key.includes('binary') ||
    key.includes('codexhome_cli')
  ) {
    return 'installed';
  }
  if (
    key.includes('config') ||
    key.includes('sidecar') ||
    key.includes('agentapi') ||
    key.includes('credentials') ||
    key.includes('codex_home') ||
    key.includes('auth') ||
    key.includes('registry')
  ) {
    return 'configured';
  }
  return 'connected';
}

function defaultCheckLabel(id) {
  switch (String(id || '')) {
    case 'plugin_files':
    case 'plugin_installed':
      return '插件与 botd 守护脚本';
    case 'sidecar_enabled':
    case 'sidecar_config':
      return 'Sidecar 注册配置';
    case 'agentapi_available':
      return 'agentapi CLI 工具';
    case 'ls_credentials':
      return 'LanguageServer 凭据信标';
    case 'botd_daemon':
    case 'daemon_health':
      return 'botd 本地守护进程';
    case 'ls_reachable':
      return 'Antigravity LanguageServer 连通性';
    case 'codex_binary':
      return 'Codex CLI / Desktop 可执行文件';
    case 'codexhome_binary':
      return 'CodexHome Manager CLI';
    case 'codex_home':
      return 'CODEX_HOME 目录与私有权限';
    case 'codex_auth':
      return 'Codex 登录凭据存在性';
    case 'codexhost_console':
      return 'CodexHost 回环控制台';
    case 'codex_app_server':
    case 'app_server_handshake':
      return 'Codex App Server 握手';
    default:
      return String(id || '检查项');
  }
}

function normalizeCheck(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = sanitizeString(raw.id || 'check', 80) || 'check';
  const stage = VALID_STAGES.has(raw.stage) ? raw.stage : inferCheckStage(id);
  let status;
  if (VALID_CHECK_STATUSES.has(raw.status)) {
    status = raw.status;
  } else if (raw.ok === true) {
    status = 'pass';
  } else if (raw.severity === 'error') {
    status = 'fail';
  } else {
    status = 'warn';
  }
  const label = sanitizeString(raw.label || defaultCheckLabel(id), 120);
  const detail = sanitizeString(raw.detail ?? raw.message ?? '', 400);
  const remediation = raw.remediation ? sanitizeString(raw.remediation, 400) : '';
  return {
    id,
    label,
    stage,
    status,
    detail,
    ...(remediation ? { remediation } : {}),
  };
}

function normalizeHonestCapabilities(rawHonest, rawCapMap, provider) {
  if (rawHonest && typeof rawHonest === 'object' && Array.isArray(rawHonest.supported) && Array.isArray(rawHonest.unsupported)) {
    const out = {
      supported: rawHonest.supported.map(item => sanitizeString(item, 160)).filter(Boolean),
      unsupported: rawHonest.unsupported.map(item => sanitizeString(item, 160)).filter(Boolean),
    };
    if (Array.isArray(rawHonest.notes) && rawHonest.notes.length) {
      out.notes = rawHonest.notes.map(item => sanitizeString(item, 240)).filter(Boolean);
    }
    if (rawHonest.flags && typeof rawHonest.flags === 'object') {
      out.flags = stripSecretsDeep(rawHonest.flags);
    }
    return out;
  }

  if (rawCapMap && typeof rawCapMap === 'object' && !Array.isArray(rawCapMap)) {
    const supported = [];
    const unsupported = [];
    const flags = {};
    for (const [key, enabled] of Object.entries(rawCapMap)) {
      if (SECRET_FIELD_RE.test(key)) continue;
      const label = CAPABILITY_LABELS[key] || key;
      flags[key] = Boolean(enabled);
      if (enabled === true) {
        supported.push(label);
      } else {
        unsupported.push(label);
      }
    }
    return {
      supported,
      unsupported,
      flags,
    };
  }

  if (provider === 'codexhost') {
    return {
      supported: [
        '本地 codex app-server stdio 握手与会话控制',
        'CodexHome 私有隔离账号与目录校验',
        '只读配置 / 限额预检 (config/read, account/rateLimits/read)',
      ],
      unsupported: [
        '无条件跳过审批闸门执行高危命令',
        '向前端或子进程透传 ACCESS_TOKEN',
      ],
    };
  }

  return {
    supported: [
      '跨项目受控创建会话 (allowlist + 频率限制)',
      '单控租约引导 (Steer) 与工具边界软取消',
      '非破坏性注解更新、智能重命名、批量 2PC 计划/撤回',
    ],
    unsupported: [
      '删除会话 (DeleteConversation 已物理禁用)',
      '后台静默点击 Antigravity 原生审批弹窗',
      '跨端递归回派 (BOT_STUDIO -> Antigravity -> Bot Studio)',
    ],
  };
}

function deriveOverallState(rawState, installed, configured, connected) {
  // Configuration can survive a stopped client. A label is not a live probe.
  if (rawState === 'ready' || rawState === 'connected') {
    if (!installed) return 'not_installed';
    if (!configured) return 'needs_config';
    return connected ? 'ready' : 'degraded';
  }
  if (VALID_OVERALL_STATES.has(rawState)) {
    if (!installed) return 'not_installed';
    if (!configured && rawState !== 'not_installed') return 'needs_config';
    return rawState;
  }
  if (rawState === 'configured') return installed && configured ? 'degraded' : 'needs_config';
  if (rawState === 'installed') return configured ? 'degraded' : 'needs_config';
  if (!installed) return 'not_installed';
  if (!configured) return 'needs_config';
  return connected ? 'ready' : 'degraded';
}

function buildDefaultSummary(displayName, overallState, endpoint) {
  switch (overallState) {
    case 'ready': {
      const target = endpoint?.url ? ` (${endpoint.url})` : '';
      return `${displayName} 已就绪且本地连接顺畅${target}。`;
    }
    case 'degraded':
      return `${displayName} 已安装并完成配置，但当前本地服务未连接或处于降级状态。`;
    case 'needs_config':
      return `${displayName} 已安装，仍需补全配置后才能接入。`;
    default:
      return `${displayName} 尚未检测到完整安装。`;
  }
}

function normalizeEndpoint(raw) {
  const epObj = raw.endpoint && typeof raw.endpoint === 'object' ? raw.endpoint : null;
  const connObj = raw.connected && typeof raw.connected === 'object' ? raw.connected : null;
  const rawUrl = epObj?.url || connObj?.endpoint || raw.runtime?.endpoint || '';
  const cleanUrl = sanitizeUrlWithoutSecrets(rawUrl);
  const transport = epObj?.transport || (cleanUrl ? 'loopback-http' : null);
  const latencyMs = Number.isFinite(epObj?.latencyMs)
    ? epObj.latencyMs
    : (Number.isFinite(connObj?.latencyMs) ? connObj.latencyMs : null);
  const pid = Number.isInteger(epObj?.pid)
    ? epObj.pid
    : (Number.isInteger(connObj?.pid) ? connObj.pid : (Number.isInteger(raw.runtime?.pid) ? raw.runtime.pid : null));
  const lsReachable = typeof epObj?.lsReachable === 'boolean'
    ? epObj.lsReachable
    : (typeof connObj?.lsReachable === 'boolean' ? connObj.lsReachable : (typeof raw.lsReachable === 'boolean' ? raw.lsReachable : null));

  if (!transport && !cleanUrl && latencyMs === null && pid === null) {
    return null;
  }

  return {
    transport: transport || 'loopback-http',
    ...(cleanUrl ? { url: cleanUrl } : {}),
    ...(latencyMs !== null ? { latencyMs } : {}),
    ...(pid !== null ? { pid } : {}),
    ...(lsReachable !== null ? { lsReachable } : {}),
  };
}

function normalizeDesktopBridgeStatus(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const rawProvider = String(input.provider || input.kind || input.bridgeId || '').toLowerCase();
  const provider = rawProvider.includes('codex') ? 'codexhost' : 'antigravity';
  const displayName = sanitizeString(
    input.displayName || (provider === 'codexhost' ? 'Codex Desktop (CodexHost)' : 'Antigravity Desktop'),
    80
  );

  const installed = typeof input.installed === 'boolean'
    ? input.installed
    : Boolean(input.installed && typeof input.installed === 'object' && input.installed.ok);
  const configured = typeof input.configured === 'boolean'
    ? input.configured
    : Boolean(input.configured && typeof input.configured === 'object' && input.configured.ok);
  const connected = typeof input.connected === 'boolean'
    ? input.connected
    : Boolean(input.connected && typeof input.connected === 'object' && input.connected.ok);

  const overallState = deriveOverallState(input.overallState, installed, configured, connected);
  const endpoint = normalizeEndpoint(input);
  const checks = Array.isArray(input.checks)
    ? input.checks.map(normalizeCheck).filter(Boolean)
    : [];
  const honestCapabilities = normalizeHonestCapabilities(
    input.honestCapabilities,
    input.capabilities,
    provider
  );

  const rawSnippet = input.sidecarSnippet !== undefined
    ? input.sidecarSnippet
    : (input.configured && typeof input.configured === 'object' ? input.configured.configSnippet : null);
  const sidecarSnippet = rawSnippet && typeof rawSnippet === 'object'
    ? stripSecretsDeep(rawSnippet)
    : null;

  const staleReady = (input.overallState === 'ready' || input.overallState === 'connected') && overallState !== 'ready';
  const summary = sanitizeString(
    (!staleReady && input.summary) || buildDefaultSummary(displayName, overallState, endpoint),
    300
  );

  const checkedAt = typeof input.checkedAt === 'string' && !Number.isNaN(Date.parse(input.checkedAt))
    ? new Date(input.checkedAt).toISOString()
    : new Date().toISOString();

  return {
    schemaVersion: DESKTOP_BRIDGE_STATUS_SCHEMA,
    provider,
    displayName,
    installed,
    configured,
    connected,
    overallState,
    summary,
    endpoint,
    honestCapabilities,
    checks,
    sidecarSnippet,
    checkedAt,
  };
}

function inspectPrivateDirectory(dirPath) {
  if (!dirPath) return { exists: false, isPrivate: false, ownedBySelf: false, reason: 'missing_path' };
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    return { exists: false, isPrivate: false, ownedBySelf: false, reason: err?.code || 'ENOENT' };
  }
  if (stat.isSymbolicLink()) {
    const linkOwnedBySelf = typeof process.getuid === 'function' ? stat.uid === process.getuid() : true;
    if (!linkOwnedBySelf) {
      return {
        exists: true,
        isDirectory: false,
        isSymlink: true,
        isPrivate: false,
        ownedBySelf: false,
        reason: 'symlink_owner_mismatch',
      };
    }
    let resolvedPath = '';
    let targetStat;
    try {
      resolvedPath = fs.realpathSync(dirPath);
      targetStat = fs.lstatSync(resolvedPath);
    } catch (_) {
      return {
        exists: false,
        isDirectory: false,
        isSymlink: true,
        isPrivate: false,
        ownedBySelf: false,
        reason: 'broken_symlink',
      };
    }
    if (!targetStat.isDirectory()) {
      return {
        exists: true,
        isDirectory: false,
        isSymlink: true,
        resolvedPath,
        isPrivate: false,
        ownedBySelf: false,
        reason: 'symlink_not_directory',
      };
    }
    const targetOwnedBySelf = typeof process.getuid === 'function' ? targetStat.uid === process.getuid() : true;
    const mode = targetStat.mode & 0o777;
    const worldWritable = process.platform !== 'win32' && (targetStat.mode & 0o002) !== 0;
    const isPrivate = process.platform === 'win32' ? true : (targetStat.mode & 0o022) === 0;
    if (!targetOwnedBySelf) {
      return {
        exists: true,
        isDirectory: true,
        isSymlink: true,
        resolvedPath,
        ownedBySelf: false,
        isPrivate: false,
        modeOctal: mode.toString(8).padStart(3, '0'),
        reason: 'target_owner_mismatch',
      };
    }
    if (worldWritable) {
      return {
        exists: true,
        isDirectory: true,
        isSymlink: true,
        resolvedPath,
        ownedBySelf: false,
        isPrivate: false,
        modeOctal: mode.toString(8).padStart(3, '0'),
        reason: 'world_writable_target',
      };
    }
    return {
      exists: true,
      isDirectory: true,
      isSymlink: true,
      resolvedPath,
      ownedBySelf: true,
      isPrivate,
      modeOctal: mode.toString(8).padStart(3, '0'),
    };
  }
  if (!stat.isDirectory()) {
    return { exists: true, isDirectory: false, isSymlink: false, isPrivate: false, ownedBySelf: false, reason: 'not_directory' };
  }
  const ownedBySelf = typeof process.getuid === 'function' ? stat.uid === process.getuid() : true;
  const mode = stat.mode & 0o777;
  const isPrivate = process.platform === 'win32' ? true : (stat.mode & 0o077) === 0;
  return {
    exists: true,
    isDirectory: true,
    isSymlink: false,
    ownedBySelf,
    isPrivate,
    modeOctal: mode.toString(8).padStart(3, '0'),
  };
}

function checkPrivateFileExists(filePath) {
  if (!filePath) return { exists: false, isPrivate: false };
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { exists: false, isSymlink: stat.isSymbolicLink(), isPrivate: false };
    }
    const ownedBySelf = typeof process.getuid === 'function' ? stat.uid === process.getuid() : true;
    const isPrivate = process.platform === 'win32' ? true : (stat.mode & 0o077) === 0;
    return {
      exists: true,
      ownedBySelf,
      isPrivate,
      modeOctal: (stat.mode & 0o777).toString(8).padStart(3, '0'),
    };
  } catch (_) {
    return { exists: false, isPrivate: false };
  }
}

function defaultProbeConsoleHttp({ host = '127.0.0.1', port = 4399, timeoutMs = 600 } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    let settled = false;
    const done = res => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const req = http.request({
      hostname: host,
      port,
      path: '/health',
      method: 'GET',
      agent: false,
      timeout: timeoutMs,
      headers: {
        Accept: 'application/json',
      },
    }, res => {
      res.resume();
      const latencyMs = Math.max(0, Date.now() - started);
      const ok = res.statusCode >= 200 && res.statusCode < 500;
      done({ ok, statusCode: res.statusCode, latencyMs });
    });
    req.on('timeout', () => {
      req.destroy();
      done({ ok: false, error: 'TIMEOUT' });
    });
    req.on('error', err => {
      done({ ok: false, error: err?.code || 'ECONNREFUSED' });
    });
    req.end();
  });
}

async function defaultProbeCodexAppServer({ codexBin, cwd, env, timeoutMs = 3500 } = {}) {
  const started = Date.now();
  const safeCwd = cwd || os.tmpdir();
  const cleanEnv = { ...env };
  delete cleanEnv.ACCESS_TOKEN;
  const client = new CodexAppServerClient({
    bin: codexBin,
    cwd: safeCwd,
    env: cleanEnv,
    requestTimeoutMs: timeoutMs,
    killGraceMs: 250,
  });
  try {
    const init = await client.initialize();
    const latencyMs = Math.max(0, Date.now() - started);
    return {
      ok: true,
      version: init?.version || null,
      latencyMs,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.code || sanitizeString(err?.message || 'HANDSHAKE_FAILED', 160),
    };
  } finally {
    try { await client.close(); } catch (_) {}
  }
}

async function probeCodexDesktopBridgeStatus(options = {}) {
  const env = options.env || process.env;
  const userHome = options.userHome || os.homedir();
  const pathEnv = options.pathEnv ?? env.PATH;
  const checks = [];

  // 1. Installed: codex binary + optional codexhome executable
  let codexBin = '';
  let codexSource = '';
  if (typeof options.codexBin === 'string' && options.codexBin.trim()) {
    codexBin = findBin(options.codexBin.trim(), pathEnv);
    codexSource = codexBin ? 'override' : '';
  } else {
    const launch = resolveCodexCliLaunch({
      env,
      pathEnv,
      home: userHome,
      ...(options.exists ? { exists: options.exists } : {}),
    });
    if (launch?.path) {
      codexBin = launch.path;
      codexSource = launch.source || 'path';
    } else {
      codexBin = findBin('codex', pathEnv);
      codexSource = codexBin ? 'path' : '';
    }
  }

  let codexhomeAvailable = false;
  let codexhomePath = '';
  try {
    const bridgeHome = options.home && path.isAbsolute(options.home)
      ? options.home
      : path.join(userHome, '.openbot');
    const chBridge = new CodexHomeBridge({
      home: bridgeHome,
      userHome,
      registryPath: options.registryPath,
      bin: options.codexhomeBin,
      env,
    });
    const exe = chBridge.executable();
    codexhomeAvailable = true;
    codexhomePath = exe.path;
  } catch (_) {
    codexhomeAvailable = false;
  }

  const installed = Boolean(codexBin);
  checks.push({
    id: 'codex_binary',
    label: 'Codex CLI / Desktop 二进制',
    stage: 'installed',
    status: codexBin ? 'pass' : 'fail',
    detail: codexBin ? `已发现 ${codexBin} (${codexSource})` : '未检测到 codex 可执行文件',
    ...(codexBin ? {} : { remediation: '请安装 Codex CLI 或 Codex.app，并确保 codex 位于 PATH 中。' }),
  });

  checks.push({
    id: 'codexhome_binary',
    label: 'CodexHome Manager CLI',
    stage: 'installed',
    status: codexhomeAvailable ? 'pass' : 'warn',
    detail: codexhomeAvailable ? `已就绪 (${codexhomePath})` : '未检测到 codexhome-manager，将退回默认 CODEX_HOME 检查',
    ...(codexhomeAvailable ? {} : { remediation: '请确认 Bot Studio 包含 vendor/codexhome-manager 或 PATH 中已安装 codexhome。' }),
  });

  // 2. Configured: CODEX_HOME directory + private perms + auth presence (never reads token!)
  const codexHomeDir = options.codexHome || env.CODEX_HOME || path.join(userHome, '.codex');
  const dirInfo = inspectPrivateDirectory(codexHomeDir);
  const effectiveCodexHome = dirInfo.resolvedPath || codexHomeDir;
  const authJson = checkPrivateFileExists(path.join(effectiveCodexHome, 'auth.json'));
  const credFile = checkPrivateFileExists(path.join(effectiveCodexHome, '.credentials.json'));
  const configToml = checkPrivateFileExists(path.join(effectiveCodexHome, 'config.toml'));
  const hasAuth = Boolean(authJson.exists || credFile.exists);
  const registryPath = options.registryPath || env.CODEXHOME_REGISTRY || path.join(userHome, '.codexhome', 'registry.json');
  const hasRegistry = checkPrivateFileExists(registryPath).exists;

  const dirOk = Boolean(dirInfo.exists && dirInfo.isDirectory && dirInfo.ownedBySelf);
  const permsOk = Boolean(dirOk && dirInfo.isPrivate);
  const configured = Boolean(dirOk && (hasAuth || configToml.exists || hasRegistry));
  const homeDisplay = dirInfo.isSymlink && dirInfo.resolvedPath
    ? `${codexHomeDir} -> ${dirInfo.resolvedPath}`
    : codexHomeDir;

  checks.push({
    id: 'codex_home',
    label: 'CODEX_HOME 目录与私有权限',
    stage: 'configured',
    status: permsOk ? 'pass' : (dirOk ? 'warn' : 'fail'),
    detail: dirOk
      ? `${homeDisplay} 存在 (mode=${dirInfo.modeOctal || 'unknown'}${dirInfo.isPrivate ? ', 私有' : ', 权限过宽'})`
      : `CODEX_HOME 目录不可用 (${codexHomeDir}: ${dirInfo.reason || 'missing'})`,
    ...(permsOk ? {} : {
      remediation: dirOk
        ? `建议执行 chmod 700 "${effectiveCodexHome}" 收紧权限。`
        : '请先运行一次 codex login 或通过 CodexHome 导入/创建隔离 Home。',
    }),
  });

  checks.push({
    id: 'codex_auth',
    label: 'Codex 登录凭据与配置',
    stage: 'configured',
    status: hasAuth ? 'pass' : (configToml.exists || hasRegistry ? 'warn' : 'fail'),
    detail: hasAuth
      ? `检测到凭据文件 (存在性校验通过，未读取密钥内容)`
      : (configToml.exists || hasRegistry
        ? '未检测到 auth.json，但检测到 config.toml / codexhome 注册表'
        : '未检测到 auth.json 或 config.toml'),
    ...(hasAuth ? {} : { remediation: '请运行 codex login 或在 CodexHome 中授权账号。' }),
  });

  // 3. Connected: optional loopback CodexHost console (127.0.0.1:4399) & app-server handshake
  const consoleHost = options.consoleHost || '127.0.0.1';
  const consolePort = Number.isInteger(options.consolePort) ? options.consolePort : 4399;
  let consoleRes = { ok: false, skipped: true };
  if (options.probeConsole !== false) {
    const probeConsoleFn = typeof options.probeConsoleImpl === 'function'
      ? options.probeConsoleImpl
      : defaultProbeConsoleHttp;
    try {
      consoleRes = await probeConsoleFn({
        host: consoleHost,
        port: consolePort,
        timeoutMs: options.timeoutMs || 600,
      });
    } catch (err) {
      consoleRes = { ok: false, error: err?.code || 'PROBE_ERROR' };
    }
  }

  let appServerRes = { ok: false, skipped: true };
  if (installed && options.probeAppServer !== false) {
    const probeAppServerFn = typeof options.probeAppServerImpl === 'function'
      ? options.probeAppServerImpl
      : defaultProbeCodexAppServer;
    try {
      appServerRes = await probeAppServerFn({
        codexBin,
        cwd: options.cwd || os.tmpdir(),
        env,
        timeoutMs: options.appServerTimeoutMs || 3500,
      });
    } catch (err) {
      appServerRes = { ok: false, error: err?.code || 'HANDSHAKE_ERROR' };
    }
  }

  if (options.probeConsole !== false) {
    checks.push({
      id: 'codexhost_console',
      label: 'CodexHost 回环控制台 (127.0.0.1:4399)',
      stage: 'connected',
      status: consoleRes.ok ? 'pass' : 'warn',
      detail: consoleRes.ok
        ? `http://${consoleHost}:${consolePort} 可达 (${consoleRes.latencyMs ?? 0}ms)`
        : `http://${consoleHost}:${consolePort} 未监听 (${consoleRes.error || 'offline'})`,
      ...(consoleRes.ok ? {} : { remediation: 'CodexHost Web 控制台为可选通道；常规接入直接走 codex app-server stdio。' }),
    });
  }

  checks.push({
    id: 'codex_app_server',
    label: 'Codex App Server 握手',
    stage: 'connected',
    status: appServerRes.ok ? 'pass' : (appServerRes.skipped ? 'warn' : 'fail'),
    detail: appServerRes.ok
      ? `app-server initialize 成功${appServerRes.version ? ` (v${appServerRes.version})` : ''} (${appServerRes.latencyMs ?? 0}ms)`
      : (appServerRes.skipped
        ? '已跳过 app-server 握手探测'
        : `app-server 握手失败 (${appServerRes.error || 'unreachable'})`),
    ...(appServerRes.ok ? {} : { remediation: '请确认 codex app-server 可正常启动并完成登录授权。' }),
  });

  const connected = Boolean(consoleRes.ok || appServerRes.ok);
  const overallState = !installed
    ? 'not_installed'
    : (!configured ? 'needs_config' : (connected ? 'ready' : 'degraded'));

  let endpoint = null;
  if (consoleRes.ok) {
    endpoint = {
      transport: 'loopback-http',
      url: `http://${consoleHost}:${consolePort}`,
      ...(Number.isFinite(consoleRes.latencyMs) ? { latencyMs: consoleRes.latencyMs } : {}),
    };
  } else if (appServerRes.ok) {
    endpoint = {
      transport: 'stdio-appserver',
      ...(Number.isFinite(appServerRes.latencyMs) ? { latencyMs: appServerRes.latencyMs } : {}),
    };
  }

  return normalizeDesktopBridgeStatus({
    schemaVersion: DESKTOP_BRIDGE_STATUS_SCHEMA,
    provider: 'codexhost',
    displayName: 'Codex Desktop (CodexHost)',
    installed,
    configured,
    connected,
    overallState,
    endpoint,
    checks,
    sidecarSnippet: null,
    checkedAt: new Date().toISOString(),
  });
}

function buildCombinedDesktopBridgesStatus({ antigravityStatus, codexStatus } = {}) {
  const antigravity = normalizeDesktopBridgeStatus({
    provider: 'antigravity',
    displayName: 'Antigravity Desktop',
    installed: false,
    configured: false,
    connected: false,
    overallState: 'not_installed',
    ...(antigravityStatus && typeof antigravityStatus === 'object' ? antigravityStatus : {}),
  });
  const codexhost = normalizeDesktopBridgeStatus({
    provider: 'codexhost',
    displayName: 'Codex Desktop (CodexHost)',
    installed: false,
    configured: false,
    connected: false,
    overallState: 'not_installed',
    ...(codexStatus && typeof codexStatus === 'object' ? codexStatus : {}),
  });
  return {
    schemaVersion: DESKTOP_BRIDGE_STATUS_SCHEMA,
    providers: {
      antigravity,
      codexhost,
    },
    items: [antigravity, codexhost],
    checkedAt: new Date().toISOString(),
  };
}

module.exports = {
  DESKTOP_BRIDGE_STATUS_SCHEMA,
  normalizeDesktopBridgeStatus,
  probeCodexDesktopBridgeStatus,
  buildCombinedDesktopBridgesStatus,
};
