'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  capability,
} = require('../src/model-capabilities');
const {
  estimateTextTokens, estimateMessageTokens, estimateMessagesTokens, estimateContext,
  clipTextToTokens, planContextBudget, mediaTokens, fixedTokens, SAFETY_MARGIN,
} = require('../src/context-budget');
const { compactContext } = require('../src/context-compact');

test('known windows reserve output and derive a trigger threshold', () => {
  const plan = planContextBudget(capability({ modelId: 'm', contextWindowTokens: 131072, maxOutputTokens: 8192 }));
  assert.equal(plan.mode, 'token');
  assert.equal(plan.contextWindowTokens, 131072);
  assert.equal(plan.outputReserveTokens, 8192);
  assert.equal(plan.protocolOverheadTokens, 512);
  assert.equal(plan.effectiveInputTokens, 122368);
  assert.equal(plan.hardInputTokens, 122368);
  assert.equal(plan.triggerTokens, 91776);
  assert.equal(plan.estimator.name, 'openbot-heuristic');
});

test('unknown output reserve is bounded and never exceeds a quarter of the window', () => {
  const small = planContextBudget(capability({ modelId: 'm', contextWindowTokens: 8192 }));
  assert.equal(small.outputReserveTokens, 1024);
  assert.equal(small.effectiveInputTokens, 6656);
  assert.equal(small.triggerTokens, 4992);
  const large = planContextBudget(capability({ modelId: 'm', contextWindowTokens: 200000 }));
  assert.equal(large.outputReserveTokens, 4096);
  const hugeOutput = planContextBudget(capability({ modelId: 'm', contextWindowTokens: 10000, maxOutputTokens: 50000 }));
  assert.equal(hugeOutput.outputReserveTokens, 2500);
  assert.equal(hugeOutput.effectiveInputTokens, 6988);
});

test('a window too small for rules and protocol fails before dispatch', () => {
  assert.throws(() => planContextBudget(capability({ modelId: 'm', contextWindowTokens: 1000, maxOutputTokens: 500 })),
    { code: 'CONTEXT_WINDOW_TOO_SMALL' });
});

test('an unknown window explicitly falls back to the character policy', () => {
  const plan = planContextBudget(capability({ modelId: 'm', source: 'unknown', unknownReason: 'missing' }));
  assert.equal(plan.mode, 'char-fallback');
  assert.equal(plan.contextWindowTokens, null);
  assert.equal(plan.fallbackReason, 'missing');
  assert.equal(plan.estimator.version, '1');
});

test('text estimation is conservative for ASCII, CJK, full-width and emoji', () => {
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('你好'), 2);
  assert.equal(estimateTextTokens('ＡＢ'), 2);
  assert.equal(estimateTextTokens('😀😀'), 2);
  assert.equal(estimateTextTokens('a你b'), 2);
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('x'.repeat(1000)), estimateTextTokens('x'.repeat(1000)));
});

test('tool calls, results, reasoning and media count as fixed structure', () => {
  const tool = { role: 'assistant', content: '', reasoning_content: 'think',
    tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{"path":"x"}' } }] };
  assert.ok(fixedTokens(tool) > 8);
  const image = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] };
  const audio = { role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AAAA' } }] };
  const unknown = { role: 'user', content: [{ type: 'provider_media', payload: 'opaque' }] };
  assert.equal(mediaTokens(image), 1024);
  assert.equal(mediaTokens(audio), 2048);
  assert.equal(mediaTokens(unknown), 1024);
  assert.ok(estimateMessageTokens(image) >= 1024);
  assert.ok(estimateMessageTokens(audio) >= 2048);
  assert.ok(estimateMessageTokens(unknown) >= 1024);
});

test('message estimation applies a documented 5 percent safety margin deterministically', () => {
  const messages = [{ role: 'user', content: 'x'.repeat(400) }, { role: 'assistant', content: '你好' }];
  const raw = messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const estimate = estimateContext(messages);
  assert.equal(estimate.tokens, Math.ceil(raw * (1 + SAFETY_MARGIN)));
  assert.equal(estimate.method, 'openbot-heuristic/1');
  assert.equal(estimate.parts.rawTokens, raw);
  assert.equal(estimateMessagesTokens(messages), estimate.tokens);
  assert.deepEqual(estimateContext(messages), estimate);
});

test('text clipping returns a deterministic bounded view and preserves surrogate pairs', () => {
  const text = 'START' + '😀'.repeat(1000) + 'END';
  const clipped = clipTextToTokens(text, 20);
  assert.ok(estimateTextTokens(clipped) <= 20);
  assert.match(clipped, /^START/);
  assert.match(clipped, /END$/);
  assert.equal(clipTextToTokens(text, 20), clipped);
  assert.equal(clipTextToTokens(text, 0), '');
});

test('token-aware compactContext respects maxTokens without splitting tool pairs', () => {
  const call = { role: 'assistant', content: '', tool_calls: [
    { id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } },
    { id: 'b', type: 'function', function: { name: 'read', arguments: '{}' } }] };
  const messages = [{ role: 'system', content: 'Always check permissions.' },
    { role: 'user', content: 'Original goal.' },
    ...Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user',
      content: ('history ' + index + ' ').repeat(200) })),
    { role: 'user', content: 'Current task.' }, call,
    { role: 'tool', tool_call_id: 'b', content: 'result B '.repeat(300) },
    { role: 'tool', tool_call_id: 'a', content: 'result A '.repeat(300) }];
  const before = structuredClone(messages);
  const result = compactContext(messages, { maxTokens: 3000, keepRecent: 6, minKeep: 2 });
  assert.equal(result.mode, 'token');
  assert.equal(result.compacted, true);
  assert.ok(result.estimatedBefore > 3000);
  assert.ok(result.estimatedAfter <= 3000);
  assert.equal(result.messages[0], messages[0]);
  assert.ok(result.messages.includes(messages.at(-4)));
  const tools = result.messages.filter(message => message.role === 'tool');
  const calls = result.messages.filter(message => message.tool_calls?.length).flatMap(message => message.tool_calls.map(value => value.id));
  assert.deepEqual(tools.map(message => message.tool_call_id).sort(), calls.sort());
  assert.deepEqual(messages, before);
});

test('token-aware compaction refuses an irreducible budget instead of dropping rules', () => {
  assert.throws(() => compactContext([{ role: 'system', content: 'r'.repeat(5000) }, { role: 'user', content: 'Hi' }],
    { maxTokens: 100 }), { code: 'CONTEXT_BUDGET_EXCEEDED' });
});
