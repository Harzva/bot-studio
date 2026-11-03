'use strict';
// Synthetic raw protocol fixtures for OFFLINE tests. This is neither native
// execution nor a profile/installation accepted by the production registry.
const { active } = require('./app-use-semantics.cjs');
const { applicationIdentityDigest } = require('../../src/app-use-wechat');
const { createAppUseSemanticEvidenceQualifier, QUALIFIER_SHA256, semanticProfileDigest } = require('../../src/app-use-semantic-evidence');
const { structuredStateDigest, ATTRIBUTES } = require('../../src/mac-computer-structured-evidence');
const HELPER = 'e'.repeat(64);
function profile(bundleId = 'synthetic.controlled.app') {
  return { schema: 1, id: 'offline-raw-fixture-v1', fixtureOnly: true, literalInsertion: 'ax-value-empty-v1', bundleId, windowRole: 'main', nodes: [
    { key: 'root', identifier: 'root', role: 'AXWindow', parent: null },
    { key: 'account-region', identifier: 'account-region', role: 'AXToolbar', parent: 'root' },
    { key: 'account', identifier: 'account', role: 'AXStaticText', parent: 'account-region', textAttribute: 'AXValue', textKind: 'text' },
    { key: 'conversation-region', identifier: 'conversation-region', role: 'AXToolbar', parent: 'root', textAttribute: 'AXValue', textKind: 'value' },
    { key: 'conversation', identifier: 'conversation', role: 'AXStaticText', parent: 'conversation-region', textAttribute: 'AXValue', textKind: 'text' },
    { key: 'messages', identifier: 'messages', role: 'AXGroup', parent: 'root' },
    { key: 'composer', identifier: 'composer', role: 'AXTextArea', parent: 'root', textAttribute: 'AXValue', textKind: 'value' }
  ], account: { node: 'account', region: 'account-region' }, conversation: { node: 'conversation', region: 'conversation-region', typeNode: 'conversation-region' },
  composer: 'composer', messages: { container: 'messages', bubble: { role: 'AXGroup', identifierPrefix: 'bubble:',
    text: { role: 'AXStaticText', identifierSuffix: '-text', attribute: 'AXValue' },
    ownership: { role: 'AXStaticText', identifierSuffix: '-ownership', attribute: 'AXValue', equals: 'outgoing' } } } };
}
function tuple(binding, declaration = profile(binding.application.bundleId)) {
  return { schema: 1, helperSha256: HELPER, qualifierSha256: QUALIFIER_SHA256, profileSha256: semanticProfileDigest(declaration), fixtureApplicationDigest: applicationIdentityDigest(binding.application) };
}
function qualifier(binding, declaration = profile(binding.application.bundleId)) {
  return createAppUseSemanticEvidenceQualifier({ profiles: [declaration], reviewedSourceTuples: [tuple(binding, declaration)] });
}
const val = (type, value) => ({ status: 'value', type, value });
function envelope(binding, options = {}) {
  const image = options.image || active(binding, options);
  const bounds = options.bounds || { x: 20, y: 40, width: image.width, height: image.height };
  const scaleX = image.width / bounds.width, scaleY = image.height / bounds.height;
  const provenance = { appHandle: 'owned-fixture-app', pid: 54321, processBirth: { seconds: '100', microseconds: '1' }, windowId: 67890,
    sessionId: 'owned-offline-session', authorizationId: binding.application.authorizationId, helperSha256: HELPER };
  const target = { appHandle: provenance.appHandle, pid: provenance.pid, processBirth: { ...provenance.processBirth }, windowId: provenance.windowId };
  const bubbleIds = new Set(image.axNodes.find(node => node.id === 'messages').children);
  function identifier(node) {
    if (bubbleIds.has(node.id)) return 'bubble:' + node.id;
    for (const id of bubbleIds) if (node.id === id + '-text' || node.id === id + '-ownership') return 'bubble:' + node.id;
    return node.id;
  }
  const names = ATTRIBUTES || ['AXRole', 'AXSubrole', 'AXTitle', 'AXValue', 'AXIdentifier', 'AXPosition', 'AXSize', 'AXTextInputMarkedRange', 'AXVisibleChildren', 'AXChildren', 'AXSheets', 'AXFocused', 'AXEnabled'];
  const nodes = image.axNodes.map(node => {
    const attributes = Object.fromEntries(names.map(name => [name, { status: 'unsupported' }]));
    Object.assign(attributes, { AXRole: val('string', node.role), AXIdentifier: val('string', identifier(node)),
      AXPosition: val('point', { x: bounds.x + node.bounds.x / scaleX, y: bounds.y + node.bounds.y / scaleY }),
      AXSize: val('size', { width: node.bounds.width / scaleX, height: node.bounds.height / scaleY }),
      AXChildren: val('element_array', [...node.children]), AXVisibleChildren: val('element_array', [...node.children]), AXSheets: val('element_array', []) });
    if (node.text !== undefined || node.value !== undefined) attributes.AXValue = val('string', node.text ?? node.value);
    if (node.id === 'composer') {
      attributes.AXTextInputMarkedRange = val('range', { location: '0', length: node.hasMarkedText ? '1' : '0' });
      attributes.AXFocused = val('boolean', true); attributes.AXEnabled = val('boolean', true);
    }
    return { id: node.id, parentId: node.parentId, children: [...node.children], attributes };
  });
  const raw = { schema: 1, snapshotId: 'native-after-' + image.at, target, sessionId: provenance.sessionId, rootId: 'root', nodes,
    traversal: { status: 'complete', nodeCount: nodes.length, maxNodes: 400, maxDepth: 30, readCalls: nodes.length * 3, maxReadCalls: 64, reasons: [] },
    windowEvidence: { source: 'cg-window-space-authorization', status: 'verified', frontPid: provenance.pid, pid: provenance.pid, windowId: provenance.windowId,
      bounds: { ...bounds }, currentSpaceId: '1', currentSpaceType: 0, onScreen: true, onCurrentSpace: true, authorizationId: provenance.authorizationId,
      unoccluded: true, occlusionCheck: 'conservative-cg-rectangles' } };
  const { axNodes, appIdentityDigest, windowIdentityDigest, windowRole, mode, inputEligible, ...observation } = image;
  observation.snapshotId = options.snapshotId || image.snapshotId || 'host-observation-' + image.at;
  const stateEvidence = { focusedWindowId: provenance.windowId, truncated: false,
    window: { windowId: provenance.windowId, pid: provenance.pid, bounds: { ...bounds }, isOnScreen: true, onCurrentSpace: true } };
  const scope = { schema: 1, windowIdentityDigest: semanticProfileDigest({ pid: provenance.pid, processBirth: provenance.processBirth,
    authorizationId: provenance.authorizationId, windowId: provenance.windowId }), bounds: { ...bounds }, width: image.width, height: image.height, scaleX, scaleY,
    imageSha256: image.imageSha256, nativeProvenance: provenance, stateEvidence,
    structuredEvidence: { schema: 1, stableSha256: structuredStateDigest(raw, stateEvidence), beforeSnapshotId: 'native-before-' + image.at, afterSnapshotId: raw.snapshotId } };
  return { observation, structuredEvidence: raw, scope };
}
function restamp(value) { value.scope.structuredEvidence.stableSha256 = structuredStateDigest(value.structuredEvidence, value.scope.stateEvidence); return value; }
function remapNodeIds(value, prefix) {
  const raw = value.structuredEvidence, mapping = new Map(raw.nodes.map(node => [node.id, prefix + ':ax:' + node.id]));
  raw.rootId = mapping.get(raw.rootId);
  for (const node of raw.nodes) {
    node.id = mapping.get(node.id); node.parentId = node.parentId === null ? null : mapping.get(node.parentId);
    node.children = node.children.map(id => mapping.get(id));
    for (const name of ['AXChildren', 'AXVisibleChildren', 'AXSheets']) {
      const attribute = node.attributes[name];
      if (attribute.status === 'value') attribute.value = attribute.value.map(id => mapping.get(id));
    }
  }
  return restamp(value);
}
function inSession(value, prefix) {
  remapNodeIds(value, prefix);
  const raw = value.structuredEvidence, provenance = value.scope.nativeProvenance;
  provenance.sessionId = prefix; provenance.appHandle = prefix + ':app';
  raw.sessionId = prefix; raw.target.appHandle = provenance.appHandle;
  raw.snapshotId = prefix + ':' + raw.snapshotId;
  value.scope.structuredEvidence.beforeSnapshotId = prefix + ':' + value.scope.structuredEvidence.beforeSnapshotId;
  value.scope.structuredEvidence.afterSnapshotId = raw.snapshotId;
  return restamp(value);
}

module.exports = { profile, tuple, qualifier, envelope, restamp, remapNodeIds, inSession, HELPER };
