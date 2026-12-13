'use strict';

// Public configuration documents are data. They cannot select a local module,
// copy a login, grant a permission, or issue instructions to the host.
const { createHash } = require('node:crypto');
const { validateProfile, SCHEMA: META_SCHEMA } = require('./meta-profile');
const LIMIT = 512 * 1024;
const TIMEOUT = 10000;
const SCHEMA = 'openbot.bot-settings/1';
const HOSTS = new Set(['github.com', 'raw.githubusercontent.com', 'api.github.com']);
const MANIFESTS = new Set(['openbot.bot-settings.json', 'openbot.bot-profile.json', 'bot-profile.json',
  'openbot.meta-profile.json', 'meta-profile.json', 'dsh-plugin-index.json', 'dsh-market-index.json', 'index.json']);
const FIELDS = ['roleLabelOverrides', 'name', 'persona', 'avatar', 'color', 'role', 'style', 'title', 'section', 'tags', 'skills',
  'model', 'providerId', 'temperature', 'harness', 'toolsEnabled', 'containerEnabled'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fail(message, code = 'BOT_SETTINGS_SOURCE_INVALID', extra) { throw Object.assign(new Error(message), { code, ...extra }); }
function data(input, depth = 0) {
  if (depth > 16) fail('配置嵌套超过上限。');
  if (input === null || ['string', 'boolean'].includes(typeof input)) return input;
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  if (!input || typeof input !== 'object' || ![Object.prototype, Array.prototype].includes(Object.getPrototypeOf(input))) {
    fail('配置必须是普通 JSON 数据。');
  }
  if (Array.isArray(input)) {
    if (input.length > 2000 || Reflect.ownKeys(input).length !== input.length + 1) fail('配置列表无效或过大。');
    return Array.from({ length: input.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('配置列表不能包含 getter 或空项。');
      return data(descriptor.value, depth + 1);
    });
  }
  if (Reflect.ownKeys(input).length > 2000) fail('配置字段超过上限。');
  const out = {};
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key) ||
        !descriptor || !Object.hasOwn(descriptor, 'value')) fail('配置包含非数据字段。');
    out[key] = data(descriptor.value, depth + 1);
  }
  return out;
}
function parse(bytes) {
  if (bytes.length > LIMIT) fail('配置文件不能超过 512 KiB。', 'BOT_SETTINGS_SOURCE_LIMIT');
  try { return data(JSON.parse(bytes.toString('utf8'))); }
  catch (error) { if (error.code) throw error; fail('配置文件不是有效 JSON。'); }
}
function githubUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /%2f|%5c|%00|%2e/i.test(value)) fail('请提供明确的 GitHub JSON 地址。');
  let u;
  try { u = new URL(value); } catch (_) { fail('GitHub 地址无效。'); }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname) || u.port || u.username || u.password || u.search || u.hash ||
      /[\\\0]/.test(value) || u.pathname.split('/').some(part => part === '.' || part === '..') ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(value.slice(value.indexOf('://') + 3))) {
    fail('仅支持无凭据、查询参数、片段或重定向的 GitHub HTTPS JSON 地址。', 'BOT_SETTINGS_SOURCE_URL_DENIED');
  }
  return u;
}
function sourceLocation(value) {
  const u = githubUrl(value), parts = u.pathname.split('/').filter(Boolean);
  if (u.hostname === 'github.com') {
    if (parts.length < 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) fail('GitHub 仓库地址无效。');
    const owner = parts[0], repo = parts[1].replace(/\.git$/, '');
    if (!repo) fail('GitHub 仓库名称无效。');
    if (parts.length === 2) return { repo: { owner, repo }, url: `https://api.github.com/repos/${owner}/${repo}/contents/` };
    if (parts[2] !== 'blob' || parts.length < 5 || !parts.at(-1).endsWith('.json')) fail('请提供仓库根地址或明确的 GitHub blob JSON 文件地址。');
    return { url: 'https://raw.githubusercontent.com/' + [owner, repo, ...parts.slice(3)].join('/') };
  }
  if (u.hostname === 'raw.githubusercontent.com') {
    if (parts.length < 4 || !parts.at(-1).endsWith('.json')) fail('请提供明确的 raw GitHub JSON 文件。');
    return { url: u.href };
  }
  if (!/^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/contents\/.+\.json$/.test(u.pathname)) fail('不支持该 GitHub API 地址。');
  return { url: u.href, apiContent: true };
}
function abortable(promise, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason || Object.assign(new Error('已取消'), { code: 'ABORTED' }));
    signal?.addEventListener('abort', stop, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal?.removeEventListener('abort', stop));
  });
}
async function fetchBytes(fetchImpl, url, signal) {
  githubUrl(url);
  signal?.throwIfAborted();
  const response = await abortable(fetchImpl(url, { signal, redirect: 'error', credentials: 'omit',
    headers: { accept: 'application/vnd.github.raw+json, application/json', 'user-agent': 'OpenBot-configuration-reader' } }), signal);
  if (!response || !response.ok || response.redirected || response.status < 200 || response.status >= 300) {
    fail('无法读取公开 GitHub 配置。', 'BOT_SETTINGS_SOURCE_FETCH');
  }
  if (response.url && response.url !== url) fail('GitHub 配置响应地址发生变化。', 'BOT_SETTINGS_SOURCE_URL_DENIED');
  if (Number(response.headers?.get('content-length')) > LIMIT) fail('GitHub 配置超过 512 KiB。', 'BOT_SETTINGS_SOURCE_LIMIT');
  const reader = response.body?.getReader();
  if (!reader) fail('GitHub 配置没有可读取的内容。', 'BOT_SETTINGS_SOURCE_FETCH');
  const chunks = []; let length = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      length += value.length;
      if (length > LIMIT) fail('GitHub 配置超过 512 KiB。', 'BOT_SETTINGS_SOURCE_LIMIT');
      chunks.push(value);
    }
  } catch (error) { Promise.resolve(reader.cancel()).catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  signal?.throwIfAborted();
  return Buffer.concat(chunks);
}
function normalizeDefinition(document, botId) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) fail('配置文件必须是对象。');
  // Loaded lazily so both configuration paths consume the same strict schema.
  const { normalizeBotSettings } = require('./workspace-bot-instance');
  let profile, ignoredFields = [];
  if (document.schema === SCHEMA) {
    if (Object.keys(document).length !== 2 || !Object.hasOwn(document, 'profile')) fail('Bot 设置文件仅允许 schema 和 profile。');
    profile = normalizeBotSettings(document.profile, { partial: true });
    if (profile.toolsEnabled === true || profile.containerEnabled === true) {
      fail('配置来源不能自动授予工具或容器权限；请另行显式授权。', 'BOT_SETTINGS_SOURCE_PERMISSION_DENIED');
    }
  } else if (document.schema === META_SCHEMA) {
    const result = validateProfile(document);
    if (!result.ok) fail(result.message, result.code);
    const selected = botId ? document.bots.find(bot => bot.id === botId) : document.bots.length === 1 ? document.bots[0] : null;
    if (!selected) fail('Meta Profile 包含多个 Bot，请明确选择来源 Bot ID。', 'BOT_SETTINGS_SOURCE_SELECTION_REQUIRED',
      { candidates: document.bots.map(bot => ({ botId: bot.id, name: bot.name })) });
    const allowed = FIELDS.filter(field => !['providerId', 'toolsEnabled', 'containerEnabled'].includes(field));
    const projected = Object.fromEntries(allowed.filter(field => Object.hasOwn(selected, field)).map(field => [field, selected[field]]));
    profile = normalizeBotSettings(projected, { partial: true });
    ignoredFields = ['primaryBotId', 'activeProfileId', 'profiles', 'preferences', 'shared',
      ...Object.keys(selected).filter(field => !allowed.includes(field)).map(field => 'bot.' + field)];
    return { schema: SCHEMA, kind: 'bot-settings', profile, ignoredFields, selectedBotId: selected.id };
  } else fail('不支持该配置格式；需要 openbot.bot-settings/1 或 Bot Studio Meta Profile v1。', 'BOT_SETTINGS_SOURCE_UNSUPPORTED');
  return { schema: SCHEMA, kind: 'bot-settings', profile, ignoredFields };
}

