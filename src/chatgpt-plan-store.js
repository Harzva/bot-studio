'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { acquireNodeInstanceLock } = require('./node-instance-lock');

const MAX_BYTES = 2 * 1024 * 1024;
const failure = () => Object.assign(new Error('ChatGPT 授权存储不可用，请检查本机钥匙串和资料目录。'), { code: 'CHATGPT_STORE_UNAVAILABLE' });
const identity = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

// Tokens are encrypted by Electron safeStorage in the main process. There is
// deliberately no plaintext fallback and no backup of rotating refresh tokens.
class ChatGPTPlanStore {
  constructor({ directory, encrypt, decrypt, maxBytes = MAX_BYTES } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < MAX_BYTES || maxBytes > 128 * 1024 * 1024 || !path.isAbsolute(directory || '') || typeof encrypt !== 'function' || typeof decrypt !== 'function') throw failure();
    Object.assign(this, { directory, encrypt, decrypt, maxBytes });
    this.file = path.join(directory, 'accounts.enc');
    this.closed = false;
  }
  guard() {
    if (this.closed || !this.lock) throw failure();
    const stat = fs.lstatSync(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 ||
        stat.dev !== this.root.dev || stat.ino !== this.root.ino) throw failure();
  }
  async open() {
    if (this.opening) return this.opening;
    this.opening = (async () => {
      if (this.closed) throw failure();
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.root = fs.lstatSync(this.directory);
      if (!this.root.isDirectory() || this.root.isSymbolicLink() || this.root.uid !== process.getuid() || (this.root.mode & 0o777) !== 0o700) throw failure();
      this.lock = await acquireNodeInstanceLock(this.directory);
      this.guard();
    })().catch(error => { this.opening = null; throw Object.assign(failure(), { cause: error }); });
    return this.opening;
  }
  readRaw() {
    this.guard();
    let fd;
    try {
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > this.maxBytes) throw failure();
      const bytes = fs.readFileSync(fd);
      this.guard();
      if (identity(stat) !== identity(fs.fstatSync(fd)) || identity(stat) !== identity(fs.lstatSync(this.file))) throw failure();
      return { bytes, identity: identity(stat) };
    } catch (error) {
      if (error.code === 'ENOENT' && fd === undefined) return null;
      throw failure();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  read() {
    try {
      const raw = this.readRaw();
      if (!raw) return null;
      const envelope = JSON.parse(raw.bytes.toString('utf8'));
      if (envelope.schema !== 1 || typeof envelope.ciphertext !== 'string' || Object.keys(envelope).length !== 2) throw failure();
      const bytes = Buffer.from(envelope.ciphertext, 'base64');
      if (!bytes.length || bytes.toString('base64') !== envelope.ciphertext) throw failure();
      const text = this.decrypt(bytes);
      if (typeof text !== 'string' || Buffer.byteLength(text) > this.maxBytes) throw failure();
      return JSON.parse(text);
    } catch (_) { throw failure(); }
  }
  write(value) {
    let temp, fd;
    try {
      this.guard();
      const previous = this.readRaw();
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > this.maxBytes / 2) throw failure();
      const encrypted = this.encrypt(text);
      if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw failure();
      const bytes = Buffer.from(JSON.stringify({ schema: 1, ciphertext: encrypted.toString('base64') }) + '\n');
      if (bytes.length > this.maxBytes) throw failure();
      temp = path.join(this.directory, '.accounts-' + crypto.randomBytes(12).toString('hex'));
      fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      this.guard();
      const current = this.readRaw();
      if ((current?.identity || null) !== (previous?.identity || null)) throw failure();
      fs.renameSync(temp, this.file); temp = undefined;
      const dirFd = fs.openSync(this.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      this.guard();
    } catch (_) { throw failure(); }
    finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (temp) { try { fs.unlinkSync(temp); } catch (_) {} }
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.opening) await this.opening.catch(() => {});
    if (this.lock) { await this.lock.release(); this.lock = null; }
  }
}

module.exports = { ChatGPTPlanStore };
