'use strict';

const SECRET_KEY_RE = /(token|secret|password|api[_-]?key|authorization|credential)/i;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const BIDI_CONTROL_RE = /\p{Bidi_Control}/gu;

const REDACTED_GUARD = '(?!\\[REDACTED(?:_KEY)?\\]|\\[redacted\\]|["\'](?:(?:Bearer|Basic)\\s+)?(?:\\[REDACTED(?:_KEY)?\\]|\\[redacted\\])["\']|(?:Bearer|Basic)\\s+(?:\\[REDACTED(?:_KEY)?\\]|\\[redacted\\]))';

const SECRET_PATTERNS = [
  /Bearer\s+(?!\[REDACTED(?:_KEY)?\]|\[redacted\])[A-Za-z0-9._~+\/-]{20,}=*/g,
  /Basic\s+(?!\[REDACTED(?:_KEY)?\]|\[redacted\])[A-Za-z0-9+/=]{12,}/g,
  /(?<![A-Za-z0-9_-])sk-(?:ant-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{20,})/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bya29\.[0-9A-Za-z._-]{20,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^:\s/@"']{1,64}):(?!\[REDACTED(?:_KEY)?\]|\[redacted\])([^@\s"']{4,})@/g,
  new RegExp(`(?:["']?api[_-]?key["']?)\\s*[:=]\\s*${REDACTED_GUARD}(?:"[^"\\r\\n]{8,}"|'[^'\\r\\n]{8,}'|[^\\s"',;]{8,})`, 'gi'),
  new RegExp(`(?:["']?password["']?)\\s*[:=]\\s*${REDACTED_GUARD}(?:"[^"\\r\\n]{6,}"|'[^'\\r\\n]{6,}'|[^\\s"',;]{6,})`, 'gi'),
  new RegExp(`(?:["']?(?:x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)["']?)\\s*[:=]\\s*${REDACTED_GUARD}(?:"[^"\\r\\n]{8,}"|'[^'\\r\\n]{8,}'|[^\\s"',;]{8,})`, 'gi'),
];

const BEARER_TOKEN_RE = /\b(Bearer|Basic)\s+(?!\[REDACTED(?:_KEY)?\]|\[redacted\])(?:[A-Za-z0-9._~+\/-]{20,}=*|(?=[A-Za-z0-9._~+\/-]{0,128}(?:\d|[._~+/=-]))[A-Za-z0-9._~+\/-]{6,}=*)/gi;
const BROAD_AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+(?!\[REDACTED(?:_KEY)?\]|\[redacted\])[A-Za-z0-9._~+\/=-]{4,}/gi;
const URL_CRED_RE = /\b([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^:\s/@"']{1,64}):(?!\[REDACTED(?:_KEY)?\]|\[redacted\])([^@\s"']{2,256})@/gi;
const URL_QUERY_SECRET_RE = /([?&](?:api[_-]?key|token|access[_-]?token)=)(?!\[REDACTED(?:_KEY)?\]|\[redacted\])[^&\s"']+/gi;
const KV_SECRET_RE = new RegExp(
  `(?:["']?(?:api[_-]?key|password|x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)["']?)\\s*[:=]\\s*${REDACTED_GUARD}(?:"[^"\\r\\n]{6,}"|'[^'\\r\\n]{6,}'|[^\\s"',;]{6,})`,
  'gi',
);

const SECRET_LITERAL_PATTERNS = [
  BEARER_TOKEN_RE,
  /(?<![A-Za-z0-9_-])sk-(?:ant-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{8,})/g,
  /\bxai-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bya29\.[0-9A-Za-z._-]{20,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  URL_CRED_RE,
];

function buildSkPattern(minLen = 8, includeXai = false) {
  const n = Number.isInteger(minLen) && minLen > 0 ? minLen : 8;
  const prefix = includeXai ? '(?:sk|xai)' : 'sk';
  const antBranch = includeXai ? `sk-ant-[A-Za-z0-9_-]{${Math.max(n, 8)},}|` : `ant-[A-Za-z0-9_-]{${Math.max(n, 8)},}|`;
  const body = includeXai
    ? `(?:sk-ant-[A-Za-z0-9_-]{${Math.max(n, 8)},}|(?:sk|xai)-[A-Za-z0-9_-]{${n},})`
    : `sk-(?:ant-[A-Za-z0-9_-]{${Math.max(n, 8)},}|[A-Za-z0-9_-]{${n},})`;
  void prefix;
  void antBranch;
  return new RegExp(`(?<![A-Za-z0-9_-])${body}`, 'g');
}

function replaceAssignmentSecret(match, replacement) {
  const sepIdx = match.search(/[:=]/);
  if (sepIdx < 0) return replacement;
  let splitAt = sepIdx + 1;
  while (splitAt < match.length && /\s/.test(match[splitAt])) splitAt += 1;
  const prefix = match.slice(0, splitAt);
  const rawVal = match.slice(splitAt);
  if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
    const q = rawVal[0];
    return `${prefix}${q}${replacement}${q}`;
  }
  return `${prefix}${replacement}`;
}

function replaceBroadAssignment(raw, q, key, sep, dq, sq, uq, replacement, forceColonSpace = false) {
  if (dq !== undefined) {
    if (dq === replacement || /^(?:Bearer|Basic)\s+\[REDACTED(?:_KEY)?\]$/i.test(dq)) return raw;
    return `${q}${key}${q}${sep}"${replacement}"`;
  }
  if (sq !== undefined) {
    if (sq === replacement || /^(?:Bearer|Basic)\s+\[REDACTED(?:_KEY)?\]$/i.test(sq)) return raw;
    return `${q}${key}${q}${sep}'${replacement}'`;
  }
  if (uq === replacement || /\[REDACTED(?:_KEY)?\]/i.test(uq || '')) return raw;
  return forceColonSpace && !q ? `${key}: ${replacement}` : `${q}${key}${q}${sep}${replacement}`;
}

function redactSecrets(value, options = {}) {
  const raw = value === undefined || value === null ? '' : String(value);
  if (!raw) return { text: '', hits: 0 };

  const replacement = options.replacement || '[REDACTED]';
  const skReplacement = options.skReplacement || replacement;
  const minSkLength = options.minSkLength === undefined ? 8 : options.minSkLength;
  const minKvValueLength = options.minKvValueLength === undefined ? 8 : options.minKvValueLength;
  const stripBearerOnToken = Boolean(options.stripBearerOnToken);
  const preserveBearerPrefix = options.preserveBearerPrefix !== false;
  const includeBroadAuth = Boolean(options.includeBroadAuth);
  const includeBroadKv = Boolean(options.includeBroadKv);
  const includeQueryParams = Boolean(options.includeQueryParams);
  const includeXai = Boolean(options.includeXai);
  const skipValues = options.skipValues instanceof Set ? options.skipValues : new Set(['fixture-local-key']);

  let hits = 0;
  let text = raw;

  const isSkippedMatch = (match) => {
    for (const allowed of skipValues) {
      if (allowed && match.includes(allowed)) return true;
    }
    return false;
  };

  const applyTokenPattern = (re, rep, allowBearerStrip = false) => {
    const targetRe = allowBearerStrip
      ? new RegExp(`(?:Bearer\\s+)?(?:${re.source})`, re.flags)
      : new RegExp(re.source, re.flags);
    text = text.replace(targetRe, (m) => {
      if (isSkippedMatch(m)) return m;
      hits += 1;
      return rep;
    });
  };

  // Run concrete API token prefixes before generic Bearer/KV so caller skReplacement is preserved.
  applyTokenPattern(buildSkPattern(minSkLength, includeXai), skReplacement, stripBearerOnToken);
  applyTokenPattern(/\bgh[pousr]_[A-Za-z0-9_]{16,}/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\bAKIA[0-9A-Z]{16}\b/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\bAIza[0-9A-Za-z_-]{20,}/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\bya29\.[0-9A-Za-z._-]{20,}/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\bhf_[A-Za-z0-9]{20,}/g, replacement, stripBearerOnToken);
  applyTokenPattern(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement, stripBearerOnToken);

  if (!options.tokensOnly && text.includes('-----BEGIN ') && text.includes('-----END ')) {
    applyTokenPattern(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement, false);
  }

  if (!options.tokensOnly || includeBroadAuth) {
    const authRe = includeBroadAuth ? BROAD_AUTH_SCHEME_RE : BEARER_TOKEN_RE;
    text = text.replace(new RegExp(authRe.source, authRe.flags), (match, scheme) => {
      if (isSkippedMatch(match)) return match;
      hits += 1;
      return preserveBearerPrefix ? `${scheme} ${replacement}` : replacement;
    });

    if (text.includes('://') && text.includes('@')) {
      text = text.replace(new RegExp(URL_CRED_RE.source, URL_CRED_RE.flags), (match, scheme, user) => {
        if (isSkippedMatch(match)) return match;
        hits += 1;
        return `${scheme}${user}:${replacement}@`;
      });
    }
  }

  if (includeQueryParams && (text.includes('?') || text.includes('&'))) {
    text = text.replace(new RegExp(URL_QUERY_SECRET_RE.source, URL_QUERY_SECRET_RE.flags), (match, prefix) => {
      if (isSkippedMatch(match)) return match;
      hits += 1;
      return `${prefix}${replacement}`;
    });
  }

  if (!options.tokensOnly && (text.includes(':') || text.includes('='))) {
    if (includeBroadKv) {
      text = text.replace(
        /(["']?)\b(x-api-key)\b\1\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(?!\[REDACTED(?:_KEY)?\])([^\s,;'"&}\]]+))/gi,
        (rawMatch, q, key, sep, dq, sq, uq) => {
          if (isSkippedMatch(rawMatch)) return rawMatch;
          const out = replaceBroadAssignment(rawMatch, q, key, sep, dq, sq, uq, replacement, true);
          if (out !== rawMatch) hits += 1;
          return out;
        },
      );
      text = text.replace(
        /(["'])\b(authorization)\b\1\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/gi,
        (rawMatch, q, key, sep, dq, sq) => {
          if (isSkippedMatch(rawMatch)) return rawMatch;
          const out = replaceBroadAssignment(rawMatch, q, key, sep, dq, sq, undefined, replacement, false);
          if (out !== rawMatch) hits += 1;
          return out;
        },
      );
      text = text.replace(
        /(["']?)\b(api_key|apikey|token|secret|password|credential)\b\1\s*([:=])\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(?!\[REDACTED(?:_KEY)?\])([^\s,;'"&}\]]+))/gi,
        (rawMatch, q, key, sep, dq, sq, uq) => {
          if (isSkippedMatch(rawMatch)) return rawMatch;
          const out = replaceBroadAssignment(rawMatch, q, key, sep, dq, sq, uq, replacement, false);
          if (out !== rawMatch) hits += 1;
          return out;
        },
      );
    } else {
      text = text.replace(new RegExp(KV_SECRET_RE.source, KV_SECRET_RE.flags), (match) => {
        if (isSkippedMatch(match)) return match;
        const sepIdx = match.search(/[:=]/);
        const valStart = match.slice(sepIdx + 1).trim();
        const unquoted = (valStart.startsWith('"') && valStart.endsWith('"')) || (valStart.startsWith("'") && valStart.endsWith("'"))
          ? valStart.slice(1, -1)
          : valStart;
        const isPassword = /^(?:["']?password["']?)/i.test(match);
        const minLen = isPassword ? 6 : minKvValueLength;
        if (unquoted.length < minLen || skipValues.has(unquoted)) {
          return match;
        }
        hits += 1;
        return replaceAssignmentSecret(match, replacement);
      });
    }
  }

  return { text, hits };
}

function redactText(value, options = {}) {
  return redactSecrets(value, options).text;
}

function looksLikeSecretValue(text, options = {}) {
  if (typeof text !== 'string' || !text) return false;
  const checkReList = [...SECRET_LITERAL_PATTERNS];
  if (options.strictAuthPrefix) {
    checkReList.unshift(
      /\bBearer\s+(?!\[REDACTED(?:_KEY)?\]|\[redacted\])\S+/i,
      /\bBasic\s+(?!\[REDACTED(?:_KEY)?\]|\[redacted\])\S+/i,
    );
  }
  if (options.includeXApiKey) {
    checkReList.push(/\bx-api-key\s*[:=]\s*(?!\[REDACTED(?:_KEY)?\]|\[redacted\])\S+/i);
  }
  if (options.minBearerLength && options.minBearerLength < 8) {
    checkReList.unshift(
      new RegExp(`\\b(?:Bearer|Basic)\\s+(?!\\[REDACTED(?:_KEY)?\\]|\\[redacted\\])[A-Za-z0-9._~+\\/=-]{${options.minBearerLength},}`, 'i'),
    );
  }

  for (const baseRe of checkReList) {
    if (baseRe === URL_CRED_RE && (!text.includes('://') || !text.includes('@'))) continue;
    if (baseRe.source.includes('PRIVATE KEY') && (!text.includes('-----BEGIN ') || !text.includes('-----END '))) continue;
    const re = new RegExp(baseRe.source, baseRe.flags.replace(/g/g, ''));
    if (re.test(text)) return true;
  }
  return false;
}

function defaultSecretError(location, detail, errorCode = 'SECRET_LITERAL_DETECTED') {
  const suffix = location ? ` (${location})` : '';
  return Object.assign(new Error(`Secret literal is not allowed${suffix}: ${detail}`), {
    code: errorCode,
    location: location || '',
  });
}

function assertNoSecretLiterals(value, locationOrOptions = 'payload', maybeOptions = {}) {
  let location = 'payload';
  let options = maybeOptions;
  if (typeof locationOrOptions === 'string') {
    location = locationOrOptions;
  } else if (locationOrOptions && typeof locationOrOptions === 'object') {
    options = locationOrOptions;
    location = options.location || 'payload';
  }

  const errorCode = options.errorCode || 'SECRET_LITERAL_DETECTED';
  const createError = typeof options.createError === 'function'
    ? options.createError
    : (loc, detail) => defaultSecretError(loc, detail, errorCode);
  const checkKeyNames = options.checkKeyNames !== false;
  const rejectAnySecretKeyName = Boolean(options.rejectAnySecretKeyName);
  const allowRedactedPlaceholder = options.allowRedactedPlaceholder !== false;
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 32;
  const seen = new WeakSet();

  const walk = (node, pathLoc, depth) => {
    if (depth > maxDepth || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (allowRedactedPlaceholder && /^\[REDACTED(?:_KEY)?\]$/i.test(node.trim())) return;
      if (looksLikeSecretValue(node, options)) {
        throw createError(pathLoc, 'secret token literal detected');
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${pathLoc}[${i}]`, depth + 1);
      }
      return;
    }

    for (const key of Object.keys(node)) {
      const childPath = `${pathLoc}.${key}`;
      const childVal = node[key];
      if (checkKeyNames && SECRET_KEY_RE.test(key)) {
        if (rejectAnySecretKeyName) {
          throw createError(childPath, `Private credential field "${key}" rejected at ${pathLoc}`);
        }
        if (typeof childVal === 'string') {
          const trimmed = childVal.trim();
          const isPlaceholder = allowRedactedPlaceholder && /^\[REDACTED(?:_KEY)?\]$/i.test(trimmed);
          if (trimmed && !isPlaceholder) {
            throw createError(childPath, `sensitive field "${key}" must not carry a literal value`);
          }
        } else if (typeof childVal === 'number' || typeof childVal === 'boolean') {
          throw createError(childPath, `sensitive field "${key}" must not carry a literal value`);
        }
      }
      walk(childVal, childPath, depth + 1);
    }
  };

  walk(value, location, 0);
  return true;
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defaultValidationError(reason, message) {
  return Object.assign(new Error(message), {
    code: 'PROTOCOL_SANITIZER_INVALID',
    reason,
  });
}

function sanitizePlainJson(value, options = {}) {
  const mode = options.mode === 'coerce' ? 'coerce' : 'throw';
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 12;
  const maxKeys = options.maxKeys === undefined ? 256 : options.maxKeys;
  const unsafeKeys = options.unsafeKeys instanceof Set ? options.unsafeKeys : UNSAFE_KEYS;
  const secretKeyRe = options.secretKeyRe instanceof RegExp ? options.secretKeyRe : SECRET_KEY_RE;
  const secretKeyReplacement = options.secretKeyReplacement === undefined ? '[REDACTED]' : options.secretKeyReplacement;
  const redactStrings = options.redactStrings !== false;
  const redactSecretKeys = options.redactSecretKeys !== false;
  const redactOptions = options.redactOptions || {};
  const depthMarker = options.depthMarker === undefined ? '[深度超限]' : options.depthMarker;
  const circularMarker = options.circularMarker === undefined ? '[Circular]' : options.circularMarker;
  const rejectSparseArrays = options.rejectSparseArrays !== false;
  const rejectGetters = options.rejectGetters !== false;
  const rejectSymbols = options.rejectSymbols !== false;
  const sortKeys = Boolean(options.sortKeys);
  const allowUndefined = Boolean(options.allowUndefined);
  const allowArbitraryObjectsInCoerce = options.allowArbitraryObjectsInCoerce !== false;
  const makeError = typeof options.errorFactory === 'function'
    ? options.errorFactory
    : defaultValidationError;

  const sanitizeStr = typeof options.stringSanitizer === 'function'
    ? options.stringSanitizer
    : (str) => (redactStrings ? redactText(str, redactOptions) : String(str));

  const seen = new WeakSet();

  const visit = (node, depth) => {
    if (depth > maxDepth) {
      if (mode === 'coerce') return depthMarker;
      throw makeError('MAX_DEPTH', '结构化对象嵌套过深');
    }

    if (node === undefined) {
      if (mode === 'coerce' || allowUndefined) return null;
      throw makeError('INVALID_TYPE', '结构化值不能为 undefined');
    }

    if (node === null || typeof node === 'boolean') {
      return node;
    }

    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        if (mode === 'coerce') return null;
        throw makeError('INVALID_NUMBER', '结构化数字必须是有限数值');
      }
      return node;
    }

    if (typeof node === 'string') {
      return sanitizeStr(node);
    }

    if (typeof node !== 'object') {
      if (mode === 'coerce') return sanitizeStr(String(node));
      throw makeError('INVALID_TYPE', '结构化值必须是纯 JSON 类型');
    }

    const proto = Object.getPrototypeOf(node);
    if (Array.isArray(node)) {
      if (mode === 'throw' && proto !== Array.prototype) {
        throw makeError('INVALID_PROTOTYPE', '数组必须是标准 JSON 数组');
      }
    } else if (![Object.prototype, null].includes(proto)) {
      if (mode === 'throw' || !allowArbitraryObjectsInCoerce) {
        throw makeError('INVALID_PROTOTYPE', '结构化值必须是纯 JSON 对象');
      }
    }

    if (seen.has(node)) {
      if (mode === 'coerce') return circularMarker;
      throw makeError('CYCLE', '结构化对象存在循环引用');
    }
    seen.add(node);

    try {
      if (Array.isArray(node)) {
        if (mode === 'throw') {
          const ownKeys = Reflect.ownKeys(node);
          if (rejectSparseArrays && ownKeys.length !== node.length + 1) {
            throw makeError('INVALID_ARRAY', '结构化数组格式非法');
          }
          const out = new Array(node.length);
          for (let i = 0; i < node.length; i += 1) {
            const desc = Object.getOwnPropertyDescriptor(node, String(i));
            if (rejectGetters && (!desc || !Object.hasOwn(desc, 'value'))) {
              throw makeError('GETTER', '结构化数组禁止 getter');
            }
            const item = desc ? desc.value : node[i];
            out[i] = visit(item, depth + 1);
          }
          return out;
        }
        return node.map((item) => visit(item, depth + 1));
      }

      if (mode === 'throw') {
        const ownKeys = Reflect.ownKeys(node);
        if (rejectSymbols && ownKeys.some((key) => typeof key !== 'string')) {
          throw makeError('SYMBOL_KEY', '结构化对象禁止 Symbol 键');
        }
        const keys = ownKeys.filter((k) => typeof k === 'string');
        if (Number.isFinite(maxKeys) && keys.length > maxKeys) {
          throw makeError('TOO_MANY_KEYS', '结构化对象字段过多');
        }
        const ordered = sortKeys ? [...keys].sort() : keys;
        const out = {};
        for (const key of ordered) {
          const desc = Object.getOwnPropertyDescriptor(node, key);
          if (unsafeKeys.has(key) || !desc || (rejectGetters && !Object.hasOwn(desc, 'value'))) {
            if (!desc || !Object.hasOwn(desc, 'value')) {
              throw makeError('GETTER', '结构化对象包含不安全 getter 字段');
            }
            throw makeError('UNSAFE_KEY', '结构化对象包含不安全字段');
          }
          out[key] = redactSecretKeys && secretKeyRe.test(key)
            ? secretKeyReplacement
            : visit(desc.value, depth + 1);
        }
        return out;
      }

      const entries = Object.entries(node);
      const out = {};
      let count = 0;
      for (const [key, nested] of entries) {
        if (unsafeKeys.has(key)) continue;
        if (Number.isFinite(maxKeys) && count >= maxKeys) break;
        count += 1;
        out[key] = redactSecretKeys && secretKeyRe.test(key)
          ? secretKeyReplacement
          : visit(nested, depth + 1);
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  return visit(value, 0);
}

function stripBidiControls(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(BIDI_CONTROL_RE, '');
}

function escapeXmlJson(value, space = 2) {
  const serialized = JSON.stringify(value, null, space);
  const base = serialized === undefined ? 'null' : serialized;
  return stripBidiControls(base)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
}

module.exports = {
  SECRET_KEY_RE,
  PROTOTYPE_KEYS,
  UNSAFE_KEYS,
  BIDI_CONTROL_RE,
  SECRET_PATTERNS,
  SECRET_LITERAL_PATTERNS,
  redactSecrets,
  redactText,
  looksLikeSecretValue,
  assertNoSecretLiterals,
  isPlainRecord,
  sanitizePlainJson,
  stripBidiControls,
  escapeXmlJson,
};
