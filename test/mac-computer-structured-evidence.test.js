'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { validateStructuredEvidence, structuredStateDigest } = require('../src/mac-computer-structured-evidence');
const fixture = require('./fixtures/mac-computer-structured-evidence.cjs');
const provenance = raw => ({ ...raw.target, sessionId: raw.sessionId, authorizationId: raw.windowEvidence.authorizationId });
const validate = raw => validateStructuredEvidence(raw, { snapshotId: raw.snapshotId, nativeProvenance: provenance(raw) });
test('raw validation preserves unknown status and sentinel without inventing semantic evidence', () => {
  const raw = fixture(); raw.nodes[0].attributes.AXTextInputMarkedRange = { status: 'value', type: 'range', value: { location: '-1', length: '0' } };
  const result = validate(raw); assert.deepEqual(result, raw); assert.notEqual(result, raw);
  assert.equal(result.nodes[0].attributes.AXVisibleChildren.status, 'unsupported');
  assert.equal('visible' in result.nodes[0], false); assert.equal('composition' in result, false);
});
test('full native incarnation/session/window provenance must match trusted scope', () => {
  const raw = fixture(), expected = provenance(raw);
  for (const field of ['appHandle', 'pid', 'windowId', 'sessionId', 'authorizationId', 'processBirth']) {
    const scope = structuredClone(expected); scope[field] = field === 'processBirth' ? { ...scope.processBirth, microseconds: '26' } : typeof scope[field] === 'number' ? scope[field] + 1 : scope[field] + 'x';
    assert.throws(() => validateStructuredEvidence(raw, { snapshotId: raw.snapshotId, nativeProvenance: scope }), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_INVALID' });
  }
  assert.throws(() => validateStructuredEvidence(raw, { snapshotId: 'other', nativeProvenance: expected }));
});
test('raw stable digest excludes only native snapshot receipt and includes status/target/visibility/read facts', () => {
  const raw = fixture(), facts = { focusedWindowId: 7 };
  const second = structuredClone(raw); second.snapshotId = 'native-2'; assert.equal(structuredStateDigest(raw, facts), structuredStateDigest(second, facts));
  for (const mutate of [r => { r.nodes[0].attributes.AXTitle.status = 'no_value'; }, r => { r.nodes[0].attributes.AXValue = { status: 'value', type: 'string', value: 'unformatted drift' }; }, r => { r.traversal.readCalls++; }, r => { r.windowEvidence.currentSpaceId = '5'; }, r => { r.target.processBirth.seconds = '1001'; }, r => { r.sessionId = 'other'; }]) {
    const changed = structuredClone(raw); mutate(changed); assert.notEqual(structuredStateDigest(raw, facts), structuredStateDigest(changed, facts));
  }
  assert.notEqual(structuredStateDigest(raw, facts), structuredStateDigest(raw, { focusedWindowId: null }));
});
test('malformed structure, source, types, limits, graph and range encoding fail closed', () => {
  const cases = [r => { r.extra = true; }, r => { r.nodes[0].attributes.AXTitle = { status: 'no_value', value: '' }; }, r => { r.nodes[0].attributes.AXRole = { status: 'value', type: 'boolean', value: true }; }, r => { r.nodes[0].attributes.AXValue = { status: 'value', type: 'number', value: Number.MAX_SAFE_INTEGER + 1 }; }, r => { r.nodes[0].children = [r.rootId]; r.nodes[0].attributes.AXChildren.value = [r.rootId]; }, r => { r.nodes.push(structuredClone(r.nodes[0])); r.traversal.nodeCount++; }, r => { r.nodes[0].attributes.AXVisibleChildren = { status: 'value', type: 'element_array', value: ['foreign:node:1'] }; }, r => { r.traversal.maxNodes = 401; }, r => { r.traversal.maxDepth = 31; }, r => { r.traversal.readCalls = 65; }, r => { r.windowEvidence.frontPid = 99; }, r => { r.windowEvidence.unoccluded = false; }, r => { r.windowEvidence.currentSpaceId = '18446744073709551616'; }, r => { r.windowEvidence.bounds.width = Infinity; }];
  for (const mutate of cases) { const raw = fixture(); mutate(raw); assert.throws(() => validate(raw), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_INVALID' }); }
  for (const value of [{ location: '00', length: '0' }, { location: '-2', length: '0' }, { location: '0', length: '-1' }, { location: '9223372036854775807', length: '1' }, { location: 0, length: '0' }]) { const raw = fixture(); raw.nodes[0].attributes.AXTextInputMarkedRange = { status: 'value', type: 'range', value }; assert.throws(() => validate(raw)); }
});
test('UTF-8 string and combined raw text caps match native without truncation', () => {
  const raw = fixture(); raw.nodes[0].attributes.AXValue = { status: 'value', type: 'string', value: 'é'.repeat(32768) }; validate(raw);
  raw.nodes[0].attributes.AXValue.value += 'x'; assert.throws(() => validate(raw));
  const total = fixture(); for (const name of ['AXTitle', 'AXIdentifier', 'AXSubrole', 'AXValue']) total.nodes[0].attributes[name] = { status: 'value', type: 'string', value: 'x'.repeat(name === 'AXValue' ? 65528 : 65536) };
  validate(total); total.nodes[0].attributes.AXValue.value += 'x'; assert.throws(() => validate(total));
});
test('raw JSON rejects accessors and overflowing node frames without executing properties', () => {
  const raw = fixture(); let called = false;
  Object.defineProperty(raw.nodes, '0', { enumerable: true, get() { called = true; return {}; } });
  assert.throws(() => validate(raw)); assert.equal(called, false);
  const frame = fixture(); frame.nodes[0].attributes.AXPosition = { status: 'value', type: 'point', value: { x: Number.MAX_VALUE, y: 0 } }; frame.nodes[0].attributes.AXSize = { status: 'value', type: 'size', value: { width: Number.MAX_VALUE, height: 1 } }; assert.throws(() => validate(frame));
});

test('process birth fields reject numeric coercion even with a matching malformed expected object', () => {
  for (const field of ['seconds', 'microseconds']) {
    const raw = fixture(); raw.target.processBirth[field] = Number(raw.target.processBirth[field]);
    assert.throws(() => validate(raw), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_INVALID' });
  }
});
