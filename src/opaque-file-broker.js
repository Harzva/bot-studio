'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveSpaceFile, openSpaceFile } = require('./file-viewer');
const { validBotId } = require('./persistence');

const OPAQUE_FILE_SCHEME = 'openbot-file';
const MAX_OPAQUE_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_HANDLES = 64;
const VIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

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

  const handles = new Map();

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
    const token = crypto.randomBytes(24).toString('base64url');
    const capabilities = { read: true, write: Boolean(writable) };
    const entry = {
      token,
      viewId,
      botId,
      name: resolved.name,
      capabilities,
      maxBytes,
      issuedAt: Date.now(),
    };
    handles.set(token, entry);
    while (handles.size > maxHandles) {
      handles.delete(handles.keys().next().value);
    }
    const uri = `${OPAQUE_FILE_SCHEME}://file/${encodeURIComponent(token)}/${encodeURIComponent(resolved.name)}`;
    return {
      uri,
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
    const entry = handles.get(parsed.token);
    if (!entry || entry.viewId !== viewId || entry.name !== parsed.name || !botExists(entry.botId)) {
      throw fail('文件资源句柄不存在或已失效', 'FILE_HANDLE_NOT_FOUND');
    }
    handles.delete(parsed.token);
    handles.set(parsed.token, entry);
    return entry;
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

  function revokeView(viewId) {
    assertViewId(viewId);
    let removed = 0;
    for (const [token, entry] of handles.entries()) {
      if (entry.viewId === viewId) {
        handles.delete(token);
        removed++;
      }
    }
    return removed;
  }

  function revokeBot(botId) {
    if (!validBotId(botId)) return 0;
    let removed = 0;
    for (const [token, entry] of handles.entries()) {
      if (entry.botId === botId) {
        handles.delete(token);
        removed++;
      }
    }
    return removed;
  }

  function revokeAll() {
    handles.clear();
  }

  function size() {
    return handles.size;
  }

  return Object.freeze({
    issue,
    parseUri,
    read,
    write,
    revokeView,
    revokeBot,
    revokeAll,
    size,
  });
}

module.exports = {
  OPAQUE_FILE_SCHEME,
  MAX_OPAQUE_FILE_BYTES,
  DEFAULT_MAX_HANDLES,
  parseUri,
  createOpaqueFileBroker,
};
