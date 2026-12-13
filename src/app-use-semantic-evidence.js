'use strict';

// This module qualifies host-owned optional evidence. Its default registry is
// empty: a fixture declaration/tuple is never a production compatibility claim.
// Only fully enumerated, non-overlapping fixture siblings qualify. This is not
// a general App occlusion engine. Existing canonical field/byte limits apply.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { canonical } = require('./desktop-plugin-contract');
const { applicationIdentityDigest, activeObservationDigest, normalizeCommittedText, validateIdentityEvidence } = require('./app-use-wechat');
const fail = code => Object.assign(new Error(code), { code });
const hash = value => crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value)).digest('hex');
const QUALIFIER_SHA256 = hash(fs.readFileSync(__filename));
const HEX = /^[a-f0-9]{64}$/;
const object = value => value && Object.getPrototypeOf(value) === Object.prototype;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const same = (a, b) => canonical(a) === canonical(b);
const clone = value => JSON.parse(JSON.stringify(value));
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0');
const keys = (value, allowed, required = allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value, key));
const rect = value => keys(value, ['x', 'y', 'width', 'height']) && ['x', 'y', 'width', 'height'].every(key => finite(value[key])) &&
  value.width > 0 && value.height > 0 && Number.isFinite(value.x + value.width) && Number.isFinite(value.y + value.height);
const within = (child, parent) => rect(child) && rect(parent) && child.x >= parent.x && child.y >= parent.y &&
  child.x + child.width <= parent.x + parent.width && child.y + child.height <= parent.y + parent.height;
