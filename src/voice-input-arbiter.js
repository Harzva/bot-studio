'use strict';

const { validBotId } = require('./persistence');

const fail = code => Object.assign(new Error(code), { code });
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);

// In-process host-domain exclusion. There is deliberately no timeout, force
// release, or lookup by ownerId: only the original opaque handle can discharge
// a reservation. host-drained is NOT evidence of physical speaker silence.
class VoiceInputArbiter {
  #records = new Map();
  #bots = new Map();
  #endpoints = new Map();
  constructor({ maxRecords = 100 } = {}) {
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 100) throw fail('VOICE_INPUT_LIMIT_INVALID');
    Object.defineProperty(this, 'maxRecords', { value: maxRecords, enumerable: true });
  }
  reserve({ botId, endpointId, ownerId } = {}) {
    if (!validBotId(botId) || ![endpointId, ownerId].every(validId)) throw fail('VOICE_INPUT_SCOPE_INVALID');
    if (this.#bots.has(botId) || this.#endpoints.has(endpointId)) throw fail('VOICE_INPUT_BUSY');
    if (this.#records.size >= this.maxRecords) throw fail('VOICE_INPUT_LIMIT');
    const handle = Object.freeze(Object.create(null));
    const row = { botId, endpointId, ownerId, state: 'held', code: null };
    this.#records.set(handle, row); this.#bots.set(botId, handle); this.#endpoints.set(endpointId, handle);
    return handle;
  }
  markBlocked(handle, code = 'VOICE_INPUT_CLEANUP_UNCONFIRMED') {
    const row = this.#records.get(handle);
    if (!row) throw fail('VOICE_INPUT_NOT_OWNED');
    row.state = 'blocked'; row.code = /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'VOICE_INPUT_CLEANUP_UNCONFIRMED';
    return this.snapshot();
  }
  release(handle, proof) {
    const row = this.#records.get(handle);
    if (!row) throw fail('VOICE_INPUT_NOT_OWNED');
    if (proof?.executor !== 'confirmed' || proof?.hostQueues !== 'confirmed' || !['host-drained', 'playback-ended'].includes(proof?.endpoint)) {
      this.markBlocked(handle); throw fail('VOICE_INPUT_CLEANUP_UNCONFIRMED');
    }
    this.#records.delete(handle); this.#bots.delete(row.botId); this.#endpoints.delete(row.endpointId);
    return Object.freeze({ released: true, domain: 'host', devicePlayback: 'unknown', endpointReport: proof.endpoint });
  }
  snapshot() {
    return Object.freeze({ domain: 'host', devicePlayback: 'unknown', count: this.#records.size,
      reservations: Object.freeze([...this.#records.values()].map(({ botId, endpointId, state, code }) => Object.freeze({ botId, endpointId, state, code }))) });
  }
}

module.exports = { VoiceInputArbiter };
