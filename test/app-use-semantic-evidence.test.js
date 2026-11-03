'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { binding } = (() => ({ binding: { bindingId: 'owned-offline-binding', ownerBotId: 'bot', hostId: 'host', revision: 1, status: 'active',
  application: { bundleId: 'synthetic.controlled.app', executablePath: '/offline/fixture', authorizationId: 'a'.repeat(64), installationDigest: 'b'.repeat(64), persistable: true } } }))();
const { createAppUseSemanticEvidenceQualifier, assertSemanticIntentProofs } = require('../src/app-use-semantic-evidence');
const { evaluateTrustedSendContext, verifyTrustedCommittedText, proveTrustedNewBubble } = require('../src/app-use-wechat');
const raw = require('./fixtures/app-use-raw-semantics.cjs');
const copy = value => structuredClone(value);
const coded = (...codes) => error => codes.includes(error.code);
const node = (e, id) => e.structuredEvidence.nodes.find(item => item.id === id);
function qualify(e = raw.envelope(binding), q = raw.qualifier(binding)) { return q.qualify(e, binding, raw.profile().id); }
function rejectChanged(change, codes) {
  const e = raw.envelope(binding); change(e); raw.restamp(e);
  assert.throws(() => qualify(e), codes ? coded(...codes) : undefined);
}

