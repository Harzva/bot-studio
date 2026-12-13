'use strict';

const crypto = require('node:crypto');
const NORMALIZATION = 'unicode-nfc-newlines-lf-v1';
const MAX_LINES = 2048;
const MAX_TEXT = 262144;
const HEX = /^[a-f0-9]{64}$/;
const clone = value => JSON.parse(JSON.stringify(value));
const coded = code => Object.assign(new Error(code), { code });
const object = value => value && Object.getPrototypeOf(value) === Object.prototype;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const text = (value, max = 4096) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') &&
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || finite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  throw coded('APP_USE_PROOF_INVALID');
}
const hash = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex');
const same = (left, right) => canonical(left) === canonical(right);
const rect = value => object(value) && Object.keys(value).length === 4 && ['x', 'y', 'width', 'height'].every(key => finite(value[key])) && value.x >= 0 && value.y >= 0 && value.width > 0 && value.height > 0;
const within = (child, parent) => rect(child) && rect(parent) && child.x >= parent.x && child.y >= parent.y && child.x + child.width <= parent.x + parent.width + 0.01 && child.y + child.height <= parent.y + parent.height + 0.01;
function normalizeCommittedText(value) {
  if (!text(value)) throw coded('APP_USE_TEXT_INVALID');
  return value.replace(/\r\n?/g, '\n').normalize('NFC');
}
function validateOCR(observation, requireComplete = false) {
  const ocr = observation.ocr;
  if (!object(ocr) || ocr.observationNonce !== observation.observationNonce || ocr.imageSha256 !== observation.imageSha256 ||
      ocr.coordinateSpace !== 'image-pixels' || ocr.origin !== 'top-left' || ocr.pixelWidth !== observation.width || ocr.pixelHeight !== observation.height ||
      typeof ocr.complete !== 'boolean' || typeof ocr.truncated !== 'boolean' || ocr.complete && ocr.truncated ||
      requireComplete && (!ocr.complete || ocr.truncated) || !Array.isArray(ocr.lines) || ocr.lines.length > MAX_LINES) throw coded('APP_USE_OCR_INVALID');
  let count = 0;
  for (const line of ocr.lines) {
    if (!object(line) || !text(line.text, MAX_TEXT) || !finite(line.confidence) || line.confidence < 0 || line.confidence > 1 ||
        !rect(line.bounds) || !within(line.bounds, { x: 0, y: 0, width: observation.width, height: observation.height })) throw coded('APP_USE_OCR_INVALID');
    count += line.text.length;
    if (count > MAX_TEXT) throw coded('APP_USE_OCR_INVALID');
  }
  return ocr;
}
function imageScope(observation) {
  if (!object(observation) || !HEX.test(observation.imageSha256) || !text(observation.observationNonce, 160) ||
      !Number.isSafeInteger(observation.width) || !Number.isSafeInteger(observation.height) || observation.width < 1 || observation.height < 1 ||
      observation.width > 32768 || observation.height > 32768 || !finite(observation.at)) throw coded('APP_USE_OBSERVATION_INVALID');
}
function readVisible(observation) {
  try {
    imageScope(observation);
    if (observation.mode !== 'passive' || observation.inputEligible !== false || !text(observation.passiveObservationId, 200) ||
        !observation.passiveObservationId.startsWith('passive:') || Object.hasOwn(observation, 'snapshotId') || Object.hasOwn(observation, 'tree')) throw coded('APP_USE_OBSERVATION_INVALID');
    const ocr = validateOCR(observation);
    const observationRef = { schema: 1, mode: 'passive', passiveObservationId: observation.passiveObservationId,
      imageSha256: observation.imageSha256, observationNonce: observation.observationNonce, capturedAt: observation.at,
      width: observation.width, height: observation.height };
    if (observation.provenance !== undefined) {
      const p = observation.provenance;
      if (!object(p) || p.source !== 'cg-window+sck' || p.visibility !== 'frontmost-unoccluded-window' ||
          p.occlusionCheck !== 'conservative-cg-rectangles' || p.scope !== 'currently-visible-window-only' || p.onCurrentSpace !== true || p.isOnScreen !== true) throw coded('APP_USE_OBSERVATION_INVALID');
      observationRef.provenance = { source: p.source, visibility: p.visibility, occlusionCheck: p.occlusionCheck,
        scope: p.scope, onCurrentSpace: p.onCurrentSpace, isOnScreen: p.isOnScreen };
    }
    return { supported: true, mode: 'passive', inputEligible: false, contentTrust: 'untrusted-application-content',
      observationRef, account: { status: 'unknown' }, conversation: { status: 'unknown' }, fullHistory: false,
      complete: ocr.complete && !ocr.truncated, visibleScope: 'currently-visible-window-only',
      lines: ocr.lines.map(line => ({ text: line.text, confidence: line.confidence, bounds: clone(line.bounds), source: 'ocr', untrusted: true })),
      limitations: ['account-and-conversation-unverified', 'not-complete-chat-history', 'ocr-may-be-incomplete-or-inaccurate', 'no-delivery-or-read-proof'] };
  } catch { throw coded('WECHAT_PASSIVE_OBSERVATION_INVALID'); }
}
const unverified = () => ({ supported: false, code: 'WECHAT_COMPATIBILITY_UNVERIFIED' });
const wechatAdapter = Object.freeze({
  id: 'wechat',
  describe: () => ({ id: 'wechat', compatibility: 'UNVERIFIED', capabilities: ['read_visible'], inputEligible: false,
    sendText: unverified(), watchVisible: { supported: false, code: 'WECHAT_CONVERSATION_UNVERIFIED' } }),
  readVisible,
  evaluateSendContext: unverified,
  verifyCommittedText: () => ({ ...unverified(), verified: false }),
  proveNewBubble: () => ({ ...unverified(), observed: false }),
});
const createWeChatAdapter = () => wechatAdapter; // Deliberately takes no profile/compatibility switch.

