'use strict';

// An exact recurrence fence, not semantic forgetting or secure erasure. Salt
// separates Bots; a salt stored with low-entropy digests does not prevent an
// offline dictionary attack. No deleted plaintext is retained by this module.
// Units are complete native record text plus JSON string VALUES (not keys),
// except the label of a strict {key:string,value:any,version?:finite-number}
// association. Only that exact shape treats key/version as metadata and visits
// value recursively; extra fields, invalid version or missing value do not.
// A sensitive value stored as an association's label is therefore not protected
// separately from the complete record. This is a bounded data-format contract,
// not inference about the label's meaning. Existing digests are never migrated.
// after Unicode lowercase and whitespace collapsing. Units shorter than four
// Unicode characters, substrings of opaque prose, paraphrases, encodings and
// steganography are outside this guard. Existing empty tombstones have no
// recoverable units. New authorized memories do not silently erase old fences.
// All durable state stays in _personal.outputGuard in the same bots.json
// transaction as the tombstone. The public memory reader exposes none of it.
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const TEXT = '该值已遗忘，不可用。';
const UNAVAILABLE_TEXT = '记忆输出保护暂不可用，未显示本次答复。';
const LIMITS = Object.freeze({ minimumCharacters: 4, unitLength: 16000, unitsPerRecord: 64,
  units: 4096, records: 1000, jsonNodes: 2048, jsonDepth: 32, outputLength: 65536,
  scanWindows: 131072, scanCharacters: 4 * 1024 * 1024 });
