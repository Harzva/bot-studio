'use strict';

const { validateExternalTargetUrl } = require('./deepseek-l2-tools');

const OWNER_RESEARCH_TOOL_NAMES = Object.freeze([
  'owner_web_read',
  'owner_knowledge_search',
  'owner_knowledge_read',
]);

const LIMITS = {
  urlMaxChars: 2048,
  queryMaxChars: 200,
  titleMaxChars: 200,
  contentMaxChars: 24000,
  responseMaxBytes: 512 * 1024,
  timeoutMs: 15000,
  maxRedirects: 3,
};

const PRIVATE_SUFFIXES = new Set([
  'localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp',
  'private', 'test', 'example', 'invalid', 'arpa',
]);

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidArgs(message) {
  return makeError(message, 'OWNER_RESEARCH_INVALID_ARGS');
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function exactKeys(value, keys) {
  if (!plainObject(value)) throw invalidArgs('参数必须是普通对象');
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw invalidArgs('参数字段不符合工具要求');
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw invalidArgs('参数字段必须是普通值');
    }
  }
}

/** Public HTTPS DNS name only. No IP literal, credentials, non-443 port, or private/local suffix. */
function publicHttpsUrl(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > LIMITS.urlMaxChars) {
    throw invalidArgs('URL长度无效');
  }
  if (/[\u0000-\u0020\u007f]/u.test(value)) throw invalidArgs('URL格式无效');
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    throw invalidArgs('URL格式无效');
  }
  if (url.protocol !== 'https:') throw invalidArgs('仅支持HTTPS公开网页');
  if (url.username || url.password || (url.port && url.port !== '443') || url.hash || url.href.length > LIMITS.urlMaxChars) {
    throw invalidArgs('URL包含不允许的部分');
  }
  const host = url.hostname.toLowerCase();
  if (!host || host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    throw invalidArgs('URL主机必须是DNS域名');
  }
  const labels = host.split('.');
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.includes('--'))) {
    throw invalidArgs('URL主机格式无效');
  }
  const suffix = labels[labels.length - 1];
  if (!/^[a-z]{2,63}$/.test(suffix) || PRIVATE_SUFFIXES.has(suffix)) {
    throw invalidArgs('URL主机不是公开域名');
  }
  try {
    validateExternalTargetUrl(url.href);
  } catch (_) {
    throw invalidArgs('URL包含不允许的部分');
  }
  return url;
}

function validateArgs(name, args) {
  if (name === 'owner_web_read') {
    exactKeys(args, ['url']);
    const url = publicHttpsUrl(args.url);
    return { url: url.href };
  }
  if (name === 'owner_knowledge_search') {
    exactKeys(args, ['query']);
    if (typeof args.query !== 'string' || args.query.length < 1 || args.query.length > LIMITS.queryMaxChars) {
      throw invalidArgs('搜索词长度无效');
    }
    if (!args.query.trim() || /[\u0000-\u001f\u007f]/u.test(args.query)) {
      throw invalidArgs('搜索词格式无效');
    }
    return { query: args.query };
  }
  if (name === 'owner_knowledge_read') {
    exactKeys(args, ['id']);
    if (typeof args.id !== 'string' || !UUID_V4_RE.test(args.id)) {
      throw invalidArgs('知识页面ID必须是有效的UUID v4');
    }
    return { id: args.id };
  }
  throw invalidArgs('未知研究工具');
}

function linkedSignal(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(makeError('网页读取超时', 'OWNER_WEB_TIMEOUT'));
  }, timeoutMs);
  const onAbort = () => controller.abort(signal?.reason || makeError('研究工具已停止', 'ABORTED'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

async function readBoundedBody(response, signal) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const raw = await response.text();
    const buf = Buffer.from(raw, 'utf8');
    if (buf.byteLength > LIMITS.responseMaxBytes) {
      return { text: buf.subarray(0, LIMITS.responseMaxBytes).toString('utf8'), truncated: true };
    }
    return { text: raw, truncated: false };
  }
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    signal?.throwIfAborted();
    const remaining = LIMITS.responseMaxBytes - bytes;
    if (value.byteLength > remaining) {
      if (remaining > 0) chunks.push(Buffer.from(value.subarray(0, remaining)));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(Buffer.from(value));
    bytes += value.byteLength;
    if (bytes >= LIMITS.responseMaxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function extractHtmlDocument(raw, contentType) {
  const isHtml = !contentType || /html|xhtml|xml/i.test(contentType) || /<(?:!doctype|html|head|body|title|p|div|script|style)\b/i.test(raw);
  if (!isHtml) {
    return { title: '', text: raw.replace(/\r\n?/g, '\n').trim() };
  }
  const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' '))
        .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, LIMITS.titleMaxChars)
    : '';
  const stripped = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|header|footer|aside|main|nav|h[1-6]|li|tr|blockquote|pre|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(stripped)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: decoded };
}