/**
 * Future generic active-profile proof helpers, NOT a verified WeChat profile.
 * Production WeChat above never calls them. `extract` must be bundled trusted
 * host code selecting native containers/nodes in a verified client layout; no
 * model JSON is accepted as an extractor. Raw observations must be host-owned.
 * These pure checks confer no OS permission, lease, approval, or delivery proof.
 *
 * The future typed raw observation carries active/inputEligible, signed app hash,
 * window identity/role, AX nodes (native-ax source, id,parentId,children,role,
 * text/value,bounds,visible,complete,hasMarkedText) and same-PNG OCR. A profile
 * selects containers; checks below recompute ancestry, bounds, identifiers,
 * committed text and own-bubble attributes from those actual raw sources.
 */
function applicationIdentityDigest(application) {
  if (!object(application) || Object.keys(application).sort().join(',') !== 'authorizationId,bundleId,executablePath,installationDigest,persistable' ||
      !text(application.bundleId, 255) || !text(application.executablePath, 4096) || !application.executablePath.startsWith('/') ||
      !HEX.test(application.authorizationId) || !HEX.test(application.installationDigest) || application.persistable !== true) throw coded('APP_USE_APPLICATION_INVALID');
  return hash(application);
}
function activeSource(observation) {
  imageScope(observation); validateOCR(observation, true);
  if (observation.mode !== 'active' || observation.inputEligible !== true || !HEX.test(observation.appIdentityDigest) || !HEX.test(observation.windowIdentityDigest) ||
      !['main', 'chat'].includes(observation.windowRole) || !Array.isArray(observation.axNodes) || observation.axNodes.length > MAX_LINES) throw coded('APP_USE_ACTIVE_OBSERVATION_INVALID');
  const nodes = new Map(); let totalText = 0;
  for (const node of observation.axNodes) {
    if (!object(node) || Object.keys(node).some(key => !['id', 'parentId', 'role', 'bounds', 'source', 'visible', 'complete', 'children', 'text', 'value', 'hasMarkedText'].includes(key)) || !text(node.id, 160) || nodes.has(node.id) || node.source !== 'native-ax' || !text(node.role, 80) || !rect(node.bounds) ||
        !within(node.bounds, { x: 0, y: 0, width: observation.width, height: observation.height }) || node.visible !== true || typeof node.complete !== 'boolean' ||
        node.parentId !== null && !text(node.parentId, 160) || !Array.isArray(node.children) || node.children.length > MAX_LINES ||
        new Set(node.children).size !== node.children.length || !node.children.every(id => text(id, 160)) ||
        ['text', 'value'].some(key => node[key] !== undefined && (typeof node[key] !== 'string' || node[key].length > MAX_TEXT))) throw coded('APP_USE_ACTIVE_OBSERVATION_INVALID');
    totalText += (node.text?.length || 0) + (node.value?.length || 0);
    if (totalText > MAX_TEXT) throw coded('APP_USE_ACTIVE_OBSERVATION_INVALID');
    nodes.set(node.id, node);
  }
  for (const node of nodes.values()) {
    if (node.parentId !== null && (!nodes.has(node.parentId) || !nodes.get(node.parentId).children.includes(node.id)) ||
        node.children.some(id => !nodes.has(id) || nodes.get(id).parentId !== node.id)) throw coded('APP_USE_ACTIVE_OBSERVATION_INVALID');
    const seen = new Set([node.id]); let parent = node.parentId;
    while (parent !== null) { if (seen.has(parent)) throw coded('APP_USE_ACTIVE_OBSERVATION_INVALID'); seen.add(parent); parent = nodes.get(parent).parentId; }
  }
  return nodes;
}
function activeObservationDigest(observation) {
  activeSource(observation);
  return hash({ schema: 1, mode: observation.mode, at: observation.at, appIdentityDigest: observation.appIdentityDigest,
    windowIdentityDigest: observation.windowIdentityDigest, windowRole: observation.windowRole,
    imageSha256: observation.imageSha256, observationNonce: observation.observationNonce, width: observation.width, height: observation.height,
    axNodes: observation.axNodes, ocr: { observationNonce: observation.ocr.observationNonce, imageSha256: observation.ocr.imageSha256,
      coordinateSpace: observation.ocr.coordinateSpace, origin: observation.ocr.origin, pixelWidth: observation.ocr.pixelWidth, pixelHeight: observation.ocr.pixelHeight,
      complete: observation.ocr.complete, truncated: observation.ocr.truncated,
      lines: observation.ocr.lines.map(line => ({ text: line.text, confidence: line.confidence, bounds: line.bounds })) } });
}
function descendant(node, containerId, nodes) {
  let current = node;
  while (current && current.parentId !== null) { if (current.parentId === containerId) return true; current = nodes.get(current.parentId); }
  return false;
}
function identifier(proof, observation, nodes) {
  if (!object(proof) || proof.origin !== 'native-ax+same-png-ocr' || proof.complete !== true || proof.normalization !== NORMALIZATION ||
      !HEX.test(proof.identifierDigest) || !Array.isArray(proof.ocrLineIndices) || !proof.ocrLineIndices.length || proof.ocrLineIndices.length > 16 ||
      new Set(proof.ocrLineIndices).size !== proof.ocrLineIndices.length) throw coded('APP_USE_IDENTITY_UNVERIFIED');
  const node = nodes.get(proof.axNodeId); const container = nodes.get(proof.containerNodeId);
  if (!node || !container || !node.complete || !container.complete || !descendant(node, container.id, nodes) ||
      !same(container.bounds, proof.region) || !within(node.bounds, proof.region) || !text(node.text) || node.role !== 'AXStaticText') throw coded('APP_USE_IDENTITY_UNVERIFIED');
  const lines = proof.ocrLineIndices.map(index => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= observation.ocr.lines.length) throw coded('APP_USE_IDENTITY_UNVERIFIED');
    return observation.ocr.lines[index];
  });
  if (lines.some(line => line.confidence < 0.95 || !within(line.bounds, proof.region))) throw coded('APP_USE_IDENTITY_UNVERIFIED');
  const axText = normalizeCommittedText(node.text); const ocrText = normalizeCommittedText(lines.map(line => line.text).join('\n'));
  if (axText !== ocrText || hash(axText) !== proof.identifierDigest) throw coded('APP_USE_IDENTITY_UNVERIFIED');
  return axText;
}
function identity(evidence, binding, observation, now) {
  const nodes = activeSource(observation);
  const appDigest = applicationIdentityDigest(binding.application);
  if (!object(evidence) || evidence.schema !== 1 || evidence.bindingId !== binding.bindingId || evidence.bindingRevision !== binding.revision ||
      binding.status !== 'active' || evidence.appIdentityDigest !== appDigest || observation.appIdentityDigest !== appDigest ||
      evidence.windowIdentityDigest !== observation.windowIdentityDigest || evidence.windowRole !== observation.windowRole ||
      evidence.observationDigest !== activeObservationDigest(observation) || evidence.capturedAt !== observation.at ||
      !finite(now) || !finite(evidence.capturedAt) || evidence.capturedAt > now || !finite(evidence.expiresAt) ||
      evidence.expiresAt <= now || evidence.expiresAt > evidence.capturedAt + 30000 || evidence.conversationProof?.type !== 'private') throw coded('APP_USE_IDENTITY_UNVERIFIED');
  const account = identifier(evidence.accountProof, observation, nodes);
  const conversation = identifier(evidence.conversationProof, observation, nodes);
  const typeNode = nodes.get(evidence.conversationProof.typeAxNodeId);
  if (!typeNode?.complete || typeNode.value !== 'private' ||
      typeNode.id !== evidence.conversationProof.containerNodeId && !descendant(typeNode, evidence.conversationProof.containerNodeId, nodes)) throw coded('APP_USE_IDENTITY_UNVERIFIED');
  const accountLocalKey = hash('account\0' + appDigest + '\0' + account);
  const conversationLocalKey = hash('conversation\0' + accountLocalKey + '\0' + conversation);
  if (evidence.accountLocalKey !== accountLocalKey || evidence.conversationLocalKey !== conversationLocalKey ||
      evidence.accountProof.containerNodeId === evidence.conversationProof.containerNodeId) throw coded('APP_USE_IDENTITY_UNVERIFIED');
  return { nodes, evidence: clone(evidence), review: { account, conversation, windowRole: evidence.windowRole } };
}
const nowValue = options => typeof options.now === 'function' ? options.now() : options.now === undefined ? Date.now() : options.now;
function validateIdentityEvidence(evidence, binding, observation, options = {}) {
  try { const verified = identity(evidence, binding, observation, nowValue(options)); return { valid: true, authority: false, review: verified.review }; }
  catch (error) { return { valid: false, authority: false, code: error.code || 'APP_USE_IDENTITY_UNVERIFIED' }; }
}
function extracted(observation, binding, options, empty) {
  if (typeof options.extract !== 'function') throw coded('APP_USE_TRUSTED_PROFILE_REQUIRED');
  const selected = options.extract(observation, binding);
  if (!object(selected) || selected.schema !== 1 || selected && typeof selected.then === 'function') throw coded('APP_USE_PROFILE_INVALID');
  const checked = identity(selected.evidence, binding, observation, nowValue(options));
  const composer = checked.nodes.get(selected.inputAxNodeId);
  if (!composer || !['AXTextArea', 'AXTextField'].includes(composer.role) || !composer.complete || typeof composer.value !== 'string') throw coded('APP_USE_COMPOSER_UNVERIFIED');
  if (composer.hasMarkedText !== false) throw coded(composer.hasMarkedText === true ? 'APP_USE_IME_COMPOSITION_ACTIVE' : 'APP_USE_IME_STATE_UNKNOWN');
  if (empty && composer.value !== '') throw coded('APP_USE_EXISTING_DRAFT');
  return { ...checked, selected, composerNode: composer, composer: { text: composer.value, ime: 'none', axNodeId: composer.id } };
}
function evaluateTrustedSendContext(observation, binding, options = {}) {
  try { const context = extracted(observation, binding, options, true); return { supported: true, evidence: context.evidence, composer: context.composer }; }
  catch (error) { return { supported: false, code: error.code || 'APP_USE_PROFILE_INVALID' }; }
}
function sameContext(before, after) {
  const keys = ['bindingId', 'bindingRevision', 'appIdentityDigest', 'windowIdentityDigest', 'windowRole', 'accountLocalKey', 'conversationLocalKey'];
  return keys.every(key => before.evidence[key] === after.evidence[key]) && after.evidence.capturedAt >= before.evidence.capturedAt;
}
function verifyTrustedCommittedText(before, after, body, binding, options = {}) {
  try {
    const expected = normalizeCommittedText(body); const first = extracted(before, binding, options, true); const last = extracted(after, binding, options, false);
    if (!sameContext(first, last) || first.composer.axNodeId !== last.composer.axNodeId ||
        !same(first.composerNode.bounds, last.composerNode.bounds) || first.composerNode.role !== last.composerNode.role) throw coded('APP_USE_CONTEXT_DRIFT');
    // Literal insertion must not submit or change the visible message baseline.
    // Compare ordered native refs, ownership, text fingerprints and geometry.
    if (!same(bubbles(first), bubbles(last))) throw coded('APP_USE_VISIBLE_RANGE_CHANGED');
    if (!text(last.composer.text) || normalizeCommittedText(last.composer.text) !== expected) throw coded('APP_USE_COMMITTED_TEXT_MISMATCH');
    return { verified: true, evidence: { beforeObservationDigest: first.evidence.observationDigest, afterObservationDigest: last.evidence.observationDigest,
      bodyDigest: hash(body), bodyNormalization: NORMALIZATION, canonicalBodyDigest: hash(expected) } };
  } catch (error) { return { verified: false, status: 'unknown', code: error.code || 'APP_USE_PROFILE_INVALID' }; }
}
function bubbles(context) {
  const { selected, nodes } = context;
  const container = nodes.get(selected.messagesContainerAxNodeId);
  if (!container || !container.complete || !Array.isArray(selected.bubbleNodes) || selected.bubbleNodes.length !== container.children.length ||
      selected.bubbleNodes.some((record, index) => !object(record) || record.axNodeId !== container.children[index])) throw coded('APP_USE_BUBBLES_UNVERIFIED');
  return selected.bubbleNodes.map((record, order) => {
    const group = nodes.get(record.axNodeId); const content = nodes.get(record.textAxNodeId); const ownership = record.ownership;
    if (!group?.complete || !content?.complete || !within(group.bounds, container.bounds) || !descendant(content, group.id, nodes) ||
        !text(content.text) || !object(ownership) || !['text', 'value'].includes(ownership.attribute) || !text(ownership.equals, 256)) throw coded('APP_USE_BUBBLES_UNVERIFIED');
    const marker = nodes.get(ownership.axNodeId);
    if (!marker?.complete || !descendant(marker, group.id, nodes) || !within(content.bounds, group.bounds) || !within(marker.bounds, group.bounds)) throw coded('APP_USE_BUBBLES_UNVERIFIED');
    return { id: group.id, text: normalizeCommittedText(content.text), own: marker[ownership.attribute] === ownership.equals,
      order, bounds: clone(group.bounds), fingerprint: hash({ text: content.text, marker: marker[ownership.attribute], bounds: group.bounds,
        textId: content.id, textRole: content.role, textBounds: content.bounds, ownershipId: marker.id,
        ownershipRole: marker.role, ownershipBounds: marker.bounds, ownershipAttribute: ownership.attribute, ownershipEquals: ownership.equals }) };
  });
}
function proveTrustedNewBubble(before, after, body, binding, options = {}) {
  try {
    const expected = normalizeCommittedText(body); const first = extracted(before, binding, options, true); const last = extracted(after, binding, options, true);
    if (!sameContext(first, last) || first.evidence.observationDigest === last.evidence.observationDigest ||
        first.selected.messagesContainerAxNodeId !== last.selected.messagesContainerAxNodeId) throw coded('APP_USE_CONTEXT_DRIFT');
    const previous = bubbles(first); const current = bubbles(last);
    if (previous.length > current.length || previous.some((item, index) => item.id !== current[index].id || item.fingerprint !== current[index].fingerprint)) throw coded('APP_USE_VISIBLE_RANGE_CHANGED');
    const oldIds = new Set(previous.map(item => item.id));
    const candidates = current.filter(item => item.own && item.text === expected && !oldIds.has(item.id) && item.order >= previous.length &&
      previous.every(old => !same(old.bounds, item.bounds) && item.bounds.y >= old.bounds.y + old.bounds.height));
    if (candidates.length !== 1) throw coded('APP_USE_NEW_BUBBLE_NOT_UNIQUE');
    return { observed: true, evidence: { unique: true, newBubble: true, beforeObservationDigest: first.evidence.observationDigest,
      afterObservationDigest: last.evidence.observationDigest, targetDigest: hash({ appIdentityDigest: first.evidence.appIdentityDigest,
        windowIdentityDigest: first.evidence.windowIdentityDigest, bindingId: binding.bindingId, revision: binding.revision }),
      conversationDigest: hash({ accountLocalKey: first.evidence.accountLocalKey, conversationLocalKey: first.evidence.conversationLocalKey }) } };
  } catch (error) { return { observed: false, code: error.code || 'APP_USE_PROFILE_INVALID' }; }
}

module.exports = { wechatAdapter, createWeChatAdapter, normalizeCommittedText, applicationIdentityDigest, activeObservationDigest,
  validateIdentityEvidence, evaluateTrustedSendContext, verifyTrustedCommittedText, proveTrustedNewBubble };
