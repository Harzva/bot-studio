import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import persistence from '../../src/persistence.js';

const { writeJson } = persistence;
export const fingerprint = (...parts) => crypto.createHash('sha256').update(parts.join('\0')).digest('hex');
export const coded = code => Object.assign(new Error(code), { code });

/** Private, single-writer receipts. Corrupt journals fail closed rather than losing deduplication. */
export class DeliveryStore {
  constructor({ dir, namespace }) {
    this.dir = dir;
    this.namespace = namespace;
    this.file = path.join(dir, 'deliveries.json');
    this.lock = path.join(dir, 'channel.lock');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.nonce = crypto.randomUUID();
    this._acquire();
    try {
      this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) :
        { version: 1, namespace, cursor: '', pausedCode: '', receipts: {} };
      if (this.data.version !== 1 || this.data.namespace !== namespace || !this.data.receipts ||
          typeof this.data.receipts !== 'object' || Array.isArray(this.data.receipts)) throw coded('CHANNEL_STORE_INVALID');
      for (const rec of Object.values(this.data.receipts)) {
        if (!rec || typeof rec !== 'object' || typeof rec.status !== 'string') throw coded('CHANNEL_STORE_INVALID');
        if (rec.status === 'sending') { rec.status = 'unknown'; rec.errorCode = 'DELIVERY_INTERRUPTED'; }
      }
      this.persist();
    } catch (error) { this.close(); throw coded(error.code || 'CHANNEL_STORE_INVALID'); }
  }

  _acquire() {
    // Serialize stale-PID repair too: two recovering processes must not both own the journal.
    const guard = this.lock + '.recovering';
    let guardFd;
    try { guardFd = fs.openSync(guard, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw coded('CHANNEL_LOCK_RECOVERY_REQUIRED'); throw error; }
    try {
      fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, host: os.hostname() }));
      fs.fsyncSync(guardFd);
      if (fs.existsSync(this.lock)) {
        let previous;
        try { previous = JSON.parse(fs.readFileSync(this.lock, 'utf8')); } catch { throw coded('CHANNEL_LOCKED'); }
        if (previous.host !== os.hostname() || !Number.isSafeInteger(previous.pid) || previous.pid < 1) throw coded('CHANNEL_LOCKED');
        try { process.kill(previous.pid, 0); throw coded('CHANNEL_LOCKED'); }
        catch (probe) { if (probe.code !== 'ESRCH') throw coded('CHANNEL_LOCKED'); }
        fs.unlinkSync(this.lock);
      }
      const fd = fs.openSync(this.lock, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: this.nonce })); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
    } finally {
      fs.closeSync(guardFd);
      fs.unlinkSync(guard);
    }
  }

  persist() { writeJson(this.file, this.data); }
  list() { return Object.values(this.data.receipts); }
  enqueue({ messageId, senderId, conversationId, text, reply }) {
    if (![messageId, senderId, conversationId, text].every(v => typeof v === 'string' && v.length > 0)) throw coded('CHANNEL_MESSAGE_INVALID');
    const key = fingerprint(this.namespace, senderId, messageId);
    if (this.data.receipts[key]) return { duplicate: true, receipt: this.data.receipts[key] };
    const rec = { key, requestId: 'channel-' + key, messageId, senderId, conversationId, text, reply,
      status: 'queued', gatewayId: null, createdAt: Date.now(), updatedAt: Date.now() };
    this.data.receipts[key] = rec;
    try { this.persist(); } catch (error) { delete this.data.receipts[key]; throw error; }
    return { duplicate: false, receipt: rec };
  }
  update(rec, patch) {
    const previous = { ...rec };
    Object.assign(rec, patch, { updatedAt: Date.now() });
    try { this.persist(); } catch (error) { Object.keys(rec).forEach(k => delete rec[k]); Object.assign(rec, previous); throw error; }
  }
  setCursor(cursor) {
    if (typeof cursor !== 'string' || !cursor) return;
    const old = this.data.cursor; this.data.cursor = cursor;
    try { this.persist(); } catch (error) { this.data.cursor = old; throw error; }
  }
  pause(code) { this.data.pausedCode = code; this.persist(); }
  close() {
    try {
      if (JSON.parse(fs.readFileSync(this.lock, 'utf8')).nonce === this.nonce) fs.unlinkSync(this.lock);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

const terminal = new Set(['done', 'failed', 'canceled', 'interrupted']);
const pending = new Set(['queued', 'submitting', 'submit_unknown', 'waiting']);
const recordFrom = response => response?.request || response?.task || response;
// A conservative preview policy, not a claim about either provider's hard limit.
export function channelReplyPreview(text) {
  const characters = Array.from(text);
  if (characters.length <= 1800) return text;
  const suffix = '\n\n（内容较长，完整结果请在 Bot Studio 查看。）';
  return characters.slice(0, 1800 - Array.from(suffix).length).join('') + suffix;
}

/** Gateway submission is idempotent; outbound delivery is deliberately at-most-once after uncertainty. */
export class DeliveryQueue {
  constructor({ store, clientForSender, send, onError = () => {}, sendTimeoutMs = 20000 }) {
    Object.assign(this, { store, clientForSender, send, onError, sendTimeoutMs });
    this.controller = new AbortController();
    this.running = null;
    this.retry = null;
  }
  kick() {
    if (this.controller.signal.aborted || this.running || this.store.data.pausedCode) return;
    this.running = this._drain().catch(error => this.onError(error.code || 'CHANNEL_QUEUE_ERROR'))
      .finally(() => { this.running = null; });
  }
  async _drain() {
    while (!this.controller.signal.aborted && !this.store.data.pausedCode) {
      const rec = this.store.list().find(r => pending.has(r.status));
      if (!rec) return;
      const client = this.clientForSender(rec.senderId);
      try {
        if (!rec.gatewayId) {
          this.store.update(rec, { status: 'submitting' });
          const submitted = recordFrom(await client.submit({ requestId: rec.requestId, conversationId: rec.conversationId, text: rec.text }, { signal: this.controller.signal }));
          if (typeof submitted?.id !== 'string' || !submitted.id) throw coded('GATEWAY_RESPONSE_INVALID');
          this.store.update(rec, { gatewayId: submitted.id, status: 'waiting', errorCode: '' });
        }
        if (this.controller.signal.aborted) return;
        let result = recordFrom(await client.get(rec.gatewayId, { signal: this.controller.signal }));
        if (!terminal.has(result?.status)) result = recordFrom(await client.wait(rec.gatewayId, { signal: this.controller.signal, timeoutMs: 120000 }));
        if (!terminal.has(result?.status)) throw coded('GATEWAY_TASK_PENDING');
        if (this.controller.signal.aborted) return;
        const text = result.status === 'done' ? (String(result.text || '').trim() || '任务已完成。') :
          ({ failed: '任务执行失败，请在 Bot Studio 查看。', canceled: '任务已取消。', interrupted: '任务已中断；未自动重复执行，请在 Bot Studio 查看。' }[result.status]);
        const preview = channelReplyPreview(text);
        this.store.update(rec, { status: 'sending', resultStatus: result.status, truncated: preview !== text });
        let sendTimer;
        try {
          await Promise.race([Promise.resolve().then(() => this.send(rec, preview)), new Promise((_, reject) => {
            sendTimer = setTimeout(() => reject(coded('DELIVERY_TIMEOUT')), this.sendTimeoutMs);
          })]);
        } catch (error) {
          // The provider may have accepted the message even when its response was lost.
          this.store.update(rec, { status: 'unknown', errorCode: 'DELIVERY_UNCERTAIN' });
          this.onError(error.code || 'DELIVERY_UNCERTAIN');
          continue;
        } finally { clearTimeout(sendTimer); }
        this.store.update(rec, { status: 'sent', errorCode: '' });
      } catch (error) {
        if (rec.status === 'sending') {
          // Even a failed disk write after provider success must never turn into a resend.
          this.store.update(rec, { status: 'unknown', errorCode: 'DELIVERY_UNCERTAIN' });
          this.onError('DELIVERY_UNCERTAIN');
          return;
        }
        if (this.controller.signal.aborted) return;
        const temporaryHttpFailure = ['HTTP_408', 'HTTP_429'].includes(error.code);
        if ((/^HTTP_4\d\d$/.test(error.code || '') && !temporaryHttpFailure) || ['INVALID_ARGUMENT', 'INVALID_USER', 'GATEWAY_REJECTED', 'SCOPE_DENIED'].includes(error.code)) {
          this.store.update(rec, { status: 'rejected', errorCode: error.code });
          this.onError(error.code);
          continue;
        }
        this.store.update(rec, { status: rec.gatewayId ? 'waiting' : 'submit_unknown', errorCode: error.code || 'GATEWAY_UNAVAILABLE' });
        this.onError(error.code || 'GATEWAY_UNAVAILABLE');
        const retryDelay = error.code === 'HTTP_429' ? 15000 : error.code === 'HTTP_408' ? 5000 : 3000;
        this.retry = setTimeout(() => { this.retry = null; this.kick(); }, retryDelay);
        return;
      }
    }
  }
  async stop() {
    this.controller.abort();
    if (this.retry) clearTimeout(this.retry);
    await this.running;
  }
}

export const parseAllowlist = value => new Set(String(value || '').split(/[\s,]+/).filter(Boolean));
