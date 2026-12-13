'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { readJson, writeJson } = require('./persistence');

const FRESH_TTL_MS = 90 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const CLI_TIMEOUT_MS = 20000;
const MAX_LOCAL_FILE_BYTES = 1024 * 1024;
const META_FILE_NAME = 'native-subscription-meta.json';
const TRACKED_PROVIDERS = new Set(['agent:kimi', 'agent:agy', 'agent:codex']);
const ALLOWED_KIMI_HOSTS = new Set(['api.kimi.com', 'api.kimi.ai']);
const DEFAULT_KIMI_USAGE_URL = 'https://api.kimi.com/coding/v1/usages';
const DEFAULT_KIMI_ME_URL = 'https://api.kimi.com/coding/v1/me';
const KIMI_OAUTH_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';
const ALLOWED_KIMI_OAUTH_HOSTS = new Set(['auth.kimi.com', 'auth.kimi.ai']);
const DEFAULT_KIMI_OAUTH_HOST = 'https://auth.kimi.com';
const KIMI_REFRESH_BUFFER_SEC = 60;
const KIMI_LOCK_STALE_MS = 5000;

const fail = (code, message) => Object.assign(new Error(message), { code });

function clampPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 100) / 100;
}

function validIso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ts = Date.parse(value.trim());
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

function scrubMessage(text, extraSecrets = []) {
  let out = String(text || '');
  for (const secret of extraSecrets) {
    const s = String(secret || '');
    if (s.length >= 4) out = out.split(s).join('***');
  }
  return out
    .replace(/\b(sk|obs|obi|ghp|gho|xai|ms)-[A-Za-z0-9._-]{6,}/g, '$1-***')
    .replace(/\b(AIza)[A-Za-z0-9_-]{10,}/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{6,}/gi, '$1***')
    .replace(/([a-zA-Z0-9._%+-]*?(?:token|secret|password|api_?key)[=:]\s*)([^\s"']+)/gi, '$1***')
    .trim();
}

function readSafeRegularFile(filePath, maxBytes = MAX_LOCAL_FILE_BYTES) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return null;
  }
}

function readSafeJsonFile(filePath, maxBytes = MAX_LOCAL_FILE_BYTES) {
  const text = readSafeRegularFile(filePath, maxBytes);
  if (text == null) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function unquoteTomlString(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseTomlStringArray(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  const re = /"([^"\r\n]*)"|'([^'\r\n]*)'|([^,\s]+)/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (val) items.push(val);
  }
  return items;
}

function stripTomlInlineComment(valuePart) {
  let inDouble = false;
  let inSingle = false;
  let inBracket = 0;
  for (let i = 0; i < valuePart.length; i++) {
    const ch = valuePart[i];
    if (ch === '"' && !inSingle && valuePart[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (!inDouble && !inSingle) {
      if (ch === '[') inBracket++;
      else if (ch === ']') inBracket = Math.max(0, inBracket - 1);
      else if (ch === '#' && inBracket === 0) return valuePart.slice(0, i).trim();
    }
  }
  return valuePart.trim();
}

/**
 * Parse Kimi Code `config.toml` without ever returning secret `api_key` values.
 */
function parseKimiConfig(tomlText) {
  const raw = String(tomlText || '');
  let defaultModel = '';
  const providers = {};
  const modelsMap = new Map();
  let sectionKind = 'root';
  let sectionId = '';
  let sectionSub = '';

  const sectionRe = /^\[(providers|models)\.(?:"([^"\r\n]+)"|([A-Za-z0-9_.:/-]+))(?:\.(oauth))?\]$/;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const m = sectionRe.exec(line);
      if (m) {
        sectionKind = m[1];
        sectionId = (m[2] || m[3] || '').trim();
        sectionSub = m[4] || '';
        if (sectionKind === 'providers' && sectionId && !providers[sectionId]) {
          providers[sectionId] = { id: sectionId, type: '', baseUrl: '', oauthHost: '', hasOauth: false };
        }
        if (sectionKind === 'providers' && sectionSub === 'oauth' && providers[sectionId]) {
          providers[sectionId].hasOauth = true;
        }
        if (sectionKind === 'models' && sectionId && !modelsMap.has(sectionId)) {
          modelsMap.set(sectionId, {
            id: sectionId,
            provider: '',
            model: '',
            displayName: '',
            supportEfforts: [],
            defaultEffort: null,
            isNativeSubscription: sectionId.startsWith('kimi-code/'),
            costHint: null
          });
        }
      } else {
        sectionKind = 'other';
        sectionId = '';
        sectionSub = '';
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = stripTomlInlineComment(line.slice(eqIdx + 1));

    if (sectionKind === 'root' && key === 'default_model') {
      defaultModel = unquoteTomlString(val);
      continue;
    }

    if (sectionKind === 'providers' && sectionId && sectionSub === 'oauth' && key === 'oauth_host') {
      providers[sectionId].oauthHost = unquoteTomlString(val);
      continue;
    }

    if (sectionKind === 'providers' && sectionId && !sectionSub) {
      if (key === 'api_key') continue; // Never retain secret keys
      if (key === 'type') providers[sectionId].type = unquoteTomlString(val);
      else if (key === 'base_url') providers[sectionId].baseUrl = unquoteTomlString(val);
      continue;
    }

    if (sectionKind === 'models' && sectionId && modelsMap.has(sectionId)) {
      const entry = modelsMap.get(sectionId);
      if (key === 'provider') {
        entry.provider = unquoteTomlString(val);
        entry.isNativeSubscription = entry.provider === 'managed:kimi-code' || sectionId.startsWith('kimi-code/');
      } else if (key === 'model') {
        entry.model = unquoteTomlString(val);
      } else if (key === 'display_name') {
        entry.displayName = unquoteTomlString(val);
        const hintMatch = /\b(\d+x\s+Usage\s+Cost)\b/i.exec(entry.displayName);
        if (hintMatch) entry.costHint = hintMatch[1];
      } else if (key === 'support_efforts') {
        entry.supportEfforts = parseTomlStringArray(val);
      } else if (key === 'default_effort') {
        entry.defaultEffort = unquoteTomlString(val) || null;
      }
    }
  }

  const models = [...modelsMap.values()];
  return {
    defaultModel,
    hasManagedProvider: Boolean(providers['managed:kimi-code']),
    providers,
    models
  };
}

function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(String(host || '').toLowerCase());
}

function resolveKimiEndpointUrl(baseUrl, suffix, fallbackUrl) {
  const candidate = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : '';
  if (!candidate) return fallbackUrl;
  try {
    const u = new URL(candidate);
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && ALLOWED_KIMI_HOSTS.has(host)) {
      return candidate.replace(/\/+$/, '') + suffix;
    }
    if ((u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(host)) {
      return candidate.replace(/\/+$/, '') + suffix;
    }
  } catch (_) {}
  return fallbackUrl;
}

function resolveKimiUsageUrl(baseUrl) {
  return resolveKimiEndpointUrl(baseUrl, '/usages', DEFAULT_KIMI_USAGE_URL);
}

function resolveKimiMeUrl(baseUrl) {
  return resolveKimiEndpointUrl(baseUrl, '/me', DEFAULT_KIMI_ME_URL);
}

function resolveKimiOAuthHost(kimiDir, managedProvider) {
  const explicit = typeof managedProvider?.oauthHost === 'string' ? managedProvider.oauthHost.trim() : '';
  if (explicit) {
    try {
      const u = new URL(explicit);
      const host = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && ALLOWED_KIMI_OAUTH_HOSTS.has(host)) return u.origin;
      if ((u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(host)) return u.origin;
    } catch (_) {}
  }

  const base = typeof managedProvider?.baseUrl === 'string' ? managedProvider.baseUrl.trim() : '';
  if (base) {
    try {
      const u = new URL(base);
      const host = u.hostname.toLowerCase();
      if ((u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(host)) return u.origin;
      if (host === 'api.kimi.ai') return 'https://auth.kimi.ai';
      if (host === 'api.kimi.com') return 'https://auth.kimi.com';
    } catch (_) {}
  }

  const regionText = readSafeRegularFile(path.join(kimiDir, 'region'), 1024);
  if (regionText && regionText.trim() === 'global') {
    return 'https://auth.kimi.ai';
  }
  return DEFAULT_KIMI_OAUTH_HOST;
}

function asciiHeaderValue(value, fallback = 'unknown') {
  const clean = String(value || '').replace(/[^\u0020-\u007E]/g, '').trim();
  return clean || fallback;
}

function readKimiDeviceHeaders(kimiDir) {
  const headers = {
    'X-Msh-Platform': 'kimi_cli',
    'X-Msh-Version': '2.8.1',
    'X-Msh-Device-Name': asciiHeaderValue(os.hostname()),
    'X-Msh-Device-Model': asciiHeaderValue(`${os.type()} ${os.release()} ${os.arch()}`),
    'X-Msh-Os-Version': asciiHeaderValue(os.release())
  };
  const deviceIdText = readSafeRegularFile(path.join(kimiDir, 'device_id'), 1024);
  const deviceId = deviceIdText ? asciiHeaderValue(deviceIdText, '') : '';
  if (deviceId) {
    headers['X-Msh-Device-Id'] = deviceId;
  }
  return headers;
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireKimiRefreshLock(kimiDir, nowFn) {
  if (process.platform === 'win32') return async () => {};
  const oauthDir = path.join(kimiDir, 'oauth');
  fs.mkdirSync(oauthDir, { recursive: true, mode: 0o700 });
  const oauthStat = fs.lstatSync(oauthDir);
  if (oauthStat.isSymbolicLink() || !oauthStat.isDirectory()) {
    throw new Error('拒绝在非普通目录的 oauth 路径下加锁');
  }
  const lockDir = path.join(oauthDir, 'kimi-code.lock');
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      fs.mkdirSync(lockDir);
      return () => {
        try {
          fs.rmdirSync(lockDir);
        } catch (_) {}
      };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.lstatSync(lockDir);
          if (st.mtimeMs < nowFn() - KIMI_LOCK_STALE_MS) {
            try {
              fs.rmdirSync(lockDir);
            } catch (_) {}
            continue;
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') continue;
        }
        await sleepMs(200);
        continue;
      }
      throw Object.assign(err || new Error('获取 Kimi OAuth 刷新锁失败'), { retryable: true });
    }
  }
  throw Object.assign(new Error('等待 Kimi OAuth 刷新锁超时'), { retryable: true });
}

