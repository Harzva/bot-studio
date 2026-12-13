'use strict';

// Deterministic, structured, bounded first mode for the actual macOS official
// CUA driver (0.38.0). This module performs exactly one approved click on a
// named native AXButton and then re-observes the same target to prove the exact
// expected text. It contains no browser, Node actions, OS shell, arbitrary
// command, model loop, credentials, input text or network access; every OS
// effect goes through the existing trusted `host.invoke` seam.

const CUA_DRIVER_ID = 'official-cua';
const CUA_DRIVER_VERSION = '0.38.0';
const ACTION_KEYS = ['application', 'window', 'button', 'expectedText'];
const EVIDENCE_KEYS = ['version', 'driver', 'driverVersion', 'application', 'window', 'button', 'observedText', 'actionSnapshotId', 'verificationSnapshotId'];
const SNAPSHOT_ID = /^s[0-9a-f]{8}$/;
const HOST_ID = /^[a-f0-9]{32}$/;
const MAX_FIELD = 120;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return !!value && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    !Reflect.ownKeys(value).some(k => typeof k !== 'string');
}

function exactKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

// A field is one control-free line: trimmed, nonempty, no control characters,
// and an exact trimmed length of at most MAX_FIELD.
function boundedField(value, name) {
  if (typeof value !== 'string') throw failure('CUA_ACTION_INVALID', `Cua action field ${name} must be a string`);
  const trimmed = value.trim();
  if (!trimmed.length) throw failure('CUA_ACTION_INVALID', `Cua action field ${name} must be nonempty`);
  if (trimmed.length > MAX_FIELD) throw failure('CUA_ACTION_INVALID', `Cua action field ${name} exceeds ${MAX_FIELD} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw failure('CUA_ACTION_INVALID', `Cua action field ${name} contains control characters`);
  return trimmed;
}

function normalizeCuaAction(action) {
  if (!exactKeys(action, ACTION_KEYS)) throw failure('CUA_ACTION_INVALID', 'Cua action must have exactly application, window, button and expectedText');
  return Object.freeze({
    application: boundedField(action.application, 'application'),
    window: boundedField(action.window, 'window'),
    button: boundedField(action.button, 'button'),
    expectedText: boundedField(action.expectedText, 'expectedText')
  });
}

function normalizeAxElements(raw, snapshotId) {
  if (!Array.isArray(raw)) throw failure('CUA_OBSERVATION_INVALID', 'Official observation axElements must be an array');
  const elements = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!isPlainObject(entry) || !exactKeys(entry, ['elementToken', 'role', 'label', 'value'])) {
      throw failure('CUA_OBSERVATION_INVALID', 'Official axElements entries must have exactly elementToken, role, label and value');
    }
    if (typeof entry.elementToken !== 'string' || !/^s[0-9a-f]{8}:[0-9]+$/.test(entry.elementToken) || !entry.elementToken.startsWith(snapshotId + ':')) {
      throw failure('CUA_OBSERVATION_INVALID', 'Official axElements entry has an invalid elementToken');
    }
    if (seen.has(entry.elementToken)) throw failure('CUA_OBSERVATION_INVALID', 'Official axElements contains a duplicate elementToken');
    seen.add(entry.elementToken);
    if (typeof entry.role !== 'string' || !entry.role.length) throw failure('CUA_OBSERVATION_INVALID', 'Official axElements entry has an invalid role');
    if (typeof entry.label !== 'string' || typeof entry.value !== 'string') throw failure('CUA_OBSERVATION_INVALID', 'Official axElements label and value must be strings');
    elements.push(Object.freeze({ elementToken: entry.elementToken, role: entry.role, label: entry.label, value: entry.value }));
  }
  return Object.freeze(elements);
}

function requireObservation(result, targetId, label) {
  if (!isPlainObject(result) || result.isError === true || result.degraded === true || result.truncated === true)
    throw failure('CUA_OBSERVATION_INVALID', `Official ${label} observation missing`);
  if (result.targetId !== targetId) throw failure('CUA_TARGET_MISMATCH', `Official ${label} observation target mismatch`);
  if (typeof result.observationId !== 'string' || !HOST_ID.test(result.observationId)) throw failure('CUA_OBSERVATION_INVALID', `Official ${label} observationId invalid`);
  if (typeof result.officialSnapshotId !== 'string' || !SNAPSHOT_ID.test(result.officialSnapshotId)) throw failure('CUA_OBSERVATION_INVALID', `Official ${label} snapshot id invalid`);
  const elements = normalizeAxElements(result.axElements, result.officialSnapshotId);
  return { observationId: result.observationId, officialSnapshotId: result.officialSnapshotId, elements, reconciledPreviousUnknown: result.reconciledPreviousUnknown === true };
}

function requireScope(options) {
  if (!isPlainObject(options) || !['botId', 'runId', 'hostId'].every(k => typeof options[k] === 'string' && options[k].length > 0)) {
    throw failure('CUA_SCOPE', 'Bot/run/host authority required');
  }
  if (typeof options.guard !== 'function' || typeof options.approve !== 'function') throw failure('CUA_SCOPE', 'Guard and approval callbacks required');
  return options;
}

// Unknown-outcome propagation: once the click entered the host it may have been
// dispatched, so the completion status is 'unknown' and the real upstream error
// code is preserved. A failure proven not dispatched keeps its own code.
function clickFailure(error, result) {
  const dispatched = result ? result.actionApplied === true : error?.actionApplied === true;
  const code = (result && typeof result.code === 'string' && result.code) || (error && typeof error.code === 'string' && error.code) || 'CUA_CLICK_FAILED';
  const message = (result && typeof result.error === 'string' && result.error) || error?.message || 'Official Cua click outcome could not be proven';
  const wrapped = failure(code, message);
  if (dispatched) wrapped.completionStatus = 'unknown';
  return wrapped;
}

async function runCuaAction({ host, action, options, assertTarget } = {}) {
  if (!host || typeof host.invoke !== 'function') throw failure('CUA_HOST_REQUIRED', 'Trusted Cua host with invoke required');
  const a = normalizeCuaAction(action);
  requireScope(options);
  if (typeof assertTarget !== 'function') throw failure('CUA_ASSERT_TARGET_REQUIRED', 'Target allowlist assertion required');
  // Root workstation allowlist runs before any discovery.
  await assertTarget(a);

  const list = await host.invoke({ operation: 'list', query: a.application }, options);
  if (!isPlainObject(list) || list.truncated === true || !Array.isArray(list.targets)) throw failure('CUA_RESULT', 'Official window list missing');
  const matches = list.targets.filter(t => isPlainObject(t) && t.application === a.application && t.window === a.window);
  if (matches.length === 0) throw failure('CUA_TARGET_MISSING', 'Exactly one matching application window is required; none matched');
  if (matches.length > 1) throw failure('CUA_TARGET_AMBIGUOUS', 'Exactly one matching application window is required; multiple matched');
  const target = matches[0];
  if (typeof target.targetId !== 'string' || !HOST_ID.test(target.targetId)) throw failure('CUA_RESULT', 'Official target id invalid');

  const initial = requireObservation(await host.invoke({ operation: 'observe', targetId: target.targetId }, options), target.targetId, 'initial');
  const buttons = initial.elements.filter(e => e.role === 'AXButton' && e.label === a.button);
  if (buttons.length === 0) throw failure('CUA_BUTTON_MISSING', 'The named AXButton was not found in the initial observation');
  if (buttons.length > 1) throw failure('CUA_BUTTON_DUPLICATE', 'The named AXButton is not unique in the initial observation');
  const button = buttons[0];
  if (initial.elements.some(e => e.label === a.expectedText || e.value === a.expectedText)) {
    throw failure('CUA_EXPECTED_PRESENT', 'The expected text is already present before the click');
  }

  // No retries: exactly one click invocation for this turn.
  let clickResult;
  try {
    clickResult = await host.invoke({ operation: 'click', targetId: target.targetId, observationId: initial.observationId, elementToken: button.elementToken }, options);
  } catch (error) {
    throw clickFailure(error, null);
  }
  try {
    if (!isPlainObject(clickResult) || clickResult.targetId !== target.targetId) throw failure('CUA_TARGET_MISMATCH', 'Official click target mismatch');
    if (clickResult.isError === true || clickResult.ok === false || clickResult.actionApplied !== true || clickResult.requiresObservation !== true) {
      // resultStatus is intentionally 'unknown' upstream until re-observed; it is
      // a valid in-flight acknowledgement, not a failure by itself.
      throw clickFailure(null, clickResult);
    }

    const verify = requireObservation(await host.invoke({ operation: 'observe', targetId: target.targetId }, options), target.targetId, 'verification');
    if (verify.officialSnapshotId === initial.officialSnapshotId) throw failure('CUA_SNAPSHOT_REUSED', 'Verification must be a distinct official snapshot');
    if (verify.observationId === initial.observationId) throw failure('CUA_OBSERVATION_REUSED', 'Verification must be a distinct official observation');
    if (verify.reconciledPreviousUnknown !== true) throw failure('CUA_UNRECONCILED', 'The prior click observation was not reconciled by the verification observation');
    if (!verify.elements.some(e => e.role !== 'AXButton' && (e.label === a.expectedText || e.value === a.expectedText))) {
      const error = failure('CUA_VERIFY_FAILED', 'The expected text was not observed on a non-button element after the click');
      throw error;
    }

    return normalizeCuaEvidence(Object.freeze({
      version: 1, driver: CUA_DRIVER_ID, driverVersion: CUA_DRIVER_VERSION,
      application: a.application, window: a.window, button: a.button, observedText: a.expectedText,
      actionSnapshotId: initial.officialSnapshotId, verificationSnapshotId: verify.officialSnapshotId
    }), a);
  } catch (error) {
    if (clickResult?.actionApplied === true || !isPlainObject(clickResult)) error.completionStatus = 'unknown';
    throw error;
  }
}

function normalizeCuaEvidence(evidence, action) {
  if (!exactKeys(evidence, EVIDENCE_KEYS)) throw failure('CUA_EVIDENCE_INVALID', 'Cua evidence must have exactly the fixed evidence keys');
  if (evidence.version !== 1 || evidence.driver !== CUA_DRIVER_ID || evidence.driverVersion !== CUA_DRIVER_VERSION) {
    throw failure('CUA_EVIDENCE_INVALID', 'Cua evidence identity must be version 1 of the official-cua 0.38.0 driver');
  }
  const normalized = {
    version: 1, driver: CUA_DRIVER_ID, driverVersion: CUA_DRIVER_VERSION,
    application: boundedField(evidence.application, 'application'),
    window: boundedField(evidence.window, 'window'),
    button: boundedField(evidence.button, 'button'),
    observedText: boundedField(evidence.observedText, 'observedText')
  };
  for (const key of ['actionSnapshotId', 'verificationSnapshotId']) {
    if (typeof evidence[key] !== 'string' || !SNAPSHOT_ID.test(evidence[key])) throw failure('CUA_EVIDENCE_INVALID', `Cua evidence ${key} is not a valid official snapshot id`);
    normalized[key] = evidence[key];
  }
  if (normalized.actionSnapshotId === normalized.verificationSnapshotId) throw failure('CUA_EVIDENCE_INVALID', 'Cua evidence action and verification snapshots must be distinct');
  if (action !== undefined) {
    const a = normalizeCuaAction(action);
    for (const [key, value] of [['application', a.application], ['window', a.window], ['button', a.button], ['observedText', a.expectedText]]) {
      if (normalized[key] !== value) throw failure('CUA_EVIDENCE_MISMATCH', `Cua evidence ${key} does not match the action`);
    }
  }
  return Object.freeze(normalized);
}

module.exports = { CUA_DRIVER_ID, CUA_DRIVER_VERSION, normalizeCuaAction, runCuaAction, normalizeCuaEvidence };
