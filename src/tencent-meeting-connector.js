'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const MCP_ENDPOINT = 'https://mcp.meeting.tencent.com/mcp/wemeet-open/v1';
const AUTH_GUIDE_URL = 'https://meeting.tencent.com/ai-skill.html';
const SKILL_VERSION = 'v1.1.0';
const DEFAULT_CLI_CANDIDATES = Array.from(new Set([
  path.join(os.homedir(), '.local', 'bin', 'tmeet'),
  '/Users/mac/.local/bin/tmeet',
  '/opt/homebrew/bin/tmeet',
  '/usr/local/bin/tmeet'
]));

function buildCliEnv(baseEnv = process.env) {
  const extraDirs = [
    path.join(os.homedir(), '.local', 'bin'),
    '/Users/mac/.local/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ];
  const existing = String(baseEnv?.PATH || '').split(path.delimiter).filter(Boolean);
  const merged = [];
  for (const dir of [...extraDirs, ...existing]) {
    if (dir && !merged.includes(dir)) merged.push(dir);
  }
  return { ...baseEnv, PATH: merged.join(path.delimiter) };
}
const DEFAULT_TIMEOUT_MS = 15000;
const CLI_CACHE_TTL_MS = 15000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function sanitizeToken(raw) {
  if (typeof raw !== 'string') throw fail('TMEET_TOKEN_INVALID', '令牌必须是字符串');
  let val = raw.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (/[\x00-\x1f\x7f\r\n]/.test(val)) {
    throw fail('TMEET_TOKEN_INVALID', '令牌包含非法控制字符或换行符');
  }
  if (val.length < 8 || val.length > 2048) {
    throw fail('TMEET_TOKEN_INVALID', '令牌长度无效（需 8 到 2048 个字符）');
  }
  return val;
}

function maskToken(token) {
  if (!token || typeof token !== 'string') return '';
  if (token.length <= 4) return '****';
  return '****' + token.slice(-4);
}

function parseSseOrJson(contentType, rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const ct = String(contentType || '').toLowerCase();
  if (!ct.includes('text/event-stream') && !text.startsWith('data:') && !text.startsWith('event:')) {
    return JSON.parse(text);
  }
  const messages = [];
  let dataLines = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (dataLines.length) {
        const joined = dataLines.join('\n').trim();
        dataLines = [];
        if (joined && joined !== '[DONE]') {
          try { messages.push(JSON.parse(joined)); } catch (_) {}
        }
      }
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length) {
    const joined = dataLines.join('\n').trim();
    if (joined && joined !== '[DONE]') {
      try { messages.push(JSON.parse(joined)); } catch (_) {}
    }
  }
  if (!messages.length) throw fail('TMEET_MCP_INVALID_RESPONSE', 'MCP 流式响应不包含有效 JSON 数据');
  const withResultOrError = messages.find(m => m && (Object.hasOwn(m, 'result') || Object.hasOwn(m, 'error')));
  return withResultOrError || messages[messages.length - 1];
}

function resolveCliBinary(candidates = DEFAULT_CLI_CANDIDATES) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch (_) {}
  }
  const pathDirs = String(buildCliEnv().PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, 'tmeet');
    try {
      const st = fs.statSync(full);
      if (st.isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      }
    } catch (_) {}
  }
  return null;
}

function parseCliAuthStatus(stdout = '', stderr = '') {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return { loggedIn: false, user: null };
  if (/not logged in|please use.*auth login|未登录|需要登录/i.test(combined)) {
    return { loggedIn: false, user: null };
  }
  try {
    const parsed = JSON.parse(stdout.trim());
    if (typeof parsed.logged_in === 'boolean') return { loggedIn: parsed.logged_in, user: parsed.user || parsed.username || parsed.userid || null };
    if (typeof parsed.loggedIn === 'boolean') return { loggedIn: parsed.loggedIn, user: parsed.user || parsed.username || parsed.userid || null };
    if (typeof parsed.authenticated === 'boolean') return { loggedIn: parsed.authenticated, user: parsed.user || parsed.userid || null };
    if (parsed.userid || parsed.user_id || parsed.username) return { loggedIn: true, user: parsed.username || parsed.userid || parsed.user_id };
  } catch (_) {}
  if (/logged in|authenticated|已登录/i.test(combined)) return { loggedIn: true, user: null };
  return { loggedIn: false, user: null };
}

function normalizeMeetingRecord(item) {
  if (!item || typeof item !== 'object') return null;
  const meetingId = String(item.meeting_id || item.meetingId || item.id || '').trim();
  const meetingCode = String(item.meeting_code || item.meetingCode || item.code || '').replace(/\s+/g, '').trim();
  const subject = String(item.subject || item.title || item.name || '腾讯会议').trim();
  const startTime = item.start_time || item.startTime || item.start || '';
  const endTime = item.end_time || item.endTime || item.end || '';
  const joinUrl = item.join_url || item.joinUrl || item.url || (meetingCode ? `https://meeting.tencent.com/dm/${meetingCode}` : '');
  const status = String(item.status || item.meeting_status || '').trim();
  return { meetingId, meetingCode, subject, startTime, endTime, joinUrl, status, raw: item };
}

