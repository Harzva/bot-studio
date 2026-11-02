'use strict';

const fs = require('fs');
const { readJson, writeJson } = require('./persistence');

const MAX = Number.MAX_SAFE_INTEGER;
// IDs are issued only inside a range already saved to both current and backup.
// Reload skips the whole prior range, including notifications whose save failed.
const RESERVE = 1024;
const WARNING = '执行通知记录不完整，请重新读取当前任务与屏幕状态';
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const bytes = value => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');
const copy = value => JSON.parse(JSON.stringify(value));

function cursorOf(value) {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) value = Number(value);
  if (!integer(value)) throw Object.assign(new Error('事件游标无效'), { code: 'BAD_EXECUTION_REQUEST', status: 400 });
  return value;
}

class ExecutionEventLog {
  constructor({ file, limit = 500, maxBytes = 2 * 1024 * 1024, maxEventBytes = 64 * 1024,
    now = Date.now, project = event => event } = {}) {
    if (typeof file !== 'string' || !file || !Number.isSafeInteger(limit) || limit < 1 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 256 || !Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1 ||
        typeof now !== 'function' || typeof project !== 'function') throw new TypeError('Invalid event log options');
    this.file = file; this.limit = limit; this.maxBytes = maxBytes; this.maxEventBytes = maxEventBytes;
    this.project = project; this.warning = ''; this._events = []; this._persisted = [];
    const time = Math.floor(Number(now()));
    const seed = Math.max(1, Math.min(Number.isFinite(time) ? time * 1000 : 1, MAX - RESERVE - 1));
    const accept = value => this._validDocument(value);
    let loaded, ambiguous = false;
    const current = this._fileState(file), backup = this._fileState(file + '.bak');
    if (current === 'missing' && backup === 'missing') loaded = { value: null, warning: '' };
    else if (current === 'readable') {
      loaded = readJson(file, null, accept);
      ambiguous = !!loaded.warning || !loaded.value;
    } else {
      loaded = backup === 'readable' ? readJson(file + '.bak', null, accept) : { value: null };
      ambiguous = true;
    }
    const value = loaded.value;
    if (value && !ambiguous) {
      this.sequence = value.reservedThrough; this.floor = value.floor; this.gap = value.gap || 0;
      this._persisted = copy(value.events); this._events = copy(value.events);
    } else {
      // Missing/corrupt both files cannot prove historical uniqueness. Reset is
      // explicit; callers must reconcile authoritative state, never re-execute.
      this.sequence = Math.max(seed, value?.reservedThrough || 0);
      this.floor = this.sequence; this.gap = ambiguous ? this.sequence : 0;
      if (ambiguous) this.warning = WARNING;
    }
    this._reservedThrough = this.sequence;
    this._epochPending = !!value || ambiguous;
    this._reserve();
  }

  get events() { return copy(this._events); }

  _fileState(file) {
    try { return fs.statSync(file).size <= this.maxBytes ? 'readable' : 'invalid'; }
    catch (error) { return error.code === 'ENOENT' ? 'missing' : 'invalid'; }
  }

  _validEvent(event) {
    return plain(event) && integer(event.sequence) && typeof event.channel === 'string' &&
      /^[A-Za-z][A-Za-z0-9:_-]{0,79}$/.test(event.channel) && plain(event.payload) &&
      (event.replayed === undefined || event.replayed === true) &&
      Object.keys(event).every(key => ['sequence', 'channel', 'payload', 'replayed'].includes(key)) &&
      bytes(event) <= this.maxEventBytes;
  }

  _validDocument(value) {
    try {
      if (!plain(value) || value.version !== 1 || !integer(value.sequence) ||
          !integer(value.floor) || value.floor > value.sequence || !integer(value.reservedThrough) ||
          !integer(value.gap ?? 0) || (value.gap || 0) > value.sequence ||
          value.reservedThrough < value.sequence || !Array.isArray(value.events) ||
          value.events.length > this.limit || bytes(value) > this.maxBytes) return false;
      let previous = value.floor;
      return value.events.every(event => {
        if (!this._validEvent(event) || event.sequence <= previous || event.sequence > value.sequence) return false;
        previous = event.sequence; return true;
      });
    } catch (_) { return false; }
  }

  _document(overrides = {}) {
    return { version: 1, sequence: this.sequence, floor: this.floor, gap: this.gap,
      reservedThrough: this._reservedThrough, events: this._persisted, ...overrides };
  }

  _discardThrough(sequence) {
    this.floor = Math.max(this.floor, sequence);
    this._persisted = this._persisted.filter(event => event.sequence > this.floor);
  }

  _gap(sequence) { this.gap = Math.max(this.gap, sequence); }

  _trim() {
    while (this._events.length > this.limit || bytes(this._events) > this.maxBytes) {
      this._discardThrough(this._events.shift().sequence);
    }
    while (this._persisted.length > this.limit || bytes(this._document()) > this.maxBytes) {
      if (!this._persisted.length) break;
      this._discardThrough(this._persisted[0].sequence);
    }
  }

  _save() {
    try { writeJson(this.file, this._document()); return true; }
    catch (_) { this.warning = WARNING; return false; }
  }

  _reserve() {
    const sequence = this.sequence + (this._epochPending ? 1 : 0);
    if (!Number.isSafeInteger(sequence) || sequence >= MAX) { this.warning = WARNING; return false; }
    const gap = this._epochPending ? Math.max(this.gap, sequence) : this.gap;
    const reservedThrough = Math.min(MAX, sequence + RESERVE);
    const document = () => this._document({ sequence, gap, reservedThrough });
    while (bytes(document()) > this.maxBytes && this._persisted.length) {
      this._discardThrough(this._persisted[0].sequence);
    }
    try {
      // The existing writer moves the previous current file into .bak. A second
      // successful write gives that backup the new range before any ID is issued.
      writeJson(this.file, document());
      writeJson(this.file, document());
      this.sequence = sequence; this.gap = gap;
      this._reservedThrough = reservedThrough; this._epochPending = false;
      return true;
    } catch (_) { this.warning = WARNING; return false; }
  }

  append(channel, payload) {
    // No reservation means no new notification. Returning null omits it rather
    // than reusing an issued cursor or making the already-applied action fail.
    if ((this._epochPending || this.sequence >= this._reservedThrough) && !this._reserve()) return null;
    const sequence = ++this.sequence;
    let event;
    try {
      event = copy({ sequence, channel, payload });
      if (!this._validEvent(event)) throw new Error('Invalid event');
      this._events.push(event);
    } catch (_) {
      this._gap(sequence); this._save();
      return { sequence, channel: 'execution:checkpoint', payload: { type: 'event-omitted' } };
    }
    try {
      const projected = this.project(copy(event));
      if (projected === null) this._gap(sequence);
      else {
        const saved = copy(projected);
        if (!this._validEvent(saved) || saved.sequence !== sequence || saved.channel !== channel) throw new Error('Invalid projection');
        this._persisted.push(saved);
      }
    } catch (_) { this._gap(sequence); }
    this._trim(); this._save();
    return copy(event);
  }

  poll(after = 0) {
    const cursor = cursorOf(after);
    return { events: copy(this._events.filter(event => event.sequence > cursor)), cursor: this.sequence,
      reset: !!this.warning || !!cursor && (cursor < Math.max(this.floor, this.gap) || cursor > this.sequence), warning: this.warning };
  }
}

module.exports = { ExecutionEventLog };
