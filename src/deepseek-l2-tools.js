'use strict';

const { isIP } = require('node:net');
const { DEFAULT_API_BASE_URL } = require('./api-defaults');
const { fetchNetwork } = require('./network');
const { DELIVERY_CHANNELS } = require('./dsh-concept-manifest');

const DEEPSEEK_L2_ENDPOINTS = Object.freeze({
  search: '/v1/tools/search',
  fetch: '/v1/tools/fetch',
  ocr: '/v1/tools/ocr',
  asr: '/v1/tools/asr',
  tts: '/v1/tools/tts',
});

const DEEPSEEK_BUILTIN_CHAT_TOOLS = Object.freeze({
  webSearch: Object.freeze({ type: 'deepseek_web_search' }),
  readUrl: Object.freeze({ type: 'deepseek_read_url' }),
});

const SECRET_KEY_RE = /(token|secret|password|apikey|api_key|authorization|credential)/i;
const PRIVATE_HOST_SUFFIX_RE = /\.(local|internal|localhost)$/i;

function makeL2Error(code, message, extra = {}) {
  return Object.assign(new Error(redactSecrets(message)), { code, ...extra });
}

function sanitizeRedactedValue(value, seen = new WeakSet()) {
  if (value == null) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Error) return redactSecrets(value.message);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => sanitizeRedactedValue(item, seen));
  }
  const out = {};
  for (const [key, nested] of Object.entries(value)) {
    out[key] = SECRET_KEY_RE.test(key) ? '[REDACTED]' : sanitizeRedactedValue(nested, seen);
  }
  return out;
}

/**
 * Idempotently mask Bearer tokens, Basic credentials, x-api-key headers, sk- keys,
 * and inline or JSON-quoted key/secret assignments before logging or surfacing errors.
 *
 * @param {unknown} input
 * @returns {string}
 */
function redactSecrets(input) {
  if (input && typeof input === 'object' && !(input instanceof Error)) {
    try {
      return redactSecrets(JSON.stringify(sanitizeRedactedValue(input)));
    } catch (_) {
      return '[REDACTED_OBJECT]';
    }
  }
  let text = input instanceof Error ? input.message : String(input ?? '');
  text = text.replace(/\b(Bearer|Basic)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{4,}/gi, (_, scheme) => `${scheme} [REDACTED]`);
  const replaceAssigned = (raw, q, key, sep, dq, sq, uq, forceColonSpace = false) => {
    if (dq !== undefined) {
      if (dq === '[REDACTED]' || /^(?:Bearer|Basic)\s+\[REDACTED\]/i.test(dq)) return raw;
      return `${q}${key}${q}${sep}"[REDACTED]"`;
    }
    if (sq !== undefined) {
      if (sq === '[REDACTED]' || /^(?:Bearer|Basic)\s+\[REDACTED\]/i.test(sq)) return raw;
      return `${q}${key}${q}${sep}'[REDACTED]'`;
    }
    if (uq === '[REDACTED]') return raw;
    return forceColonSpace && !q ? `${key}: [REDACTED]` : `${q}${key}${q}${sep}[REDACTED]`;
  };
  text = text.replace(
    /(["']?)\b(x-api-key)\b\1\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(?!\[REDACTED(?:_KEY)?\])([^\s,;'"&}\]]+))/gi,
    (raw, q, key, sep, dq, sq, uq) => replaceAssigned(raw, q, key, sep, dq, sq, uq, true),
  );
  text = text.replace(
    /(["'])\b(authorization)\b\1\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/gi,
    (raw, q, key, sep, dq, sq) => replaceAssigned(raw, q, key, sep, dq, sq, undefined, false),
  );
  text = text.replace(
    /(["']?)\b(api_key|apikey|token|secret|password|credential)\b\1\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(?!\[REDACTED(?:_KEY)?\])([^\s,;'"&}\]]+))/gi,
    (raw, q, key, sep, dq, sq, uq) => replaceAssigned(raw, q, key, sep, dq, sq, uq, false),
  );
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]');
  return text;
}

