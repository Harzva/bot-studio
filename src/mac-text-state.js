'use strict';

// This is an explicit native text contract, never a fallback for changed pixels.
// The helper must enforce the same target and state immediately before input.
const textKeys = new Set(['left', 'right']);
const textRoles = new Set(['AXTextArea', 'AXTextField']);
const own = (value, key) => Object.hasOwn(value, key);
function validString(value, limit = 200000) {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0') &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}
function boundary(value, offset) {
  return offset === 0 || offset === value.length ||
    !(value.charCodeAt(offset - 1) >= 0xd800 && value.charCodeAt(offset - 1) <= 0xdbff &&
      value.charCodeAt(offset) >= 0xdc00 && value.charCodeAt(offset) <= 0xdfff);
}
function supportsSemanticText(capability) {
  return capability?.version === 1 && Array.isArray(capability.keys) &&
    capability.keys.length === 2 && new Set(capability.keys).size === 2 &&
    capability.keys.every(key => textKeys.has(key)) &&
    Array.isArray(capability.modifiers) && capability.modifiers.length === 0;
}
function semanticTextElement(state, index, windowId, windowBounds) {
  if (state?.truncated !== false || state.focusedWindowId !== windowId ||
      !validString(state.tree) || !Array.isArray(state.elements) ||
      !state.elements.length || state.elements.length > 400 || !Number.isSafeInteger(index)) return null;
  const indices = new Set();
  let focused = 0, target;
  for (const element of state.elements) {
    if (!element || typeof element !== 'object' || Array.isArray(element) ||
        !Number.isSafeInteger(element.index) || element.index < 0 || element.index >= 400 ||
        indices.has(element.index) || typeof element.focused !== 'boolean') return null;
    indices.add(element.index);
    if (element.focused) focused++;
    if (element.index === index) target = element;
  }
  if (focused !== 1 || !target || target.focused !== true || target.semanticTextEligible !== true ||
      !textRoles.has(target.role) || !own(target, 'subrole') || target.subrole !== null ||
      !own(target, 'identifier') || target.identifier !== null && !validString(target.identifier, 4096) ||
      !(target.enabled === true && target.enabledAvailability === 'reported' ||
        target.enabled === null && target.enabledAvailability === 'unsupported') ||
      target.valueComplete !== true || target.valueWritable !== true || target.selectionWritable !== true ||
      !validString(target.value) || !validString(target.selectedText) ||
      !Array.isArray(target.selectedRange) || target.selectedRange.length !== 2 ||
      !target.selectedRange.every(Number.isSafeInteger)) return null;
  const [start, length] = target.selectedRange;
  if (start < 0 || length < 0 || start + length > target.value.length ||
      !boundary(target.value, start) || !boundary(target.value, start + length) ||
      target.value.slice(start, start + length) !== target.selectedText) return null;
  const b = target.bounds, w = windowBounds;
  if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite) || b[2] <= 0 || b[3] <= 0 ||
      !w || Math.min(b[0] + b[2], w.x + w.width) <= Math.max(b[0], w.x) ||
      Math.min(b[1] + b[3], w.y + w.height) <= Math.max(b[1], w.y)) return null;
  return target;
}
function semanticTextTargets(state, windowId, windowBounds) {
  return (Array.isArray(state?.elements) ? state.elements : []).flatMap(element => {
    const eligible = semanticTextElement(state, element?.index, windowId, windowBounds);
    return eligible ? [{ elementIndex: eligible.index, role: eligible.role, identifier: eligible.identifier }] : [];
  });
}
function semanticTextKey(chord) {
  return Array.isArray(chord?.modifiers) && chord.modifiers.length === 0 && textKeys.has(chord.key.toLowerCase());
}
function semanticInsertion(text) { return typeof text === 'string' && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text); }
module.exports = { supportsSemanticText, semanticTextElement, semanticTextTargets, semanticTextKey, semanticInsertion };
