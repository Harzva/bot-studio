/** OpenAI compatible requests with bounded bodies, cancellation and complete SSE responses. */
'use strict';
const { fetchNetwork } = require('./network');

const DEFAULT_BASE_URL = 'https://api.x.ai/v1';
const DEFAULT_MODEL = 'grok-4';
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_EVENT_CHARS = 1024 * 1024;

function endpoint(baseUrl, suffix) {
  const base = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  let url;
  try { url = new URL(base + suffix); } catch (_) { throw failure('Base URL 格式不正确', 'INVALID_URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw failure('Base URL 只支持不含账号密码的 http / https 地址', 'INVALID_URL');
  }
  return url.toString();
}

function failure(message, code) { const error = new Error(message); error.code = code; return error; }
function redact(value, key) {
  let text = String(value == null ? '' : value);
  if (key) text = text.split(String(key)).join('[已隐藏]');
  return text.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]').slice(0, 300);
}
function apiError(status, detail, key) {
  const map = {
    400: '请求被拒绝（参数或模型不支持）', 401: 'API Key 无效或已过期',
    403: '这个 Key 没有访问该模型的权限', 404: '接口地址或模型不存在，检查 Base URL',
    429: '触发限流或额度不足，稍后再试', 500: '模型服务内部错误',
    502: '网关错误（上游不可达）', 503: '模型服务暂不可用'
  };
  let value = detail;
  try { value = typeof value === 'string' ? JSON.parse(value) : value; } catch (_) {}
  let tail = value && typeof value === 'object' ? ((value.error && (value.error.message || value.error)) || value.message || '') : value;
  if (typeof tail !== 'string') tail = JSON.stringify(tail || '');
  const err = failure((map[status] || (status ? 'HTTP ' + status : '模型服务返回错误')) + (tail ? ' · ' + redact(tail, key) : ''), 'API_ERROR');
  if (status) err.status = status;
  return err;
}
function networkError(e) {
  if (e && ['API_ERROR', 'INVALID_RESPONSE', 'RESPONSE_TOO_LARGE', 'STREAM_INCOMPLETE', 'ABORTED', 'TIMEOUT', 'INVALID_URL'].includes(e.code)) return e;
  const cause = (e && e.cause) || {};
  const code = String(cause.code || (e && e.code) || '');
  const blob = String((e && e.message) || '') + ' ' + String(cause.message || '') + ' ' + code;
  let human;
  if (/abort/i.test(blob) || code === 'ABORT_ERR') return failure('已取消', 'ABORTED');
  if (/bad port/i.test(blob)) human = '端口被拒绝（属于安全策略禁止的端口），换一个端口';
  else if (code === 'ECONNREFUSED') human = '连接被拒绝：这个地址没在监听，检查 Base URL 与端口';
  else if (/ENOTFOUND|EAI_AGAIN/.test(blob)) human = '域名解析失败，检查网络或 Base URL';
  else if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT/.test(blob)) human = '连接超时，网络或网关没响应';
  else if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(blob)) human = 'TLS 证书校验失败，检查网关证书';
  else if (/ECONNRESET|UND_ERR_SOCKET/.test(blob)) human = '连接被中途断开，稍后重试';
  else human = '网络请求失败，请检查网络、Base URL 或代理后重试';
  return failure(human, 'NETWORK');
}

