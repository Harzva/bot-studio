/** OpenAI compatible requests with bounded bodies, cancellation and complete SSE responses. */
'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { fetchNetwork } = require('./network');
const { normalizeCatalogEntry } = require('./model-capabilities');

const DEFAULT_BASE_URL = 'https://api.x.ai/v1';
const DEFAULT_MODEL = 'grok-4';
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_EVENT_CHARS = 1024 * 1024;
const modelRequests = new AsyncLocalStorage();
const modelRequestReceipts = new WeakMap();
const modelOutputLimits = new WeakSet();
const statelessModelFailures = new WeakSet();
const STATELESS_PRE_REQUEST_CODES = new Set(['NO_KEY', 'INVALID_URL', 'NO_MESSAGES']);
const STATELESS_SINGLE_CALL_CODES = new Set(['MODEL_OUTPUT_LIMIT', 'STREAM_INCOMPLETE', 'API_ERROR', 'INVALID_RESPONSE', 'RESPONSE_TOO_LARGE', 'NETWORK', 'TIMEOUT']);

// The dispatch lease can observe a callback that may itself try several
// providers. A terminal from one HTTP request cannot certify another request.
function observeModelRequest(signal, callback) {
  const receipt = Object.freeze({});
  const observation = { signal, requests: 0, redirected: false, outputLimit: null, statelessFailure: null };
  modelRequestReceipts.set(receipt, observation);
  return { receipt, result: modelRequests.run(observation, callback) };
}
function markStatelessFailure(error) {
  const observation = modelRequests.getStore();
  if (!error || !observation || observation.redirected || (observation.signal && observation.signal.aborted)) return error;
  const code = error.code;
  const validCount = STATELESS_PRE_REQUEST_CODES.has(code)
    ? observation.requests === 0
    : (STATELESS_SINGLE_CALL_CODES.has(code) && observation.requests === 1);
  if (!validCount) return error;
  statelessModelFailures.add(error);
  if (!observation.statelessFailure) observation.statelessFailure = error;
  return error;
}
const isModelOutputLimit = error => modelOutputLimits.has(error);
function isSingleModelOutputLimit(signal, receipt, error) {
  const observation = modelRequestReceipts.get(receipt);
  return isModelOutputLimit(error) && !!observation && observation.signal === signal && observation.requests === 1 &&
    !observation.redirected && observation.outputLimit === error;
}
const isStatelessModelFailure = error => statelessModelFailures.has(error);
function isSingleStatelessModelFailure(signal, receipt, error) {
  const observation = modelRequestReceipts.get(receipt);
  if (!isStatelessModelFailure(error) || !observation || observation.signal !== signal || observation.redirected || observation.statelessFailure !== error) return false;
  return STATELESS_PRE_REQUEST_CODES.has(error.code) ? observation.requests === 0 : observation.requests === 1;
}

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
  if (e && /^HEALTH_[A-Z_]+$/.test(e.code || '')) return e;
  if (e && ['API_ERROR', 'INVALID_RESPONSE', 'RESPONSE_TOO_LARGE', 'STREAM_INCOMPLETE', 'MODEL_OUTPUT_LIMIT', 'ABORTED', 'TIMEOUT', 'INVALID_URL'].includes(e.code)) return e;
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
  const finalizers = [];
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
    // Stop a received but unconsumed response after an owner-side failure.
    // Keep that original failure instead of replacing it with ABORTED.
    cancelTransport: () => ctrl.abort(),
    onDispose: (fn) => finalizers.push(fn),
    error: (e) => { try { check(); } catch (err) { return markStatelessFailure(err); } return markStatelessFailure(networkError(e)); },
    dispose: () => {
      clearTimeout(timer); if (external) external.removeEventListener('abort', onAbort);
      for (const finalize of finalizers.splice(0)) finalize();
    }
  };
}
function validate(opts) {
  if (!opts.apiKey) throw markStatelessFailure(failure('未配置 API Key', 'NO_KEY'));
  if (!Array.isArray(opts.messages) || !opts.messages.length) throw markStatelessFailure(failure('没有可发送的消息', 'NO_MESSAGES'));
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
function reportedTokenUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const usage = {};
  // Fixed provider counters only: missing/invalid counts stay unknown. Never
  // derive totals or attach response text, reasoning, keys or arbitrary fields.
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    if (Object.hasOwn(raw, key) && Number.isSafeInteger(raw[key]) && raw[key] >= 0) usage[key] = raw[key];
  }
  return Object.keys(usage).length ? usage : undefined;
}
function outputLimit(rawUsage) {
  const error = failure('模型回答达到输出上限，本轮回复未完成', 'MODEL_OUTPUT_LIMIT');
  error.finishReason = 'length';
  const usage = reportedTokenUsage(rawUsage);
  if (usage) error.usage = usage;
  modelOutputLimits.add(error);
  const observation = modelRequests.getStore();
  if (observation) observation.outputLimit = error;
  return error;
}
async function post(opts, scope, stream) {
  scope.check();
  const url = endpoint(opts.baseUrl, '/chat/completions');
  const request = {
    method: 'POST',
    ...(opts.rejectRedirect === true ? { redirect: 'error' } : {}),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + opts.apiKey, Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify({
      model: opts.model || DEFAULT_MODEL, messages: opts.messages, stream,
      ...(Array.isArray(opts.tools) && opts.tools.length ? { tools: opts.tools, tool_choice: opts.toolChoice || 'auto' } : {}),
      ...(Number.isFinite(opts.temperature) ? { temperature: opts.temperature } : (!stream ? { temperature: 0.2 } : {})),
      ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : (!stream ? { max_tokens: 512 } : {})),
      ...(stream && opts.includeUsage === true ? { stream_options: { include_usage: true } } : {})
    }), signal: scope.signal
  };
  const send = async () => {
    const observation = modelRequests.getStore();
    if (observation) observation.requests++;
    const response = await fetchNetwork(url, request);
    if (observation && response.redirected) observation.redirected = true;
    return response;
  };
  const probe = opts.healthProbe;
  if (!probe) return send();
  const boundary = probe.requestBoundary;
  if (!boundary || ['reserve', 'beforeSend', 'confirmSent', 'markUnknown', 'releaseUnsent', 'finish']
    .some(name => typeof boundary[name] !== 'function')) throw failure('健康检测请求边界未就绪', 'HEALTH_BOUNDARY_REQUIRED');
  // URL/body/headers can be rejected before a transport exists. These local
  // failures must not be recorded as an HTTP request or an uncertain dispatch.
  new Headers(request.headers);
  const attemptId = boundary.reserve({ kind: probe.kind });
  scope.onDispose(() => boundary.finish(attemptId));
  let enteredTransport = false, response;
  try {
    scope.check();
    boundary.beforeSend(attemptId);
    enteredTransport = true;
    response = await send();
    boundary.confirmSent(attemptId);
    return response;
  } catch (error) {
    if (!enteredTransport) {
      boundary.releaseUnsent(attemptId, { reason: scope.signal.aborted ? 'aborted_before_send' : 'admission_fenced' });
    } else if (!response) {
      // A rejected transport cannot generally prove that the upstream did not
      // receive the request. Keep the reservation charged and distinguish it
      // from HTTP-confirmed requests; no automatic retry is added here.
      boundary.markUnknown(attemptId);
    } else {
      // confirmSent can fail after headers arrive. post then owns this body:
      // no caller can consume/cancel it. Abort and await cancellation before
      // scope.dispose releases the scheduler's active request tracking.
      scope.cancelTransport();
      if (response.body) { try { await response.body.cancel(); } catch (_) {} }
    }
    throw error;
  }
}


