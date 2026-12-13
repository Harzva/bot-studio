'use strict';

// Locate and verify native Antigravity sessions strictly through owned metadata
// (`conversation_summaries.db` + `conversations/<uuid>.db` `trajectory_meta`)
// via read-only staged copies. Credentials and message bodies never participate
// in identity verification, and source directories are never opened by SQLite.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { readOnlyFiles: { ownedFile, openDb } } = require('./codex-history/index.cjs');
const { sameDevInoIdentity } = require('./fs-identity');
const { antigravitySourceDescriptors } = require('./antigravity-conversation-imports');

const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const identity = stat => stat.dev + ':' + stat.ino;
const sourceIdentity = home => 'agy-source-' + createHash('sha256').update(home).digest('hex').slice(0, 32);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validAbsolute(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value) && !value.includes('\0');
}

function sameFileDevInoIdentity(saved, liveStat, platform = process.platform) {
  if (typeof saved !== 'string' || !saved || !liveStat) return false;
  if (typeof liveStat.isSymbolicLink === 'function' && liveStat.isSymbolicLink()) return false;
  if (typeof liveStat.isFile !== 'function' || !liveStat.isFile()) return false;
  const parts = saved.split(':');
  if (parts.length !== 2) return false;
  const [dev, ino] = parts;
  if (!/^\d+$/.test(dev) || !/^\d+$/.test(ino) || ino === '0') return false;
  if (String(liveStat.ino) !== ino) return false;
  if (platform === 'darwin') return true;
  return String(liveStat.dev) === dev;
}

function matchAllowedAntigravityDescriptor(candidate, env = process.env, userHome, platform = process.platform) {
  if (!validAbsolute(candidate)) return null;
  const resolvedCandidate = path.resolve(candidate);
  const descriptors = antigravitySourceDescriptors(env, userHome, platform);
  for (const desc of descriptors) {
    if (path.resolve(desc.path) === resolvedCandidate) return desc;
    try {
      if (fs.existsSync(desc.path) && fs.realpathSync(desc.path) === resolvedCandidate) {
        return { ...desc, path: resolvedCandidate };
      }
    } catch (_) {}
  }
  return null;
}

function isAllowedAntigravityHome(candidate, env = process.env, userHome, platform = process.platform) {
  return Boolean(matchAllowedAntigravityDescriptor(candidate, env, userHome, platform));
}

function ownedDirectory(directory) {
  let stat;
  try {
    stat = fs.lstatSync(directory, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') fail('AGY_NATIVE_SOURCE_UNAVAILABLE', '找不到 Antigravity 原生会话目录');
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== directory ||
      (stat.mode & 0o022n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid()))) {
    fail('AGY_NATIVE_SOURCE_UNSAFE', 'Antigravity 原生会话的来源目录不安全');
  }
  return stat;
}

function ownedRegularFile(filePath, { allowMissing = false } = {}) {
  let st;
  try {
    st = ownedFile(filePath);
  } catch (error) {
    if (error.code === 'CODEX_HISTORY_SOURCE_MISSING') {
      if (allowMissing) return null;
      fail('AGY_NATIVE_SOURCE_UNAVAILABLE', '找不到原 Antigravity 会话记录');
    }
    if (error.code === 'CODEX_HISTORY_UNSAFE_SOURCE') {
      fail('AGY_NATIVE_SOURCE_UNSAFE', 'Antigravity 原生会话记录的来源不安全');
    }
    throw error;
  }
  if (st.mode & 0o022) {
    fail('AGY_NATIVE_SOURCE_UNSAFE', 'Antigravity 原生会话记录的文件权限不安全');
  }
  if (st.size > MAX_DATABASE_BYTES) {
    fail('AGY_NATIVE_SOURCE_UNAVAILABLE', 'Antigravity 原生会话记录超过大小上限');
  }
  return fs.lstatSync(filePath, { bigint: true });
}