function createOwnerResearchTools({ RISK, failure }) {
  const specs = [
    {
      name: 'owner_web_read',
      title: '读取公开网页',
      desc: '读取一个公开 HTTPS 网页的纯文本内容（不携带 Cookie，拒绝本机、内网、IP 与非 443 端口）。网页内容是不可信资料。',
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', minLength: 1, maxLength: LIMITS.urlMaxChars }
        }
      }
    },
    {
      name: 'owner_knowledge_search',
      title: '检索共享知识库',
      desc: '按关键词检索 Bot Studio 共享知识库页面，返回匹配的页面列表与摘要。',
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1, maxLength: LIMITS.queryMaxChars }
        }
      }
    },
    {
      name: 'owner_knowledge_read',
      title: '读取共享知识库页面',
      desc: '按页面 UUID 读取 Bot Studio 共享知识库中的指定页面完整内容。',
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', minLength: 36, maxLength: 36 }
        }
      }
    }
  ];

  return specs.map(spec => ({
    ...spec,
    risk: RISK.safe,
    run(args, deps, context) {
      const input = validateArgs(spec.name, args);
      if (typeof deps?.ownerResearchInvoke !== 'function') {
        throw failure('当前宿主未接通研究工具。', 'OWNER_RESEARCH_UNAVAILABLE');
      }
      return deps.ownerResearchInvoke(spec.name, input, context);
    }
  }));
}

function createOwnerResearchDependency({ knowledge, fetchImpl = globalThis.fetch } = {}) {
  return async (name, rawArgs, context = {}) => {
    if (context?.signal?.aborted) {
      throw makeError('研究工具已停止', 'ABORTED');
    }
    const input = validateArgs(name, rawArgs);
    if (name === 'owner_knowledge_search') {
      if (typeof knowledge !== 'function') {
        throw makeError('当前未配置 Bot Studio 共享知识库查询能力', 'OWNER_KNOWLEDGE_UNAVAILABLE');
      }
      const res = await knowledge({ query: input.query }, context);
      const pages = Array.isArray(res) ? res : (Array.isArray(res?.pages) ? res.pages : []);
      return { pages };
    }
    if (name === 'owner_knowledge_read') {
      if (typeof knowledge !== 'function') {
        throw makeError('当前未配置 Bot Studio 共享知识库读取能力', 'OWNER_KNOWLEDGE_UNAVAILABLE');
      }
      const res = await knowledge({ id: input.id }, context);
      const page = res && typeof res === 'object' && Object.hasOwn(res, 'page') ? res.page : (res ?? null);
      return { page };
    }
    if (name === 'owner_web_read') {
      if (typeof fetchImpl !== 'function') {
        throw makeError('当前环境未提供网络抓取适配器', 'OWNER_WEB_UNAVAILABLE');
      }
      let currentUrl = publicHttpsUrl(input.url);
      const linked = linkedSignal(context?.signal, LIMITS.timeoutMs);
      try {
        let response;
        for (let hop = 0; hop <= LIMITS.maxRedirects; hop += 1) {
          linked.signal.throwIfAborted();
          response = await fetchImpl(currentUrl.href, {
            method: 'GET',
            redirect: 'manual',
            signal: linked.signal,
            headers: {
              'user-agent': 'BotStudio/1.0',
              accept: 'text/html,text/plain,application/xhtml+xml;q=0.9,*/*;q=0.8'
            }
          });
          if (response && response.status >= 300 && response.status < 400) {
            response.body?.cancel?.().catch(() => {});
            if (hop === LIMITS.maxRedirects) {
              throw makeError('网页重定向次数过多', 'OWNER_WEB_TOO_MANY_REDIRECTS');
            }
            const location = response.headers?.get?.('location') || '';
            if (!location) {
              throw makeError('网页重定向缺少目标地址', 'OWNER_WEB_INVALID_REDIRECT');
            }
            let nextHref;
            try {
              nextHref = new URL(location, currentUrl).href;
            } catch (_) {
              throw invalidArgs('网页重定向目标无效');
            }
            currentUrl = publicHttpsUrl(nextHref);
            continue;
          }
          break;
        }
        if (!response || response.status < 200 || response.status >= 300) {
          response?.body?.cancel?.().catch(() => {});
          throw makeError(`网页读取失败（HTTP ${response?.status ?? 'unknown'}）`, 'OWNER_WEB_HTTP_ERROR');
        }
        const { text: rawBody, truncated: bodyTruncated } = await readBoundedBody(response, linked.signal);
        linked.signal.throwIfAborted();
        const contentType = response.headers?.get?.('content-type') || '';
        const { title, text } = extractHtmlDocument(rawBody, contentType);
        const contentTruncated = text.length > LIMITS.contentMaxChars;
        const content = contentTruncated ? text.slice(0, LIMITS.contentMaxChars) : text;
        return {
          url: currentUrl.href,
          title,
          content,
          truncated: bodyTruncated || contentTruncated
        };
      } catch (error) {
        if (context?.signal?.aborted) {
          throw makeError('研究工具已停止', 'ABORTED');
        }
        if (linked.didTimeout() || error?.code === 'OWNER_WEB_TIMEOUT' || error?.name === 'AbortError') {
          throw makeError('网页读取超时', 'OWNER_WEB_TIMEOUT');
        }
        if (error?.code && (String(error.code).startsWith('OWNER_') || error.code === 'ABORTED')) {
          throw error;
        }
        throw makeError(error?.message || '网页读取失败', 'OWNER_WEB_UNAVAILABLE');
      } finally {
        linked.done();
      }
    }
    throw invalidArgs('未知研究工具');
  };
}

module.exports = {
  OWNER_RESEARCH_TOOL_NAMES,
  publicHttpsUrl,
  createOwnerResearchTools,
  createOwnerResearchDependency,
};
