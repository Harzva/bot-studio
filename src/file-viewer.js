/**
 * 文件查看器：类型识别、空间路径解析、供协议用的一次性令牌。
 *
 * 纯逻辑模块，不接触 Electron；协议注册与查看窗口在 main.js 装配。
 * 渲染层永远拿不到真实路径 —— 只拿 openbot-view://<token>/<安全文件名>，
 * 令牌表住在主进程，窗口关闭或换文件即吊销。
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const VIEW_SCHEME = 'openbot-view';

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
  gitignore: 'text', env: 'text', properties: 'text'
};

const MIME = {
  markdown: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  image: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' },
  video: { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' },
  audio: { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/ogg' },
  pdf: 'application/pdf',
  text: 'text/plain; charset=utf-8',
  unknown: 'application/octet-stream'
};

// 空间导入的口径：文本沿用既有 512KB 上限（utf8 读入 bot.files），
// 媒体只复制落盘不进内存；两者之外的扩展名不收。
const TEXT_IMPORT_EXT = new Set(['md', 'markdown', 'txt', 'json', 'csv', 'yml', 'yaml', 'js', 'ts', 'py', 'html', 'css', 'log']);
const MEDIA_IMPORT_EXT = new Set([
  ...Object.keys(MIME.image), ...Object.keys(MIME.video), ...Object.keys(MIME.audio), 'pdf'
]);
const IMPORT_LIMITS = { text: 512 * 1024, media: 200 * 1024 * 1024 };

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

/** space:import 的新口径。返回 'text' | 'media' | 'rejected'。 */
function importKindForFile(name) {
  const ext = extOf(name);
  if (TEXT_IMPORT_EXT.has(ext)) return 'text';
  if (MEDIA_IMPORT_EXT.has(ext)) return 'media';
  return 'rejected';
}

/**
 * 解析「查看 Bot 空间里的某个文件」。路径必须落在该 bot 的 files/ 内
 * （safeName 已剥掉分隔符，这里再过一次 store 的防穿越断言）。
 * 返回 { botId, filePath, name, kind, ext, mime, size }；不存在抛 ENOENT。
 */
function resolveSpaceFile(store, botId, name) {
  const safe = path.basename(String(name || ''));
  if (!safe || safe === '.' || safe === '..') throw new Error('文件名无效');
  const dir = store.spaceDir(botId);
  const filePath = path.join(dir, safe);
  store._assertInside(filePath);
  const stat = fs.statSync(filePath); // ENOENT 原样抛出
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

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** 一次性令牌表。resolve 不消费令牌（查看窗口会反复取同一段媒体），吊销靠显式 revoke。 */
function createTokenStore() {
  const tokens = new Map();
  return {
    issue(payload) {
      const token = crypto.randomBytes(24).toString('base64url');
      tokens.set(token, payload);
      // 防御性上限；宿主在切换文件和关闭窗口时另行全部吊销。
      while (tokens.size > 8) tokens.delete(tokens.keys().next().value);
      return token;
    },
    resolve(token) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
      return tokens.get(token) || null;
    },
    revokeAll() { tokens.clear(); },
    get size() { return tokens.size; }
  };
}

/**
 * 协议 URL：openbot-view://view/<token>/<encodeURIComponent(文件名)>。
 * 令牌放路径不放主机名 —— base64url 含大写，主机名在 URL 规范化里可能被折叠大小写。
 */
function buildViewUrl(token, name) {
  return VIEW_SCHEME + '://view/' + encodeURIComponent(token) + '/' + encodeURIComponent(String(name || 'file'));
}

/** 反解协议 URL，主机名必须是 view、令牌形状不对就返回 null（协议层直接 404，不给探测面）。 */
function parseViewUrl(url) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch (e) { return null; }
  if (parsed.protocol !== VIEW_SCHEME + ':') return null;
  // WHATWG/Chromium 都把 //view/ 解析成主机名；主机名可能折叠大小写，路径不会。
  if ((parsed.hostname || '').toLowerCase() !== 'view') return null;
  const parts = parsed.pathname.replace(/^\//, '').split('/');
  if (parts.length !== 2) return null;
  const token = decodeURIComponent(parts[0]);
  if (!TOKEN_RE.test(token)) return null;
  return { token, name: decodeURIComponent(parts[1]) };
}

module.exports = {
  VIEW_SCHEME, KINDS, EXT_KIND, IMPORT_LIMITS, TEXT_IMPORT_EXT, MEDIA_IMPORT_EXT,
  extOf, sniffKind, importKindForFile, resolveSpaceFile, openSpaceFile, createTokenStore,
  buildViewUrl, parseViewUrl
};
