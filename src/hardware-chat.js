'use strict';
const { randomUUID } = require('node:crypto');

// Tickets keep speech on the ordinary saved-message/provider path. A run owns
// one serial speech queue; invalidation revokes both pending and playing chunks.
class HardwareChat {
  constructor({ getTarget, send, onReply, now = Date.now, maxSentenceChars = 100 }) {
    Object.assign(this, { getTarget, send, onReply, now });
    // Preserve HardwareVoice's existing 1,200-character speech budget per turn.
    this.maxSentenceChars = Math.min(200, Math.max(20, maxSentenceChars));
    this.epoch = 0; this.tickets = new Map(); this.runs = new Map(); this.speechRuns = new Set(); this.revokedRuns = new Map();
  }
  invalidate() {
    // Manual llm:abort detaches a run before stopDesktopStream can finish.
    // Keep its exact executor obligation independently of the speech consumer.
    const obligations = [...new Set([...this.runs.values(), ...[...this.revokedRuns.values()].filter(run => run.executionProof?.confirmed !== true), ...this.speechRuns])];
    const streamIds = obligations.map(run => run.streamId);
    // Admission consumes a ticket, but delayed renderer delivery of that same
    // host-issued ticket must remain fenced after its run is cancelled too.
    const tickets = [...new Map([...this.tickets.values(), ...obligations].map(ticket =>
      [ticket.id, { ticketId: ticket.id, botId: ticket.botId }])).values()];
    this.epoch++;
    // Capture references before detaching the producer epoch. An AbortSignal
    // and empty public maps do not prove an in-flight onReply has returned.
    const draining = [...this.speechRuns];
    for (const run of obligations) this.revoke(run);
    this.tickets.clear(); this.runs.clear();
    const snapshot = Object.freeze({ epoch: this.epoch, streamIds: Object.freeze([...streamIds]), ticketsRevoked: true });
    const queueDrain = Promise.all(draining.map(run => this.waitForRun(run))).then(() =>
      Object.freeze({ hostQueues: 'confirmed', epoch: snapshot.epoch, streamIds: snapshot.streamIds, ticketsRevoked: true }));
    Object.defineProperty(queueDrain, 'snapshot', { value: snapshot });
    // Preserve the existing public revocation payload; this is a trusted host
    // handle, never serialized into a renderer message.
    return Object.defineProperty({ streamIds, tickets }, 'queueDrain', { value: queueDrain });
  }
  issue({ deviceId, sessionId, generation, revision, turnEpoch, text }) {
    const target = this.getTarget();
    text = String(text || '').trim().slice(0, 8000);
    if (!target?.id || !text) return null;
    for (const [id, item] of this.tickets) if (item.expiresAt < this.now()) this.tickets.delete(id);
    // The renderer has one active turn per Bot. A new PTT press explicitly
    // invalidates that turn before issuing another ticket.
    this.pruneRevoked();
    if (this.tickets.size || this.runs.size || this.revokedRuns.size >= 128) return null;
    const ticket = { id: randomUUID(), deviceId, sessionId, generation, revision, turnEpoch, botId: target.id,
      text, epoch: this.epoch, expiresAt: this.now() + 15000 };
    this.tickets.set(ticket.id, ticket);
    if (this.send('hardware:utterance', { ticketId: ticket.id, botId: ticket.botId, text }) === false) {
      this.tickets.delete(ticket.id); return null;
    }
    return ticket.id;
  }
  admit(request, source) {
    if (!request.hardwareTicketId) return;
    const ticket = this.tickets.get(request.hardwareTicketId);
    this.tickets.delete(request.hardwareTicketId);
    if (!ticket || ticket.epoch !== this.epoch || ticket.expiresAt < this.now() ||
        this.getTarget()?.id !== ticket.botId || request.botId !== ticket.botId ||
        source.text !== ticket.text || source.id !== request.sourceMessageId) {
      throw Object.assign(new Error('硬件语音已过期或伙伴已切换，请重新说话'), { code: 'HARDWARE_TICKET_STALE' });
    }
    if (this.runs.size) throw Object.assign(new Error('上一轮对话尚未停止'), { code: 'HARDWARE_CHAT_BUSY' });
    if (this.revokedRuns.has(request.streamId)) throw Object.assign(new Error('对话标识已被撤销，请重新发送'), { code: 'HARDWARE_STREAM_REUSED' });
    const run = { ...ticket, streamId: request.streamId, raw: '', queuedChars: 0, chunks: [], cancelled: false, finished: false, executionStarted: false, controller: new AbortController() };
    this.runs.set(request.streamId, run); this.speechRuns.add(run);
  }
  current(run) { return !run.cancelled && run.epoch === this.epoch && this.getTarget()?.id === run.botId; }
  delta(streamId, payload) {
    const run = this.runs.get(streamId);
    if (!run || run.finished || !this.current(run)) return false;
    const text = typeof payload === 'string' ? payload : typeof payload?.delta === 'string' ? payload.delta : payload?.text;
    if (typeof text !== 'string' || !text) return false;
    if (payload?.cumulative === true) {
      if (!text.startsWith(run.raw)) return false;
      run.raw = text.slice(0, 1200);
    } else run.raw = (run.raw + text).slice(0, 1200);
    this.flush(run, false); return true;
  }
  flush(run, final) {
    let remainder = run.raw.slice(run.queuedChars);
    while (remainder.length) {
      const boundary = /[。！？!?；;\n]|\.(?=\s|$)/u.exec(remainder);
      let length = boundary && boundary.index < this.maxSentenceChars ? boundary.index + 1 :
        remainder.length >= this.maxSentenceChars ? this.maxSentenceChars : final ? remainder.length : 0;
      if (!length) break;
      // Avoid bisecting a surrogate pair at the maximum-length boundary.
      if (length < remainder.length && /[\uD800-\uDBFF]/.test(remainder[length - 1])) length--;
      const text = remainder.slice(0, length).trim(); run.queuedChars += length;
      remainder = remainder.slice(length);
      if (/[\p{L}\p{N}]/u.test(text)) run.chunks.push(text);
    }
    if (!run.draining && run.chunks.length && this.current(run)) {
      // drain() invokes the first onReply synchronously, preserving complete's
      // old contract while awaiting every asynchronous playback before the next.
      let resolve;
      // Publish the consumer handle before onReply can synchronously emit a
      // target/lifecycle invalidation. Reentrant cancellation must await it too.
      run.draining = new Promise(yes => { resolve = yes; });
      this.drain(run).then(resolve, resolve);
    }
    return run.draining;
  }
  async drain(run) {
    try {
      while (run.chunks.length && this.current(run)) {
        const text = run.chunks.shift();
        const { deviceId, sessionId, generation, revision, turnEpoch, botId, streamId } = run;
        const result = await this.onReply({ deviceId, sessionId, generation, revision, turnEpoch, botId, streamId, text, signal: run.controller.signal });
        if (result?.ok === false) { run.cancelled = true; run.controller.abort(); run.chunks.length = 0; }
      }
    } catch (_) { run.cancelled = true; run.controller.abort(); run.chunks.length = 0; }
    finally {
      run.draining = null;
      if (run.finished || run.cancelled) this.speechRuns.delete(run);
    }
  }
  runFor(streamId) { return this.runs.get(streamId) || this.revokedRuns.get(streamId); }
  markExecution(streamId) { const run = this.runs.get(streamId); if (run) run.executionStarted = true; }
  noteExecution(streamId, proof) { const run = this.runFor(streamId); if (run) run.executionProof = Object.freeze({ ...proof }); }
  revoke(run) {
    run.cancelled = true; run.controller.abort(); run.chunks.length = 0;
    this.revokedRuns.set(run.streamId, run);
    if (!run.draining) this.speechRuns.delete(run);
    this.pruneRevoked();
  }
  pruneRevoked() {
    // Retain both kinds of in-flight work. No-consumer is not executor proof.
    for (const [id, old] of this.revokedRuns) {
      if (this.revokedRuns.size < 128) break;
      if (!old.draining && old.executionProof?.confirmed === true) this.revokedRuns.delete(id);
    }
  }
  waitForRun(run) {
    return Promise.resolve(run?.draining).then(() => {
      // The invalidated epoch and current() checks prohibit stale producers
      // from publishing any further chunk after this consumer returns.
      if (run) this.speechRuns.delete(run);
    });
  }
  complete(streamId, payload, succeeded) {
    const run = this.runFor(streamId);
    if (!run) return;
    if (run.finished) return run.completion || this.waitForRun(run);
    run.finished = true;
    if (!succeeded || !this.current(run)) {
      this.revoke(run); this.runs.delete(streamId);
      run.completion = this.waitForRun(run);
      return run.completion;
    }
    const finalText = String(payload?.text || payload?.message?.text || '').trim().slice(0, 1200);
    if (!run.raw || finalText.startsWith(run.raw)) run.raw = finalText;
    // A provider may rewrite its final text. Already queued/spoken text must
    // never be replayed; keep the observed delta suffix in that rare case.
    this.flush(run, true);
    run.completion = this.waitForRun(run).finally(() => {
      if (this.runs.get(streamId) === run) this.runs.delete(streamId);
    });
    return run.completion;
  }
  cancel(streamId) {
    const run = this.runFor(streamId);
    if (run) this.revoke(run);
    this.runs.delete(streamId);
    return this.waitForRun(run);
  }
}
module.exports = { HardwareChat };