function looksLikeSecretValue(text) {
  if (typeof text !== 'string' || !text) return false;
  if (/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/i.test(text)) return true;
  if (/\bsk-[A-Za-z0-9_-]{8,}\b/.test(text)) return true;
  if (/\bx-api-key\s*[:=]\s*[^\s]+/i.test(text)) return true;
  if (/https?:\/\/[^/\s:@]+:[^/\s:@]+@/i.test(text)) return true;
  return false;
}

/**
 * Verify neither keys nor values in a public bundle/workbench descriptor leak secrets.
 *
 * @param {unknown} value
 * @param {string} [location]
 */
function assertNoSecretLiterals(value, location = 'descriptor') {
  if (value == null) return true;
  if (typeof value === 'string') {
    if (looksLikeSecretValue(value)) {
      throw makeL2Error('DSH_PLUGIN_SCHEMA_PRIVATE', `Secret-like literal rejected at ${location}`);
    }
    return true;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretLiterals(item, `${location}[${index}]`));
    return true;
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key)) {
        throw makeL2Error('DSH_PLUGIN_SCHEMA_PRIVATE', `Private credential field "${key}" rejected at ${location}`);
      }
      assertNoSecretLiterals(nested, `${location}.${key}`);
    }
  }
  return true;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv6Hextets(ip) {
  const zoneIdx = ip.indexOf('%');
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();
  if (!clean) return null;
  let headStr = clean;
  let tailStr = '';
  const dbl = clean.indexOf('::');
  if (dbl !== -1) {
    if (clean.indexOf('::', dbl + 2) !== -1) return null;
    headStr = clean.slice(0, dbl);
    tailStr = clean.slice(dbl + 2);
  }
  const expandSide = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || isIP(tok) !== 4) return null;
        const octets = tok.split('.').map(Number);
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const head = expandSide(headStr);
  const tail = expandSide(tailStr);
  if (!head || !tail) return null;
  if (dbl === -1) return head.length === 8 ? head : null;
  const zeros = 8 - head.length - tail.length;
  if (zeros < 1) return null;
  return [...head, ...Array(zeros).fill(0), ...tail];
}

