'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { sameDevInoIdentity } = require('./fs-identity');

const AGENT = 'agent:agy';
const APP_DATA = 'antigravity';
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOT_SENT_CODES = new Set([
  'AGY_IMPORT_UNAVAILABLE',
  'AGY_RESUME_UNAVAILABLE',
  'AGY_IMPORT_INVALID',
  'AGY_IMPORT_CHANGED',
  'AGY_IMPORT_CONFLICT',
  'AGY_NATIVE_SOURCE_UNAVAILABLE',
  'AGY_NATIVE_SOURCE_UNSAFE',
  'AGY_NATIVE_SOURCE_MISMATCH'
]);
const fail = (code, message) => Object.assign(new Error(message), { code });

function isAbsForPlatform(value, platform = process.platform) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    (path.isAbsolute(value) || (platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(value)));
}

function effectiveUserHome(env = process.env, home, platform = process.platform) {
  if (home !== undefined) return isAbsForPlatform(home, platform) ? home : null;
  const fromEnv = platform === 'win32'
    ? (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim())
    : (typeof env?.HOME === 'string' && env.HOME.trim());
  if (fromEnv && isAbsForPlatform(fromEnv, platform)) return fromEnv;
  const detected = os.homedir();
  return isAbsForPlatform(detected, platform) ? detected : null;
}

function antigravityDesktopHome(env = process.env, home, platform = process.platform) {
  const baseHome = effectiveUserHome(env, home, platform);
  if (platform === 'darwin') {
    return baseHome
      ? path.join(baseHome, 'Library', 'Application Support', 'Antigravity Google', 'home', '.gemini', 'antigravity')
      : null;
  }
  if (platform === 'win32') {
    const appData = typeof env?.APPDATA === 'string' ? env.APPDATA.trim() : '';
    if (isAbsForPlatform(appData, platform)) {
      return path.join(appData, 'Antigravity Google', 'home', '.gemini', 'antigravity');
    }
    return baseHome
      ? path.join(baseHome, 'AppData', 'Roaming', 'Antigravity Google', 'home', '.gemini', 'antigravity')
      : null;
  }
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  if (isAbsForPlatform(xdg, platform)) {
    return path.join(xdg, 'Antigravity Google', 'home', '.gemini', 'antigravity');
  }
  return baseHome
    ? path.join(baseHome, '.config', 'Antigravity Google', 'home', '.gemini', 'antigravity')
    : null;
}

function deduplicateAntigravitySources(candidates) {
  const probed = [];
  const realDirClaimed = new Set();
  const devInoClaimed = new Set();
  for (const row of candidates) {
    if (!row || typeof row.path !== 'string' || !row.path || row.path.includes('\0')) continue;
    const normalized = path.isAbsolute(row.path) ? path.resolve(row.path) : row.path;
    let isSymlink = false;
    let real = null;
    let devIno = null;
    try {
      const lst = fs.lstatSync(normalized);
      isSymlink = lst.isSymbolicLink();
      const st = fs.statSync(normalized, { bigint: true });
      if (st.isDirectory()) {
        real = fs.realpathSync(normalized);
        devIno = `${st.dev}:${st.ino}`;
        if (!isSymlink) {
          realDirClaimed.add(real);
          devInoClaimed.add(devIno);
        }
      }
    } catch (_) {}
    probed.push({ row: { ...row, path: normalized }, isSymlink, real, devIno });
  }
  const out = [];
  const seenPath = new Set();
  const seenReal = new Set();
  const seenDevIno = new Set();
  for (const entry of probed) {
    const { row, isSymlink, real, devIno } = entry;
    if (seenPath.has(row.path)) continue;
    if (isSymlink && ((real && realDirClaimed.has(real)) || (devIno && devInoClaimed.has(devIno)))) continue;
    if (real && seenReal.has(real)) continue;
    if (devIno && seenDevIno.has(devIno)) continue;
    seenPath.add(row.path);
    if (real) seenReal.add(real);
    if (devIno) seenDevIno.add(devIno);
    out.push(row);
  }
  return out;
}

