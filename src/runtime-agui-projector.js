'use strict';

const { EventType } = require('@ag-ui/core');
const { redactSecrets } = require('./secret-redactor');
const {
  createTurnFileDiffAggregator,
  extractCodexFileChanges,
  extractAcpDiffChanges,
  extractToolFallbackChanges,
} = require('./turn-file-diff-aggregator');

const SUPPORTED_ENGINES = Object.freeze(['acp', 'codex-app-server', 'dsh', 'cli']);
const ENGINE_ALIASES = Object.freeze({
  acp: 'acp',
  'codex-app-server': 'codex-app-server',
  'codex-appserver': 'codex-app-server',
  appserver: 'codex-app-server',
  dsh: 'dsh',
  cli: 'cli',
});

const MAX_ACTIVITY_PREVIEW_BYTES = 8192;
const MAX_FILE_DIFF_ACTIVITY_BYTES = 65536;
const MAX_ID_LENGTH = 200;
const MAX_TEXT_FIELD_CHARS = 4096;
const MAX_WALK_DEPTH = 10;
const MAX_OBJECT_KEYS = 128;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const SECRET_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|authorization|credential|private_key|cookie|session_key)/i;
const VALID_JSON_PATCH_OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const JSON_POINTER_RE = /^(\/([^/~]|~[01])*)*$/;
const UNSAFE_POINTER_RE = /(?:^|\/)(?:__proto__|constructor|prototype)(?:\/|$)/;

function fail(message, code = 'AGUI_PROJECTOR_ERROR') {
  return Object.assign(new Error(message), { code });
}

function normalizeEngineName(engine) {
  if (typeof engine !== 'string') throw fail('无效的内部执行引擎类型', 'AGUI_PROJECTOR_INVALID_ENGINE');
  const key = engine.trim().toLowerCase();
  const normalized = ENGINE_ALIASES[key];
  if (!normalized) throw fail(`不支持的内部执行引擎: ${engine.slice(0, 40)}`, 'AGUI_PROJECTOR_INVALID_ENGINE');
  return normalized;
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeId(value, fallback = 'item') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]/g, '');
  if (!trimmed || UNSAFE_KEYS.has(trimmed)) return fallback;
  return trimmed.slice(0, MAX_ID_LENGTH);
}

function sanitizeString(value, maxChars = MAX_TEXT_FIELD_CHARS) {
  const text = redactSecrets(typeof value === 'string' ? value : String(value ?? '')).text;
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + '…';
}

function truncateUtf8(text, maxBytes) {
  const input = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let bytes = 0;
  let end = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return input.slice(0, end);
}

function sanitizeValue(root, { depthLimit = MAX_WALK_DEPTH, stringLimit = MAX_TEXT_FIELD_CHARS } = {}) {
  const seen = new WeakSet();
  function walk(value, depth) {
    if (depth > depthLimit) return '[DepthLimit]';
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') return sanitizeString(value, stringLimit);
    if (typeof value !== 'object') return sanitizeString(String(value), 256);
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const len = Math.min(value.length, MAX_OBJECT_KEYS);
        const arr = [];
        for (let i = 0; i < len; i++) {
          const desc = Object.getOwnPropertyDescriptor(value, String(i));
          arr.push(desc && Object.hasOwn(desc, 'value') ? walk(desc.value, depth + 1) : null);
        }
        if (value.length > len) arr.push(`[+${value.length - len} more]`);
        return arr;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        return sanitizeString(String(value), 256);
      }
      const out = {};
      const keys = Object.keys(value);
      let count = 0;
      for (const key of keys) {
        if (UNSAFE_KEYS.has(key)) continue;
        if (count >= MAX_OBJECT_KEYS) {
          out.__truncatedKeys = keys.length - count;
          break;
        }
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || !Object.hasOwn(desc, 'value')) continue;
        const cleanKey = sanitizeString(key, 128);
        if (UNSAFE_KEYS.has(cleanKey)) continue;
        out[cleanKey] = SECRET_KEY_RE.test(cleanKey) ? '[REDACTED]' : walk(desc.value, depth + 1);
        count++;
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return walk(root, 0);
}

function sanitizeActivityPayload(payload, maxBytes = MAX_ACTIVITY_PREVIEW_BYTES) {
  const normalizedMax = Number.isSafeInteger(maxBytes) && maxBytes >= 256
    ? maxBytes
    : MAX_ACTIVITY_PREVIEW_BYTES;
  const walkOpts = { stringLimit: normalizedMax * 2 };
  const base = isPlainRecord(payload)
    ? sanitizeValue(payload, walkOpts)
    : { value: sanitizeValue(payload === undefined ? null : payload, walkOpts) };
  const serialized = JSON.stringify(base);
  const originalBytes = Buffer.byteLength(serialized, 'utf8');
  if (originalBytes <= normalizedMax) return base;

  const meta = {
    ...(typeof base.engine === 'string' ? { engine: truncateUtf8(base.engine, 40) } : {}),
    ...(typeof base.activityId === 'string' ? { activityId: truncateUtf8(base.activityId, 120) } : {}),
    ...(typeof base.sourceType === 'string' ? { sourceType: truncateUtf8(base.sourceType, 120) } : {}),
    truncated: true,
    originalBytes,
    maxBytes: normalizedMax,
  };
  let budget = Math.max(0, normalizedMax - Buffer.byteLength(JSON.stringify({ ...meta, preview: '' }), 'utf8') - 8);
  let preview = truncateUtf8(serialized, budget);
  let bounded = { ...meta, preview };
  while (Buffer.byteLength(JSON.stringify(bounded), 'utf8') > normalizedMax && budget > 0) {
    budget = Math.max(0, budget - 64);
    preview = truncateUtf8(serialized, budget);
    bounded = { ...meta, preview };
  }
  return bounded;
}

