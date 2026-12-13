'use strict';

// Pure Node change evidence for an already-authorized, isolated task
// workspace. This module never writes, never runs git or a shell, and never
// exposes file contents or absolute workspace paths. Any uncertainty about a
// node, the workspace identity or concurrent modification fails closed.
//
// API:
//   captureTaskWorkspace({ cwd, identity, budgets? }) -> trusted snapshot
//   compareTaskWorkspaces(before, after) -> persistent add/modify/delete projection
//   describeSchema() -> concise contract summary
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const SNAPSHOT_SCHEMA = 'openbot.task-workspace-snapshot/v1';
const CHANGE_SCHEMA = 'openbot.task-workspace-change/v1';
const IDENTITY_FIELDS = Object.freeze(['taskId', 'runId', 'botId', 'conversationId']);
const BUDGET_FIELDS = Object.freeze(['maxFiles', 'maxTotalBytes', 'maxDepth', 'maxNodes', 'maxRecordBytes']);
const SNAPSHOT_FIELDS = Object.freeze(['schema', 'identity', 'workspace', 'capturedAt', 'complete',
  'budgets', 'stats', 'excluded', 'entries', 'digest']);
const DEFAULT_BUDGETS = Object.freeze({
  maxFiles: 2000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxDepth: 16,
  maxNodes: 10000,
  maxRecordBytes: 4 * 1024 * 1024,
});
const HARD_BUDGETS = Object.freeze({
  maxFiles: 10000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxDepth: 32,
  maxNodes: 50000,
  maxRecordBytes: 16 * 1024 * 1024,
});
const MAX_PATH_BYTES = 4096;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const INPUT = 'TASK_WORKSPACE_INPUT';
const UNSAFE = 'TASK_WORKSPACE_UNSAFE';
const BUDGET = 'TASK_WORKSPACE_BUDGET';
const CHANGED = 'TASK_WORKSPACE_CHANGED';
const UNVERIFIABLE = 'TASK_WORKSPACE_UNVERIFIABLE';
const IDENTITY_MISMATCH = 'TASK_WORKSPACE_IDENTITY_MISMATCH';
const MISMATCH = 'TASK_WORKSPACE_MISMATCH';
const ERROR_CODES = Object.freeze({
  INPUT, UNSAFE, BUDGET, CHANGED, UNVERIFIABLE, IDENTITY_MISMATCH, MISMATCH,
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function fields(value, allowed, label, code = INPUT) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    fail(code, label + '包含无效字段');
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = stable(value[key]);
    return result;
  }
  return value;
}

const canonical = value => JSON.stringify(stable(value));
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;

function ns(stat, key) {
  const exact = stat[key + 'Ns'];
  if (typeof exact === 'bigint') return exact;
  const millis = stat[key + 'Ms'];
  return typeof millis === 'number' && Number.isFinite(millis) ? BigInt(Math.round(millis * 1e6)) : 0n;
}

function sameStat(a, b) {
  return sameInode(a, b) && a.mode === b.mode && a.size === b.size &&
    ns(a, 'mtime') === ns(b, 'mtime') && ns(a, 'ctime') === ns(b, 'ctime');
}

function fsError(error, label) {
  if (typeof error?.code === 'string' && error.code.startsWith('TASK_WORKSPACE_')) return error;
  const code = ['ELOOP', 'EACCES', 'EPERM'].includes(error?.code) ? UNSAFE : CHANGED;
  // Never retain the native fs error: it carries the absolute path.
  return Object.assign(new Error(label + '：' + (error?.code || '未知错误')), {
    code,
    syscall: typeof error?.syscall === 'string' ? error.syscall : undefined,
  });
}

function lstatSafe(name, label) {
  try { return fs.lstatSync(name, { bigint: true }); }
  catch (error) { throw fsError(error, label); }
}

function fstatSafe(fd, label) {
  try { return fs.fstatSync(fd, { bigint: true }); }
  catch (error) { throw fsError(error, label); }
}

function openDir(name) {
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) |
      (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isDirectory()) fail(UNSAFE, '工作目录必须是真实目录');
    return { fd, stat };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    throw fsError(error, '无法安全打开工作目录');
  }
}

function openFile(name) {
  let fd;
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
      (fs.constants.O_NONBLOCK || 0));
    return { fd, stat: fs.fstatSync(fd, { bigint: true }) };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    throw fsError(error, '无法安全打开工作文件');
  }
}

