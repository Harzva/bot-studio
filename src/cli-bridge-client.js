'use strict';

// Shared client for the owner CLI bridge: one place that knows how to find
// the running bridge (endpoint.json + token file) and speak its JSON API.
// Used by bin/openbot, the stdio MCP server (bin/openbot-mcp) and the SDK.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_HOME = () => process.env.OPENBOT_USER_DATA ||
  path.join(os.homedir(), 'Library', 'Application Support', 'openbot');

class BridgeUnavailableError extends Error {
  constructor(message) { super(message); this.code = 'BRIDGE_UNAVAILABLE'; }
}
class BridgeAuthError extends Error {
  constructor(message) { super(message); this.code = 'UNAUTHENTICATED'; }
}
class BridgeApiError extends Error {
  constructor(code, message, httpStatus) { super(message); this.code = code; this.httpStatus = httpStatus; }
}

function resolveClient(options = {}) {
  const home = path.resolve(options.home || process.env.OPENBOT_USER_DATA || DEFAULT_HOME());
  const endpointFile = path.join(home, 'cli-bridge', 'endpoint.json');
  const tokenFile = path.join(home, 'cli-bridge', 'token');
  const rawDelegationToken = options.delegationToken ?? process.env.OPENBOT_DELEGATION_TOKEN;
  const delegationToken = typeof rawDelegationToken === 'string' && rawDelegationToken.trim() ? rawDelegationToken.trim() : '';
  if (options.baseUrl && options.token) {
    return clientFor(options.baseUrl, options.token, { direct: true, delegationToken });
  }
  if (!fs.existsSync(endpointFile) || !fs.existsSync(tokenFile)) {
    throw new BridgeUnavailableError('桌面端没有正在运行的 CLI 桥（先启动 Bot Studio 桌面应用）。');
  }
  let endpoint;
  try { endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8')); }
  catch { throw new BridgeUnavailableError('CLI 桥端点文件无效，请重启桌面应用。'); }
  if (!endpoint || endpoint.version !== 1 || !Number.isInteger(endpoint.port)) {
    throw new BridgeUnavailableError('CLI 桥端点无效。');
  }
  let token;
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); }
  catch { throw new BridgeUnavailableError('CLI token 不可读。'); }
  return clientFor(`http://127.0.0.1:${endpoint.port}`, token, { home, delegationToken });
}

function clientFor(baseUrl, token, meta = {}) {
  const call = async (method, route, body, { timeoutMs = 10000, headers: extraHeaders } = {}) => {
    const headers = {};
    if (extraHeaders && typeof extraHeaders === 'object' && !Array.isArray(extraHeaders)) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (typeof v === 'string' && v.length > 0 && !['authorization', 'content-type'].includes(k.toLowerCase())) {
          headers[k] = v;
        }
      }
    }
    if (meta.delegationToken && !Object.keys(headers).some(k => k.toLowerCase() === 'x-openbot-delegation-token')) {
      headers['X-OpenBot-Delegation-Token'] = meta.delegationToken;
    }
    headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetch(`${baseUrl}${route}`, { method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new BridgeUnavailableError(`桌面端不可达：${error?.cause?.code ?? error?.name ?? '未知网络错误'}。`);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (response.status === 401) throw new BridgeAuthError('CLI token 不匹配。');
    if (!response.ok) {
      throw new BridgeApiError(payload?.code || `HTTP_${response.status}`, payload?.message || '请求失败', response.status);
    }
    return payload;
  };
  return { call, baseUrl, home: meta.home ?? null, direct: Boolean(meta.direct) };
}

module.exports = { resolveClient, BridgeUnavailableError, BridgeAuthError, BridgeApiError };
