/**
 * 共享仓库（Vault）：多台设备共用的一个目录
 *
 * 为什么不做一套自有的同步协议：
 * - 用户手里已经有网盘（iCloud Drive / 坚果云 / Dropbox / OneDrive / Nextcloud）。
 *   把仓库指向那个「已经在本机同步的目录」，跨设备同步这件事就交给网盘客户端，
 *   我们不申请各家 OAuth、不碰用户网盘账号，也不把文件传过第三台服务器。
 * - 没有网盘、但有云服务器或 NAS 时，把仓库放在自托管节点的数据目录里，
 *   各端通过节点 API 读写（见 node/server.js），同样是「一个位置，多端共用」。
 *
 * 因此这里的职责只有三件：定位文件、校验内容、冲突不丢数据。
 *
 *   <dir>/manifest.json   { version, files: [{ name, sha256, size, ts, updatedAt, updatedBy }] }
 *   <dir>/files/<name>    真实文件（保持可读，网盘/资源管理器里直接能看到）
 *
 * 冲突策略：同名不同内容 → 不覆盖，另存为「原名 (来自 设备 时间).扩展名」。
 * 共享目录里最贵的东西是别人刚写的那份，静默覆盖是唯一不可接受的结果。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./persistence');

const VERSION = 1;
const MAX_BYTES = 4 * 1024 * 1024;   // 单个共享文件上限 4MB（文本类资料）
const MAX_FILES = 2000;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function safeName(name) {
  const supplied = String(name == null ? '' : name);
  if (/[\u0000-\u001f\u007f]/.test(supplied)) throw new Error('文件名不能包含控制字符');
  const raw = supplied.replace(/\s+/g, ' ').trim();
  if (!raw) throw new Error('文件名是空的');
  if (raw.length > 120) throw new Error('文件名太长（最多 120 字）');
  if (raw === '.' || raw === '..') throw new Error('文件名不合法');
  if (/[\/\\\u0000-\u001f\u007f]/.test(raw)) throw new Error('文件名不能包含路径分隔符或控制字符');
  return raw;
}

/** 同名冲突时的另一个名字：保留扩展名，带上来源设备和时间 */
function conflictName(name, device, ts, seq) {
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  const d = new Date(ts || Date.now());
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
  const who = String(device || 'device').replace(/[\/\\\s]/g, '').slice(0, 16) || 'device';
  return base + ' (来自 ' + who + ' ' + stamp + (seq ? ' ' + seq : '') + ')' + ext;
}

class Vault {
  /**
   * @param {object} opts
   * @param {string} opts.dir     仓库目录（网盘同步目录 / NAS 挂载点 / 节点数据目录）
   * @param {string} opts.device  这台设备的名字，写进冲突文件名
   */
  constructor(opts) {
    const o = opts || {};
    if (!o.dir) throw new Error('共享仓库需要一个目录');
    this.dir = path.resolve(String(o.dir));
    this.filesDir = path.join(this.dir, 'files');
    this.manifestFile = path.join(this.dir, 'manifest.json');
    this.device = String(o.device || 'device').slice(0, 40) || 'device';
    this.lastError = '';
    this.data = this._load();
  }

  _load() {
    try {
      this._storage(false);
      this._regular(this.manifestFile);
      this._regular(this.manifestFile + '.bak');
      const result = readJson(this.manifestFile, { version: VERSION, files: [] }, (data) =>
        data && typeof data === 'object' && Array.isArray(data.files));
      this.lastError = result.warning;
      return { version: VERSION, files: this._cleanEntries(result.value.files) };
    } catch (error) {
      this.lastError = error.message;
      return { version: VERSION, files: [] };
    }
  }

  // The synchronised manifest and every path on disk are untrusted. Pin the
  // chosen root and reject links even when they point to a missing target.
  _regular(file) {
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('共享仓库拒绝符号链接或非普通文件');
    return stat;
  }