function isPrivateIpv6(ip) {
  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return true; // fail closed on ambiguous IPv6 literals
  const allZeroPrefix = hextets.slice(0, 6).every(h => h === 0);
  // Unspecified (::) and loopback (::1)
  if (allZeroPrefix && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) return true;
  // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible IPv6 (::/96) — covers hex form ::ffff:7f00:1 & dotted ::ffff:127.0.0.1
  const isV4Mapped = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && (hextets[5] === 0xffff || hextets[5] === 0);
  if (isV4Mapped) {
    const v4 = `${(hextets[6] >> 8) & 0xff}.${hextets[6] & 0xff}.${(hextets[7] >> 8) & 0xff}.${hextets[7] & 0xff}`;
    return isPrivateIpv4(v4);
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && ((hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) || hextets[2] === 0x0001)) {
    return true;
  }
  // 6to4 (2002::/16) carrying embedded IPv4
  if (hextets[0] === 0x2002) {
    const v4 = `${(hextets[1] >> 8) & 0xff}.${hextets[1] & 0xff}.${(hextets[2] >> 8) & 0xff}.${hextets[2] & 0xff}`;
    if (isPrivateIpv4(v4)) return true;
  }
  // Teredo (2001:0000::/32) and Documentation (2001:db8::/32)
  if (hextets[0] === 0x2001 && (hextets[1] === 0x0000 || hextets[1] === 0x0db8)) return true;
  // ULA fc00::/7
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((hextets[0] & 0xffc0) === 0xfe80 || (hextets[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((hextets[0] & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Validate an external fetch URL against embedded credentials, path traversal, and SSRF targets.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {boolean} [options.allowPrivateUrls=false]
 * @returns {string}
 */
function validateExternalTargetUrl(rawUrl, { allowPrivateUrls = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw makeL2Error('DSH_L2_ARGUMENT_INVALID', 'Target URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw makeL2Error('DSH_L2_ARGUMENT_INVALID', 'Invalid target URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeL2Error('DSH_L2_URL_PROTOCOL_FORBIDDEN', `Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw makeL2Error('DSH_L2_URL_CREDENTIAL_FORBIDDEN', 'URL must not contain embedded username or password');
  }
  if (/(^|\/)\.\.(\/|$)/.test(rawUrl)) {
    throw makeL2Error('DSH_L2_PATH_TRAVERSAL', 'Path traversal sequence ".." is forbidden in URL');
  }

  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (!allowPrivateUrls) {
    const ipType = isIP(host);
    const blockedHost = host === 'localhost'
      || PRIVATE_HOST_SUFFIX_RE.test(host)
      || (ipType === 4 && isPrivateIpv4(host))
      || (ipType === 6 && isPrivateIpv6(host));
    if (blockedHost) {
      throw makeL2Error('DSH_L2_SSRF_BLOCKED', `Private or loopback fetch host is blocked: ${host}`);
    }
  }
  return parsed.toString();
}

function normalizeL2BaseUrl(baseUrl, { allowInsecureBaseUrl = false } = {}) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'DeepSeek L2 baseUrl must be a non-empty string');
  }
  if (/(^|\/)\.\.(\/|$)/.test(baseUrl)) {
    throw makeL2Error('DSH_L2_PATH_TRAVERSAL', 'baseUrl must not contain path traversal segments');
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch (_) {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'Invalid DeepSeek L2 baseUrl');
  }
  if (parsed.username || parsed.password) {
    throw makeL2Error('DSH_L2_URL_CREDENTIAL_FORBIDDEN', 'baseUrl must not contain credentials');
  }
  if (parsed.protocol !== 'https:' && !(allowInsecureBaseUrl && parsed.protocol === 'http:')) {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'DeepSeek L2 baseUrl must use https:');
  }
  // Strip trailing `/v1` or `/` because DEEPSEEK_L2_ENDPOINTS already start with `/v1/tools/`.
  const originAndPrefix = parsed.origin + parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  return originAndPrefix;
}

/**
 * Build host-managed chat tool payload without leaking feature toggles into bundle catalog config.
 *
 * @param {object} [options]
 * @returns {Readonly<object[]>}
 */
function buildDeepSeekChatToolsPayload({
  enableWebSearch = false,
  enableReadUrl = false,
  customTools = [],
  hostSettings = null,
} = {}) {
  const webSearchEnabled = hostSettings && typeof hostSettings.enableWebSearch === 'boolean'
    ? hostSettings.enableWebSearch
    : Boolean(enableWebSearch);
  const readUrlEnabled = hostSettings && typeof hostSettings.enableReadUrl === 'boolean'
    ? hostSettings.enableReadUrl
    : Boolean(enableReadUrl);

  const tools = [];
  if (webSearchEnabled) tools.push({ ...DEEPSEEK_BUILTIN_CHAT_TOOLS.webSearch });
  if (readUrlEnabled) tools.push({ ...DEEPSEEK_BUILTIN_CHAT_TOOLS.readUrl });
  if (Array.isArray(customTools)) {
    for (const custom of customTools) {
      if (custom && typeof custom === 'object') {
        assertNoSecretLiterals(custom, 'customTools');
        tools.push(custom);
      }
    }
  }
  return Object.freeze(tools);
}

function mergeAbortSignals(callerSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abortWith = reason => { if (!controller.signal.aborted) controller.abort(reason); };
  callerSignal.addEventListener('abort', () => abortWith(callerSignal.reason), { once: true });
  timeoutSignal.addEventListener('abort', () => abortWith(timeoutSignal.reason), { once: true });
  return controller.signal;
}

/**
 * Create a host-injected DeepSeek L2 Tool API client enforcing SSRF checks, timeouts,
 * bounded payloads, `redirect: 'error'`, and secret redaction.
 *
 * @param {object} options
 * @returns {{ invoke: (kind: string, payload?: object, context?: object) => Promise<object>, listEndpoints: () => object }}
 */
function createDeepSeekL2ToolClient({
  getApiKey,
  baseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = fetchNetwork,
  timeoutMs = 15_000,
  maxResponseBytes = 2 * 1024 * 1024,
  allowPrivateUrls = false,
  allowInsecureBaseUrl = false,
} = {}) {
  if (typeof getApiKey !== 'function') {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'Host getApiKey function is required');
  }
  if (typeof fetchImpl !== 'function') {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'fetchImpl function is required');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'Invalid timeoutMs');
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 64) {
    throw makeL2Error('DSH_L2_CONFIG_INVALID', 'Invalid maxResponseBytes');
  }

  const normalizedRoot = normalizeL2BaseUrl(baseUrl, { allowInsecureBaseUrl });
  if (!allowInsecureBaseUrl && !isDeepSeekOfficialBaseUrl(normalizedRoot)) {
    throw makeL2Error('DSH_L2_UNOFFICIAL_ENDPOINT', 'DeepSeek L2 client refuses non-official base URL unless allowInsecureBaseUrl is set');
  }

  async function invoke(kind, payload = {}, context = {}) {
    if (!Object.hasOwn(DEEPSEEK_L2_ENDPOINTS, kind)) {
      throw makeL2Error('DSH_L2_TOOL_UNSUPPORTED', `Unsupported DeepSeek L2 tool: ${String(kind)}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw makeL2Error('DSH_L2_ARGUMENT_INVALID', 'Tool payload must be a plain object');
    }

    const sanitizedPayload = { ...payload };
    if (kind === 'fetch' || typeof sanitizedPayload.url === 'string') {
      sanitizedPayload.url = validateExternalTargetUrl(sanitizedPayload.url, { allowPrivateUrls });
    }
    if (Array.isArray(sanitizedPayload.urls)) {
      sanitizedPayload.urls = sanitizedPayload.urls.map(u => validateExternalTargetUrl(u, { allowPrivateUrls }));
    }

    const bot = context && context.bot && typeof context.bot === 'object' ? context.bot : null;
    const botId = (typeof context?.botId === 'string' && context.botId.trim())
      || (typeof bot?.id === 'string' && bot.id.trim())
      || null;
    const profileId = (typeof context?.profileId === 'string' && context.profileId.trim()) || null;
    const apiKey = await getApiKey({
      botId,
      ...(bot ? { bot } : {}),
      ...(profileId ? { profileId } : {}),
      tool: kind,
    });
    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      throw makeL2Error('DSH_L2_API_KEY_MISSING', 'Host DeepSeek API key unavailable');
    }

    const url = `${normalizedRoot}${DEEPSEEK_L2_ENDPOINTS[kind]}`;
    const signal = mergeAbortSignals(context.signal, timeoutMs);

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        body: JSON.stringify(sanitizedPayload),
        redirect: 'error',
        credentials: 'omit',
        signal,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw makeL2Error('ABORTED', `DeepSeek L2 tool ${kind} aborted or timed out`);
      }
      throw makeL2Error('DSH_L2_NETWORK_ERROR', error?.message || `DeepSeek L2 tool ${kind} request failed`);
    }

    const contentLengthHeader = response.headers?.get?.('content-length');
    const declaredBytes = contentLengthHeader != null ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
      throw makeL2Error('DSH_L2_RESPONSE_TOO_LARGE', `DeepSeek L2 response exceeds ${maxResponseBytes} bytes`);
    }

    const rawText = await response.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxResponseBytes) {
      throw makeL2Error('DSH_L2_RESPONSE_TOO_LARGE', `DeepSeek L2 response body exceeds ${maxResponseBytes} bytes`);
    }

    if (!response.ok) {
      throw makeL2Error('DSH_L2_UPSTREAM_ERROR', `DeepSeek L2 HTTP ${response.status}: ${rawText}`, {
        status: response.status,
      });
    }

    let parsed;
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch (_) {
      throw makeL2Error('DSH_L2_INVALID_JSON', `DeepSeek L2 tool ${kind} returned malformed JSON`);
    }

    return Object.freeze({
      ok: true,
      tool: kind,
      endpoint: DEEPSEEK_L2_ENDPOINTS[kind],
      data: parsed,
    });
  }

  return Object.freeze({
    invoke,
    listEndpoints: () => DEEPSEEK_L2_ENDPOINTS,
  });
}

/**
 * Build the public, secret-free capability & workbench panel descriptor for `@openbot/dsh-bundle-deepseek-tools`.
 *
 * @returns {Readonly<object>}
 */
function createDeepSeekL2BundleDescriptor() {
  const descriptor = {
    id: '@openbot/dsh-bundle-deepseek-tools',
    version: '1.0.0',
    kind: 'bundle',
    deliveryChannel: DELIVERY_CHANNELS.HOST_INJECTED,
    catalogConfig: {},
    capabilities: [
      'deepseek.l2.search',
      'deepseek.l2.fetch',
      'deepseek.l2.ocr',
      'deepseek.l2.asr',
      'deepseek.l2.tts',
    ],
    panels: [
      {
        id: 'deepseek-l2-accelerator',
        title: 'DeepSeek L2 工具加速器',
        kind: 'tool-panel',
        capabilityId: 'deepseek.l2.search',
        actions: [
          { id: 'run-web-search', title: '联网检索 (Search)', tool: 'l2_search' },
          { id: 'run-url-fetch', title: '网页抓取 (Fetch)', tool: 'l2_fetch' },
          { id: 'run-doc-ocr', title: '文档识图 (OCR)', tool: 'l2_ocr' },
        ],
      },
    ],
  };
  assertNoSecretLiterals(descriptor, 'deepseek-l2-bundle');
  return Object.freeze(descriptor);
}

const DEEPSEEK_L2_TOGGLE_KEYS = Object.freeze([
  'deepseek_web_search',
  'deepseek_read_url',
  'v1_tools_search',
  'v1_tools_fetch',
]);

/**
 * Normalize per-Bot DeepSeek L2 capability switches (secret-free configuration only).
 *
 * @param {object} [raw]
 * @returns {Readonly<{profileId: string|null, enabledTools: Record<string, boolean>, revision: number}>}
 */
function normalizeDeepSeekL2BotSettings(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const enabledInput = input.enabledTools && typeof input.enabledTools === 'object' ? input.enabledTools : {};
  const enabledTools = {};
  for (const key of DEEPSEEK_L2_TOGGLE_KEYS) {
    enabledTools[key] = enabledInput[key] === true || input[key] === true;
  }
  const profileId = typeof input.profileId === 'string' && input.profileId.trim() ? input.profileId.trim() : null;
  const revision = Number.isSafeInteger(input.revision) && input.revision >= 0 ? input.revision : 0;
  const rawRecipients = Array.isArray(input.allowedRecipientBotIds) ? input.allowedRecipientBotIds : [];
  const allowedRecipientBotIds = Object.freeze(
    Array.from(new Set(
      rawRecipients
        .map(item => (typeof item === 'string' ? item.trim() : ''))
        .filter(Boolean),
    )).slice(0, 32),
  );
  const normalized = {
    profileId,
    enabledTools: Object.freeze(enabledTools),
    revision,
    allowedRecipientBotIds,
  };
  assertNoSecretLiterals(normalized, 'deepseek-l2-bot-settings');
  return Object.freeze(normalized);
}

/**
 * Validate whether a configured provider baseUrl belongs to the official DeepSeek API origin.
 *
 * @param {string} baseUrl
 * @returns {boolean}
 */
function isDeepSeekOfficialBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
  try {
    const parsed = new URL(baseUrl);
    return parsed.origin === 'https://api.deepseek.com'
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash
      && ['/', '/v1', '/v1/', '/anthropic', '/anthropic/'].includes(parsed.pathname);
  } catch (_) {
    return false;
  }
}

/**
 * Create a trusted host DeepSeek L2 credential resolver & zero-secret status inspector.
 * Never returns plaintext secrets from `inspectStatus`.
 *
 * @param {object} [deps]
 */
function createHostDeepSeekL2KeyResolver({
  getConfig = null,
  getSecret = null,
  getBot = null,
  env = process.env,
  allowEnvFallback = false,
} = {}) {
  function resolveSecretRecord({ profileId = null, bot = null, botId = null } = {}) {
    const normalizedBotId = (typeof botId === 'string' && botId.trim())
      || (typeof bot?.id === 'string' && bot.id.trim())
      || null;
    const resolvedBot = (bot && typeof bot === 'object')
      ? bot
      : (normalizedBotId && typeof getBot === 'function' ? getBot(normalizedBotId) || null : null);
    const candidateProfileId = (typeof profileId === 'string' && profileId.trim())
      || (typeof resolvedBot?.deepseekL2?.profileId === 'string' && resolvedBot.deepseekL2.profileId.trim())
      || (typeof resolvedBot?.providerId === 'string' && resolvedBot.providerId.trim())
      || null;

    if (typeof getSecret === 'function') {
      const provided = getSecret({ profileId: candidateProfileId, bot: resolvedBot, botId: normalizedBotId });
      if (typeof provided === 'string' && provided.trim()) {
        return { key: provided.trim(), source: 'host-secret-store', profileId: candidateProfileId, officialEndpointVerified: true };
      }
    }

    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    if (cfg && typeof cfg.effective === 'function') {
      const tryIds = [];
      if (candidateProfileId) tryIds.push(candidateProfileId);
      if (typeof cfg.list === 'function') {
        try {
          for (const profile of (cfg.list().profiles || [])) {
            if (profile?.id && !tryIds.includes(profile.id) && isDeepSeekOfficialBaseUrl(profile.baseUrl)) {
              tryIds.push(profile.id);
            }
          }
        } catch (_) {}
      }
      for (const id of tryIds) {
        try {
          const api = cfg.effective(id);
          if (api && typeof api.apiKey === 'string' && api.apiKey.trim() && isDeepSeekOfficialBaseUrl(api.baseUrl)) {
            return {
              key: api.apiKey.trim(),
              source: api.source === 'profile' ? 'profile' : 'config',
              profileId: id,
              officialEndpointVerified: true,
            };
          }
        } catch (_) {}
      }
    }

    if (allowEnvFallback && env && typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim()) {
      return { key: env.DEEPSEEK_API_KEY.trim(), source: 'env', profileId: candidateProfileId, officialEndpointVerified: true };
    }

    return { key: null, source: 'unconfigured', profileId: candidateProfileId, officialEndpointVerified: false };
  }

  return Object.freeze({
    resolveKey: (ctx = {}) => resolveSecretRecord(ctx).key,
    inspectStatus: (ctx = {}) => {
      const rec = resolveSecretRecord(ctx);
      const status = {
        configured: Boolean(rec.key),
        source: rec.source,
        profileId: rec.profileId || null,
        officialEndpointVerified: rec.officialEndpointVerified === true,
        maskedPreview: null,
      };
      assertNoSecretLiterals(status, 'deepseek-l2-status');
      return Object.freeze(status);
    },
  });
}

module.exports = {
  DEEPSEEK_L2_ENDPOINTS,
  DEEPSEEK_BUILTIN_CHAT_TOOLS,
  DEEPSEEK_L2_TOGGLE_KEYS,
  redactSecrets,
  assertNoSecretLiterals,
  validateExternalTargetUrl,
  isDeepSeekOfficialBaseUrl,
  normalizeDeepSeekL2BotSettings,
  createHostDeepSeekL2KeyResolver,
  buildDeepSeekChatToolsPayload,
  createDeepSeekL2ToolClient,
  createDeepSeekL2BundleDescriptor,
};
