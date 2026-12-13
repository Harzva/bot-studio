'use strict';

const IDENTITY_KEYS = ['sessionId', 'deviceId', 'botId', 'generation', 'revision', 'turnEpoch', 'captureId', 'cancelSequence'];
const equalIdentity = (left, right) => !!left && !!right && IDENTITY_KEYS.every(key => Object.hasOwn(right, key) && left[key] === right[key]);
function identityFor(value) {
  const id = value?.identity;
  if (!id || !IDENTITY_KEYS.every(key => Object.hasOwn(id, key)) || id.cancelSequence !== value.cancelSequence ||
      !Number.isSafeInteger(value.cancelSequence) || value.cancelSequence < 1 ||
      !['sessionId', 'deviceId', 'botId', 'captureId'].every(key => id[key] === null || typeof id[key] === 'string' && id[key].length > 0) ||
      !(id.generation === null || Number.isSafeInteger(id.generation) && id.generation >= 0) ||
      !['revision', 'turnEpoch'].every(key => Number.isSafeInteger(id[key]) && id[key] >= 0)) return null;
  return Object.freeze(Object.fromEntries(IDENTITY_KEYS.map(key => [key, id[key]])));
}
const unknown = (identity, cancelSequence) => ({ cancelSequence, identity, executor: 'unknown', renderer: 'unknown', hostQueues: 'unknown', devicePlayback: 'unknown' });
const failed = code => ({ ok: false, code });

// A bounded ledger of host-captured cancellation operations. No live Voice
// snapshot, empty map or aggregate ok:true can certify an older operation.
class HardwareCancellationLedger {
  constructor({ timeoutMs = 8000, maxRecords = 128 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxRecords) || maxRecords < 1) throw new Error('INVALID_CANCELLATION_LEDGER_OPTIONS');
    Object.assign(this, { timeoutMs, maxRecords }); this.records = new Map(); this.closed = false;
  }
  capture(value, { pending, queueDrain = value?.queueDrain } = {}) {
    // Dependencies may already have started in the main wrapper. Rejected
    // duplicate/full operations still consume their failures without borrowing
    // those receipts for another record or leaking an unhandled rejection.
    const ignoreDependencies = () => { Promise.resolve(pending).catch(() => {}); Promise.resolve(queueDrain).catch(() => {}); };
    const discard = code => { ignoreDependencies(); return Promise.resolve(failed(code)); };
    const identity = identityFor(value);
    if (this.closed || !identity) return discard('HARDWARE_CANCEL_IDENTITY_REQUIRED');
    const streams = Object.freeze([...new Set(value.streamIds || [])]);
    const tickets = JSON.stringify((value.tickets || []).map(item => [item.ticketId, item.botId]));
    const existing = this.records.get(value.cancelSequence);
    if (existing) {
      ignoreDependencies();
      return equalIdentity(existing.identity, identity) && JSON.stringify(existing.streams) === JSON.stringify(streams) && existing.tickets === tickets && existing.reason === value.reason
        ? existing.settled : Promise.resolve(failed('HARDWARE_CANCEL_SEQUENCE_CONFLICT'));
    }
    // Never silently evict a barrier that an in-flight capture still needs.
    for (const [key, record] of this.records) {
      if (this.records.size < this.maxRecords) break;
      if (record.finished) this.records.delete(key);
    }
    if (this.records.size >= this.maxRecords) return discard('HARDWARE_CANCEL_LEDGER_FULL');
    const snapshot = queueDrain?.snapshot;
    const queueSnapshot = snapshot && Object.freeze({ epoch: snapshot.epoch, ticketsRevoked: snapshot.ticketsRevoked,
      streamIds: Object.freeze([...(snapshot.streamIds || [])]) });
    const record = { identity, streams, tickets, reason: value.reason, proof: unknown(identity, value.cancelSequence), finished: false };
    this.records.set(value.cancelSequence, record);
    record.settled = new Promise(resolve => {
      let result, queueResult, executorDone = false, queueDone = false;
      const finish = (receipt, code) => {
        if (record.finished) return;
        record.finished = true; clearTimeout(record.timer); record.proof = Object.freeze(record.proof);
        resolve(code ? failed(code) : receipt);
      };
      record.finish = finish;
      const maybeFinish = () => {
        if (record.finished || !executorDone || !queueDone) return;
        const confirmed = ['executor', 'renderer', 'hostQueues'].every(key => record.proof[key] === 'confirmed');
        finish(confirmed ? result : failed(result?.ok === false ? result.code : 'HARDWARE_CANCELLATION_UNCONFIRMED'));
      };
      record.timer = setTimeout(() => finish(null, 'HARDWARE_CANCEL_PROOF_TIMEOUT'), this.timeoutMs);
      Promise.resolve(pending).then(receipt => {
        if (record.finished) return;
        result = receipt; executorDone = true;
        const renderer = receipt?.rendererProof;
        if (receipt?.ok === true && equalIdentity(identity, renderer?.identity) &&
            renderer.pendingCleared === true && renderer.ticketsRevoked === true && typeof renderer.requestId === 'string' &&
            Number.isSafeInteger(renderer.rendererGeneration)) record.proof.renderer = 'confirmed';
        const executor = receipt?.executorProof;
        if (executor && equalIdentity(identity, executor.identity) && Array.isArray(executor.streams) &&
            executor.streams.length === streams.length && streams.every(streamId => executor.streams.some(proof =>
              proof.streamId === streamId && proof.confirmed === true && ['desktop-steering', 'controller-execution', 'revoked-preflight', 'stored-completion'].includes(proof.source)))) {
          // Empty obligations require the authoritative invalidation snapshot.
          if (streams.length || queueSnapshot?.ticketsRevoked === true && queueSnapshot.streamIds.length === 0) record.proof.executor = 'confirmed';
        }
        maybeFinish();
      }, () => { executorDone = true; result = failed('HARDWARE_RUN_CANCEL_UNCONFIRMED'); maybeFinish(); });
      Promise.resolve(queueDrain).then(receipt => {
        if (record.finished) return;
        queueResult = receipt; queueDone = true;
        if (queueSnapshot?.ticketsRevoked === true && queueResult?.hostQueues === 'confirmed' && queueResult.ticketsRevoked === true &&
            queueResult.epoch === queueSnapshot.epoch && Array.isArray(queueResult.streamIds) &&
            queueResult.streamIds.length === queueSnapshot.streamIds.length && queueSnapshot.streamIds.every(id => queueResult.streamIds.includes(id))) record.proof.hostQueues = 'confirmed';
        maybeFinish();
      }, () => { queueDone = true; maybeFinish(); });
    });
    return record.settled;
  }
  async read({ cancelSequence, identity } = {}) {
    const record = this.records.get(cancelSequence);
    if (!record || !equalIdentity(record.identity, identity)) return null;
    await record.settled;
    return record.proof;
  }
  close() {
    this.closed = true;
    for (const record of this.records.values()) if (!record.finished) record.finish(null, 'HARDWARE_CANCEL_LEDGER_CLOSED');
  }
}
module.exports = { HardwareCancellationLedger };
