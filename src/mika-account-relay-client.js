'use strict';

// Same-account PhoneBot relay discovery client for Bot Studio.
// Talks to the HumanTeam server's `/api/v1/phone-relay/*` endpoints using the
// signed-in account Authorization header and builds HTTP MCP connections that
// pass the account token via `extraHeaders['x-openbot-account-token']` while
// keeping `Authorization: Bearer <phoneMcpToken>` intact for the phone.
const { mikaError, redactSecret, validateToken } = require('./mika-mcp-client');

function normalizeBaseUrl(rawBaseUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawBaseUrl || '').trim());
  } catch (_) {
    throw mikaError('MIKA_RELAY_INVALID_URL', '中继服务地址格式无效。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw mikaError('MIKA_RELAY_INVALID_URL', '中继服务地址仅支持 http 或 https。');
  }
  if (parsed.username || parsed.password) {
    throw mikaError('MIKA_RELAY_INVALID_URL', '中继服务地址不允许包含内嵌凭据。');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function normalizeAccountAuthHeader(rawHeader) {
  const value = String(rawHeader || '').trim();
  if (!value || /[\r\n\0]/.test(value)) {
    throw mikaError('MIKA_RELAY_AUTH_REQUIRED', '缺少同账号登录鉴权凭据，请先登录账号。');
  }
  return /^Bearer\s+/i.test(value) ? value : `Bearer ${value}`;
}

function validateDeviceId(deviceId) {
  const clean = String(deviceId || '').trim();
  if (!clean || clean.length > 256 || /[\r\n\0/]/.test(clean)) {
    throw mikaError('MIKA_RELAY_INVALID_DEVICE_ID', '无效的手机设备 ID。');
  }
  return clean;
}

function redactAuthHeader(text, authHeader) {
  let out = redactSecret(text, authHeader);
  const bare = String(authHeader || '').replace(/^Bearer\s+/i, '');
  if (bare && bare !== authHeader) out = redactSecret(out, bare);
  return out;
}

function createAccountPhoneRelayClient({
  baseUrl,
  getAccountAuthHeader,
  fetchImpl = fetch,
} = {}) {
  const base = normalizeBaseUrl(baseUrl);
  if (typeof getAccountAuthHeader !== 'function') {
    throw mikaError('MIKA_RELAY_AUTH_REQUIRED', '缺少 getAccountAuthHeader 鉴权回调。');
  }
  if (typeof fetchImpl !== 'function') {
    throw mikaError('MIKA_RELAY_INVALID_CLIENT', '缺少有效的 fetch 实现。');
  }

  async function resolveAuthHeaderAsync() {
    return normalizeAccountAuthHeader(await getAccountAuthHeader());
  }

  async function requestJson(method, routePath, { body, signal } = {}) {
    const authHeader = await resolveAuthHeaderAsync();
    const headers = {
      Authorization: authHeader,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    let res;
    try {
      res = await fetchImpl(`${base}${routePath}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw mikaError('MIKA_ABORTED', '中继服务请求已取消。');
      }
      throw mikaError(
        'MIKA_RELAY_NETWORK_ERROR',
        redactAuthHeader(err?.message || '连接同账号手机中继服务失败。', authHeader),
      );
    }

    const rawText = await res.text();
    let parsed = null;
    if (rawText) {
      try { parsed = JSON.parse(rawText); } catch (_) {}
    }
    if (!res.ok) {
      const code = parsed?.code
        || (res.status === 401 || res.status === 403 ? 'MIKA_RELAY_AUTH_FAILED'
          : res.status === 404 ? 'MIKA_RELAY_NOT_FOUND'
            : 'MIKA_RELAY_HTTP_ERROR');
      const msg = redactAuthHeader(
        parsed?.message || parsed?.error || `中继服务返回异常状态码 HTTP ${res.status}。`,
        authHeader,
      );
      throw mikaError(code, msg, { httpStatus: res.status, data: parsed });
    }
    return parsed ?? { ok: true };
  }

  async function createPairCode({ deviceName, signal } = {}) {
    const payload = {};
    if (typeof deviceName === 'string' && deviceName.trim()) {
      payload.deviceName = deviceName.trim().slice(0, 80);
    }
    return requestJson('POST', '/api/v1/phone-relay/pair-codes', { body: payload, signal });
  }

  async function listDevices({ signal } = {}) {
    return requestJson('GET', '/api/v1/phone-relay/devices', { signal });
  }

  async function unpairDevice(deviceId, { signal } = {}) {
    const cleanId = validateDeviceId(deviceId);
    return requestJson('DELETE', `/api/v1/phone-relay/devices/${encodeURIComponent(cleanId)}`, { signal });
  }

  function buildMcpConnection({ deviceId, phoneMcpToken } = {}) {
    const cleanId = validateDeviceId(deviceId);
    const cleanToken = validateToken(phoneMcpToken);
    const assemble = rawAuth => ({
      transport: 'http',
      url: `${base}/api/v1/phone-relay/devices/${encodeURIComponent(cleanId)}/mcp`,
      token: cleanToken,
      extraHeaders: {
        'x-openbot-account-token': normalizeAccountAuthHeader(rawAuth),
      },
    });
    const authResult = getAccountAuthHeader();
    if (authResult && typeof authResult.then === 'function') {
      return authResult.then(assemble);
    }
    return assemble(authResult);
  }

  return {
    baseUrl: base,
    createPairCode,
    listDevices,
    unpairDevice,
    buildMcpConnection,
  };
}

module.exports = {
  createAccountPhoneRelayClient,
};