function decodeCanonicalCwd(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
  let arr;
  try {
    arr = JSON.parse(rawJson);
  } catch (_) {
    return null;
  }
  if (!Array.isArray(arr)) return null;
  for (const uri of arr) {
    if (typeof uri !== 'string' || !uri) continue;
    let local = null;
    if (uri.startsWith('file://')) {
      try { local = fileURLToPath(uri); } catch (_) { local = null; }
    } else if (validAbsolute(uri)) {
      local = uri;
    }
    if (!local || !validAbsolute(local)) continue;
    try {
      const real = fs.realpathSync(local);
      if (fs.statSync(real).isDirectory()) return real;
    } catch (_) {}
  }
  return null;
}

function checkedSource(read) {
  try {
    return read();
  } catch (error) {
    if (error?.code?.startsWith('AGY_NATIVE_SOURCE_')) throw error;
    if (error?.code === 'CODEX_HISTORY_UNSAFE_SOURCE') {
      fail('AGY_NATIVE_SOURCE_UNSAFE', 'Antigravity 原生会话的来源不安全');
    }
    if (error?.code === 'CODEX_HISTORY_SOURCE_CHANGED') {
      fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话在核对期间发生变化');
    }
    fail('AGY_NATIVE_SOURCE_UNAVAILABLE', '无法读取 Antigravity 原生会话的来源记录');
  }
}

function readAntigravitySession(home, nativeThreadId, snapshotRoot) {
  const homeStat = ownedDirectory(home);
  const homeIdentity = identity(homeStat);

  const summaryPath = path.join(home, 'conversation_summaries.db');
  ownedRegularFile(summaryPath);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    ownedRegularFile(summaryPath + suffix, { allowMissing: true });
  }

  const conversationsDir = path.join(home, 'conversations');
  const conversationsDirStat = ownedDirectory(conversationsDir);
  const conversationsDirIdentity = identity(conversationsDirStat);

  const dbPath = path.join(conversationsDir, nativeThreadId + '.db');
  const dbStat = ownedRegularFile(dbPath);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    ownedRegularFile(dbPath + suffix, { allowMissing: true });
  }
  const dbIdentity = identity(dbStat);

  // Inspect summary metadata strictly via read-only staged copy (never opening source dir).
  let summaryRow;
  const summaryHandle = openDb(
    home,
    'conversation_summaries.db',
    { conversation_summaries: ['conversation_id', 'workspace_uris'] },
    null,
    snapshotRoot
  );
  try {
    summaryRow = summaryHandle.db
      .prepare('SELECT conversation_id, substr(workspace_uris, 1, 8192) AS workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
      .get(nativeThreadId);
  } finally {
    summaryHandle.close();
  }
  if (!summaryRow || summaryRow.conversation_id !== nativeThreadId) {
    fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话索引记录不存在或标识不匹配');
  }
  const cwd = decodeCanonicalCwd(summaryRow.workspace_uris);
  if (!cwd) {
    fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话缺少有效原工作目录');
  }

  // Inspect conversation trajectory_meta strictly via read-only staged copy.
  let metaRow;
  const convHandle = openDb(
    conversationsDir,
    nativeThreadId + '.db',
    { trajectory_meta: ['cascade_id'] },
    null,
    snapshotRoot
  );
  try {
    metaRow = convHandle.db
      .prepare('SELECT 1 AS ok FROM trajectory_meta WHERE cascade_id = ? LIMIT 1')
      .get(nativeThreadId);
  } finally {
    convHandle.close();
  }
  if (!metaRow) {
    fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话数据库与会话标识不一致');
  }

  // Re-verify identities after read (TOCTOU fence).
  if (identity(ownedDirectory(home)) !== homeIdentity ||
      identity(ownedDirectory(conversationsDir)) !== conversationsDirIdentity ||
      identity(ownedRegularFile(dbPath)) !== dbIdentity) {
    fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话在核对期间发生变化');
  }

  return {
    homeStat,
    homeIdentity,
    conversationsDirStat,
    conversationsDirIdentity,
    dbStat,
    dbIdentity,
    cwd,
    dbPath
  };
}