function extractMeetingsArray(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload.map(normalizeMeetingRecord).filter(Boolean);
  const candidates = [
    payload.meetings,
    payload.meeting_info_list,
    payload.meeting_list,
    payload.ended_meeting_info_list,
    payload.list,
    payload.items,
    payload.data?.meetings,
    payload.data?.meeting_info_list,
    payload.data?.meeting_list,
    payload.data?.ended_meeting_info_list,
    payload.data?.list,
    payload.data
  ];
  for (const list of candidates) {
    if (Array.isArray(list)) return list.map(normalizeMeetingRecord).filter(Boolean);
  }
  if (payload.meeting_id || payload.meetingId || payload.meeting_code || payload.meetingCode) {
    const single = normalizeMeetingRecord(payload);
    return single ? [single] : [];
  }
  return [];
}

function parseMcpToolContent(result) {
  if (!result || typeof result !== 'object') return result;
  if (result.error) {
    throw fail('TMEET_MCP_RPC_ERROR', result.error.message || '腾讯会议接口返回错误');
  }
  let parsed = null;
  let joinedText = '';
  if (Array.isArray(result.content)) {
    const texts = result.content.filter(c => c && c.type === 'text' && typeof c.text === 'string').map(c => c.text);
    joinedText = texts.join('\n').trim();
    if (result.isError) {
      throw fail('TMEET_MCP_TOOL_ERROR', joinedText || '腾讯会议工具执行失败');
    }
    if (joinedText) {
      try { parsed = JSON.parse(joinedText); } catch (_) { parsed = { text: joinedText, raw: result }; }
    }
  } else if (result.isError) {
    throw fail('TMEET_MCP_TOOL_ERROR', '腾讯会议工具执行失败');
  }
  if (!parsed) {
    parsed = result.structuredContent || result;
  }
  // Unwrap production Tencent Meeting MCP envelope:
  // v1.0.1 returns { _meta, data: { status_code, headers, body } }, whereas
  // v1.1.0 returns { status_code, headers, body } directly at top level.
  const envelope = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
    ? ((parsed.data && typeof parsed.data === 'object' && (Object.hasOwn(parsed.data, 'status_code') || Object.hasOwn(parsed.data, 'body')))
      ? parsed.data
      : ((Object.hasOwn(parsed, 'status_code') && Object.hasOwn(parsed, 'body')) ? parsed : null))
    : null;
  if (envelope) {
    let bodyVal = envelope.body;
    if (typeof bodyVal === 'string') {
      const s = bodyVal.trim();
      if (s) {
        try { bodyVal = JSON.parse(s); } catch (_) {}
      }
    }
    const statusCode = Number(envelope.status_code ?? 200);
    const errText = typeof bodyVal === 'string'
      ? bodyVal
      : (bodyVal?.error_info?.message || bodyVal?.error?.message ||
        (typeof bodyVal?.error === 'string' ? bodyVal.error : '') ||
        bodyVal?.msg || bodyVal?.message || '');
    const hasErr = statusCode >= 400 || (bodyVal && typeof bodyVal === 'object' && (
      bodyVal.error || bodyVal.error_info ||
      (typeof bodyVal.code === 'number' && bodyVal.code !== 0 && bodyVal.msg)
    ));
    if (hasErr) {
      if (statusCode === 401 || statusCode === 403 ||
          /token not found|invalid.*token|token.*expired|unauthorized|鉴权|令牌无效|未授权/i.test(errText)) {
        throw fail('TMEET_AUTH_FAILED', '腾讯会议个人令牌无效或已过期，请重新获取');
      }
      throw fail('TMEET_MCP_TOOL_ERROR', errText || '腾讯会议工具执行失败');
    }
    return (bodyVal && typeof bodyVal === 'object') ? bodyVal : envelope;
  }
  return parsed;
}

