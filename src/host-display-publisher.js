'use strict';

// Display-only adapter. No audio, model, chat-send, filesystem, device discovery,
// keyboard or transport creation. The caller supplies the existing gateway.
const TOOL = 'self.openbot.set_voice_display';
const MAX_NUMBER = 0x7fffffff;
const validBotId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_NUMBER;
const fault = code => Object.assign(new Error(code), { code });

function boundedText(value, maxBytes = 512) {
  if (typeof value !== 'string' || value.length > 8192) throw fault('DISPLAY_TEXT_INVALID');
  if (!Number.isInteger(maxBytes) || maxBytes < 32 || maxBytes > 512) throw fault('DISPLAY_LIMIT_INVALID');
  let bytes = 0;
  for (const char of value) {
    const cp = char.codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff || cp < 32 && cp !== 9 && cp !== 10 || cp === 127) throw fault('DISPLAY_TEXT_ENCODING_INVALID');
    bytes += Buffer.byteLength(char, 'utf8');
  }
  if (bytes <= maxBytes) return { text: value, bytes, truncated: false };
  let text = '', used = 0;
  for (const char of value) {
    const n = Buffer.byteLength(char, 'utf8');
    if (used + n > maxBytes - 3) break;
    text += char; used += n;
  }
  return { text: text + '…', bytes: used + 3, truncated: true };
}

// Shared with the existing gateway's NEW whitelist branch. It validates only
// this display capability, without loosening any existing RPC argument checks.
function validateDisplayArguments(args) {
  const keys = ['bot_id','session_id','generation','sequence','utterance_id','text_state','recognition_state','text','ttl_ms'];
  if (!args || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) || Object.keys(args).length !== keys.length) throw fault('DISPLAY_ARGUMENTS_INVALID');
  const descriptors = Object.getOwnPropertyDescriptors(args);
  if (keys.some(key => !Object.hasOwn(descriptors, key) || !Object.hasOwn(descriptors[key], 'value'))) throw fault('DISPLAY_ARGUMENTS_INVALID');
  if (!validBotId(args.bot_id) || !validId(args.session_id) || !validId(args.utterance_id) || !positive(args.generation) || !positive(args.sequence) || !Number.isInteger(args.ttl_ms) || args.ttl_ms < 1000 || args.ttl_ms > 5000 || args.recognition_state !== 'unknown' || !['clear','input_received'].includes(args.text_state)) throw fault('DISPLAY_ARGUMENTS_INVALID');
  const data = boundedText(args.text);
  if (data.truncated || args.text_state === 'clear' && args.text !== '' || args.text_state === 'input_received' && !args.text.trim()) throw fault('DISPLAY_ARGUMENTS_INVALID');
  return Object.fromEntries(keys.map(key => [key, args[key]]));
}

// Keep one sequencer for the lifetime of ONE gateway/device, including renderer
// reload or explicit publisher rebind. Do not restart it on each composer event.
class SessionSequence {
  constructor() { this.deviceId = null; this.sessionId = null; this.generation = 0; this.value = 0; this.blockedSession = null; }
  block(binding) { this.blockedSession = JSON.stringify([binding.deviceId, binding.sessionId, binding.generation]); }
  isBlocked(binding) { return this.blockedSession === JSON.stringify([binding.deviceId, binding.sessionId, binding.generation]); }
  next(binding) {
    if (this.deviceId && this.deviceId !== binding.deviceId) throw fault('DISPLAY_SEQUENCER_DEVICE_MISMATCH');
    if (!positive(binding.generation) || !validId(binding.sessionId)) throw fault('DISPLAY_SESSION_INVALID');
    if (binding.generation < this.generation || binding.generation === this.generation && this.sessionId && this.sessionId !== binding.sessionId) throw fault('DISPLAY_SESSION_REGRESSED');
    if (binding.generation > this.generation) { this.generation = binding.generation; this.sessionId = binding.sessionId; this.value = 0; }
    this.deviceId = binding.deviceId;
    if (this.value === MAX_NUMBER) throw fault('DISPLAY_SEQUENCE_EXHAUSTED');
    return ++this.value;
  }
}

