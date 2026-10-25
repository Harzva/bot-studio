'use strict';

const { HttpAgent } = require('@ag-ui/client');
const { throwError } = require('rxjs');
const { map, filter } = require('rxjs/operators');
const { normalizeAguiEndpoint } = require('./agui-connections');

const LIMITS = Object.freeze({ streamBytes: 2 * 1024 * 1024, eventBytes: 256 * 1024,
  outputBytes: 512 * 1024, requestBytes: 1024 * 1024, events: 20000, timeoutMs: 120000 });
const MESSAGES = Object.freeze({
  AGUI_INVALID_REQUEST: '外部 AG-UI 请求配置无效。',
  AGUI_PROTOCOL_ERROR: '外部 AG-UI 回复未通过协议校验。',
  AGUI_CAPABILITY_UNSUPPORTED: '此外部 AG-UI 运行需要当前不支持的能力。',
  AGUI_REMOTE_CANCELLED: '外部 AG-UI 服务已报告取消运行。',
  AGUI_REMOTE_ERROR: '外部 AG-UI 服务报告运行失败。',
  AGUI_NETWORK_ERROR: '外部 AG-UI 连接失败，远端执行状态未知。',
  AGUI_HTTP_ERROR: '外部 AG-UI 服务返回了无效 HTTP 响应。',
  AGUI_LIMIT_EXCEEDED: '外部 AG-UI 回复超过安全限额。',
  AGUI_TRUNCATED: '外部 AG-UI 回复不完整，远端执行状态未知。',
  AGUI_GUARD_INVALIDATED: '外部 AG-UI 绑定已失效，远端执行状态未知。',
  AGUI_LOCAL_STOPPED_REMOTE_UNKNOWN: '已停止本地等待，远端是否停止未知。',
  AGUI_TIMEOUT_REMOTE_UNKNOWN: '外部 AG-UI 等待超时，远端执行状态未知。',
});
function aguiError(code) { return Object.assign(new Error(MESSAGES[code]), { code }); }
function safeError(error, fallback = 'AGUI_PROTOCOL_ERROR') {
  return aguiError(Object.hasOwn(MESSAGES, error?.code) ? error.code : fallback);
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 200;
const ignored = new Set(['STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'CUSTOM', 'RAW',
  'ACTIVITY_SNAPSHOT', 'ACTIVITY_DELTA']);

/** Pure text, one pinned run. SDK messages/state/result are never completion evidence. */
async function runAgui({ connection, threadId, runId, messages, signal, guard = () => {},
  onDelta, timeoutMs = LIMITS.timeoutMs, fetch: fetchImpl = globalThis.fetch } = {}) {
  let endpoint, inputMessages;
  try {
    endpoint = normalizeAguiEndpoint(connection?.endpoint);
    if (!/^[a-f0-9]{16}$/.test(connection.id) || !Number.isSafeInteger(connection.revision) || connection.revision < 1 ||
        !validId(threadId) || !validId(runId) || typeof fetchImpl !== 'function' ||
        typeof guard !== 'function' || (onDelta !== undefined && typeof onDelta !== 'function') ||
        !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > LIMITS.timeoutMs ||
        !Array.isArray(messages) || messages.length === 0 || messages.length > 1000 ||
        (connection.token !== undefined && (typeof connection.token !== 'string' ||
          !connection.token || connection.token.length > 16384 || /[\r\n]/.test(connection.token)))) throw 0;
    const ids = new Set();
    inputMessages = messages.map(message => {
      if (!record(message) || !validId(message.id) || ids.has(message.id) ||
          !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string' ||
          message.toolCalls?.length || message.subagentRunId !== undefined) throw 0;
      ids.add(message.id);
      return { id: message.id, role: message.role, content: message.content };
    });
    if (Buffer.byteLength(JSON.stringify(inputMessages)) > LIMITS.requestBytes) throw 0;
  } catch { throw aguiError('AGUI_INVALID_REQUEST'); }

  const controller = new AbortController();
  let reader, stopped, timer, settled = false, terminal = false, sdkTerminal = false;
  let started = false, eventCount = 0, outputBytes = 0, text = '';
  let openMessage = null;
  const seenMessages = new Set(inputMessages.map(m => m.id));
  let rejectStop;
  const stopPromise = new Promise((_, reject) => { rejectStop = reject; });
  // check() can reject before Promise.race is installed (e.g. a revoked lease).
  void stopPromise.catch(() => {});
  const cancelReader = () => { if (reader) void reader.cancel().catch(() => {}); };
  const stop = error => {
    if (!stopped) stopped = safeError(error);
    controller.abort(); cancelReader(); rejectStop(stopped);
    return stopped;
  };
  const check = () => {
    if (stopped) throw stopped;
    if (signal?.aborted) throw stop(aguiError('AGUI_LOCAL_STOPPED_REMOTE_UNKNOWN'));
    try {
      const current = guard();
      // Lease guards are synchronous so validation and external dispatch are atomic.
      if (current && typeof current.then === 'function') {
        void Promise.resolve(current).catch(() => {}); throw 0;
      }
      if (current === false) throw 0;
    }
    catch { throw stop(aguiError('AGUI_GUARD_INVALIDATED')); }
  };
  const abort = () => stop(aguiError('AGUI_LOCAL_STOPPED_REMOTE_UNKNOWN'));
  signal?.addEventListener('abort', abort, { once: true });
  timer = setTimeout(() => stop(aguiError('AGUI_TIMEOUT_REMOTE_UNKNOWN')), timeoutMs);

  // This override is deliberately before CompatibilityBoundary. SDK use() middleware
  // is pre-enforcement but AFTER that boundary, which removes outcome:null.
  const rawEvent = event => {
    check();
    if (++eventCount > LIMITS.events) throw aguiError('AGUI_LIMIT_EXCEEDED');
    if (!record(event) || typeof event.type !== 'string') throw aguiError('AGUI_PROTOCOL_ERROR');
    const type = event.type;
    if (terminal) throw aguiError('AGUI_PROTOCOL_ERROR');
    if (event.threadId !== undefined && event.threadId !== threadId ||
        event.runId !== undefined && event.runId !== runId || event.subagentRunId !== undefined)
      throw aguiError('AGUI_PROTOCOL_ERROR');
    if (type.startsWith('TOOL_CALL_')) throw aguiError('AGUI_CAPABILITY_UNSUPPORTED');
    if (ignored.has(type)) return null;
    if (type === 'RUN_STARTED') {
      if (started || event.threadId !== threadId || event.runId !== runId)
        throw aguiError('AGUI_PROTOCOL_ERROR');
      started = true;
      return { type, threadId, runId };
    }
    if (!started) throw aguiError('AGUI_PROTOCOL_ERROR');
    if (type === 'RUN_ERROR') throw aguiError('AGUI_REMOTE_ERROR');
    if (type === 'RUN_FINISHED') {
      if (event.threadId !== threadId || event.runId !== runId)
        throw aguiError('AGUI_PROTOCOL_ERROR');
      if (Object.hasOwn(event, 'outcome')) {
        const outcome = event.outcome;
        if (!record(outcome)) throw aguiError('AGUI_PROTOCOL_ERROR');
        if (outcome.type === 'cancelled') throw aguiError('AGUI_REMOTE_CANCELLED');
        if (outcome.type === 'interrupt') throw aguiError('AGUI_CAPABILITY_UNSUPPORTED');
        if (outcome.type !== 'success') throw aguiError('AGUI_PROTOCOL_ERROR');
        if (outcome.pendingToolCallIds !== undefined &&
            (!Array.isArray(outcome.pendingToolCallIds) || outcome.pendingToolCallIds.length))
          throw aguiError('AGUI_CAPABILITY_UNSUPPORTED');
        if (Object.keys(outcome).some(k => !['type', 'pendingToolCallIds'].includes(k)))
          throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      if (openMessage !== null) throw aguiError('AGUI_PROTOCOL_ERROR');
      terminal = true;
      return { type, threadId, runId, ...(Object.hasOwn(event, 'outcome') ? { outcome: { type: 'success' } } : {}) };
    }
    if (type === 'TEXT_MESSAGE_START') {
      if (openMessage !== null || !validId(event.messageId) || seenMessages.has(event.messageId) || event.role !== 'assistant')
        throw aguiError('AGUI_PROTOCOL_ERROR');
      openMessage = event.messageId; seenMessages.add(openMessage);
      return { type, messageId: openMessage, role: 'assistant' };
    }
    if (type === 'TEXT_MESSAGE_CONTENT') {
      if (openMessage === null || event.messageId !== openMessage || typeof event.delta !== 'string' || !event.delta)
        throw aguiError('AGUI_PROTOCOL_ERROR');
      outputBytes += Buffer.byteLength(event.delta);
      if (outputBytes > LIMITS.outputBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
      return { type, messageId: openMessage, delta: event.delta };
    }
    if (type === 'TEXT_MESSAGE_END') {
      if (openMessage === null || event.messageId !== openMessage) throw aguiError('AGUI_PROTOCOL_ERROR');
      openMessage = null;
      return { type, messageId: event.messageId };
    }
    // Reasoning, subagents, chunks and resume are outside this text-only v1.
    throw aguiError('AGUI_CAPABILITY_UNSUPPORTED');
  };
  class TextHttpAgent extends HttpAgent {
    run(input) { return super.run(input).pipe(map(rawEvent), filter(event => event !== null)); }
    onError(_input, error) { return throwError(() => safeError(error)); }
  }

  const boundedFetch = async (url, init) => {
    check();
    if (url !== endpoint) throw aguiError('AGUI_INVALID_REQUEST');
    if (typeof init?.body !== 'string' || Buffer.byteLength(init.body) > LIMITS.requestBytes)
      throw aguiError('AGUI_LIMIT_EXCEEDED');
    let response;
    try {
      response = await fetchImpl(endpoint, { ...init, signal: controller.signal,
        redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
    } catch { throw stopped || aguiError('AGUI_NETWORK_ERROR'); }
    try { check(); } catch (error) {
      void response?.body?.cancel().catch(() => {});
      throw error;
    }
    if (!response || response.redirected || (response.url && response.url !== endpoint) ||
        !response.ok || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !response.body) {
      void response?.body?.cancel().catch(() => {});
      throw aguiError('AGUI_HTTP_ERROR');
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const encoder = new TextEncoder();
    let total = 0, tail = '', eof = false;
    const body = new ReadableStream({
      async pull(stream) {
        try {
          check();
          while (true) {
            const boundary = /\r?\n\r?\n/.exec(tail);
            if (boundary) {
              const end = boundary.index + boundary[0].length;
              const frame = tail.slice(0, end); tail = tail.slice(end);
              if (Buffer.byteLength(frame) > LIMITS.eventBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
              stream.enqueue(encoder.encode(frame.replace(/\r\n/g, '\n'))); return;
            }
            if (Buffer.byteLength(tail) > LIMITS.eventBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
            if (eof) {
              if (tail.trim()) throw aguiError('AGUI_TRUNCATED');
              stream.close(); return;
            }
            const { value, done } = await reader.read(); check();
            if (done) { tail += decoder.decode(); eof = true; }
            else {
              total += value.byteLength;
              if (total > LIMITS.streamBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
              tail += decoder.decode(value, { stream: true });
            }
          }
        } catch (error) { cancelReader(); stream.error(safeError(error, 'AGUI_NETWORK_ERROR')); }
      },
      cancel() { cancelReader(); },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    check();
    const agent = new TextHttpAgent({ url: endpoint, headers: connection.token ? { Authorization: `Bearer ${connection.token}` } : {},
      threadId, initialMessages: inputMessages, initialState: {}, debug: false, fetch: boundedFetch });
    // An explicit SDK middleware boundary keeps all projected events on its native
    // enforcement/verify/apply path; rawEvent above is the sole pre-compatibility hook.
    agent.use((input, next) => next.run(input).pipe(map(event => { check(); return event; })));
    const execution = agent.runAgent({ runId, abortController: controller }, {
      onTextMessageContentEvent: async ({ event }) => {
        try {
          check(); text += event.delta;
          if (onDelta) { await onDelta(event.delta); check(); }
        } catch (error) { stop(safeError(error)); }
      },
      onRunFinishedEvent: () => {
        try { check(); sdkTerminal = true; } catch (error) { stop(safeError(error)); }
      },
    });
    await Promise.race([execution, stopPromise]);
    check();
    if (!terminal || !sdkTerminal || openMessage !== null) throw aguiError('AGUI_TRUNCATED');
    if (!text.trim()) throw aguiError('AGUI_PROTOCOL_ERROR');
    check(); settled = true;
    return { text, completion: { status: 'confirmed' }, agui: { threadId, runId, outcome: 'success' } };
  } catch (error) { throw stopped || safeError(error, 'AGUI_NETWORK_ERROR'); }
  finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    if (!settled) controller.abort();
    cancelReader();
  }
}
module.exports = { runAgui, AGUI_LIMITS: LIMITS };
