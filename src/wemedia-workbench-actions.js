'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { validBotId } = require('./persistence');
const { failure, invalidExtraValue } = require('./tools');

const HOME_CONFIG_MAX_BYTES = 16 * 1024;
const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
const WEMEDIA_MATERIALS_TIMEOUT_MS = 190_000;
const BOTSTUDIO_MATERIALS_ROOT = 'SanDisk · BotStudio 视频工坊';
const MEDIA_KINDS = ['article', 'image', 'video'];
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f\p{Bidi_Control}]/u;
const COOKIE = /^dsh-auth-[A-Za-z0-9_-]{1,128}=[A-Za-z0-9_.-]{16,2048}$/u;
const COOKIE_IN_TEXT = /\bdsh-auth-[A-Za-z0-9_-]{1,128}=[A-Za-z0-9_.-]{16,2048}/iu;
const LIST_PARAMETERS = {
  query: { type: 'string', maxLength: 100, description: '按标题关键词搜索' },
  limit: { type: 'integer', minimum: 1, maximum: 10, description: '最多返回多少项，默认 5 项' },
};

const PROVIDERS = {
  harzva: {
    panelId: 'wemedia-harzva/materials',
    title: 'Harzva WeMedia 素材库',
    action: {
      id: 'list_materials',
      title: '查找闪迪视频工坊素材',
      tool: 'wemedia_list_materials',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { ...LIST_PARAMETERS, kind: { type: 'string', enum: MEDIA_KINDS } },
      },
    },
    run: listMaterials,
  },
  mediaDesk: {
    panelId: 'wemedia-community/ideas',
    title: '社区 Media Desk 创作工作台',
    action: {
      id: 'list_ideas',
      title: '查找灵感选题',
      tool: 'wemedia_list_ideas',
      inputSchema: { type: 'object', additionalProperties: false, properties: LIST_PARAMETERS },
    },
    run: listIdeas,
  },
};

function plainObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function validConnection(value) {
  return plainObject(value) && Object.keys(value).length === 2 &&
    Number.isSafeInteger(value.port) && value.port >= 1024 && value.port <= 65535 &&
    typeof value.cookie === 'string' && COOKIE.test(value.cookie);
}

function readConfig(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > HOME_CONFIG_MAX_BYTES) {
      throw new Error('invalid owner-only settings');
    }
    const buffer = Buffer.alloc(HOME_CONFIG_MAX_BYTES + 1);
    const size = fs.readSync(fd, buffer);
    if (size !== stat.size) throw new Error('concurrent settings update');
    const config = JSON.parse(buffer.toString('utf8', 0, size));
    if (!plainObject(config) || config.version !== 1 || !validBotId(config.botId) ||
        Object.keys(config).some(key => !['version', 'botId', ...Object.keys(PROVIDERS)].includes(key)) ||
        Object.keys(PROVIDERS).some(key => Object.hasOwn(config, key) && !validConnection(config[key])) ||
        (config.harzva && config.mediaDesk && config.harzva.port === config.mediaDesk.port)) {
      throw new Error('invalid workbench binding');
    }
    return config;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw failure('无法验证本机自媒体工作台配置。', 'WEMEDIA_BINDING_INVALID');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Authenticate to the DSH loopback Host without redirect or proxy support. */
async function requestJson(connection, endpoint, { signal, body, headers, timeout }) {
  const deadline = AbortSignal.timeout(timeout);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const encoded = body === undefined ? null : JSON.stringify(body);
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        hostname: '127.0.0.1', port: connection.port, path: endpoint, agent: false,
        method: encoded === null ? 'GET' : 'POST', signal: lifetime,
        headers: {
          accept: 'application/json', cookie: connection.cookie, ...headers,
          ...(encoded === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) }),
        },
      }, resolve);
      request.on('error', reject);
      request.end(encoded ?? undefined);
    });
    if (response.statusCode === 401 || response.statusCode === 403) {
      response.destroy();
      throw failure('自媒体工作台的本机登录已失效。', 'WEMEDIA_AUTH_REQUIRED');
    }
    if (response.statusCode !== 200 || !/^application\/json\b/i.test(response.headers['content-type'] ?? '')) {
      response.destroy();
      throw failure('自媒体工作台接口没有返回可读取的结果。', 'WEMEDIA_RESPONSE_INVALID');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > RESPONSE_MAX_BYTES) throw failure('自媒体工作台的响应超过处理上限。', 'WEMEDIA_RESPONSE_INVALID');
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw failure('自媒体工作台返回的 JSON 无效。', 'WEMEDIA_RESPONSE_INVALID'); }
  } catch (error) {
    if (signal?.aborted) throw failure('工作台调用已取消。', 'ABORTED');
    if (deadline.aborted) throw failure('等待自媒体工作台响应超时。', 'TIMEOUT');
    if (/^WEMEDIA_/.test(error?.code ?? '')) throw error;
    throw failure('无法连接本机的自媒体工作台。', 'WEMEDIA_HOST_UNAVAILABLE');
  }
}

