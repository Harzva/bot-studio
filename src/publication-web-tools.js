'use strict';

/**
 * Host-owned adapter for the two publication-facing web tools.
 *
 * The model never receives an arbitrary fetch capability. Its arguments are
 * strictly validated here and sent to DeepSeek's fixed search/fetch endpoints;
 * DeepSeek performs the actual network access. Errors and API keys stay in
 * this trusted host boundary.
 */

const { validateExternalTargetUrl, redactSecrets } = require('./deepseek-l2-tools');

const SEARCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/search';
const READ_ENDPOINT = 'https://api.deepseek.com/v1/tools/fetch';

const LIMITS = {
  queryMaxChars: 128,
  urlMaxChars: 2048,
  maxResults: 20,
  titleMaxChars: 200,
  snippetMaxChars: 1000,
  contentMaxChars: 50000,
  responseMaxBytes: 512 * 1024,
  timeoutMs: 20000
};

const PRIVATE_SUFFIXES = new Set([
  'localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp',
  'private', 'test', 'example', 'invalid', 'arpa'
]);

function failure(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidArgs(message) {
  return failure(message, 'PUBLISHED_WEB_INVALID_ARGS');
}

function plainObject(value) {
  return value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(value, keys) {
  if (!plainObject(value)) throw invalidArgs('参数必须是普通对象');
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw invalidArgs('参数字段不符合工具要求');
  }
  keys.forEach((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw invalidArgs('参数字段必须是普通值');
  });
}

function text(value, max, label) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw invalidArgs(label + '长度无效');
  }
  return value;
}

/** Public HTTPS DNS name only. No IP literal, credentials, port, or private/local suffix. */
function publicHttpsUrl(value) {
  const raw = text(value, LIMITS.urlMaxChars, 'URL');
  if (/[\u0000-\u0020\u007f]/u.test(raw)) throw invalidArgs('URL格式无效');
  let url;
  try { url = new URL(raw); }
  catch (_) { throw invalidArgs('URL格式无效'); }
  if (url.protocol !== 'https:') throw invalidArgs('仅支持HTTPS公开网页');
  if (url.username || url.password || (url.port && url.port !== '443') || url.hash || url.href.length > LIMITS.urlMaxChars) throw invalidArgs('URL包含不允许的部分');
  const host = url.hostname.toLowerCase();
  if (!host || host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) throw invalidArgs('URL主机必须是DNS域名');
  const labels = host.split('.');
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.includes('--'))) {
    throw invalidArgs('URL主机格式无效');
  }
  const suffix = labels[labels.length - 1];
  if (!/^[a-z]{2,63}$/.test(suffix) || PRIVATE_SUFFIXES.has(suffix)) throw invalidArgs('URL主机不是公开域名');
  try { validateExternalTargetUrl(url.href); }
  catch (_) { throw invalidArgs('URL包含不允许的部分'); }
  return url;
}

function validateSearchArgs(args) {
  exactKeys(args, ['query']);
  const query = text(args.query, LIMITS.queryMaxChars, '搜索词');
  if (!query.trim() || /[\u0000-\u001f\u007f]/u.test(query)) throw invalidArgs('搜索词格式无效');
  return { query };
}

function validateReadArgs(args) {
  exactKeys(args, ['url']);
  const url = publicHttpsUrl(args.url);
  return { url: url.href };
}

function linkedSignal(signal, timeoutMs, onTimeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
    onTimeout();
  }, timeoutMs);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  };
  return { signal: controller.signal, done };
}

async function readBounded(response, signal) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const body = await response.text();
    if (Buffer.byteLength(body) > LIMITS.responseMaxBytes) throw failure('网页工具响应过大', 'PUBLISHED_WEB_RESPONSE_TOO_LARGE');
    return body;
  }
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    bytes += value.byteLength;
    if (bytes > LIMITS.responseMaxBytes) {
      await reader.cancel().catch(() => {});
      throw failure('网页工具响应过大', 'PUBLISHED_WEB_RESPONSE_TOO_LARGE');
    }
    chunks.push(Buffer.from(value));
    signal.throwIfAborted();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}
const cleanTitle = title => clip(title, LIMITS.titleMaxChars).replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();

function normalizeSearch(payload) {
  if (!plainObject(payload) || !Array.isArray(payload.results)) {
    throw failure('网页搜索结果无效', 'PUBLISHED_WEB_INVALID_RESPONSE');
  }
  const results = payload.results.slice(0, LIMITS.maxResults).map(item => {
    if (!plainObject(item)) throw failure('网页搜索结果无效', 'PUBLISHED_WEB_INVALID_RESPONSE');
    let url;
    try { url = publicHttpsUrl(item.url).href; } catch (_) { return null; }
    if (url.length > LIMITS.urlMaxChars) return null;
    return {
      url,
      title: cleanTitle(item.title),
      snippet: clip(item.snippet, LIMITS.snippetMaxChars)
    };
  }).filter(Boolean);
  const sources = [];
  for (const item of results) {
    if (!sources.some(source => source.url === item.url)) sources.push({ url: item.url, title: item.title });
  }
  return { sources, results };
}

