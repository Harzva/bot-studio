'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');

const OPAQUE_FILE_SCHEME = 'openbot-file';
const VIEW_SCHEME = 'openbot-view';
const MAX_OPAQUE_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_HANDLES = 64;
const VIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

const KINDS = ['markdown', 'html', 'image', 'video', 'audio', 'text', 'pdf', 'unknown'];

const EXT_KIND = {
  md: 'markdown', markdown: 'markdown', mdown: 'markdown',
  html: 'html', htm: 'html', xhtml: 'html',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  svg: 'image', avif: 'image', bmp: 'image', ico: 'image',
  mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', mkv: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', oga: 'audio',
  flac: 'audio', aac: 'audio', opus: 'audio',
  pdf: 'pdf',
  txt: 'text', srt: 'text', log: 'text', json: 'text', csv: 'text', tsv: 'text',
  yml: 'text', yaml: 'text', toml: 'text', ini: 'text', conf: 'text',
  js: 'text', mjs: 'text', cjs: 'text', ts: 'text', tsx: 'text', jsx: 'text',
  py: 'text', rb: 'text', go: 'text', rs: 'text', java: 'text', kt: 'text',
  c: 'text', h: 'text', cpp: 'text', hpp: 'text', cs: 'text', swift: 'text',
  sh: 'text', bash: 'text', zsh: 'text', fish: 'text', sql: 'text',
  css: 'text', scss: 'text', less: 'text', xml: 'text', plist: 'text',
  gitignore: 'text', env: 'text', properties: 'text',
};