const copy = value => JSON.parse(JSON.stringify(value));
function invalid() { throw Object.assign(new Error('Memory output protection is unavailable.'), { code: 'MEMORY_OUTPUT_GUARD_UNAVAILABLE' }); }
function object(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).some(key =>
    typeof key !== 'string' || !keys.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) invalid();
}
function array(value, max) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
    Reflect.ownKeys(value).length !== value.length + 1) invalid();
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(Object.getOwnPropertyDescriptor(value, String(i)) || {}, 'value')) invalid();
}
function normalize(text) { return text.toLowerCase().replace(/\s+/gu, ' ').trim(); }
function hash(salt, botId, text) {
  return crypto.createHmac('sha256', Buffer.from(salt, 'hex')).update('openbot.memory-output/1\0' + botId + '\0')
    .update(text, 'utf16le').digest('hex');
}
function validateOutputFences(value, records, botId) {
  if (value === undefined) return undefined; // Historical tombstones cannot be retroactively reconstructed.
  object(value, ['schema', 'botId', 'salt', 'fences']);
  if (value.schema !== 1 || value.botId !== botId || !validBotId(botId) || typeof value.salt !== 'string' || !/^[a-f0-9]{64}$/.test(value.salt)) invalid();
  array(value.fences, LIMITS.records);
  const byId = new Map(records.map(record => [record.id, record])), seen = new Set(); let count = 0;
  for (const fence of value.fences) {
    object(fence, ['recordId', 'version', 'overflow', 'units']);
    const record = byId.get(fence.recordId);
    if (!record || !record.deleted || record.ownerBotId !== botId || fence.version !== record.version ||
      seen.has(fence.recordId) || typeof fence.overflow !== 'boolean') invalid();
    seen.add(fence.recordId); array(fence.units, LIMITS.unitsPerRecord);
    if (fence.overflow && fence.units.length) invalid();
    const units = new Set();
    for (const unit of fence.units) {
      object(unit, ['length', 'digest']);
      if (!Number.isSafeInteger(unit.length) || unit.length < LIMITS.minimumCharacters || unit.length > LIMITS.unitLength ||
        typeof unit.digest !== 'string' || !/^[a-f0-9]{64}$/.test(unit.digest)) invalid();
      const key = unit.length + ':' + unit.digest;
      if (units.has(key)) invalid(); units.add(key);
    }
    count += fence.units.length;
    if (count > LIMITS.units) invalid();
  }
  return copy(value);
}
function fingerprintUnits(text, salt, botId) {
  const units = new Set(); let overflow = false, nodes = 0;
  function add(raw) {
    const unit = normalize(raw);
    if (Array.from(unit).length < LIMITS.minimumCharacters) return;
    if (unit.length > LIMITS.unitLength || units.size >= LIMITS.unitsPerRecord && !units.has(unit)) { overflow = true; return; }
    units.add(unit);
  }
  add(text);
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { /* Opaque text has only its complete-text fingerprint. */ }
  function visit(value, depth) {
    if (++nodes > LIMITS.jsonNodes || depth > LIMITS.jsonDepth) { overflow = true; return; }
    if (typeof value === 'string') add(value);
    else if (value && typeof value === 'object') {
      const association = !Array.isArray(value) && Object.hasOwn(value, 'key') && Object.hasOwn(value, 'value') &&
        typeof value.key === 'string' && Object.keys(value).every(key => ['key', 'value', 'version'].includes(key)) &&
        (!Object.hasOwn(value, 'version') || typeof value.version === 'number' && Number.isFinite(value.version));
      if (association) visit(value.value, depth + 1);
      else for (const child of Object.values(value)) {
        if (overflow) break;
        visit(child, depth + 1);
      }
    }
  }
  if (parsed !== undefined) visit(parsed, 0);
  return { overflow, units: overflow ? [] : [...units].map(unit => ({ length: unit.length, digest: hash(salt, botId, unit) })) };
}
function addDeletionFences(before, after, botId) {
  const old = new Map(before.state.records.map(record => [record.id, record]));
  const deleted = after.state.records.filter(record => record.deleted && old.has(record.id) && !old.get(record.id).deleted);
  if (!deleted.length) return;
  const guard = after.outputGuard || { schema: 1, botId, salt: crypto.randomBytes(32).toString('hex'), fences: [] };
  let count = guard.fences.reduce((n, fence) => n + fence.units.length, 0);
  for (const record of deleted) {
    const result = fingerprintUnits(old.get(record.id).text, guard.salt, botId);
    if (count + result.units.length > LIMITS.units) { result.overflow = true; result.units = []; }
    count += result.units.length;
    guard.fences.push({ recordId: record.id, version: record.version, ...result });
  }
  after.outputGuard = validateOutputFences(guard, after.state.records, botId);
}
function blocked(reason) {
  return { text: reason === 'MEMORY_OUTPUT_MATCH' ? TEXT : UNAVAILABLE_TEXT, blocked: true, enabled: true, reason };
}
function guardMemoryOutput(data, botId, text) {
  if (typeof text !== 'string') invalid();
  const enabled = data.state.records.some(record => record.deleted);
  if (!enabled) return { text, blocked: false, enabled: false };
  const guard = validateOutputFences(data.outputGuard, data.state.records, botId);
  if (!text) return { text: '', blocked: false, enabled: true };
  if (text.length > LIMITS.outputLength) return blocked('MEMORY_OUTPUT_SCAN_LIMIT');
  if (guard?.fences.some(fence => fence.overflow)) return blocked('MEMORY_OUTPUT_FENCE_CAPACITY');
  const normalized = normalize(text);
  if (normalized.length > LIMITS.outputLength) return blocked('MEMORY_OUTPUT_SCAN_LIMIT');
  const byLength = new Map();
  for (const fence of guard?.fences || []) for (const unit of fence.units) {
    if (!byLength.has(unit.length)) byLength.set(unit.length, new Set());
    byLength.get(unit.length).add(unit.digest);
  }
  let windows = 0, characters = 0;
  for (const length of byLength.keys()) {
    const count = Math.max(0, normalized.length - length + 1);
    windows += count; characters += count * length;
  }
  if (windows > LIMITS.scanWindows || characters > LIMITS.scanCharacters) return blocked('MEMORY_OUTPUT_SCAN_LIMIT');
  const useDedup = (() => {
    try { return require('./algorithm-lab').isAlgorithmSwitchEnabled('ahoCorasickMatch'); }
    catch (_) { return false; }
  })();
  if (useDedup) {
    for (const [length, digests] of byLength) {
      const seenSlices = new Set();
      for (let i = 0; i + length <= normalized.length; i++) {
        const slice = normalized.slice(i, i + length);
        if (seenSlices.has(slice)) continue;
        seenSlices.add(slice);
        if (digests.has(hash(guard.salt, botId, slice))) return blocked('MEMORY_OUTPUT_MATCH');
      }
    }
  } else {
    for (const [length, digests] of byLength) for (let i = 0; i + length <= normalized.length; i++) {
      if (digests.has(hash(guard.salt, botId, normalized.slice(i, i + length)))) return blocked('MEMORY_OUTPUT_MATCH');
    }
  }
  return { text, blocked: false, enabled: true, ...(!guard ? { reason: 'HISTORICAL_TOMBSTONE_NO_FINGERPRINT' } : {}) };
}
module.exports = { addDeletionFences, validateOutputFences, guardMemoryOutput, blocked, TEXT, UNAVAILABLE_TEXT, LIMITS };