function createTencentMeetingConnector({
  userDataDir,
  safeStorage = null,
  allowPlaintextFallback = false,
  endpointUrl = MCP_ENDPOINT,
  cliCandidates = DEFAULT_CLI_CANDIDATES,
  cliBinary = null,
  execFileImpl = execFile,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now()
} = {}) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw fail('TMEET_CONFIG_INVALID', '缺少有效的数据目录');
  }
  const parsedEndpoint = new URL(endpointUrl);
  const isLoopback = ['127.0.0.1', '::1', 'localhost'].includes(parsedEndpoint.hostname);
  if (parsedEndpoint.protocol !== 'https:' && !(parsedEndpoint.protocol === 'http:' && isLoopback)) {
    throw fail('TMEET_ENDPOINT_INVALID', '仅允许使用 HTTPS 连接腾讯会议官方服务');
  }

  const storageFile = path.join(userDataDir, 'tencent-meeting-connector.json');
  const events = new EventEmitter();
  let rpcSeq = 0;
  let mcpSessionId = null;
  let cliCache = null;
  let activeLoginChild = null;
  let cachedState = readStorage();

  function canUseSafeStorage() {
    return Boolean(
      safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable() === true &&
      typeof safeStorage.encryptString === 'function' &&
      typeof safeStorage.decryptString === 'function' &&
      safeStorage.getSelectedStorageBackend?.() !== 'basic_text'
    );
  }

  function defaultRecord() {
    return {
      schema: 1,
      encryptedTokenB64: null,
      plaintextToken: null,
      tokenHint: '',
      discoveredTools: [],
      lastVerifiedAt: null,
      lastError: null
    };
  }

  function readStorage() {
    try {
      const st = fs.lstatSync(storageFile);
      if (st.isSymbolicLink() || !st.isFile()) return defaultRecord();
      const raw = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
      if (!raw || typeof raw !== 'object' || raw.schema !== 1) return defaultRecord();
      return {
        schema: 1,
        encryptedTokenB64: typeof raw.encryptedTokenB64 === 'string' ? raw.encryptedTokenB64 : null,
        plaintextToken: typeof raw.plaintextToken === 'string' ? raw.plaintextToken : null,
        tokenHint: typeof raw.tokenHint === 'string' ? raw.tokenHint : '',
        discoveredTools: Array.isArray(raw.discoveredTools) ? raw.discoveredTools.filter(t => t && typeof t.name === 'string') : [],
        lastVerifiedAt: Number.isFinite(raw.lastVerifiedAt) ? raw.lastVerifiedAt : null,
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null
      };
    } catch (error) {
      if (error.code === 'ENOENT') return defaultRecord();
      return defaultRecord();
    }
  }

  function writeStorage(record) {
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    try {
      const st = fs.lstatSync(storageFile);
      if (st.isSymbolicLink()) throw fail('TMEET_STORAGE_SYMLINK', '拒绝写入符号链接凭据文件');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const tmp = `${storageFile}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, storageFile);
    cachedState = record;
  }

  function readToken() {
    if (cachedState.encryptedTokenB64) {
      if (!canUseSafeStorage()) {
        throw fail('TMEET_STORAGE_UNAVAILABLE', '系统安全存储暂不可用，无法解密令牌');
      }
      const decrypted = safeStorage.decryptString(Buffer.from(cachedState.encryptedTokenB64, 'base64'));
      return sanitizeToken(decrypted);
    }
    if (cachedState.plaintextToken && allowPlaintextFallback) {
      return sanitizeToken(cachedState.plaintextToken);
    }
    return null;
  }

  function hasStoredToken() {
    return Boolean(cachedState.encryptedTokenB64 || (cachedState.plaintextToken && allowPlaintextFallback));
  }

  function getCliBinaryPath() {
    if (cliBinary) return cliBinary;
    return resolveCliBinary(cliCandidates);
  }

  function runCli(args, { timeout = timeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      const bin = getCliBinaryPath();
      if (!bin) return reject(fail('TMEET_CLI_MISSING', '本机未安装 tmeet 命令行工具'));
      execFileImpl(bin, args, { timeout, signal, maxBuffer: 4 * 1024 * 1024, env: buildCliEnv() }, (error, stdout, stderr) => {
        if (error && error.name === 'AbortError') return reject(fail('ABORT_ERR', '操作已取消'));
        resolve({
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error || null
        });
      });
    });
  }

  async function inspectCli({ force = false, signal } = {}) {
    const bin = getCliBinaryPath();
    if (!bin) {
      cliCache = { at: now(), cliInstalled: false, cliPath: null, cliVersion: null, cliLoggedIn: false, cliUser: null };
      return cliCache;
    }
    if (!force && cliCache && (now() - cliCache.at) < CLI_CACHE_TTL_MS && cliCache.cliPath === bin) {
      return cliCache;
    }
    let cliVersion = null;
    let cliLoggedIn = false;
    let cliUser = null;
    try {
      const ver = await runCli(['--version'], { timeout: 4000, signal });
      const m = `${ver.stdout}\n${ver.stderr}`.match(/v?\d+\.\d+\.\d+/);
      if (m) cliVersion = m[0].replace(/^v/, '');
    } catch (_) {}
    try {
      const st = await runCli(['auth', 'status'], { timeout: 5000, signal });
      const parsed = parseCliAuthStatus(st.stdout, st.stderr);
      cliLoggedIn = parsed.loggedIn;
      cliUser = parsed.user;
    } catch (_) {}
    cliCache = { at: now(), cliInstalled: true, cliPath: bin, cliVersion, cliLoggedIn, cliUser };
    return cliCache;
  }

  function buildStatus(cliInfo) {
    const hasToken = hasStoredToken();
    const cli = cliInfo || cliCache || {
      cliInstalled: Boolean(getCliBinaryPath()),
      cliPath: getCliBinaryPath(),
      cliVersion: null,
      cliLoggedIn: false,
      cliUser: null
    };
    const tokenReady = hasToken && !(cachedState.lastError && cachedState.lastVerifiedAt === null);
    const ready = tokenReady || cli.cliLoggedIn;
    const activeBackend = tokenReady ? 'mcp' : (cli.cliLoggedIn ? 'tmeet' : 'none');
    return {
      ok: true,
      hasToken,
      tokenHint: hasToken ? cachedState.tokenHint : '',
      authGuideUrl: AUTH_GUIDE_URL,
      cliInstalled: cli.cliInstalled,
      cliPath: cli.cliPath,
      cliVersion: cli.cliVersion,
      cliLoggedIn: cli.cliLoggedIn,
      cliUser: cli.cliUser || null,
      ready,
      activeBackend,
      discoveredTools: cachedState.discoveredTools.map(t => ({
        name: t.name,
        description: t.description || ''
      })),
      lastVerifiedAt: cachedState.lastVerifiedAt,
      lastError: cachedState.lastError
    };
  }

  function emitChange(cliInfo) {
    const snap = buildStatus(cliInfo);
    events.emit('changed', snap);
    return snap;
  }

  function mcpHttpPost(token, bodyObj, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(fail('ABORT_ERR', '操作已取消'));
      const payload = JSON.stringify(bodyObj);
      const client = parsedEndpoint.protocol === 'https:' ? https : http;
      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Content-Length': Buffer.byteLength(payload, 'utf8'),
        'X-Tencent-Meeting-Token': token,
        'X-Skill-Version': SKILL_VERSION
      };
      if (mcpSessionId) headers['Mcp-Session-Id'] = mcpSessionId;

      const req = client.request(parsedEndpoint, { method: 'POST', headers, timeout: timeoutMs }, res => {
        const nextSession = res.headers['mcp-session-id'];
        if (typeof nextSession === 'string' && nextSession.trim()) {
          mcpSessionId = nextSession.trim();
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 400) {
            return reject(fail(
              res.statusCode === 401 || res.statusCode === 403 ? 'TMEET_AUTH_FAILED' : 'TMEET_MCP_HTTP_ERROR',
              `腾讯会议接口返回 HTTP ${res.statusCode}`
            ));
          }
          if (!text.trim() && res.statusCode === 202) {
            return resolve({ accepted: true });
          }
          try {
            const parsed = parseSseOrJson(res.headers['content-type'], text);
            if (parsed && parsed.error) {
              return reject(fail('TMEET_MCP_RPC_ERROR', parsed.error.message || '腾讯会议接口返回错误'));
            }
            resolve(parsed?.result !== undefined ? parsed.result : parsed);
          } catch (error) {
            reject(error.code ? error : fail('TMEET_MCP_PARSE_ERROR', '腾讯会议响应解析失败'));
          }
        });
      });

      const onAbort = () => {
        try { req.destroy(fail('ABORT_ERR', '操作已取消')); } catch (_) {}
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy(fail('TMEET_MCP_TIMEOUT', '连接腾讯会议服务超时'));
      });
      req.on('error', err => {
        signal?.removeEventListener('abort', onAbort);
        reject(err.code ? err : fail('TMEET_MCP_NETWORK_ERROR', err.message || '连接腾讯会议服务失败'));
      });
      req.on('close', () => {
        signal?.removeEventListener('abort', onAbort);
      });
      req.write(payload);
      req.end();
    });
  }

  async function ensureMcpTools(token, { force = false, signal } = {}) {
    if (!force && cachedState.discoveredTools.length && mcpSessionId) {
      return cachedState.discoveredTools;
    }
    mcpSessionId = null;
    await mcpHttpPost(token, {
      jsonrpc: '2.0',
      id: ++rpcSeq,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'bot-studio', version: '1.0.33' }
      }
    }, { signal });
    try {
      await mcpHttpPost(token, { jsonrpc: '2.0', method: 'notifications/initialized' }, { signal });
    } catch (_) {}
    const listRes = await mcpHttpPost(token, {
      jsonrpc: '2.0',
      id: ++rpcSeq,
      method: 'tools/list',
      params: {}
    }, { signal });
    const tools = Array.isArray(listRes?.tools)
      ? listRes.tools.filter(t => t && typeof t.name === 'string').map(t => ({
        name: t.name,
        description: String(t.description || '').slice(0, 300),
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : null
      }))
      : [];
    const next = {
      ...cachedState,
      discoveredTools: tools,
      lastVerifiedAt: now(),
      lastError: null
    };
    writeStorage(next);
    return tools;
  }

  async function status() {
    const cli = await inspectCli({ force: false });
    return buildStatus(cli);
  }

  async function saveToken({ token } = {}) {
    const clean = sanitizeToken(token);
    let encryptedTokenB64 = null;
    let plaintextToken = null;
    if (canUseSafeStorage()) {
      encryptedTokenB64 = safeStorage.encryptString(clean).toString('base64');
    } else if (allowPlaintextFallback) {
      plaintextToken = clean;
    } else {
      throw fail('TMEET_STORAGE_UNAVAILABLE', '当前环境不支持安全加密存储令牌');
    }
    mcpSessionId = null;
    const next = {
      ...cachedState,
      encryptedTokenB64,
      plaintextToken,
      tokenHint: maskToken(clean),
      discoveredTools: [],
      lastVerifiedAt: null,
      lastError: null
    };
    writeStorage(next);
    const cli = await inspectCli({ force: false });
    return emitChange(cli);
  }

  async function clearToken() {
    mcpSessionId = null;
    const next = defaultRecord();
    writeStorage(next);
    const cli = await inspectCli({ force: false });
    return emitChange(cli);
  }

  function killChildGroup(proc) {
    if (!proc) return;
    if (process.platform !== 'win32' && Number.isInteger(proc.pid) && proc.pid > 0) {
      try { process.kill(-proc.pid, 'SIGTERM'); } catch (_) {
        try { proc.kill('SIGTERM'); } catch (_) {}
      }
      const forceTimer = setTimeout(() => {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) {
          try { proc.kill('SIGKILL'); } catch (_) {}
        }
      }, 300);
      forceTimer.unref?.();
      return;
    }
    try { proc.kill('SIGTERM'); } catch (_) {}
  }

  function cancelCliLogin() {
    if (activeLoginChild) {
      const proc = activeLoginChild;
      activeLoginChild = null;
      killChildGroup(proc);
      return { ok: true, canceled: true };
    }
    return { ok: true, canceled: false };
  }

  async function probe({ signal } = {}) {
    const cli = await inspectCli({ force: true, signal });
    const token = readToken();
    if (token) {
      try {
        const tools = await ensureMcpTools(token, { force: true, signal });
        const verifyTool = pickMcpTool([/^get_user_meetings$/i, /^list_meetings$/i, /user.*meeting|list.*meeting/i], tools);
        if (verifyTool) {
          const verifyArgs = mapArgsToSchema(verifyTool, {
            'page_size|pageSize': 1,
            'is_compact|compact': true
          });
          await callMcpTool({ name: verifyTool.name, arguments: verifyArgs, signal });
        }
      } catch (error) {
        const next = { ...cachedState, lastVerifiedAt: null, lastError: error.message || error.code || '检测失败' };
        writeStorage(next);
        emitChange(cli);
        throw error;
      }
    }
    return emitChange(cli);
  }

  function startCliLogin() {
    const bin = getCliBinaryPath();
    if (!bin) return Promise.reject(fail('TMEET_CLI_MISSING', '本机未安装 tmeet 命令行工具'));
    cancelCliLogin();
    return new Promise((resolve, reject) => {
      let output = '';
      let settled = false;
      let child;
      try {
        child = spawnImpl(bin, ['auth', 'login', '--no-browser'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
          env: buildCliEnv()
        });
      } catch (error) {
        return reject(fail('TMEET_CLI_FAILED', error.message));
      }
      activeLoginChild = child;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const inspectOutput = () => {
        const match = output.match(/https?:\/\/[^\s"'<>]+/);
        if (match) {
          finish({ ok: true, loginUrl: match[0], command: `${bin} auth login`, output: output.trim() });
        }
      };
      child.stdout?.on('data', chunk => { output += chunk.toString('utf8'); inspectOutput(); });
      child.stderr?.on('data', chunk => { output += chunk.toString('utf8'); inspectOutput(); });
      child.once('error', err => {
        if (activeLoginChild === child) activeLoginChild = null;
        if (settled) return;
        settled = true; clearTimeout(timer);
        reject(fail('TMEET_CLI_FAILED', err.message));
      });
      child.once('close', () => {
        if (activeLoginChild === child) activeLoginChild = null;
        cliCache = null;
        const match = output.match(/https?:\/\/[^\s"'<>]+/);
        finish({ ok: true, loginUrl: match ? match[0] : '', command: `${bin} auth login`, output: output.trim() });
        void inspectCli({ force: true }).then(emitChange).catch(() => {});
      });
      const timer = setTimeout(() => {
        const match = output.match(/https?:\/\/[^\s"'<>]+/);
        if (!match) {
          if (activeLoginChild === child) activeLoginChild = null;
          killChildGroup(child);
        }
        finish({ ok: true, loginUrl: match ? match[0] : '', command: `${bin} auth login`, output: output.trim() });
      }, 4500);
      timer.unref?.();
    });
  }

  function pickMcpTool(patterns, fallbackTools = []) {
    const tools = fallbackTools.length ? fallbackTools : cachedState.discoveredTools;
    for (const pat of patterns) {
      const hit = tools.find(t => pat.test(t.name));
      if (hit) return hit;
    }
    return null;
  }

  function mapArgsToSchema(tool, values) {
    const props = tool?.inputSchema?.properties;
    if (!props || typeof props !== 'object') return values;
    const out = {};
    const keys = Object.keys(props);
    for (const [aliasList, val] of Object.entries(values)) {
      if (val === undefined || val === null || val === '') continue;
      const candidates = aliasList.split('|');
      const target = candidates.find(k => keys.includes(k));
      if (target) out[target] = val;
    }
    return out;
  }

  async function callMcpTool({ name, arguments: toolArgs = {}, signal } = {}) {
    if (typeof name !== 'string' || !name.trim()) throw fail('TMEET_TOOL_NAME_INVALID', '缺少 MCP 工具名称');
    const token = readToken();
    if (!token) throw fail('TMEET_NOT_CONFIGURED', '尚未配置腾讯会议个人令牌');
    await ensureMcpTools(token, { signal });
    const matchedTool = cachedState.discoveredTools.find(t => t.name === name.trim());
    const finalArgs = toolArgs && typeof toolArgs === 'object' ? { ...toolArgs } : {};
    if (matchedTool?.inputSchema?.properties?._client_info && !finalArgs._client_info) {
      finalArgs._client_info = {
        os: process.platform === 'darwin' ? 'macOS' : process.platform,
        agent: 'Bot Studio',
        model: 'Bot Studio 1.0.33'
      };
    }
    const res = await mcpHttpPost(token, {
      jsonrpc: '2.0',
      id: ++rpcSeq,
      method: 'tools/call',
      params: { name: name.trim(), arguments: finalArgs }
    }, { signal });
    return parseMcpToolContent(res);
  }

  async function invokeCliJson(args, { signal } = {}) {
    const res = await runCli([...args, '--format', 'json'], { signal });
    if (res.exitCode !== 0) {
      const msg = res.stderr.trim() || res.stdout.trim() || 'tmeet 命令执行失败';
      if (/not logged in|auth login|未登录/i.test(msg)) throw fail('TMEET_CLI_NOT_LOGGED_IN', 'tmeet 尚未登录，请先执行登录授权');
      throw fail('TMEET_CLI_ERROR', msg);
    }
    try {
      return JSON.parse(res.stdout.trim() || '{}');
    } catch (_) {
      throw fail('TMEET_CLI_PARSE_ERROR', 'tmeet 返回了无法解析的输出');
    }
  }

  async function listMeetings({ keyword, start, end, ended = false, signal } = {}) {
    const token = readToken();
    if (token) {
      const tools = await ensureMcpTools(token, { signal });
      const digitsKeyword = keyword ? String(keyword).replace(/[\s-]/g, '') : '';
      const isCodeKeyword = Boolean(digitsKeyword && /^\d{6,12}$/.test(digitsKeyword));
      const tool = ended
        ? pickMcpTool([/^get_user_ended_meetings$/i, /ended/i, /history/i, /list.*meeting|meeting.*list|query.*meeting/i], tools)
        : keyword
          ? pickMcpTool([/^search_meetings$/i, /search.*meeting|meeting.*search|query.*meeting|list.*meeting|meeting.*list/i], tools)
          : pickMcpTool([/^get_user_meetings$/i, /^list_meetings$/i, /user.*meeting|list.*meeting|meeting.*list|upcoming|query.*meeting|search.*meeting/i], tools);
      if (tool) {
        const args = mapArgsToSchema(tool, {
          ...(isCodeKeyword
            ? { 'meeting_code|meetingCode|code': digitsKeyword }
            : { 'q|query|keyword|subject|search_key': keyword }),
          'start_time|startTime|from|start': start,
          'end_time|endTime|to|end': end,
          'is_compact|compact': true
        });
        const raw = await callMcpTool({ name: tool.name, arguments: args, signal });
        return { ok: true, backend: 'mcp', tool: tool.name, meetings: extractMeetingsArray(raw), raw };
      }
    }
    const cli = await inspectCli({ force: false, signal });
    if (!cli.cliLoggedIn) {
      throw fail('TMEET_NOT_CONFIGURED', '请先在设置中配置腾讯会议官方令牌或完成 tmeet CLI 登录');
    }
    let args;
    if (ended) {
      args = ['meeting', 'list-ended', '--compact'];
      if (start) args.push('--start', String(start));
      if (end) args.push('--end', String(end));
    } else if (keyword && /^\d{6,12}$/.test(String(keyword).replace(/[\s-]/g, ''))) {
      args = ['meeting', 'search', '--meeting-code', String(keyword).replace(/[\s-]/g, ''), '--compact'];
    } else if (keyword) {
      args = ['meeting', 'search', '--query', String(keyword).trim(), '--compact'];
      if (start) args.push('--start', String(start));
      if (end) args.push('--end', String(end));
    } else {
      args = ['meeting', 'list', '--compact'];
      if (start) args.push('--start', String(start));
      if (end) args.push('--end', String(end));
    }
    const raw = await invokeCliJson(args, { signal });
    return { ok: true, backend: 'tmeet', meetings: extractMeetingsArray(raw), raw };
  }

  async function getMeeting({ meetingId, meetingCode, signal } = {}) {
    if (!meetingId && !meetingCode) throw fail('TMEET_MEETING_ID_REQUIRED', '请提供会议 ID 或会议号');
    const cleanCode = meetingCode ? String(meetingCode).replace(/[\s-]/g, '') : '';
    const token = readToken();
    if (token) {
      const tools = await ensureMcpTools(token, { signal });
      const tool = cleanCode && !meetingId
        ? pickMcpTool([/^get_meeting_by_code$/i, /get.*meeting|meeting.*detail|meeting.*info|query.*meeting|search.*meeting/i], tools)
        : pickMcpTool([/^get_meeting$/i, /get.*meeting|meeting.*detail|meeting.*info|query.*meeting|search.*meeting/i], tools);
      if (tool) {
        const args = mapArgsToSchema(tool, {
          'meeting_id|meetingId|id': meetingId,
          'meeting_code|meetingCode|code': cleanCode,
          'is_compact|compact': true
        });
        const raw = await callMcpTool({ name: tool.name, arguments: args, signal });
        const meetings = extractMeetingsArray(raw);
        return { ok: true, backend: 'mcp', meeting: meetings[0] || normalizeMeetingRecord(raw), raw };
      }
    }
    const cli = await inspectCli({ force: false, signal });
    if (!cli.cliLoggedIn) throw fail('TMEET_NOT_CONFIGURED', '请先配置腾讯会议官方令牌或登录 tmeet CLI');
    const args = ['meeting', 'get', '--compact'];
    if (meetingId) args.push('--meeting-id', String(meetingId));
    else args.push('--meeting-code', cleanCode);
    const raw = await invokeCliJson(args, { signal });
    const meetings = extractMeetingsArray(raw);
    return { ok: true, backend: 'tmeet', meeting: meetings[0] || normalizeMeetingRecord(raw), raw };
  }

  async function createMeeting({ subject, startTime, endTime, signal } = {}) {
    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    if (!cleanSubject || cleanSubject.length > 120) {
      throw fail('TMEET_SUBJECT_INVALID', '会议主题不能为空且不能超过 120 个字符');
    }
    const startMs = Date.parse(String(startTime || ''));
    const endMs = Date.parse(String(endTime || ''));
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw fail('TMEET_TIME_INVALID', '请提供有效的开始与结束时间（结束时间必须晚于开始时间）');
    }

    const token = readToken();
    if (token) {
      const tools = await ensureMcpTools(token, { signal });
      const tool = pickMcpTool([/^schedule_meeting$/i, /create.*meeting|meeting.*create|schedule.*meeting|book.*meeting/i], tools);
      if (tool) {
        const args = mapArgsToSchema(tool, {
          'subject|title|name': cleanSubject,
          'start_time|startTime|start': String(startTime),
          'end_time|endTime|end': String(endTime),
          'time_zone|timezone': 'Asia/Shanghai'
        });
        const raw = await callMcpTool({ name: tool.name, arguments: args, signal });
        const item = extractMeetingsArray(raw)[0] || normalizeMeetingRecord(raw) || {};
        return {
          ok: true,
          backend: 'mcp',
          meetingId: item.meetingId || '',
          meetingCode: item.meetingCode || '',
          subject: item.subject || cleanSubject,
          startTime: item.startTime || String(startTime),
          endTime: item.endTime || String(endTime),
          joinUrl: item.joinUrl || '',
          raw
        };
      }
    }

    const cli = await inspectCli({ force: false, signal });
    if (!cli.cliLoggedIn) throw fail('TMEET_NOT_CONFIGURED', '请先配置腾讯会议官方令牌或登录 tmeet CLI');
    const raw = await invokeCliJson([
      'meeting', 'create',
      '--subject', cleanSubject,
      '--start', String(startTime),
      '--end', String(endTime)
    ], { signal });
    const item = extractMeetingsArray(raw)[0] || normalizeMeetingRecord(raw) || {};
    return {
      ok: true,
      backend: 'tmeet',
      meetingId: item.meetingId || '',
      meetingCode: item.meetingCode || '',
      subject: item.subject || cleanSubject,
      startTime: item.startTime || String(startTime),
      endTime: item.endTime || String(endTime),
      joinUrl: item.joinUrl || '',
      raw
    };
  }

  async function cancelMeeting({ meetingId, signal } = {}) {
    const cleanId = typeof meetingId === 'string' ? meetingId.trim() : '';
    if (!cleanId) throw fail('TMEET_MEETING_ID_REQUIRED', '取消会议需要提供有效的 meetingId');

    const token = readToken();
    if (token) {
      const tools = await ensureMcpTools(token, { signal });
      const tool = pickMcpTool([/^cancel_meeting$/i, /cancel.*meeting|meeting.*cancel|delete.*meeting/i], tools);
      if (tool) {
        const args = mapArgsToSchema(tool, { 'meeting_id|meetingId|id': cleanId });
        const raw = await callMcpTool({ name: tool.name, arguments: args, signal });
        return { ok: true, backend: 'mcp', meetingId: cleanId, raw };
      }
    }

    const cli = await inspectCli({ force: false, signal });
    if (!cli.cliLoggedIn) throw fail('TMEET_NOT_CONFIGURED', '请先配置腾讯会议官方令牌或登录 tmeet CLI');
    const raw = await invokeCliJson(['meeting', 'cancel', '--meeting-id', cleanId], { signal });
    return { ok: true, backend: 'tmeet', meetingId: cleanId, raw };
  }

  async function getSmartMinutes({ meetingId, recordFileId, keyword, signal } = {}) {
    const token = readToken();
    if (token) {
      const tools = await ensureMcpTools(token, { signal });
      const tool = recordFileId && keyword
        ? pickMcpTool([/^record_content$/i, /^search_transcripts$/i, /transcript/i, /smart.*minute|minute|record.*content/i], tools)
        : recordFileId
          ? pickMcpTool([/^record_content$/i, /^get_smart_minutes$/i, /smart.*minute|minute|transcript|record.*content/i], tools)
          : meetingId
            ? pickMcpTool([/^get_minutes$/i, /^get_records_list$/i, /^search_records$/i, /smart.*minute|minute|record.*list|list.*record|record/i], tools)
            : keyword
              ? pickMcpTool([/^search_minutes$/i, /search.*minute|minute.*search|transcript|record/i], tools)
              : pickMcpTool([/^search_records$/i, /^search_minutes$/i, /record.*list|list.*record|smart.*minute|minute|record/i], tools);
      if (tool) {
        const args = mapArgsToSchema(tool, {
          'action': recordFileId ? (keyword ? 'transcript' : 'minutes') : undefined,
          'meeting_id|meetingId': meetingId,
          'record_file_id|recordFileId|file_id': recordFileId,
          'text|q|query|keyword': keyword,
          'is_compact|compact': true
        });
        const raw = await callMcpTool({ name: tool.name, arguments: args, signal });
        return { ok: true, backend: 'mcp', tool: tool.name, data: raw };
      }
    }

    const cli = await inspectCli({ force: false, signal });
    if (!cli.cliLoggedIn) throw fail('TMEET_NOT_CONFIGURED', '请先配置腾讯会议官方令牌或登录 tmeet CLI');

    if (recordFileId) {
      const args = keyword
        ? ['record', 'content', '--action', 'transcript', '--record-file-id', String(recordFileId), '--text', String(keyword)]
        : ['record', 'content', '--action', 'minutes', '--record-file-id', String(recordFileId)];
      if (meetingId) args.push('--meeting-id', String(meetingId));
      const data = await invokeCliJson(args, { signal });
      return { ok: true, backend: 'tmeet', data };
    }
    if (meetingId) {
      const records = await invokeCliJson(['record', 'search', '--meeting-id', String(meetingId), '--compact'], { signal });
      let minutes = null;
      try {
        minutes = await invokeCliJson(['minutes', 'get', '--meeting-id', String(meetingId)], { signal });
      } catch (_) {}
      return { ok: true, backend: 'tmeet', records, minutes };
    }
    if (keyword) {
      const data = await invokeCliJson(['minutes', 'search', '--query', String(keyword).slice(0, 50)], { signal });
      return { ok: true, backend: 'tmeet', data };
    }
    const data = await invokeCliJson(['record', 'search', '--compact'], { signal });
    return { ok: true, backend: 'tmeet', data };
  }

  return Object.assign(events, {
    status,
    saveToken,
    clearToken,
    probe,
    startCliLogin,
    cancelCliLogin,
    listMeetings,
    getMeeting,
    createMeeting,
    cancelMeeting,
    getSmartMinutes,
    callMcpTool
  });
}

module.exports = {
  MCP_ENDPOINT,
  AUTH_GUIDE_URL,
  SKILL_VERSION,
  buildCliEnv,
  sanitizeToken,
  parseSseOrJson,
  parseCliAuthStatus,
  createTencentMeetingConnector
};
