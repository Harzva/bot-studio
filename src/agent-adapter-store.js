'use strict';

// The desktop host admits data-only adapters after a native review. This store
// installs no provider software and never imports executable JavaScript.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeManifest, createRegistry, MAX_MANIFEST_BYTES } = require('./agent-adapter-manifest');
const { assertHostCompatible } = require('./agent-adapter-package');
const SCHEMA = 'openbot.approved-agent-adapters/2';
const LEGACY_SCHEMA = 'openbot.approved-agent-adapters/1';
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
    this.records = []; this.warning = ''; this.busy = false; this.restartRequired = false; this.diskSchema = SCHEMA;
    try {
      if (!fs.existsSync(this.file)) return;
      this.checkDirectory();
      const saved = readFile(this.file, MAX, true);
      if (![SCHEMA, LEGACY_SCHEMA].includes(saved?.schema) || Object.keys(saved).some(key => !['schema', 'records'].includes(key)) ||
          !Array.isArray(saved.records) || saved.records.length > 50) throw fail('ADAPTER_CATALOG_INVALID', '适配器目录无效');
      const preflight = createRegistry({ builtinSpecs: runtime.CATALOG });
      const records = saved.records.map(record => {
        if (!record || Object.keys(record).some(key => !['manifest', 'sha256', ...(saved.schema === SCHEMA ? ['previous'] : [])].includes(key))) throw fail('ADAPTER_CATALOG_INVALID', '适配器记录无效');
        const manifest = normalizeManifest(record.manifest);
        assertHostCompatible(manifest);
        if (record.sha256 !== digest(manifest)) throw fail('ADAPTER_DIGEST_MISMATCH', '适配器摘要不匹配');
        preflight.register(manifest, { source: 'approved-local' });
        let previous;
        if (record.previous !== undefined) {
          const old = record.previous;
          if (!old || Object.keys(old).some(key => !['manifest', 'sha256'].includes(key))) throw fail('ADAPTER_CATALOG_INVALID', '适配器历史无效');
          const prior = normalizeManifest(old.manifest);
          if (prior.id !== manifest.id || old.sha256 !== digest(prior)) throw fail('ADAPTER_DIGEST_MISMATCH', '适配器历史摘要不匹配');
          previous = { manifest: prior, sha256: old.sha256 };
        }
        return { manifest, sha256: record.sha256, ...(previous ? { previous } : {}) };
      });
      // Admit only after the complete saved catalog passes; no partial recovery.
      for (const record of records) runtime.registerAdapter(record.manifest);
      this.records = records;
      this.diskSchema = saved.schema;
    } catch (_) { this.warning = '适配器目录未通过校验，已停用全部外部适配器；请先修复目录。'; }
  }
  checkDirectory(create = false) {
    if (create) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) {
      throw fail('ADAPTER_DIRECTORY_UNSAFE', '适配器目录必须为本人私有目录');
    }
  }
  async importFile(file, confirm, assertCurrent = () => {}) {
    assertCurrent();
    if (this.warning) throw fail('ADAPTER_RECOVERY_REQUIRED', this.warning);
    if (this.busy) throw fail('ADAPTER_IMPORT_BUSY', '已有适配器正在审核，请稍后重试');
    if (this.restartRequired) throw fail('ADAPTER_RESTART_REQUIRED', '适配包变更已保存，请正常重启后继续管理');
    if (typeof confirm !== 'function') throw fail('ADAPTER_REVIEW_REQUIRED', '导入适配器需要宿主确认');
    this.busy = true;
    try {
      const manifest = normalizeManifest(readFile(file, MAX_MANIFEST_BYTES));
      assertHostCompatible(manifest);
      const current = this.records.find(record => record.manifest.id === manifest.id);
      if (current) return await this.replaceReviewed(manifest, current, confirm, () => {
        assertCurrent();
        if (digest(normalizeManifest(readFile(file, MAX_MANIFEST_BYTES))) !== digest(manifest)) throw fail('ADAPTER_FILE_CHANGED', '适配器清单在审核期间变化，请重新导入');
      });
      const check = createRegistry({ builtinSpecs: this.runtime.CATALOG });
      check.register(manifest, { source: 'approved-local' });
      if (this.records.length >= 50) throw fail('ADAPTER_LIMIT', '已达到外部适配器数量上限');
      const record = { manifest, sha256: digest(manifest) };
      const reviewed = await confirm(structuredClone(record));
      if (reviewed !== true) return { cancelled: true };
      assertCurrent();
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
        if (JSON.stringify(saved) !== JSON.stringify({ schema: this.diskSchema, records: this.records })) throw fail('ADAPTER_CATALOG_CHANGED', '适配器目录已变化，请重启后核查');
      } else if (this.records.length) throw fail('ADAPTER_CATALOG_CHANGED', '适配器目录已变化，请重启后核查');
      // A private exclusive temporary file plus atomic rename preserves the old
      // approved catalog if serialization/write fails.
      const temporary = this.file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
      try {
        fs.writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, this.file);
      } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
      this.records = records;
      this.diskSchema = SCHEMA;
      try { this.runtime.registerAdapter(manifest); }
      catch (_) {
        // The disk transaction is already committed. Report its real outcome
        // and fence further changes instead of claiming the import rolled back.
        this.restartRequired = true;
        return { cancelled: false, id: manifest.id, sha256: record.sha256, restartRequired: true, activation: 'pending-restart' };
      }
      return { cancelled: false, id: manifest.id, sha256: record.sha256 };
    } finally { this.busy = false; }
  }
  writeReplacement(records) {
    const serialized = JSON.stringify({ schema: SCHEMA, records });
    if (Buffer.byteLength(serialized) > MAX) throw fail('ADAPTER_CATALOG_TOO_LARGE', '适配器目录超过上限');
    this.checkDirectory();
    const saved = readFile(this.file, MAX, true);
    if (JSON.stringify(saved) !== JSON.stringify({ schema: this.diskSchema, records: this.records })) throw fail('ADAPTER_CATALOG_CHANGED', '适配器目录已变化，请重新核查');
    const temporary = this.file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, serialized, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.file);
    } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
    this.records = records; this.diskSchema = SCHEMA; this.restartRequired = true;
  }
  async replaceReviewed(manifest, current, confirm, recheck = () => {}, operation = 'replace') {
    if (!manifest.packageVersion && operation !== 'rollback') throw fail('ADAPTER_PACKAGE_VERSION_REQUIRED', '替换适配包需要明确的包版本');
    const sha256 = digest(manifest);
    if (sha256 === current.sha256) return { cancelled: false, duplicate: true, id: manifest.id, sha256 };
    if (manifest.packageVersion === current.manifest.packageVersion) throw fail('ADAPTER_VERSION_CONFLICT', '同一包版本的内容发生变化，请使用新包版本');
    const check = createRegistry({ builtinSpecs: this.runtime.CATALOG.filter(spec => spec.id !== manifest.id) });
    check.register(manifest, { source: 'approved-local' });
    assertHostCompatible(manifest);
    if (await confirm(structuredClone({ manifest, sha256, previous: { manifest: current.manifest, sha256: current.sha256 }, operation,
      restartRequired: true })) !== true) return { cancelled: true };
    recheck();
    // Runtime remains on the approved old implementation until normal restart.
    // No session, task or binding is migrated in the middle of an execution.
    const replacement = { manifest, sha256, previous: { manifest: current.manifest, sha256: current.sha256 } };
    this.writeReplacement(this.records.map(record => record === current ? replacement : record));
    return { cancelled: false, id: manifest.id, sha256, restartRequired: true };
  }
  async rollback(id, expectedSha256, confirm) {
    if (this.warning) throw fail('ADAPTER_RECOVERY_REQUIRED', this.warning);
    if (this.busy || this.restartRequired) throw fail('ADAPTER_RESTART_REQUIRED', '请完成当前操作并正常重启后重试');
    if (typeof confirm !== 'function') throw fail('ADAPTER_REVIEW_REQUIRED', '回退需要宿主确认');
    const current = this.records.find(record => record.manifest.id === id);
    if (!current?.previous || current.sha256 !== expectedSha256) throw fail('ADAPTER_STALE_VERSION', '适配包版本已变化或没有可回退记录');
    this.busy = true;
    try { return await this.replaceReviewed(current.previous.manifest, current, confirm, undefined, 'rollback'); }
    finally { this.busy = false; }
  }
}
module.exports = { AgentAdapterStore, digest, SCHEMA, LEGACY_SCHEMA };