// One deadline covers both response headers and the entire body. Always remove listeners/timers.
function requestScope(opts) {
  const ctrl = new AbortController();
  const external = opts.signal;
  let reason = '';
  const abort = (kind) => { if (!reason) { reason = kind; ctrl.abort(); } };
  const onAbort = () => abort('ABORTED');
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener('abort', onAbort, { once: true });
  }
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => abort('TIMEOUT'), timeoutMs);
  const check = () => { if (reason) throw failure(reason === 'TIMEOUT' ? '模型请求超时，请稍后重试' : '已取消', reason); };
  return {
    signal: ctrl.signal, check,
    error: (e) => { try { check(); } catch (err) { return err; } return networkError(e); },
    dispose: () => { clearTimeout(timer); if (external) external.removeEventListener('abort', onAbort); }
  };
}
function validate(opts) {
  if (!opts.apiKey) throw failure('未配置 API Key', 'NO_KEY');
  if (!Array.isArray(opts.messages) || !opts.messages.length) throw failure('没有可发送的消息', 'NO_MESSAGES');
}
async function readText(res, scope, maxBytes) {
  if (!res.body) throw failure('模型服务没有返回响应内容', 'INVALID_RESPONSE');
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) { try { await res.body.cancel(); } catch (_) {} throw failure('模型响应过大，已停止接收', 'RESPONSE_TOO_LARGE'); }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      scope.check();
      const part = await reader.read();
      scope.check();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw failure('模型响应过大，已停止接收', 'RESPONSE_TOO_LARGE');
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try { await reader.cancel(); } catch (_) {}
    try { reader.releaseLock(); } catch (_) {}
  }
}
function parseJson(text, key) {
  let json;
  try { json = JSON.parse(text); } catch (_) { throw failure('模型服务返回了无效 JSON，请检查 Base URL 或网关', 'INVALID_RESPONSE'); }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw failure('模型服务返回的 JSON 格式不正确', 'INVALID_RESPONSE');
  if (json.error) throw apiError(0, json, key);
  return json;
}
async function post(opts, scope, stream) {
  scope.check();
  return fetchNetwork(endpoint(opts.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey, Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify({
      model: opts.model || DEFAULT_MODEL, messages: opts.messages, stream,
      ...(Array.isArray(opts.tools) && opts.tools.length ? { tools: opts.tools, tool_choice: opts.toolChoice || 'auto' } : {}),
      ...(Number.isFinite(opts.temperature) ? { temperature: opts.temperature } : (!stream ? { temperature: 0.2 } : {})),
      ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : (!stream ? { max_tokens: 512 } : {})),
      // 不显式要，流式响应通常一条 usage 都不给 —— 那就没法记账。
      ...(stream && opts.includeUsage !== false ? { stream_options: { include_usage: true } } : {})
    }), signal: scope.signal
  });
}

/** A partial stream is never returned as a successful answer. */
async function streamChat(opts = {}) {
  validate(opts);
  const scope = requestScope(opts);
  let reader;
  // 一段流读到底。抽出来是因为 stream_options 被网关拒绝时要换一份请求体重来一次，
  // 而「怎么读流」只有一份实现。
  const consume = async (res) => {
    if (/application\/json/i.test(res.headers.get('content-type') || '')) {
      parseJson(await readText(res, scope, MAX_JSON_BYTES), opts.apiKey);
      throw failure('模型服务未返回流式内容，请检查网关是否支持 stream', 'INVALID_RESPONSE');
    }
    if (!res.body) throw failure('模型服务没有返回响应内容', 'INVALID_RESPONSE');
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '', usage = null, buffer = '', eventData = [], eventType = '', eventSize = 0, bytes = 0, done = false;
    const handleEvent = () => {
      const payload = eventData.join('\n').trim();
      const isError = eventType === 'error';
      eventData = []; eventType = ''; eventSize = 0;
      if (!payload) { if (isError) throw apiError(0, '流式服务报告错误', opts.apiKey); return; }
      if (payload === '[DONE]' && !isError) { done = true; return; }
      let json;
      try { json = JSON.parse(payload); } catch (_) {
        if (isError) throw apiError(0, payload, opts.apiKey);
        throw failure('模型流包含无效数据，请重试或检查网关', 'INVALID_RESPONSE');
      }
      if (isError || (json && json.error)) throw apiError(0, json, opts.apiKey);
      if (!json || typeof json !== 'object') throw failure('模型流数据格式不正确', 'INVALID_RESPONSE');
      if (json.usage) usage = json.usage;
      const choice = json.choices && json.choices[0];
      if (!choice) return;
      const piece = choice.delta && choice.delta.content;
      if (typeof piece === 'string' && piece) { text += piece; if (typeof opts.onDelta === 'function') opts.onDelta(piece); scope.check(); }
      if (choice.finish_reason != null) done = true;
    };
    const handleLine = (line) => {
      line = line.replace(/\r$/, '');
      if (!line) { handleEvent(); return; }
      if (line[0] === ':') return;
      const separator = line.indexOf(':');
      const field = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
      if (field === 'event') eventType = value;
      if (field === 'data') { eventData.push(value); eventSize += value.length; }
      if (eventSize > MAX_EVENT_CHARS) throw failure('模型流数据块过大，已停止接收', 'RESPONSE_TOO_LARGE');
    };
    while (!done) {
      scope.check();
      const chunk = await reader.read();
      scope.check();
      if (chunk.done) {
        buffer += decoder.decode();
        if (buffer) handleLine(buffer);
        if (!done && eventData.length) handleEvent();
        break;
      }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_STREAM_BYTES) throw failure('模型响应过大，已停止接收', 'RESPONSE_TOO_LARGE');
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline;
      while (!done && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); handleLine(line);
      }
      if (buffer.length > MAX_EVENT_CHARS) throw failure('模型流数据块过大，已停止接收', 'RESPONSE_TOO_LARGE');
    }
    scope.check();
    if (!done) throw failure('模型响应提前结束，回答未完成，请重试', 'STREAM_INCOMPLETE');
    return { text, usage, model: opts.model || DEFAULT_MODEL };
  };

  try {
    const res = await post(opts, scope, true);
    if (!res.ok) {
      const body = await readText(res, scope, MAX_JSON_BYTES);
      // 少数网关把 stream_options 当未知字段直接拒。只对这一类明确的 4xx 去掉字段重试一次，
      // 不拿重试掩盖鉴权失败、限流或模型不存在。
      if (opts.includeUsage !== false && [400, 422, 501].includes(res.status) && /stream_options|include_usage/i.test(body)) {
        const retry = await post({ ...opts, includeUsage: false }, scope, true);
        if (!retry.ok) throw apiError(retry.status, await readText(retry, scope, MAX_JSON_BYTES), opts.apiKey);
        return await consume(retry);
      }
      throw apiError(res.status, body, opts.apiKey);
    }
    return await consume(res);
  } catch (e) { throw scope.error(e); }
  finally {
    if (reader) { try { await reader.cancel(); } catch (_) {} try { reader.releaseLock(); } catch (_) {} }
    scope.dispose();
  }
}

