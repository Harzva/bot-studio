'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createToolPolicy } = require('../src/tools');
const targetId = '1'.repeat(32), snapshotId = '2'.repeat(32);
const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
async function invoke(payload, args) {
  const policy = createToolPolicy({ callModel: () => { throw Error('No model in a feedback test'); }, allowedTools: ['mac_computer'],
    deps: { macComputerInvoke: async () => payload }, context: { botId: 'owned', runId: 'owned-run' } });
  const [call] = policy.acceptReply({ content: '', tool_calls: [{ id: 'owned-call', type: 'function', function: { name: 'mac_computer', arguments: JSON.stringify(args) } }] });
  const result = await policy.executeCall(call); policy.finishBatch(); return { result, policy };
}
test('large Mac AX feedback remains valid JSON with snapshot and actual image, including bounded image metadata', async () => {
  const { result, policy } = await invoke({ targetId, snapshotId, width: 900, height: 600, coordinateSpace: 'image-pixels', tree: 'quoted \\"AX text\\"\n'.repeat(12000), dataUrl }, { operation: 'observe', targetId });
  assert.equal(result.outcome.ok, true); assert.ok(result.content.length <= 4000);
  const decoded = JSON.parse(result.content); assert.equal(decoded.data.snapshotId, snapshotId); assert.equal(decoded.data.targetId, targetId); assert.equal(decoded.data.truncated, true);
  const block = policy.messages.find(m => Array.isArray(m.content) && m.content.some(v => v.type === 'image_url'));
  assert.ok(block); assert.ok(block.content.find(v => v.type === 'text').text.length < 4500);
  assert.equal(block.content.find(v => v.type === 'image_url').image_url.url, dataUrl);
});
test('large Mac inventory preserves opaque targets and signals query truncation without invalid JSON', async () => {
  const targets = Array.from({ length: 200 }, (_, i) => ({ targetId: i.toString(16).padStart(32, '0'), application: 'Application'.repeat(100), window: 'Window'.repeat(200) }));
  const { result } = await invoke({ targets, returnedCount: 200 }, { operation: 'list' });
  assert.ok(result.content.length <= 4000);
  const data = JSON.parse(result.content).data;
  assert.equal(data.targetsTotal, 200); assert.equal(data.truncated, true); assert.ok(data.targets.length > 0 && data.targets.length < 50);
  assert.equal(data.returnedCount, data.targets.length);
  assert.equal(data.targets[0].targetId, targets[0].targetId);
});
test('Mac input history hides the typed content and keeps dispatched result distinct from verification', async () => {
  const { result, policy } = await invoke({ actionApplied: true, verified: false, requiresObservation: true }, { operation: 'type', targetId, snapshotId, text: 'fixture-private-input' });
  assert.equal(JSON.parse(result.content).data.verified, false);
  const finished = policy.finish();
  assert.equal(finished.calls[0].args.text, '[已隐藏输入内容]');
  assert.ok(!JSON.stringify(finished.calls).includes('fixture-private-input'));
});
