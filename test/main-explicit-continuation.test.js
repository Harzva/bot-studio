'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const begin = source.indexOf('    notify: (task, extra) => {');
const end = source.indexOf('    runner: async (task, ctx) => {', begin);
assert(begin > 0 && end > begin);
const code = '({' + source.slice(begin, end).trim().replace(/,$/, '') + '})';
function invoke(task, enabled, final = true) {
  const scheduled = [], continued = [];
  const owner = { tasks: [task], get: id => id === task.id ? task : null };
  const context = { board: owner, deliverTaskResult: value => ({ task: value }), settleTaskActivity() {}, notifyAttention() {},
    benchmarkBot: null, supervisor: null, win: null, superbotEnabled: () => enabled,
    jevAdvice: () => ({ observeTask() {}, observeMessage() {} }),
    setImmediate: fn => scheduled.push(fn), continueTaskFollowups: async id => { continued.push(id); } };
  new vm.Script(code).runInNewContext(context).notify({ id: task.id, status: task.status }, { final });
  for (const fn of scheduled) fn();
  return continued;
}
const original = extra => ({ id: 'task_owned', botId: 'bot_a', status: 'done', completionStatus: 'confirmed', ...extra });
const explicit = () => ({ followups: [{ id: 'followup_1', text: 'next', source: 'superbot-steer' }],
  steerCommands: [{ commandId: 'command_1', intent: 'next-turn', state: 'queued-next-turn' }] });
test('actual final notification schedules explicitly selected next turn with legacy mode disabled', () => {
  assert.deepEqual(invoke(original(explicit()), false), ['task_owned']);
});
test('disabled legacy mode preserves uncommanded legacy followups without automatic execution', () => {
  assert.deepEqual(invoke(original({ followups: [{ source: 'superbot-pass-through', text: 'old' }] }), false), []);
});
test('legacy enabled route still schedules the original owner continuation', () => {
  assert.deepEqual(invoke(original({ followups: [{ source: 'superbot-pass-through', text: 'old' }] }), true), ['task_owned']);
});
test('consumed or in-turn-only commands do not create a new trigger while legacy disabled', () => {
  assert.deepEqual(invoke(original({ ...explicit(), followups: [] }), false), []);
  assert.deepEqual(invoke(original({ ...explicit(), steerCommands: [{ intent: 'in-turn', state: 'unsupported-in-turn' }] }), false), []);
});
test('summary and nonterminal notifications never schedule a continuation', () => {
  assert.deepEqual(invoke(original({ ...explicit(), summary: { requestId: 'summary_1' } }), false), []);
  assert.deepEqual(invoke(original(explicit()), false, false), []);
});
