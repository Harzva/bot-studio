'use strict';

// The desktop host admits data-only adapters after a native review. This store
// installs no provider software and never imports executable JavaScript.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeManifest, createRegistry, MAX_MANIFEST_BYTES } = require('./agent-adapter-manifest');
const SCHEMA = 'openbot.approved-agent-adapters/1';
const digest = manifest => crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const MAX = 1024 * 1024;
function readFile(file, maximum, privateFile = false) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum ||
      (privateFile && process.getuid && (before.uid !== process.getuid() || before.mode & 0o077))) {
    throw fail('ADAPTER_FILE_UNSAFE', '适配器清单必须是有限大小的普通文件');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (before.ino !== opened.ino || before.dev !== opened.dev || !opened.isFile()) throw fail('ADAPTER_FILE_CHANGED', '适配器文件已变化，请重新选择');
    const bytes = Buffer.alloc(maximum + 1); let count = 0, n;
    while (count < bytes.length && (n = fs.readSync(fd, bytes, count, bytes.length - count, null))) count += n;
    const after = fs.lstatSync(file);
    if (count > maximum || after.ino !== before.ino || after.dev !== before.dev || after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
      throw fail('ADAPTER_FILE_CHANGED', '适配器文件已变化或超过上限，请重新选择');
    }
    try { return JSON.parse(bytes.subarray(0, count).toString('utf8')); }
    catch (_) { throw fail('ADAPTER_JSON_INVALID', '适配器清单必须是有效 JSON'); }
  } finally { fs.closeSync(fd); }
}
class AgentAdapterStore {
  constructor({ dir, runtime }) {
    this.dir = dir; this.runtime = runtime; this.file = path.join(dir, 'approved.json');
    this.records = []; this.warning = ''; this.busy = false;
    try {
      if (!fs.existsSync(this.file)) return;
      this.checkDirectory();
      const saved = readFile(this.file, MAX, true);
      if (saved?.schema !== SCHEMA || Object.keys(saved).some(key => !['schema', 'records'].includes(key)) ||
          !Array.isArray(saved.records) || saved.records.length > 50) throw fail('ADAPTER_CATALOG_INVALID', '适配器目录无效');
      const preflight = createRegistry({ builtinSpecs: runtime.CATALOG });
      const records = saved.records.map(record => {
        if (!record || Object.keys(record).some(key => !['manifest', 'sha256'].includes(key))) throw fail('ADAPTER_CATALOG_INVALID', '适配器记录无效');
        const manifest = normalizeManifest(record.manifest);
        if (record.sha256 !== digest(manifest)) throw fail('ADAPTER_DIGEST_MISMATCH', '适配器摘要不匹配');
        preflight.register(manifest, { source: 'approved-local' });
        return { manifest, sha256: record.sha256 };
      });
      // Admit only after the complete saved catalog passes; no partial recovery.
      for (const record of records) runtime.registerAdapter(record.manifest);
      this.records = records;
    } catch (_) { this.warning = '适配器目录未通过校验，已停用全部外部适配器；请先修复目录。'; }
  }
  checkDirectory(create = false) {
    if (create) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) {
      throw fail('ADAPTER_DIRECTORY_UNSAFE', '适配器目录必须为本人私有目录');
    }
  }
  async importFile(file, confirm) {
    if (this.warning) throw fail('ADAPTER_RECOVERY_REQUIRED', this.warning);
    if (this.busy) throw fail('ADAPTER_IMPORT_BUSY', '已有适配器正在审核，请稍后重试');
    if (typeof confirm !== 'function') throw fail('ADAPTER_REVIEW_REQUIRED', '导入适配器需要宿主确认');
    this.busy = true;
    try {
      const manifest = normalizeManifest(readFile(file, MAX_MANIFEST_BYTES));
      const check = createRegistry({ builtinSpecs: this.runtime.CATALOG });
      check.register(manifest, { source: 'approved-local' });
      if (this.records.length >= 50) throw fail('ADAPTER_LIMIT', '已达到外部适配器数量上限');
      const record = { manifest, sha256: digest(manifest) };
      const reviewed = await confirm(structuredClone(record));
      if (reviewed !== true) return { cancelled: true };
      const latest = normalizeManifest(readFile(file, MAX_MANIFEST_BYTES));
      if (digest(latest) !== record.sha256) throw fail('ADAPTER_FILE_CHANGED', '适配器清单在审核期间变化，请重新导入');
      // The confirmation cannot replace the manifest that was displayed.
      createRegistry({ builtinSpecs: this.runtime.CATALOG }).register(manifest, { source: 'approved-local' });
      const records = [...this.records, record];
      const serialized = JSON.stringify({ schema: SCHEMA, records });
      if (Buffer.byteLength(serialized) > MAX) throw fail('ADAPTER_CATALOG_TOO_LARGE', '适配器目录总大小超过上限，未保存或注册本次清单');
      this.checkDirectory(true);
      if (fs.existsSync(this.file)) {
        const saved = readFile(this.file, MAX, true);
        if (JSON.stringify(saved) !== JSON.stringify({ schema: SCHEMA, records: this.records })) throw fail('ADAPTER_CATALOG_CHANGED', '适配器目录已变化，请重启后核查');
      } else if (this.records.length) throw fail('ADAPTER_CATALOG_CHANGED', '适配器目录已变化，请重启后核查');
      // A private exclusive temporary file plus atomic rename preserves the old
      // approved catalog if serialization/write fails.
      const temporary = this.file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
      try {
        fs.writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, this.file);
      } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
      this.runtime.registerAdapter(manifest);
      this.records = records;
      return { cancelled: false, id: manifest.id, sha256: record.sha256 };
    } finally { this.busy = false; }
  }
}
module.exports = { AgentAdapterStore, digest, SCHEMA };