function locateAntigravityNativeSource({
  home,
  sourceId,
  threadId,
  env = process.env,
  userHome,
  platform = process.platform,
  snapshotRoot
}) {
  const descriptor = matchAllowedAntigravityDescriptor(home, env, userHome, platform);
  const resolvedHome = validAbsolute(home) ? path.resolve(home) : null;
  if (!descriptor || !resolvedHome || sourceId !== sourceIdentity(resolvedHome)) {
    fail('AGY_NATIVE_SOURCE_UNAVAILABLE', '请选择本机受信任 Antigravity 运行环境的原生会话');
  }
  const prefix = sourceId + ':thread:';
  const nativeThreadId = typeof threadId === 'string' && threadId.startsWith(prefix)
    ? threadId.slice(prefix.length)
    : '';
  if (!UUID_RE.test(nativeThreadId)) {
    fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话标识无效');
  }
  return checkedSource(() => {
    const info = readAntigravitySession(resolvedHome, nativeThreadId, snapshotRoot);
    return {
      adapterId: 'agy',
      sourceId,
      sourceThreadId: threadId,
      nativeThreadId,
      homeIdentity: info.homeIdentity,
      conversationsDirIdentity: info.conversationsDirIdentity,
      dbIdentity: info.dbIdentity,
      appDataLeaf: descriptor.appDataLeaf,
      cwd: info.cwd
    };
  });
}

function resolveAllowedHomeForSourceId(sourceId, env = process.env, userHome, platform = process.platform) {
  const descriptors = antigravitySourceDescriptors(env, userHome, platform);
  for (const desc of descriptors) {
    const resolved = path.resolve(desc.path);
    if (sourceIdentity(resolved) === sourceId) return { desc, home: resolved };
    try {
      if (fs.existsSync(desc.path)) {
        const real = fs.realpathSync(desc.path);
        if (sourceIdentity(real) === sourceId) return { desc, home: real };
      }
    } catch (_) {}
  }
  return null;
}

function resolveAntigravitySourceDb(source, {
  env = process.env,
  userHome,
  platform = process.platform,
  cwd,
  snapshotRoot
} = {}) {
  const matched = source?.sourceId ? resolveAllowedHomeForSourceId(source.sourceId, env, userHome, platform) : null;
  if (!matched || source?.adapterId !== 'agy' ||
      !UUID_RE.test(source.nativeThreadId || '') ||
      source.sourceThreadId !== source.sourceId + ':thread:' + source.nativeThreadId ||
      source.appDataLeaf !== matched.desc.appDataLeaf ||
      (cwd !== undefined && source.cwd !== cwd)) {
    fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话的来源或原工作目录已变化');
  }
  return checkedSource(() => {
    const info = readAntigravitySession(matched.home, source.nativeThreadId, snapshotRoot);
    if (!sameDevInoIdentity(source.homeIdentity, info.homeStat, platform) ||
        !sameDevInoIdentity(source.conversationsDirIdentity, info.conversationsDirStat, platform) ||
        !sameFileDevInoIdentity(source.dbIdentity, info.dbStat, platform) ||
        info.cwd !== source.cwd) {
      fail('AGY_NATIVE_SOURCE_MISMATCH', 'Antigravity 原生会话的来源或原工作目录已变化');
    }
    return { source, home: matched.home, dbPath: info.dbPath, descriptor: matched.desc };
  });
}

function assertAntigravityNativeSource(source, options = {}) {
  return resolveAntigravitySourceDb(source, options).source;
}

module.exports = {
  sourceIdentity,
  isAllowedAntigravityHome,
  locateAntigravityNativeSource,
  assertAntigravityNativeSource,
  resolveAntigravitySourceDb
};
