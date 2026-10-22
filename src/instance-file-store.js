'use strict';

// Managed, private text files for a stable workspace instance. The organization
// host owns the lock and authorization; no paths or class file indexes enter it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./persistence');

const SCHEMA = 'openbot.instance-files/1';
const LIMITS = Object.freeze({ fileBytes: 256 * 1024, files: 100, bytes: 8 * 1024 * 1024,
  entries: 1000, manifestBytes: 1024 * 1024 });
const UUID = 'instance_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const BLOB = /^[a-f0-9]{64}-[0-9a-f]{32}\.txt$/;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function fail(code, message, extra) { throw Object.assign(new Error(message), { code, ...extra }); }
function invalid(message) { fail('INSTANCE_FILES_INVALID', message); }
function object(value, keys, required = keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid('实例文件参数必须为普通数据对象。');
  const d = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(d).some(k => typeof k !== 'string' || !keys.includes(k) || !Object.hasOwn(d[k], 'value')) ||
      required.some(k => !Object.hasOwn(d, k))) invalid('实例文件参数含有不支持或缺失的字段。');
  return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.value]));
}
function array(value, max) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) invalid('实例文件列表无效或超过上限。');
  return Array.from({ length: value.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(value, i);
    if (!d || !Object.hasOwn(d, 'value')) invalid('实例文件列表不能包含空项或访问器。');
    return d.value;
  });
}
function instanceId(value) {
  if (typeof value !== 'string' || !new RegExp('^' + UUID + '$').test(value)) invalid('需要宿主验证的稳定实例标识。');
  return value;
}
function name(value) {
  if (typeof value !== 'string' || !value || value.length > 120 || Buffer.byteLength(value) > 240 ||
      value.trim() !== value || value.normalize('NFC') !== value || value.startsWith('.') || value.endsWith('.') ||
      /[\/\\<>:"|?*\u0000-\u001f\u007f]/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(value)) {
    invalid('文件名须为不含路径或控制字符的普通名称（最多120字）。');
  }
  return value;
}
function integer(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid('实例文件版本无效。');
  return value;
}
function bytes(value) {
  if (typeof value !== 'string' || value.includes('\0')) invalid('实例文件只接受不含NUL的UTF-8文本。');
  const data = Buffer.from(value, 'utf8');
  if (data.toString('utf8') !== value) invalid('实例文件不能含无效Unicode字符。');
  if (data.length > LIMITS.fileBytes) fail('INSTANCE_FILES_LIMIT', '单个实例文本文件不能超过256 KiB。');
  return data;
}
function exists(file) {
  try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function stamp(stat) { return stat && [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'); }
function privateDir(dir, create = false) {
  let s = exists(dir), created = false;
  if (!s && create) { fs.mkdirSync(dir, { mode: 0o700 }); s = exists(dir); created = true; }
  if (!s || !s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077)) {
    fail('INSTANCE_FILES_UNSAFE_FILE', '实例文件目录必须是本人拥有的私有普通目录。');
  }
  if (created) syncDir(path.dirname(dir));
  return s;
}
function regular(file) {
  const s = exists(file);
  if (s && (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o077))) {
    fail('INSTANCE_FILES_UNSAFE_FILE', '实例资料拒绝链接、共享权限及非普通文件。');
  }
  return s;
}
function readBytes(file, max) {
  const before = regular(file);
  if (!before || before.size > max) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件缺失或超过大小上限。');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const pinned = fs.fstatSync(fd);
    if (stamp(pinned) !== stamp(before)) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件读取期间已变化。');
    // One extra byte detects growth without allocating the full per-file cap
    // for every small text file inspected at an execution boundary.
    const buffer = Buffer.alloc(Math.min(max + 1, before.size + 1));
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > max || length !== before.size || stamp(fs.fstatSync(fd)) !== stamp(before) || stamp(regular(file)) !== stamp(before)) {
      fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件读取未确认。');
    }
    return buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
}
function blobMeta(value) {
  const r = object(value, ['blob', 'bytes', 'sha256']);
  if (typeof r.blob !== 'string' || !BLOB.test(r.blob) || !/^[a-f0-9]{64}$/.test(r.sha256) || !r.blob.startsWith(r.sha256 + '-')) {
    invalid('实例文件内容引用无效。');
  }
  integer(r.bytes);
  if (r.bytes > LIMITS.fileBytes) invalid('实例文件内容引用超过上限。');
  return r;
}
function normalize(raw, expectedId) {
  const d = object(raw, ['schema', 'instanceId', 'revision', 'files', 'retired']);
  if (d.schema !== SCHEMA || instanceId(d.instanceId) !== expectedId) invalid('实例文件索引身份不一致。');
  const rev = integer(d.revision), seen = new Set(), blobs = new Set();
  const files = array(d.files, LIMITS.entries).map(value => {
    const r = object(value, ['name', 'revision', 'deleted', 'blob', 'bytes', 'sha256']);
    name(r.name); integer(r.revision, 1);
    const key = r.name.toLocaleLowerCase('en-US');
    if (seen.has(key) || r.revision > rev || typeof r.deleted !== 'boolean') invalid('实例文件名称或版本关系重复/无效。');
    seen.add(key);
    if (r.deleted) {
      if (r.blob !== null || r.sha256 !== null || r.bytes !== 0) invalid('删除标记不能包含内容引用。');
    } else {
      blobMeta({ blob: r.blob, bytes: r.bytes, sha256: r.sha256 });
      if (blobs.has(r.blob)) invalid('实例文件内容引用重复。');
      blobs.add(r.blob);
    }
    return r;
  });
  const retired = array(d.retired, LIMITS.files).map(blobMeta);
  for (const r of retired) { if (blobs.has(r.blob)) invalid('实例文件退休内容引用重复。'); blobs.add(r.blob); }
  if (files.filter(r => !r.deleted).length > LIMITS.files || files.reduce((n, r) => n + r.bytes, 0) > LIMITS.bytes ||
      (files.length === 0) !== (rev === 0) || !files.length && retired.length) invalid('实例文件索引容量或版本关系无效。');
  return { schema: SCHEMA, instanceId: expectedId, revision: rev, files, retired };
}
function publicEntry(r) { return { name: r.name, revision: r.revision, bytes: r.bytes, sha256: r.sha256 }; }
function syncDir(dir) { const fd = fs.openSync(dir, fs.constants.O_RDONLY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

function openInstanceFileStore({ home, assertOpen = () => {}, persist = writeJson } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0') || typeof assertOpen !== 'function' || typeof persist !== 'function') {
    invalid('实例文件存储需要固定绝对目录与同步宿主检查。');
  }
  const initiallyAllowed = assertOpen();
  if (initiallyAllowed && typeof initiallyAllowed.then === 'function') {
    Promise.resolve(initiallyAllowed).catch(() => {}); invalid('实例文件宿主检查必须同步完成。');
  }
  const root = path.join(home, 'instance-files'), homeStat = privateDir(home);
  const rootStat = privateDir(root, true), records = new Map();
  let closed = false, sealed = false;
  function ready() {
    if (closed) fail('INSTANCE_FILES_CLOSED', '实例文件存储已关闭。');
    if (sealed) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件存储已封闭，请核查资料后重开。');
    const allowed = assertOpen();
    if (allowed && typeof allowed.then === 'function') { Promise.resolve(allowed).catch(() => {}); invalid('实例文件宿主检查必须同步完成。'); }
    try {
      const h = privateDir(home), r = privateDir(root);
      if (h.dev !== homeStat.dev || h.ino !== homeStat.ino || r.dev !== rootStat.dev || r.ino !== rootStat.ino) {
        throw new Error('root replaced');
      }
    } catch (e) {
      sealed = true;
      if (e.code === 'INSTANCE_FILES_UNSAFE_FILE') throw e;
      fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件根目录已在宿主之外变化。');
    }
  }
  function manifestValue(file, id) { return normalize(JSON.parse(readBytes(file, LIMITS.manifestBytes).toString('utf8')), id); }
  function capture(r) {
    r.mainStamp = stamp(regular(r.file)); r.backupStamp = stamp(regular(r.file + '.bak'));
    r.backupHash = r.backupStamp ? hash(readBytes(r.file + '.bak', LIMITS.manifestBytes)) : null;
  }
  function verifyBlob(r, ref, optional = false) {
    const file = path.join(r.filesDir, ref.blob), s = regular(file);
    if (!s && optional) return false;
    if (!s) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件内容缺失，未恢复旧版本。');
    const data = readBytes(file, LIMITS.fileBytes);
    if (data.length !== ref.bytes || hash(data) !== ref.sha256 || data.toString('utf8').includes('\0') ||
        !Buffer.from(data.toString('utf8'), 'utf8').equals(data)) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件内容与索引不一致。');
    return data;
  }
  function verify(r) {
    ready();
    if (r.sealed) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '本实例文件存储已封闭，请核查后重开。');
    try {
      const dir = privateDir(r.dir), files = privateDir(r.filesDir);
      if (dir.dev !== r.dirStat.dev || dir.ino !== r.dirStat.ino || files.dev !== r.filesStat.dev || files.ino !== r.filesStat.ino) throw new Error('directory replaced');
      if (stamp(regular(r.file)) !== r.mainStamp || stamp(regular(r.file + '.bak')) !== r.backupStamp ||
          (r.mainStamp && JSON.stringify(manifestValue(r.file, r.id)) !== JSON.stringify(r.state)) ||
          (r.backupStamp && hash(readBytes(r.file + '.bak', LIMITS.manifestBytes)) !== r.backupHash)) throw new Error('manifest changed');
      const allowed = new Set(r.state.files.filter(f => !f.deleted).map(f => f.blob).concat(r.state.retired.map(f => f.blob)));
      if (fs.readdirSync(r.dir).some(n => !['files', 'manifest.json', 'manifest.json.bak'].includes(n)) ||
          fs.readdirSync(r.filesDir).some(n => !allowed.has(n))) throw new Error('unmanaged file');
      for (const ref of r.state.files) if (!ref.deleted) verifyBlob(r, ref);
      for (const ref of r.state.retired) verifyBlob(r, ref, true);
      return true;
    } catch (e) {
      r.sealed = true;
      if (e.code === 'INSTANCE_FILES_UNSAFE_FILE') throw e;
      fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件被外部修改或无法确认；未扫描导入或恢复备份。');
    }
  }
  function load(id) {
    ready(); instanceId(id);
    if (records.has(id)) { const r = records.get(id); verify(r); return r; }
    const dir = path.join(root, id), dirStat = privateDir(dir, true), filesDir = path.join(dir, 'files');
    const filesStat = privateDir(filesDir, true), file = path.join(dir, 'manifest.json');
    const main = regular(file), backup = regular(file + '.bak');
    if (!main && backup) fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件主索引缺失但备份存在，未自动恢复。');
    let state;
    try { state = main ? manifestValue(file, id) : { schema: SCHEMA, instanceId: id, revision: 0, files: [], retired: [] }; }
    catch (_) { fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件索引损坏，未自动恢复。'); }
    const r = { id, dir, dirStat, filesDir, filesStat, file, state, sealed: false };
    capture(r); records.set(id, r); verify(r); return r;
  }
  function find(r, supplied) {
    const clean = name(supplied), found = r.state.files.find(f => f.name.toLocaleLowerCase('en-US') === clean.toLocaleLowerCase('en-US'));
    if (found && found.name !== clean) fail('INSTANCE_FILES_NAME_CONFLICT', '文件名与已有名称仅大小写不同，请使用原名称。');
    return found;
  }
  function collect(r) {
    // Only explicitly recorded obsolete blobs can be removed. Never adopt or
    // delete unknown directory entries on a scan.
    for (const ref of r.state.retired) {
      if (!verifyBlob(r, ref, true)) continue;
      fs.unlinkSync(path.join(r.filesDir, ref.blob));
    }
    syncDir(r.filesDir);
  }
  function commit(r, next) {
    try {
      // The fresh immutable blob is temporarily not in the previous manifest.
      // Full verification happened before creation; recheck directory identity
      // and the old manifest before its single atomic pointer switch.
      ready();
      const ds = privateDir(r.dir), bs = privateDir(r.filesDir);
      if (ds.ino !== r.dirStat.ino || ds.dev !== r.dirStat.dev || bs.ino !== r.filesStat.ino || bs.dev !== r.filesStat.dev ||
          stamp(regular(r.file)) !== r.mainStamp || stamp(regular(r.file + '.bak')) !== r.backupStamp ||
          (r.mainStamp && JSON.stringify(manifestValue(r.file, r.id)) !== JSON.stringify(r.state))) throw new Error('commit changed');
      const saved = persist(r.file, next);
      if (saved && typeof saved.then === 'function') { Promise.resolve(saved).catch(() => {}); throw new Error('async persistence'); }
      syncDir(r.dir);
      if (JSON.stringify(manifestValue(r.file, r.id)) !== JSON.stringify(next)) throw new Error('readback mismatch');
      r.state = next; capture(r); verify(r);
    } catch (e) {
      r.sealed = true;
      // A blob may already be referenced by an uncertain manifest commit.
      // Keep it for inspection and never replay the mutation automatically.
      fail('INSTANCE_FILES_RECOVERY_REQUIRED', '实例文件写入未确认，已停止访问；请核对实际资料，勿自动重试。',
        { commitState: 'unconfirmed', readbackRequired: true });
    }
    let cleanupPending = false;
    try { collect(r); verify(r); } catch (_) { cleanupPending = true; }
    return cleanupPending ? { cleanupPending: true } : {};
  }
  function prepareWrite(r) {
    verify(r);
    try { collect(r); }
    catch (_) { fail('INSTANCE_FILES_CLEANUP_REQUIRED', '先前内容清理未完成，暂不继续写入。'); }
    verify(r);
    if (r.state.revision === Number.MAX_SAFE_INTEGER) fail('INSTANCE_FILES_LIMIT', '实例文件索引版本已达上限。');
  }
  function list(id) {
    const r = load(id);
    return { revision: r.state.revision, files: r.state.files.filter(f => !f.deleted).map(publicEntry),
      tombstones: r.state.files.filter(f => f.deleted).map(f => ({ name: f.name, revision: f.revision, deleted: true })) };
  }
  function read(input) {
    const args = object(input, ['instanceId', 'name']), r = load(instanceId(args.instanceId)), f = find(r, args.name);
    if (!f || f.deleted) fail('INSTANCE_FILES_NOT_FOUND', '本实例没有这个文件。');
    const content = verifyBlob(r, f).toString('utf8'); verify(r);
    return { ...publicEntry(f), content };
  }
  function write(input) {
    const args = object(input, ['instanceId', 'name', 'content', 'expectedRevision']);
    const clean = name(args.name), data = bytes(args.content), expectedRevision = integer(args.expectedRevision), r = load(instanceId(args.instanceId));
    const found = find(r, clean);
    if ((found?.revision || 0) !== expectedRevision) fail('STALE_REVISION', '实例文件已更新或删除，请重新读取后编辑。');
    if (found?.revision === Number.MAX_SAFE_INTEGER) fail('INSTANCE_FILES_LIMIT', '实例文件版本已达上限。');
    if (!found && r.state.files.length >= LIMITS.entries) fail('INSTANCE_FILES_LIMIT', '实例文件名称记录已达上限。');
    const live = r.state.files.filter(f => !f.deleted && f !== found);
    if (live.length >= LIMITS.files || live.reduce((n, f) => n + f.bytes, 0) + data.length > LIMITS.bytes) fail('INSTANCE_FILES_LIMIT', '实例最多100个文件、8 MiB有效内容。');
    prepareWrite(r);
    const sha256 = hash(data), blob = sha256 + '-' + crypto.randomBytes(16).toString('hex') + '.txt';
    const f = { name: clean, revision: (found?.revision || 0) + 1, deleted: false, blob, bytes: data.length, sha256 };
    const next = normalize({ schema: SCHEMA, instanceId: r.id, revision: r.state.revision + 1,
      files: [...r.state.files.filter(x => x !== found), f], retired: found && !found.deleted ? [{ blob: found.blob, bytes: found.bytes, sha256: found.sha256 }] : [] }, r.id);
    const destination = path.join(r.filesDir, blob);
    let fd, created = false;
    try {
      fd = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      created = true;
      fs.writeFileSync(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; syncDir(r.filesDir);
      verifyBlob(r, f);
    } catch (e) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
      // Only remove our exclusive new name while both directory identities
      // still match. Otherwise stop without touching a replacement directory.
      try {
        const ds = privateDir(r.filesDir);
        if (created && ds.dev === r.filesStat.dev && ds.ino === r.filesStat.ino) fs.unlinkSync(destination);
      } catch (_) {}
      fail('INSTANCE_FILES_WRITE_FAILED', '实例文件内容尚未提交，请检查本地存储。', { committed: false });
    }
    const warning = commit(r, next);
    return { ...publicEntry(f), content: args.content, committed: true, ...warning };
  }
  function remove(input) {
    const args = object(input, ['instanceId', 'name', 'expectedRevision']), r = load(instanceId(args.instanceId)), found = find(r, args.name);
    const expectedRevision = integer(args.expectedRevision);
    if (!found || found.deleted) fail('INSTANCE_FILES_NOT_FOUND', '本实例没有这个文件。');
    if (found.revision !== expectedRevision) fail('STALE_REVISION', '实例文件已更新，请重新读取后删除。');
    if (found.revision === Number.MAX_SAFE_INTEGER) fail('INSTANCE_FILES_LIMIT', '实例文件版本已达上限。');
    prepareWrite(r);
    const f = { name: found.name, revision: found.revision + 1, deleted: true, blob: null, bytes: 0, sha256: null };
    const next = normalize({ schema: SCHEMA, instanceId: r.id, revision: r.state.revision + 1,
      files: r.state.files.map(x => x === found ? f : x), retired: [{ blob: found.blob, bytes: found.bytes, sha256: found.sha256 }] }, r.id);
    const warning = commit(r, next);
    return { name: found.name, removed: true, revision: f.revision, committed: true, ...warning };
  }
  return Object.freeze({ list, read, write, remove,
    snapshotRevision(id) { return load(id).state.revision; },
    assertIntact(id) { return verify(load(id)); },
    close() { closed = true; records.clear(); } });
}

module.exports = { SCHEMA, LIMITS, openInstanceFileStore };
