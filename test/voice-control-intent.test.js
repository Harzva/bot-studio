'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyVoiceControl } = require('../src/voice-control-intent');
const parse = text => classifyVoiceControl({ text, final: true });

test('interim recognition cannot release a command or ordinary Agent text', () => {
  assert.equal(classifyVoiceControl({ text: '切换到流式方案' }).kind, 'pending');
  assert.equal(classifyVoiceControl({ text: '你好', final: false }).kind, 'pending');
  assert.equal(classifyVoiceControl({ text: '切换到标准方案', final: 'true' }).kind, 'pending');
});
test('explicit finalized backend commands produce a deferred switch only', () => {
  for (const [label, id] of [['标准', 'standard'], ['流式', 'streaming'], ['实时语音', 'realtime']]) {
    assert.deepEqual(parse('请切换到' + label + '方案。'), {
      kind: 'switch_backend', backendId: id, when: 'next_turn',
      continuePromptRequired: false, remainderDiscarded: false
    });
  }
});
test('status, cancellation and menu are distinct control intents', () => {
  assert.deepEqual(parse('现在是什么方案？'), { kind: 'get_backend' });
  assert.deepEqual(parse('取消切换'), { kind: 'cancel_switch' });
  assert.deepEqual(parse('打开方案菜单'), { kind: 'open_menu' });
});
test('question punctuation does not confirm a state-changing command', () => {
  assert.equal(parse('切换到流式方案？').kind, 'clarify');
  assert.equal(parse('取消切换？').kind, 'clarify');
  assert.equal(parse('请打开方案菜单？').kind, 'clarify');
});
test('negation, descriptions, hypotheticals and questions never switch', () => {
  for (const text of ['不要切换到流式方案', '别切换到标准方案', '不能切换到实时语音方案',
    '介绍切换到流式方案的方法', '如果切换到标准方案会怎样', '能不能切换到流式方案',
    '切换到标准方案是什么意思', '他说切换到流式方案', '切换到流式方案可以吗？'])
    assert.equal(parse(text).kind, 'ordinary', text);
});
test('quoted text and embedded multi-line commands have no control authority', () => {
  for (const text of ['“切换到流式方案”', '「切换到标准方案」', '请说“切换到标准方案”',
    '`切换到实时语音方案`', '你好\n切换到流式方案'])
    assert.equal(parse(text).kind, 'ordinary', text);
});
test('mixed request drops subsequent task and requests a fresh utterance', () => {
  const result = parse('切换到流式方案，然后帮我查天气');
  assert.deepEqual(result, { kind: 'switch_backend', backendId: 'streaming', when: 'next_turn',
    continuePromptRequired: true, remainderDiscarded: true });
  assert.equal(JSON.stringify(result).includes('天气'), false);
});
test('conflicting or multiple control actions require clarification', () => {
  for (const text of ['切换到标准方案，然后切换到流式方案', '切换到流式方案，然后取消切换',
    '切换到标准方案，然后打开方案菜单'])
    assert.equal(parse(text).kind, 'clarify', text);
});
test('unspecified and unsupported backends cannot silently fall back', () => {
  assert.equal(parse('切换方案').kind, 'clarify');
  assert.equal(parse('切换到超级方案').kind, 'clarify');
});
test('unrelated tasks retain the ordinary route without substring matching', () => {
  for (const text of ['今天天气怎么样', '帮我写一份标准方案', '实时语音方案有什么特点'])
    assert.equal(parse(text).kind, 'ordinary', text);
});
test('empty, nonstring and oversized final transcripts are rejected', () => {
  for (const text of ['', '  ', null, {}, 'a'.repeat(4097)])
    assert.equal(classifyVoiceControl({ text, final: true }).kind, 'invalid');
});