function antigravitySourceDescriptors(env = process.env, home, platform = process.platform) {
  const baseHome = effectiveUserHome(env, home, platform);
  const candidates = [];
  const desktopPath = antigravityDesktopHome(env, home, platform);
  if (desktopPath) {
    candidates.push({
      id: 'agy-desktop',
      runtime: 'agy',
      label: 'Antigravity Desktop',
      reader: 'agy',
      appDataLeaf: 'antigravity',
      path: desktopPath
    });
  }
  if (baseHome) {
    candidates.push({
      id: 'agy-gemini',
      runtime: 'agy',
      label: 'Antigravity IDE',
      directory: '.gemini/antigravity',
      reader: 'agy',
      appDataLeaf: 'antigravity',
      path: path.join(baseHome, '.gemini', 'antigravity')
    });
    candidates.push({
      id: 'agy-cli',
      runtime: 'agy',
      label: 'Antigravity',
      directory: '.gemini/antigravity-cli',
      reader: 'agy',
      appDataLeaf: 'antigravity-cli',
      path: path.join(baseHome, '.gemini', 'antigravity-cli')
    });
  }
  return deduplicateAntigravitySources(candidates);
}

function defaultAntigravityConversationsDir(env = process.env, home, platform = process.platform) {
  const descriptors = antigravitySourceDescriptors(env, home, platform);
  for (const desc of descriptors) {
    const conv = path.join(desc.path, 'conversations');
    try {
      if (fs.statSync(conv).isDirectory()) return conv;
    } catch (_) {}
  }
  for (const desc of descriptors) {
    try {
      if (fs.statSync(desc.path).isDirectory()) return path.join(desc.path, 'conversations');
    } catch (_) {}
  }
  if (descriptors.length > 0) return path.join(descriptors[0].path, 'conversations');
  return path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
}

function recordPromptNotSent(target, error) {
  if (!NOT_SENT_CODES.has(error?.code)) return false;
  if (target?.dispatch?.markNotSent) {
    target.dispatch.markNotSent({
      adapterId: AGENT,
      evidenceRef: 'agy-restore:' + target.dispatch.attemptId,
      boundary: 'before-business-write',
      businessBytesWritten: false,
      partialWrite: false,
      backpressure: false,
      writeThrew: false,
      firstAck: 'not-started',
      modelRequestCount: 0,
      toolEffectCount: 0,
      pluginEffectCount: 0,
      sideEffectHooksEntered: false
    });
    return true;
  }
  if (typeof target?.onDispatch === 'function') {
    try {
      target.onDispatch({
        trusted: true,
        state: 'not-sent',
        adapterId: target.adapterId || 'agy',
        evidenceRef: 'agy-restore:' + (target.runId || 'unknown'),
        attemptPersisted: true,
        persistedBeforeBusinessBytes: true,
        boundary: 'before-business-write',
        businessBytesWritten: false,
        partialWrite: false,
        backpressure: false,
        writeThrew: false,
        firstAck: 'not-started',
        modelRequestCount: 0,
        toolEffectCount: 0,
        sideEffectHooksEntered: false
      });
    } catch (err) {
      if (err?.code !== 'UW_TRUSTED_NOT_SENT') throw err;
    }
    return true;
  }
  return false;
}

function fileStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function checkRegularSourceFile(filePath, { allowMissing = false } = {}) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话文件不可读或不存在。');
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 ||
      (process.getuid && st.uid !== process.getuid())) {
    throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话文件无效或不安全。');
  }
  return st;
}

function samePhysicalObject(aStat, bStat) {
  return aStat && bStat && aStat.dev === bStat.dev && aStat.ino === bStat.ino;
}

