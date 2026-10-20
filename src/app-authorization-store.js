'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { deriveKey, encrypt, decrypt } = require('./keys');

const FILE_NAME = 'authorizations.json';
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_ENVELOPE_BYTES = Math.ceil(MAX_STATE_BYTES / 3) * 4 + 4096;
const CHECK = 'openbot-app-authorizations/1';
const MESSAGES = Object.freeze({
  APP_AUTHORIZATION_INVALID_OPTIONS: '应用授权存储配置无效。',
  APP_AUTHORIZATION_LOCKED: '应用授权存储未配置主口令。',
  APP_AUTHORIZATION_INVALID_STATE: '应用授权状态不是受支持的 JSON 对象或超出大小限制。',
  APP_AUTHORIZATION_WRITE_FAILED: '应用授权未确认写入，原状态保持。',
  APP_AUTHORIZATION_RECOVERY_REQUIRED: '应用授权存储不可安全使用，请由拥有者检查并恢复。'
});
function failure(code) { return Object.assign(new Error(MESSAGES[code]), { code }); }
function reject(code) { throw failure(code); }
const plain = value => value !== null && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function same(a, b) {
  return a === null && b === null || a && b && a.dev === b.dev && a.ino === b.ino &&
    a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function sameDirectory(a, b) { return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid; }
const sameBytes = (a, b) => a === null && b === null || Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
function base64(value, length) {
  if (typeof value !== 'string' || !value.length || value.length > MAX_ENVELOPE_BYTES) throw new Error();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || length !== undefined && bytes.length !== length) throw new Error();
  return bytes;
}
function payload(value) {
  if (!exact(value, ['v', 'iv', 'tag', 'data']) || value.v !== 1) throw new Error();
  base64(value.iv, 12); base64(value.tag, 16); base64(value.data);
}

// No JSON coercion, accessors, sparse arrays, cycles or custom toJSON methods.
// The service validates its connections/grants/audit business schema separately.
function stateJSON(input) {
  const seen = new Set();
  let nodes = 0;
  function visit(value, depth) {
    if (++nodes > MAX_STATE_BYTES || depth > 64) throw new Error();
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
    if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error(); return; }
    if (typeof value !== 'object' || seen.has(value) || !Array.isArray(value) && !plain(value)) throw new Error();
    seen.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value), names = Reflect.ownKeys(descriptors);
    if (names.some(key => typeof key !== 'string')) throw new Error();
    if (Array.isArray(value) && names.length !== value.length + 1) throw new Error();
    for (const key of names) {
      if (Array.isArray(value) && key === 'length') continue;
      if (['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key)) throw new Error();
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error();
      if (Array.isArray(value) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) throw new Error();
      visit(descriptor.value, depth + 1);
    }
    seen.delete(value);
  }
  if (!plain(input)) throw new Error();
  visit(input, 0);
  const text = JSON.stringify(input);
  if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error();
  return { text, value: JSON.parse(text) };
}

/**
 * Private, synchronous storage primitive. The online Node owns the existing
 * Node-instance lock; all mutations (including CLI requests) must use that one
 * writer. This class is not a multi-process database or an authorization API.
 * Ancestors of dir belong to the trusted Node home. The final directory and
 * files must be owned private non-links; callers never receive credentials via
 * status(). There is deliberately no automatic backup/recovery path.
 *
 * writeAtomic(envelope, { writeDefault }) is a synchronous fault-injection hook.
 * Production callers omit it. A returned no-op is detected by exact-byte reread.
 */
