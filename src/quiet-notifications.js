'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson } = require('./persistence');

const FILE = 'notification-receipts.json';
const MAX_RECEIPTS = 2000;
const MAX_BYTES = 1024 * 1024;
const KINDS = new Set(['completed', 'failed', 'blocked', 'approval']);
const STATES = new Set(['claimed', 'suppressed', 'submitted', 'unknown']);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(value);
const fail = () => Object.assign(new Error('通知记录不可用，已停止通知；任务仍可在应用内查看'), { code: 'NOTIFICATION_STORAGE_UNAVAILABLE' });
const retainedBackup = file => {
  try { fs.lstatSync(file + '.bak'); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
};

// This is a local attention policy, not another message transport. A durable
// claim precedes the OS call. Neither ambiguous calls nor old claims replay.
class QuietNotifications {
  constructor({ dir, send, now = Date.now, persist = writeJson, limit = MAX_RECEIPTS }) {
    this.file = path.join(dir, FILE);
    this.send = send;
    this.now = now;
    this.persist = persist;
    this.limit = Math.min(MAX_RECEIPTS, Math.max(1, limit));
    this.warning = '';
    this.data = { version: 1, receipts: {} };
    try {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw fail();
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!data || data.version !== 1 || !data.receipts || Array.isArray(data.receipts) || typeof data.receipts !== 'object' ||
          Object.keys(data.receipts).length > MAX_RECEIPTS) throw fail();
      let changed = false;
      for (const [key, item] of Object.entries(data.receipts)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !item || !KINDS.has(item.kind) || !STATES.has(item.state) ||
            !Number.isFinite(item.at) || !validId(item.scopeId) || !validId(item.eventId)) throw fail();
        if (item.state === 'claimed') { item.state = 'unknown'; changed = true; }
      }
      this.data = data;
      if (changed) this._save(data);
    } catch (error) {
      // A missing primary beside a retained backup is damaged history, not a
      // new install. Starting empty would make old identities sound again.
      if (error.code !== 'ENOENT' || retainedBackup(this.file)) this.warning = fail().message;
    }
  }

  _save(next) {
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES) throw fail();
    this.persist(this.file, next);
    this.data = next;
  }

  async notify(event, { foreground = false, enabled = true } = {}) {
    if (!event || !KINDS.has(event.kind)) return { state: 'quiet', attempted: false };
    if (this.warning) throw fail();
    if (!validId(event.scopeId) || !validId(event.eventId)) throw new Error('通知事件身份无效');
    // All terminal outcomes share one key. An obsolete late success must not
    // create a second alert after a canceled/failed execution's terminal event.
    const category = ['completed', 'failed'].includes(event.kind) ? 'terminal' : event.kind;
    const key = hash(JSON.stringify([event.scopeId, category, event.eventId]));
    if (Object.hasOwn(this.data.receipts, key)) return { state: this.data.receipts[key].state, duplicate: true, attempted: false };
    if (Object.keys(this.data.receipts).length >= this.limit) { this.warning = fail().message; throw fail(); }
    const item = { scopeId: event.scopeId, eventId: event.eventId, kind: event.kind,
      at: this.now(), state: foreground || !enabled || typeof this.send !== 'function' ? 'suppressed' : 'claimed' };
    try { this._save({ version: 1, receipts: { ...this.data.receipts, [key]: item } }); }
    catch (_) { this.warning = fail().message; throw fail(); }
    if (item.state === 'suppressed') return { state: item.state, attempted: false };
    try {
      // Only fixed host copy is passed to the sender. No tool arguments,
      // message body, provider response or prompt is kept in the receipt.
      await this.send({ kind: item.kind, scopeId: item.scopeId, eventId: item.eventId });
      item.state = 'submitted';
    } catch (_) { item.state = 'unknown'; }
    try { this._save({ ...this.data, receipts: { ...this.data.receipts, [key]: { ...item } } }); }
    catch (_) { item.state = 'unknown'; this.warning = fail().message; }
    return { state: item.state, attempted: true };
  }

  snapshot() { return { warning: this.warning, receipts: Object.values(this.data.receipts).map(item => ({ ...item })) }; }
}

module.exports = { QuietNotifications, FILE, MAX_RECEIPTS };
