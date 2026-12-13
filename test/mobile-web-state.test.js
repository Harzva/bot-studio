'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeTaskResults } = require('../src/state');
const context = require('../src/context');
const msg = (id, role = 'bot', kind, ts = 1) => ({ id, role, text: id, ts, ...(kind ? { kind } : {}) });
const mobile = id => msg(id, 'user', 'mobile-user');
function merge(current, incoming) { return mergeTaskResults({ bots: [{ id: 'a', messages: incoming }] }, { bots: [{ id: 'a', messages: current }] }).bots[0]; }
const ids = bot => bot.messages.map(row => row.id);
test('missing mobile user precedes new desktop user even at the same timestamp; context latest user agrees', () => {
  const old = msg('old'), phone = mobile('phone'), desktop = msg('desktop', 'user');
  const bot = merge([old, phone], [old, desktop]);
  assert.deepEqual(ids(bot), ['old', 'phone', 'desktop']);
  assert.equal(bot.messages.filter(row => row.role === 'user').at(-1).id, desktop.id);
  assert.deepEqual(context.assemble(bot).messages.filter(row => row.role === 'user').map(row => row.content), ['phone', 'desktop']);
});
test('multiple missing mobile users retain canonical order before all new desktop users', () => {
  const old = msg('old'), one = mobile('one'), two = mobile('two');
  assert.deepEqual(ids(merge([old, one, two], [old, msg('desktop1', 'user'), msg('desktop2', 'user')])), ['old', 'one', 'two', 'desktop1', 'desktop2']);
});
test('surviving canonical anchors place mobile messages inside their original conversation', () => {
  const first = msg('first'), middle = msg('middle'), last = msg('last'), one = mobile('one'), two = mobile('two');
  assert.deepEqual(ids(merge([first, one, middle, two, last], [first, middle, last, msg('desktop', 'user')])), ['first', 'one', 'middle', 'two', 'last', 'desktop']);
  assert.deepEqual(ids(merge([first, one, middle, two, last], [middle, last])), ['one', 'middle', 'two', 'last']);
});
test('host content and canonical mobile order win over stale same-ID content and reordered phone rows', () => {
  const first = msg('first'), middle = msg('middle'), one = mobile('one'), two = mobile('two');
  const bot = merge([first, one, middle, two], [first, { ...two, text: 'forged two' }, middle, { ...one, text: 'forged one' }, msg('desktop', 'user')]);
  assert.deepEqual(ids(bot), ['first', 'one', 'middle', 'two', 'desktop']);
  assert.equal(bot.messages[1], one); assert.equal(bot.messages[3], two);
});
test('old snapshots with no new user still restore mobile users using previous or next anchors', () => {
  const first = msg('first'), last = msg('last'), phone = mobile('phone');
  assert.deepEqual(ids(merge([first, phone], [first])), ['first', 'phone']);
  assert.deepEqual(ids(merge([phone, last], [last])), ['phone', 'last']);
  assert.deepEqual(ids(merge([first, phone, last], [])), ['phone']);
});
test('other task/tool/executor messages retain their existing merge sequence without global timestamp sorting', () => {
  const old = msg('old'), phone = mobile('phone'), task = msg('task', 'bot', 'task', 900), tool = msg('tool', 'bot', 'tool-run', 1), executor = msg('executor', 'bot', 'executor-result', 0);
  const incoming = [tool, old, msg('desktop', 'user')];
  const bot = merge([old, phone, task, tool, executor], incoming);
  assert.deepEqual(bot.messages.filter(row => row.kind !== 'mobile-user').map(row => row.id), ['tool', 'old', 'desktop', 'task', 'executor']);
  assert.ok(ids(bot).indexOf('phone') < ids(bot).indexOf('desktop'));
});
test('deleted Bot is not resurrected and a newly created Bot keeps incoming message order', () => {
  assert.deepEqual(mergeTaskResults({ bots: [] }, { bots: [{ id: 'a', messages: [mobile('phone')] }] }).bots, []);
  const incoming = [msg('new', 'user'), mobile('imported')];
  assert.deepEqual(mergeTaskResults({ bots: [{ id: 'new_bot', messages: incoming }] }, { bots: [] }).bots[0].messages, incoming);
});