function assertSnapshotIsolated({
  geminiDir,
  storePath,
  sourcePath = null,
  sessionId = null,
  env = process.env,
  home,
  platform = process.platform
}) {
  let dirLstat;
  let realGeminiDir;
  let geminiStat;
  let storeLstat;
  let realStore;
  let storeStat;
  try {
    dirLstat = fs.lstatSync(geminiDir);
    if (!dirLstat.isDirectory() || dirLstat.isSymbolicLink()) {
      throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 隔离目录无效。');
    }
    realGeminiDir = fs.realpathSync(geminiDir);
    geminiStat = fs.lstatSync(realGeminiDir, { bigint: true });
    storeLstat = fs.lstatSync(storePath);
    if (!storeLstat.isFile() || storeLstat.isSymbolicLink() || storeLstat.nlink !== 1) {
      throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 快照数据库无效。');
    }
    realStore = fs.realpathSync(storePath);
    storeStat = fs.lstatSync(realStore, { bigint: true });
  } catch (error) {
    if (error?.code === 'AGY_IMPORT_UNAVAILABLE') throw error;
    throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本已不可用。');
  }

  const rel = path.relative(realGeminiDir, realStore);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 快照路径超出隔离目录范围。');
  }
  let cur = realGeminiDir;
  for (const segment of rel.split(path.sep).slice(0, -1)) {
    cur = path.join(cur, segment);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st?.isDirectory() || st.isSymbolicLink()) {
      throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 隔离目录包含不安全符号链接。');
    }
  }

  const strictSourceRoots = new Set();
  const nonIdenticalDirs = new Set();
  for (const desc of antigravitySourceDescriptors(env, home, platform)) {
    if (desc?.path) strictSourceRoots.add(desc.path);
  }
  if (typeof sourcePath === 'string' && path.isAbsolute(sourcePath)) {
    const parent = path.dirname(sourcePath);
    if (path.basename(parent) === 'conversations') {
      strictSourceRoots.add(parent);
      strictSourceRoots.add(path.dirname(parent));
    } else {
      nonIdenticalDirs.add(parent);
    }
  }

  for (const rootCandidate of strictSourceRoots) {
    let realSourceRoot;
    let srcRootStat;
    try {
      realSourceRoot = fs.realpathSync(rootCandidate);
      srcRootStat = fs.lstatSync(realSourceRoot, { bigint: true });
    } catch (_) {
      continue;
    }
    if (realGeminiDir === realSourceRoot ||
        samePhysicalObject(geminiStat, srcRootStat) ||
        realGeminiDir.startsWith(realSourceRoot + path.sep) ||
        realSourceRoot.startsWith(realGeminiDir + path.sep)) {
      throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本未与真实源目录物理隔离，已阻断启动。');
    }
    if (sessionId && SESSION_ID.test(sessionId)) {
      const candidateDb = path.basename(realSourceRoot) === 'conversations'
        ? path.join(realSourceRoot, sessionId + '.db')
        : path.join(realSourceRoot, 'conversations', sessionId + '.db');
      try {
        const realSrcDb = fs.realpathSync(candidateDb);
        const srcDbStat = fs.lstatSync(realSrcDb, { bigint: true });
        if (realStore === realSrcDb || samePhysicalObject(storeStat, srcDbStat)) {
          throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 快照数据库与真实源库重合，已阻断启动。');
        }
      } catch (error) {
        if (error?.code === 'AGY_IMPORT_UNAVAILABLE') throw error;
      }
    }
  }

  const storeDirReal = path.dirname(realStore);
  const storeDirStat = fs.lstatSync(storeDirReal, { bigint: true });
  for (const dirCandidate of nonIdenticalDirs) {
    let realDir;
    let dirStat;
    try {
      realDir = fs.realpathSync(dirCandidate);
      dirStat = fs.lstatSync(realDir, { bigint: true });
    } catch (_) {
      continue;
    }
    if (realGeminiDir === realDir || samePhysicalObject(geminiStat, dirStat) ||
        storeDirReal === realDir || samePhysicalObject(storeDirStat, dirStat)) {
      throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本未与源目录物理隔离，已阻断启动。');
    }
  }

  if (typeof sourcePath === 'string' && path.isAbsolute(sourcePath)) {
    try {
      const realSrcFile = fs.realpathSync(sourcePath);
      const srcFileStat = fs.lstatSync(realSrcFile, { bigint: true });
      if (realStore === realSrcFile || samePhysicalObject(storeStat, srcFileStat)) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 快照数据库与源库重合，已阻断启动。');
      }
    } catch (error) {
      if (error?.code === 'AGY_IMPORT_UNAVAILABLE') throw error;
    }
  }
}

class AntigravityConversationImports {
  constructor(dir) {
    this.dir = dir;
    this.importing = new Set();
    this.inFlightContinuation = new Map();
  }

