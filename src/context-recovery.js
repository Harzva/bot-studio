'use strict';

const STRONG_CODES = new Set([
  'contextWindowExceeded',
  'context_length_exceeded',
  'model_context_window_exceeded',
  'context_length_exceeded_error',
]);
const TEXT_PATTERNS = [
  /context\s+(?:window|length)\s*(?:exceeded|overflow(?:ed)?|too\s+(?:small|long)|limit\s+exceeded)/i,
  /maximum\s+context\s+length/i,
  /exceed(?:s|ed)?\s+(?:the\s+)?(?:model\s+)?context\s+(?:window|length)/i,
  /input\s+exceeds\s+the\s+context\s+window/i,
  /prompt\s+is\s+too\s+long/i,
  /(?:上下文|上下文窗口|上下文长度).{0,24}(?:超限|超过|溢出|过长)/,
  /(?:超出|超过).{0,12}(?:上下文|context\s+(?:window|length))/i,
];

const clean = value => String(value || '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
  .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, 'Bearer [redacted]')
  .replace(/((?:api[_-]?key|authorization|token)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
  .slice(0, 500);

function messageOf(error) {
  const native = error && (error.nativeError || error.cause);
  return String(native && native.message || error && error.message || '');
}

function codeOf(error) {
  const native = error && (error.nativeError || error.cause);
  return String(native && native.code || error && error.code || '');
}

function classifyContextOverflow(error, context = {}) {
  const code = codeOf(error);
  const message = messageOf(error);
  const structured = context.structured && typeof context.structured === 'object' ? context.structured : null;
  const structuredCode = structured ? String(structured.code || '') : '';
  const structuredMessage = structured ? String(structured.message || structured.detail || '') : '';
  const strongCode = STRONG_CODES.has(code) ? code : STRONG_CODES.has(structuredCode) ? structuredCode : '';
  const matchedBy = strongCode ? 'code' : TEXT_PATTERNS.some(pattern => pattern.test(structuredMessage)) ? 'structured-message'
    : TEXT_PATTERNS.some(pattern => pattern.test(message)) ? 'bounded-text' : null;
  if (!matchedBy) return { matched: false };
  const terminal = context.terminal === true || context.explicitTerminal === true ||
    error?.outcomeUnknown === false || structured?.terminal === true || structured?.outcomeUnknown === false;
  const excerptSource = [message, structuredMessage].filter(Boolean).join(' | ');
  return {
    matched: true,
    reason: 'CONTEXT_WINDOW_EXCEEDED',
    rawCode: clean(strongCode || code || structuredCode),
    matchedBy,
    terminal,
    rawMessageExcerpt: clean(excerptSource),
  };
}

function recoveryEvidence(classification, details = {}) {
  if (!classification || !classification.matched) return null;
  return {
    reason: classification.reason,
    rawCode: classification.rawCode,
    matchedBy: classification.matchedBy,
    rawMessageExcerpt: classification.rawMessageExcerpt,
    terminal: classification.terminal === true,
   ...details,
  };
}

function nextSessionMode(transport) {
  if (transport === 'acp') return 'new-acp-session';
  if (transport === 'cli') return 'manual-cli-retry';
  return 'new-codex-thread';
}

async function recoverNativeContextOverflow(error, {
  transport = 'unknown', sessionKey = null, runId = null, structured = null, terminalHint = false,
  invalidateAcp = null, invalidateCodexHome = null,
} = {}) {
  let recovery = error?.contextRecovery?.reason === 'CONTEXT_WINDOW_EXCEEDED'
    ? { ...error.contextRecovery } : null;
  if (!recovery) {
    const overflow = classifyContextOverflow(error, { transport, structured, terminal: terminalHint });
    if (!overflow.matched) return null;
    recovery = recoveryEvidence(overflow, {
      transport,
      terminal: overflow.terminal,
      detached: false,
      persistence: 'not-needed',
      nextSessionMode: nextSessionMode(transport),
    });
  }
  if (recovery.terminal === true && sessionKey) {
    if (transport === 'acp') {
      try {
        if (typeof invalidateAcp !== 'function') throw Object.assign(new Error('ACP session invalidation is unavailable'), {
          code: 'CONTEXT_RECOVERY_UNAVAILABLE',
        });
        const invalidated = await invalidateAcp(sessionKey, { reason: 'CONTEXT_WINDOW_EXCEEDED', runId });
        recovery = {
          ...recovery,
          detached: true,
          detachedAt: new Date().toISOString(),
          previousNativeSessionId: invalidated.previousSessionId || recovery.previousNativeSessionId || null,
          persistence: invalidated.persistence,
        };
      } catch (invalidError) {
        recovery = {
          ...recovery,
          detached: false,
          persistence: 'failed',
          ...(invalidError.previousSessionId || invalidError.previousNativeSessionId
            ? { previousNativeSessionId: invalidError.previousSessionId || invalidError.previousNativeSessionId }
            : {}),
          persistenceError: { code: invalidError.code || 'CONTEXT_RECOVERY_FAILED' },
        };
      }
    } else if (transport === 'appserver') {
      try {
        if (typeof invalidateCodexHome !== 'function') throw Object.assign(new Error('Codex Home invalidation is unavailable'), {
          code: 'CONTEXT_RECOVERY_UNAVAILABLE',
        });
        const invalidated = await invalidateCodexHome(sessionKey, 'CONTEXT_WINDOW_EXCEEDED');
        recovery = {
          ...recovery,
          ...(invalidated.alreadyDetached ? {} : { detached: true, detachedAt: new Date().toISOString() }),
          previousNativeSessionId: invalidated.previousNativeSessionId || recovery.previousNativeSessionId || null,
          persistence: invalidated.persistence,
        };
      } catch (invalidError) {
        recovery = {
          ...recovery,
          detached: false,
          persistence: 'failed',
          ...(invalidError.previousNativeSessionId ? { previousNativeSessionId: invalidError.previousNativeSessionId } : {}),
          persistenceError: { code: invalidError.code || 'CONTEXT_RECOVERY_FAILED' },
        };
      }
    }
  }
  error.contextRecovery = recovery;
  return recovery;
}

module.exports = {
  classifyContextOverflow,
  recoveryEvidence,
  recoverNativeContextOverflow,
  nextSessionMode,
  STRONG_CODES,
  TEXT_PATTERNS,
};
