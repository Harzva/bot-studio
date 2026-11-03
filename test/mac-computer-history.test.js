'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createToolPolicy } = require('../src/tools');
const { createDshHost } = require('../src/dsh-host');
const targetId = 'a'.repeat(32);
const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
const clone = value => JSON.parse(JSON.stringify(value));
const call = (id, args, name = 'mac_computer') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const observed = n => ({ targetId, snapshotId: String(n).repeat(32), application: 'Owned App', window: 'Owned document', width: 1, height: 1,
  tree: `native-tree-${n}:` + 'AX fixture text; '.repeat(100), dataUrl, focused: true, at: n });
async function round(policy, id, args, name = 'mac_computer') {
  const [raw] = policy.acceptReply({ message: { role: 'assistant', content: '', reasoning_content: 'private-protocol-' + id, tool_calls: [call(id, args, name)] } });
  const result = await policy.executeCall(raw); policy.finishBatch(); return result;
}
function tools(messages) { return messages.filter(message => message.role === 'tool'); }
function captions(messages) { return messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'text').map(block => block.text) : []); }

test('Mac history retains one AX tree, short stale receipts, image limit, and unchanged raw audit outcomes', async () => {
  let n = 0; const events = [], raw = [], initial = [{ role: 'user', content: 'Original authorized task' }];
  const policy = createToolPolicy({ allowedTools: ['mac_computer'], messages: initial, maxSteps: 8, repeatLimit: 10, callModel: () => assert.fail(),
    onEvent: event => events.push(clone(event)), deps: { macComputerInvoke: async () => { const value = observed(++n); raw.push(value); return value; } } });
  const replies = [];
  for (let i = 1; i <= 3; i++) replies.push(await round(policy, 'observation-' + i, { operation: 'observe', targetId }));
  const auditBefore = JSON.stringify(events);
  await policy.beforeModel();
  const messages = policy.messages, receipts = tools(messages).map(message => JSON.parse(message.content));
  assert.equal(receipts.length, 3);
  for (const receipt of receipts.slice(0, -1)) { assert(!Object.hasOwn(receipt.data, 'tree')); assert.equal(receipt.data.observationExpired, true); assert.equal(receipt.data.targetId, targetId); assert.match(receipt.data.message, /不能复用/); }
  assert.equal(receipts.at(-1).data.tree, raw.at(-1).tree); assert(!receipts.at(-1).data.observationExpired);
  assert(!captions(messages).some(text => text.includes('native-tree-')), 'AX is not duplicated into image captions');
  assert(captions(messages).at(-1).includes('treeInToolResult'));
  assert.equal(messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'image_url') : []).length, 2);
  assert.deepEqual(messages.filter(message => message.role === 'assistant').map(message => message.reasoning_content), ['private-protocol-observation-1', 'private-protocol-observation-2', 'private-protocol-observation-3']);
  assert.deepEqual(messages.filter(message => message.role === 'assistant').flatMap(message => message.tool_calls.map(item => item.id)), tools(messages).map(message => message.tool_call_id));
  assert.equal(JSON.stringify(events), auditBefore); assert(events.filter(event => event.type === 'result').every(event => event.data.tree.includes('native-tree-')));
  for (let i = 0; i < 3; i++) { assert.equal(JSON.parse(replies[i].content).data.tree, raw[i].tree); assert.equal(raw[i].dataUrl, dataUrl); }
  assert.deepEqual(initial, [{ role: 'user', content: 'Original authorized task' }]);
  const once = JSON.stringify(messages); await policy.beforeModel(); assert.equal(JSON.stringify(messages), once, 'Compaction is idempotent');
});

