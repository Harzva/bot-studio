'use strict';
// Host-private validation of raw native facts. No visibility, completeness of
// application semantics, IME-clear or input authority is inferred here.
const crypto = require('node:crypto');
const ATTRIBUTES = Object.freeze(['AXRole', 'AXSubrole', 'AXTitle', 'AXValue', 'AXIdentifier', 'AXPosition', 'AXSize', 'AXTextInputMarkedRange', 'AXVisibleChildren', 'AXChildren', 'AXSheets', 'AXFocused', 'AXEnabled']);
const STATUSES = new Set(['value', 'unsupported', 'no_value', 'not_implemented', 'read_error', 'malformed']);
const TYPES = new Set(['string', 'boolean', 'number', 'point', 'size', 'range', 'element_array']);
const fail = () => Object.assign(new Error('原生结构化证据不可验证。'), { code: 'MAC_COMPUTER_STRUCTURED_EVIDENCE_INVALID' });
function requireFact(value) { if (!value) throw fail(); }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
function fields(value, required, optional = []) { requireFact(object(value) && required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k))); }
function finite(value) { return typeof value === 'number' && Number.isFinite(value); }
function integer(value, min, max) { return Number.isSafeInteger(value) && value >= min && value <= max; }
function id(value) { return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value); }
function canonical(value, depth = 0, budget = { fields: 0 }) {
  requireFact(depth <= 16);
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || finite(value)) return value;
  requireFact(object(value) || Array.isArray(value));
  const keys = Reflect.ownKeys(value);
  requireFact((budget.fields += keys.length) <= 30000);
  if (Array.isArray(value)) {
    requireFact(value.length <= 400 && keys.length === value.length + 1);
    return Array.from({ length: value.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index)); requireFact(descriptor && 'value' in descriptor && descriptor.enumerable);
      return canonical(descriptor.value, depth + 1, budget);
    });
  }
  const out = {};
  for (const key of keys.sort()) {
    requireFact(typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype');
    const descriptor = Object.getOwnPropertyDescriptor(value, key); requireFact(descriptor && 'value' in descriptor && descriptor.enumerable);
    out[key] = canonical(descriptor.value, depth + 1, budget);
  }
  return out;
}
function encoded(value) { const text = JSON.stringify(canonical(value)); requireFact(Buffer.byteLength(text) <= 1048576); return text; }
function same(a, b) { return encoded(a) === encoded(b); }
function range(value) {
  fields(value, ['location', 'length']);
  requireFact(typeof value.location === 'string' && /^(?:0|[1-9][0-9]{0,18}|-1)$/.test(value.location));
  requireFact(typeof value.length === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value.length));
  const location = BigInt(value.location), length = BigInt(value.length), max = 9223372036854775807n;
  requireFact(location <= max && length <= max && (location < 0n || location + length <= max));
}
function validateStructuredEvidence(raw, { snapshotId, nativeProvenance } = {}) {
  try {
    encoded(raw); // Bounded plain JSON before reading untrusted descriptors.
    fields(raw, ['schema', 'snapshotId', 'target', 'sessionId', 'rootId', 'nodes', 'traversal', 'windowEvidence']);
    requireFact(raw.schema === 1 && raw.snapshotId === snapshotId && id(raw.snapshotId) && id(raw.sessionId) && id(raw.rootId));
    fields(raw.target, ['appHandle', 'pid', 'processBirth', 'windowId']); fields(raw.target.processBirth, ['seconds', 'microseconds']);
    requireFact(id(raw.target.appHandle) && integer(raw.target.pid, 1, 2147483647) && integer(raw.target.windowId, 1, 4294967295));
    requireFact(typeof raw.target.processBirth.seconds === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(raw.target.processBirth.seconds) && BigInt(raw.target.processBirth.seconds) <= 18446744073709551615n && typeof raw.target.processBirth.microseconds === 'string' && /^(?:0|[1-9][0-9]{0,5})$/.test(raw.target.processBirth.microseconds));
    requireFact(nativeProvenance && raw.sessionId === nativeProvenance.sessionId && raw.target.appHandle === nativeProvenance.appHandle && raw.target.pid === nativeProvenance.pid && raw.target.windowId === nativeProvenance.windowId && same(raw.target.processBirth, nativeProvenance.processBirth));
    const window = raw.windowEvidence;
    fields(window, ['source', 'status', 'frontPid', 'pid', 'windowId', 'bounds', 'currentSpaceId', 'currentSpaceType', 'onScreen', 'onCurrentSpace', 'authorizationId', 'unoccluded', 'occlusionCheck']);
    fields(window.bounds, ['x', 'y', 'width', 'height']);
    requireFact(window.source === 'cg-window-space-authorization' && window.status === 'verified' && window.frontPid === raw.target.pid && window.pid === raw.target.pid && window.windowId === raw.target.windowId &&
      window.authorizationId === nativeProvenance.authorizationId && /^[a-f0-9]{64}$/.test(window.authorizationId) && window.currentSpaceType === 0 && window.onScreen === true && window.onCurrentSpace === true && window.unoccluded === true && window.occlusionCheck === 'conservative-cg-rectangles');
    requireFact(Object.values(window.bounds).every(finite) && window.bounds.width > 0 && window.bounds.height > 0 && finite(window.bounds.x + window.bounds.width) && finite(window.bounds.y + window.bounds.height));
    requireFact(typeof window.currentSpaceId === 'string' && /^[1-9][0-9]{0,19}$/.test(window.currentSpaceId) && BigInt(window.currentSpaceId) <= 18446744073709551615n);
    requireFact(Array.isArray(raw.nodes) && raw.nodes.length > 0 && raw.nodes.length <= 400);
    fields(raw.traversal, ['status', 'nodeCount', 'maxNodes', 'maxDepth', 'readCalls', 'maxReadCalls', 'reasons']);
    const traversal = raw.traversal;
    requireFact(['complete', 'incomplete'].includes(traversal.status) && traversal.nodeCount === raw.nodes.length && integer(traversal.maxNodes, 1, 400) && raw.nodes.length <= traversal.maxNodes && integer(traversal.maxDepth, 1, 30) && traversal.maxReadCalls === 64 && integer(traversal.readCalls, 1, 64));
    requireFact(Array.isArray(traversal.reasons) && traversal.reasons.length <= 64 && traversal.reasons.every(v => id(v) && v.length <= 128) && (traversal.status !== 'complete' || traversal.reasons.length === 0));
    const nodes = new Map(); let textBytes = 0;
    for (const node of raw.nodes) {
      fields(node, ['id', 'parentId', 'children', 'attributes']); requireFact(id(node.id) && !nodes.has(node.id) && (node.parentId === null || id(node.parentId)));
      requireFact(Array.isArray(node.children) && node.children.length <= 400 && node.children.every(id) && new Set(node.children).size === node.children.length);
      fields(node.attributes, ATTRIBUTES);
      for (const name of ATTRIBUTES) {
        const attribute = node.attributes[name]; fields(attribute, ['status'], ['type', 'value', 'errorCode']); requireFact(STATUSES.has(attribute.status));
        if (Object.hasOwn(attribute, 'errorCode')) requireFact(integer(attribute.errorCode, -2147483648, 2147483647));
        if (attribute.status !== 'value') { requireFact(!Object.hasOwn(attribute, 'value') && (!Object.hasOwn(attribute, 'type') || TYPES.has(attribute.type))); continue; }
        requireFact(Object.hasOwn(attribute, 'type') && Object.hasOwn(attribute, 'value') && !Object.hasOwn(attribute, 'errorCode'));
        const { type, value } = attribute;
        const expected = name === 'AXValue' ? ['string', 'boolean', 'number'] : name === 'AXPosition' ? ['point'] : name === 'AXSize' ? ['size'] : name === 'AXTextInputMarkedRange' ? ['range'] : ['AXChildren', 'AXVisibleChildren', 'AXSheets'].includes(name) ? ['element_array'] : ['AXFocused', 'AXEnabled'].includes(name) ? ['boolean'] : ['string'];
        requireFact(expected.includes(type));
        if (type === 'string') { requireFact(typeof value === 'string' && Buffer.byteLength(value) <= 65536); textBytes += Buffer.byteLength(value); requireFact(textBytes <= 262144); }
        if (type === 'boolean') requireFact(typeof value === 'boolean');
        if (type === 'number') requireFact(finite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER);
        if (type === 'point') { fields(value, ['x', 'y']); requireFact(finite(value.x) && finite(value.y)); }
        if (type === 'size') { fields(value, ['width', 'height']); requireFact(finite(value.width) && finite(value.height) && value.width >= 0 && value.height >= 0); }
        if (type === 'range') range(value);
        if (type === 'element_array') requireFact(Array.isArray(value) && value.length <= 400 && value.every(id) && new Set(value).size === value.length);
      }
      const position = node.attributes.AXPosition, size = node.attributes.AXSize;
      if (position.status === 'value' && size.status === 'value') requireFact(finite(position.value.x + size.value.width) && finite(position.value.y + size.value.height));
      if (traversal.status === 'complete') requireFact(node.attributes.AXRole.status === 'value' && node.attributes.AXChildren.status === 'value');
      if (node.attributes.AXChildren.status === 'value') requireFact(same(node.attributes.AXChildren.value, node.children));
      nodes.set(node.id, node);
    }
    requireFact(nodes.has(raw.rootId) && nodes.get(raw.rootId).parentId === null);
    const visited = new Set();
    function visit(nodeId, depth) {
      const node = nodes.get(nodeId); requireFact(node && !visited.has(nodeId) && depth <= traversal.maxDepth); visited.add(nodeId);
      for (const child of node.children) { requireFact(nodes.get(child)?.parentId === nodeId); visit(child, depth + 1); }
      for (const name of ['AXVisibleChildren', 'AXSheets']) if (node.attributes[name].status === 'value') for (const ref of node.attributes[name].value) requireFact(nodes.has(ref));
    }
    visit(raw.rootId, 0); requireFact(visited.size === raw.nodes.length);
    return JSON.parse(encoded(raw));
  } catch (_) { throw fail(); }
}
function structuredStateDigest(raw, stateEvidence) {
  const { snapshotId: _receiptOnly, ...content } = raw;
  return crypto.createHash('sha256').update(encoded({ structuredEvidence: content, stateEvidence })).digest('hex');
}
module.exports = Object.freeze({ ATTRIBUTES, validateStructuredEvidence, structuredStateDigest });