function normalizeRead(payload, requestedUrl) {
  if (!plainObject(payload) || typeof payload.title !== 'string' || typeof payload.content !== 'string' || !payload.content.trim()) {
    throw failure('网页读取结果无效或没有正文', 'PUBLISHED_WEB_INVALID_RESPONSE');
  }
  return {
    sources: [{ url: requestedUrl, title: cleanTitle(payload.title) }],
    content: clip(payload.content, LIMITS.contentMaxChars)
  };
}

function createPublicationWebTools({ getApiKey, fetchImpl = globalThis.fetch } = {}) {
  if (typeof getApiKey !== 'function') throw failure('缺少网页工具密钥提供器', 'PUBLISHED_WEB_NOT_CONFIGURED');
  if (typeof fetchImpl !== 'function') throw failure('缺少网页工具网络适配器', 'PUBLISHED_WEB_NOT_CONFIGURED');

  async function invoke(name, args, context = {}) {
    if (name === 'web_search') {
      const body = validateSearchArgs(args);
      return request(SEARCH_ENDPOINT, body, signal => normalizeSearch(signal.payload));
    }
    if (name === 'web_read') {
      const input = validateReadArgs(args);
      return request(READ_ENDPOINT, { url: input.url }, ({ payload }) => normalizeRead(payload, input.url));
    }
    throw invalidArgs('未知网页工具');

    async function request(endpoint, requestBody, complete) {
      if (context.signal?.aborted) throw failure('网页工具已停止', 'PUBLISHED_WEB_ABORTED');
      const apiKey = getApiKey();
      if (typeof apiKey !== 'string' || !apiKey) throw failure('网页工具未配置密钥', 'PUBLISHED_WEB_NOT_CONFIGURED');
      const linked = linkedSignal(context.signal, LIMITS.timeoutMs, () => {});
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + apiKey,
            'content-type': 'application/json'
          },
          body: JSON.stringify(requestBody),
          redirect: 'error',
          signal: linked.signal
        });
        if (!response || response.status < 200 || response.status >= 300) {
          response?.body?.cancel?.().catch(() => {});
          throw failure('网页工具暂时不可用', 'PUBLISHED_WEB_UNAVAILABLE');
        }
        const raw = await readBounded(response, linked.signal);
        let payload;
        try { payload = JSON.parse(raw); }
        catch (_) { throw failure('网页工具返回格式无效', 'PUBLISHED_WEB_INVALID_RESPONSE'); }
        linked.signal.throwIfAborted();
        return complete({ payload });
      } catch (error) {
        if (context.signal?.aborted) {
          const aborted = failure('网页工具已停止', 'PUBLISHED_WEB_ABORTED');
          aborted.cause = undefined;
          throw aborted;
        }
        if (error?.name === 'AbortError' || error?.code === 'PUBLISHED_WEB_ABORTED') {
          throw failure('网页工具超时或已停止', 'PUBLISHED_WEB_TIMEOUT');
        }
        if (error?.code && String(error.code).startsWith('PUBLISHED_WEB_')) throw error;
        throw failure('网页工具暂时不可用', 'PUBLISHED_WEB_UNAVAILABLE');
      } finally {
        linked.done();
      }
    }
  }

  return { invoke };
}

const TOOL_METAS = {
  web_search: {
    title: '搜索公开网页',
    desc: '通过固定的官方搜索服务查找公开网页，返回来源、标题和摘要；不能访问本机、内网或私有地址。',
    params: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: LIMITS.queryMaxChars } },
      required: ['query'],
      additionalProperties: false
    }
  },
  web_read: {
    title: '读取公开网页',
    desc: '通过固定的官方抓取服务读取一个公开HTTPS网页的主要文本；不携带Cookie，不能访问本机、内网或私有地址。',
    params: {
      type: 'object',
      properties: { url: { type: 'string', minLength: 1, maxLength: LIMITS.urlMaxChars } },
      required: ['url'],
      additionalProperties: false
    }
  }
};

function toolDefinitions(names, invoke) {
  if (!Array.isArray(names) || !names.length) throw invalidArgs('网页工具列表无效');
  if (typeof invoke !== 'function') throw invalidArgs('网页工具执行器无效');
  const seen = new Set();
  return names.map(name => {
    const meta = TOOL_METAS[name];
    if (!meta || seen.has(name)) throw invalidArgs('网页工具名称无效或重复');
    seen.add(name);
    return {
      name,
      title: meta.title,
      desc: meta.desc,
      risk: 'safe',
      params: meta.params,
      run: (args, _deps, context) => invoke(name, args, { signal: context?.signal })
    };
  });
}

const WEB_TOOL_NAMES = Object.freeze(['web_search', 'web_read']);

module.exports = {
  WEB_TOOL_NAMES,
  toolDefinitions,
  createPublicationWebTools
};