function readNames(name, remaining) {
  let handle;
  const names = [];
  try {
    handle = fs.opendirSync(name);
    let entry;
    while ((entry = handle.readSync()) !== null) {
      if (names.length >= remaining) fail(BUDGET, '被访问节点超过预算');
      names.push(entry.name);
    }
    return names;
  } catch (error) {
    throw fsError(error, '无法安全读取工作目录');
  } finally {
    if (handle) try { handle.closeSync(); } catch {}
  }
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/.test(value) &&
    !['__proto__', 'constructor', 'prototype'].includes(value);
}

function validateIdentity(value, code = INPUT) {
  fields(value, IDENTITY_FIELDS, '任务身份', code);
  for (const key of IDENTITY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, key) || !validId(value[key])) {
      fail(code, '任务身份字段无效：' + key);
    }
  }
  return { taskId: value.taskId, runId: value.runId, botId: value.botId, conversationId: value.conversationId };
}

function validateBudgets(value) {
  if (value === undefined) return { ...DEFAULT_BUDGETS };
  fields(value, BUDGET_FIELDS, '预算');
  const budgets = { ...DEFAULT_BUDGETS };
  for (const key of Object.keys(value)) {
    const size = value[key];
    if (!Number.isSafeInteger(size) || size < 0 || size > HARD_BUDGETS[key]) fail(INPUT, '预算无效：' + key);
    budgets[key] = size;
  }
  if (budgets.maxNodes < 1) fail(INPUT, 'maxNodes 至少为 1');
  if (budgets.maxRecordBytes < 1) fail(INPUT, 'maxRecordBytes 至少为 1');
  return budgets;
}

function validateSnapshotBudgets(value) {
  fields(value, BUDGET_FIELDS, '快照预算', UNVERIFIABLE);
  const budgets = {};
  for (const key of BUDGET_FIELDS) {
    const size = value[key];
    if (!Number.isSafeInteger(size) || size < 0 || size > HARD_BUDGETS[key]) {
      fail(UNVERIFIABLE, '快照预算无效：' + key);
    }
    budgets[key] = size;
  }
  if (budgets.maxNodes < 1 || budgets.maxRecordBytes < 1) fail(UNVERIFIABLE, '快照预算下限无效');
  return budgets;
}

function validatePathString(value, code) {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH_BYTES ||
      Buffer.byteLength(value, 'utf8') > MAX_PATH_BYTES || value.includes('\\') ||
      /[\0-\x1f\x7f]/.test(value) || value.startsWith('/') || value.endsWith('/')) {
    fail(code, '相对路径无效');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) fail(code, '相对路径无效');
  return value;
}

function isExcludedName(name) {
  if (name.startsWith('.')) return 'hidden';
  const lower = name.toLowerCase();
  if (lower === 'env' || lower.endsWith('.env')) return 'env';
  return null;
}

function isBlockedWorkspaceRoot(targetPath) {
  const norm = path.resolve(targetPath);
  if (norm === path.parse(norm).root) return true;
  if (/(?:^|\/)bot-benchmark-tmp(?:\/|$)/i.test(norm)) return true;
  if (/^\/Volumes(?:\/[^/]+)?$/i.test(norm)) return true;
  if (/^\/(?:System|Library|Applications)(?:\/|$)/i.test(norm)) return true;

  const home = path.resolve(os.homedir());
  let realHome = home;
  try { realHome = fs.realpathSync(home); } catch {}
  if (norm === home || norm === realHome) return true;

  const tmp = path.resolve(os.tmpdir());
  let realTmp = tmp;
  try { realTmp = fs.realpathSync(tmp); } catch {}
  const exactTempRoots = new Set(['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', tmp, realTmp]);
  if (exactTempRoots.has(norm)) return true;

  const underTmp = norm.startsWith(tmp + path.sep) || norm.startsWith(realTmp + path.sep);
  if (!underTmp && (
    norm === path.join(home, 'Library') || norm.startsWith(path.join(home, 'Library') + path.sep) ||
    norm === path.join(realHome, 'Library') || norm.startsWith(path.join(realHome, 'Library') + path.sep)
  )) {
    return true;
  }
  return false;
}

function physicalRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd || cwd.length > MAX_PATH_BYTES || cwd.includes('\0') ||
      !path.isAbsolute(cwd)) fail(INPUT, '工作目录必须是绝对路径');
  const resolved = path.resolve(cwd);
  if (resolved === path.parse(resolved).root) fail(INPUT, '工作目录不能是文件系统根目录');
  if (isBlockedWorkspaceRoot(resolved)) fail(INPUT, '工作目录不能是系统目录、用户主目录、临时根目录或卷根目录');
  let real;
  try { real = fs.realpathSync(resolved); }
  catch (error) { throw fsError(error, '工作目录不可用'); }
  if (real !== resolved) fail(UNSAFE, '工作目录必须是物理路径，不能包含符号链接');
  if (isBlockedWorkspaceRoot(real)) fail(INPUT, '工作目录不能是系统目录、用户主目录、临时根目录或卷根目录');
  const stat = lstatSafe(real, '工作目录');
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(UNSAFE, '工作目录必须是真实目录');
  return { root: real, stat };
}

function workspaceDigest(root, stat, platform = process.platform) {
  if (platform === 'darwin') {
    // APFS st.dev is a mount-session-local ID that drifts across macOS reboots/remounts.
    // Combining physical root + APFS inode + nanosecond birthtime remains stable across
    // reboots while still rejecting directory replacement (rename + mkdir gets new ino/birthtime).
    return sha256(JSON.stringify(['darwin', SNAPSHOT_SCHEMA, root, String(stat.ino),
      String(ns(stat, 'birthtime'))]));
  }
  return sha256(JSON.stringify([SNAPSHOT_SCHEMA, root, String(stat.dev), String(stat.ino),
    String(ns(stat, 'birthtime'))]));
}

function snapshotDigest(snapshot) {
  const entries = [...snapshot.entries].sort(byPath);
  return sha256(canonical({
    schema: snapshot.schema,
    identity: snapshot.identity,
    workspace: snapshot.workspace,
    capturedAt: snapshot.capturedAt,
    complete: snapshot.complete,
    budgets: snapshot.budgets,
    stats: snapshot.stats,
    excluded: snapshot.excluded,
    entries,
  }));
}

function readFile(name, relative, expected, budgets, state) {
  if (state.files.length + 1 > budgets.maxFiles) fail(BUDGET, '文件个数超过预算');
  const handle = openFile(name);
  try {
    const opened = handle.stat;
    if (!opened.isFile()) fail(UNSAFE, '工作区只允许普通文件');
    if (opened.nlink !== 1n) fail(UNSAFE, '工作区不允许硬链接');
    if (!sameStat(expected, opened)) fail(CHANGED, '文件在采集期间发生变化');
    const size = Number(opened.size);
    if (!Number.isSafeInteger(size) || size < 0) fail(BUDGET, '文件尺寸无法安全记录');
    if (state.bytes + size > budgets.maxTotalBytes) fail(BUDGET, '文件总字节超过预算');
    const buffer = fs.readFileSync(handle.fd);
    if (buffer.length !== size) fail(CHANGED, '文件在采集期间发生变化');
    const after = fstatSafe(handle.fd, '工作文件');
    if (!sameStat(opened, after)) fail(CHANGED, '文件在采集期间发生变化');
    const current = lstatSafe(name, '工作文件');
    if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1n ||
        !sameStat(after, current)) fail(CHANGED, '文件在采集期间被替换');
    state.bytes += size;
    return { path: relative, sha256: sha256(buffer), size };
  } finally {
    try { fs.closeSync(handle.fd); } catch {}
  }
}

