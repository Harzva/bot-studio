'use strict';
// Deterministic loopback protocol fixture, never provider quality evidence.
const assert = require('node:assert/strict');
const marker = 'RSI_TASK_NATIVE_FIXTURE';
const skill = { id: 'rsi-native-verify', name: 'Native fixture verification', desc: 'RSI_NATIVE_SKILL_DISPATCH_CONFIRMED' };
const actionId = 'rsi-native-e2e-adapt';
function createRsiNativeFixture() {
  const requests = [];
  function answer(value, res) {
    const lastUser = value.messages.filter(message => message.role === 'user').at(-1)?.content || '';
    if (!String(lastUser).includes(marker)) return false;
    requests.push(value);
    const tools = value.tools.map(tool => tool.function?.name);
    assert(tools.includes('rsi_inspect') && tools.includes('rsi_adapt'), 'real model request must advertise RSI tools');
    const call = (name, args, id) => {
      if (value.stream !== true) {
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] })); return;
      }
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
    };
    if (requests.length === 1) call('rsi_inspect', {}, 'rsi_native_inspect_call');
    else if (requests.length === 2) {
      const result = value.messages.findLast(message => message.role === 'tool' && message.tool_call_id === 'rsi_native_inspect_call');
      assert(result, 'second model request must contain actual inspect result');
      const feedback = JSON.parse(result.content);
      assert.equal(feedback.ok, true);
      const parsed = feedback.data;
      assert(Number.isSafeInteger(parsed.revision), 'inspect result must expose actual revision');
      call('rsi_adapt', { actionId, expectedRevision: parsed.revision, reason: 'Native fixture task requires verification before completion', upsertSkills: [skill] }, 'rsi_native_adapt_call');
    } else {
      assert.equal(requests.length, 3, 'fixture must complete after exactly two tools');
      assert(value.messages.some(message => message.role === 'system' && JSON.stringify(message.content).includes(skill.desc)), 'third actual model dispatch must include newly saved skill in refreshed system context');
      const result = value.messages.findLast(message => message.role === 'tool' && message.tool_call_id === 'rsi_native_adapt_call');
      assert.equal(JSON.parse(result.content).data.status, 'applied');
      if (value.stream !== true) {
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'RSI_NATIVE_TASK_COMPLETED：已保存验证技能并在本轮新上下文继续任务。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })); return true;
      }
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'RSI_NATIVE_TASK_COMPLETED：已保存验证技能并在本轮新上下文继续任务。' }, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }) + '\n\ndata: [DONE]\n\n');
    }
    return true;
  }
  return { answer, requests, marker, skill, actionId };
}
module.exports = { createRsiNativeFixture };