async function loadBotSettingsSource({ json, url, botId, signal, fetchImpl = globalThis.fetch } = {}) {
  if ((json !== undefined) === (url !== undefined)) fail('请提供 JSON 或 GitHub 地址中的一种。');
  if (botId !== undefined && (typeof botId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(botId))) fail('来源 Bot ID 无效。');
  const bounded = AbortSignal.any([AbortSignal.timeout(TIMEOUT), ...signal ? [signal] : []]);
  bounded.throwIfAborted();
  let bytes, document, resolvedUrl, blobSha;
  if (json !== undefined) {
    if (typeof json === 'string') bytes = Buffer.from(json, 'utf8');
    else bytes = Buffer.from(JSON.stringify(data(json)), 'utf8');
    document = parse(bytes);
  } else {
    if (typeof fetchImpl !== 'function') fail('配置读取器不可用。');
    const location = sourceLocation(url); resolvedUrl = location.url;
    bytes = await fetchBytes(fetchImpl, resolvedUrl, bounded); document = parse(bytes);
    if (location.repo) {
      if (!Array.isArray(document)) fail('GitHub 仓库清单无效。', 'BOT_SETTINGS_SOURCE_FETCH');
      const candidates = document.filter(entry => entry.type === 'file' && MANIFESTS.has(entry.name));
      if (candidates.length !== 1) fail(candidates.length ? '仓库有多个配置文件，请选择明确的 JSON 地址。' : '仓库根目录没有支持的配置文件，请提供明确的 JSON 文件地址。',
        'BOT_SETTINGS_SOURCE_SELECTION_REQUIRED', { candidates: candidates.map(entry => ({ name: entry.name,
          url: `https://github.com/${location.repo.owner}/${location.repo.repo}/blob/HEAD/${entry.name}` })) });
      const selected = candidates[0];
      if (typeof selected.download_url !== 'string' || !/^[a-f0-9]{40}$/.test(selected.sha || '')) fail('GitHub 配置清单缺少内容指纹。');
      const download = githubUrl(selected.download_url), pathPrefix = `/${location.repo.owner}/${location.repo.repo}/`;
      if (download.hostname !== 'raw.githubusercontent.com' || !download.pathname.startsWith(pathPrefix) || download.pathname.split('/').at(-1) !== selected.name) {
        fail('配置文件不属于所选 GitHub 仓库。', 'BOT_SETTINGS_SOURCE_URL_DENIED');
      }
      resolvedUrl = download.href; bytes = await fetchBytes(fetchImpl, resolvedUrl, bounded);
      blobSha = createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])).digest('hex');
      if (blobSha !== selected.sha) fail('GitHub 配置在读取期间发生变化，请重新读取。', 'BOT_SETTINGS_SOURCE_CHANGED');
      document = parse(bytes);
    }
  }
  bounded.throwIfAborted();
  const source = { kind: url === undefined ? 'json' : 'github', sha256: hash(bytes),
    ...(url === undefined ? {} : { url, resolvedUrl }), ...(blobSha ? { githubBlobSha: blobSha } : {}) };
  if (document && document.format === 1 && Array.isArray(document.plugins)) {
    if (!resolvedUrl) fail('DSH 插件索引需提供明确的 HTTPS 来源地址。', 'BOT_SETTINGS_SOURCE_UNSUPPORTED');
    return { kind: 'dsh-index', indexUrl: resolvedUrl, source };
  }
  const normalized = normalizeDefinition(document, botId);
  return { ...normalized, source: { ...source, ...(normalized.selectedBotId ? { selectedBotId: normalized.selectedBotId } : {}) } };
}

module.exports = { SCHEMA, LIMIT, loadBotSettingsSource, sourceLocation };
