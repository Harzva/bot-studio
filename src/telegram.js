/**
 * Telegram Bot API 客户端（长轮询，不用任何 SDK）
 *
 * 只用 Node 18+ 的全局 fetch。所有方法都会把 Telegram 的错误描述翻成人话，
 * 因为排障时「Unauthorized」这种原文对用户没有任何帮助。
 *
 * apiBase 可覆盖（默认 https://api.telegram.org），测试时指向本地假服务器。
 */
'use strict';
const { fetchNetwork } = require('./network');

const DEFAULT_API = 'https://api.telegram.org';
const MAX_MESSAGE = 4000; // Telegram 上限 4096，留点余量给分段标记

function apiBase(opts) {
  return String((opts && opts.apiBase) || process.env.GROKBOT_TG_API || DEFAULT_API).replace(/\/+$/, '');
}

function describe(status, desc) {
  const d = String(desc || '');
  if (status === 401) return 'Token 无效或已被 BotFather 撤销，重新复制一次';
  if (status === 404) return '接口地址不对（检查 apiBase），或这个 Token 对应的 bot 不存在';
  if (status === 409) return '同一个 Token 在别处也在收消息（另一个实例开着？先关掉那边）';
  if (status === 429) return 'Telegram 限流了，稍等一会儿再试';
  if (/chat not found/i.test(d)) return '找不到这个会话（用户可能没先给 bot 发过消息）';
  if (/bot was blocked/i.test(d)) return '用户把 bot 拉黑了';
  if (/message is too long/i.test(d)) return '消息太长，Telegram 拒收（应分段发送）';
  if (status >= 500) return 'Telegram 服务端错误，稍后重试';
  return d || ('HTTP ' + status);
}

function netError(e) {
  const msg = String((e && e.message) || e);
  const cause = (e && e.cause) || {};
  const code = String(cause.code || (e && e.code) || '');
  const blob = msg + ' ' + String(cause.message || '') + ' ' + code;

  let human;
  if (/abort/i.test(msg) || code === 'ABORT_ERR') human = '请求已取消';
  else if (/bad port/i.test(blob)) human = '端口被浏览器安全策略拒绝，换一个端口';
  else if (code === 'ECONNREFUSED') human = '连不上 Telegram（连接被拒绝），检查网络或代理';
  else if (/ENOTFOUND|EAI_AGAIN/.test(blob)) human = '域名解析失败，检查网络或代理';
  else if (/TIMEOUT|timeout/i.test(blob)) human = '连接 Telegram 超时';
  else if (/CERT|SELF_SIGNED/.test(blob)) human = 'TLS 证书校验失败（可能有代理在中间）';
  else human = '网络错误：' + msg;

  const err = new Error(human);
  err.code = /已取消/.test(human) ? 'ABORTED' : 'NETWORK';
  return err;
}

async function call(token, method, params, opts) {
  if (!token) {
    const err = new Error('还没填 Telegram Bot Token');
    err.code = 'NO_TOKEN';
    throw err;
  }
  const timeoutMs = (opts && opts.timeoutMs) || 15000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const signal = opts && opts.signal;
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  let timedOut = false;
  clearTimeout(timer);
  const deadline = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  try {
    const res = await fetchNetwork(apiBase(opts) + '/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params || {}),
      signal: ctrl.signal
    });
    const reader = res.body && res.body.getReader();
    let content = '';
    let size = 0;
    const decoder = new TextDecoder('utf-8');
    if (reader) {
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 4 * 1024 * 1024) throw new Error('Telegram response exceeds 4 MiB');
          content += decoder.decode(part.value, { stream: true });
        }
        content += decoder.decode();
      } finally { try { await reader.cancel(); } catch (_) {} }
    }
    let json;
    try { json = JSON.parse(content); } catch (_) {
      const err = new Error('Telegram returned an invalid JSON response (HTTP ' + res.status + ')');
      err.code = 'BAD_RESPONSE'; err.status = res.status; throw err;
    }
    if (!res.ok || json.ok !== true) {
      const err = new Error(describe(res.status, json.description));
      err.code = 'TG_API'; err.status = res.status;
      err.retryAfter = json.parameters && json.parameters.retry_after;
      throw err;
    }
    return json.result;
  } catch (e) {
    const err = e.code === 'TG_API' || e.code === 'BAD_RESPONSE' ? e : netError(e);
    if (timedOut && !(signal && signal.aborted)) { err.message = 'Telegram request timed out'; err.code = 'TIMEOUT'; }
    err.message = String(err.message).split(token).join('[redacted]');
    throw err;
  } finally {
    clearTimeout(deadline);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** 校验 Token，返回 { id, username, first_name } */
async function getMe(token, opts) {
  const r = await call(token, 'getMe', {}, { ...opts, timeoutMs: 10000 });
  return { id: r.id, username: r.username || '', firstName: r.first_name || '' };
}

/**
 * 长轮询收消息。timeout 是 Telegram 侧挂起秒数（0 = 立即返回）。
 * fetch 超时必须比它长，否则每次都在服务端挂起时被我们自己掐断。
 */
async function getUpdates(token, opts) {
  const o = opts || {};
  const wait = typeof o.timeout === 'number' ? o.timeout : 25;
  const params = { timeout: wait, allowed_updates: o.allowedUpdates || ['message'] };
  if (typeof o.offset === 'number' && o.offset > 0) params.offset = o.offset;
  if (o.limit) params.limit = o.limit;
  const result = await call(token, 'getUpdates', params, {
    ...o,
    timeoutMs: (wait + 12) * 1000
  });
  return Array.isArray(result) ? result : [];
}

/** 把长文本切成若干段（优先在换行处切） */
function split(text, limit) {
  const cap = limit || MAX_MESSAGE;
  const s = String(text == null ? '' : text);
  if (s.length <= cap) return s ? [s] : [];
  const out = [];
  let rest = s;
  while (rest.length > cap) {
    let cut = rest.lastIndexOf('\n', cap);
    if (cut < cap * 0.6) cut = cap;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

/** 发消息，过长自动分段。返回最后一条消息对象 */
async function sendMessage(token, chatId, text, opts) {
  const parts = split(text);
  if (!parts.length) return null;
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    last = await call(token, 'sendMessage', {
      chat_id: chatId,
      text: parts[i],
      disable_web_page_preview: true
    }, { ...opts, timeoutMs: 15000 });
  }
  return last;
}

/** 「正在输入」状态，长回复时续命用 */
async function sendChatAction(token, chatId, action, opts) {
  try {
    await call(token, 'sendChatAction', {
      chat_id: chatId,
      action: action || 'typing'
    }, { ...opts, timeoutMs: 8000 });
    return true;
  } catch (e) {
    return false; // 状态类请求失败不值得打断主流程
  }
}

module.exports = {
  getMe,
  getUpdates,
  sendMessage,
  sendChatAction,
  split,
  call,
  DEFAULT_API,
  MAX_MESSAGE
};
