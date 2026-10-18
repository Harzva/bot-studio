'use strict';

/**
 * 群机器人 webhook 连接器：企业微信群机器人 / 钉钉群机器人 / 飞书群机器人 / 通用 JSON。
 *
 * 为什么先做这一类（而不是继续堆 Telegram）：
 * - 国内应用里，只有「群机器人 webhook」既不需要注册企业应用、也不需要管理员审批就能发消息，
 *   用户复制一条地址就能把 Bot 的结论推到群里；
 * - 它只能发不能收，所以能力声明必须诚实：capabilities.inbound = false，
 *   start() 直接说明「这个渠道收不到消息」，而不是假装连上了。
 *
 * 口径（与仓库其它模块一致）：
 * - 不读环境变量、不碰 fs、不碰 Electron；fetch 与 sleep 由外部注入。
 * - 错误一律中文 + code；webhook 地址里的 key/token 参数绝不回显，也不写日志。
 * - 失败不吞：部分发送成功时如实报告「发了几段、卡在第几段」。
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const PLATFORMS = {
  wecom: {
    label: '企业微信群机器人',
    byteLimit: 2048,
    build: (text) => ({ msgtype: 'text', text: { content: text } }),
    // 企业微信正常返回 errcode:0；其余都是业务错误（地址失效、被移出群、触发频率限制…）
    result: (body) => {
      const code = body && (body.errcode === undefined ? 0 : body.errcode);
      if (Number(code) === 0) return { ok: true };
      return { ok: false, code: 'E_WEBHOOK_BUSINESS', message: '企业微信拒绝了这条消息：' + text(body.errmsg, code) };
    },
  },
  dingtalk: {
    label: '钉钉群机器人',
    byteLimit: 20000,
    build: (text) => ({ msgtype: 'text', text: { content: text } }),
    result: (body) => {
      const code = body && (body.errcode === undefined ? 0 : body.errcode);
      if (Number(code) === 0) return { ok: true };
      return { ok: false, code: 'E_WEBHOOK_BUSINESS', message: '钉钉拒绝了这条消息：' + text(body.errmsg, code) };
    },
  },
  feishu: {
    label: '飞书群机器人',
    byteLimit: 30000,
    build: (text) => ({ msg_type: 'text', content: { text } }),
    result: (body) => {
      const code = body && (body.code === undefined ? 0 : body.code);
      if (Number(code) === 0) return { ok: true };
      return { ok: false, code: 'E_WEBHOOK_BUSINESS', message: '飞书拒绝了这条消息：' + text(body.msg, code) };
    },
  },
  generic: {
    label: '通用 webhook（JSON）',
    byteLimit: 8000,
    build: (text) => ({ text }),
    result: () => ({ ok: true }),
  },
};

function text(value, code) {
  const reason = typeof value === 'string' && value.trim() ? value.trim() : '没有给出原因';
  return reason + (code === undefined || code === 0 ? '' : '（code=' + code + '）');
}

/** 只保留协议、主机与路径：webhook 地址的 key 常在 query 里，任何回显都可能泄密。 */
function publicUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.origin + url.pathname;
  } catch (_) {
    return '(地址无法解析)';
  }
}

function parseUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); }
  catch (_) { return { ok: false, code: 'E_WEBHOOK_URL', message: 'Webhook 地址格式不对，应以 https:// 开头' }; }
  if (url.username || url.password) {
    return { ok: false, code: 'E_WEBHOOK_URL', message: 'Webhook 地址不能带账号密码' };
  }
  if (url.protocol === 'https:') return { ok: true, url };
  // 只有回环地址允许 http：本机桥接与测试用，公网明文一律拒绝。
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return { ok: true, url };
  return { ok: false, code: 'E_WEBHOOK_URL', message: 'Webhook 地址必须是 https（只有本机地址可以用 http）' };
}

function byteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