// Tool streaming shares transport/framing with plain streaming, but retains the
// exact assistant protocol message required by the ordinary authorized tool loop.
function toolStreamState(opts, scope) {
  let text = '', reasoning = '', reasoningSeen = false, contentSeen = false, usage = null, model = opts.model || DEFAULT_MODEL, finishReason = null, characters = 0;
  const calls = new Map();
  const invalid = () => { throw failure('模型流返回了无效或未完成的工具协议', 'INVALID_RESPONSE'); };
  const append = (previous, piece, limit = MAX_JSON_BYTES) => {
    if (typeof piece !== 'string') invalid();
    characters += piece.length;
    if (characters > MAX_JSON_BYTES || previous.length + piece.length > limit) throw failure('模型响应过大，已停止接收', 'RESPONSE_TOO_LARGE');
    return previous + piece;
  };
  return {
    accept(json, choice) {
      if (json.usage != null) {
        if (typeof json.usage !== 'object' || Array.isArray(json.usage)) invalid();
        usage = json.usage;
      }
      if (typeof json.model === 'string' && json.model) model = json.model;
      if (!choice) return;
      const delta = choice.delta;
      if (delta != null && (typeof delta !== 'object' || Array.isArray(delta))) invalid();
      if (finishReason != null && (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length)) invalid();
      if (delta?.content != null) {
        text = append(text, delta.content); contentSeen = true;
        if (delta.content && typeof opts.onDelta === 'function') opts.onDelta(delta.content);
        scope.check();
      }
      if (delta?.reasoning_content != null) { reasoning = append(reasoning, delta.reasoning_content); reasoningSeen = true; }
      if (delta?.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > 64) invalid();
        for (const part of delta.tool_calls) {
          if (!part || !Number.isSafeInteger(part.index) || part.index < 0 || part.index >= 64) invalid();
          if (!calls.has(part.index)) calls.set(part.index, { id: '', type: 'function', function: { name: '', arguments: '' } });
          const call = calls.get(part.index);
          if (part.type !== undefined && part.type !== 'function') invalid();
          if (part.id !== undefined) {
            // Most providers send a full id only once; a repeated full id is
            // harmless. Fragmented ids still concatenate in arrival order.
            if (part.id !== call.id) call.id = append(call.id, part.id, 256);
          }
          if (part.function !== undefined) {
            if (!part.function || typeof part.function !== 'object' || Array.isArray(part.function)) invalid();
            if (part.function.name !== undefined) call.function.name = append(call.function.name, part.function.name, 256);
            if (part.function.arguments !== undefined) call.function.arguments = append(call.function.arguments, part.function.arguments);
          }
        }
      }
      if (choice.finish_reason != null) {
        if (typeof choice.finish_reason !== 'string') invalid();
        if (finishReason && finishReason !== choice.finish_reason) invalid();
        if (choice.finish_reason === 'length') throw outputLimit(usage);
        if (!['stop', 'tool_calls'].includes(choice.finish_reason)) throw failure('模型回答未正常完成，请在 Bot Studio 中查看原因', 'STREAM_INCOMPLETE');
        finishReason = choice.finish_reason;
      }
    },
    get terminal() { return finishReason !== null; },
    result() {
      const entries = [...calls.entries()].sort((a, b) => a[0] - b[0]);
      const tool_calls = entries.map(([index, call], position) => {
        if (index !== position || !call.id.trim() || !call.function.name.trim() || !call.function.arguments) invalid();
        // A final marker cannot turn a truncated argument fragment into a tool.
        let args; try { args = JSON.parse(call.function.arguments); } catch (_) { invalid(); }
        if (!args || typeof args !== 'object' || Array.isArray(args)) invalid();
        return call;
      });
      if (!contentSeen && !tool_calls.length || finishReason === 'tool_calls' && !tool_calls.length) invalid();
      return { text, message: { role: 'assistant', content: text, tool_calls, ...(reasoningSeen ? { reasoning_content: reasoning } : {}) },
        tool_calls, usage, model, finish_reason: finishReason };
    }
  };
}