function atomicWriteKimiCredentials(credPath, wire) {
  if (!wire || typeof wire !== 'object' || typeof wire.access_token !== 'string' || !wire.access_token.trim()) {
    return;
  }
  try {
    const existingStat = fs.lstatSync(credPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) return;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return;
  }

  const credDir = path.dirname(credPath);
  fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${credPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const data = Buffer.from(`${JSON.stringify(wire, null, 2)}\n`, 'utf8');
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      offset += fs.writeSync(fd, data, offset, data.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, credPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

function shouldRefreshKimiCreds(creds, nowSec) {
  if (!creds || typeof creds !== 'object') return false;
  const hasAt = typeof creds.access_token === 'string' && Boolean(creds.access_token.trim());
  const hasRt = typeof creds.refresh_token === 'string' && Boolean(creds.refresh_token.trim());
  if (!hasRt) return false;
  if (!hasAt) return true;
  const exp = Number(creds.expires_at);
  if (!Number.isFinite(exp) || exp <= 0) return false;
  return exp - nowSec < KIMI_REFRESH_BUFFER_SEC;
}

function durationToMinutes(duration, timeUnit) {
  const num = Number(duration);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = String(timeUnit || '').toUpperCase();
  if (unit.includes('DAY')) return Math.round(num * 1440);
  if (unit.includes('HOUR')) return Math.round(num * 60);
  return Math.round(num);
}

/**
 * Normalize Kimi Code `/coding/v1/usages` payload into unified bucket objects.
 */
function normalizeKimiUsagePayload(payload, observedAt = new Date().toISOString()) {
  const obsIso = validIso(observedAt) || new Date().toISOString();
  const obsMs = Date.parse(obsIso);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const buckets = [];
  const usages = payload.usages && typeof payload.usages === 'object' ? payload.usages : null;
  if (usages) {
    if (usages.limit_5h && typeof usages.limit_5h === 'object' && typeof usages.limit_5h.used_ratio === 'number') {
      const rem = clampPercent((1 - usages.limit_5h.used_ratio) * 100);
      if (rem !== null) {
        buckets.push({
          id: 'kimi:5h',
          label: '5 小时',
          groupLabel: null,
          windowMinutes: 300,
          remainingPercent: rem,
          resetAt: validIso(usages.limit_5h.reset_time),
          disabled: false
        });
      }
    }
    if (usages.limit_7d && typeof usages.limit_7d === 'object' && typeof usages.limit_7d.used_ratio === 'number') {
      const rem = clampPercent((1 - usages.limit_7d.used_ratio) * 100);
      if (rem !== null) {
        buckets.push({
          id: 'kimi:7d',
          label: '7 天',
          groupLabel: null,
          windowMinutes: 10080,
          remainingPercent: rem,
          resetAt: validIso(usages.limit_7d.reset_time),
          disabled: false
        });
      }
    }
    if (usages.limit_month_total && typeof usages.limit_month_total === 'object' && typeof usages.limit_month_total.used_ratio === 'number') {
      const rem = clampPercent((1 - usages.limit_month_total.used_ratio) * 100);
      if (rem !== null) {
        buckets.push({
          id: 'kimi:month-total',
          label: '月度总额度',
          groupLabel: null,
          windowMinutes: null,
          remainingPercent: rem,
          resetAt: validIso(usages.limit_month_total.reset_time),
          disabled: false
        });
      }
    }
    if (usages.limit_month_code && typeof usages.limit_month_code === 'object' && typeof usages.limit_month_code.used_ratio === 'number') {
      const rem = clampPercent((1 - usages.limit_month_code.used_ratio) * 100);
      if (rem !== null) {
        buckets.push({
          id: 'kimi:month-code',
          label: '月度 Code 额度',
          groupLabel: null,
          windowMinutes: null,
          remainingPercent: rem,
          resetAt: validIso(usages.limit_month_code.reset_time),
          disabled: false
        });
      }
    }
  }

  if (!buckets.length && Array.isArray(payload.limits)) {
    for (let i = 0; i < payload.limits.length; i++) {
      const item = payload.limits[i];
      const detail = item?.detail;
      if (!detail || typeof detail !== 'object') continue;
      const limit = Number(detail.limit);
      const remaining = Number(detail.remaining);
      const remPct = Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)
        ? clampPercent((remaining / limit) * 100)
        : null;
      if (remPct === null) continue;
      const mins = durationToMinutes(item.window?.duration, item.window?.timeUnit);
      buckets.push({
        id: mins === 300 ? 'kimi:5h' : mins === 10080 ? 'kimi:7d' : `kimi:limit-${i}`,
        label: mins === 300 ? '5 小时' : mins === 10080 ? '7 天' : (mins ? `${mins} 分钟` : '限额'),
        groupLabel: null,
        windowMinutes: mins,
        remainingPercent: remPct,
        resetAt: validIso(detail.resetTime),
        disabled: false
      });
    }
  }

  if (!buckets.length && payload.usage && typeof payload.usage === 'object') {
    const limit = Number(payload.usage.limit);
    const remaining = Number(payload.usage.remaining);
    const remPct = Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)
      ? clampPercent((remaining / limit) * 100)
      : null;
    if (remPct !== null) {
      buckets.push({
        id: 'kimi:cycle',
        label: '周期额度',
        groupLabel: null,
        windowMinutes: 10080,
        remainingPercent: remPct,
        resetAt: validIso(payload.usage.resetTime),
        disabled: false
      });
    }
  }

  if (!buckets.length) return null;
  return {
    observedAt: obsIso,
    freshUntil: obsMs + FRESH_TTL_MS,
    restricted: buckets.some(b => b.remainingPercent <= 0),
    buckets
  };
}

function agyWindowMinutes(windowStr) {
  switch (String(windowStr || '').toLowerCase()) {
    case '5h': return 300;
    case 'daily': return 1440;
    case 'weekly': return 10080;
    default: return null;
  }
}

/**
 * Normalize `agy -p /usage --output-format json` payload into unified bucket objects.
 */
function normalizeAgyUsagePayload(rawJson, observedAt = new Date().toISOString()) {
  const obsIso = validIso(observedAt) || new Date().toISOString();
  const obsMs = Date.parse(obsIso);
  if (!rawJson || typeof rawJson !== 'object' || rawJson.status !== 'SUCCESS' ||
      rawJson.num_turns !== 0 || rawJson.command?.name !== 'usage') {
    return null;
  }
  const groups = Array.isArray(rawJson.command?.data?.groups) ? rawJson.command.data.groups : [];
  const buckets = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (!group || typeof group !== 'object') continue;
    const rawTitle = typeof group.name === 'string' && group.name.trim() ? group.name.trim() : null;
    const groupLabel = rawTitle === 'Gemini Models'
      ? 'Gemini 模型'
      : rawTitle === 'Claude and GPT models'
        ? 'Claude / GPT 模型'
        : rawTitle;
    const items = Array.isArray(group.buckets) ? group.buckets : [];
    for (let bi = 0; bi < items.length; bi++) {
      const b = items[bi];
      if (!b || typeof b !== 'object') continue;
      const remPct = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
        ? clampPercent(b.remaining_fraction * 100)
        : null;
      if (remPct === null && b.disabled !== true) continue;
      const mins = agyWindowMinutes(b.window);
      buckets.push({
        id: String(b.id || `agy-${gi}-${bi}`),
        label: String(b.name || b.window || '额度'),
        groupLabel,
        windowMinutes: mins,
        remainingPercent: remPct === null ? 0 : remPct,
        resetAt: validIso(b.reset_time),
        disabled: b.disabled === true
      });
    }
  }
  if (!buckets.length) return null;
  return {
    observedAt: obsIso,
    freshUntil: obsMs + FRESH_TTL_MS,
    restricted: buckets.some(b => !b.disabled && b.remainingPercent <= 0),
    buckets
  };
}