function scanDirectory(dir, state, budgets, stack) {
  const isRoot = dir.fd === state.rootFd;
  try {
    const beforeLstat = lstatSafe(dir.abs, '工作目录');
    if (beforeLstat.isSymbolicLink() || !beforeLstat.isDirectory() || !sameInode(dir.stat, beforeLstat)) {
      fail(CHANGED, '工作目录在采集期间被替换');
    }
    const before = fstatSafe(dir.fd, '工作目录');
    if (!sameStat(dir.stat, before)) fail(CHANGED, '工作目录在采集期间发生变化');
    const remaining = budgets.maxNodes - state.nodes;
    const names = readNames(dir.abs, remaining);
    const after = fstatSafe(dir.fd, '工作目录');
    if (!sameStat(before, after)) fail(CHANGED, '工作目录在采集期间发生变化');
    const afterLstat = lstatSafe(dir.abs, '工作目录');
    if (afterLstat.isSymbolicLink() || !afterLstat.isDirectory() || !sameInode(dir.stat, afterLstat)) {
      fail(CHANGED, '工作目录在采集期间被替换');
    }
    state.nodes += names.length;
    state.dirs.push({ abs: dir.abs, stat: after });
    names.sort();
    for (const name of names) {
      const excluded = isExcludedName(name);
      if (excluded) {
        state.excluded[excluded] += 1;
        continue;
      }
      const relative = dir.rel ? dir.rel + '/' + name : name;
      validatePathString(relative, UNSAFE);
      const absolute = path.join(dir.abs, name);
      const stat = lstatSafe(absolute, '工作区条目');
      if (stat.isSymbolicLink()) fail(UNSAFE, '工作区不允许符号链接');
      if (stat.isDirectory()) {
        const depth = dir.depth + 1;
        if (depth > budgets.maxDepth) fail(BUDGET, '目录层数超过预算');
        const handle = openDir(absolute);
        try {
          if (!sameInode(stat, handle.stat)) fail(CHANGED, '目录在采集期间被替换');
          state.directories += 1;
          state.maxDepth = Math.max(state.maxDepth, depth);
          stack.push({ abs: absolute, rel: relative, depth, fd: handle.fd, stat: handle.stat });
        } catch (error) {
          try { fs.closeSync(handle.fd); } catch {}
          throw error;
        }
      } else if (stat.isFile()) {
        if (stat.nlink !== 1n) fail(UNSAFE, '工作区不允许硬链接');
        const entry = readFile(absolute, relative, stat, budgets, state);
        state.files.push(entry);
        state.recordBytes += Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
        if (state.recordBytes > budgets.maxRecordBytes) fail(BUDGET, '快照记录超过预算');
      } else {
        fail(UNSAFE, '工作区不允许特殊文件');
      }
    }
  } finally {
    if (!isRoot) try { fs.closeSync(dir.fd); } catch {}
  }
}

function verifyRoot(root, rootFd, rootStat, state) {
  const after = fstatSafe(rootFd, '工作目录');
  if (!sameStat(rootStat, after)) fail(CHANGED, '工作目录在采集期间发生变化');
  const current = lstatSafe(root, '工作目录');
  if (current.isSymbolicLink() || !current.isDirectory() || !sameInode(rootStat, current)) {
    fail(CHANGED, '工作目录在采集期间被替换');
  }
  for (const dir of state.dirs) {
    const latest = lstatSafe(dir.abs, '工作目录');
    if (latest.isSymbolicLink() || !latest.isDirectory() || !sameStat(dir.stat, latest)) {
      fail(CHANGED, '工作目录在采集期间被替换或修改');
    }
  }
}

function validateEntry(value, label) {
  fields(value, ['path', 'sha256', 'size'], label, UNVERIFIABLE);
  const relative = validatePathString(value.path, UNVERIFIABLE);
  if (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) {
    fail(UNVERIFIABLE, label + ' SHA-256 无效');
  }
  if (!Number.isSafeInteger(value.size) || value.size < 0) fail(UNVERIFIABLE, label + ' 尺寸无效');
  return { path: relative, sha256: value.sha256, size: value.size };
}

