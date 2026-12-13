'use strict';

const USAGE_FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'];
const DURATION_FIELDS = ['turnDurationMs', 'firstTokenMs', 'reasoningDurationMs'];

function normalizeUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const entries = USAGE_FIELDS
    .filter(key => Number.isSafeInteger(value[key]) && value[key] >= 0)
    .map(key => [key, value[key]]);
  return entries.length ? Object.fromEntries(entries) : null;
}

function normalizeTaskReceiptMetrics(value) {
  if (!value || typeof value !== 'object') return null;
  const safe = {};
  if (typeof value.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value.model) && !/^(?:auto|group)\//i.test(value.model)) safe.model = value.model;
  if (typeof value.reasoningEffort === 'string' && /^[a-z][a-z0-9_-]{0,19}$/.test(value.reasoningEffort)) safe.reasoningEffort = value.reasoningEffort;
  for (const name of DURATION_FIELDS) {
    if (Number.isSafeInteger(value[name]) && value[name] >= 0) safe[name] = value[name];
  }
  const usage = normalizeUsage(value.usage);
  const lastUsage = normalizeUsage(value.lastUsage);
  if (usage) safe.usage = usage;
  if (lastUsage) safe.lastUsage = lastUsage;
  return Object.keys(safe).length ? safe : null;
}

function apiTaskReceiptMetrics(response, turnDurationMs) {
  const reported = response.usage || {};
  return normalizeTaskReceiptMetrics({ model: response.reportedModel, turnDurationMs, usage: {
    inputTokens: reported.inputTokens ?? reported.prompt_tokens ?? reported.input_tokens,
    cachedInputTokens: reported.cachedInputTokens ?? reported.prompt_tokens_details?.cached_tokens,
    outputTokens: reported.outputTokens ?? reported.completion_tokens ?? reported.output_tokens,
    reasoningOutputTokens: reported.reasoningOutputTokens ?? reported.completion_tokens_details?.reasoning_tokens,
    totalTokens: reported.totalTokens ?? reported.total_tokens
  } });
}

module.exports = { normalizeUsage, normalizeTaskReceiptMetrics, apiTaskReceiptMetrics };