async function chatOnce(opts = {}, messages, extra = {}) {
  if (Array.isArray(messages)) opts = { ...opts, ...extra, messages };
  validate(opts);
  const scope = requestScope(opts);
  try {
    const res = await post(opts, scope, false);
    const text = await readText(res, scope, MAX_JSON_BYTES);
    if (!res.ok) throw apiError(res.status, text, opts.apiKey);
    const json = parseJson(text, opts.apiKey);
    const choice = json.choices && json.choices[0];
    const message = choice && choice.message;
    const calls = message && message.tool_calls;
    if (!message || (calls != null && !Array.isArray(calls)) ||
        (typeof message.content !== 'string' && !(message.content == null && Array.isArray(calls) && calls.length))) {
      throw failure('模型服务没有返回有效的回答内容', 'INVALID_RESPONSE');
    }
    if (choice.finish_reason === 'length') throw failure('模型回答达到输出上限，工具请求未完整返回，请调整任务或输出上限', 'STREAM_INCOMPLETE');
    if (calls && calls.some((call) => !call || !call.function || typeof call.function.name !== 'string' || typeof call.function.arguments !== 'string')) {
      throw failure('模型服务返回了无效的工具调用', 'INVALID_RESPONSE');
    }
    const content = typeof message.content === 'string' ? message.content : '';
    const tool_calls = calls || [];
    // Thinking tool protocols require this exact field on later requests. It is
    // protocol state only: callers display/persist text, never the raw message.
    const reasoning = typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {};
    return { text: content, message: { role: 'assistant', content, tool_calls, ...reasoning }, tool_calls, usage: json.usage || null, model: json.model || opts.model || DEFAULT_MODEL };
  } catch (e) { throw scope.error(e); }
  finally { scope.dispose(); }
}

async function testConnection(opts = {}) {
  const started = Date.now();
  if (!opts.apiKey) return { ok: false, message: '还没有填 API Key', ms: 0 };
  const scope = requestScope(opts);
  try {
    scope.check();
    const res = await fetchNetwork(endpoint(opts.baseUrl, '/models'), { headers: { Authorization: 'Bearer ' + opts.apiKey }, signal: scope.signal });
    const text = await readText(res, scope, MAX_JSON_BYTES);
    if (res.ok) {
      const json = parseJson(text, opts.apiKey);
      if (!Array.isArray(json.data)) throw failure('模型列表格式不正确，请检查 Base URL 或网关', 'INVALID_RESPONSE');
      const models = json.data.map((m) => m && m.id).filter((id) => typeof id === 'string');
      return { ok: true, message: '连接正常' + (models.length ? ' · 可用模型 ' + models.length + ' 个' : ''), models, ms: Date.now() - started };
    }
    if (res.status !== 404) throw apiError(res.status, text, opts.apiKey);
    // The fallback shares the original deadline and external cancellation.
    const r = await chatOnce({ ...opts, signal: scope.signal, model: opts.model || DEFAULT_MODEL, messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 });
    scope.check();
    return { ok: true, message: '连接正常（通过一次最小对话验证）', models: [r.model], ms: Date.now() - started };
  } catch (e) { const err = scope.error(e); return { ok: false, message: err.message, code: err.code, ms: Date.now() - started }; }
  finally { scope.dispose(); }
}

module.exports = { streamChat, chatOnce, testConnection, DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_TIMEOUT_MS };