function decodeAck(result, frame) {
  let value = result;
  if (result?.isError === true) throw fault('DISPLAY_REMOTE_ERROR');
  if (result?.structuredContent) value = result.structuredContent;
  else if (Array.isArray(result?.content)) {
    if (result.content.length !== 1 || result.content[0]?.type !== 'text' || typeof result.content[0].text !== 'string' || result.content[0].text.length > 1024) throw fault('DISPLAY_ACK_INVALID');
    try { value = JSON.parse(result.content[0].text); } catch (_) { throw fault('DISPLAY_ACK_INVALID'); }
  }
  if (!value || value.accepted !== true || value.display_only !== true || value.recognition_state !== 'unknown' || value.generation !== frame.generation || value.sequence !== frame.sequence) throw fault('DISPLAY_ACK_INVALID');
  return true;
}

// Reserve at least 1000ms for the wire TTL after dispatch/clear handshake.
// Configured event lifetime is 2000..5000ms; the wire validator accepts 1000..5000.
class VoiceDisplayPublisher {
  constructor({ gateway, deviceId, primaryBotId, getPrimaryBotId, isEnabled = () => false,
    sequence = new SessionSequence(), maxTextBytes = 512, ttlMs = 5000,
    now = () => performance.now(), onState = () => {} }) {
    if (!gateway || typeof gateway.call !== 'function' || typeof gateway.status !== 'function' || typeof gateway.getToolSchemas !== 'function' || !validId(deviceId) || !validBotId(primaryBotId) || typeof getPrimaryBotId !== 'function' || typeof isEnabled !== 'function' || !Number.isInteger(ttlMs) || ttlMs < 2000 || ttlMs > 5000) throw fault('DISPLAY_CONFIGURATION_INVALID');
    boundedText('', maxTextBytes);
    Object.assign(this, { gateway, deviceId, primaryBotId, getPrimaryBotId, isEnabled, sequence, maxTextBytes, ttlMs, now, onState });
    this.epoch = 0; this.closed = false; this.pending = null; this.running = null;
    this.announced = null; this.blocked = null; this.lastBinding = null; this.sentBinding = null; this.lastCode = 'IDLE';
  }
  binding() {
    const status = this.gateway.status();
    const matches = status?.devices?.filter(d => d.id === this.deviceId) || [];
    const d = matches.length === 1 ? matches[0] : null;
    if (status?.running !== true || d?.connected !== true || d?.ready !== true || !validId(d.sessionId) || !positive(d.generation)) return null;
    if (!this.gateway.getToolSchemas(this.deviceId).some(tool => tool?.name === TOOL)) return null;
    return { deviceId: this.deviceId, sessionId: d.sessionId, generation: d.generation };
  }
  key(binding) { return binding && JSON.stringify([binding.deviceId, binding.sessionId, binding.generation]); }
  notify(code) { this.lastCode = code; try { this.onState(this.snapshot()); } catch (_) {} }
  snapshot() { return { closed: this.closed, botId: this.primaryBotId, pending: !!this.pending, inFlight: !!this.running, code: this.lastCode }; }
  valid(item) {
    if (item.epoch !== this.epoch || this.key(this.binding()) !== this.key(item.binding)) return false;
    if (item.kind === 'clear') return true;
    return !this.closed && this.isEnabled() === true && this.getPrimaryBotId() === this.primaryBotId && this.now() - item.created >= 0 && this.now() - item.created <= this.ttlMs - 1000;
  }
  publish({ botId, text, utteranceId } = {}) {
    if (this.closed || this.isEnabled() !== true || botId !== this.primaryBotId || this.getPrimaryBotId() !== this.primaryBotId || !validId(utteranceId)) return Promise.resolve({ accepted: false, code: 'DISPLAY_SCOPE_DENIED' });
    let data;
    try { data = boundedText(text, this.maxTextBytes); } catch (error) { return Promise.resolve({ accepted: false, code: error.code }); }
    if (!data.text.trim()) return this.clear('empty-input');
    const binding = this.binding();
    if (!binding) return Promise.resolve({ accepted: false, code: 'DISPLAY_UNAVAILABLE' });
    if (this.sequence.isBlocked(binding)) return Promise.resolve({ accepted: false, code: 'DISPLAY_SESSION_BLOCKED' });
    return this.enqueue({ kind: 'input_received', binding, text: data.text, utteranceId, truncated: data.truncated, created: this.now(), epoch: this.epoch });
  }
  clear(reason = 'clear') {
    ++this.epoch;
    const binding = this.binding();
    if (!binding) { this.dropPending('DISPLAY_INVALIDATED'); this.announced = null; return Promise.resolve({ accepted: false, code: 'DISPLAY_UNAVAILABLE' }); }
    if (this.key(binding) !== this.key(this.sentBinding)) { this.dropPending('DISPLAY_INVALIDATED'); return Promise.resolve({ accepted: false, code: 'DISPLAY_IDLE' }); }
    return this.enqueue({ kind: 'clear', binding, text: '', created: this.now(), epoch: this.epoch, reason });
  }
  refresh() {
    const binding = this.binding(), changed = this.lastBinding && this.key(binding) !== this.key(this.lastBinding);
    if (changed) { ++this.epoch; this.dropPending('DISPLAY_SESSION_CHANGED'); this.announced = null; }
    this.lastBinding = binding;
    if (this.getPrimaryBotId() !== this.primaryBotId) return this.clear('primary-changed');
    return Promise.resolve({ accepted: false, code: changed ? 'DISPLAY_SESSION_CHANGED' : 'UNCHANGED' });
  }
  dropPending(code) { if (this.pending) { this.pending.resolve({ accepted: false, code }); this.pending = null; } }
  enqueue(item) {
    return new Promise(resolve => {
      this.dropPending('DISPLAY_SUPERSEDED'); this.pending = { ...item, resolve };
      this.startPump();
    });
  }
  startPump() {
    if (!this.running) this.running = Promise.resolve().then(() => this.pump()).finally(() => {
      this.running = null; this.notify(this.lastCode);
      if (this.pending) this.startPump();
    });
  }
  async send(item, kind) {
    if (!this.valid(item)) throw fault('DISPLAY_STALE');
    const sequence = this.sequence.next(item.binding);
    const frame = { bot_id: this.primaryBotId, session_id: item.binding.sessionId, generation: item.binding.generation,
      sequence, utterance_id: kind === 'clear' ? 'clear-' + sequence : item.utteranceId,
      text_state: kind, recognition_state: 'unknown', text: kind === 'clear' ? '' : item.text,
      ttl_ms: kind === 'clear' ? this.ttlMs : Math.max(1000, Math.floor(this.ttlMs - (this.now() - item.created))) };
    this.sentBinding = item.binding;
    const result = await this.gateway.call(this.deviceId, TOOL, validateDisplayArguments(frame));
    decodeAck(result, frame);
    if (!this.valid(item)) throw fault('DISPLAY_STALE');
    return frame;
  }
  async pump() {
    while (this.pending) {
      const item = this.pending; this.pending = null;
      try {
        if (!this.valid(item)) throw fault('DISPLAY_STALE');
        const key = this.key(item.binding);
        if (item.kind !== 'clear' && this.announced !== key) {
          await this.send(item, 'clear'); this.announced = key;
          if (this.pending) { item.resolve({ accepted: false, code: 'DISPLAY_SUPERSEDED' }); continue; }
        }
        await this.send(item, item.kind); this.announced = key; this.lastBinding = item.binding;
        this.notify('DISPLAY_ACCEPTED'); item.resolve({ accepted: true, displayOnly: true, truncated: !!item.truncated });
      } catch (error) {
        const code = error.code || 'DISPLAY_TRANSPORT_FAILED'; this.notify(code);
        if (code !== 'DISPLAY_STALE') { this.sequence.block(item.binding); this.dropPending('DISPLAY_SESSION_BLOCKED'); }
        item.resolve({ accepted: false, code });
      }
    }
  }
  async drain() { while (this.running || this.pending) { if (!this.running) this.startPump(); await this.running; } }
  async close() {
    if (this.closed) return { closed: true, clearConfirmed: false, deviceDisplay: 'unknown' };
    this.closed = true; const result = await this.clear('closed'); await this.drain();
    return { closed: true, clearConfirmed: result.accepted === true, deviceDisplay: result.accepted === true ? 'clear-accepted' : 'unknown' };
  }
}

module.exports = { TOOL, MAX_NUMBER, validBotId, validId, boundedText, validateDisplayArguments, SessionSequence, decodeAck, VoiceDisplayPublisher };
