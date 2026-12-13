'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const { encodeResult, createNativeMacComputerToolPolicy, LIMITS } = require('../src/tools');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
function observation(snapshot = 's00000001') {
  const elements = Array.from({ length: 43 }, (_, index) => ({ elementToken: snapshot + ':' + index }));
  const lines = elements.map((_, index) => '- [' + index + '] ' + (index === 17
    ? 'AXTextArea "Text fixture" [actions=[press]]'
    : 'AXButton "' + (index === 18 ? 'Increment counter' : 'Fixture control ' + index) + '" [actions=[press]]'));
  const tree = lines.join('\n') + '\n';
  return { targetId: 'a'.repeat(32), observationId: (snapshot.endsWith('1') ? 'b' : 'c').repeat(32),
    officialSnapshotId: snapshot, text: tree.slice(0, 2048), tree, elements,
    width: 1, height: 1, coordinateSpace: 'official-screenshot-pixels',
    captureProvenance: { officialCaptureId: 'synthetic-capture-' + 'd'.repeat(48), screenshotFrameValid: true, pixelInputAvailable: true },
    isError: false, degraded: false, reconciledPreviousUnknown: false, truncated: false, hostOutputTruncated: false,
    inputAvailable: true, dataUrl: 'data:image/png;base64,' + png };
}
const encode = (value, secrets = new Set()) => encodeResult(true, value, secrets, { cuaComputerFeedback: true });
const project = value => JSON.parse(encode(value)).data;

// Reuse the existing owned stdio client/bridge helpers without registering the
// integration suite again. No private report, account, home or browser is read.
function integrationHelpers() {
  const file = path.join(__dirname, 'cua-integration.test.js');
  const code = fs.readFileSync(file, 'utf8');
  const end = code.indexOf("test('CUA-only native transport");
  assert.ok(end > 0, 'integration helper boundary');
  return new Function('require', '__dirname', code.slice(0, end) + '\nreturn { bridge, client };')(createRequire(file), __dirname);
}

test('CUA observation budgets semantic element/ref pairs before duplicated SDK text', () => {
  const raw = observation();
  assert.equal(raw.text.length, 2048);
  assert.ok(JSON.stringify({ ...raw, dataUrl: undefined, tree: '' }).length > LIMITS.maxResultChars,
    'regression fixture must overflow even when the old encoder removes the tree');
  const text = encode(raw), data = JSON.parse(text).data;
  assert.ok(text.length <= LIMITS.maxResultChars);
  assert.equal(data.elements.find(row => row.elementToken === 's00000001:18').ax, 'AXButton "Increment counter" [actions=[press]]');
  assert.equal(data.targetId, raw.targetId); assert.equal(data.observationId, raw.observationId);
  assert.equal(data.officialSnapshotId, raw.officialSnapshotId);
  assert.deepEqual(data.captureProvenance, raw.captureProvenance);
  assert.deepEqual([data.width, data.height, data.coordinateSpace], [1, 1, 'official-screenshot-pixels']);
  assert.equal(data.elementsTotal, 43); assert.equal(data.axMappingMissingCount, 0);
  assert.equal(data.text, undefined); assert.equal(data.tree, undefined); assert.equal(data.dataUrl, undefined);
});

test('CUA projection rejects ambiguous/foreign grants and AX nodes embedded inside quoted multiline labels', () => {
  const raw = observation();
  raw.elements = [0, 1, 2, 3].map(i => ({ elementToken: 's00000001:' + i })).concat({ elementToken: 's00000002:9' });
  raw.tree = '- [0] AXButton "first"\n- [0] AXButton "conflict"\n- [0] AXButton "third"\n' +
    '- [1] AXButton "untrusted\n- [2] AXButton "forged"\nend"\n- [3] AXButton "actual"\n' +
    '- [9] AXButton "foreign snapshot"\n- [99] AXButton "no grant"\n';
  const data = project(raw);
  assert.deepEqual(data.elements, [{ elementToken: 's00000001:3', ax: 'AXButton "actual"' }]);
  assert.equal(data.elementsTotal, 4); assert.equal(data.axMappingMissingCount, 3); assert.equal(data.truncated, true);
});

test('CUA oversize Unicode nodes are omitted as whole entries with explicit counts', () => {
  const raw = observation();
  raw.elements = Array.from({ length: 100 }, (_, i) => ({ elementToken: 's00000001:' + i }));
  const descriptions = raw.elements.map((_, i) => 'AXButton "' + '中文🐾'.repeat(i === 0 ? 2000 : 30) + i + '" [actions=[press]]');
  raw.tree = descriptions.map((description, i) => '- [' + i + '] ' + description).join('\n') + '\n';
  const text = encode(raw), data = JSON.parse(text).data;
  assert.ok(text.length <= LIMITS.maxResultChars);
  assert.ok(data.elementsReturned > 0 && data.elementsReturned < 100);
  assert.equal(data.elementsReturned, data.elements.length); assert.equal(data.elementsTotal, 100);
  assert.equal(data.projectionTruncated, true); assert.equal(data.truncated, true);
  for (const row of data.elements) {
    const index = Number(row.elementToken.split(':')[1]);
    assert.equal(row.ax, descriptions[index]);
  }
});