function normalizeScopeKey(scopeKey) {
  if (scopeKey === undefined || scopeKey === null || scopeKey === '') return 'default';
  const clean = String(scopeKey).trim();
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(clean) || ['__proto__', 'constructor', 'prototype'].includes(clean)) {
    throw fail('SUBSCRIPTION_META_INVALID', '订阅作用域标识无效');
  }
  return clean;
}

function normalizeMetaExpiresAt(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw fail('SUBSCRIPTION_META_INVALID', '到期时间格式无效');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ts = Date.parse(trimmed + 'T23:59:59.000Z');
    if (!Number.isFinite(ts)) throw fail('SUBSCRIPTION_META_INVALID', '到期日期无效');
    return new Date(ts).toISOString();
  }
  const iso = validIso(trimmed);
  if (!iso) throw fail('SUBSCRIPTION_META_INVALID', '到期时间格式无效');
  return iso;
}

function normalizeMetaTag(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw fail('SUBSCRIPTION_META_INVALID', '订阅标签格式无效');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 64 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw fail('SUBSCRIPTION_META_INVALID', '订阅标签长度或字符无效');
  }
  return trimmed;
}

function pickSummaryMetrics(subscriptionQuota) {
  const buckets = Array.isArray(subscriptionQuota?.buckets) ? subscriptionQuota.buckets.filter(b => !b.disabled) : [];
  if (!buckets.length) return { remainingPercent: null, resetAt: null };
  let minBucket = buckets[0];
  for (const b of buckets) {
    if (typeof b.remainingPercent === 'number' &&
        (typeof minBucket.remainingPercent !== 'number' || b.remainingPercent < minBucket.remainingPercent)) {
      minBucket = b;
    }
  }
  return {
    remainingPercent: typeof minBucket.remainingPercent === 'number' ? minBucket.remainingPercent : null,
    resetAt: minBucket.resetAt || null
  };
}