test('raw protocol facts become a sealed typed selection through the existing pure send checks', () => {
  const q = raw.qualifier(binding), before = qualify(raw.envelope(binding), q);
  assert.equal(before.mode, 'active'); assert.equal(before.inputEligible, true); assert.equal(before.axNodes.find(n => n.id === 'composer').hasMarkedText, false);
  assert.ok(Object.isFrozen(before)); assert.ok(Object.isFrozen(before.axNodes[0]));
  const ready = evaluateTrustedSendContext(before, binding, { now: 1000, extract: q.extract });
  assert.equal(ready.supported, true); assert.equal(ready.evidence.accountProof.axNodeId, 'account');
  assert.throws(() => q.extract(copy(before), binding), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  assert.throws(() => q.extract(before, { ...binding, revision: 2 }), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  const body = '  e\u0301\r\n🙂 Ａ  ';
  const typed = qualify(raw.envelope(binding, { composer: body, at: 1001 }), q);
  assert.equal(verifyTrustedCommittedText(before, typed, body, binding, { now: 1001, extract: q.extract }).verified, true);
  const after = qualify(raw.envelope(binding, { bubbles: [{ id: 'new-own', text: body }], at: 1002 }), q);
  assert.equal(proveTrustedNewBubble(before, after, body, binding, { now: 1002, extract: q.extract }).observed, true);
});

test('default admission is empty and each reviewed source-tuple component is independently required', () => {
  assert.throws(() => qualify(raw.envelope(binding), createAppUseSemanticEvidenceQualifier()), coded('APP_USE_SEMANTIC_PROFILE_UNSUPPORTED'));
  for (const field of ['helperSha256', 'qualifierSha256', 'profileSha256', 'fixtureApplicationDigest']) {
    const tuple = { ...raw.tuple(binding), [field]: '0'.repeat(64) };
    const q = createAppUseSemanticEvidenceQualifier({ profiles: [raw.profile()], reviewedSourceTuples: [tuple] });
    assert.throws(() => qualify(raw.envelope(binding), q), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'), field);
  }
  const profile = raw.profile(), q = raw.qualifier(binding, profile); profile.nodes[0].identifier = 'replacement';
  assert.ok(qualify(raw.envelope(binding), q), 'registry copies/freezes its exact reviewed declaration');
  assert.throws(() => createAppUseSemanticEvidenceQualifier({ profiles: [{ ...raw.profile(), visible: true }] }), coded('APP_USE_SEMANTIC_PROFILE_INVALID'));
});

test('actual foreground/space/unoccluded metadata is mandatory; target AX focus cannot replace it', () => {
  for (const change of [
    e => { e.structuredEvidence.windowEvidence.frontPid++; },
    e => { e.structuredEvidence.windowEvidence.onCurrentSpace = false; },
    e => { e.structuredEvidence.windowEvidence.unoccluded = false; },
    e => { e.structuredEvidence.windowEvidence.currentSpaceId = '0'; },
    e => { delete e.structuredEvidence.windowEvidence; },
    e => { e.scope.nativeProvenance.processBirth.seconds = '101'; },
    e => { e.scope.windowIdentityDigest = '0'.repeat(64); }
  ]) assert.throws(() => { const e = raw.envelope(binding); change(e); return qualify(e); });
  const e = raw.envelope(binding); e.scope.stateEvidence.focusedWindowId = null; raw.restamp(e);
  assert.throws(() => qualify(e), coded('APP_USE_SEMANTIC_WINDOW_UNVERIFIED'), 'keyboard focus is an additional prerequisite, not the foreground source');
});

test('known public marked-range values preserve composition while every missing/ambiguous state stays blocked', () => {
  for (const status of ['unsupported', 'no_value', 'not_implemented', 'read_error', 'malformed']) {
    rejectChanged(e => { node(e, 'composer').attributes.AXTextInputMarkedRange = { status }; }, ['APP_USE_IME_STATE_UNKNOWN']);
  }
  for (const range of [{ location: '-1', length: '0' }, { location: '1', length: '0' },
    { location: '9007199254740993', length: '0' }, { location: '9223372036854775807', length: '1' },
    { location: '00', length: '0' }, { location: '0', length: '-1' }]) {
    rejectChanged(e => { node(e, 'composer').attributes.AXTextInputMarkedRange = { status: 'value', type: 'range', value: range }; });
  }
  rejectChanged(e => { node(e, 'composer').attributes.AXTextInputMarkedRange = { status: 'value', type: 'string', value: '0' }; });
  const q = raw.qualifier(binding), observed = qualify(raw.envelope(binding, { composer: 'n', ime: true }), q);
  assert.equal(observed.axNodes.find(n => n.id === 'composer').hasMarkedText, true);
  assert.equal(evaluateTrustedSendContext(observed, binding, { now: 1000, extract: q.extract }).code, 'APP_USE_IME_COMPOSITION_ACTIVE');
});

test('strict parent-visible membership, geometry and unknown covering sheets never become true proofs', () => {
  for (const change of [
    e => { node(e, 'root').attributes.AXVisibleChildren.value = []; },
    e => { node(e, 'account-region').attributes.AXVisibleChildren = { status: 'unsupported' }; },
    e => { node(e, 'account').attributes.AXPosition.value.x -= 30; },
    e => { node(e, 'composer').attributes.AXSize.value.width = 0; },
    e => { node(e, 'root').attributes.AXSheets = { status: 'unsupported' }; },
    e => { node(e, 'root').attributes.AXSheets.value = ['composer']; },
    e => { node(e, 'composer').attributes.AXFocused = { status: 'unsupported' }; },
    e => { node(e, 'composer').attributes.AXEnabled.value = false; }
  ]) rejectChanged(change);
});

test('a known sibling overlay refuses qualification even with valid visible-child membership and an unoccluded window', () => {
  rejectChanged(e => {
    // Keep this known region within the window and preserve all source/status
    // facts. It now covers the bottom of its account/conversation siblings.
    const messages = node(e, 'messages');
    messages.attributes.AXPosition.value.y -= 30;
    messages.attributes.AXSize.value.height += 30;
  }, ['APP_USE_SEMANTIC_VISIBILITY_UNVERIFIED']);
});

test('truncated/changed structure and undeclared containers cannot be hidden by a smaller profile', () => {
  rejectChanged(e => { e.structuredEvidence.traversal.status = 'incomplete'; e.structuredEvidence.traversal.reasons = ['children_changed']; }, ['APP_USE_SEMANTIC_INCOMPLETE']);
  rejectChanged(e => {
    const extra = copy(node(e, 'account')); extra.id = 'undeclared'; extra.parentId = 'root'; extra.attributes.AXIdentifier.value = 'undeclared';
    e.structuredEvidence.nodes.push(extra); e.structuredEvidence.traversal.nodeCount++;
    node(e, 'root').children.push(extra.id); node(e, 'root').attributes.AXChildren.value.push(extra.id); node(e, 'root').attributes.AXVisibleChildren.value.push(extra.id);
  }, ['APP_USE_SEMANTIC_INCOMPLETE']);
  rejectChanged(e => { node(e, 'account').parentId = 'conversation-region'; });
  rejectChanged(e => { node(e, 'account').attributes.AXIdentifier.value = 'conversation'; });
});

test('unique declared text attribute and same-image OCR are mandatory, without label fallback', () => {
  rejectChanged(e => { node(e, 'account').attributes.AXTitle = copy(node(e, 'account').attributes.AXValue); node(e, 'account').attributes.AXValue = { status: 'no_value' }; });
  rejectChanged(e => { e.observation.ocr.lines[0].confidence = 0.94; }, ['APP_USE_SEMANTIC_OCR_UNVERIFIED']);
  rejectChanged(e => { e.observation.ocr.lines[0].text += ' '; }, ['APP_USE_SEMANTIC_OCR_UNVERIFIED']);
  rejectChanged(e => { e.observation.ocr.imageSha256 = '0'.repeat(64); });
  rejectChanged(e => { e.observation.ocr.complete = false; });
});

test('A/B receipt scope, immutable digest and passive isolation cannot be bypassed by active-looking JSON', () => {
  const e = raw.envelope(binding); e.structuredEvidence.snapshotId = 'other-after';
  assert.throws(() => qualify(e), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  const changed = raw.envelope(binding); changed.structuredEvidence.nodes[0].attributes.AXTitle = { status: 'value', type: 'string', value: 'changed' };
  assert.throws(() => qualify(changed), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  const passive = raw.envelope(binding); Object.assign(passive.observation, { mode: 'passive', inputEligible: false });
  assert.throws(() => qualify(passive), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  const fabricated = { snapshotId: 'fake', mode: 'active', inputEligible: true, axNodes: [] };
  assert.throws(() => qualify({ observation: fabricated }), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
});

test('durable projections compare independently qualified transactions while commit references stay session-scoped', () => {
  const q = raw.qualifier(binding);
  const prepared = qualify(raw.inSession(raw.envelope(binding), 'prepare-child'), q);
  const committed = qualify(raw.inSession(raw.envelope(binding, { at: 1001 }), 'commit-child'), q);
  const typed = qualify(raw.inSession(raw.envelope(binding, { composer: 'exact', at: 1002 }), 'commit-child'), q);
  const first = q.identityProjection(prepared, binding, { now: 1002 });
  assert.deepEqual(first, q.identityProjection(committed, binding, { now: 1002 }));
  assert.doesNotMatch(JSON.stringify(first), /prepare-child|commit-child|axNodeId|containerNodeId|typeAxNodeId|ocrLineIndices|snapshotId|sessionId|appHandle|observationDigest|capturedAt/);
  assert.equal(q.sameCommitReferences(prepared, committed, binding), false);
  assert.equal(q.sameCommitReferences(committed, typed, binding), true);
  const rebuilt = raw.inSession(raw.envelope(binding, { composer: 'exact', at: 1003 }), 'commit-child');
  raw.remapNodeIds(rebuilt, 'new-native-references');
  assert.equal(q.sameCommitReferences(committed, qualify(rebuilt, q), binding), false);
  assert.throws(() => q.identityProjection(copy(prepared), binding, { now: 1002 }), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  assert.throws(() => q.identityProjection(prepared, { ...binding, revision: 2 }, { now: 1002 }), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  assert.throws(() => q.identityProjection(prepared, binding, { now: 6000 }), coded('APP_USE_IDENTITY_UNVERIFIED'));
  const moved = qualify(raw.inSession(raw.envelope(binding, { at: 1001, bounds: { x: 21, y: 40, width: 1000, height: 800 } }), 'commit-child'), q);
  assert.notDeepEqual(first, q.identityProjection(moved, binding, { now: 1002 }));
});

test('new persistent proof schema is exact and bounded; version checks cannot upgrade a legacy proof', () => {
  const q = raw.qualifier(binding), observation = qualify(raw.envelope(binding), q);
  const evidence = q.extract(observation, binding).evidence, projection = q.identityProjection(observation, binding, { now: 1000 });
  const intent = { appIdentityDigest: evidence.appIdentityDigest, accountEvidence: { proof: projection.accountProof },
    conversationEvidence: { proof: projection.conversationProof, windowIdentityDigest: evidence.windowIdentityDigest, windowRole: evidence.windowRole } };
  assert.doesNotThrow(() => assertSemanticIntentProofs(intent));
  assert.ok(Buffer.byteLength(JSON.stringify(intent)) < 64 * 1024);
  for (const change of [
    value => { value.accountEvidence.proof.axNodeId = 'old-runtime-reference'; },
    value => { value.accountEvidence.proof = evidence.accountProof; },
    value => { value.conversationEvidence.proof.typeSelector.value = 'group'; },
    value => { value.accountEvidence.proof.sourceTuple.profileSha256 = '0'.repeat(64); },
    value => { value.accountEvidence.proof.window.scaleX = Infinity; }
  ]) {
    const candidate = copy(intent); change(candidate);
    assert.throws(() => assertSemanticIntentProofs(candidate), coded('APP_USE_SEMANTIC_INTENT_VERSION_UNSUPPORTED'));
  }
});

test('literal insertion selection is sealed, ordered, current and has no body override', () => {
  const q = raw.qualifier(binding), observed = qualify(raw.inSession(raw.envelope(binding), 'literal-child'), q);
  const expected = { snapshotId: observed.snapshotId, composerNodeId: 'literal-child:ax:composer', identityAnchors: [
    { kind: 'account', nodeId: 'literal-child:ax:account', attribute: 'AXValue' },
    { kind: 'conversation', nodeId: 'literal-child:ax:conversation', attribute: 'AXValue' },
    { kind: 'type', nodeId: 'literal-child:ax:conversation-region', attribute: 'AXValue' }
  ] };
  assert.deepEqual(q.literalInsertionSelection(observed, binding, { now: 1000 }), expected);
  const changed = q.literalInsertionSelection(observed, binding, { now: 1000 }); changed.identityAnchors.reverse(); changed.composerNodeId = 'foreign';
  assert.deepEqual(q.literalInsertionSelection(observed, binding, { now: 1000 }), expected);
  for (const fake of [copy(observed), { ...observed, snapshotId: 'other' }]) {
    assert.throws(() => q.literalInsertionSelection(fake, binding, { now: 1000 }), coded('APP_USE_SEMANTIC_SOURCE_UNVERIFIED'));
  }
  assert.throws(() => q.literalInsertionSelection(observed, binding, { now: 6000 }), coded('APP_USE_IDENTITY_UNVERIFIED'));
  for (const literalInsertion of [undefined, 'keyboard', false]) {
    const profile = raw.profile(); if (literalInsertion === undefined) delete profile.literalInsertion; else profile.literalInsertion = literalInsertion;
    assert.throws(() => raw.qualifier(binding, profile), coded('APP_USE_SEMANTIC_PROFILE_INVALID'));
  }
});

test('previous persistent proof version cannot opt into a literal setter via current tuples', () => {
  const q = raw.qualifier(binding), observation = qualify(raw.envelope(binding), q);
  const evidence = q.extract(observation, binding).evidence, projection = q.identityProjection(observation, binding, { now: 1000 });
  const intent = { appIdentityDigest: evidence.appIdentityDigest, accountEvidence: { proof: projection.accountProof },
    conversationEvidence: { proof: projection.conversationProof, windowIdentityDigest: evidence.windowIdentityDigest, windowRole: evidence.windowRole } };
  intent.accountEvidence.proof.kind = 'fixture-local-identity-v1';
  assert.throws(() => assertSemanticIntentProofs(intent), coded('APP_USE_SEMANTIC_INTENT_VERSION_UNSUPPORTED'));
});

test('replacement bubble child refs cannot hide behind unchanged group ID, text and ownership', () => {
  const q = raw.qualifier(binding), bubbles = [{ id: 'prior', text: 'same', own: true }];
  const before = qualify(raw.envelope(binding, { bubbles }), q);
  const changed = raw.envelope(binding, { bubbles, composer: 'exact', at: 1001 });
  const rawNode = changed.structuredEvidence.nodes.find(item => item.attributes.AXIdentifier.value === 'bubble:prior-text');
  const previousId = rawNode.id; rawNode.id = 'new-native-content-ref';
  for (const item of changed.structuredEvidence.nodes) {
    item.children = item.children.map(id => id === previousId ? rawNode.id : id);
    for (const attribute of ['AXChildren', 'AXVisibleChildren', 'AXSheets']) item.attributes[attribute].value = item.attributes[attribute].value.map(id => id === previousId ? rawNode.id : id);
  }
  raw.restamp(changed);
  const typed = qualify(changed, q);
  assert.equal(q.sameCommitReferences(before, typed, binding), true, 'static anchors alone do not include dynamic bubble child refs');
  const checked = verifyTrustedCommittedText(before, typed, 'exact', binding, { now: 1001, extract: q.extract });
  assert.equal(checked.verified, false); assert.equal(checked.code, 'APP_USE_VISIBLE_RANGE_CHANGED');
});