function containsSessionCredential(value, connection) {
  const payload = connection.cookie.slice(connection.cookie.indexOf('=') + 1);
  return value.includes(payload) || COOKIE_IN_TEXT.test(value) ||
    payload.split('.').some(part => part.length >= 24 && value.includes(part));
}

function displayText(value, limit, connection) {
  if (typeof value !== 'string') return '';
  if (containsSessionCredential(value, connection)) return '[已隐藏登录凭据]';
  return value.replace(/[\x00-\x1f\x7f\p{Bidi_Control}]/gu, ' ').trim().slice(0, limit);
}

async function listMaterials(connection, { query, kind, limit }, signal) {
  const rpcId = randomUUID();
  const method = 'wemedia/request';
  const envelope = await requestJson(connection, '/api/wemedia/request', {
    signal, timeout: WEMEDIA_MATERIALS_TIMEOUT_MS,
    body: {
      type: 'client-request', rpcId, method,
      payload: { args: { request: { operation: 'library_list', pageSize: limit, ...(query && { query }), ...(kind && { kind }) } } },
    },
  });
  const response = envelope?.result;
  if (envelope?.type !== 'server-response' || envelope.rpcId !== rpcId ||
      response?.ok !== true || response.value?.ok !== true || !Array.isArray(response.value.value?.items)) {
    throw failure('Harzva 素材库没有返回有效的搜索结果。', 'WEMEDIA_RESPONSE_INVALID');
  }
  const page = response.value.value;
  const items = page.items.filter(item => item?.rootLabel === BOTSTUDIO_MATERIALS_ROOT && item.readOnly === true &&
    typeof item.itemId === 'string' && /^library:[a-f0-9]{64}$/u.test(item.itemId) &&
    !containsSessionCredential(item.itemId, connection) && MEDIA_KINDS.includes(item.kind) && typeof item.title === 'string')
    .slice(0, limit).map(item => ({
      itemId: item.itemId, title: displayText(item.title, 220, connection), kind: item.kind,
      bytes: Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? item.bytes : null,
    }));
  return {
    root: BOTSTUDIO_MATERIALS_ROOT, items, hasMore: typeof page.nextCursor === 'string',
    partial: page.truncated === true || (Array.isArray(page.issues) && page.issues.length > 0),
  };
}

async function listIdeas(connection, { query, limit }, signal) {
  const response = await requestJson(connection, '/media-desk/state', {
    signal, timeout: 12_000, headers: { 'x-media-desk-lang': 'zh' },
  });
  if (!Array.isArray(response?.state?.items)) {
    throw failure('社区 Media Desk 没有返回有效的灵感列表。', 'WEMEDIA_RESPONSE_INVALID');
  }
  const keyword = query?.toLowerCase() ?? '';
  const matches = response.state.items.filter(item => item?.status === 'idea' && typeof item.title === 'string' &&
    typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/u.test(item.id) &&
    !containsSessionCredential(item.id, connection) && item.title.toLowerCase().includes(keyword));
  return { total: matches.length, items: matches.slice(0, limit).map(item => ({
    id: item.id, title: displayText(item.title, 220, connection), kind: displayText(item.kind, 50, connection), sample: item.sample === true,
  })) };
}

function createWemediaWorkbenchActions({ file }) {
  if (!path.isAbsolute(file)) throw failure('需要本机自媒体工作台配置路径。', 'WEMEDIA_BINDING_INVALID');
  return {
    read() {
      const config = readConfig(file);
      if (!config) return null;
      const enabled = Object.entries(PROVIDERS).filter(([name]) => config[name]);
      if (!enabled.length) return null;
      const revision = createHash('sha256').update(JSON.stringify([
        config.version, config.botId, ...enabled.map(([name]) => [name, config[name].port, config[name].cookie]),
      ])).digest('hex');
      return {
        botId: config.botId, revision,
        panels: enabled.map(([, provider]) => ({
          id: provider.panelId, title: provider.title, actions: [structuredClone(provider.action)],
        })),
        async execute(panelId, actionId, args, { signal } = {}) {
          const entry = enabled.find(([, provider]) => provider.panelId === panelId && provider.action.id === actionId);
          if (!entry) throw failure('该自媒体工作台动作不可用。', 'DSH_WORKBENCH_ACTION_UNAVAILABLE');
          const [name, provider] = entry;
          if (!plainObject(args) || invalidExtraValue(provider.action.inputSchema, args) || CONTROL_CHARACTERS.test(args.query ?? '')) {
            throw failure('自媒体工作台参数无效。', 'BAD_ARGS');
          }
          return provider.run(config[name], { ...args, query: args.query?.trim(), limit: args.limit ?? 5 }, signal);
        },
      };
    },
  };
}

module.exports = { createWemediaWorkbenchActions, WEMEDIA_MATERIALS_TIMEOUT_MS };