/** 按 UTF-8 字节切分，不切断多字节字符（中文、emoji 都不能切坏）。 */
function splitByBytes(value, limit) {
  const source = String(value == null ? '' : value);
  if (!source) return [];
  const cap = Number.isFinite(limit) && limit > 0 ? limit : 2048;
  const parts = [];
  let current = '';
  let bytes = 0;
  for (const ch of source) {
    const size = byteLength(ch);
    if (bytes + size > cap) {
      parts.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  if (current) parts.push(current);
  return parts;
}

function define(id) {
  const platform = PLATFORMS[id];
  return {
    id,
    label: platform.label,
    capabilities: { inbound: false, outbound: true, media: false },
    fields: [
      { key: 'url', label: 'Webhook 地址', required: true, secret: true,
        hint: id === 'generic' ? '任意接收 JSON 的地址' : '从群设置里复制，别发到公开渠道' },
    ],
  };
}

function definitions() {
  return Object.keys(PLATFORMS).map(define);
}

function validate(id, config) {
  const platform = PLATFORMS[id];
  if (!platform) return { ok: false, errors: { platform: '不支持的连接器：' + id } };
  const parsed = parseUrl(config && config.url);
  if (!parsed.ok) return { ok: false, errors: { url: parsed.message } };
  return { ok: true, errors: {} };
}

function failure(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

/**
 * @param {string} id 平台标识
 * @param {{url:string}} config 地址（含 key/token，只在这里出现）
 * @param {{fetchImpl?:Function, sleep?:Function, retries?:number, timeoutMs?:number, backoffMs?:number}} options
 */
function create(id, config = {}, options = {}) {
  const platform = PLATFORMS[id];
  if (!platform) {
    const error = new Error('不支持的连接器：' + id);
    error.code = 'E_CONNECTOR_UNKNOWN';
    throw error;
  }
  const parsed = parseUrl(config.url);
  const fetchImpl = options.fetchImpl || (globalThis.fetch ? globalThis.fetch.bind(globalThis) : null);
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const retries = Number.isFinite(options.retries) && options.retries >= 0 ? options.retries : 2;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000;
  const backoffMs = Number.isFinite(options.backoffMs) && options.backoffMs >= 0 ? options.backoffMs : 400;

  async function once(part) {
    if (!fetchImpl) return failure('E_WEBHOOK_NETWORK', '当前环境没有可用的网络通道');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(parsed.url.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(platform.build(part)),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      const aborted = error && (error.name === 'AbortError' || error.code === 'ABORTED');
      return failure(aborted ? 'E_WEBHOOK_TIMEOUT' : 'E_WEBHOOK_NETWORK',
        aborted ? '发送超时（' + publicUrl(parsed.url) + '）' : '连不上 ' + publicUrl(parsed.url) + '，检查网络或地址');
    } finally {
      clearTimeout(timer);
    }
    const status = Number(response && response.status);
    let body = null;
    try { body = await response.json(); } catch (_) { body = null; }
    if (status === 429 || status >= 500) {
      const retryAfter = Number(response.headers && response.headers.get && response.headers.get('retry-after'));
      return failure('E_WEBHOOK_HTTP', '对方暂时不可用（HTTP ' + status + '），可以稍后重试',
        { retryable: true, retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0 });
    }
    if (status < 200 || status >= 300) {
      return failure('E_WEBHOOK_HTTP', '发送被拒绝（HTTP ' + status + '，' + publicUrl(parsed.url) + '）');
    }
    if (!body || typeof body !== 'object') {
      // 通用 webhook 只要求 2xx；有 JSON 的平台才判定业务码。
      if (id === 'generic') return { ok: true };
      return failure('E_WEBHOOK_BODY', '对方返回的不是 JSON，无法确认消息真的发出去了');
    }
    return platform.result(body);
  }

  async function send(input) {
    const content = typeof input === 'string' ? input : input && input.text;
    if (!content || !String(content).trim()) return failure('E_WEBHOOK_EMPTY', '内容为空，没有发送');
    if (!parsed.ok) return failure(parsed.code, parsed.message);
    const parts = splitByBytes(String(content), platform.byteLimit);
    for (let index = 0; index < parts.length; index += 1) {
      let result = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        result = await once(parts[index]);
        if (result.ok || !result.retryable) break;
        if (attempt === retries) break;
        const wait = result.retryAfterMs > 0 ? Math.min(result.retryAfterMs, 5000) : backoffMs * Math.pow(2, attempt);
        if (wait > 0) await sleep(wait);
      }
      if (!result.ok) {
        return { ...result, sentParts: index, totalParts: parts.length };
      }
    }
    return { ok: true, message: parts.length > 1 ? '已分段发送到' + platform.label + '（' + parts.length + ' 段）' : '已发送到' + platform.label,
      parts: parts.length, platform: id };
  }

  return {
    id,
    label: platform.label,
    capabilities: { inbound: false, outbound: true, media: false },
    validate: () => validate(id, config),
    /** 群机器人没有「账号」概念：能发一次就算通。这里只做地址合法性判断，不发消息。 */
    async probe() {
      if (!parsed.ok) return failure(parsed.code, parsed.message);
      return { ok: true, message: '地址格式可用（群机器人没有账号可查，发一条才算真通）', name: platform.label };
    },
    send,
    /** 诚实降级：这个渠道只能发不能收。 */
    async start() {
      return failure('E_CONNECTOR_INBOUND', platform.label + '只能发消息，收不到消息；需要双向对话请用 Telegram 或自建节点');
    },
    async stop() {},
    status() {
      return { state: 'ready', inbound: false, outbound: true, target: parsed.ok ? publicUrl(parsed.url) : '' };
    },
  };
}

module.exports = { PLATFORMS, definitions, validate, create, splitByBytes, parseUrl, publicUrl, byteLength };