function validateSnapshot(value, label) {
  fields(value, SNAPSHOT_FIELDS, label, UNVERIFIABLE);
  if (value.schema !== SNAPSHOT_SCHEMA) fail(UNVERIFIABLE, label + ' schema 无效');
  if (value.complete !== true) fail(UNVERIFIABLE, label + ' 不完整，不能视为无变更');
  const identity = validateIdentity(value.identity, UNVERIFIABLE);
  fields(value.workspace, ['digest'], label + ' 工作区', UNVERIFIABLE);
  if (typeof value.workspace.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.workspace.digest)) {
    fail(UNVERIFIABLE, label + ' 工作区摘要无效');
  }
  if (typeof value.capturedAt !== 'string' || !ISO_TIME.test(value.capturedAt)) {
    fail(UNVERIFIABLE, label + ' 采集时间无效');
  }
  const budgets = validateSnapshotBudgets(value.budgets);
  fields(value.stats, ['files', 'directories', 'bytes', 'nodes', 'maxDepth'], label + ' 统计', UNVERIFIABLE);
  const stats = {};
  for (const key of ['files', 'directories', 'bytes', 'nodes', 'maxDepth']) {
    if (!Number.isSafeInteger(value.stats[key]) || value.stats[key] < 0) {
      fail(UNVERIFIABLE, label + ' 统计无效：' + key);
    }
    stats[key] = value.stats[key];
  }
  fields(value.excluded, ['hidden', 'env'], label + ' 排除统计', UNVERIFIABLE);
  const excluded = {};
  for (const key of ['hidden', 'env']) {
    if (!Number.isSafeInteger(value.excluded[key]) || value.excluded[key] < 0) {
      fail(UNVERIFIABLE, label + ' 排除统计无效：' + key);
    }
    excluded[key] = value.excluded[key];
  }
  if (!Array.isArray(value.entries) || value.entries.length > HARD_BUDGETS.maxFiles ||
      value.entries.length > budgets.maxFiles) fail(UNVERIFIABLE, label + ' 条目数量超过预算');
  const entries = value.entries.map((entry, index) => validateEntry(entry, label + ' 条目[' + index + ']'));
  entries.sort(byPath);
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index - 1].path === entries[index].path) fail(UNVERIFIABLE, label + ' 包含重复路径');
  }
  if (stats.files !== entries.length) fail(UNVERIFIABLE, label + ' 文件计数不一致');
  const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (!Number.isSafeInteger(bytes) || bytes !== stats.bytes) fail(UNVERIFIABLE, label + ' 字节计数不一致');
  if (stats.directories < 1 ||
      stats.nodes !== entries.length + stats.directories + excluded.hidden + excluded.env) {
    fail(UNVERIFIABLE, label + ' 节点计数不一致');
  }
  if (stats.files > budgets.maxFiles || stats.bytes > budgets.maxTotalBytes ||
      stats.nodes > budgets.maxNodes || stats.maxDepth > budgets.maxDepth) {
    fail(UNVERIFIABLE, label + ' 统计超过预算');
  }
  if (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)) {
    fail(UNVERIFIABLE, label + ' 摘要无效');
  }
  const expected = snapshotDigest({ ...value, entries });
  if (expected !== value.digest) fail(UNVERIFIABLE, label + ' 摘要不一致');
  return {
    identity,
    workspace: value.workspace.digest,
    capturedAt: value.capturedAt,
    budgets,
    stats,
    excluded,
    entries,
  };
}

function sameIdentity(a, b) {
  return IDENTITY_FIELDS.every(key => a[key] === b[key]);
}

function changeDigest(result) {
  return sha256(canonical({
    schema: result.schema,
    identity: result.identity,
    workspace: result.workspace,
    before: result.before,
    after: result.after,
    status: result.status,
    unchanged: result.unchanged,
    unverifiable: result.unverifiable,
    changed: result.changed,
    counts: result.counts,
  }));
}

function captureTaskWorkspace(input) {
  fields(input, ['cwd', 'identity', 'budgets'], '采集输入');
  if (!Object.prototype.hasOwnProperty.call(input, 'cwd')) fail(INPUT, '缺少工作目录');
  if (!Object.prototype.hasOwnProperty.call(input, 'identity')) fail(INPUT, '缺少任务身份');
  const identity = validateIdentity(input.identity);
  const budgets = validateBudgets(input.budgets);
  const { root, stat: rootLstat } = physicalRoot(input.cwd);
  const rootHandle = openDir(root);
  const rootFd = rootHandle.fd;
  const state = {
    files: [],
    bytes: 0,
    nodes: 1,
    directories: 1,
    maxDepth: 0,
    recordBytes: 0,
    excluded: { hidden: 0, env: 0 },
    dirs: [],
    rootFd,
  };
  const stack = [{ abs: root, rel: '', depth: 0, fd: rootFd, stat: rootHandle.stat }];
  try {
    if (!sameInode(rootLstat, rootHandle.stat)) fail(CHANGED, '工作目录在采集期间被替换');
    while (stack.length) scanDirectory(stack.pop(), state, budgets, stack);
    verifyRoot(root, rootFd, rootHandle.stat, state);
    state.files.sort(byPath);
    const snapshot = {
      schema: SNAPSHOT_SCHEMA,
      identity,
      workspace: { digest: workspaceDigest(root, rootHandle.stat) },
      capturedAt: new Date().toISOString(),
      complete: true,
      budgets,
      stats: {
        files: state.files.length,
        directories: state.directories,
        bytes: state.bytes,
        nodes: state.nodes,
        maxDepth: state.maxDepth,
      },
      excluded: state.excluded,
      entries: state.files,
    };
    snapshot.digest = snapshotDigest(snapshot);
    if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > budgets.maxRecordBytes) {
      fail(BUDGET, '快照记录超过预算');
    }
    return snapshot;
  } finally {
    for (const dir of stack) if (dir.fd !== rootFd) try { fs.closeSync(dir.fd); } catch {}
    try { fs.closeSync(rootFd); } catch {}
  }
}

