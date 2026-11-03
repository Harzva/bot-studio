/**
 * 凭据网关：把「账号 / 密码 / API Key」集中存在自己的机器上，按名字发给智能体用。
 *
 * 定位：Composio / agentkey 那类服务的开源自建版，但只做最小的一件事——
 * 凭据留在自己的磁盘上（加密），智能体拿「作用域令牌」按名字取用，不再各自存明文。
 *
 * 安全口径（不吹）：
 * - 落盘加密：scrypt(主口令, salt) → AES-256-GCM，每条凭据独立 IV。主口令不落盘。
 * - 智能体令牌只存 SHA-256 摘要，原文只在创建时返回一次。
 * - 令牌只对 allow 列表里的名字有效；`*` 表示全部（创建时明确选择，默认不给）。
 * - 主口令丢了就解不开（没有任何后门），这是设计而非缺陷；换来的是磁盘被拷走也读不到。
 * - 这是「自己的服务器上、自己的账号」的便利工具，不替代操作系统的密钥链与磁盘加密。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson } = require('./persistence');

const VERSION = 1;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const CHECK_TEXT = 'openbot-keys-ok';
const MAX_VALUE = 64 * 1024;

function b64(buf) { return Buffer.from(buf).toString('base64'); }
function unb64(s) { return Buffer.from(String(s || ''), 'base64'); }

function deriveKey(passphrase, salt) {
  if (!passphrase) throw new Error('缺少主口令');
  return crypto.scryptSync(String(passphrase), salt, 32, SCRYPT);
}

function encrypt(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return { v: 1, iv: b64(iv), tag: b64(cipher.getAuthTag()), data: b64(data) };
}

function decrypt(key, payload) {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64(payload.iv));
    decipher.setAuthTag(unb64(payload.tag));
    return Buffer.concat([decipher.update(unb64(payload.data)), decipher.final()]).toString('utf8');
  } catch (e) {
    throw new Error('主口令不对，或凭据文件已被改动');
  }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) &&
    !['__proto__', 'constructor', 'prototype'].includes(name);
}

class KeyStore {
  /**
   * @param {object} opts
   * @param {string} opts.dir          数据目录（keys.json 落这里）
   * @param {string} opts.passphrase   主口令（服务端从环境变量 / 受保护的文件读取）
   */
  constructor(opts) {
    const o = opts || {};
    this.dir = o.dir;
    this.file = path.join(this.dir, 'keys.json');
    this.passphrase = String(o.passphrase || '');
    this._key = null;
    this.pendingFile = this.file + '.pending';
    this.data = { version: VERSION, salt: '', entries: {}, agents: {} };
    this._primaryDigest = null;
    this._storageFault = '';
    this._fresh = true;
    this.lastError = '';
    this.ready = false;
    this.error = '';
    try {
      this._assertNoPending();
      const raw = this._readPrimary();
      if (raw !== null) {
        const data = JSON.parse(raw);
        const record = (v) => v && typeof v === 'object' && !Array.isArray(v);
        if (!record(data) || data.version !== VERSION || typeof data.salt !== 'string' ||
            !data.salt || !record(data.check) || !record(data.entries) ||
            (data.agents !== undefined && !record(data.agents))) throw new Error('凭据文件格式无效');
        for (const [hash, agent] of Object.entries(data.agents || {})) {
          if (!/^[a-f0-9]{64}$/.test(hash) || !record(agent) || !Array.isArray(agent.allow) ||
              !agent.allow.every((name) => name === '*' || validName(name))) throw new Error('令牌记录格式无效');
        }
        this.data = data;
        this._primaryDigest = tokenHash(raw);
        this._fresh = false;
      }
      this._assertNoPending();
    } catch (e) { this._fault(e); }
  }

  _fault(e) {
    this._storageFault = '凭据存储状态未确认，已停止访问，请人工核验：' + e.message;
    this.lastError = this.error = this._storageFault;
    this.ready = false;
    this._key = null;
  }

  _assertNoPending() {
    try { fs.lstatSync(this.pendingFile); } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    throw new Error('存在未完成的凭据写入');
  }

  _readPrimary() {
    try { return fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // Missing primary with a backup is data loss, never a fresh store.
      try { fs.lstatSync(this.file + '.bak'); } catch (backupError) {
        if (backupError.code === 'ENOENT') return null;
        throw backupError;
      }
      throw new Error('凭据主文件缺失，备份不会自动恢复');
    }
  }

  _checkStorage() {
    if (this._storageFault) return false;
    try {
      this._assertNoPending();
      const raw = this._readPrimary();
      if ((raw === null ? null : tokenHash(raw)) !== this._primaryDigest) {
        throw new Error('凭据主文件已在当前实例之外改变');
      }
      this._assertNoPending();
      return true;
    } catch (e) { this._fault(e); return false; }
  }

  _syncDirectory() {
    const fd = fs.openSync(this.dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  /** 初始化或校验主口令；不写盘就不算 ready */
  unlock() {
    if (!this._checkStorage()) return { ok: false, message: this.error };
    if (this.ready) return { ok: true };
    if (!this.passphrase) {
      this.error = '没有设置主口令（OPENBOT_KEYS_PASSPHRASE），凭据网关不可用';
      return { ok: false, message: this.error };
    }
    try {
      if (this._fresh) {
        const before = this.data;
        this.data = { version: VERSION, salt: '', entries: {}, agents: {} };
        this.data.salt = b64(crypto.randomBytes(16));
        this._key = deriveKey(this.passphrase, unb64(this.data.salt));
        this.data.check = encrypt(this._key, CHECK_TEXT);
        this.data.entries = this.data.entries || {};
        this.data.agents = this.data.agents || {};
        if (!this._persist()) {
          this.data = before;
          return { ok: false, message: this.lastError || '凭据文件写入失败' };
        }
        this._fresh = false;
        this.ready = true;
        return { ok: true, created: true };
      }
      this._key = deriveKey(this.passphrase, unb64(this.data.salt));
      const probe = decrypt(this._key, this.data.check || {});
      if (probe !== CHECK_TEXT) throw new Error('校验串不匹配');
      this.data.entries = this.data.entries || {};
      this.data.agents = this.data.agents || {};
      this.ready = true;
      return { ok: true };
    } catch (e) {
      this._key = null;
      this.ready = false;
      this.error = e.message;
      return { ok: false, message: e.message };
    }
  }

  _persist() {
    if (!this._checkStorage()) return false;
    let pendingFd;
    let ownsPending = false;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // The durable marker precedes all primary writes. Never auto-clear it on
      // failure/restart: a failed acknowledgement can follow a successful rename.
      pendingFd = fs.openSync(this.pendingFile, 'wx', 0o600);
      ownsPending = true;
      fs.writeFileSync(pendingFd, 'openbot-keys-write-pending\n');
      fs.fsyncSync(pendingFd);
      fs.closeSync(pendingFd);
      pendingFd = undefined;
      this._syncDirectory();
      const prior = this._readPrimary();
      if ((prior === null ? null : tokenHash(prior)) !== this._primaryDigest) {
        throw new Error('凭据主文件已在写入前改变');
      }
      const document = {
        version: VERSION,
        salt: this.data.salt,
        check: this.data.check,
        entries: this.data.entries,
        agents: this.data.agents
      };
      writeJson(this.file, document);
      const raw = fs.readFileSync(this.file, 'utf8');
      if (raw !== JSON.stringify(document, null, 2) + '\n') throw new Error('凭据写入读回不一致');
      // Sync primary's rename before clearing the persistent deny fence.
      this._syncDirectory();
      fs.unlinkSync(this.pendingFile);
      this._syncDirectory();
      this._primaryDigest = tokenHash(raw);
      this.lastError = '';
      return true;
    } catch (e) {
      if (pendingFd !== undefined) { try { fs.closeSync(pendingFd); } catch (_) {} }
      // Re-establish the fence if marker removal succeeded but its acknowledgement
      // or final directory sync failed. If storage itself is unavailable, the
      // current process stays faulted and no further primary write is attempted.
      if (ownsPending) {
        try {
          const fd = fs.openSync(this.pendingFile, 'a', 0o600);
          try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          this._syncDirectory();
        } catch (_) {}
      }
      this._fault(e);
      return false;
    }
  }

  set(name, value, note) {
    const u = this.unlock();
    if (!u.ok) return u;
    if (!validName(name)) return { ok: false, message: '名字只能用字母、数字、点、下划线或短横线（最多 64）' };
    const v = String(value == null ? '' : value);
    if (!v) return { ok: false, message: '值是空的' };
    if (v.length > MAX_VALUE) return { ok: false, message: '凭据太长（上限 64KB）' };
    const payload = encrypt(this._key, v);
    const before = this.data.entries[name];
    this.data.entries[name] = { note: String(note || '').slice(0, 200), updatedAt: Date.now(), payload };
    if (!this._persist()) {
      if (before) this.data.entries[name] = before; else delete this.data.entries[name];
      return { ok: false, message: this.lastError || '写入失败' };
    }
    return { ok: true, name, note: this.data.entries[name].note, updatedAt: this.data.entries[name].updatedAt };
  }

  /** 只有名字与更新时间，给界面看 */
  list() {
    return Object.keys(this.data.entries || {}).map((name) => ({
      name,
      note: this.data.entries[name].note || '',
      updatedAt: this.data.entries[name].updatedAt || 0
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name) {
    const u = this.unlock();
    if (!u.ok) return u;
    const entry = (this.data.entries || {})[name];
    if (!entry) return { ok: false, message: '没有这个名字的凭据' };
    try {
      return { ok: true, name, value: decrypt(this._key, entry.payload), note: entry.note || '' };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  remove(name) {
    const u = this.unlock();
    if (!u.ok) return u;
    const entry = (this.data.entries || {})[name];
    if (!entry) return { ok: false, message: '没有这个名字的凭据' };
    delete this.data.entries[name];
    if (!this._persist()) {
      this.data.entries[name] = entry;
      return { ok: false, message: this.lastError || '写入失败' };
    }
    return { ok: true, name };
  }

  /* ---------------- 智能体令牌 ---------------- */

  createAgent(label, allow) {
    const u = this.unlock();
    if (!u.ok) return u;
    const names = (Array.isArray(allow) ? allow : [])
      .map((n) => String(n).trim())
      .filter((n) => n === '*' || validName(n));
    if (!names.length) return { ok: false, message: '至少指定一个可访问的凭据名（或用 * 表示全部）' };
    const token = 'obk_' + crypto.randomBytes(24).toString('base64url');
    const hash = tokenHash(token);
    this.data.agents = this.data.agents || {};
    this.data.agents[hash] = {
      label: String(label || 'agent').slice(0, 60),
      allow: Array.from(new Set(names)),
      createdAt: Date.now()
    };
    if (!this._persist()) {
      delete this.data.agents[hash];
      return { ok: false, message: this.lastError || '写入失败' };
    }
    // 原文只在这一刻返回一次
    return { ok: true, token, label: this.data.agents[hash].label, allow: this.data.agents[hash].allow };
  }

  listAgents() {
    return Object.keys(this.data.agents || {}).map((hash) => ({
      id: hash.slice(0, 12),
      label: this.data.agents[hash].label,
      allow: this.data.agents[hash].allow || [],
      createdAt: this.data.agents[hash].createdAt || 0
    }));
  }

  removeAgent(idPrefix) {
    const u = this.unlock();
    if (!u.ok) return u;
    const prefix = String(idPrefix || '');
    const matches = prefix && Object.keys(this.data.agents || {}).filter((h) => h.startsWith(prefix));
    const hash = matches && matches.length === 1 ? matches[0] : '';
    if (!hash) return { ok: false, message: '没有这个令牌' };
    const before = this.data.agents[hash];
    const label = before.label;
    delete this.data.agents[hash];
    if (!this._persist()) {
      this.data.agents[hash] = before;
      return { ok: false, message: this.lastError || '写入失败' };
    }
    return { ok: true, label };
  }

  /** 令牌能否读这个名字 */
  authorize(token, name) {
    if (!this.unlock().ok) return false;
    const t = String(token || '');
    if (!t.startsWith('obk_')) return false;
    const hash = tokenHash(t);
    const rec = (this.data.agents || {})[hash];
    if (!rec) return false;
    // 逐字节比较，避免用对象键查找的时间差做旁路
    const ok = safeEqual(hash, tokenHash(t));
    if (!ok) return false;
    const allow = rec.allow || [];
    return allow.includes('*') || allow.includes(name);
  }

  /** 令牌的标签，写进访问日志用 */
  agentLabel(token) {
    if (!this.unlock().ok) return '';
    const rec = (this.data.agents || {})[tokenHash(String(token || ''))];
    return rec ? rec.label : '';
  }
}

module.exports = { KeyStore, encrypt, decrypt, deriveKey, tokenHash, validName, MAX_VALUE };
