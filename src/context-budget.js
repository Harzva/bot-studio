'use strict';

const TRUNCATED = '\n[文本已截断]\n';
const DEFAULT_RATIO = 0.75;
const DEFAULT_OVERHEAD_TOKENS = 512;
const DEFAULT_MESSAGE_OVERHEAD_TOKENS = 8;
const DEFAULT_IMAGE_TOKENS = 1024;
const DEFAULT_AUDIO_TOKENS = 2048;
const ESTIMATOR_NAME = 'openbot-heuristic';
const ESTIMATOR_VERSION = '1';
const SAFETY_MARGIN = 0.05;

function clipMiddle(text, cap) {
  if (text.length <= cap) return text;
  if (cap <= TRUNCATED.length) return cap ? '…' : '';
  const room = cap - TRUNCATED.length;
  let head = Math.ceil(room / 2);
  let tail = text.length - (room - head);
  if (/[\uD800-\uDBFF]/.test(text.charAt(head - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(head))) head -= 1;
  if (/[\uD800-\uDBFF]/.test(text.charAt(tail - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(tail))) tail += 1;
  return text.slice(0, head) + TRUNCATED + text.slice(tail);
}

function estimateTextTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let ascii = 0, wide = 0, other = 0;
  for (const char of text) {
    const point = char.codePointAt(0);
    if (point <= 0x7f) ascii += 1;
    else if (point >= 0x2e80 && point <= 0x9fff || point >= 0xf900 && point <= 0xfaff ||
             point >= 0xfe30 && point <= 0xfe4f || point >= 0xff00 && point <= 0xffef || point > 0xffff) wide += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + wide + other / 2));
}

function textSlots(message, includeMedia = true) {
  const slots = [];
  if (typeof message.text === 'string') slots.push(['text', -1, message.text]);
  if (typeof message.content === 'string') slots.push(['content', -1, message.content]);
  if (Array.isArray(message.content)) message.content.forEach((part, index) => {
    if (part && typeof part.text === 'string') slots.push(['content', index, part.text]);
    if (includeMedia && part && ['image_url', 'image', 'input_image'].includes(part.type)) slots.push(['media', index, '']);
    if (includeMedia && part && ['audio', 'input_audio'].includes(part.type)) slots.push(['audio', index, '']);
  });
  return slots;
}

function mediaTokens(message) {
  let total = 0;
  const parts = Array.isArray(message.content) ? message.content : [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (['image_url', 'image', 'input_image'].includes(part.type)) total += DEFAULT_IMAGE_TOKENS;
    else if (['audio', 'input_audio'].includes(part.type)) total += DEFAULT_AUDIO_TOKENS;
    else if (part.type !== 'text' && typeof part.text !== 'string') total += DEFAULT_IMAGE_TOKENS;
  }
  return total;
}

function fixedTokens(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new TypeError('上下文消息格式无效');
  const tool = Array.isArray(message.tool_calls) && message.tool_calls.length
    ? estimateTextTokens(JSON.stringify(message.tool_calls)) + message.tool_calls.length * 16 : 0;
  const id = typeof message.tool_call_id === 'string' ? estimateTextTokens(message.tool_call_id) : 0;
  const reasoning = typeof message.reasoning_content === 'string' ? estimateTextTokens(message.reasoning_content) : 0;
  return tool + id + reasoning + mediaTokens(message) + DEFAULT_MESSAGE_OVERHEAD_TOKENS;
}

function estimateMessageTokens(message) {
  const fixed = fixedTokens(message);
  const text = textSlots(message, false).filter(slot => slot[2]).reduce((sum, slot) => sum + estimateTextTokens(slot[2]), 0);
  return fixed + text;
}

function estimateMessagesTokens(messages) {
  return estimateContext(messages).tokens;
}

function estimateContext(messages) {
  if (!Array.isArray(messages)) throw new TypeError('上下文必须是消息数组');
  const parts = messages.map(estimateMessageTokens);
  const rawTokens = parts.reduce((sum, value) => sum + value, 0);
  const tokens = Math.ceil(rawTokens * (1 + SAFETY_MARGIN));
  return {
    tokens,
    method: ESTIMATOR_NAME + '/' + ESTIMATOR_VERSION,
    version: ESTIMATOR_VERSION,
    parts: { messages: parts.length, rawTokens, safetyMarginTokens: tokens - rawTokens },
  };
}

function clipTextToTokens(text, maxTokens) {
  if (typeof text !== 'string' || !text) return '';
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) return '';
  if (estimateTextTokens(text) <= maxTokens) return text;
  let low = 0, high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTextTokens(clipMiddle(text, middle)) <= maxTokens) low = middle;
    else high = middle - 1;
  }
  return clipMiddle(text, low);
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function planContextBudget(capability, { ratio = DEFAULT_RATIO, protocolOverheadTokens = DEFAULT_OVERHEAD_TOKENS } = {}) {
  const window = capability && capability.contextWindowTokens;
  if (!Number.isSafeInteger(window) || window <= 0) {
    return { mode: 'char-fallback', contextWindowTokens: null, maxOutputTokens: null,
      source: capability && capability.source || 'unknown', capabilityDigest: capability && capability.digest || null,
      fallbackReason: capability && capability.unknownReason || 'missing-window', ratio,
      estimator: { name: ESTIMATOR_NAME, version: ESTIMATOR_VERSION } };
  }
  const maxOutput = Number.isSafeInteger(capability.maxOutputTokens) && capability.maxOutputTokens > 0
    ? capability.maxOutputTokens : null;
  const upperReserve = Math.max(512, Math.floor(window / 4));
  const outputReserveTokens = maxOutput === null
    ? clamp(Math.floor(window / 8), 512, 4096)
    : clamp(maxOutput, 512, upperReserve);
  const effectiveInputTokens = window - outputReserveTokens - protocolOverheadTokens;
  if (effectiveInputTokens < 2048) {
    throw Object.assign(new Error('模型上下文窗口过小，无法同时保留规则、输出和工具协议'),
      { code: 'CONTEXT_WINDOW_TOO_SMALL', details: { contextWindowTokens: window, outputReserveTokens, protocolOverheadTokens } });
  }
  return {
    mode: 'token',
    contextWindowTokens: window,
    maxOutputTokens: maxOutput,
    source: capability.source || 'unknown',
    capabilityDigest: capability.digest || null,
    outputReserveTokens,
    protocolOverheadTokens,
    effectiveInputTokens,
    hardInputTokens: effectiveInputTokens,
    triggerTokens: Math.floor(effectiveInputTokens * ratio),
    ratio,
    estimator: { name: ESTIMATOR_NAME, version: ESTIMATOR_VERSION },
  };
}

module.exports = {
  TRUNCATED,
  DEFAULT_RATIO,
  DEFAULT_OVERHEAD_TOKENS,
  SAFETY_MARGIN,
  ESTIMATOR_NAME,
  ESTIMATOR_VERSION,
  estimateTextTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateContext,
  fixedTokens,
  textSlots,
  mediaTokens,
  clipTextToTokens,
  clipMiddle,
  planContextBudget,
};
