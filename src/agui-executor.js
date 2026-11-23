'use strict';

const { HttpAgent } = require('@ag-ui/client');
const { throwError } = require('rxjs');
const { map, filter } = require('rxjs/operators');
const { normalizeAguiEndpoint } = require('./agui-connections');
const { redactSecrets } = require('./secret-redactor');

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
const ALWAYS_IGNORED = new Set(['STATE_SNAPSHOT', 'STATE_DELTA', 'MESSAGES_SNAPSHOT', 'CUSTOM', 'RAW']);
const ACTIVITY_TYPES = new Set(['ACTIVITY_SNAPSHOT', 'ACTIVITY_DELTA']);
const SUBAGENT_TYPES = new Set(['SUBAGENT_STARTED', 'SUBAGENT_FINISHED', 'SUBAGENT_ERROR']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|authorization|credential|private_key|cookie|session_key)/i;
const VALID_PATCH_OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const JSON_POINTER_RE = /^(\/([^/~]|~[01])*)*$/;
const UNSAFE_POINTER_RE = /(?:^|\/)(?:__proto__|constructor|prototype)(?:\/|$)/;

function redactString(value, maxChars = LIMITS.eventBytes) {
  const raw = String(value ?? '');
  if (Buffer.byteLength(raw, 'utf8') > LIMITS.eventBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
  const text = redactSecrets(raw).text;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function sanitizeActivityValue(root, depth = 0, seen = new WeakSet()) {
  if (depth > 12) throw aguiError('AGUI_PROTOCOL_ERROR');
  if (root === null || typeof root === 'boolean') return root;
  if (typeof root === 'number') {
    if (!Number.isFinite(root)) throw aguiError('AGUI_PROTOCOL_ERROR');
    return root;
  }
  if (typeof root === 'string') return redactString(root);
  if (typeof root !== 'object') throw aguiError('AGUI_PROTOCOL_ERROR');
  const proto = Object.getPrototypeOf(root);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    throw aguiError('AGUI_PROTOCOL_ERROR');
  }
  if (seen.has(root)) throw aguiError('AGUI_PROTOCOL_ERROR');
  seen.add(root);
  try {
    if (Array.isArray(root)) {
      if (root.length > 512) throw aguiError('AGUI_LIMIT_EXCEEDED');
      const keys = Reflect.ownKeys(root);
      if (keys.length !== root.length + 1) throw aguiError('AGUI_PROTOCOL_ERROR');
      return Array.from({ length: root.length }, (_, i) => {
        const desc = Object.getOwnPropertyDescriptor(root, String(i));
        if (!desc || !Object.hasOwn(desc, 'value')) throw aguiError('AGUI_PROTOCOL_ERROR');
        return sanitizeActivityValue(desc.value, depth + 1, seen);
      });
    }
    const keys = Reflect.ownKeys(root);
    if (keys.some(k => typeof k !== 'string')) throw aguiError('AGUI_PROTOCOL_ERROR');
    if (keys.length > 256) throw aguiError('AGUI_LIMIT_EXCEEDED');
    const out = {};
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(root, key);
      if (UNSAFE_KEYS.has(key) || !desc || !Object.hasOwn(desc, 'value')) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      out[key] = SECRET_KEY_RE.test(key)
        ? '[REDACTED]'
        : sanitizeActivityValue(desc.value, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(root);
  }
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** Pure text, one pinned run. SDK messages/state/result are never completion evidence. */
async function runAgui({ connection, threadId, runId, messages, signal, guard = () => {},
  onDelta, onActivity, allowActivityEvents, timeoutMs = LIMITS.timeoutMs, fetch: fetchImpl = globalThis.fetch } = {}) {
  let endpoint, inputMessages;
  try {
    endpoint = normalizeAguiEndpoint(connection?.endpoint);
    if (!/^[a-f0-9]{16}$/.test(connection.id) || !Number.isSafeInteger(connection.revision) || connection.revision < 1 ||
        !validId(threadId) || !validId(runId) || typeof fetchImpl !== 'function' ||
        typeof guard !== 'function' || (onDelta !== undefined && typeof onDelta !== 'function') ||
        (onActivity !== undefined && typeof onActivity !== 'function') ||
        (allowActivityEvents !== undefined && typeof allowActivityEvents !== 'boolean') ||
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

  const activityEnabled = allowActivityEvents === true || (allowActivityEvents !== false && typeof onActivity === 'function');
  const controller = new AbortController();
  let reader, stopped, timer, settled = false, terminal = false, sdkTerminal = false;
  let started = false, eventCount = 0, outputBytes = 0, activityBytes = 0, text = '';
  let openMessage = null;
  const seenMessages = new Set(inputMessages.map(m => m.id));
  const activityMessages = new Map();
  const activeSubagents = new Set();
  const finishedSubagents = new Set();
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

  const sanitizeActivityEvent = (type, event) => {
    let out;
    if (type === 'ACTIVITY_SNAPSHOT') {
      if (!validId(event.messageId) || typeof event.activityType !== 'string' || !event.activityType || event.activityType.length > 120 ||
          !record(event.content) || (event.replace !== undefined && typeof event.replace !== 'boolean') ||
          (event.subagentRunId !== undefined && !validId(event.subagentRunId))) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      const existing = activityMessages.get(event.messageId);
      if (!existing || event.replace !== false) {
        activityMessages.set(event.messageId, { subagentRunId: event.subagentRunId });
      }
      out = {
        type,
        messageId: event.messageId,
        activityType: redactString(event.activityType, 120),
        content: sanitizeActivityValue(event.content),
        ...(event.replace !== undefined ? { replace: event.replace } : {}),
        ...(event.subagentRunId !== undefined ? { subagentRunId: event.subagentRunId } : {}),
      };
    } else if (type === 'ACTIVITY_DELTA') {
      if (!validId(event.messageId) || typeof event.activityType !== 'string' || !event.activityType || event.activityType.length > 120 ||
          !Array.isArray(event.patch) || event.patch.length === 0 || event.patch.length > 128 ||
          (event.subagentRunId !== undefined && !validId(event.subagentRunId))) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      const target = activityMessages.get(event.messageId);
      if (!target || event.subagentRunId !== target.subagentRunId) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      const patch = event.patch.map(op => {
        if (!record(op) || !VALID_PATCH_OPS.has(op.op) || typeof op.path !== 'string' ||
            !JSON_POINTER_RE.test(op.path) || UNSAFE_POINTER_RE.test(op.path)) {
          throw aguiError('AGUI_PROTOCOL_ERROR');
        }
        const cleanOp = { op: op.op, path: op.path };
        if (op.op === 'move' || op.op === 'copy') {
          if (typeof op.from !== 'string' || !JSON_POINTER_RE.test(op.from) || UNSAFE_POINTER_RE.test(op.from)) {
            throw aguiError('AGUI_PROTOCOL_ERROR');
          }
          cleanOp.from = op.from;
        }
        if (op.op === 'add' || op.op === 'replace' || op.op === 'test') {
          if (!Object.hasOwn(op, 'value') || op.value === undefined) throw aguiError('AGUI_PROTOCOL_ERROR');
          cleanOp.value = sanitizeActivityValue(op.value);
        }
        return cleanOp;
      });
      out = {
        type,
        messageId: event.messageId,
        activityType: redactString(event.activityType, 120),
        patch,
        ...(event.subagentRunId !== undefined ? { subagentRunId: event.subagentRunId } : {}),
      };
    } else if (type === 'SUBAGENT_STARTED') {
      if (!validId(event.subagentRunId) || typeof event.name !== 'string' || !event.name.trim() || event.name.length > 200 ||
          activeSubagents.has(event.subagentRunId) || finishedSubagents.has(event.subagentRunId) ||
          (event.description !== undefined && (typeof event.description !== 'string' || event.description.length > 4096)) ||
          (event.parentSubagentRunId !== undefined && (!validId(event.parentSubagentRunId) ||
            (!activeSubagents.has(event.parentSubagentRunId) && !finishedSubagents.has(event.parentSubagentRunId)))) ||
          (event.parentToolCallId !== undefined && !validId(event.parentToolCallId)) ||
          (event.parentMessageId !== undefined && !validId(event.parentMessageId))) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      activeSubagents.add(event.subagentRunId);
      out = {
        type,
        subagentRunId: event.subagentRunId,
        name: redactString(event.name, 200),
        ...(event.description !== undefined ? { description: redactString(event.description, 4096) } : {}),
        ...(event.parentSubagentRunId !== undefined ? { parentSubagentRunId: event.parentSubagentRunId } : {}),
        ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
        ...(event.parentMessageId !== undefined ? { parentMessageId: event.parentMessageId } : {}),
      };
    } else if (type === 'SUBAGENT_FINISHED') {
      if (!validId(event.subagentRunId) || !activeSubagents.has(event.subagentRunId)) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      let outcome;
      if (Object.hasOwn(event, 'outcome')) {
        if (!record(event.outcome) || !['success', 'suspended'].includes(event.outcome.type)) {
          throw aguiError('AGUI_PROTOCOL_ERROR');
        }
        const allowedKeys = event.outcome.type === 'suspended' ? ['type', 'interruptIds'] : ['type'];
        if (Object.keys(event.outcome).some(k => !allowedKeys.includes(k))) throw aguiError('AGUI_PROTOCOL_ERROR');
        if (event.outcome.interruptIds !== undefined) {
          if (!Array.isArray(event.outcome.interruptIds) || event.outcome.interruptIds.length > 64 ||
              event.outcome.interruptIds.some(id => !validId(id))) {
            throw aguiError('AGUI_PROTOCOL_ERROR');
          }
        }
        outcome = {
          type: event.outcome.type,
          ...(event.outcome.interruptIds !== undefined ? { interruptIds: event.outcome.interruptIds.slice() } : {}),
        };
      }
      let sanitizedResult;
      if (Object.hasOwn(event, 'result')) {
        if (event.result === null || event.result === undefined) throw aguiError('AGUI_PROTOCOL_ERROR');
        sanitizedResult = sanitizeActivityValue(event.result);
      }
      activeSubagents.delete(event.subagentRunId);
      finishedSubagents.add(event.subagentRunId);
      out = {
        type,
        subagentRunId: event.subagentRunId,
        ...(outcome !== undefined ? { outcome } : {}),
        ...(sanitizedResult !== undefined ? { result: sanitizedResult } : {}),
      };
    } else {
      if (!validId(event.subagentRunId) || !activeSubagents.has(event.subagentRunId) || typeof event.message !== 'string' ||
          (event.code !== undefined && (typeof event.code !== 'string' || event.code.length > 120))) {
        throw aguiError('AGUI_PROTOCOL_ERROR');
      }
      activeSubagents.delete(event.subagentRunId);
      finishedSubagents.add(event.subagentRunId);
      out = {
        type,
        subagentRunId: event.subagentRunId,
        message: redactString(event.message, 4096),
        ...(event.code !== undefined ? { code: redactString(event.code, 120) } : {}),
      };
    }
    const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
    if (bytes > LIMITS.eventBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
    activityBytes += bytes;
    if (activityBytes > LIMITS.outputBytes) throw aguiError('AGUI_LIMIT_EXCEEDED');
    return out;
  };

  // This override is deliberately before CompatibilityBoundary. SDK use() middleware
  // is pre-enforcement but AFTER that boundary, which removes outcome:null.
  const rawEvent = event => {
    check();
    if (++eventCount > LIMITS.events) throw aguiError('AGUI_LIMIT_EXCEEDED');
    if (!record(event) || typeof event.type !== 'string') throw aguiError('AGUI_PROTOCOL_ERROR');
    const type = event.type;
    if (terminal) throw aguiError('AGUI_PROTOCOL_ERROR');
    if (event.threadId !== undefined && event.threadId !== threadId ||
        event.runId !== undefined && event.runId !== runId)
      throw aguiError('AGUI_PROTOCOL_ERROR');
    if (event.subagentRunId !== undefined &&
        (!activityEnabled || (!ACTIVITY_TYPES.has(type) && !SUBAGENT_TYPES.has(type))))
      throw aguiError('AGUI_PROTOCOL_ERROR');
    if (type.startsWith('TOOL_CALL_')) throw aguiError('AGUI_CAPABILITY_UNSUPPORTED');
    if (ALWAYS_IGNORED.has(type)) return null;
    if (!activityEnabled && ACTIVITY_TYPES.has(type)) return null;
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
    if (activityEnabled && (ACTIVITY_TYPES.has(type) || SUBAGENT_TYPES.has(type))) {
      return sanitizeActivityEvent(type, event);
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
    const emitActivity = async event => {
      try {
        check();
        if (onActivity) {
          await onActivity(deepFreeze(structuredClone(event)));
          check();
        }
      } catch (error) { stop(safeError(error)); }
    };
    const subscriber = {
      onTextMessageContentEvent: async ({ event }) => {
        try {
          check(); text += event.delta;
          if (onDelta) { await onDelta(event.delta); check(); }
        } catch (error) { stop(safeError(error)); }
      },
      onRunFinishedEvent: () => {
        try { check(); sdkTerminal = true; } catch (error) { stop(safeError(error)); }
      },
      ...(activityEnabled && onActivity ? {
        onActivitySnapshotEvent: ({ event }) => emitActivity(event),
        onActivityDeltaEvent: ({ event }) => emitActivity(event),
        onSubagentStartedEvent: ({ event }) => emitActivity(event),
        onSubagentFinishedEvent: ({ event }) => emitActivity(event),
        onSubagentErrorEvent: ({ event }) => emitActivity(event),
      } : {}),
    };
    const execution = agent.runAgent({ runId, abortController: controller }, subscriber);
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