class AuthorizationStore {
  constructor({ dir, passphrase = '', fsImpl = fs, writeAtomic } = {}) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof passphrase !== 'string' ||
        !fsImpl || writeAtomic !== undefined && typeof writeAtomic !== 'function') reject('APP_AUTHORIZATION_INVALID_OPTIONS');
    this._dir = path.resolve(dir);
    this._file = path.join(this._dir, FILE_NAME);
    this._passphrase = passphrase;
    this._fs = fsImpl;
    this._writer = writeAtomic;
    this._fault = false;
    this._loaded = false;
    this._raw = null;
  }
  status() {
    return { ready: !!this._passphrase && !this._fault, fault: this._fault,
      code: this._fault ? 'APP_AUTHORIZATION_RECOVERY_REQUIRED' : this._passphrase ? null : 'APP_AUTHORIZATION_LOCKED' };
  }
  _available() {
    if (this._fault) reject('APP_AUTHORIZATION_RECOVERY_REQUIRED');
    if (!this._passphrase) reject('APP_AUTHORIZATION_LOCKED');
  }
  _stat(file) {
    try { return this._fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  _directory(create) {
    let stat = this._stat(this._dir);
    if (!stat && create) { this._fs.mkdirSync(this._dir, { recursive: true, mode: 0o700 }); stat = this._stat(this._dir); }
    if (!stat) return null;
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw new Error();
    const fd = this._fs.openSync(this._dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const opened = this._fs.fstatSync(fd);
      if (!sameDirectory(stat, opened) || !sameDirectory(opened, this._stat(this._dir))) throw new Error();
      return { fd, stat: opened };
    } catch (error) { this._fs.closeSync(fd); throw error; }
  }
  _guard(root) {
    if (!root || !sameDirectory(root.stat, this._stat(this._dir)) || !sameDirectory(root.stat, this._fs.fstatSync(root.fd))) throw new Error();
  }
  _regular(stat) {
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_ENVELOPE_BYTES) throw new Error();
  }
  _rawRead(root) {
    this._guard(root);
    const stat = this._stat(this._file);
    if (!stat) {
      if (this._stat(this._file + '.bak')) throw new Error();
      this._guard(root);
      if (this._stat(this._file)) throw new Error();
      return null;
    }
    this._regular(stat);
    const fd = this._fs.openSync(this._file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const before = this._fs.fstatSync(fd);
      this._regular(before);
      this._guard(root); // Do not read bytes through a replaced directory.
      if (!same(stat, before)) throw new Error();
      const raw = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < raw.length) {
        const count = this._fs.readSync(fd, raw, offset, raw.length - offset, offset);
        if (!count) throw new Error();
        offset += count;
      }
      if (!same(before, this._fs.fstatSync(fd)) || !same(before, this._stat(this._file))) throw new Error();
      this._guard(root);
      return raw;
    } finally { this._fs.closeSync(fd); }
  }
  _decode(raw) {
    if (raw === null) return null;
    const envelope = JSON.parse(raw.toString('utf8'));
    if (!exact(envelope, ['version', 'salt', 'check', 'payload']) || envelope.version !== 1) throw new Error();
    if (!raw.equals(Buffer.from(JSON.stringify(envelope) + '\n'))) throw new Error();
    const salt = base64(envelope.salt, 16);
    payload(envelope.check); payload(envelope.payload);
    const key = deriveKey(this._passphrase, salt);
    if (decrypt(key, envelope.check) !== CHECK) throw new Error();
    const text = decrypt(key, envelope.payload);
    if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error();
    const decoded = stateJSON(JSON.parse(text));
    if (decoded.text !== text) throw new Error();
    return decoded.value;
  }
  _current(create = false) {
    const root = this._directory(create);
    if (!root) return { root: null, raw: null };
    try { return { root, raw: this._rawRead(root) }; }
    catch (error) { this._fs.closeSync(root.fd); throw error; }
  }
  _faulted() { this._fault = true; reject('APP_AUTHORIZATION_RECOVERY_REQUIRED'); }
  _closeRoot(root) {
    if (!root) return;
    try { this._fs.closeSync(root.fd); } catch (_) { this._faulted(); }
  }
  read() {
    this._available();
    let current;
    try {
      current = this._current();
      if (this._loaded && !sameBytes(current.raw, this._raw)) throw new Error();
      const value = this._decode(current.raw);
      this._raw = current.raw; this._loaded = true;
      return value;
    } catch (_) { this._faulted(); }
    finally { if (current) this._closeRoot(current.root); }
  }
  _writeDefault(raw, root, previous, phase) {
    const temporary = path.join(this._dir, '.' + FILE_NAME + '.' + crypto.randomBytes(12).toString('hex') + '.tmp');
    let fd, temporaryStat;
    try {
      this._guard(root);
      fd = this._fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      temporaryStat = this._fs.fstatSync(fd);
      this._regular(temporaryStat); this._guard(root);
      this._fs.writeFileSync(fd, raw);
      this._fs.fsyncSync(fd);
      temporaryStat = this._fs.fstatSync(fd);
      this._regular(temporaryStat);
      this._guard(root);
      if (temporaryStat.size !== raw.length || !same(temporaryStat, this._stat(temporary)) || !sameBytes(previous, this._rawRead(root))) throw new Error();
      this._fs.closeSync(fd); fd = undefined;
      this._guard(root);
      phase.renameAttempted = true;
      this._fs.renameSync(temporary, this._file);
      this._guard(root);
      this._fs.fsyncSync(root.fd);
    } finally {
      if (fd !== undefined) { try { this._fs.closeSync(fd); } catch (_) {} }
      // Only remove this invocation's own temporary inode in the same directory.
      try {
        this._guard(root);
        const current = this._stat(temporary);
        if (temporaryStat && current && current.dev === temporaryStat.dev && current.ino === temporaryStat.ino &&
            current.isFile() && !current.isSymbolicLink() && current.nlink === 1) this._fs.unlinkSync(temporary);
      } catch (_) {}
    }
  }
  commit(next) {
    this._available();
    let prepared;
    try { prepared = stateJSON(next); } catch (_) { reject('APP_AUTHORIZATION_INVALID_STATE'); }
    // Read and validate the durable baseline before creating or overwriting files.
    this.read();
    let current;
    const phase = { renameAttempted: false };
    try {
      current = this._current(true);
      if (!sameBytes(current.raw, this._raw)) throw new Error();
      const salt = crypto.randomBytes(16), key = deriveKey(this._passphrase, salt);
      const envelope = { version: 1, salt: salt.toString('base64'), check: encrypt(key, CHECK), payload: encrypt(key, prepared.text) };
      const raw = Buffer.from(JSON.stringify(envelope) + '\n');
      if (raw.length > MAX_ENVELOPE_BYTES) throw new Error();
      const writeDefault = () => this._writeDefault(raw, current.root, current.raw, phase);
      if (this._writer) this._writer(JSON.parse(JSON.stringify(envelope)), Object.freeze({ writeDefault })); else writeDefault();
      if (!sameBytes(raw, this._rawRead(current.root))) throw new Error();
      this._fs.fsyncSync(current.root.fd);
      this._guard(current.root);
      this._raw = raw;
      return prepared.value;
    } catch (_) {
      if (phase.renameAttempted) this._faulted();
      try {
        if (!current || !sameBytes(current.raw, this._rawRead(current.root))) this._faulted();
      } catch (_) { this._faulted(); }
      reject('APP_AUTHORIZATION_WRITE_FAILED');
    } finally { if (current) this._closeRoot(current.root); }
  }
}

module.exports = { AuthorizationStore, FILE_NAME, MAX_STATE_BYTES, MAX_ENVELOPE_BYTES };