/** A partial stream is never returned as a successful answer. */
async function consumeChatStream(opts = {}, toolProtocol = false) {
  validate(opts);
  const scope = requestScope(opts);
  let reader;
  const protocol = toolProtocol ? toolStreamState(opts, scope) : null;
  try {
    const res = await post(opts, scope, true);
    if (!res.ok) throw apiError(res.status, await readText(res, scope, MAX_JSON_BYTES), opts.apiKey);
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
      if (protocol) { protocol.accept(json, choice); return; }
      if (!choice) return;
      if (choice.finish_reason === 'length') throw outputLimit(usage);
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
        if (protocol?.terminal) done = true;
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
    return protocol ? protocol.result() : { text, usage, model: opts.model || DEFAULT_MODEL };
  } catch (e) { throw scope.error(e); }
  finally {
    if (reader) { try { await reader.cancel(); } catch (_) {} try { reader.releaseLock(); } catch (_) {} }
    scope.dispose();
  }
}

// Existing callers retain the pure-text streamChat result and finish behavior.
async function streamChat(opts = {}) { return consumeChatStream(opts, false); }
async function chatStream(opts = {}, messages, extra = {}) {
  if (Array.isArray(messages)) opts = { ...opts, ...extra, messages };
  return consumeChatStream({ temperature: 0.2, maxTokens: 512, includeUsage: true, ...opts }, true);
}