test('failed Mac observations do not expire the last valid tree and unknown input receipts survive later compaction', async () => {
  let n = 0;
  const policy = createToolPolicy({ allowedTools: ['mac_computer'], maxSteps: 10, maxErrors: 10, callModel: () => assert.fail(),
    deps: { macComputerInvoke: async args => {
      if (args.operation === 'key') throw Object.assign(new Error('Input may have been applied'), { code: 'MAC_COMPUTER_FOCUS', actionApplied: true });
      if (++n === 2) throw Object.assign(new Error('Observation unavailable'), { code: 'MAC_COMPUTER_STALE' });
      return observed(n);
    } } });
  await round(policy, 'first', { operation: 'observe', targetId });
  await round(policy, 'input', { operation: 'key', targetId, snapshotId: '1'.repeat(32), key: 'Enter' });
  await round(policy, 'failed-observe', { operation: 'observe', targetId });
  const errorMessages = tools(policy.messages).slice(1).map(message => message.content);
  await policy.beforeModel(); assert.equal(JSON.parse(tools(policy.messages)[0].content).data.tree, observed(1).tree);
  const uncertain = JSON.parse(errorMessages[0]); assert.equal(uncertain.ok, false); assert.equal(uncertain.actionApplied, true); assert.equal(uncertain.requiresObservation, true);
  await round(policy, 'new-observe', { operation: 'observe', targetId }); await policy.beforeModel();
  assert.deepEqual(tools(policy.messages).slice(1, 3).map(message => message.content), errorMessages);
  assert.equal(JSON.parse(tools(policy.messages)[0].content).data.observationExpired, true);
  assert.equal(JSON.parse(tools(policy.messages).at(-1).content).data.tree, observed(3).tree);
});

test('successful input receipts and non-Mac observations are not rewritten', async () => {
  const screen = { botId: 'screen', tree: 'other-tool-tree', dataUrl };
  const policy = createToolPolicy({ allowedTools: ['mac_computer', 'screen_capture'], maxSteps: 10, callModel: () => assert.fail(),
    deps: { screenCapture: async () => screen, macComputerInvoke: async args => args.operation === 'observe' ? observed(1) : { actionApplied: true, verified: false, requiresObservation: true, status: 'dispatched' } } });
  await round(policy, 'screen', { botId: 'screen' }, 'screen_capture');
  await round(policy, 'mac', { operation: 'observe', targetId });
  await round(policy, 'input', { operation: 'key', targetId, snapshotId: '1'.repeat(32), key: 'Enter' });
  const screenReceipt = tools(policy.messages)[0].content, inputReceipt = tools(policy.messages).at(-1).content;
  const screenCaption = captions(policy.messages).find(text => text.includes('other-tool-tree'));
  await policy.beforeModel();
  assert.equal(tools(policy.messages)[0].content, screenReceipt); assert(captions(policy.messages).includes(screenCaption));
  assert.equal(tools(policy.messages).at(-1).content, inputReceipt);
  assert.deepEqual(JSON.parse(inputReceipt).data, { actionApplied: true, verified: false, requiresObservation: true, status: 'dispatched' });
});

for (const engine of ['pi', 'dsh']) test(engine + ' actual production model seam receives compact Mac history without a host beforeModel hook', { timeout: 45000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mac-history-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests = []; let n = 0;
  const result = await createDshHost({ rootDir: path.join(root, 'runtime') }).runAgentTools({ botId: 'owned-history', context: { botId: 'owned-history', runId: 'history-task' },
    allowedTools: ['mac_computer'], maxSteps: 8, repeatLimit: 10, messages: [{ role: 'user', content: 'Fixture only' }], deps: { macComputerInvoke: async () => observed(++n) },
    callModel: async request => {
      requests.push(clone(request.messages));
      return { message: { role: 'assistant', content: requests.length === 4 ? 'finished' : '', reasoning_content: 'transport-reasoning',
        tool_calls: requests.length === 4 ? [] : [call('call-' + requests.length, { operation: 'observe', targetId })] } };
    }
  }, engine);
  assert.equal(result.stop, 'done'); assert.equal(requests.length, 4);
  const sent = requests.at(-1), receipts = tools(sent).map(message => JSON.parse(message.content));
  assert.deepEqual(receipts.map(receipt => !!receipt.data.tree), [false, false, true]);
  assert(!captions(sent).some(text => text.includes('native-tree-')));
  assert(sent.filter(message => message.role === 'assistant').every(message => message.reasoning_content === 'transport-reasoning'));
  assert.equal(sent.filter(message => message.role === 'tool').length, 3);
});
