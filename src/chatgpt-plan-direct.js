'use strict';
// Host-only model provider. Existing Bot Studio tool policy owns all tool
// effects. No API key, Codex process, local proxy or token IPC is involved.
const { RESOURCE } = require('./chatgpt-plan-auth');
const { assertCatalogModel, validModel } = require('./chatgpt-plan-provider');
const { fetchNetwork } = require('./network');
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const invalid = () => fail('CHATGPT_DIRECT_PROTOCOL_INVALID', 'ChatGPT 订阅请求或返回的工具协议无效。');
const MAX_INPUT = 32 * 1024 * 1024, MAX_STREAM = 16 * 1024 * 1024;
const isObject = obj => obj && typeof obj === 'object' && !Array.isArray(obj);
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
// Only the pre-driver guard issues this evidence. Neither an error code nor
// zero counters prove that a provider request was never dispatched.
const preDriverStops = new WeakMap();
function isPlanPreDriverStop(error, signal, attemptId, binding) {
  const proof = preDriverStops.get(error);
  return !!proof && error.code === 'ABORTED' && signal?.aborted && proof.signal === signal &&
    proof.attemptId === attemptId && proof.driver === binding.executorId && proof.model === binding.model &&
    proof.accountId === binding.modelSource?.accountId && proof.identity === binding.modelSource?.authorizationIdentity;
}
function ensureRunning(signal) {
  if (signal?.aborted) throw fail('ABORTED', '本轮 ChatGPT 订阅任务已取消。');
}
function functionCall(raw) {
  if (!isObject(raw) || !validId(raw.id) || raw.type !== 'function' || !isObject(raw.function) ||
      typeof raw.function.name !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.function.name) ||
      typeof raw.function.arguments !== 'string' || raw.function.arguments.length > 65536) throw invalid();
  let parsed; try { parsed = JSON.parse(raw.function.arguments); } catch (_) { throw invalid(); }
  if (!isObject(parsed)) throw invalid();
  return { type: 'function_call', call_id: raw.id, name: raw.function.name, arguments: raw.function.arguments };
}
function contentParts(role, content) {
  if (typeof content === 'string') return content ? [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }] : [];
  if (!Array.isArray(content) || content.length > 128) throw invalid();
  return content.map(part => {
    if (!isObject(part)) throw invalid();
    if (part.type === 'text' && typeof part.text === 'string') return { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text };
    if (role === 'user' && part.type === 'image_url' && isObject(part.image_url) &&
        typeof part.image_url.url === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(part.image_url.url) &&
        part.image_url.url.length <= 6 * 1024 * 1024) {
      return { type: 'input_image', image_url: part.image_url.url, detail: ['auto','low','high'].includes(part.image_url.detail) ? part.image_url.detail : 'auto' };
    }
    throw invalid();
  });
}
function buildRequest(model, messages, tools, reasoning = new Map()) {
  if (!validModel(model) ||
      !Array.isArray(messages) || !messages.length || messages.length > 2048 ||
      !Array.isArray(tools) || tools.length > 256) throw invalid();
  const input = [], outstanding = new Set(), seen = new Set();
  for (const m of messages) {
    if (!isObject(m)) throw invalid();
    if (m.role === 'tool') {
      if (!validId(m.tool_call_id) || !outstanding.delete(m.tool_call_id) || typeof m.content !== 'string') throw invalid();
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: m.content }); continue;
    }
    if (outstanding.size || !['system','developer','user','assistant'].includes(m.role)) throw invalid();
    const role = m.role === 'system' ? 'developer' : m.role;
    const parts = contentParts(role, m.content == null && role === 'assistant' ? '' : m.content);
    if (parts.length) input.push({ type: 'message', role, content: parts });
    if (m.tool_calls != null) {
      if (role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length > 64) throw invalid();
      for (const raw of m.tool_calls) {
        const call = functionCall(raw);
        if (seen.has(call.call_id)) throw invalid();
        seen.add(call.call_id); outstanding.add(call.call_id);
        const prior = reasoning.get(call.call_id);
        if (prior && prior.name === call.name && prior.arguments === call.arguments) input.push(...prior.items);
        input.push(call);
      }
    }
  }
  if (!input.length || outstanding.size) throw invalid();
  const names = new Set();
  const definitions = tools.map(tool => {
    const fn = tool?.function;
    if (tool?.type !== 'function' || !isObject(fn) || typeof fn.name !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(fn.name) || names.has(fn.name) || !isObject(fn.parameters) ||
        fn.parameters.type !== 'object') throw invalid();
    names.add(fn.name);
    return { type: 'function', name: fn.name, description: String(fn.description || '').slice(0, 8000), parameters: fn.parameters, strict: false };
  });
  const body = { model, input, store: false, stream: true, ...(definitions.length ?
    { tools: definitions, parallel_tool_calls: false, include: ['reasoning.encrypted_content'] } : {}) };
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > MAX_INPUT) throw fail('CHATGPT_DIRECT_INPUT_LIMIT', 'ChatGPT 请求上下文超出本轮大小限制。');
  return serialized;
}
const safeError = (status, code) => {
  if (status === 401) return fail('CHATGPT_SIGN_IN_REQUIRED', 'ChatGPT 授权需要重新登录。');
  if (status === 403) return fail('CHATGPT_PLAN_NOT_ENABLED', '此账号或模型未获订阅推理权限。');
  if (status === 429 || /(?:usage_limit|rate_limit)/.test(String(code))) return fail('CHATGPT_LIMIT_REACHED', 'ChatGPT 订阅额度或限流，请查看 ChatGPT 设置中的用量。');
  return fail('CHATGPT_DIRECT_REQUEST_FAILED', 'ChatGPT 订阅请求未成功。');
};
async function readResponse(response, signal, onDelta, expectedModel) {
  ensureRunning(signal);
  if (!response.ok) {
    try { await response.body?.cancel(); } catch (_) {}
    throw safeError(response.status);
  }
  const type = response.headers.get('content-type');
  if (!response.body || type && !type.includes('text/event-stream')) throw invalid();
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '', data = [], bytes = 0, completed = null, deltas = '', items = [];
  let modelConfirmed = !expectedModel, responseId = null, emitted = 0, deltaBytes = 0;
  const flush = () => {
    if (modelConfirmed && onDelta && emitted < deltas.length) {
      onDelta(deltas.slice(emitted));
      emitted = deltas.length;
      ensureRunning(signal);
    }
  };
  function dispatch() {
    if (!data.length) return;
    ensureRunning(signal);
    const raw = data.join('\n'); data = [];
    if (raw === '[DONE]') return;
    let event; try { event = JSON.parse(raw); } catch (_) { throw invalid(); }
    if (!isObject(event)) throw invalid();
    for (const id of [event.response?.id, event.response_id]) {
      if (id === undefined) continue;
      if (!validId(id) || responseId && id !== responseId) throw invalid();
      responseId = id;
    }
    if (expectedModel && isObject(event.response) && Object.hasOwn(event.response, 'model')) {
      if (event.response.model !== expectedModel) throw fail('CHATGPT_DIRECT_MODEL_MISMATCH', '订阅响应中的模型与本轮绑定不一致。');
      modelConfirmed = true;
    }
    if (event.type === 'response.output_text.delta') {
      if (typeof event.delta !== 'string') throw invalid();
      deltaBytes += Buffer.byteLength(event.delta);
      if (deltaBytes > 2 * 1024 * 1024) throw invalid();
      deltas += event.delta;
      flush();
    } else if (event.type === 'response.output_item.done') {
      if (!isObject(event.item) || items.length >= 256) throw invalid(); items.push(event.item);
    } else if (event.type === 'response.completed') {
      if (!isObject(event.response) || event.response.status !== 'completed' || event.response.error) throw invalid();
      completed = event.response;
    } else if (event.type === 'response.failed' || event.type === 'error') {
      throw safeError(event.status, event.response?.error?.code || event.code || event.error?.code);
    } else if (event.type === 'response.incomplete') {
      throw fail('CHATGPT_DIRECT_INCOMPLETE', 'ChatGPT 返回未完成，本轮不会执行不完整的工具调用。');
    }
  }
  function lines() {
    let i;
    while (!completed && (i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i).replace(/\r$/, ''); buffer = buffer.slice(i + 1);
      if (!line) dispatch(); else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  // A transport can resolve fetch before it stops forwarding aborts to the body.
  const cancelReader = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancelReader, { once: true });
  try {
    while (!completed) {
      ensureRunning(signal);
      const part = await reader.read(); ensureRunning(signal);
      if (part.done) { buffer += decoder.decode(); lines(); if (!completed) { if (buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart()); dispatch(); } break; }
      bytes += part.value.byteLength; if (bytes > MAX_STREAM) throw fail('CHATGPT_DIRECT_RESPONSE_LIMIT');
      buffer += decoder.decode(part.value, { stream: true }); lines();
    }
    if (!completed) throw fail('CHATGPT_DIRECT_INCOMPLETE', 'ChatGPT 响应提前结束，未确认本轮完成。');
    if (expectedModel && !modelConfirmed) throw fail('CHATGPT_DIRECT_MODEL_MISMATCH', '订阅响应未确认本轮绑定的模型。');
    const output = Array.isArray(completed.output) && completed.output.length ? completed.output : items;
    if (output.length > 256) throw invalid();
    const calls = [], replay = new Map(), ids = new Set();
    let opaque = [], text = '';
    for (const item of output) {
      if (!isObject(item) || item.status && item.status !== 'completed') throw invalid();
      if (item.type === 'reasoning') {
        if (typeof item.encrypted_content === 'string' && item.encrypted_content.length <= 2 * 1024 * 1024) {
          const r = { type: 'reasoning', encrypted_content: item.encrypted_content, summary: [] };
          if (validId(item.id)) r.id = item.id;
          opaque.push(r);
        }
      } else if (item.type === 'message') {
        if (item.role !== 'assistant' || !Array.isArray(item.content)) throw invalid();
        for (const part of item.content) {
          if (part?.type === 'refusal') throw fail('CHATGPT_DIRECT_REFUSED', 'ChatGPT 未能完成这项请求。');
          if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text; else throw invalid();
        }
      } else if (item.type === 'function_call') {
        const call = { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } };
        const checked = functionCall(call);
        if (ids.has(call.id) || calls.length >= 64) throw invalid();
        ids.add(call.id); calls.push(call);
        if (opaque.length) { replay.set(call.id, { name: checked.name, arguments: checked.arguments, items: opaque }); opaque = []; }
      } else {
        // Hosted/builtin tool execution is not part of this adapter.
        throw invalid();
      }
    }
    if (text && deltas && text !== deltas) throw invalid();
    text = text || deltas;
    if (Buffer.byteLength(text) > 2 * 1024 * 1024 || !calls.length && !text.trim()) throw invalid();
    flush();
    const usage = {};
    for (const [source, dest] of [['input_tokens','prompt_tokens'],['output_tokens','completion_tokens'],['total_tokens','total_tokens']]) {
      const v = completed.usage?.[source]; if (Number.isSafeInteger(v) && v >= 0) usage[dest] = v;
    }
    const cached = completed.usage?.input_tokens_details?.cached_tokens;
    if (Number.isSafeInteger(cached) && cached >= 0) usage.prompt_tokens_details = { cached_tokens: cached };
    return { reply: { text, message: { role: 'assistant', content: text, tool_calls: calls }, tool_calls: calls,
      usage: Object.keys(usage).length ? usage : null, finishReason: calls.length ? 'tool_calls' : 'stop' }, replay };
  } finally {
    signal?.removeEventListener('abort', cancelReader);
    try { await reader.cancel(); } catch (_) {} try { reader.releaseLock(); } catch (_) {}
  }
}
class ChatGPTPlanDirectRuntime {
  constructor({ auth, check = () => {}, fetchImpl = fetchNetwork } = {}) {
    if (!auth || typeof check !== 'function' || typeof fetchImpl !== 'function') throw fail('CHATGPT_HOST_REQUIRED');
    this.auth = auth; this.checkHost = check; this.fetchImpl = fetchImpl; this.sessions = new Set(); this.closed = false;
  }
  check() { if (this.closed) throw fail('CHATGPT_CLOSED'); this.checkHost(); }
  hasActive(accountId) { return [...this.sessions].some(s => !accountId || s.accountId === accountId); }
  // Account registration and UI are independent of a Codex Home.
  assertAccount(accountId) {
    this.check();
    const row = this.auth.snapshot().accounts.find(a => a.id === accountId);
    if (!row || row.codexHomeId) throw fail('CHATGPT_DIRECT_ACCOUNT_REQUIRED', '请选择独立的 ChatGPT 订阅账号。');
    return row;
  }
  async stopRequests(accountId) {
    const sessions = [...this.sessions].filter(s => !accountId || s.accountId === accountId);
    for (const s of sessions) s.controller.abort();
    // Do not await a pending access() or agent run here: refresh error handling
    // may be calling us. Drain only HTTP inference already admitted.
    await Promise.allSettled(sessions.flatMap(s => [...s.wire]));
  }
  async run({ accountId, model, driver = 'dsh', options = {}, assertCurrent, expectedSource, executeDriver, executorSignal, dispatchAttemptId } = {}) {
    this.check(); this.assertAccount(accountId);
    if (typeof assertCurrent !== 'function' || executeDriver !== undefined && typeof executeDriver !== 'function' || !Array.isArray(options.allowedTools) || !['dsh','pi','legacy'].includes(driver)) throw fail('CHATGPT_HOST_REQUIRED');
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const session = { accountId, controller, wire: new Set() };
    this.sessions.add(session);
    const reasoning = new Map();
    let pinned, lastAccess, busy = false, opaqueBytes = 0, enteredDriver = false;
    const guard = () => {
      if (!enteredDriver && executorSignal?.aborted && !controller.signal.aborted &&
          expectedSource?.accountId === accountId && dispatchAttemptId && typeof executeDriver === 'function') {
        const error = fail('ABORTED', '已停止，尚未发送模型请求。');
        preDriverStops.set(error, { signal: executorSignal, attemptId: dispatchAttemptId,
          driver, model, accountId, identity: expectedSource.authorizationIdentity });
        throw error;
      }
      ensureRunning(signal);
      this.assertAccount(accountId);
      assertCurrent();
    };
    const pin = lease => {
      if (!pinned) pinned = { authEpoch: lease.authEpoch, identity: lease.authorizationIdentity };
      if (lease.accountId !== accountId || lease.authEpoch !== pinned.authEpoch || lease.authorizationIdentity !== pinned.identity || expectedSource && (lease.accountId !== expectedSource.accountId || lease.authEpoch !== expectedSource.authEpoch || lease.authorizationIdentity !== expectedSource.authorizationIdentity)) throw fail('CHATGPT_ACCOUNT_CHANGED');
      this.auth.assertAccess(lease);
      lastAccess = lease;
    };
    try {
      guard();
      pin(await this.auth.access(accountId)); guard();
      const catalog = await this.auth.models(accountId); guard();
      pin(await this.auth.access(accountId)); guard();
      assertCatalogModel(catalog, accountId, model);
      const callModel = async ({ messages, tools = [], signal: childSignal }) => {
        guard(); if (busy) throw fail('CHATGPT_DIRECT_CONCURRENT_REQUEST'); busy = true;
        try {
          const lease = await this.auth.access(accountId); guard(); pin(lease);
          const body = buildRequest(model, messages, tools, reasoning);
          const requestSignal = AbortSignal.any([signal, ...(childSignal ? [childSignal] : []), AbortSignal.timeout(120000)]);
          ensureRunning(requestSignal);
          const wire = (async () => {
            let response;
            try {
              response = await this.fetchImpl(RESOURCE + '/responses', {
                method: 'POST', redirect: 'error', credentials: 'omit',
                headers: { Authorization: 'Bearer ' + lease.accessToken, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
                signal: requestSignal, body
              });
              if (response.redirected || (response.url && response.url !== RESOURCE + '/responses')) {
                await response.body?.cancel().catch(() => {});
                throw invalid();
              }
              const onDelta = typeof options.onDelta === 'function' ? text => {
                ensureRunning(requestSignal); guard(); this.auth.assertAccess(lease);
                options.onDelta(text);
              } : undefined;
              const result = await readResponse(response, requestSignal, onDelta, model);
              ensureRunning(requestSignal); guard(); pin(lease);
              this.auth.markUsed(lease);
              for (const [id, item] of result.replay) {
                if (reasoning.has(id)) throw invalid();
                opaqueBytes += Buffer.byteLength(JSON.stringify(item));
                if (opaqueBytes > 8 * 1024 * 1024 || reasoning.size >= 256) throw fail('CHATGPT_DIRECT_INPUT_LIMIT');
                reasoning.set(id, item);
              }
              return { ...result.reply, model };
            } catch (e) {
              if (requestSignal.aborted) {
                if (signal.aborted || childSignal?.aborted) throw fail('ABORTED', '本轮 ChatGPT 订阅任务已取消。');
                throw fail('CHATGPT_DIRECT_TIMEOUT', 'ChatGPT 订阅推理超时。');
              }
              // Only our bounded codes may cross the model boundary.
              if (/^(?:CHATGPT_[A-Z0-9_]+|ABORTED)$/.test(String(e?.code))) throw e;
              throw fail('CHATGPT_DIRECT_NETWORK', 'ChatGPT 订阅推理网络异常。');
            }
          })();
          session.wire.add(wire);
          try { return await wire; } finally { session.wire.delete(wire); }
        } finally { busy = false; }
      };
      const { runAgentTools } = require('./agent-driver');
      // User approval may have been pending across an account change.
      const assertLease = () => { guard(); this.auth.assertAccess(lastAccess); };
      // Delegated settings obtain approval inside the tool, after the generic
      // tool-effect boundary. Recheck the same lease at their commit point.
      const { ASSERT_MODEL_LEASE } = require('./agent-settings-service');
      const context = { ...options.context, [ASSERT_MODEL_LEASE]: assertLease };
      const onExecutionBoundary = event => {
        if (event.kind === 'tool-effect') assertLease();
        return options.onExecutionBoundary?.(event);
      };
      enteredDriver = true;
      const result = await (executeDriver || runAgentTools)({ ...options, context, signal, callModel, onExecutionBoundary, beforeModel: async ctx => {
        guard(); if (typeof options.beforeModel === 'function') await options.beforeModel(ctx); guard();
      } }, driver);
      guard();
      // Ephemeral provider transcript never becomes a public receipt.
      const { messages: _privateTranscript, ...safe } = result;
      return { ...safe, model, authKind: 'chatgpt-plan' };
    } finally { controller.abort(); reasoning.clear(); this.sessions.delete(session); }
  }
  async close() { this.closed = true; await this.stopRequests(null); }
}
module.exports = { ChatGPTPlanDirectRuntime, buildRequest, readResponse, isPlanPreDriverStop };
