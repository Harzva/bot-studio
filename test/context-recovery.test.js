'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyContextOverflow,
  recoveryEvidence,
  recoverNativeContextOverflow,
} = require('../src/context-recovery');

test('strong provider codes classify as context overflow', () => {
  for (const code of ['contextWindowExceeded', 'context_length_exceeded', 'model_context_window_exceeded',
    'context_length_exceeded_error']) {
    const result = classifyContextOverflow(Object.assign(new Error('failed'), { code }), { transport: 'acp' });
    assert.equal(result.matched, true);
    assert.equal(result.reason, 'CONTEXT_WINDOW_EXCEEDED');
    assert.equal(result.rawCode, code);
    assert.equal(result.matchedBy, 'code');
  }
});

test('bounded English and Chinese text matches without classifying ordinary provider errors', () => {
  for (const message of ['input exceeds the context window', 'maximum context length is 128000 tokens',
    'context length exceeded', 'this request exceeds the model context window',
    'prompt is too long for this model', '上下文窗口超限，请缩短输入', '已超过上下文长度限制']) {
    assert.equal(classifyContextOverflow(new Error(message), { transport: 'cli' }).matched, true, message);
  }
  for (const [message, code] of [['invalid request', 'invalid_request_error'], ['unauthorized', 'unauthorized'],
    ['rate limited', 'rateLimitExceeded'], ['socket hang up', 'NETWORK'], ['400 bad request', 'API_ERROR'],
    ['context window usage is 42%', 'API_ERROR'], ['context length limit: 128000 tokens', 'API_ERROR'],
    ['model context window details', 'API_ERROR']]) {
    const result = classifyContextOverflow(Object.assign(new Error(message), { code }), { transport: 'acp', dispatched: true });
    assert.equal(result.matched, false, message + ':' + code);
  }
});

test('structured messages are classified separately from unstructured transport text', () => {
  const error = Object.assign(new Error('wrapped'), { outcomeUnknown: false });
  const result = classifyContextOverflow(error, { structured: { message: 'context length exceeded', code: 'API_ERROR' } });
  assert.equal(result.matched, true);
  assert.equal(result.matchedBy, 'structured-message');
  assert.equal(result.terminal, true);
});

test('transport dispatch alone is not a protocol terminal state', () => {
  const dispatched = classifyContextOverflow(new Error('context window exceeded'), { transport: 'acp', dispatched: true });
  assert.equal(dispatched.matched, true);
  assert.equal(dispatched.terminal, false);
  const terminal = classifyContextOverflow(new Error('context window exceeded'), { transport: 'acp', terminal: true });
  assert.equal(terminal.terminal, true);
  const unknown = classifyContextOverflow(Object.assign(new Error('context window exceeded'), { outcomeUnknown: true }),
    { transport: 'acp' });
  assert.equal(unknown.terminal, false);
});

test('recovery evidence is bounded and redacts credentials and control characters', () => {
  const secret = 'sk-1234567890abcdef';
  const result = classifyContextOverflow(new Error('context window exceeded; Bearer ' + secret + '; api_key=private-value\u0000'),
    { transport: 'cli' });
  const evidence = recoveryEvidence(result, { transport: 'cli', nextSessionMode: 'manual-cli-retry' });
  assert.equal(evidence.reason, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(evidence.transport, 'cli');
  assert.ok(evidence.rawMessageExcerpt.length <= 500);
  assert.equal(evidence.rawMessageExcerpt.includes(secret), false);
  assert.equal(evidence.rawMessageExcerpt.includes('private-value'), false);
  assert.equal(/[\u0000-\u001f\u007f]/.test(evidence.rawMessageExcerpt), false);
});

test('non-overflow returns no recovery evidence', () => {
  assert.equal(recoveryEvidence(classifyContextOverflow(new Error('boom'))), null);
});

test('terminal ACP recovery invalidates only the named session and preserves the prior id', async () => {
  const calls = [];
  const error = Object.assign(new Error('context window exceeded'), {
    code: 'ACP_MODEL_REQUEST_FAILED',
    rpcCode: -32000,
  });
  const recovery = await recoverNativeContextOverflow(error, {
    transport: 'acp',
    sessionKey: 'owned:one',
    runId: 'run-one',
    terminalHint: true,
    invalidateAcp: async (key, detail) => {
      calls.push({ key, detail });
      return { alreadyDetached: false, previousSessionId: 'native-one', persistence: 'confirmed' };
    },
  });
  assert.deepEqual(calls, [{ key: 'owned:one', detail: { reason: 'CONTEXT_WINDOW_EXCEEDED', runId: 'run-one' } }]);
  assert.equal(recovery.reason, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(recovery.terminal, true);
  assert.equal(recovery.detached, true);
  assert.equal(recovery.previousNativeSessionId, 'native-one');
  assert.equal(recovery.persistence, 'confirmed');
  assert.equal(recovery.nextSessionMode, 'new-acp-session');
  assert.equal(error.contextRecovery, recovery);
});

test('unknown overflow and persistence failure never claim a new native session', async () => {
  const unknownError = new Error('context window exceeded');
  const unknown = await recoverNativeContextOverflow(unknownError, {
    transport: 'acp',
    sessionKey: 'owned:unknown',
    invalidateAcp: async () => assert.fail('unknown outcomes must not invalidate'),
  });
  assert.equal(unknown.terminal, false);
  assert.equal(unknown.detached, false);
  assert.equal(unknown.persistence, 'not-needed');

  const persistError = new Error('context length exceeded');
  const failed = await recoverNativeContextOverflow(persistError, {
    transport: 'appserver',
    sessionKey: 'owned:codex',
    terminalHint: true,
    invalidateCodexHome: async () => {
      throw Object.assign(new Error('disk failed'), {
        code: 'CONTEXT_RECOVERY_PERSIST_FAILED',
        previousNativeSessionId: 'native-codex',
      });
    },
  });
  assert.equal(failed.terminal, true);
  assert.equal(failed.detached, false);
  assert.equal(failed.persistence, 'failed');
  assert.equal(failed.previousNativeSessionId, 'native-codex');
  assert.equal(failed.persistenceError.code, 'CONTEXT_RECOVERY_PERSIST_FAILED');
});

test('CLI overflow is terminal evidence but remains a manual retry', async () => {
  const error = Object.assign(new Error('prompt is too long'), { code: 'CLI_EXIT_1' });
  const recovery = await recoverNativeContextOverflow(error, { transport: 'cli', terminalHint: true });
  assert.equal(recovery.terminal, true);
  assert.equal(recovery.nextSessionMode, 'manual-cli-retry');
  assert.equal(recovery.detached, false);
  assert.equal(recovery.persistence, 'not-needed');
});