function createNativeAgentQuotaService({
  userDataDir = '',
  codexBotHomes = () => null,
  fetchImpl = globalThis.fetch,
  execFileImpl = null,
  env = process.env,
  now = () => Date.now()
} = {}) {
  const cache = new Map();
  const inflight = new Map();
  const kimiProfileCache = new Map();

  function resolveEnv() {
    return env || process.env;
  }

  function resolveCliHome() {
    const current = resolveEnv();
    return current.OPENBOT_CLI_HOME || current.HOME || os.homedir();
  }

  function resolveKimiDir() {
    const current = resolveEnv();
    if (current.KIMI_CODE_HOME && path.isAbsolute(current.KIMI_CODE_HOME)) {
      return current.KIMI_CODE_HOME;
    }
    return path.join(resolveCliHome(), '.kimi-code');
  }

  function resolveAgyBin() {
    const current = resolveEnv();
    if (current.OPENBOT_AGY_BIN) return current.OPENBOT_AGY_BIN;
    const localDefault = path.join(resolveCliHome(), '.local', 'bin', 'agy');
    if (fs.existsSync(localDefault)) return localDefault;
    return 'agy';
  }

  function metaFilePath() {
    if (!userDataDir) return '';
    return path.join(userDataDir, META_FILE_NAME);
  }

  function readMetaStore() {
    const file = metaFilePath();
    if (!file) return { version: 1, entries: {} };
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return { version: 1, entries: {} };
    } catch (_) {
      return { version: 1, entries: {} };
    }
    const { value } = readJson(
      file,
      { version: 1, entries: {} },
      v => v && v.version === 1 && v.entries && typeof v.entries === 'object' && !Array.isArray(v.entries)
    );
    return value;
  }

  function getSubscriptionMeta(providerId, scopeKey = 'default') {
    if (!TRACKED_PROVIDERS.has(providerId)) return null;
    const key = `${providerId}::${normalizeScopeKey(scopeKey)}`;
    const store = readMetaStore();
    const entry = store.entries[key];
    if (!entry || typeof entry !== 'object') return null;
    return {
      providerId,
      scopeKey: normalizeScopeKey(scopeKey),
      expiresAt: validIso(entry.expiresAt),
      subscriptionTag: typeof entry.subscriptionTag === 'string' && entry.subscriptionTag ? entry.subscriptionTag : null,
      updatedAt: validIso(entry.updatedAt)
    };
  }

  function setSubscriptionMeta({ providerId, executorId, scopeKey = 'default', expiresAt, subscriptionTag } = {}) {
    const pid = providerId || executorId;
    if (!TRACKED_PROVIDERS.has(pid)) {
      throw fail('SUBSCRIPTION_META_INVALID', '不支持设置此执行器的订阅信息');
    }
    const cleanScope = normalizeScopeKey(scopeKey);
    const store = readMetaStore();
    const key = `${pid}::${cleanScope}`;
    const existing = store.entries[key] && typeof store.entries[key] === 'object' ? store.entries[key] : {};
    const nextExpiresAt = expiresAt !== undefined ? normalizeMetaExpiresAt(expiresAt) : validIso(existing.expiresAt);
    const nextTag = subscriptionTag !== undefined
      ? normalizeMetaTag(subscriptionTag)
      : (typeof existing.subscriptionTag === 'string' ? existing.subscriptionTag : null);

    if (!nextExpiresAt && !nextTag) {
      delete store.entries[key];
    } else {
      store.entries[key] = {
        providerId: pid,
        scopeKey: cleanScope,
        ...(nextExpiresAt ? { expiresAt: nextExpiresAt } : {}),
        ...(nextTag ? { subscriptionTag: nextTag } : {}),
        updatedAt: new Date(now()).toISOString()
      };
    }

    const file = metaFilePath();
    if (file) writeJson(file, store);

    const saved = getSubscriptionMeta(pid, cleanScope);
    for (const [ckey, cval] of cache.entries()) {
      if (ckey.startsWith(`${pid}::${cleanScope}::`) && cval?.account) {
        cval.account = applyMetaToAccount(cval.account, pid, cleanScope);
      }
    }
    return saved;
  }

  function applyMetaToAccount(account, providerId, scopeKey = 'default') {
    if (!account || typeof account !== 'object') return account;
    const meta = getSubscriptionMeta(providerId, scopeKey);
    const next = { ...account };
    if (!next.expiresAt && meta?.expiresAt) {
      next.expiresAt = meta.expiresAt;
      next.expiresAtSource = 'manual';
    } else if (!next.expiresAt) {
      next.expiresAt = null;
      next.expiresAtSource = null;
    }
    if (meta?.subscriptionTag) {
      next.subscriptionTag = meta.subscriptionTag;
    }
    return next;
  }

  function readKimiStaticState(requestedModel = '') {
    const kimiDir = resolveKimiDir();
    const configText = readSafeRegularFile(path.join(kimiDir, 'config.toml'), 2 * MAX_LOCAL_FILE_BYTES);
    const parsed = configText ? parseKimiConfig(configText) : {
      defaultModel: '',
      hasManagedProvider: false,
      providers: {},
      models: []
    };
    const creds = readSafeJsonFile(path.join(kimiDir, 'credentials', 'kimi-code.json'));
    const hasAccessToken = Boolean(creds && typeof creds.access_token === 'string' && creds.access_token.trim());
    const hasRefreshToken = Boolean(creds && typeof creds.refresh_token === 'string' && creds.refresh_token.trim());
    const hasCredentials = hasAccessToken || hasRefreshToken;
    const cachedProfile = kimiProfileCache.get(kimiDir) || null;
    const cachedUserLevelName = cachedProfile?.userLevelName || null;
    const targetModel = typeof requestedModel === 'string' && requestedModel.trim()
      ? requestedModel.trim()
      : parsed.defaultModel;
    const matchedModel = targetModel ? parsed.models.find(m => m.id === targetModel) : null;
    let modelSource = 'unknown';
    let subscriptionTag = cachedUserLevelName ? `Kimi Code · ${cachedUserLevelName}` : 'Kimi Code 订阅';
    let providerName = 'managed:kimi-code';
    if (matchedModel) {
      if (matchedModel.isNativeSubscription) {
        modelSource = parsed.hasManagedProvider || hasCredentials ? 'native-subscription' : 'unknown';
        subscriptionTag = cachedUserLevelName ? `Kimi Code · ${cachedUserLevelName}` : 'Kimi Code 订阅';
      } else {
        modelSource = 'custom-provider';
        providerName = matchedModel.provider || 'custom';
        subscriptionTag = `自定义 Provider · ${providerName}`;
      }
    } else if (!targetModel || targetModel.startsWith('kimi-code/')) {
      modelSource = parsed.hasManagedProvider || hasCredentials ? 'native-subscription' : 'unknown';
    } else {
      modelSource = 'custom-provider';
      providerName = targetModel.includes('/') ? targetModel.split('/')[0] : 'custom';
      subscriptionTag = `自定义 Provider · ${providerName}`;
    }

    const managedProvider = parsed.providers['managed:kimi-code'];
    const usageUrl = resolveKimiUsageUrl(managedProvider?.baseUrl);
    const meUrl = resolveKimiMeUrl(managedProvider?.baseUrl);
    const oauthHost = resolveKimiOAuthHost(kimiDir, managedProvider);
    return {
      kimiDir,
      parsed,
      creds,
      hasAccessToken,
      hasRefreshToken,
      hasCredentials,
      cachedUserLevelName,
      targetModel,
      matchedModel,
      modelSource,
      subscriptionTag,
      usageUrl,
      meUrl,
      oauthHost
    };
  }

  async function refreshKimiAccessToken(st, { force = false, failedAccessToken = '', failedRefreshToken = '' } = {}) {
    const credPath = path.join(st.kimiDir, 'credentials', 'kimi-code.json');
    const initialAt = typeof st.creds?.access_token === 'string' ? st.creds.access_token.trim() : '';
    const initialRt = typeof st.creds?.refresh_token === 'string' ? st.creds.refresh_token.trim() : '';

    let release;
    try {
      release = await acquireKimiRefreshLock(st.kimiDir, now);
    } catch (lockErr) {
      return {
        ok: false,
        expired: false,
        status: 0,
        message: scrubMessage(lockErr?.message || '无法获取 Kimi OAuth 刷新锁', [initialAt, initialRt])
      };
    }

    try {
      const diskCreds = readSafeJsonFile(credPath);
      const diskAt = typeof diskCreds?.access_token === 'string' ? diskCreds.access_token.trim() : '';
      const diskRt = typeof diskCreds?.refresh_token === 'string' ? diskCreds.refresh_token.trim() : '';
      const nowSec = Math.floor(now() / 1000);

      if (!force && diskAt && !shouldRefreshKimiCreds(diskCreds, nowSec)) {
        return { ok: true, accessToken: diskAt, creds: diskCreds, refreshed: false };
      }
      if (force && diskAt && (
        (failedAccessToken && diskAt !== failedAccessToken) ||
        (failedRefreshToken && diskRt && diskRt !== failedRefreshToken)
      )) {
        return { ok: true, accessToken: diskAt, creds: diskCreds, refreshed: false };
      }

      if (!diskRt) {
        return {
          ok: false,
          expired: true,
          status: 401,
          message: 'Kimi 登录凭证缺少 refresh_token，请重新运行 kimi login。'
        };
      }
      if (typeof fetchImpl !== 'function') {
        return {
          ok: false,
          expired: false,
          status: 0,
          message: '当前运行环境不支持 HTTP 令牌刷新。'
        };
      }

      const tokenUrl = `${st.oauthHost.replace(/\/+$/, '')}/api/oauth/token`;
      const secrets = [initialAt, initialRt, diskAt, diskRt].filter(Boolean);
      const body = new URLSearchParams({
        client_id: KIMI_OAUTH_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: diskRt
      }).toString();

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetchImpl(tokenUrl, {
          method: 'POST',
          headers: {
            ...readKimiDeviceHeaders(st.kimiDir),
            'User-Agent': 'KimiCLI/2.8.1',
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json'
          },
          body,
          signal: controller.signal
        });

        if (res.status === 200) {
          const data = await res.json();
          const newAt = typeof data?.access_token === 'string' ? data.access_token.trim() : '';
          if (!newAt) {
            return { ok: false, expired: false, status: 200, message: 'Kimi 令牌刷新响应缺少 access_token' };
          }
          const newRt = typeof data?.refresh_token === 'string' && data.refresh_token.trim()
            ? data.refresh_token.trim()
            : diskRt;
          const rawExpiresIn = Number(data?.expires_in);
          const fallbackExpiresIn = Number(diskCreds?.expires_in);
          const expiresIn = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
            ? Math.trunc(rawExpiresIn)
            : (Number.isFinite(fallbackExpiresIn) && fallbackExpiresIn > 0 ? Math.trunc(fallbackExpiresIn) : 900);
          const wire = {
            access_token: newAt,
            refresh_token: newRt,
            expires_at: Math.floor(now() / 1000) + expiresIn,
            scope: typeof data?.scope === 'string' ? data.scope : (typeof diskCreds?.scope === 'string' ? diskCreds.scope : 'kimi-code'),
            token_type: typeof data?.token_type === 'string' ? data.token_type : (typeof diskCreds?.token_type === 'string' ? diskCreds.token_type : 'Bearer'),
            expires_in: expiresIn
          };
          atomicWriteKimiCredentials(credPath, wire);
          return { ok: true, accessToken: newAt, creds: wire, refreshed: true };
        }

        if (res.status === 400 || res.status === 401 || res.status === 403) {
          let errData = {};
          try {
            if (typeof res.json === 'function') errData = await res.json();
          } catch (_) {}
          const errCode = typeof errData?.error === 'string' ? errData.error : '';
          if (res.status === 401 || res.status === 403 || ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(errCode)) {
            await sleepMs(120);
            const afterCreds = readSafeJsonFile(credPath);
            const afterAt = typeof afterCreds?.access_token === 'string' ? afterCreds.access_token.trim() : '';
            const afterRt = typeof afterCreds?.refresh_token === 'string' ? afterCreds.refresh_token.trim() : '';
            if (afterAt && afterRt && afterRt !== diskRt) {
              return { ok: true, accessToken: afterAt, creds: afterCreds, refreshed: false };
            }
            return {
              ok: false,
              expired: true,
              status: res.status,
              message: `Kimi 登录已失效 (${res.status})，请重新运行 kimi login。`
            };
          }
          return {
            ok: false,
            expired: false,
            status: res.status,
            message: `Kimi 令牌刷新失败 (HTTP ${res.status})`
          };
        }

        return {
          ok: false,
          expired: false,
          status: res.status,
          message: `Kimi 令牌刷新服务异常 (HTTP ${res.status})`
        };
      } catch (err) {
        return {
          ok: false,
          expired: false,
          status: 0,
          message: scrubMessage(err?.message || 'Kimi 令牌刷新请求失败', secrets)
        };
      } finally {
        clearTimeout(timer);
      }
    } finally {
      try {
        await release();
      } catch (_) {}
    }
  }

  async function fetchKimiUserProfile(meUrl, accessToken) {
    if (typeof fetchImpl !== 'function' || !meUrl || !accessToken) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(FETCH_TIMEOUT_MS, 5000));
    try {
      const res = await fetchImpl(meUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'User-Agent': 'KimiCLI/2.8.1'
        },
        signal: controller.signal
      });
      if (!res?.ok) return null;
      const payload = await res.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
      const rawLevel = typeof payload.user_level_name === 'string' ? payload.user_level_name.trim() : '';
      const validLevel = rawLevel && rawLevel.length <= 48 && !/[\u0000-\u001f\u007f]/.test(rawLevel)
        ? rawLevel
        : null;
      const rawRegion = typeof payload.region === 'string' ? payload.region.trim() : '';
      const region = rawRegion && rawRegion.length <= 48 && !/[\u0000-\u001f\u007f]/.test(rawRegion)
        ? rawRegion
        : null;
      if (!validLevel && !region) return null;
      return { userLevelName: validLevel, region };
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function readKimiQuota({ model = '', scopeKey = 'default', force = false } = {}) {
    const cleanScope = normalizeScopeKey(scopeKey);
    const st = readKimiStaticState(model);
    const cacheKey = `agent:kimi::${cleanScope}::${st.targetModel}`;
    const currentNow = now();
    const cached = cache.get(cacheKey);
    if (!force && cached && currentNow < cached.freshUntil) {
      return applyMetaToAccount(cached.account, 'agent:kimi', cleanScope);
    }

    const baseAccount = {
      providerId: 'agent:kimi',
      providerLabel: 'Kimi Code',
      mode: 'native',
      label: 'Kimi Code (~/.kimi-code)',
      planLabel: st.cachedUserLevelName || (st.hasCredentials || st.parsed.hasManagedProvider ? 'Kimi Code' : null),
      subscriptionTag: st.subscriptionTag,
      modelSource: st.modelSource,
      authState: st.hasCredentials ? 'authenticated' : 'unauthenticated',
      available: st.hasCredentials || st.parsed.models.length > 0,
      defaultModel: st.parsed.defaultModel,
      selectedModel: st.targetModel,
      models: st.parsed.models,
      expiresAt: null,
      expiresAtSource: null,
      creditsBalance: null,
      subscriptionQuota: null,
      error: null
    };

    if (!st.hasCredentials) {
      const account = applyMetaToAccount({
        ...baseAccount,
        authState: 'unauthenticated',
        error: '未检测到本机 Kimi Code 登录凭证。'
      }, 'agent:kimi', cleanScope);
      cache.set(cacheKey, { account, freshUntil: currentNow + 15000 });
      return account;
    }

    let activeCreds = st.creds;
    let token = typeof st.creds?.access_token === 'string' ? st.creds.access_token.trim() : '';
    const secrets = [token, st.creds?.refresh_token].filter(Boolean);

    if (typeof fetchImpl !== 'function') {
      return applyMetaToAccount({
        ...baseAccount,
        subscriptionQuota: cached?.account?.subscriptionQuota
          ? { ...cached.account.subscriptionQuota, freshUntil: 0 }
          : null,
        error: '当前运行环境不支持 HTTP 额度查询。'
      }, 'agent:kimi', cleanScope);
    }

    let didRefresh = false;
    if (shouldRefreshKimiCreds(activeCreds, Math.floor(now() / 1000))) {
      const refreshed = await refreshKimiAccessToken(st, { force: false });
      if (refreshed.ok) {
        token = refreshed.accessToken;
        activeCreds = refreshed.creds || activeCreds;
        if (token) secrets.push(token);
        if (activeCreds?.refresh_token) secrets.push(activeCreds.refresh_token);
        didRefresh = refreshed.refreshed === true;
      } else if (refreshed.expired) {
        const account = applyMetaToAccount({
          ...baseAccount,
          authState: 'expired',
          error: refreshed.message
        }, 'agent:kimi', cleanScope);
        cache.set(cacheKey, { account, freshUntil: now() + 15000 });
        return account;
      } else if (!token) {
        const staleQuota = cached?.account?.subscriptionQuota
          ? { ...cached.account.subscriptionQuota, freshUntil: 0 }
          : null;
        return applyMetaToAccount({
          ...baseAccount,
          authState: 'authenticated',
          subscriptionQuota: staleQuota,
          error: scrubMessage(refreshed.message || 'Kimi 令牌刷新失败', secrets)
        }, 'agent:kimi', cleanScope);
      }
    }

    const fetchUsageOnce = async accessToken => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetchImpl(st.usageUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
            'User-Agent': 'KimiCLI/2.8.1'
          },
          signal: controller.signal
        });
        let payload = null;
        if (res.ok) {
          payload = await res.json();
        }
        return { res, payload };
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let { res, payload } = await fetchUsageOnce(token);
      if ((res.status === 401 || res.status === 403) && !didRefresh && st.hasRefreshToken) {
        const failedAt = token;
        const failedRt = typeof activeCreds?.refresh_token === 'string' ? activeCreds.refresh_token.trim() : '';
        const refreshed = await refreshKimiAccessToken(st, {
          force: true,
          failedAccessToken: failedAt,
          failedRefreshToken: failedRt
        });
        if (refreshed.ok) {
          token = refreshed.accessToken;
          activeCreds = refreshed.creds || activeCreds;
          if (token) secrets.push(token);
          if (activeCreds?.refresh_token) secrets.push(activeCreds.refresh_token);
          ({ res, payload } = await fetchUsageOnce(token));
        } else if (refreshed.expired) {
          const account = applyMetaToAccount({
            ...baseAccount,
            authState: 'expired',
            error: refreshed.message
          }, 'agent:kimi', cleanScope);
          cache.set(cacheKey, { account, freshUntil: now() + 15000 });
          return account;
        } else {
          const staleQuota = cached?.account?.subscriptionQuota
            ? { ...cached.account.subscriptionQuota, freshUntil: 0 }
            : null;
          return applyMetaToAccount({
            ...baseAccount,
            authState: 'authenticated',
            subscriptionQuota: staleQuota,
            error: scrubMessage(refreshed.message || 'Kimi 令牌刷新失败', secrets)
          }, 'agent:kimi', cleanScope);
        }
      }

      const observedAt = new Date(now()).toISOString();
      if (res.status === 401 || res.status === 403) {
        const account = applyMetaToAccount({
          ...baseAccount,
          authState: 'expired',
          error: `Kimi 登录已失效 (${res.status})，请重新运行 kimi login。`
        }, 'agent:kimi', cleanScope);
        cache.set(cacheKey, { account, freshUntil: now() + 15000 });
        return account;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const subscriptionQuota = normalizeKimiUsagePayload(payload, observedAt);
      if (!subscriptionQuota) {
        throw new Error('Kimi 额度响应格式不可识别');
      }

      const profile = await fetchKimiUserProfile(st.meUrl, token);
      let resolvedPlanLabel = baseAccount.planLabel;
      let resolvedTag = baseAccount.subscriptionTag;
      if (profile?.userLevelName) {
        kimiProfileCache.set(st.kimiDir, profile);
        resolvedPlanLabel = profile.userLevelName;
        if (st.modelSource === 'native-subscription') {
          resolvedTag = `Kimi Code · ${profile.userLevelName}`;
        }
      }

      const account = applyMetaToAccount({
        ...baseAccount,
        planLabel: resolvedPlanLabel,
        subscriptionTag: resolvedTag,
        authState: 'authenticated',
        available: true,
        subscriptionQuota,
        error: null
      }, 'agent:kimi', cleanScope);
      cache.set(cacheKey, { account, freshUntil: subscriptionQuota.freshUntil });
      return account;
    } catch (error) {
      const staleQuota = cached?.account?.subscriptionQuota
        ? { ...cached.account.subscriptionQuota, freshUntil: 0 }
        : null;
      const account = applyMetaToAccount({
        ...baseAccount,
        authState: cached?.account?.authState || 'authenticated',
        subscriptionQuota: staleQuota,
        error: scrubMessage(error?.message || 'Kimi 额度读取失败', secrets)
      }, 'agent:kimi', cleanScope);
      return account;
    }
  }

  function runAgyCommand(bin, args, cliHome) {
    const current = resolveEnv();
    const childEnv = {
      ...current,
      HOME: cliHome,
      CFFIXED_USER_HOME: cliHome,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      BROWSER: '/usr/bin/false'
    };
    const workDir = fs.existsSync(cliHome) ? cliHome : os.tmpdir();
    if (typeof execFileImpl === 'function') {
      return Promise.resolve().then(() => new Promise((resolve, reject) => {
        try {
          const maybe = execFileImpl(bin, args, { cwd: workDir, env: childEnv, timeout: CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) reject(Object.assign(err, { stdout, stderr }));
            else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
          });
          if (maybe && typeof maybe.then === 'function') {
            maybe.then(
              r => resolve({ stdout: String(r?.stdout || ''), stderr: String(r?.stderr || '') }),
              reject
            );
          }
        } catch (err) {
          reject(err);
        }
      }));
    }
    return new Promise((resolve, reject) => {
      execFile(bin, args, { cwd: workDir, env: childEnv, timeout: CLI_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stdout, stderr }));
        else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  function readAgyStaticState() {
    const cliHome = resolveCliHome();
    const tokenJson = readSafeJsonFile(path.join(cliHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    const email = typeof tokenJson?.id_token_email === 'string' && tokenJson.id_token_email.includes('@') &&
      tokenJson.id_token_email.length <= 320 && !/[\u0000-\u001f\u007f]/.test(tokenJson.id_token_email)
      ? tokenJson.id_token_email
      : null;
    const authMethod = typeof tokenJson?.auth_method === 'string' ? tokenJson.auth_method : null;
    const planLabel = authMethod === 'consumer' ? 'Google AI' : (authMethod || null);
    const subscriptionTag = authMethod === 'consumer' ? 'Google AI 订阅' : 'Antigravity 订阅';
    return { cliHome, tokenJson, email, authMethod, planLabel, subscriptionTag };
  }

  async function readAgyQuota({ scopeKey = 'default', force = false } = {}) {
    const cleanScope = normalizeScopeKey(scopeKey);
    const st = readAgyStaticState();
    const cacheKey = `agent:agy::${cleanScope}::`;
    const currentNow = now();
    const cached = cache.get(cacheKey);
    if (!force && cached && currentNow < cached.freshUntil) {
      return applyMetaToAccount(cached.account, 'agent:agy', cleanScope);
    }

    const baseAccount = {
      providerId: 'agent:agy',
      providerLabel: 'Antigravity',
      mode: 'native',
      label: st.email || 'Antigravity CLI',
      planLabel: st.planLabel,
      subscriptionTag: st.subscriptionTag,
      modelSource: st.tokenJson ? 'native-subscription' : 'unknown',
      authState: st.tokenJson ? 'authenticated' : 'unknown',
      available: true,
      defaultModel: '',
      selectedModel: '',
      models: [],
      expiresAt: null,
      expiresAtSource: null,
      creditsBalance: null,
      subscriptionQuota: null,
      error: null
    };

    const bin = resolveAgyBin();
    try {
      const usageRes = await runAgyCommand(
        bin,
        ['-p', '/usage', '--output-format', 'json', '--print-timeout', '15s', '--log-file', '/dev/null'],
        st.cliHome
      );
      const parsedUsage = JSON.parse(usageRes.stdout);
      const observedAt = new Date(now()).toISOString();
      const subscriptionQuota = normalizeAgyUsagePayload(parsedUsage, observedAt);
      if (!subscriptionQuota) {
        const errMsg = parsedUsage?.error || 'Antigravity 未返回可识别的额度数据';
        throw new Error(errMsg);
      }

      let creditsBalance = null;
      try {
        const creditsRes = await runAgyCommand(
          bin,
          ['-p', '/credits', '--output-format', 'json', '--print-timeout', '10s', '--log-file', '/dev/null'],
          st.cliHome
        );
        const parsedCredits = JSON.parse(creditsRes.stdout);
        const rawBal = parsedCredits?.command?.data?.remaining_credits;
        if (parsedCredits?.status === 'SUCCESS' && typeof rawBal === 'number' && Number.isFinite(rawBal) && rawBal >= 0) {
          creditsBalance = rawBal;
        }
      } catch (_) {}

      const account = applyMetaToAccount({
        ...baseAccount,
        authState: 'authenticated',
        available: true,
        creditsBalance,
        subscriptionQuota,
        error: null
      }, 'agent:agy', cleanScope);
      cache.set(cacheKey, { account, freshUntil: subscriptionQuota.freshUntil });
      return account;
    } catch (error) {
      const rawErr = scrubMessage(error?.message || error?.stderr || 'Antigravity 额度读取失败');
      const needsLogin = /not\s+logged\s+in|unauthenticated|401|unauthorized|no\s+oauth/i.test(rawErr);
      const staleQuota = cached?.account?.subscriptionQuota
        ? { ...cached.account.subscriptionQuota, freshUntil: 0 }
        : null;
      const account = applyMetaToAccount({
        ...baseAccount,
        authState: needsLogin ? 'unauthenticated' : (cached?.account?.authState || (st.tokenJson ? 'authenticated' : 'unknown')),
        subscriptionQuota: staleQuota,
        error: rawErr
      }, 'agent:agy', cleanScope);
      return account;
    }
  }

  function enrichCodexAccount(account, scopeKey = 'default') {
    if (!account || typeof account !== 'object') return account;
    const cleanScope = normalizeScopeKey(scopeKey);
    const defaultTag = account.planLabel ? `ChatGPT ${account.planLabel}` : 'Codex 订阅';
    const enriched = {
      ...account,
      providerId: 'agent:codex',
      providerLabel: 'Codex',
      subscriptionTag: account.subscriptionTag || defaultTag,
      modelSource: 'native-subscription'
    };
    return applyMetaToAccount(enriched, 'agent:codex', cleanScope);
  }

  async function readQuota(providerId, { model = '', scopeKey = 'default', force = false, codexTarget = null } = {}) {
    if (providerId === 'agent:codex') {
      const homesSvc = typeof codexBotHomes === 'function' ? codexBotHomes() : codexBotHomes;
      if (!homesSvc || typeof homesSvc.readQuota !== 'function') {
        return applyMetaToAccount({
          providerId: 'agent:codex',
          providerLabel: 'Codex',
          authState: 'unknown',
          subscriptionTag: 'Codex 订阅',
          modelSource: 'native-subscription',
          subscriptionQuota: null
        }, 'agent:codex', scopeKey);
      }
      const target = codexTarget || (scopeKey && scopeKey !== 'default'
        ? { mode: 'bound', homeId: scopeKey }
        : { mode: 'default' });
      const res = await homesSvc.readQuota({ ...target, force: force === true });
      return enrichCodexAccount(res?.account || { authState: 'unknown' }, target.homeId || scopeKey);
    }

    if (providerId !== 'agent:kimi' && providerId !== 'agent:agy') {
      return null;
    }

    const cleanScope = normalizeScopeKey(scopeKey);
    const flightKey = `${providerId}::${cleanScope}::${model || ''}`;
    if (!force && inflight.has(flightKey)) {
      return inflight.get(flightKey);
    }

    const job = (providerId === 'agent:kimi'
      ? readKimiQuota({ model, scopeKey: cleanScope, force })
      : readAgyQuota({ scopeKey: cleanScope, force })
    ).finally(() => {
      if (inflight.get(flightKey) === job) inflight.delete(flightKey);
    });
    inflight.set(flightKey, job);
    return job;
  }

  function cachedSummary(providerId, { model = '', scopeKey = 'default' } = {}) {
    if (!TRACKED_PROVIDERS.has(providerId)) return null;
    const cleanScope = normalizeScopeKey(scopeKey);
    const meta = getSubscriptionMeta(providerId, cleanScope);

    if (providerId === 'agent:kimi') {
      const st = readKimiStaticState(model);
      const cached = cache.get(`agent:kimi::${cleanScope}::${st.targetModel}`)?.account;
      const metrics = pickSummaryMetrics(cached?.subscriptionQuota);
      return {
        providerId,
        providerLabel: 'Kimi Code',
        subscriptionTag: meta?.subscriptionTag || st.subscriptionTag,
        planLabel: st.cachedUserLevelName || (st.hasCredentials || st.parsed.hasManagedProvider ? 'Kimi Code' : null),
        modelSource: st.modelSource,
        authState: cached?.authState || (st.hasCredentials ? 'authenticated' : 'unauthenticated'),
        expiresAt: meta?.expiresAt || null,
        expiresAtSource: meta?.expiresAt ? 'manual' : null,
        remainingPercent: metrics.remainingPercent,
        resetAt: metrics.resetAt,
        observedAt: cached?.subscriptionQuota?.observedAt || null
      };
    }

    if (providerId === 'agent:agy') {
      const st = readAgyStaticState();
      const cached = cache.get(`agent:agy::${cleanScope}::`)?.account;
      const metrics = pickSummaryMetrics(cached?.subscriptionQuota);
      return {
        providerId,
        providerLabel: 'Antigravity',
        subscriptionTag: meta?.subscriptionTag || st.subscriptionTag,
        planLabel: st.planLabel,
        modelSource: st.tokenJson ? 'native-subscription' : 'unknown',
        authState: cached?.authState || (st.tokenJson ? 'authenticated' : 'unknown'),
        expiresAt: meta?.expiresAt || null,
        expiresAtSource: meta?.expiresAt ? 'manual' : null,
        remainingPercent: metrics.remainingPercent,
        resetAt: metrics.resetAt,
        observedAt: cached?.subscriptionQuota?.observedAt || null
      };
    }

    if (providerId === 'agent:codex') {
      const tag = meta?.subscriptionTag || 'Codex 订阅';
      return {
        providerId,
        providerLabel: 'Codex',
        subscriptionTag: tag,
        planLabel: null,
        modelSource: 'native-subscription',
        authState: 'unknown',
        expiresAt: meta?.expiresAt || null,
        expiresAtSource: meta?.expiresAt ? 'manual' : null,
        remainingPercent: null,
        resetAt: null,
        observedAt: null
      };
    }

    return null;
  }

  function cachedSummaryForBot(bot) {
    const agentId = bot?.agent?.id;
    if (!agentId) return null;
    const providerId = 'agent:' + agentId;
    if (!TRACKED_PROVIDERS.has(providerId)) return null;
    const scopeKey = agentId === 'codex'
      ? (bot.executorBinding?.codexHomeId || bot.agent?.codexHomeId || 'default')
      : 'default';
    return cachedSummary(providerId, {
      model: bot.agent?.model || '',
      scopeKey
    });
  }

  return {
    readQuota,
    enrichCodexAccount,
    getSubscriptionMeta,
    setSubscriptionMeta,
    cachedSummary,
    cachedSummaryForBot
  };
}

module.exports = {
  createNativeAgentQuotaService,
  parseKimiConfig,
  normalizeKimiUsagePayload,
  normalizeAgyUsagePayload
};