  _storage(create) {
    for (const dir of [this.dir, this.filesDir]) {
      let stat;
      try { stat = fs.lstatSync(dir); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (!create) continue;
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        stat = fs.lstatSync(dir);
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('共享仓库目录不能是符号链接');
      const real = fs.realpathSync(dir);
      if (dir === this.dir) {
        if (this.realDir && this.realDir !== real) throw new Error('共享仓库目录已变更');
        this.realDir = real;
      } else if (!this.realDir || path.dirname(real) !== this.realDir) throw new Error('路径超出共享仓库');
    }
  }

  _cleanEntries(entries) {
    const seen = new Set();
    return (Array.isArray(entries) ? entries : []).slice(0, MAX_FILES).filter((entry) => {
      if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') return false;
      try {
        const target = this._path(entry.name);
        const key = target.name.toLowerCase();
        if (target.name !== entry.name || seen.has(key)) return false;
        seen.add(key); return true;
      } catch (error) { return false; }
    }).map((entry) => ({
      name: entry.name,
      sha256: typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(entry.sha256) ? entry.sha256 : '',
      size: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : 0,
      ts: Number(entry.ts) || 0,
      updatedAt: Number(entry.updatedAt) || 0,
      updatedBy: typeof entry.updatedBy === 'string' ? entry.updatedBy.slice(0, 40) : ''
    }));
  }

  _persist() {
    try {
      this._storage(true);
      this._regular(this.manifestFile);
      this._regular(this.manifestFile + '.bak');
      writeJson(this.manifestFile, {
        version: VERSION,
        updatedAt: Date.now(),
        files: this._cleanEntries(this.data.files)
      });
      return true;
    } catch (error) { this.lastError = error.message; return false; }
  }

  _path(name) {
    const clean = safeName(name);
    this._storage(false);
    const target = path.resolve(this.filesDir, clean);
    if (path.dirname(target) !== path.resolve(this.filesDir)) throw new Error('路径超出共享仓库');
    this._regular(target);
    return { name: clean, file: target };
  }

  _readFile(name) {
    const target = this._path(name);
    const fd = fs.openSync(target.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error('共享仓库只支持普通文件');
      if (stat.size > MAX_BYTES) throw new Error('共享文件超过 4MB，不适合放进共享仓库');
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!read) break;
        length += read;
      }
      if (length > MAX_BYTES) throw new Error('共享文件超过 4MB，不适合放进共享仓库');
      return bytes.subarray(0, length);
    } finally { fs.closeSync(fd); }
  }

  /** 同名（含大小写差异）都算同一个文件，避免 APFS / SMB 上出现两份 */
  _find(name) {
    let needle;
    try { needle = this._path(name).name.toLowerCase(); } catch (error) { this.lastError = error.message; return null; }
    return this.data.files.find((entry) => {
      if (!entry || typeof entry.name !== 'string') return false;
      try { return this._path(entry.name).name === entry.name && entry.name.toLowerCase() === needle; }
      catch (error) { return false; }
    }) || null;
  }

  /**
   * 和磁盘对齐：别的设备通过网盘放进来的文件、或用户手动删掉的文件，
   * 在第一次列目录时把 manifest 修正过来（不猜内容，只认实际磁盘状态）。
   */
  scan() {
    let names = [];
    try {
      this._storage(false);
      names = fs.readdirSync(this.filesDir, { withFileTypes: true })
        .filter((d) => d.isFile() && !d.name.startsWith('.'))
        .map((d) => d.name);
    } catch (e) {
      if (e.code !== 'ENOENT') this.lastError = e.message;
      return { added: 0, removed: 0 };
    }
    const seen = new Set();
    let added = 0;
    names.forEach((name) => {
      const entry = this._find(name);
      let stat;
      try { stat = this._regular(this._path(name).file); if (!stat || stat.size > MAX_BYTES) return; } catch (e) { return; }
      seen.add(entry ? entry.name : name);
      if (!entry) {
        let buf;
        try { buf = this._readFile(name); } catch (e) { return; }
        this.data.files.push({
          name,
          sha256: sha256(buf),
          size: buf.length,
          ts: stat.mtimeMs,
          updatedAt: stat.mtimeMs,
          updatedBy: this.device
        });
        added += 1;
        return;
      }
      if (entry.size !== stat.size) {
        try {
          const buf = this._readFile(entry.name);
          entry.sha256 = sha256(buf);
          entry.size = buf.length;
          entry.updatedAt = stat.mtimeMs;
        } catch (e) { /* 读不到就下一轮再说 */ }
      }
    });
    const before = this.data.files.length;
    this.data.files = this.data.files.filter((f) => f && seen.has(f.name));
    const removed = before - this.data.files.length;
    if (added || removed) this._persist();
    return { added, removed };
  }

  list(opts) {
    if (!opts || opts.scan !== false) this.scan();
    return this._cleanEntries(this.data.files)
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((f) => ({
        name: f.name,
        size: f.size,
        sha256: f.sha256,
        ts: f.ts,
        updatedAt: f.updatedAt,
        updatedBy: f.updatedBy || ''
      }));
  }

  stat(name) {
    const entry = this._find(name);
    return entry ? { ...entry } : null;
  }

  read(name) {
    const entry = this._find(name);
    if (!entry) return null;
    let buf;
    try { buf = this._readFile(entry.name); } catch (e) {
      this.lastError = e.message;
      return null;
    }
    if (buf.length > MAX_BYTES) throw new Error('共享文件超过 4MB，不适合放进共享仓库');
    const hash = sha256(buf);
    // 文件在磁盘上被别的设备改过：以磁盘内容为准，顺手修正 manifest
    if (hash !== entry.sha256) {
      entry.sha256 = hash;
      entry.size = buf.length;
      entry.updatedAt = Date.now();
      this._persist();
    }
    return { name: entry.name, content: buf.toString('utf8'), size: buf.length, sha256: hash, updatedAt: entry.updatedAt };
  }

  /**
   * 写入。同名且内容相同 = 什么都不做；同名不同内容 = 另存为冲突名。
   * @returns {{ok:boolean, action:'created'|'updated'|'unchanged'|'conflict', name:string, entry:object, note?:string}}
   */
  write(name, content, opts) {
    const o = opts || {};
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content == null ? '' : content), 'utf8');
    if (buf.length > MAX_BYTES) return { ok: false, action: 'rejected', message: '共享文件上限 4MB' };
    let target;
    try { target = this._path(name); } catch (e) { return { ok: false, action: 'rejected', message: e.message }; }
    if (this.data.files.length >= MAX_FILES && !this._find(target.name)) {
      return { ok: false, action: 'rejected', message: '共享仓库文件数已达上限（' + MAX_FILES + '）' };
    }
    const hash = sha256(buf);
    const now = Date.now();
    const existing = this._find(target.name);

    if (existing) {
      let onDisk = null;
      try { onDisk = this._readFile(existing.name); } catch (e) {
        if (e.code !== 'ENOENT') return { ok: false, action: 'rejected', message: e.message };
      }
      const diskHash = onDisk ? sha256(onDisk) : '';
      if (diskHash === hash) {
        return { ok: true, action: 'unchanged', name: existing.name, entry: { ...existing } };
      }
      if (!o.overwrite) {
        // 同名不同内容：谁都不覆盖，另存一份
        let candidate = conflictName(existing.name, o.device || this.device, now, '');
        let seq = 1;
        try {
        while (this._find(candidate) || fs.existsSync(this._path(candidate).file)) {
          seq += 1;
          candidate = conflictName(existing.name, o.device || this.device, now, seq);
        }
        } catch (e) { return { ok: false, action: 'rejected', message: e.message }; }
        const res = this._writeFile(candidate, buf, hash, now);
        if (!res.ok) return res;
        return {
          ok: true,
          action: 'conflict',
          name: candidate,
          entry: res.entry,
          note: '「' + existing.name + '」在别处已经改过，这份另存为「' + candidate + '」，两份都保留'
        };
      }
      const res = this._writeFile(existing.name, buf, hash, now, { keepTs: true });
      if (!res.ok) return res;
      return { ok: true, action: 'updated', name: existing.name, entry: res.entry };
    }

    const res = this._writeFile(target.name, buf, hash, now);
    if (!res.ok) return res;
    return { ok: true, action: 'created', name: target.name, entry: res.entry };
  }

  _writeFile(name, buf, hash, now, opts) {
    const o = opts || {};
    let tmp;
    try {
      this._storage(true);
      this._regular(this.manifestFile);
      this._regular(this.manifestFile + '.bak');
      const file = this._path(name).file;
      tmp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
      fs.writeFileSync(tmp, buf, { mode: 0o600, flag: 'wx' });
      this._path(name);
      fs.renameSync(tmp, file);
    } catch (e) {
      if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
      return { ok: false, action: 'rejected', message: '写入失败：' + e.message };
    }
    const prev = this._find(name);
    const entry = prev || { name, ts: now };
    entry.name = name;
    entry.sha256 = hash;
    entry.size = buf.length;
    entry.updatedAt = now;
    entry.updatedBy = this.device;
    if (!o.keepTs || !entry.ts) entry.ts = entry.ts || now;
    if (!prev) this.data.files.push(entry);
    if (!this._persist()) return { ok: false, action: 'rejected', message: '目录清单写入失败' };
    return { ok: true, entry: { ...entry } };
  }

  remove(name) {
    const entry = this._find(name);
    if (!entry) return { ok: false, message: '共享仓库里没有这个文件' };
    try {
      this._storage(false);
      this._regular(this.manifestFile);
      this._regular(this.manifestFile + '.bak');
      fs.unlinkSync(this._path(entry.name).file);
    } catch (e) {
      if (e.code !== 'ENOENT') return { ok: false, message: '删除失败：' + e.message };
    }
    this.data.files = this.data.files.filter((f) => f !== entry);
    if (!this._persist()) return { ok: false, message: '目录清单写入失败' };
    return { ok: true, removed: { name: entry.name, size: entry.size } };
  }
}

module.exports = { Vault, safeName, conflictName, sha256, MAX_BYTES, MAX_FILES, VERSION };