async function chatOnce(opts = {}, messages, extra = {}) {
  if (Array.isArray(messages)) opts = { ...opts, ...extra, messages };
  validate(opts);
  const scope = requestScope(opts);
  try {
    const res = await post(opts, scope, false);
    const text = await readText(res, scope, MAX_JSON_BYTES);
    if (!res.ok) {
      const error = apiError(res.status, text, opts.apiKey);
      const retryAfter = res.headers.get('retry-after');
      if (retryAfter) error.retryAfter = retryAfter;
      throw error;
    }
    const json = parseJson(text, opts.apiKey);
    const choice = json.choices && json.choices[0];
    if (choice?.finish_reason === 'length') throw outputLimit(json.usage);
    const message = choice && choice.message;
    const calls = message && message.tool_calls;
    if (!message || (calls != null && !Array.isArray(calls)) ||
        (typeof message.content !== 'string' && !(message.content == null && Array.isArray(calls) && calls.length))) {
      throw failure('模型服务没有返回有效的回答内容', 'INVALID_RESPONSE');
    }
    if (calls && calls.some((call) => !call || !call.function || typeof call.function.name !== 'string' || typeof call.function.arguments !== 'string')) {
      throw failure('模型服务返回了无效的工具调用', 'INVALID_RESPONSE');
    }
    const content = typeof message.content === 'string' ? message.content : '';
    const tool_calls = calls || [];
    // Thinking tool protocols require this exact field on later requests. It is
    // protocol state only: callers display/persist text, never the raw message.
    const reasoning = typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {};
    return { text: content, message: { role: 'assistant', content, tool_calls, ...reasoning }, tool_calls, usage: json.usage || null,
      model: json.model || opts.model || DEFAULT_MODEL,
      ...(opts.reportModel === true && typeof json.model === 'string' ? { reportedModel: json.model } : {}),
      finishReason: choice.finish_reason || null };
  } catch (e) { throw scope.error(e); }
  finally { scope.dispose(); }
}

// Passive discovery must never fall back to a billable chat or follow an
// authenticated redirect. Connection testing retains its separate contract.
async function listModels(opts = {}) {
  if (!opts.apiKey) throw failure('请先配置当前连接的 API Key', 'NO_KEY');
  const scope = requestScope({ ...opts, timeoutMs: opts.timeoutMs || 15000 });
  try {
    scope.check();
    const res = await fetchNetwork(endpoint(opts.baseUrl, '/models'), {
      method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + opts.apiKey }, signal: scope.signal
    });
    const text = await readText(res, scope, MAX_JSON_BYTES);
    if (!res.ok) throw apiError(res.status, text, opts.apiKey);
    const json = parseJson(text, opts.apiKey);
    if (!Array.isArray(json.data) || json.data.length > 2000) throw failure('模型列表格式不正确或超出范围', 'INVALID_RESPONSE');
    const seen = new Set(), models = [];
    for (const item of json.data) {
      const id = item && item.id;
      if (typeof id !== 'string' || !id || id !== id.trim() || id.length > 120 || /[\u0000-\u001f\u007f]/.test(id) || id.includes(opts.apiKey) || seen.has(id)) continue;
      seen.add(id);
      const label = typeof item.name === 'string' ? item.name : typeof item.display_name === 'string' ? item.display_name : id;
      const name = redact(label, opts.apiKey).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160) || id;
      models.push(normalizeCatalogEntry({ ...item, id, name }, {
        source: 'provider-catalog', observedAt: new Date().toISOString(),
      }));
      if (models.length > 500) throw failure('模型列表过大，请缩小连接提供的模型范围', 'RESPONSE_TOO_LARGE');
    }
    return { models };
  } catch (error) { throw scope.error(error); }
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

module.exports = { streamChat, chatStream, chatOnce, listModels, testConnection, observeModelRequest, isModelOutputLimit, isSingleModelOutputLimit,
  isStatelessModelFailure, isSingleStatelessModelFailure,
  DEFAULT_BASE_URL, DEFAULT_MODEL, DEFAULT_TIMEOUT_MS };