function value(node, name, type) {
  const attribute = node.attributes?.[name];
  if (!object(attribute) || attribute.status !== 'value' || attribute.type !== type || !Object.hasOwn(attribute, 'value')) throw fail('APP_USE_SEMANTIC_ATTRIBUTE_UNVERIFIED');
  return attribute.value;
}
function stringValue(node, name) {
  const result = value(node, name, 'string');
  if (typeof result !== 'string' || result.includes('\0') || Buffer.byteLength(result) > 65536) throw fail('APP_USE_SEMANTIC_ATTRIBUTE_UNVERIFIED');
  return result;
}
function ids(node, name) {
  const result = value(node, name, 'element_array');
  if (!Array.isArray(result) || result.length > 400 || result.some(id => !text(id)) || new Set(result).size !== result.length) throw fail('APP_USE_SEMANTIC_STRUCTURE_UNVERIFIED');
  return result;
}
function nodeRect(node) {
  const point = value(node, 'AXPosition', 'point'), size = value(node, 'AXSize', 'size');
  const result = { x: point?.x, y: point?.y, width: size?.width, height: size?.height };
  if (!keys(point, ['x', 'y']) || !keys(size, ['width', 'height']) || !rect(result)) throw fail('APP_USE_SEMANTIC_GEOMETRY_UNVERIFIED');
  return result;
}
function descriptor(profile) {
  if (!keys(profile, ['schema', 'id', 'fixtureOnly', 'bundleId', 'windowRole', 'literalInsertion', 'nodes', 'account', 'conversation', 'composer', 'messages']) ||
      profile.schema !== 1 || profile.literalInsertion !== 'ax-value-empty-v1' || profile.fixtureOnly !== true || !text(profile.id) || !text(profile.bundleId) || !['main', 'chat'].includes(profile.windowRole) ||
      !Array.isArray(profile.nodes) || profile.nodes.length < 1 || profile.nodes.length > 400) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID');
  const names = new Set(), identifiers = new Set();
  for (const node of profile.nodes) {
    if (!keys(node, ['key', 'identifier', 'role', 'parent', 'textAttribute', 'textKind'], ['key', 'identifier', 'role', 'parent']) ||
        !text(node.key) || names.has(node.key) || !text(node.identifier) || identifiers.has(node.identifier) || !text(node.role) ||
        node.parent !== null && !text(node.parent) || (node.textAttribute !== undefined || node.textKind !== undefined) &&
        (!['AXValue', 'AXTitle'].includes(node.textAttribute) || !['text', 'value'].includes(node.textKind))) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID');
    names.add(node.key); identifiers.add(node.identifier);
  }
  if (profile.nodes.filter(node => node.parent === null).length !== 1 || profile.nodes.some(node => node.parent !== null && !names.has(node.parent))) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID');
  if (!keys(profile.account, ['node', 'region']) || !keys(profile.conversation, ['node', 'region', 'typeNode']) ||
      !keys(profile.messages, ['container', 'bubble']) || !keys(profile.messages.bubble, ['role', 'identifierPrefix', 'text', 'ownership']) ||
      !keys(profile.messages.bubble.text, ['role', 'identifierSuffix', 'attribute']) ||
      !keys(profile.messages.bubble.ownership, ['role', 'identifierSuffix', 'attribute', 'equals']) ||
      ![profile.account.node, profile.account.region, profile.conversation.node, profile.conversation.region, profile.conversation.typeNode, profile.composer, profile.messages.container].every(key => names.has(key))) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID');
  const bubble = profile.messages.bubble;
  if (![bubble.role, bubble.identifierPrefix, bubble.text.role, bubble.text.identifierSuffix, bubble.ownership.role, bubble.ownership.identifierSuffix, bubble.ownership.equals].every(text) ||
      bubble.text.identifierSuffix === bubble.ownership.identifierSuffix || !['AXValue', 'AXTitle'].includes(bubble.text.attribute) ||
      !['AXValue', 'AXTitle'].includes(bubble.ownership.attribute)) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID');
  return freeze(clone(profile));
}
function tupleFor(profile, helperSha256, binding) {
  return { schema: 1, helperSha256, qualifierSha256: QUALIFIER_SHA256, profileSha256: hash(profile), fixtureApplicationDigest: applicationIdentityDigest(binding.application) };
}
function validateWindow(raw, scope, observation, binding) {
  const provenance = scope?.nativeProvenance, window = raw.windowEvidence;
  if (!object(provenance) || !HEX.test(provenance.helperSha256 || '') || !object(raw.target) ||
      !same(raw.target, { appHandle: provenance.appHandle, pid: provenance.pid, processBirth: provenance.processBirth, windowId: provenance.windowId }) ||
      raw.sessionId !== provenance.sessionId || provenance.authorizationId !== binding.application.authorizationId ||
      scope.windowIdentityDigest !== hash({ pid: provenance.pid, processBirth: provenance.processBirth,
        authorizationId: provenance.authorizationId, windowId: provenance.windowId }) || !rect(scope.bounds) || scope.schema !== 1 ||
      scope.width !== observation.width || scope.height !== observation.height || scope.imageSha256 !== observation.imageSha256 ||
      !finite(scope.scaleX) || !finite(scope.scaleY) || scope.scaleX <= 0 || scope.scaleY <= 0 ||
      scope.scaleX !== observation.width / scope.bounds.width || scope.scaleY !== observation.height / scope.bounds.height ||
      !keys(window, ['source', 'status', 'frontPid', 'pid', 'windowId', 'bounds', 'currentSpaceId', 'currentSpaceType', 'onScreen', 'onCurrentSpace', 'authorizationId', 'unoccluded', 'occlusionCheck']) ||
      window.source !== 'cg-window-space-authorization' || window.status !== 'verified' || window.frontPid !== provenance.pid || window.pid !== provenance.pid ||
      window.windowId !== provenance.windowId || window.authorizationId !== provenance.authorizationId || !same(window.bounds, scope.bounds) ||
      typeof window.currentSpaceId !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(window.currentSpaceId) || BigInt(window.currentSpaceId) > 18446744073709551615n ||
      window.currentSpaceType !== 0 || window.onScreen !== true || window.onCurrentSpace !== true || window.unoccluded !== true ||
      window.occlusionCheck !== 'conservative-cg-rectangles') throw fail('APP_USE_SEMANTIC_WINDOW_UNVERIFIED');
  const state = scope.stateEvidence;
  if (!object(state) || state.focusedWindowId !== provenance.windowId || state.truncated !== false || !object(state.window) || state.window.windowId !== provenance.windowId || state.window.pid !== provenance.pid ||
      !same(state.window.bounds, scope.bounds) || state.window.isOnScreen !== true || state.window.onCurrentSpace !== true) throw fail('APP_USE_SEMANTIC_WINDOW_UNVERIFIED');
  // AXFocusedWindow is an additional keyboard precondition, never a substitute
  // for the actual metadata foreground observation checked above.
}
function composition(node) {
  let range;
  try { range = value(node, 'AXTextInputMarkedRange', 'range'); } catch { throw fail('APP_USE_IME_STATE_UNKNOWN'); }
  if (!keys(range, ['location', 'length']) || typeof range.location !== 'string' || typeof range.length !== 'string' ||
      !/^(0|[1-9][0-9]{0,18}|-1)$/.test(range.location) || !/^(0|[1-9][0-9]{0,18})$/.test(range.length)) throw fail('APP_USE_IME_STATE_UNKNOWN');
  const location = BigInt(range.location), length = BigInt(range.length), maximum = 9223372036854775807n;
  if (location < 0n || location > maximum || length > maximum || location + length > maximum) throw fail('APP_USE_IME_STATE_UNKNOWN');
  // The reviewed fixture contract exports this public range in the exact
  // current AXValue UTF-16 domain. No other client's missing/sentinel value is
  // interpreted as clear composition.
  const current = stringValue(node, 'AXValue');
  if (location + length > BigInt(current.length)) throw fail('APP_USE_IME_STATE_UNKNOWN');
  return length > 0n;
}
function assertSemanticIntentProofs(intent) {
  function valid(proof, conversation) {
    if (!keys(proof, ['schema', 'kind', 'literalInsertion', 'sourceTuple', 'selector', 'observed', 'window', ...(conversation ? ['type', 'typeSelector'] : [])]) ||
        proof.schema !== 1 || proof.kind !== 'fixture-local-identity-v2' || proof.literalInsertion !== 'ax-value-empty-v1') return false;
    const source = proof.sourceTuple, selector = proof.selector, observed = proof.observed, window = proof.window;
    if (!keys(source, ['schema', 'helperSha256', 'qualifierSha256', 'profileSha256', 'fixtureApplicationDigest']) || source.schema !== 1 ||
        !['helperSha256', 'qualifierSha256', 'profileSha256', 'fixtureApplicationDigest'].every(key => HEX.test(source[key] || '')) || source.fixtureApplicationDigest !== intent.appIdentityDigest ||
        !keys(selector, ['nodeIdentifier', 'nodeRole', 'textAttribute', 'regionIdentifier', 'regionRole']) ||
        ![selector.nodeIdentifier, selector.nodeRole, selector.regionIdentifier, selector.regionRole].every(text) || !['AXValue', 'AXTitle'].includes(selector.textAttribute) ||
        !keys(observed, ['origin', 'normalization', 'complete', 'identifierDigest', 'region']) || observed.origin !== 'native-ax+same-png-ocr' ||
        observed.normalization !== 'unicode-nfc-newlines-lf-v1' || observed.complete !== true || !HEX.test(observed.identifierDigest || '') ||
        !keys(window, ['windowIdentityDigest', 'windowRole', 'bounds', 'pixelWidth', 'pixelHeight', 'scaleX', 'scaleY']) ||
        window.windowIdentityDigest !== intent.conversationEvidence.windowIdentityDigest || !HEX.test(window.windowIdentityDigest || '') ||
        window.windowRole !== intent.conversationEvidence.windowRole || !['main', 'chat'].includes(window.windowRole) || !rect(window.bounds) ||
        !Number.isSafeInteger(window.pixelWidth) || window.pixelWidth < 1 || window.pixelWidth > 32768 || !Number.isSafeInteger(window.pixelHeight) || window.pixelHeight < 1 || window.pixelHeight > 32768 ||
        !finite(window.scaleX) || !finite(window.scaleY) || window.scaleX <= 0 || window.scaleY <= 0 ||
        window.scaleX !== window.pixelWidth / window.bounds.width || window.scaleY !== window.pixelHeight / window.bounds.height ||
        !within(observed.region, { x: 0, y: 0, width: window.pixelWidth, height: window.pixelHeight })) return false;
    if (conversation) {
      if (proof.type !== 'private' || !keys(proof.typeSelector, ['nodeIdentifier', 'nodeRole', 'attribute', 'value']) ||
          ![proof.typeSelector.nodeIdentifier, proof.typeSelector.nodeRole].every(text) || !['AXValue', 'AXTitle'].includes(proof.typeSelector.attribute) || proof.typeSelector.value !== 'private') return false;
    }
    return true;
  }
  if (!object(intent) || !object(intent.accountEvidence) || !object(intent.conversationEvidence) ||
      !valid(intent.accountEvidence.proof, false) || !valid(intent.conversationEvidence.proof, true) ||
      !same(intent.accountEvidence.proof.sourceTuple, intent.conversationEvidence.proof.sourceTuple) ||
      !same(intent.accountEvidence.proof.window, intent.conversationEvidence.proof.window)) throw fail('APP_USE_SEMANTIC_INTENT_VERSION_UNSUPPORTED');
}
function createAppUseSemanticEvidenceQualifier({ profiles = [], reviewedSourceTuples = [] } = {}) {
  if (!Array.isArray(profiles) || !Array.isArray(reviewedSourceTuples)) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID');
  const registry = new Map();
  for (const input of profiles) { const profile = descriptor(input); if (registry.has(profile.id)) throw fail('APP_USE_SEMANTIC_PROFILE_INVALID'); registry.set(profile.id, profile); }
  const tuples = reviewedSourceTuples.map(input => {
    if (!keys(input, ['schema', 'helperSha256', 'qualifierSha256', 'profileSha256', 'fixtureApplicationDigest']) || input.schema !== 1 ||
        !['helperSha256', 'qualifierSha256', 'profileSha256', 'fixtureApplicationDigest'].every(key => HEX.test(input[key] || ''))) throw fail('APP_USE_SEMANTIC_SOURCE_UNVERIFIED');
    return freeze(clone(input));
  });
  const selected = new WeakMap();
  function qualify(envelope, binding, profileId) {
    const profile = registry.get(profileId);
    if (!profile || profile.bundleId !== binding.application.bundleId || binding.status !== 'active') throw fail('APP_USE_SEMANTIC_PROFILE_UNSUPPORTED');
    const { observation, structuredEvidence: raw, scope } = envelope || {};
    if (!object(observation) || !object(raw) || !object(scope) || raw.schema !== 1 || observation.mode === 'passive' || observation.inputEligible === false ||
        !text(observation.snapshotId) || !finite(observation.at) || !Number.isSafeInteger(observation.width) || observation.width < 1 || observation.width > 32768 ||
        !Number.isSafeInteger(observation.height) || observation.height < 1 || observation.height > 32768 || !HEX.test(observation.imageSha256 || '') || !text(observation.observationNonce) ||
        !keys(scope.structuredEvidence, ['schema', 'stableSha256', 'beforeSnapshotId', 'afterSnapshotId']) || scope.structuredEvidence.schema !== 1 ||
        !HEX.test(scope.structuredEvidence.stableSha256 || '') || !text(scope.structuredEvidence.beforeSnapshotId) || raw.snapshotId !== scope.structuredEvidence.afterSnapshotId) throw fail('APP_USE_SEMANTIC_SOURCE_UNVERIFIED');
    const tuple = tupleFor(profile, scope.nativeProvenance?.helperSha256, binding);
    if (!tuples.some(approved => same(approved, tuple))) throw fail('APP_USE_SEMANTIC_SOURCE_UNVERIFIED');
    validateWindow(raw, scope, observation, binding);
    const { structuredStateDigest, validateStructuredEvidence } = require('./mac-computer-structured-evidence');
    validateStructuredEvidence(raw, { snapshotId: scope.structuredEvidence.afterSnapshotId, nativeProvenance: scope.nativeProvenance });
    if (structuredStateDigest(raw, scope.stateEvidence) !== scope.structuredEvidence.stableSha256) throw fail('APP_USE_SEMANTIC_SOURCE_UNVERIFIED');
    const traversal = raw.traversal;
    if (!object(traversal) || traversal.status !== 'complete' || !Array.isArray(traversal.reasons) || traversal.reasons.length ||
        !Array.isArray(raw.nodes) || raw.nodes.length < 1 || raw.nodes.length > 400 || traversal.nodeCount !== raw.nodes.length) throw fail('APP_USE_SEMANTIC_INCOMPLETE');
    const rawNodes = new Map(), identifiers = new Map();
    for (const node of raw.nodes) {
      if (!keys(node, ['id', 'parentId', 'children', 'attributes']) || !text(node.id) || rawNodes.has(node.id) || !object(node.attributes)) throw fail('APP_USE_SEMANTIC_STRUCTURE_UNVERIFIED');
      const identifier = stringValue(node, 'AXIdentifier');
      if (!text(identifier) || identifiers.has(identifier)) throw fail('APP_USE_SEMANTIC_STRUCTURE_UNVERIFIED');
      rawNodes.set(node.id, node); identifiers.set(identifier, node);
      if (!same(ids(node, 'AXChildren'), node.children)) throw fail('APP_USE_SEMANTIC_INCOMPLETE');
      if (stringValue(node, 'AXRole') === 'AXSheet') throw fail('APP_USE_SEMANTIC_INCOMPLETE');
      if (node.attributes.AXSheets?.status === 'value' && ids(node, 'AXSheets').length) throw fail('APP_USE_SEMANTIC_INCOMPLETE');
      if (node.attributes.AXVisibleChildren?.status === 'value' && ids(node, 'AXVisibleChildren').some(id => !node.children.includes(id))) throw fail('APP_USE_SEMANTIC_STRUCTURE_UNVERIFIED');
      nodeRect(node); stringValue(node, 'AXRole');
    }
    const root = rawNodes.get(raw.rootId);
    if (!root || root.parentId !== null || stringValue(root, 'AXRole') !== 'AXWindow' || !same(nodeRect(root), scope.bounds)) throw fail('APP_USE_SEMANTIC_STRUCTURE_UNVERIFIED');
    if (ids(root, 'AXSheets').length) throw fail('APP_USE_SEMANTIC_INCOMPLETE');
    const mapped = new Map(), rules = new Map(), all = new Set();
    for (const rule of profile.nodes) {
      const node = identifiers.get(rule.identifier);
      if (!node || stringValue(node, 'AXRole') !== rule.role) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
      mapped.set(rule.key, node); rules.set(node.id, rule); all.add(node.id);
    }
    for (const rule of profile.nodes) {
      if (mapped.get(rule.key).parentId !== (rule.parent === null ? null : mapped.get(rule.parent).id)) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
    }
    if (mapped.get(profile.nodes.find(rule => rule.parent === null).key).id !== raw.rootId) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
    const messageContainer = mapped.get(profile.messages.container), bubbleRule = profile.messages.bubble, bubbleNodes = [];
    for (const id of messageContainer.children) {
      const bubble = rawNodes.get(id), identifier = bubble && stringValue(bubble, 'AXIdentifier');
      if (!bubble || all.has(id) || bubble.parentId !== messageContainer.id || stringValue(bubble, 'AXRole') !== bubbleRule.role || !identifier.startsWith(bubbleRule.identifierPrefix)) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
      const content = identifiers.get(identifier + bubbleRule.text.identifierSuffix), marker = identifiers.get(identifier + bubbleRule.ownership.identifierSuffix);
      if (!content || !marker || !same(bubble.children, [content.id, marker.id]) || content.parentId !== bubble.id || marker.parentId !== bubble.id ||
          stringValue(content, 'AXRole') !== bubbleRule.text.role || stringValue(marker, 'AXRole') !== bubbleRule.ownership.role ||
          content.children.length || marker.children.length || all.has(content.id) || all.has(marker.id)) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
      all.add(id); all.add(content.id); all.add(marker.id);
      rules.set(content.id, { textAttribute: bubbleRule.text.attribute, textKind: 'text' });
      rules.set(marker.id, { textAttribute: bubbleRule.ownership.attribute, textKind: 'value' });
      bubbleNodes.push({ axNodeId: bubble.id, textAxNodeId: content.id, ownership: { axNodeId: marker.id, attribute: 'value', equals: bubbleRule.ownership.equals } });
    }
    if (all.size !== rawNodes.size) throw fail('APP_USE_SEMANTIC_INCOMPLETE');
    // AXVisibleChildren reports inclusion, not proof that another known sibling
    // has not moved over it. The strict fixture contract refuses any positive
    // area intersection between direct siblings; parent/descendant containment
    // is handled separately below. Shared edges have no area.
    for (const parent of raw.nodes) {
      const siblings = parent.children.map(id => nodeRect(rawNodes.get(id)));
      for (let first = 0; first < siblings.length; first++) {
        for (let second = first + 1; second < siblings.length; second++) {
          const a = siblings[first], b = siblings[second];
          if (Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
              Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y)) throw fail('APP_USE_SEMANTIC_VISIBILITY_UNVERIFIED');
        }
      }
    }
    const typed = [];
    for (const node of raw.nodes) {
      const frame = nodeRect(node), seen = new Set([node.id]); let current = node;
      if (!within(frame, scope.bounds)) throw fail('APP_USE_SEMANTIC_VISIBILITY_UNVERIFIED');
      while (current.parentId !== null) {
        const parent = rawNodes.get(current.parentId);
        if (!parent || seen.has(parent.id) || !parent.children.includes(current.id) || !ids(parent, 'AXVisibleChildren').includes(current.id) || !within(nodeRect(current), nodeRect(parent))) throw fail('APP_USE_SEMANTIC_VISIBILITY_UNVERIFIED');
        seen.add(parent.id); current = parent;
      }
      if (current.id !== raw.rootId) throw fail('APP_USE_SEMANTIC_STRUCTURE_UNVERIFIED');
      const rule = rules.get(node.id), projected = { id: node.id, parentId: node.parentId, children: [...node.children], role: stringValue(node, 'AXRole'),
        bounds: { x: (frame.x - scope.bounds.x) * scope.scaleX, y: (frame.y - scope.bounds.y) * scope.scaleY, width: frame.width * scope.scaleX, height: frame.height * scope.scaleY },
        source: 'native-ax', visible: true, complete: true };
      if (rule?.textAttribute) projected[rule.textKind] = stringValue(node, rule.textAttribute);
      typed.push(projected);
    }
    const composer = mapped.get(profile.composer), typedComposer = typed.find(node => node.id === composer.id);
    if (typedComposer.role !== 'AXTextArea' || rules.get(composer.id)?.textAttribute !== 'AXValue' || rules.get(composer.id)?.textKind !== 'value') throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
    if (value(composer, 'AXFocused', 'boolean') !== true || value(composer, 'AXEnabled', 'boolean') !== true) throw fail('APP_USE_SEMANTIC_COMPOSER_UNVERIFIED');
    typedComposer.hasMarkedText = composition(composer);
    const result = { ...clone(observation), mode: 'active', inputEligible: true, appIdentityDigest: applicationIdentityDigest(binding.application),
      windowIdentityDigest: scope.windowIdentityDigest, windowRole: profile.windowRole, axNodes: typed };
    const byId = new Map(typed.map(node => [node.id, node]));
    function proof(domain) {
      const node = byId.get(mapped.get(domain.node).id), region = byId.get(mapped.get(domain.region).id);
      if (node.role !== 'AXStaticText' || !text(node.text) || node.id === region.id) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
      const lines = result.ocr?.lines;
      if (!Array.isArray(lines)) throw fail('APP_USE_SEMANTIC_OCR_UNVERIFIED');
      const matches = lines.map((line, index) => ({ line, index })).filter(({ line }) => within(line.bounds, region.bounds));
      if (!matches.length || matches.length > 16 || matches.some(({ line }) => !finite(line.confidence) || line.confidence < 0.95) ||
          normalizeCommittedText(matches.map(({ line }) => line.text).join('\n')) !== normalizeCommittedText(node.text)) throw fail('APP_USE_SEMANTIC_OCR_UNVERIFIED');
      return { origin: 'native-ax+same-png-ocr', complete: true, normalization: 'unicode-nfc-newlines-lf-v1', axNodeId: node.id,
        containerNodeId: region.id, region: { ...region.bounds }, ocrLineIndices: matches.map(({ index }) => index), identifierDigest: hash(normalizeCommittedText(node.text)) };
    }
    const accountProof = proof(profile.account), conversationProof = { ...proof(profile.conversation), type: 'private', typeAxNodeId: mapped.get(profile.conversation.typeNode).id };
    const type = byId.get(conversationProof.typeAxNodeId);
    if (type.value !== 'private' || accountProof.containerNodeId === conversationProof.containerNodeId) throw fail('APP_USE_SEMANTIC_PROFILE_MISMATCH');
    const accountText = byId.get(accountProof.axNodeId).text, conversationText = byId.get(conversationProof.axNodeId).text;
    const accountLocalKey = hash('account\0' + result.appIdentityDigest + '\0' + normalizeCommittedText(accountText));
    const evidence = { schema: 1, bindingId: binding.bindingId, bindingRevision: binding.revision, appIdentityDigest: result.appIdentityDigest,
      windowIdentityDigest: result.windowIdentityDigest, windowRole: result.windowRole, accountLocalKey,
      conversationLocalKey: hash('conversation\0' + accountLocalKey + '\0' + normalizeCommittedText(conversationText)), accountProof, conversationProof,
      observationDigest: activeObservationDigest(result), capturedAt: result.at, expiresAt: result.at + 5000 };
    const window = { windowIdentityDigest: result.windowIdentityDigest, windowRole: result.windowRole, bounds: { ...scope.bounds },
      pixelWidth: result.width, pixelHeight: result.height, scaleX: scope.scaleX, scaleY: scope.scaleY };
    function stableProof(domain, observed, conversation = false) {
      const declaration = profile.nodes.find(rule => rule.key === domain.node), region = profile.nodes.find(rule => rule.key === domain.region);
      const stable = { schema: 1, kind: 'fixture-local-identity-v2', literalInsertion: profile.literalInsertion, sourceTuple: clone(tuple),
        selector: { nodeIdentifier: declaration.identifier, nodeRole: declaration.role, textAttribute: declaration.textAttribute,
          regionIdentifier: region.identifier, regionRole: region.role },
        observed: { origin: observed.origin, normalization: observed.normalization, complete: observed.complete,
          identifierDigest: observed.identifierDigest, region: { ...observed.region } }, window: clone(window) };
      if (conversation) {
        const typeDeclaration = profile.nodes.find(rule => rule.key === domain.typeNode);
        stable.type = 'private'; stable.typeSelector = { nodeIdentifier: typeDeclaration.identifier, nodeRole: typeDeclaration.role,
          attribute: typeDeclaration.textAttribute, value: type.value };
      }
      return stable;
    }
    selected.set(result, freeze({ applicationDigest: result.appIdentityDigest, bindingId: binding.bindingId, revision: binding.revision,
      references: { nativeProvenance: clone(scope.nativeProvenance), sourceTuple: clone(tuple), window: clone(window),
        staticNodes: Object.fromEntries([...mapped].map(([key, node]) => [key, node.id])) },
      projection: { accountProof: stableProof(profile.account, accountProof), conversationProof: stableProof(profile.conversation, conversationProof, true) },
      literalSelection: { snapshotId: result.snapshotId, composerNodeId: composer.id, identityAnchors: [
        { kind: 'account', nodeId: mapped.get(profile.account.node).id, attribute: profile.nodes.find(rule => rule.key === profile.account.node).textAttribute },
        { kind: 'conversation', nodeId: mapped.get(profile.conversation.node).id, attribute: profile.nodes.find(rule => rule.key === profile.conversation.node).textAttribute },
        { kind: 'type', nodeId: mapped.get(profile.conversation.typeNode).id, attribute: profile.nodes.find(rule => rule.key === profile.conversation.typeNode).textAttribute }
      ] },
      selection: { schema: 1, evidence, inputAxNodeId: composer.id, messagesContainerAxNodeId: messageContainer.id, bubbleNodes } }));
    return freeze(result);
  }
  function entryFor(observation, binding) {
    const entry = selected.get(observation);
    if (!entry || entry.bindingId !== binding.bindingId || entry.revision !== binding.revision || entry.applicationDigest !== applicationIdentityDigest(binding.application)) throw fail('APP_USE_SEMANTIC_SOURCE_UNVERIFIED');
    return entry;
  }
  function extract(observation, binding) {
    const entry = entryFor(observation, binding);
    return clone(entry.selection);
  }
  function identityProjection(observation, binding, { now } = {}) {
    const entry = entryFor(observation, binding);
    // This guard also prevents callers from obtaining a stable projection of an
    // expired, incomplete or otherwise invalid current opaque identity proof.
    const checked = validateIdentityEvidence(entry.selection.evidence, binding, observation, { now });
    if (!checked.valid) throw fail(checked.code || 'APP_USE_IDENTITY_UNVERIFIED');
    return clone(entry.projection);
  }
  function assertIntentSource(intent, binding) {
    assertSemanticIntentProofs(intent);
    const source = intent.accountEvidence.proof.sourceTuple;
    if (!tuples.some(approved => same(approved, source)) ||
        ![...registry.values()].some(profile => same(tupleFor(profile, source.helperSha256, binding), source))) {
      throw fail('APP_USE_SEMANTIC_INTENT_VERSION_UNSUPPORTED');
    }
  }
  function literalInsertionSelection(observation, binding, { now } = {}) {
    const entry = entryFor(observation, binding);
    identityProjection(observation, binding, { now });
    return clone(entry.literalSelection);
  }
  function sameCommitReferences(before, current, binding) {
    return same(entryFor(before, binding).references, entryFor(current, binding).references);
  }
  return Object.freeze({ qualify, extract, identityProjection, literalInsertionSelection, assertIntentSource, sameCommitReferences });
}

module.exports = { createAppUseSemanticEvidenceQualifier, QUALIFIER_SHA256, semanticProfileDigest: hash, assertSemanticIntentProofs };