function sanitizePatchOperations(patch, maxBytes = MAX_ACTIVITY_PREVIEW_BYTES) {
  if (!Array.isArray(patch) || patch.length === 0 || patch.length > 128) return null;
  const cleanOps = [];
  for (const op of patch) {
    if (!isPlainRecord(op) || !VALID_JSON_PATCH_OPS.has(op.op)) return null;
    if (typeof op.path !== 'string' || !JSON_POINTER_RE.test(op.path) || UNSAFE_POINTER_RE.test(op.path)) {
      return null;
    }
    const cleanOp = { op: op.op, path: op.path };
    if (op.op === 'move' || op.op === 'copy') {
      if (typeof op.from !== 'string' || !JSON_POINTER_RE.test(op.from) || UNSAFE_POINTER_RE.test(op.from)) {
        return null;
      }
      cleanOp.from = op.from;
    }
    if (op.op === 'add' || op.op === 'replace' || op.op === 'test') {
      if (!Object.hasOwn(op, 'value') || op.value === undefined) return null;
      cleanOp.value = sanitizeValue(op.value);
    }
    cleanOps.push(cleanOp);
  }
  if (Buffer.byteLength(JSON.stringify(cleanOps), 'utf8') > maxBytes) return null;
  return cleanOps;
}

function createRuntimeAguiProjector({
  engine,
  threadId,
  runId,
  cwd = '',
  maxActivityBytes = MAX_ACTIVITY_PREVIEW_BYTES,
  onEvent,
} = {}) {
  const defaultEngine = normalizeEngineName(engine);
  if (typeof threadId !== 'string' || !threadId.trim() || threadId.length > MAX_ID_LENGTH) {
    throw fail('AG-UI 投影器缺少有效 threadId', 'AGUI_PROJECTOR_INVALID_SCOPE');
  }
  if (typeof runId !== 'string' || !runId.trim() || runId.length > MAX_ID_LENGTH) {
    throw fail('AG-UI 投影器缺少有效 runId', 'AGUI_PROJECTOR_INVALID_SCOPE');
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') {
    throw fail('AG-UI 投影器 onEvent 必须是函数', 'AGUI_PROJECTOR_INVALID_SCOPE');
  }

  let started = false;
  let terminal = null;
  let messageSeq = 0;
  let activitySeq = 0;
  let openMessageId = null;
  let hasEmittedFileDiff = false;
  const openToolCalls = new Map();
  const acpToolContexts = new Map();
  const openSteps = new Set();
  const subagents = new Map();
  const activities = new Map();
  const diffAggregator = createTurnFileDiffAggregator({ cwd: typeof cwd === 'string' ? cwd : '' });

  function emit(events, ev) {
    events.push(ev);
    if (onEvent) onEvent(ev);
  }

  function ensureStarted(events) {
    if (started) return;
    started = true;
    emit(events, {
      type: EventType.RUN_STARTED,
      threadId,
      runId,
    });
  }

  function closeOpenMessage(events, targetId) {
    if (!openMessageId) return;
    if (targetId && openMessageId === targetId) return;
    const closingId = openMessageId;
    openMessageId = null;
    emit(events, {
      type: EventType.TEXT_MESSAGE_END,
      messageId: closingId,
    });
  }

  function closeOpenToolsAndSteps(events) {
    for (const [toolCallId, info] of openToolCalls.entries()) {
      if (!info.ended) {
        info.ended = true;
        emit(events, {
          type: EventType.TOOL_CALL_END,
          toolCallId,
          ...(info.subagentRunId ? { subagentRunId: info.subagentRunId } : {}),
        });
      }
      openToolCalls.delete(toolCallId);
    }
    for (const stepName of [...openSteps]) {
      openSteps.delete(stepName);
      emit(events, {
        type: EventType.STEP_FINISHED,
        stepName,
      });
    }
  }

  function emitTextDelta(events, delta, preferredMessageId, subagentRunId) {
    if (typeof delta !== 'string' || !delta.length) return;
    const nextId = preferredMessageId ? sanitizeId(preferredMessageId, `msg-${++messageSeq}`) : openMessageId || `msg-${++messageSeq}`;
    if (openMessageId && openMessageId !== nextId) {
      closeOpenMessage(events);
    }
    if (!openMessageId) {
      openMessageId = nextId;
      emit(events, {
        type: EventType.TEXT_MESSAGE_START,
        messageId: openMessageId,
        role: 'assistant',
        ...(subagentRunId ? { subagentRunId } : {}),
      });
    }
    emit(events, {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: openMessageId,
      delta,
      ...(subagentRunId ? { subagentRunId } : {}),
    });
  }

  function emitFullTextMessage(events, text, preferredMessageId, subagentRunId) {
    const id = preferredMessageId ? sanitizeId(preferredMessageId, `msg-${++messageSeq}`) : `msg-${++messageSeq}`;
    if (openMessageId === id) {
      closeOpenMessage(events);
      return;
    }
    if (openMessageId) closeOpenMessage(events);
    if (typeof text === 'string' && text.length > 0) {
      emit(events, {
        type: EventType.TEXT_MESSAGE_START,
        messageId: id,
        role: 'assistant',
        ...(subagentRunId ? { subagentRunId } : {}),
      });
      emit(events, {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: id,
        delta: text,
        ...(subagentRunId ? { subagentRunId } : {}),
      });
      emit(events, {
        type: EventType.TEXT_MESSAGE_END,
        messageId: id,
        ...(subagentRunId ? { subagentRunId } : {}),
      });
    }
  }

  function emitToolStart(events, { toolCallId, toolCallName, args, parentMessageId, subagentRunId }) {
    closeOpenMessage(events);
    const id = sanitizeId(toolCallId, `tool-${++activitySeq}`);
    const name = sanitizeString(toolCallName || 'tool', 160) || 'tool';
    if (!openToolCalls.has(id)) {
      openToolCalls.set(id, { toolCallName: name, ended: false, subagentRunId });
      emit(events, {
        type: EventType.TOOL_CALL_START,
        toolCallId: id,
        toolCallName: name,
        ...(parentMessageId ? { parentMessageId: sanitizeId(parentMessageId) } : {}),
        ...(subagentRunId ? { subagentRunId } : {}),
      });
    }
    if (args !== undefined && args !== null) {
      const cleanArgs = typeof args === 'string'
        ? sanitizeString(args, MAX_ACTIVITY_PREVIEW_BYTES)
        : JSON.stringify(sanitizeValue(args));
      if (cleanArgs) {
        emit(events, {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: id,
          delta: cleanArgs,
          ...(subagentRunId ? { subagentRunId } : {}),
        });
      }
    }
  }

  function emitToolEndAndResult(events, { toolCallId, toolCallName, result, isError, subagentRunId }) {
    closeOpenMessage(events);
    const id = sanitizeId(toolCallId, `tool-${++activitySeq}`);
    if (!openToolCalls.has(id)) {
      emitToolStart(events, { toolCallId: id, toolCallName: toolCallName || 'tool', subagentRunId });
    }
    const info = openToolCalls.get(id);
    if (!info.ended) {
      info.ended = true;
      emit(events, {
        type: EventType.TOOL_CALL_END,
        toolCallId: id,
        ...(subagentRunId ? { subagentRunId } : {}),
      });
    }
    if (result !== undefined) {
      const cleanContent = typeof result === 'string'
        ? sanitizeString(result, MAX_ACTIVITY_PREVIEW_BYTES)
        : JSON.stringify(sanitizeActivityPayload(result, maxActivityBytes));
      emit(events, {
        type: EventType.TOOL_CALL_RESULT,
        messageId: `tool-result:${id}`,
        toolCallId: id,
        content: isError && !cleanContent ? '工具执行失败' : cleanContent,
        role: 'tool',
        ...(subagentRunId ? { subagentRunId } : {}),
      });
      openToolCalls.delete(id);
    }
  }

  function emitStepStart(events, stepName, subagentRunId) {
    const name = sanitizeString(stepName || 'step', 120) || 'step';
    if (openSteps.has(name)) return;
    openSteps.add(name);
    emit(events, {
      type: EventType.STEP_STARTED,
      stepName: name,
      ...(subagentRunId ? { subagentRunId } : {}),
    });
  }

  function emitStepFinish(events, stepName, subagentRunId) {
    const name = sanitizeString(stepName || 'step', 120) || 'step';
    if (!openSteps.has(name)) return;
    openSteps.delete(name);
    emit(events, {
      type: EventType.STEP_FINISHED,
      stepName: name,
      ...(subagentRunId ? { subagentRunId } : {}),
    });
  }

  function emitActivitySnapshot(events, {
    activityId,
    activityType = 'generic',
    payload,
    replace = true,
    maxBytes,
    subagentRunId,
  }) {
    const cleanActivityId = sanitizeId(activityId, `act-${++activitySeq}`);
    const messageId = cleanActivityId.startsWith('activity:') ? cleanActivityId : `activity:${cleanActivityId}`;
    const cleanType = sanitizeId(activityType, 'generic');
    const payloadBudget = Number.isSafeInteger(maxBytes) && maxBytes >= 256
      ? maxBytes
      : (cleanType === 'file_diff' ? Math.max(maxActivityBytes, MAX_FILE_DIFF_ACTIVITY_BYTES) : maxActivityBytes);
    const content = sanitizeActivityPayload(payload, payloadBudget);
    const serialized = JSON.stringify(content);
    const existing = activities.get(cleanActivityId);
    if (existing && existing.activityType === cleanType && existing.serialized === serialized) {
      existing.coalescedCount += 1;
      return;
    }
    const snapshot = {
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId,
      activityType: cleanType,
      content,
      replace: Boolean(replace),
      ...(subagentRunId ? { subagentRunId } : {}),
    };
    activities.set(cleanActivityId, {
      activityId: cleanActivityId,
      messageId,
      activityType: cleanType,
      content,
      serialized,
      coalescedCount: existing ? existing.coalescedCount + 1 : 1,
      snapshot,
    });
    emit(events, snapshot);
  }

  function emitActivityDelta(events, {
    activityId,
    activityType = 'generic',
    patch,
    fallbackPayload,
    subagentRunId,
  }) {
    const cleanActivityId = sanitizeId(activityId, `act-${++activitySeq}`);
    const existing = activities.get(cleanActivityId);
    const cleanPatch = sanitizePatchOperations(patch, maxActivityBytes);
    if (existing && cleanPatch) {
      emit(events, {
        type: EventType.ACTIVITY_DELTA,
        messageId: existing.messageId,
        activityType: existing.activityType,
        patch: cleanPatch,
        ...(subagentRunId ? { subagentRunId } : {}),
      });
      return;
    }
    emitActivitySnapshot(events, {
      activityId: cleanActivityId,
      activityType,
      payload: fallbackPayload || { patch: cleanPatch || patch },
      replace: true,
      subagentRunId,
    });
  }

  function emitFileDiffSnapshot(events, sourceEngine, sourceType, subagentRunId) {
    const maxBudget = Math.max(maxActivityBytes, MAX_FILE_DIFF_ACTIVITY_BYTES);
    const summary = diffAggregator.getSummary();
    if (summary.files.length === 0 && !hasEmittedFileDiff) {
      return;
    }
    hasEmittedFileDiff = true;

    const files = summary.files.map((file) => ({ ...file }));
    const stats = { ...summary.stats };
    const buildPayload = () => ({
      engine: sourceEngine,
      activityId: 'turn-file-diff',
      sourceType,
      files,
      stats,
    });

    // Preserve structured { files, stats } even if diffs must be trimmed to stay under maxBudget
    let current = buildPayload();
    if (Buffer.byteLength(JSON.stringify(current), 'utf8') > maxBudget) {
      const byDiffSize = [...files].sort((a, b) => (b.diff?.length || 0) - (a.diff?.length || 0));
      for (const entry of byDiffSize) {
        if (Buffer.byteLength(JSON.stringify(current), 'utf8') <= maxBudget) break;
        if (entry.diff && entry.diff.length > 400) {
          entry.diff = `${entry.diff.slice(0, 400)}\n... [diff truncated]`;
          entry.truncated = true;
          stats.truncated = true;
          current = buildPayload();
        }
      }
      for (const entry of byDiffSize) {
        if (Buffer.byteLength(JSON.stringify(current), 'utf8') <= maxBudget) break;
        if (entry.diff) {
          entry.diff = '';
          entry.truncated = true;
          stats.truncated = true;
          current = buildPayload();
        }
      }
    }

    emitActivitySnapshot(events, {
      activityId: 'turn-file-diff',
      activityType: 'file_diff',
      payload: current,
      replace: true,
      maxBytes: maxBudget,
      subagentRunId,
    });
  }

  function emitGenericFallback(events, sourceEngine, sourceType, rawEvent, explicitActivityId, subagentRunId) {
    const params = isPlainRecord(rawEvent.params) ? rawEvent.params : null;
    const item = isPlainRecord(rawEvent.item) ? rawEvent.item : (isPlainRecord(params?.item) ? params.item : null);
    const derivedId = explicitActivityId ||
      rawEvent.activityId ||
      params?.activityId ||
      item?.id ||
      params?.itemId ||
      rawEvent.itemId ||
      params?.id ||
      rawEvent.id ||
      sourceType ||
      'generic';
    emitActivitySnapshot(events, {
      activityId: String(derivedId),
      activityType: 'generic',
      payload: {
        engine: sourceEngine,
        activityId: sanitizeId(String(derivedId), 'generic'),
        sourceType: sanitizeString(sourceType || 'unknown', 120),
        data: rawEvent,
      },
      replace: true,
      subagentRunId,
    });
  }

  function emitTerminal(events, kind, details = {}) {
    if (terminal) return;
    closeOpenMessage(events);
    closeOpenToolsAndSteps(events);
    if (kind === 'completed') {
      const event = {
        type: EventType.RUN_FINISHED,
        threadId,
        runId,
        outcome: { type: 'success' },
      };
      terminal = { status: 'completed', event };
      emit(events, event);
      return;
    }
    if (kind === 'cancelled') {
      const event = {
        type: EventType.RUN_FINISHED,
        threadId,
        runId,
        outcome: { type: 'cancelled' },
      };
      terminal = { status: 'cancelled', event };
      emit(events, event);
      return;
    }
    const event = {
      type: EventType.RUN_ERROR,
      message: sanitizeString(details.message || '运行失败，未完成。', 1024),
      ...(details.code ? { code: sanitizeId(details.code, 'RUN_ERROR') } : {}),
    };
    terminal = { status: details.status || 'error', event };
    emit(events, event);
  }

  function handleSubagentEvent(events, kind, rawEvent, sourceEngine) {
    const rawId = rawEvent.subagentRunId || rawEvent.item?.id || rawEvent.params?.item?.id;
    const subagentRunId = typeof rawId === 'string' && rawId.trim() ? sanitizeId(rawId) : null;
    if (!subagentRunId) {
      emitGenericFallback(events, sourceEngine, kind, rawEvent);
      return;
    }
    const current = subagents.get(subagentRunId);
    if (kind === 'started') {
      if (current) {
        emitActivitySnapshot(events, {
          activityId: `subagent:${subagentRunId}`,
          activityType: 'generic',
          payload: { engine: sourceEngine, activityId: subagentRunId, sourceType: 'subagent/update', data: rawEvent },
          subagentRunId: current.status === 'started' ? subagentRunId : undefined,
        });
        return;
      }
      const name = sanitizeString(rawEvent.name || rawEvent.agentName || 'subagent', 160) || 'subagent';
      subagents.set(subagentRunId, { status: 'started', name });
      const parentSubagentRunId = typeof rawEvent.parentSubagentRunId === 'string' && subagents.has(sanitizeId(rawEvent.parentSubagentRunId))
        ? sanitizeId(rawEvent.parentSubagentRunId)
        : undefined;
      emit(events, {
        type: EventType.SUBAGENT_STARTED,
        subagentRunId,
        name,
        ...(typeof rawEvent.description === 'string' ? { description: sanitizeString(rawEvent.description, 512) } : {}),
        ...(parentSubagentRunId ? { parentSubagentRunId } : {}),
        ...(typeof rawEvent.parentToolCallId === 'string' ? { parentToolCallId: sanitizeId(rawEvent.parentToolCallId) } : {}),
        ...(typeof rawEvent.parentMessageId === 'string' ? { parentMessageId: sanitizeId(rawEvent.parentMessageId) } : {}),
      });
      return;
    }
    if (!current || current.status !== 'started') {
      emitGenericFallback(events, sourceEngine, `subagent/${kind}`, rawEvent, `subagent:${subagentRunId}`);
      return;
    }
    if (kind === 'error') {
      current.status = 'error';
      emit(events, {
        type: EventType.SUBAGENT_ERROR,
        subagentRunId,
        message: sanitizeString(rawEvent.message || rawEvent.error || '子代理执行失败', 1024),
        ...(typeof rawEvent.code === 'string' ? { code: sanitizeId(rawEvent.code, 'SUBAGENT_ERROR') } : {}),
      });
      return;
    }
    current.status = 'finished';
    const outcome = rawEvent.outcome?.type === 'suspended'
      ? {
          type: 'suspended',
          ...(Array.isArray(rawEvent.outcome.interruptIds)
            ? { interruptIds: rawEvent.outcome.interruptIds.slice(0, 32).map(id => sanitizeId(String(id))) }
            : {}),
        }
      : { type: 'success' };
    const cleanResult = Object.hasOwn(rawEvent, 'result') && rawEvent.result !== null && rawEvent.result !== undefined
      ? sanitizeValue(rawEvent.result)
      : undefined;
    emit(events, {
      type: EventType.SUBAGENT_FINISHED,
      subagentRunId,
      outcome,
      ...(cleanResult !== undefined && cleanResult !== null ? { result: cleanResult } : {}),
    });
  }

  function validSubagentAttr(rawId) {
    if (typeof rawId !== 'string') return undefined;
    const clean = sanitizeId(rawId, '');
    return clean && subagents.get(clean)?.status === 'started' ? clean : undefined;
  }

  function handleNormalizedCommon(events, rawEvent, sourceEngine, subagentRunId) {
    const type = rawEvent.type;
    if (type === 'run/started' || type === 'RUN_STARTED') {
      ensureStarted(events);
      return true;
    }
    if (type === 'run/finished' || type === 'turn/completed') {
      const status = rawEvent.status ?? rawEvent.outcome?.type;
      if (status === 'completed' || status === 'success' || status === undefined) {
        if (type === 'turn/completed' && status === undefined && rawEvent.turn?.status !== 'completed') {
          const turnStatus = rawEvent.turn?.status;
          if (turnStatus === 'interrupted' || turnStatus === 'cancelled') emitTerminal(events, 'cancelled');
          else if (turnStatus === 'failed') emitTerminal(events, 'error', { message: rawEvent.turn?.error?.message || '执行失败', code: 'TURN_FAILED' });
          else emitTerminal(events, 'unknown', { message: '未收到明确的完成终态，结果待核查。', code: 'TERMINAL_STATUS_UNKNOWN', status: 'unknown' });
          return true;
        }
        emitTerminal(events, 'completed');
      } else if (status === 'cancelled' || status === 'interrupted') {
        emitTerminal(events, 'cancelled');
      } else if (status === 'failed' || status === 'error') {
        emitTerminal(events, 'error', { message: rawEvent.message || rawEvent.error || '执行失败', code: rawEvent.code || 'RUN_FAILED' });
      } else {
        emitTerminal(events, 'unknown', { message: '收到未知终态，结果待核查。', code: 'TERMINAL_STATUS_UNKNOWN', status: 'unknown' });
      }
      return true;
    }
    if (type === 'run/error') {
      emitTerminal(events, 'error', { message: rawEvent.message || rawEvent.error || '执行失败', code: rawEvent.code || 'RUN_ERROR' });
      return true;
    }
    if (type === 'step/started') {
      emitStepStart(events, rawEvent.stepName || rawEvent.name, subagentRunId);
      return true;
    }
    if (type === 'step/finished') {
      emitStepFinish(events, rawEvent.stepName || rawEvent.name, subagentRunId);
      return true;
    }
    if (type === 'subagent/started') {
      handleSubagentEvent(events, 'started', rawEvent, sourceEngine);
      return true;
    }
    if (type === 'subagent/finished') {
      handleSubagentEvent(events, 'finished', rawEvent, sourceEngine);
      return true;
    }
    if (type === 'subagent/error') {
      handleSubagentEvent(events, 'error', rawEvent, sourceEngine);
      return true;
    }
    if (type === 'activity/snapshot') {
      emitActivitySnapshot(events, {
        activityId: rawEvent.activityId || rawEvent.messageId || `act-${++activitySeq}`,
        activityType: rawEvent.activityType || 'generic',
        payload: isPlainRecord(rawEvent.content) ? rawEvent.content : rawEvent,
        replace: rawEvent.replace !== false,
        subagentRunId,
      });
      return true;
    }
    if (type === 'activity/delta') {
      emitActivityDelta(events, {
        activityId: rawEvent.activityId || rawEvent.messageId || `act-${++activitySeq}`,
        activityType: rawEvent.activityType || 'generic',
        patch: rawEvent.patch,
        fallbackPayload: rawEvent,
        subagentRunId,
      });
      return true;
    }
    return false;
  }

  function projectAcp(events, rawEvent, subagentRunId) {
    const method = rawEvent.method;
    const params = isPlainRecord(rawEvent.params) ? rawEvent.params : {};
    if (method === 'session/prompt' || rawEvent.type === 'session/prompt/start') {
      ensureStarted(events);
      return;
    }
    if (method === 'turn/completed' || rawEvent.type === 'session/prompt/result') {
      const stopReason = rawEvent.stopReason || params.stopReason || params.turn?.status;
      if (stopReason === 'end_turn' || stopReason === 'completed') emitTerminal(events, 'completed');
      else if (stopReason === 'cancelled' || stopReason === 'interrupted') emitTerminal(events, 'cancelled');
      else if (stopReason === 'failed' || stopReason === 'error') {
        emitTerminal(events, 'error', { message: rawEvent.message || params.error?.message || 'ACP 执行失败', code: 'ACP_TURN_FAILED' });
      } else {
        emitTerminal(events, 'unknown', { message: 'ACP 未返回明确的完成终态，结果待核查。', code: 'TERMINAL_STATUS_UNKNOWN', status: 'unknown' });
      }
      return;
    }
    const update = isPlainRecord(rawEvent.update)
      ? rawEvent.update
      : (isPlainRecord(params.update) ? params.update : (typeof rawEvent.sessionUpdate === 'string' ? rawEvent : null));
    if (update && typeof update.sessionUpdate === 'string') {
      const su = update.sessionUpdate;
      if (su === 'agent_message_chunk') {
        const chunk = typeof update.content?.text === 'string' ? update.content.text : (typeof update.text === 'string' ? update.text : '');
        emitTextDelta(events, chunk, update.messageId, subagentRunId);
        return;
      }
      if (su === 'agent_thought_chunk') {
        emitStepStart(events, 'reasoning', subagentRunId);
        emitActivitySnapshot(events, {
          activityId: update.id || 'acp-reasoning',
          activityType: 'generic',
          payload: { engine: 'acp', activityId: 'acp-reasoning', sourceType: 'agent_thought_chunk', content: update.content || update.text },
          subagentRunId,
        });
        return;
      }
      if (su === 'user_message_chunk') {
        return;
      }
      if (su === 'tool_call') {
        const toolCallId = update.toolCallId || update.id;
        const toolName = update.title || update.kind || 'tool';
        if (toolCallId) {
          acpToolContexts.set(String(toolCallId), {
            toolName,
            args: update.rawInput ?? update.input,
          });
        }
        emitToolStart(events, {
          toolCallId,
          toolCallName: toolName,
          args: update.rawInput ?? update.input,
          subagentRunId,
        });
        const acpDiff = extractAcpDiffChanges(update, { cwd });
        if (acpDiff.changes.length > 0 && !acpDiff.failed) {
          diffAggregator.recordIncremental(acpDiff.sourceId || toolCallId, acpDiff.changes, { failed: false });
          emitFileDiffSnapshot(events, 'acp', 'tool_call', subagentRunId);
        }
        return;
      }
      if (su === 'tool_call_update') {
        const toolCallId = update.toolCallId || update.id;
        const cachedCtx = toolCallId ? acpToolContexts.get(String(toolCallId)) : null;
        const toolName = update.title || update.kind || cachedCtx?.toolName || 'tool';
        if (toolCallId && (update.rawInput !== undefined || update.title || update.kind)) {
          acpToolContexts.set(String(toolCallId), {
            toolName,
            args: update.rawInput !== undefined ? update.rawInput : cachedCtx?.args,
          });
        }
        if (update.rawInput !== undefined) {
          emitToolStart(events, { toolCallId, toolCallName: toolName, args: update.rawInput, subagentRunId });
        }
        const isFailedStatus = update.status === 'failed' || update.status === 'error';
        const acpDiff = extractAcpDiffChanges(update, { cwd });
        if (isFailedStatus || acpDiff.failed) {
          if (toolCallId || acpDiff.sourceId) {
            diffAggregator.recordIncremental(acpDiff.sourceId || toolCallId, [], { failed: true });
            emitFileDiffSnapshot(events, 'acp', 'tool_call_update', subagentRunId);
          }
        } else if (acpDiff.changes.length > 0) {
          diffAggregator.recordIncremental(acpDiff.sourceId || toolCallId, acpDiff.changes, { failed: false });
          emitFileDiffSnapshot(events, 'acp', 'tool_call_update', subagentRunId);
        } else if (update.status === 'completed') {
          const fallback = extractToolFallbackChanges({
            toolCallId,
            toolCallName: toolName,
            args: update.rawInput !== undefined ? update.rawInput : cachedCtx?.args,
            result: update.rawOutput ?? update.content ?? update.status,
            isError: false,
            cwd,
          });
          if (fallback.changes.length > 0) {
            diffAggregator.recordIncremental(fallback.sourceId || toolCallId, fallback.changes, { failed: false });
            emitFileDiffSnapshot(events, 'acp', 'tool_call_update:fallback', subagentRunId);
          }
        }
        if (update.status === 'completed' || isFailedStatus) {
          if (toolCallId) acpToolContexts.delete(String(toolCallId));
          emitToolEndAndResult(events, {
            toolCallId,
            toolCallName: toolName,
            result: update.rawOutput ?? update.content ?? update.status,
            isError: isFailedStatus,
            subagentRunId,
          });
        } else if (acpDiff.changes.length === 0) {
          emitActivitySnapshot(events, {
            activityId: toolCallId ? `tool:${toolCallId}` : 'acp-tool-update',
            activityType: 'generic',
            payload: { engine: 'acp', sourceType: 'tool_call_update', update },
            subagentRunId,
          });
        }
        return;
      }
      if (su === 'plan') {
        emitStepStart(events, 'plan', subagentRunId);
        emitActivitySnapshot(events, {
          activityId: update.id || 'acp-plan',
          activityType: 'generic',
          payload: { engine: 'acp', activityId: 'acp-plan', sourceType: 'plan', entries: update.entries || update },
          subagentRunId,
        });
        return;
      }
      emitGenericFallback(events, 'acp', su, rawEvent, update.activityId || update.id || su, subagentRunId);
      return;
    }
    if (method === 'session/request_permission') {
      emitActivitySnapshot(events, {
        activityId: params.requestId || rawEvent.id || `perm-${++activitySeq}`,
        activityType: 'generic',
        payload: { engine: 'acp', sourceType: method, request: params },
        subagentRunId,
      });
      return;
    }
    emitGenericFallback(events, 'acp', method || rawEvent.type || 'acp/notification', rawEvent, undefined, subagentRunId);
  }

  function projectCodex(events, rawEvent, subagentRunId) {
    const method = rawEvent.method || rawEvent.type;
    const params = isPlainRecord(rawEvent.params) ? rawEvent.params : rawEvent;
    if (method === 'turn/started' || method === 'thread/started' || method === 'turn.started') {
      ensureStarted(events);
      return;
    }
    if (method === 'turn/completed') {
      const status = params.turn?.status || params.status;
      if (status === 'completed') emitTerminal(events, 'completed');
      else if (status === 'interrupted' || status === 'cancelled') emitTerminal(events, 'cancelled');
      else if (status === 'failed') {
        emitTerminal(events, 'error', { message: params.turn?.error?.message || 'Codex 回合执行失败', code: 'CODEX_TURN_FAILED' });
      } else {
        emitTerminal(events, 'unknown', { message: 'Codex 未返回明确的完成终态，结果待核查。', code: 'TERMINAL_STATUS_UNKNOWN', status: 'unknown' });
      }
      return;
    }
    if (method === 'item/agentMessage/delta') {
      emitTextDelta(events, params.delta, params.itemId, subagentRunId);
      return;
    }
    if (method === 'turn/diff/updated') {
      const codexDiff = extractCodexFileChanges(rawEvent, { cwd });
      diffAggregator.replaceSnapshot(codexDiff.changes);
      emitFileDiffSnapshot(events, 'codex-app-server', method, subagentRunId);
      return;
    }
    if (method === 'item/fileChange/patchUpdated') {
      const codexDiff = extractCodexFileChanges(rawEvent, { cwd });
      diffAggregator.recordIncremental(codexDiff.sourceId, codexDiff.changes, { failed: codexDiff.failed });
      emitFileDiffSnapshot(events, 'codex-app-server', method, subagentRunId);
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = isPlainRecord(params.item) ? params.item : null;
      const itemType = item?.type;
      const itemId = item?.id || params.itemId;
      if (itemType === 'agentMessage') {
        if (method === 'item/started') {
          const nextId = sanitizeId(itemId, `msg-${++messageSeq}`);
          if (openMessageId !== nextId) {
            closeOpenMessage(events);
            openMessageId = nextId;
            emit(events, { type: EventType.TEXT_MESSAGE_START, messageId: nextId, role: 'assistant', ...(subagentRunId ? { subagentRunId } : {}) });
          }
        } else if (openMessageId && (!itemId || openMessageId === sanitizeId(itemId))) {
          closeOpenMessage(events);
        } else {
          emitFullTextMessage(events, item.text || '', itemId, subagentRunId);
        }
        return;
      }
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'toolCall', 'webSearch'].includes(itemType)) {
        const toolName = item.tool || item.toolName || item.serverName || itemType;
        if (method === 'item/started') {
          emitToolStart(events, {
            toolCallId: itemId,
            toolCallName: toolName,
            args: item.command ?? item.arguments ?? item.input ?? item.changes,
            subagentRunId,
          });
        } else {
          emitToolEndAndResult(events, {
            toolCallId: itemId,
            toolCallName: toolName,
            result: item.aggregatedOutput ?? item.output ?? item.result ?? item.error ?? item.status ?? 'completed',
            isError: item.status === 'failed' || Boolean(item.error),
            subagentRunId,
          });
        }
        if (itemType === 'fileChange') {
          const codexDiff = extractCodexFileChanges(rawEvent, { cwd });
          if (method === 'item/started' && !codexDiff.failed && codexDiff.changes.length > 0) {
            diffAggregator.recordIncremental(codexDiff.sourceId || itemId, codexDiff.changes, { failed: false });
            emitFileDiffSnapshot(events, 'codex-app-server', `${method}:fileChange`, subagentRunId);
          } else if (method === 'item/completed') {
            diffAggregator.recordIncremental(codexDiff.sourceId || itemId, codexDiff.changes, { failed: codexDiff.failed });
            if (codexDiff.changes.length > 0 || codexDiff.failed) {
              emitFileDiffSnapshot(events, 'codex-app-server', `${method}:fileChange`, subagentRunId);
            }
          }
        } else if (method === 'item/completed' && (itemType === 'toolCall' || itemType === 'mcpToolCall')) {
          const isErr = item.status === 'failed' || Boolean(item.error);
          if (isErr) {
            diffAggregator.recordIncremental(itemId, [], { failed: true });
            if (hasEmittedFileDiff) {
              emitFileDiffSnapshot(events, 'codex-app-server', `${method}:${itemType}`, subagentRunId);
            }
          } else {
            const fallback = extractToolFallbackChanges({
              toolCallId: itemId,
              toolCallName: toolName,
              args: item.arguments ?? item.input,
              result: item.output ?? item.result,
              isError: false,
              cwd,
            });
            if (fallback.changes.length > 0) {
              diffAggregator.recordIncremental(fallback.sourceId || itemId, fallback.changes, { failed: false });
              emitFileDiffSnapshot(events, 'codex-app-server', `${method}:${itemType}:fallback`, subagentRunId);
            }
          }
        }
        return;
      }
      if (itemType === 'reasoning' || itemType === 'plan') {
        if (method === 'item/started') emitStepStart(events, itemType, subagentRunId);
        else emitStepFinish(events, itemType, subagentRunId);
        if (item.summary || item.text || item.content) {
          emitActivitySnapshot(events, {
            activityId: itemId || `codex-${itemType}`,
            activityType: 'generic',
            payload: { engine: 'codex-app-server', sourceType: `${method}:${itemType}`, item },
            subagentRunId,
          });
        }
        return;
      }
      if (itemType === 'collabAgentToolCall' || itemType === 'subagent') {
        const childId = item.subagentRunId || itemId;
        if (method === 'item/started') {
          handleSubagentEvent(events, 'started', { subagentRunId: childId, name: item.agent || item.name || 'subagent', description: item.prompt }, 'codex-app-server');
        } else if (item.status === 'failed' || item.error) {
          handleSubagentEvent(events, 'error', { subagentRunId: childId, message: item.error?.message || '子代理失败' }, 'codex-app-server');
        } else {
          handleSubagentEvent(events, 'finished', { subagentRunId: childId, result: item.result || item.status }, 'codex-app-server');
        }
        return;
      }
      emitGenericFallback(events, 'codex-app-server', `${method}:${itemType || 'unknown'}`, rawEvent, itemId || method, subagentRunId);
      return;
    }
    if (method === 'error' && params.willRetry === false && params.terminal === true) {
      emitTerminal(events, 'error', { message: params.error?.message || params.message || 'Codex 错误', code: 'CODEX_ERROR' });
      return;
    }
    emitGenericFallback(events, 'codex-app-server', method || 'codex/notification', rawEvent, undefined, subagentRunId);
  }

  function projectDsh(events, rawEvent, subagentRunId) {
    const type = rawEvent.type;
    if (type === 'harness-start' || type === 'dsh/start') {
      ensureStarted(events);
      return;
    }
    if (type === 'dsh/completed') {
      if (rawEvent.status === 'completed' || rawEvent.status === 'success') emitTerminal(events, 'completed');
      else if (rawEvent.status === 'cancelled') emitTerminal(events, 'cancelled');
      else emitTerminal(events, 'error', { message: rawEvent.message || 'DSH 执行失败', code: 'DSH_ERROR' });
      return;
    }
    if (type === 'text/delta' || type === 'assistant_delta' || type === 'message/delta') {
      emitTextDelta(events, rawEvent.delta ?? rawEvent.text, rawEvent.messageId, subagentRunId);
      return;
    }
    if (type === 'text/end' || type === 'assistant_message') {
      if (typeof rawEvent.text === 'string' && rawEvent.text && openMessageId !== sanitizeId(rawEvent.messageId, '')) {
        emitFullTextMessage(events, rawEvent.text, rawEvent.messageId, subagentRunId);
      } else {
        closeOpenMessage(events);
      }
      return;
    }
    if (type === 'tool/start') {
      emitToolStart(events, {
        toolCallId: rawEvent.toolCallId || rawEvent.id,
        toolCallName: rawEvent.toolName || rawEvent.name,
        args: rawEvent.arguments ?? rawEvent.args,
        parentMessageId: rawEvent.parentMessageId,
        subagentRunId,
      });
      return;
    }
    if (type === 'tool/args') {
      emitToolStart(events, {
        toolCallId: rawEvent.toolCallId || rawEvent.id,
        toolCallName: rawEvent.toolName || 'tool',
        args: rawEvent.delta ?? rawEvent.args,
        subagentRunId,
      });
      return;
    }
    if (type === 'tool/end') {
      const id = sanitizeId(rawEvent.toolCallId || rawEvent.id, '');
      const info = id ? openToolCalls.get(id) : null;
      if (info && !info.ended) {
        info.ended = true;
        emit(events, { type: EventType.TOOL_CALL_END, toolCallId: id, ...(subagentRunId ? { subagentRunId } : {}) });
      }
      return;
    }
    if (type === 'tool/result') {
      emitToolEndAndResult(events, {
        toolCallId: rawEvent.toolCallId || rawEvent.id,
        toolCallName: rawEvent.toolName || 'tool',
        result: rawEvent.content ?? rawEvent.result ?? '',
        isError: Boolean(rawEvent.isError),
        subagentRunId,
      });
      return;
    }
    emitGenericFallback(events, 'dsh', type || rawEvent.method || 'dsh/event', rawEvent, rawEvent.activityId || rawEvent.id, subagentRunId);
  }

  function projectCli(events, rawEvent, subagentRunId) {
    const type = rawEvent.type;
    if (type === 'thread.started' || type === 'process/started') {
      ensureStarted(events);
      return;
    }
    if (type === 'turn.completed') {
      if (rawEvent.status && rawEvent.status !== 'completed' && rawEvent.status !== 'success') {
        if (rawEvent.status === 'cancelled' || rawEvent.status === 'interrupted') emitTerminal(events, 'cancelled');
        else emitTerminal(events, 'error', { message: rawEvent.message || 'CLI 执行未成功', code: 'CLI_TURN_FAILED' });
      } else {
        emitTerminal(events, 'completed');
      }
      return;
    }
    if (type === 'turn.failed' || (type === 'error' && rawEvent.recoverable !== true)) {
      emitTerminal(events, 'error', { message: rawEvent.message || rawEvent.error?.message || 'CLI 执行失败', code: rawEvent.code || 'CLI_ERROR' });
      return;
    }
    if (type === 'stream_event' && isPlainRecord(rawEvent.event)) {
      const ev = rawEvent.event;
      if (ev.type === 'content_block_delta' && typeof ev.delta?.text === 'string') {
        emitTextDelta(events, ev.delta.text, rawEvent.messageId, subagentRunId);
        return;
      }
      if (ev.type === 'content_block_stop') {
        closeOpenMessage(events);
        return;
      }
    }
    if (type === 'assistant' && Array.isArray(rawEvent.message?.content)) {
      const text = rawEvent.message.content
        .filter(c => c && c.type === 'text' && typeof c.text === 'string')
        .map(c => c.text)
        .join('');
      if (text) emitFullTextMessage(events, text, rawEvent.message.id, subagentRunId);
      else emitGenericFallback(events, 'cli', 'assistant', rawEvent, rawEvent.message.id, subagentRunId);
      return;
    }
    if (type === 'message' && rawEvent.role === 'assistant' && typeof rawEvent.content === 'string') {
      emitTextDelta(events, rawEvent.content, rawEvent.messageId, subagentRunId);
      return;
    }
    if (type === 'text' || type === 'text/delta') {
      const text = rawEvent.delta ?? rawEvent.text ?? rawEvent.part?.text;
      if (typeof text === 'string') {
        emitTextDelta(events, text, rawEvent.messageId, subagentRunId);
        return;
      }
    }
    if (type === 'tool_use') {
      emitToolStart(events, {
        toolCallId: rawEvent.id || rawEvent.toolCallId,
        toolCallName: rawEvent.name || 'tool',
        args: rawEvent.input,
        subagentRunId,
      });
      return;
    }
    if (type === 'tool_result') {
      emitToolEndAndResult(events, {
        toolCallId: rawEvent.tool_use_id || rawEvent.toolCallId,
        toolCallName: rawEvent.name || 'tool',
        result: rawEvent.content ?? '',
        isError: Boolean(rawEvent.is_error),
        subagentRunId,
      });
      return;
    }
    if ((type === 'item.started' || type === 'item.completed') && isPlainRecord(rawEvent.item)) {
      const item = rawEvent.item;
      if (item.type === 'agent_message' || item.type === 'agentMessage') {
        if (type === 'item.completed') emitFullTextMessage(events, item.text || '', item.id, subagentRunId);
        else emitTextDelta(events, item.text || '', item.id, subagentRunId);
        return;
      }
      if (['command_execution', 'mcp_tool_call', 'tool_call'].includes(item.type)) {
        if (type === 'item.started') {
          emitToolStart(events, {
            toolCallId: item.id,
            toolCallName: item.tool || item.command || item.type,
            args: item.arguments ?? item.input ?? item.command,
            subagentRunId,
          });
        } else {
          emitToolEndAndResult(events, {
            toolCallId: item.id,
            toolCallName: item.tool || item.command || item.type,
            result: item.aggregated_output ?? item.output ?? item.result ?? item.status ?? 'completed',
            isError: item.status === 'failed' || (Number.isInteger(item.exit_code) && item.exit_code !== 0),
            subagentRunId,
          });
        }
        return;
      }
      emitGenericFallback(events, 'cli', `${type}:${item.type || 'unknown'}`, rawEvent, item.id || type, subagentRunId);
      return;
    }
    emitGenericFallback(events, 'cli', type || rawEvent.method || 'cli/event', rawEvent, rawEvent.activityId || rawEvent.id, subagentRunId);
  }

  function project(rawEvent) {
    if (terminal) return [];
    if (!isPlainRecord(rawEvent)) {
      const events = [];
      ensureStarted(events);
      emitGenericFallback(events, defaultEngine, 'non-object-event', { value: rawEvent });
      return events;
    }
    const sourceEngine = rawEvent.engine !== undefined ? normalizeEngineName(rawEvent.engine) : defaultEngine;
    const events = [];
    ensureStarted(events);
    const subagentRunId = validSubagentAttr(rawEvent.subagentRunId);
    if (handleNormalizedCommon(events, rawEvent, sourceEngine, subagentRunId)) {
      return events;
    }
    if (sourceEngine === 'acp') projectAcp(events, rawEvent, subagentRunId);
    else if (sourceEngine === 'codex-app-server') projectCodex(events, rawEvent, subagentRunId);
    else if (sourceEngine === 'dsh') projectDsh(events, rawEvent, subagentRunId);
    else projectCli(events, rawEvent, subagentRunId);
    return events;
  }

  function projectBatch(rawEvents, { coalesce = false } = {}) {
    if (!Array.isArray(rawEvents)) throw fail('事件批次必须是数组', 'AGUI_PROJECTOR_INVALID_BATCH');
    const all = [];
    for (const item of rawEvents) {
      all.push(...project(item));
    }
    if (!coalesce) return all;
    const latestSnapshotIndex = new Map();
    for (let i = 0; i < all.length; i++) {
      if (all[i].type === EventType.ACTIVITY_SNAPSHOT) {
        latestSnapshotIndex.set(all[i].messageId, i);
      }
    }
    return all.filter((ev, idx) => {
      if (ev.type !== EventType.ACTIVITY_SNAPSHOT) return true;
      return latestSnapshotIndex.get(ev.messageId) === idx;
    });
  }

  function finalize({ reason } = {}) {
    if (terminal) return [];
    const events = [];
    ensureStarted(events);
    emitTerminal(events, 'unknown', {
      message: reason ? `未收到明确的完成终态（${sanitizeString(reason, 160)}），结果待核查。` : '未收到明确的运行完成终态，结果待核查。',
      code: 'RUN_OUTCOME_UNKNOWN',
      status: 'unknown',
    });
    return events;
  }

  return Object.freeze({
    project,
    push: project,
    projectBatch,
    finalize,
    coalescedActivities: () => Array.from(activities.values()).map(entry => entry.snapshot),
    getActivity: activityId => activities.get(sanitizeId(activityId, ''))?.snapshot || null,
    getDiffSummary: () => diffAggregator.getSummary(),
    state: () => Object.freeze({
      engine: defaultEngine,
      threadId,
      runId,
      started,
      terminal: Boolean(terminal),
      status: terminal ? terminal.status : (started ? 'running' : 'idle'),
      openMessageId,
      openToolCallIds: [...openToolCalls.keys()],
      openSteps: [...openSteps],
      subagents: Object.fromEntries([...subagents.entries()].map(([id, info]) => [id, { ...info }])),
      activityCount: activities.size,
    }),
  });
}

module.exports = {
  SUPPORTED_ENGINES,
  MAX_ACTIVITY_PREVIEW_BYTES,
  MAX_FILE_DIFF_ACTIVITY_BYTES,
  normalizeEngineName,
  sanitizeActivityPayload,
  createRuntimeAguiProjector,
};
