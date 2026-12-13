'use strict';

// Deterministic control gate. This classifier does not execute a switch or call
// the Agent. Only a finalized transcript may be admitted through this gate.
const BACKENDS = Object.freeze({ 标准: 'standard', 流式: 'streaming', 实时语音: 'realtime' });
const ordinary = reason => ({ kind: 'ordinary', reason });

function classifyVoiceControl({ text, final = false } = {}) {
  if (final !== true) return { kind: 'pending', reason: 'transcript-not-final' };
  if (typeof text !== 'string' || !text.trim() || text.length > 4096)
    return { kind: 'invalid', reason: 'invalid-transcript' };
  // Quoted/negated/descriptive phrases never acquire control authority by
  // containing a command. Do not strip quotes or remove inner punctuation.
  if (/[\r\n\u0000-\u001f]/u.test(text) || /[“”‘’「」『』"'`《》]/u.test(text))
    return ordinary('quoted-or-multiline');
  const value = text.trim().replace(/[。.!！?？]+$/u, '').trim();
  const direct = value.replace(/^请\s*/u, '');
  if (direct === '现在是什么方案') return { kind: 'get_backend' };
  if (/[?？]\s*$/u.test(text) && /^(?:切换到(?:标准|流式|实时语音)方案|取消切换|打开方案菜单)$/u.test(direct))
    return { kind: 'clarify', reason: 'question-is-not-a-control-confirmation' };
  if (direct === '取消切换') return { kind: 'cancel_switch' };
  if (direct === '打开方案菜单') return { kind: 'open_menu' };
  const match = /^切换到(标准|流式|实时语音)方案(?:[，,]\s*然后\s*(.+))?$/u.exec(direct);
  if (match) {
    const remainder = match[2];
    // Multiple control decisions in one utterance are ambiguous. A normal
    // mixed task is deliberately not forwarded across the backend boundary.
    if (remainder && /切换|方案|取消|菜单/u.test(remainder))
      return { kind: 'clarify', reason: 'multiple-control-decisions' };
    return { kind: 'switch_backend', backendId: BACKENDS[match[1]],
      when: 'next_turn', continuePromptRequired: Boolean(remainder), remainderDiscarded: Boolean(remainder) };
  }
  if (/^(?:切换方案|切换到[^，,。.!！?？]{1,24}方案)$/u.test(direct))
    return { kind: 'clarify', reason: 'backend-not-explicitly-supported' };
  return ordinary('not-an-explicit-control-command');
}

module.exports = { classifyVoiceControl };