function compareTaskWorkspaces(before, after) {
  const left = validateSnapshot(before, 'before');
  const right = validateSnapshot(after, 'after');
  if (!sameIdentity(left.identity, right.identity)) {
    fail(IDENTITY_MISMATCH, '前后快照任务身份不一致');
  }
  if (left.workspace !== right.workspace) {
    fail(MISMATCH, '前后快照不是同一个实际隔离工作区');
  }
  const previous = new Map(left.entries.map(entry => [entry.path, entry]));
  const current = new Map(right.entries.map(entry => [entry.path, entry]));
  const added = [];
  const modified = [];
  const deleted = [];
  let unchanged = 0;
  for (const [relative, entry] of current) {
    const old = previous.get(relative);
    if (!old) {
      added.push({ path: relative, sha256: entry.sha256, size: entry.size });
    } else if (old.sha256 !== entry.sha256 || old.size !== entry.size) {
      modified.push({
        path: relative,
        beforeSha256: old.sha256,
        afterSha256: entry.sha256,
        beforeSize: old.size,
        afterSize: entry.size,
      });
    } else {
      unchanged += 1;
    }
  }
  for (const [relative, entry] of previous) {
    if (!current.has(relative)) deleted.push({ path: relative, sha256: entry.sha256, size: entry.size });
  }
  added.sort(byPath);
  modified.sort(byPath);
  deleted.sort(byPath);
  const status = added.length || modified.length || deleted.length ? 'changed' : 'unchanged';
  const result = {
    schema: CHANGE_SCHEMA,
    identity: left.identity,
    workspace: { digest: left.workspace },
    before: { capturedAt: left.capturedAt, digest: before.digest, stats: left.stats, excluded: left.excluded },
    after: { capturedAt: right.capturedAt, digest: after.digest, stats: right.stats, excluded: right.excluded },
    status,
    unchanged: { count: unchanged },
    unverifiable: { count: 0, reasons: [] },
    changed: { added, modified, deleted },
    counts: {
      added: added.length,
      modified: modified.length,
      deleted: deleted.length,
      unchanged,
      filesBefore: left.entries.length,
      filesAfter: right.entries.length,
    },
  };
  result.digest = changeDigest(result);
  return result;
}

function describeSchema() {
  return {
    snapshot: SNAPSHOT_SCHEMA,
    change: CHANGE_SCHEMA,
    identity: [...IDENTITY_FIELDS],
    snapshotFields: [...SNAPSHOT_FIELDS],
    entryFields: ['path', 'sha256', 'size'],
    changeFields: ['schema', 'identity', 'workspace', 'before', 'after', 'status',
      'unchanged', 'unverifiable', 'changed', 'counts', 'digest'],
    changedFields: ['added', 'modified', 'deleted'],
    modifiedFields: ['path', 'beforeSha256', 'afterSha256', 'beforeSize', 'afterSize'],
    statuses: ['changed', 'unchanged'],
    errors: Object.values(ERROR_CODES),
    budgets: { ...DEFAULT_BUDGETS },
    hardBudgets: { ...HARD_BUDGETS },
    exclusions: ['names beginning with "."', 'names equal to "env"', 'names ending with ".env"'],
    guarantees: [
      'relative paths only; no file content or absolute workspace path',
      'symbolic links, hard links and special files fail closed',
      'incomplete or unverifiable snapshots never compare as unchanged',
      'same task identity and same physical workspace are required',
      'directory replacement or concurrent modification fails closed',
    ],
  };
}

module.exports = {
  captureTaskWorkspace,
  compareTaskWorkspaces,
  describeSchema,
  SNAPSHOT_SCHEMA,
  CHANGE_SCHEMA,
  DEFAULT_BUDGETS,
  HARD_BUDGETS,
  ERROR_CODES,
  isExcludedName,
};