const MIME = {
  markdown: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  image: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' },
  video: { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' },
  audio: { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/ogg' },
  pdf: 'application/pdf',
  text: 'text/plain; charset=utf-8',
  unknown: 'application/octet-stream',
};

const TEXT_IMPORT_EXT = new Set(['md', 'markdown', 'txt', 'json', 'csv', 'yml', 'yaml', 'js', 'ts', 'py', 'html', 'css', 'log']);
const MEDIA_IMPORT_EXT = new Set([
  ...Object.keys(MIME.image), ...Object.keys(MIME.video), ...Object.keys(MIME.audio), 'pdf',
]);
const IMPORT_LIMITS = { text: 512 * 1024, media: 200 * 1024 * 1024 };

function fail(message, code = 'OPAQUE_FILE_ERROR') {
  return Object.assign(new Error(message), { code });
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertViewId(viewId) {
  if (typeof viewId !== 'string' || !VIEW_ID_RE.test(viewId)) {
    throw fail('无效的视图标识', 'FILE_HANDLE_INVALID');
  }
  return viewId;
}

function extOf(name) {
  const base = path.basename(String(name || '')).toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return base === '.gitignore' || base === '.env' ? base.slice(1) : '';
  return base.slice(dot + 1);
}

/** 按扩展名分类；认不出的一律 unknown，不猜内容。 */
function sniffKind(name) {
  const ext = extOf(name);
  let kind = EXT_KIND[ext] || 'unknown';
  if (kind === 'unknown' && (ext === 'gitignore' || ext === 'env')) kind = 'text';
  let mime = MIME[kind] || MIME.unknown;
  if (typeof mime === 'object') mime = mime[ext] || MIME.unknown;
  return { kind, ext, mime };
}

/** space:import 口径：返回 'text' | 'media' | 'rejected'。 */
function importKindForFile(name) {
  const ext = extOf(name);
  if (TEXT_IMPORT_EXT.has(ext)) return 'text';
  if (MEDIA_IMPORT_EXT.has(ext)) return 'media';
  return 'rejected';
}

function resolveSpaceFile(store, botId, name) {
  const safe = path.basename(String(name || ''));
  if (!safe || safe === '.' || safe === '..') throw new Error('文件名无效');
  const dir = store.spaceDir(botId);
  const filePath = path.join(dir, safe);
  store._assertInside(filePath);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('不是普通文件');
  const info = sniffKind(safe);
  return { botId, filePath, name: safe, size: stat.size, kind: info.kind, ext: info.ext, mime: info.mime };
}

/** Revalidate each capability request and pin the checked file for streaming. */
function openSpaceFile(store, botId, name) {
  const resolved = resolveSpaceFile(store, botId, name);
  const before = fs.lstatSync(resolved.filePath);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('不是空间内的普通文件');
  const fd = fs.openSync(resolved.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    store._assertInside(resolved.filePath);
    const stat = fs.fstatSync(fd);
    const after = fs.lstatSync(resolved.filePath);
    if (!stat.isFile() || after.isSymbolicLink() || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.dev !== after.dev || stat.ino !== after.ino) throw new Error('文件在读取前已变更');
    return { ...resolved, size: stat.size, fd };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * Single underlying bounded capability/token store shared across file-viewer and opaque-file-broker.
 */
function createTokenStore({ maxTokens = 8 } = {}) {
  const limit = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : 8;
  const tokens = new Map();
  return {
    issue(payload) {
      const token = crypto.randomBytes(24).toString('base64url');
      tokens.set(token, payload);
      while (tokens.size > limit) tokens.delete(tokens.keys().next().value);
      return token;
    },
    resolve(token, { touch = false } = {}) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
      const entry = tokens.get(token) || null;
      if (entry && touch) {
        tokens.delete(token);
        tokens.set(token, entry);
      }
      return entry;
    },
    revoke(token) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
      return tokens.delete(token);
    },
    revokeWhere(predicate) {
      let removed = 0;
      for (const [token, entry] of tokens.entries()) {
        if (predicate(entry, token)) {
          tokens.delete(token);
          removed += 1;
        }
      }
      return removed;
    },
    revokeAll() { tokens.clear(); },
    get size() { return tokens.size; },
  };
}

function buildUri(token, name) {
  return `${OPAQUE_FILE_SCHEME}://file/${encodeURIComponent(token)}/${encodeURIComponent(String(name || 'file'))}`;
}

function parseUri(uri) {
  let parsed;
  try {
    parsed = new URL(String(uri || ''));
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== OPAQUE_FILE_SCHEME + ':') return null;
  if ((parsed.hostname || '').toLowerCase() !== 'file') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const parts = parsed.pathname.replace(/^\//, '').split('/');
  if (parts.length !== 2) return null;
  let token;
  let name;
  try {
    token = decodeURIComponent(parts[0]);
    name = decodeURIComponent(parts[1]);
  } catch (_) {
    return null;
  }
  if (!TOKEN_RE.test(token)) return null;
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) return null;
  return { token, name };
}

function buildViewUrl(token, name) {
  return `${VIEW_SCHEME}://view/${encodeURIComponent(token)}/${encodeURIComponent(String(name || 'file'))}`;
}

function parseViewUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== VIEW_SCHEME + ':') return null;
  if ((parsed.hostname || '').toLowerCase() !== 'view') return null;
  const parts = parsed.pathname.replace(/^\//, '').split('/');
  if (parts.length !== 2) return null;
  let token;
  let name;
  try {
    token = decodeURIComponent(parts[0]);
    name = decodeURIComponent(parts[1]);
  } catch (_) {
    return null;
  }
  if (!TOKEN_RE.test(token)) return null;
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) return null;
  return { token, name };
}

function decodeBase64Strict(raw) {
  if (typeof raw !== 'string') throw fail('base64 数据必须是字符串', 'FILE_WRITE_INVALID');
  const compact = raw.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*(?:==|=)?$/.test(compact)) {
    throw fail('无效的 base64 编码', 'FILE_WRITE_INVALID');
  }
  const buf = Buffer.from(compact, 'base64');
  if (buf.toString('base64') !== compact) {
    throw fail('无效的 base64 编码', 'FILE_WRITE_INVALID');
  }
  return buf;
}

