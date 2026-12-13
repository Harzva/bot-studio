'use strict';

const contract = require('../shared/contract');

const DEFAULT_MAX_BUFFER = 500;
const DEFAULT_HEARTBEAT_MS = 15000;

class SseHub {
  constructor(options = {}) {
    this.maxBuffer = Number.isInteger(options.maxBuffer) && options.maxBuffer > 0
      ? options.maxBuffer
      : DEFAULT_MAX_BUFFER;
    this.heartbeatMs = Number.isInteger(options.heartbeatMs) && options.heartbeatMs > 0
      ? options.heartbeatMs
      : DEFAULT_HEARTBEAT_MS;

    this.seq = 0;
    this.totalEvents = 0;
    this.abortedCount = 0;
    this.buffer = [];
    this.subscribers = new Set();
    this.activeRuns = new Map(); // runId -> { controller, meta }
    this.closed = false;

    this.heartbeatTimer = setInterval(() => {
      this._sendHeartbeat();
    }, this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  _formatFrame(frame) {
    return `id: ${frame.seq}\nevent: ${frame.topic}\ndata: ${JSON.stringify(frame)}\n\n`;
  }

  _pushToBuffer(frame) {
    this.buffer.push(frame);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.splice(0, this.buffer.length - this.maxBuffer);
    }
  }

  _sendHeartbeat() {
    if (this.closed || this.subscribers.size === 0) return;
    const frame = contract.createSseFrame({
      seq: this.seq,
      ts: Date.now(),
      topic: contract.SSE_TOPICS.HEARTBEAT,
      runId: null,
      botId: null,
      spaceId: null,
      payload: { ts: Date.now(), activeRuns: this.activeRuns.size },
    });
    const serialized = this._formatFrame(frame);
    for (const sub of [...this.subscribers]) {
      this._writeRaw(sub, serialized);
    }
  }

  _writeRaw(sub, chunk) {
    if (!sub || sub.closed || sub.res.writableEnded || sub.res.destroyed) {
      this.subscribers.delete(sub);
      return false;
    }
    try {
      sub.res.write(chunk);
      return true;
    } catch (_) {
      this._cleanupSubscriber(sub);
      return false;
    }
  }

  _cleanupSubscriber(sub) {
    if (!sub || sub.closed) return;
    sub.closed = true;
    this.subscribers.delete(sub);
    if (typeof sub.onDisconnect === 'function') {
      try { sub.onDisconnect(); } catch (_) {}
    }
  }

  publish(input = {}) {
    if (this.closed) return null;
    this.seq += 1;
    this.totalEvents += 1;
    const frame = contract.createSseFrame({
      seq: this.seq,
      ts: Number.isFinite(input.ts) ? input.ts : Date.now(),
      topic: input.topic || contract.SSE_TOPICS.HEARTBEAT,
      runId: input.runId || null,
      botId: input.botId || null,
      spaceId: input.spaceId || null,
      payload: input.payload !== undefined ? input.payload : null,
    });
    this._pushToBuffer(frame);
    const serialized = this._formatFrame(frame);
    for (const sub of [...this.subscribers]) {
      this._writeRaw(sub, serialized);
    }
    return frame;
  }

  subscribe(req, res, options = {}) {
    if (this.closed) {
      res.statusCode = 503;
      res.end();
      return null;
    }

    const headers = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    res.writeHead(200, headers);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const sub = {
      req,
      res,
      closed: false,
      connectedAt: Date.now(),
      onDisconnect: options.onDisconnect,
    };
    this.subscribers.add(sub);

    const onClose = () => this._cleanupSubscriber(sub);
    req.on('close', onClose);
    res.on('close', onClose);
    res.on('error', onClose);

    // Determine replay cursor from ?sinceSeq= or Last-Event-ID header
    const rawSince = options.sinceSeq ?? req.headers['last-event-id'];
    let sinceSeq = null;
    if (rawSince !== undefined && rawSince !== null && String(rawSince).trim() !== '') {
      const parsed = Number.parseInt(String(rawSince).trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        sinceSeq = parsed;
      }
    }

    // Send hello frame directly to this subscriber (without broadcasting to others)
    const helloFrame = contract.createSseFrame({
      seq: this.seq,
      ts: Date.now(),
      topic: contract.SSE_TOPICS.HELLO,
      runId: null,
      botId: null,
      spaceId: null,
      payload: {
        connectedAt: sub.connectedAt,
        latestSeq: this.seq,
        replayedFrom: sinceSeq,
        ...(options.helloPayload && typeof options.helloPayload === 'object' ? options.helloPayload : {}),
      },
    });
    this._writeRaw(sub, this._formatFrame(helloFrame));

    if (sinceSeq !== null) {
      for (const frame of this.buffer) {
        if (frame.seq > sinceSeq) {
          if (!this._writeRaw(sub, this._formatFrame(frame))) break;
        }
      }
    }

    return sub;
  }

  registerRun(runId, abortController = new AbortController(), meta = {}) {
    if (!runId || typeof runId !== 'string') {
      throw new TypeError('runId must be a non-empty string');
    }
    const existing = this.activeRuns.get(runId);
    if (existing && existing.controller !== abortController) {
      try { existing.controller.abort('superseded'); } catch (_) {}
    }
    const entry = { controller: abortController, meta, startedAt: Date.now() };
    this.activeRuns.set(runId, entry);
    if (abortController.signal) {
      const cleanup = () => {
        const current = this.activeRuns.get(runId);
        if (current && current.controller === abortController) {
          this.activeRuns.delete(runId);
        }
      };
      if (abortController.signal.aborted) {
        cleanup();
      } else {
        abortController.signal.addEventListener('abort', cleanup, { once: true });
      }
    }
    return abortController;
  }

  getRun(runId) {
    return this.activeRuns.get(runId) || null;
  }

  unregisterRun(runId) {
    return this.activeRuns.delete(runId);
  }

  abortRun(runId, reason = 'aborted_by_user') {
    const entry = this.activeRuns.get(runId);
    if (!entry) return false;
    this.activeRuns.delete(runId);
    this.abortedCount += 1;
    try {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason);
      }
    } catch (_) {}
    return true;
  }

  stats() {
    return {
      activeSubscribers: this.subscribers.size,
      activeRuns: this.activeRuns.size,
      abortedCount: this.abortedCount,
      totalEvents: this.totalEvents,
      latestSeq: this.seq,
      bufferSize: this.buffer.length,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeatTimer);
    for (const [runId, entry] of this.activeRuns.entries()) {
      try {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort('server_shutdown');
        }
      } catch (_) {}
      this.activeRuns.delete(runId);
    }
    for (const sub of [...this.subscribers]) {
      sub.closed = true;
      try { sub.res.end(); } catch (_) {}
      this.subscribers.delete(sub);
    }
  }
}

module.exports = { SseHub };