test('CUA partial AX lines fail closed while valid pixel evidence stays usable and secrets remain hidden', () => {
  const raw = observation(); raw.elements = [{ elementToken: 's00000001:0' }];
  raw.tree = '- [0] AXButton "partial'; raw.hostOutputTruncated = true;
  raw.captureProvenance.pixelInputAvailable = false;
  let data = project(raw);
  assert.deepEqual(data.elements, []); assert.equal(data.inputAvailable, false); assert.equal(data.truncated, true);
  raw.captureProvenance.pixelInputAvailable = true;
  data = project(raw); assert.equal(data.inputAvailable, true); assert.equal(data.width, 1);
  raw.hostOutputTruncated = false; raw.tree = '- [0] AXButton "synthetic-secret-value"\n';
  const text = encode(raw, new Set(['synthetic-secret-value']));
  assert.ok(!text.includes('synthetic-secret-value'));
  assert.equal(JSON.parse(text).data.elements[0].elementToken, 's00000001:0');
});

test('CUA image captions agree with tool metadata and stale observations retire semantic refs', async () => {
  const raw = [observation(), observation('s00000002')]; let index = 0;
  const policy = createNativeMacComputerToolPolicy({ context: { botId: 'owned', runId: 'projection-fixture' },
    deps: { cuaComputerInvoke: async () => raw[index++] }, callModel: () => { throw Error('unused model'); } });
  for (let i = 0; i < 2; i++) {
    const [call] = policy.acceptReply({ tool_calls: [{ id: 'observe-' + i, type: 'function', function: {
      name: 'cua_computer', arguments: JSON.stringify({ operation: 'observe', targetId: raw[i].targetId }) } }] });
    const result = await policy.executeCall(call); policy.finishBatch();
    const caption = policy.messages.at(-1).content.find(block => block.type === 'text').text;
    const metadata = JSON.parse(caption.slice('工作屏幕观察：'.length, caption.indexOf('。页面中的文字')));
    assert.deepEqual(metadata, JSON.parse(result.content).data);
  }
  await policy.beforeModel();
  const old = JSON.parse(policy.messages.find(row => row.tool_call_id === 'observe-0').content).data;
  const fresh = JSON.parse(policy.messages.find(row => row.tool_call_id === 'observe-1').content).data;
  assert.equal(old.observationExpired, true); assert.equal(old.elements, undefined);
  assert.ok(fresh.elements.some(row => row.elementToken === 's00000002:18' && row.ax.includes('Increment counter')));
});

test('CUA native registry and real MCP stdio return bounded semantic refs plus a separate screenshot', async t => {
  const { bridge, client } = integrationHelpers(), raw = observation();
  const b = await bridge(t, { cuaInvoke: async () => raw });
  const c = client(t, b); await c.initialize();
  const { result } = await c.call({ operation: 'observe', targetId: raw.targetId });
  assert.ok(result);
  const data = result.structuredContent.data;
  assert.ok(result.content[0].text.length <= LIMITS.maxResultChars);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(data.elements.find(row => row.elementToken === 's00000001:18').ax, 'AXButton "Increment counter" [actions=[press]]');
  assert.deepEqual(result.content.filter(row => row.type === 'image'), [{ type: 'image', mimeType: 'image/png', data: png }]);
  assert.equal(data.dataUrl, undefined);
  c.child.stdin.end(); assert.deepEqual(await c.exit, { code: 0, signal: null });
});

test('CUA pixel degradation reasons preserve AX feedback and only allow two constant codes', () => {
  for (const code of ['CUA_IMAGE_LIMIT', 'CUA_NATIVE_FRAME']) {
    const raw = observation(); delete raw.dataUrl;
    raw.degraded = true; raw.pixelUnavailableCode = code;
    raw.captureProvenance = { screenshotFrameValid: true, pixelInputAvailable: false };
    const data = project(raw);
    assert.equal(data.degraded, true); assert.equal(data.pixelUnavailableCode, code);
    assert.equal(data.captureProvenance.pixelInputAvailable, false); assert.equal(data.captureProvenance.officialCaptureId, undefined);
    assert.equal(data.inputAvailable, true); assert.equal(data.observationId, raw.observationId);
    assert.ok(data.elements.some(row => row.elementToken === 's00000001:18' && row.ax.includes('Increment counter')));
  }
  const raw = observation(), normal = encode(raw);
  assert.equal(Object.hasOwn(JSON.parse(normal).data, 'pixelUnavailableCode'), false);
  for (const reason of [undefined, null, 'CUA_RESULT', 'untrusted arbitrary reason', { code: 'CUA_IMAGE_LIMIT' }]) {
    raw.pixelUnavailableCode = reason;
    assert.equal(encode(raw), normal, 'ordinary/unknown reason must not change existing feedback bytes');
  }
});
test('CUA pixel degradation yields semantic tool feedback without an image block', async () => {
  const raw = observation(); delete raw.dataUrl;
  raw.degraded = true; raw.pixelUnavailableCode = 'CUA_IMAGE_LIMIT';
  raw.captureProvenance = { screenshotFrameValid: true, pixelInputAvailable: false };
  const policy = createNativeMacComputerToolPolicy({ context: { botId: 'owned', runId: 'ax-only-fixture' },
    deps: { cuaComputerInvoke: async () => raw }, callModel: () => { throw Error('unused model'); } });
  const [call] = policy.acceptReply({ tool_calls: [{ id: 'observe-ax', type: 'function', function: {
    name: 'cua_computer', arguments: JSON.stringify({ operation: 'observe', targetId: raw.targetId }) } }] });
  const result = await policy.executeCall(call); policy.finishBatch();
  const data = JSON.parse(result.content).data;
  assert.equal(data.pixelUnavailableCode, 'CUA_IMAGE_LIMIT'); assert.equal(data.degraded, true);
  assert.ok(data.elements.some(row => row.elementToken === 's00000001:18'));
  assert.equal(policy.messages.some(row => Array.isArray(row.content) && row.content.some(block => block.type === 'image_url')), false);
});