  #resolvedDir() {
    try {
      return fs.realpathSync(this.dir);
    } catch (_) {
      return path.resolve(this.dir);
    }
  }

  directory(botId, binding) {
    if (binding?.executorId !== AGENT || binding.transport !== 'acp') return null;
    const key = createHash('sha256').update(JSON.stringify([botId, binding.generation])).digest('hex');
    return path.join(this.#resolvedDir(), key);
  }

  #isInsideRoot(candidateDir) {
    const base = this.#resolvedDir();
    const resolved = path.resolve(candidateDir);
    const rel = path.relative(base, resolved);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  #makeAssertAvailable(record, geminiDir) {
    return () => {
      const workspace = fs.lstatSync(record.cwd, { throwIfNoEntry: false });
      if (!workspace?.isDirectory() || workspace.isSymbolicLink()) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      let realCwd;
      try {
        realCwd = fs.realpathSync(record.cwd);
      } catch (_) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      if (realCwd !== record.cwd ||
          !sameDevInoIdentity(`${record.cwdDevice}:${record.cwdInode}`, workspace)) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      let realGeminiDir;
      try {
        const gStat = fs.lstatSync(geminiDir);
        if (!gStat.isDirectory() || gStat.isSymbolicLink()) {
          throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本已不可用。');
        }
        realGeminiDir = fs.realpathSync(geminiDir);
      } catch (error) {
        if (error?.code === 'AGY_IMPORT_UNAVAILABLE') throw error;
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      const store = path.join(realGeminiDir, APP_DATA, 'conversations', record.sessionId + '.db');
      const storeStat = fs.lstatSync(store, { throwIfNoEntry: false });
      if (!storeStat?.isFile() || storeStat.isSymbolicLink() || storeStat.nlink !== 1) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      let realStore;
      try {
        realStore = fs.realpathSync(store);
      } catch (_) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      if (realStore !== store) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
      assertSnapshotIsolated({
        geminiDir: realGeminiDir,
        storePath: store,
        sourcePath: record.sourcePath || null,
        sessionId: record.sessionId
      });
    };
  }

  #readSnapshotRecord(snapshotDir) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'conversation.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' && !fs.existsSync(snapshotDir)) return null;
      throw fail('AGY_IMPORT_UNAVAILABLE', '无法读取已接续的 Antigravity 会话快照。');
    }
    if (record?.version !== 1 || !SESSION_ID.test(record.sessionId) || typeof record.cwd !== 'string' ||
        !path.isAbsolute(record.cwd) || !Number.isSafeInteger(record.cwdDevice) || !Number.isSafeInteger(record.cwdInode)) {
      throw fail('AGY_IMPORT_UNAVAILABLE', '无法确认已接续的 Antigravity 会话快照。');
    }
    return record;
  }

  read(botId, binding) {
    const root = this.directory(botId, binding);
    if (!root) return null;
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(root, 'conversation.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' && !fs.existsSync(root)) return null;
      throw fail('AGY_IMPORT_UNAVAILABLE', '无法读取已接续的 Antigravity 会话。');
    }
    if (record?.version !== 1 || !SESSION_ID.test(record.sessionId) || typeof record.cwd !== 'string' ||
        !path.isAbsolute(record.cwd) || !Number.isSafeInteger(record.cwdDevice) || !Number.isSafeInteger(record.cwdInode) ||
        record.botId !== botId || record.generation !== binding.generation) {
      throw fail('AGY_IMPORT_UNAVAILABLE', '无法确认已接续的 Antigravity 会话。');
    }
    const geminiDir = typeof record.geminiDir === 'string' && path.isAbsolute(record.geminiDir)
      ? record.geminiDir
      : root;
    if (record.geminiDir && !this.#isInsideRoot(geminiDir)) {
      throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本位置无效。');
    }
    return { ...record, root, geminiDir };
  }

  options(botId, binding, originalKey) {
    const record = this.read(botId, binding);
    if (!record) return null;
    const geminiDir = record.geminiDir || record.root;
    const assertAvailable = this.#makeAssertAvailable(record, geminiDir);
    assertAvailable();
    const realGeminiDir = fs.realpathSync(geminiDir);
    return {
      sessionKey: originalKey + ':agy:' + record.sessionId,
      cwd: record.cwd,
      antigravityResume: { sessionId: record.sessionId, geminiDir: realGeminiDir, appData: APP_DATA },
      assertAntigravityAvailable: assertAvailable
    };
  }

  detach(botId, binding) {
    const target = this.directory(botId, binding);
    if (!target) return;
    if (this.importing.has(target)) throw fail('AGY_IMPORT_BUSY', 'Antigravity 会话正在复制，稍后再重置。');
    if (!fs.existsSync(target)) return;
    const archive = path.join(this.#resolvedDir(), 'detached');
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    const detachedDir = fs.mkdtempSync(path.join(archive, 'conversation-'));
    fs.renameSync(target, path.join(detachedDir, 'data'));
  }

  async #stageAndBackup({ selected, source, before, sessionId, copy, rootDir, guard }) {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const staging = fs.mkdtempSync(path.join(rootDir, '.stage-'));
      fs.chmodSync(staging, 0o700);
      try {
        guard();
        const beforeDb = checkRegularSourceFile(selected);
        if (beforeDb.dev !== before.dev || beforeDb.ino !== before.ino) {
          throw fail('AGY_IMPORT_CHANGED', 'Antigravity 会话文件已替换，请重新选择。');
        }
        const walPath = selected + '-wal';
        const journalPath = selected + '-journal';
        const beforeWal = checkRegularSourceFile(walPath, { allowMissing: true });
        const beforeJournal = checkRegularSourceFile(journalPath, { allowMissing: true });
        const totalSize = beforeDb.size + (beforeWal ? beforeWal.size : 0) + (beforeJournal ? beforeJournal.size : 0);
        if (totalSize > MAX_DATABASE_BYTES) {
          throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话超过大小上限。');
        }

        // Copy source .db (and active -wal/-journal, deliberately NOT -shm so SQLite
        // reconstructs -shm purely inside staging without ever opening the source dir).
        const stagedDb = path.join(staging, sessionId + '.db');
        fs.copyFileSync(selected, stagedDb);
        fs.chmodSync(stagedDb, 0o600);
        if (beforeWal) {
          fs.copyFileSync(walPath, stagedDb + '-wal');
          fs.chmodSync(stagedDb + '-wal', 0o600);
        }
        if (beforeJournal) {
          fs.copyFileSync(journalPath, stagedDb + '-journal');
          fs.chmodSync(stagedDb + '-journal', 0o600);
        }

        const afterDb = checkRegularSourceFile(selected);
        if (afterDb.dev !== before.dev || afterDb.ino !== before.ino) {
          throw fail('AGY_IMPORT_CHANGED', 'Antigravity 会话文件已替换，请重新选择。');
        }
        const afterWal = checkRegularSourceFile(walPath, { allowMissing: true });
        const afterJournal = checkRegularSourceFile(journalPath, { allowMissing: true });
        const changedMidCopy =
          fileStamp(afterDb) !== fileStamp(beforeDb) ||
          Boolean(afterWal) !== Boolean(beforeWal) ||
          (beforeWal && afterWal && fileStamp(afterWal) !== fileStamp(beforeWal)) ||
          Boolean(afterJournal) !== Boolean(beforeJournal) ||
          (beforeJournal && afterJournal && fileStamp(afterJournal) !== fileStamp(beforeJournal));

        if (changedMidCopy) {
          if (attempt < maxAttempts) continue;
          throw fail('AGY_IMPORT_CHANGED', 'Antigravity 会话正在持续写入，请稍后重试。');
        }

        guard();
        if (fs.existsSync(copy)) fs.rmSync(copy, { force: true });
        const db = new DatabaseSync(stagedDb, { readOnly: true });
        try {
          const pageSize = db.prepare('PRAGMA page_size').get().page_size;
          await backup(db, copy, {
            rate: 128,
            progress: ({ totalPages }) => {
              guard();
              if (totalPages * pageSize > MAX_DATABASE_BYTES) {
                throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话超过大小上限。');
              }
            }
          });
        } finally {
          db.close();
        }
        const finalAfter = fs.lstatSync(source);
        if (!finalAfter.isFile() || finalAfter.dev !== before.dev || finalAfter.ino !== before.ino) {
          throw fail('AGY_IMPORT_CHANGED', 'Antigravity 会话文件已替换，请重新选择。');
        }
        return;
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
  }

  async ensureSnapshot({ source, cwd, guard = () => {}, sessionId: expectedSessionId = null }) {
    if (typeof source !== 'string' || !source || source.includes('\0') || !path.isAbsolute(source)) {
      throw fail('AGY_IMPORT_INVALID', '请选择有效的 Antigravity 会话数据库文件。');
    }
    const sessionId = path.basename(source, '.db');
    if (!source.endsWith('.db') || !SESSION_ID.test(sessionId) ||
        (expectedSessionId !== null && expectedSessionId !== sessionId)) {
      throw fail('AGY_IMPORT_INVALID', '请选择 Antigravity conversations 目录下以会话 ID 命名的 .db 文件。');
    }
    let selected;
    let sourceDirReal;
    try {
      selected = fs.realpathSync(source);
      sourceDirReal = fs.realpathSync(path.dirname(source));
    } catch (_) {
      throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话文件不存在或不可访问。');
    }
    const before = checkRegularSourceFile(source);
    if (before.size > MAX_DATABASE_BYTES || selected !== path.join(sourceDirReal, path.basename(source))) {
      throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话文件无效或超过大小上限。');
    }
    let work;
    let workspace;
    try {
      work = fs.realpathSync(cwd);
      workspace = fs.statSync(work);
    } catch (_) {
      throw fail('AGY_IMPORT_INVALID', '请选择这个会话原来使用的工作目录。');
    }
    if (!workspace.isDirectory() || work === path.parse(work).root) {
      throw fail('AGY_IMPORT_INVALID', '请选择这个会话原来使用的工作目录。');
    }
    guard();

    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const rootDir = fs.realpathSync(this.dir);
    const snapshotKey = createHash('sha256')
      .update(JSON.stringify(['agy-snapshot-v1', selected, sessionId]))
      .digest('hex');
    const snapshotsBase = path.join(rootDir, 'snapshots');
    const snapshotDir = path.join(snapshotsBase, snapshotKey);

    const existingPromise = this.inFlightContinuation.get(snapshotKey);
    if (existingPromise) {
      const settled = await existingPromise;
      guard();
      if (settled.cwd !== work || settled.sessionId !== sessionId || settled.sourcePath !== selected) {
        throw fail('AGY_IMPORT_CONFLICT', '同一 Antigravity 会话已在另一工作目录接续。');
      }
      this.#makeAssertAvailable(settled, settled.geminiDir)();
      return { ...settled, reused: true };
    }

    const workPromise = (async () => {
      if (fs.existsSync(snapshotDir)) {
        const existing = this.#readSnapshotRecord(snapshotDir);
        if (!existing || existing.sessionId !== sessionId ||
            (existing.sourcePath && existing.sourcePath !== selected)) {
          throw fail('AGY_IMPORT_UNAVAILABLE', '已保存的 Antigravity 会话副本不可用。');
        }
        if (existing.cwd !== work) {
          throw fail('AGY_IMPORT_CONFLICT', '同一 Antigravity 会话已在另一工作目录接续。');
        }
        this.#makeAssertAvailable(existing, snapshotDir)();
        return { ...existing, geminiDir: snapshotDir, reused: true };
      }

      const temporary = fs.mkdtempSync(path.join(rootDir, '.import-'));
      fs.chmodSync(temporary, 0o700);
      try {
        const conversations = path.join(temporary, APP_DATA, 'conversations');
        fs.mkdirSync(conversations, { recursive: true, mode: 0o700 });
        const copy = path.join(conversations, sessionId + '.db');
        await this.#stageAndBackup({ selected, source, before, sessionId, copy, rootDir, guard });
        fs.chmodSync(copy, 0o600);

        const snapshot = new DatabaseSync(copy, { readOnly: true });
        try {
          const valid = snapshot.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id = ?').get(sessionId);
          if (!valid || snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
            throw fail('AGY_IMPORT_INVALID', '会话内容与 Antigravity 会话 ID 不一致。');
          }
        } catch (error) {
          if (error?.code?.startsWith('AGY_')) throw error;
          throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话内容校验失败。');
        } finally {
          snapshot.close();
        }

        assertSnapshotIsolated({
          geminiDir: temporary,
          storePath: copy,
          sourcePath: selected,
          sessionId
        });

        const copyStat = fs.lstatSync(copy);
        const record = {
          version: 1,
          sessionId,
          cwd: work,
          cwdDevice: workspace.dev,
          cwdInode: workspace.ino,
          sourcePath: selected,
          sourceDevice: before.dev,
          sourceInode: before.ino,
          snapshotDevice: copyStat.dev,
          snapshotInode: copyStat.ino
        };
        fs.writeFileSync(path.join(temporary, 'conversation.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
        guard();
        fs.mkdirSync(snapshotsBase, { recursive: true, mode: 0o700 });
        if (fs.existsSync(snapshotDir)) {
          const raced = this.#readSnapshotRecord(snapshotDir);
          if (raced && raced.sessionId === sessionId && raced.cwd === work &&
              (!raced.sourcePath || raced.sourcePath === selected)) {
            this.#makeAssertAvailable(raced, snapshotDir)();
            return { ...raced, geminiDir: snapshotDir, reused: true };
          }
          throw fail('AGY_IMPORT_CONFLICT', '同一 Antigravity 会话副本已存在且信息不一致。');
        }
        fs.renameSync(temporary, snapshotDir);
        const finalStore = path.join(snapshotDir, APP_DATA, 'conversations', sessionId + '.db');
        assertSnapshotIsolated({
          geminiDir: snapshotDir,
          storePath: finalStore,
          sourcePath: selected,
          sessionId
        });
        return { ...record, geminiDir: snapshotDir, reused: false };
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    })();

    this.inFlightContinuation.set(snapshotKey, workPromise);
    try {
      return await workPromise;
    } finally {
      if (this.inFlightContinuation.get(snapshotKey) === workPromise) {
        this.inFlightContinuation.delete(snapshotKey);
      }
    }
  }

  async continuationOptions({ source, cwd, sessionId = null, originalKey, guard = () => {} }) {
    const snap = await this.ensureSnapshot({ source, cwd, sessionId, guard });
    const assertAvailable = this.#makeAssertAvailable(snap, snap.geminiDir);
    assertAvailable();
    const realGeminiDir = fs.realpathSync(snap.geminiDir);
    return {
      sessionKey: originalKey + ':agy:' + snap.sessionId,
      cwd: snap.cwd,
      antigravityResume: { sessionId: snap.sessionId, geminiDir: realGeminiDir, appData: APP_DATA },
      assertAntigravityAvailable: assertAvailable,
      reused: snap.reused,
      snapshotDir: realGeminiDir
    };
  }

  async import({ botId, binding, source, cwd, guard = () => {}, reuseSameSource = false }) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = this.directory(botId, binding);
    if (!target) throw fail('AGY_ACP_REQUIRED', '先给 Bot 绑定 Antigravity ACP 执行器。');
    if (this.importing.has(target)) {
      throw fail('AGY_IMPORT_EXISTS', '这个 Bot 已接续或正在接续一条 Antigravity 会话。');
    }
    if (fs.existsSync(target)) {
      if (reuseSameSource) {
        const existing = this.read(botId, binding);
        const selected = fs.realpathSync(source);
        const work = fs.realpathSync(cwd);
        const sid = path.basename(source, '.db');
        if (existing && existing.sessionId === sid && existing.cwd === work &&
            (!existing.sourcePath || existing.sourcePath === selected)) {
          guard();
          this.#makeAssertAvailable(existing, existing.geminiDir)();
          return { ...existing, reused: true };
        }
      }
      throw fail('AGY_IMPORT_EXISTS', '这个 Bot 已接续或正在接续一条 Antigravity 会话。');
    }

    const rootDir = fs.realpathSync(this.dir);
    this.importing.add(target);
    let temporary = null;
    try {
      const snap = await this.ensureSnapshot({ source, cwd, guard });
      temporary = fs.mkdtempSync(path.join(rootDir, '.bot-import-'));
      fs.chmodSync(temporary, 0o700);
      const record = {
        version: 1,
        botId,
        generation: binding.generation,
        sessionId: snap.sessionId,
        cwd: snap.cwd,
        cwdDevice: snap.cwdDevice,
        cwdInode: snap.cwdInode,
        geminiDir: snap.geminiDir,
        sourcePath: snap.sourcePath,
        sourceDevice: snap.sourceDevice,
        sourceInode: snap.sourceInode
      };
      fs.writeFileSync(path.join(temporary, 'conversation.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      guard();
      if (fs.existsSync(target)) throw fail('AGY_IMPORT_EXISTS', '这个 Bot 已接续一条 Antigravity 会话。');
      fs.renameSync(temporary, target);
      temporary = null;
      return { ...record, reused: snap.reused };
    } finally {
      this.importing.delete(target);
      if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

module.exports = {
  AntigravityConversationImports,
  recordPromptNotSent,
  antigravityDesktopHome,
  antigravitySourceDescriptors,
  defaultAntigravityConversationsDir,
  assertSnapshotIsolated
};