function createOpaqueFileBroker({
  store,
  botExists = () => true,
  maxBytes = MAX_OPAQUE_FILE_BYTES,
  maxHandles = DEFAULT_MAX_HANDLES,
} = {}) {
  if (!store || typeof store.spaceDir !== 'function' || typeof store._assertInside !== 'function') {
    throw fail('需要有效的 Bot 空间存储', 'FILE_BROKER_INVALID_HOST');
  }
  if (typeof botExists !== 'function') {
    throw fail('需要有效的 Bot 校验回调', 'FILE_BROKER_INVALID_HOST');
  }

  const handleStore = createTokenStore({ maxTokens: maxHandles });

  function issue({ viewId, botId, name, writable = false }) {
    assertViewId(viewId);
    if (!validBotId(botId) || !botExists(botId)) {
      throw fail('找不到或无权访问指定 Bot', 'FILE_BOT_UNAVAILABLE');
    }
    const resolved = resolveSpaceFile(store, botId, name);
    const lstat = fs.lstatSync(resolved.filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw fail('不能代理空间外的符号链接文件', 'FILE_SYMLINK_FORBIDDEN');
    }
    const capabilities = { read: true, write: Boolean(writable) };
    const entry = {
      token: '',
      viewId,
      botId,
      name: resolved.name,
      capabilities,
      maxBytes,
      issuedAt: Date.now(),
    };
    const token = handleStore.issue(entry);
    entry.token = token;
    const uri = buildUri(token, resolved.name);
    const viewUrl = buildViewUrl(token, resolved.name);
    return {
      uri,
      viewUrl,
      name: resolved.name,
      kind: resolved.kind,
      mime: resolved.mime,
      size: resolved.size,
      capabilities: { ...capabilities },
      maxBytes,
    };
  }

  function resolveEntry(uri, viewId) {
    assertViewId(viewId);
    const parsed = parseUri(uri);
    if (!parsed) throw fail('无效的文件资源 URI', 'FILE_HANDLE_NOT_FOUND');
    const entry = handleStore.resolve(parsed.token, { touch: false });
    if (!entry || entry.viewId !== viewId || entry.name !== parsed.name || !botExists(entry.botId)) {
      throw fail('文件资源句柄不存在或已失效', 'FILE_HANDLE_NOT_FOUND');
    }
    return handleStore.resolve(parsed.token, { touch: true });
  }

  function read(uri, { viewId, encoding = 'utf8' } = {}) {
    if (encoding !== 'utf8' && encoding !== 'base64') {
      throw fail('仅支持 utf8 或 base64 读取编码', 'FILE_READ_INVALID');
    }
    const entry = resolveEntry(uri, viewId);
    const opened = openSpaceFile(store, entry.botId, entry.name);
    try {
      if (opened.size > entry.maxBytes) {
        throw fail('文件体积超过 10 MiB 上限，禁止读取', 'FILE_TOO_LARGE');
      }
      const buf = fs.readFileSync(opened.fd);
      if (buf.length > entry.maxBytes) {
        throw fail('文件体积超过 10 MiB 上限，禁止读取', 'FILE_TOO_LARGE');
      }
      const rev = sha256(buf);
      return {
        uri,
        name: opened.name,
        mime: opened.mime,
        size: buf.length,
        encoding,
        ...(encoding === 'base64' ? { blob: buf.toString('base64') } : { text: buf.toString('utf8') }),
        rev,
      };
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  function write(uri, { viewId, text, blob, expectedRev } = {}) {
    const entry = resolveEntry(uri, viewId);
    if (entry.capabilities.write !== true) {
      throw fail('当前视图没有此文件的写入权限', 'FILE_WRITE_FORBIDDEN');
    }
    const hasText = text !== undefined;
    const hasBlob = blob !== undefined;
    if (hasText === hasBlob) {
      throw fail('写入必须且只能提供 text 或 blob 之一', 'FILE_WRITE_INVALID');
    }
    let buf;
    if (hasText) {
      if (typeof text !== 'string') throw fail('text 内容必须是字符串', 'FILE_WRITE_INVALID');
      buf = Buffer.from(text, 'utf8');
    } else {
      buf = decodeBase64Strict(blob);
    }
    if (buf.length > entry.maxBytes) {
      throw fail('写入内容超过 10 MiB 上限', 'FILE_TOO_LARGE');
    }
    if (expectedRev !== undefined && (typeof expectedRev !== 'string' || !SHA256_RE.test(expectedRev))) {
      throw fail('无效的文件版本校验摘要', 'FILE_CONFLICT');
    }

    const opened = openSpaceFile(store, entry.botId, entry.name);
    let targetPath;
    try {
      if (opened.size > entry.maxBytes) {
        throw fail('原文件体积超过 10 MiB 上限，禁止覆盖', 'FILE_TOO_LARGE');
      }
      const current = fs.readFileSync(opened.fd);
      if (expectedRev !== undefined && sha256(current) !== expectedRev) {
        throw fail('文件已被外部修改，请重新读取后再保存', 'FILE_CONFLICT');
      }
      targetPath = opened.filePath;
    } finally {
      fs.closeSync(opened.fd);
    }

    const dir = store.spaceDir(entry.botId);
    store._assertInside(targetPath);
    const tmp = path.join(dir, `.openbot-file-${crypto.randomBytes(12).toString('hex')}.tmp`);
    let fd;
    try {
      fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      store._assertInside(targetPath);
      const currentStat = fs.lstatSync(targetPath);
      if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
        throw fail('目标文件已被替换为非普通文件', 'FILE_SYMLINK_FORBIDDEN');
      }
      fs.renameSync(tmp, targetPath);
      return {
        uri,
        name: entry.name,
        size: buf.length,
        rev: sha256(buf),
      };
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw error;
    }
  }

  /**
   * Open an unbuffered read-only descriptor (`fd`) from an `openbot-file://` capability URI
   * without imposing the 10 MiB IPC payload cap (suitable for HTTP Range media streaming).
   * Caller owns closing the returned `fd`.
   */
  function openStream(uri, { viewId } = {}) {
    const entry = resolveEntry(uri, viewId);
    const opened = openSpaceFile(store, entry.botId, entry.name);
    return {
      ...opened,
      uri,
      viewUrl: buildViewUrl(entry.token, entry.name),
      viewId: entry.viewId,
    };
  }

  /**
   * Resolve an `openbot-view://view/<token>/<name>` request against the single underlying capability store
   * and open a revalidated descriptor (`fd`) for protocol streaming. Returns `null` for unknown,
   * malformed, mismatched, or revoked tokens so custom protocol handlers can reply 404 safely.
   */
  function resolveViewStream(viewUrl, { viewId } = {}) {
    if (viewId !== undefined) assertViewId(viewId);
    const parsed = parseViewUrl(viewUrl);
    if (!parsed) return null;
    const entry = handleStore.resolve(parsed.token, { touch: false });
    if (!entry || entry.name !== parsed.name || (viewId !== undefined && entry.viewId !== viewId) || !botExists(entry.botId)) {
      return null;
    }
    handleStore.resolve(parsed.token, { touch: true });
    const opened = openSpaceFile(store, entry.botId, entry.name);
    return {
      ...opened,
      uri: buildUri(entry.token, entry.name),
      viewUrl,
      viewId: entry.viewId,
    };
  }

  function revokeView(viewId) {
    assertViewId(viewId);
    return handleStore.revokeWhere((entry) => entry.viewId === viewId);
  }

  function revokeBot(botId) {
    if (!validBotId(botId)) return 0;
    return handleStore.revokeWhere((entry) => entry.botId === botId);
  }

  function revokeAll() {
    handleStore.revokeAll();
  }

  function size() {
    return handleStore.size;
  }

  return Object.freeze({
    issue,
    parseUri,
    parseViewUrl,
    read,
    write,
    openStream,
    resolveViewStream,
    revokeView,
    revokeBot,
    revokeAll,
    size,
  });
}

module.exports = {
  OPAQUE_FILE_SCHEME,
  VIEW_SCHEME,
  KINDS,
  EXT_KIND,
  IMPORT_LIMITS,
  TEXT_IMPORT_EXT,
  MEDIA_IMPORT_EXT,
  MAX_OPAQUE_FILE_BYTES,
  DEFAULT_MAX_HANDLES,
  extOf,
  sniffKind,
  importKindForFile,
  resolveSpaceFile,
  openSpaceFile,
  createTokenStore,
  buildUri,
  parseUri,
  buildViewUrl,
  parseViewUrl,
  createOpaqueFileBroker,
};
