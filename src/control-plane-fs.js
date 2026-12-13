'use strict';

// Control Plane filesystem operations: external-volume-aware watcher with
// Merkle revisioning, idempotent transactional applySyncPlan with TOCTOU-safe
// backups and per-bot serialized commits, and atomic rollbackSyncOperation.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  MAX_SKILL_BYTES_LIMIT = 1024 * 1024,
  detectSecretMaterial,
  computeControlPlaneMerkle,
  computeControlPlaneDelta,
  verifyPlanHash,
  canonicalizeSkillContent,
} = (() => {
  const sync = require('./control-plane-sync');
  return { ...sync, MAX_SKILL_BYTES_LIMIT: 1024 * 1024 };
})();
const {
  scanPayloadForLeaks,
  parseManagedPersonaBlock,
  replaceManagedPersonaBlock,
} = require('./evolution-core');
const { validBotId } = require('./persistence');

const OPERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,95}$/;

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function withinRoot(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  return targetPath === rootPath || targetPath.startsWith(rootPath + path.sep);
}

function isSameUid(stat) {
  if (!stat) return false;
  if (typeof process.getuid !== 'function') return true;
  return stat.uid === process.getuid();
}

/**
 * Determine whether an absolute path resides on an external/removable volume.
 */
function isExternalVolumePath(absPath, { platform = process.platform, homedir = os.homedir() } = {}) {
  if (typeof absPath !== 'string' || !path.isAbsolute(absPath) || absPath.includes('\0')) return false;
  const resolved = path.resolve(absPath);
  const homeResolved = typeof homedir === 'string' && path.isAbsolute(homedir) ? path.resolve(homedir) : '';
  if (homeResolved && withinRoot(resolved, homeResolved)) return false;

  if (platform === 'darwin') {
    return /^\/Volumes\/[^/]+(?:\/|$)/.test(resolved);
  }
  if (platform === 'linux') {
    return /^\/(?:mnt|media|run\/media)\/[^/]+(?:\/|$)/.test(resolved);
  }
  return false;
}

function resolveAllowedRealRoots(allowedRoots) {
  if (!Array.isArray(allowedRoots)) return [];
  const out = [];
  for (const raw of allowedRoots) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || raw.includes('\0')) continue;
    try {
      const lst = fs.lstatSync(raw);
      if (lst.isSymbolicLink() || !lst.isDirectory() || !isSameUid(lst)) continue;
      const real = fs.realpathSync(raw);
      const rst = fs.lstatSync(real);
      if (!rst.isDirectory() || !isSameUid(rst)) continue;
      if (!out.includes(real)) out.push(real);
    } catch (_) {}
  }
  return out;
}

function verifyNoSymlinkChainWithinRoot(targetPath, allowedRealRoots) {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || targetPath.includes('\0')) {
    throw fail('INVALID_TARGET_PATH', '目标路径必须是绝对路径');
  }
  const normalized = path.resolve(targetPath);
  const matchingRoot = allowedRealRoots
    .filter(root => withinRoot(normalized, root))
    .sort((a, b) => b.length - a.length)[0];
  if (!matchingRoot) {
    throw fail('OUTSIDE_ALLOWED_ROOTS', '目标路径不在授权根目录内');
  }

  // Verify every existing path segment from matchingRoot down to normalized is non-symlink + same UID
  const rel = path.relative(matchingRoot, normalized);
  if (rel) {
    const parts = rel.split(path.sep);
    let cur = matchingRoot;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
      if (st.isSymbolicLink() || !isSameUid(st)) {
        throw fail('UNSAFE_PATH_SEGMENT', '目标路径包含符号链接或非本人所有目录');
      }
      if (i < parts.length - 1 && !st.isDirectory()) {
        throw fail('NOT_A_DIRECTORY', '父级路径不是目录');
      }
    }
  }
  return { normalized, matchingRoot };
}

function ensureSafeDirectory(dirPath, matchingRoot) {
  const rel = path.relative(matchingRoot, dirPath);
  if (!rel) return;
  const parts = rel.split(path.sep);
  let cur = matchingRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory() || !isSameUid(st)) {
        throw fail('UNSAFE_PARENT_DIR', '父目录存在符号链接或权限异常');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      fs.mkdirSync(cur, { mode: 0o700 });
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory() || !isSameUid(st)) {
        throw fail('UNSAFE_PARENT_DIR', '新建父目录验证失败');
      }
    }
  }
}

function safeReadNoFollow(filePath, maxBytes = MAX_SKILL_BYTES_LIMIT) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile() || !isSameUid(st)) {
    throw fail('UNSAFE_FILE', '文件为符号链接或非本人所有');
  }
  if (st.size > maxBytes) {
    throw fail('MAX_BYTES_EXCEEDED', '文件大小超出上限');
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWriteExclusiveTemp(targetPath, contentBuffer, allowedRealRoots, mode = 0o600) {
  const { normalized, matchingRoot } = verifyNoSymlinkChainWithinRoot(targetPath, allowedRealRoots);
  const parentDir = path.dirname(normalized);
  ensureSafeDirectory(parentDir, matchingRoot);

  // Re-verify parent & existing target right before temp creation
  const parentReal = fs.realpathSync(parentDir);
  if (!withinRoot(parentReal, matchingRoot)) {
    throw fail('OUTSIDE_ALLOWED_ROOTS', '父目录真实路径超出授权范围');
  }

  const tmpPath = path.join(parentReal, `.tmp-cp-${process.pid}-${crypto.randomUUID()}`);
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    mode
  );
  try {
    let written = 0;
    while (written < contentBuffer.length) {
      written += fs.writeSync(fd, contentBuffer, written, contentBuffer.length - written);
    }
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
  fs.closeSync(fd);

  try {
    // Final TOCTOU check on target before atomic rename
    try {
      const existingSt = fs.lstatSync(normalized);
      if (existingSt.isSymbolicLink() || !existingSt.isFile() || !isSameUid(existingSt)) {
        throw fail('UNSAFE_TARGET_FILE', '目标文件在提交前被替换为符号链接或异常文件');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const tmpSt = fs.lstatSync(tmpPath);
    if (tmpSt.isSymbolicLink() || !tmpSt.isFile() || !isSameUid(tmpSt)) {
      throw fail('UNSAFE_TEMP_FILE', '临时文件状态异常');
    }
    fs.renameSync(tmpPath, normalized);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function writeLedgerAtomic(opFile, data, userDataReal) {
  atomicWriteExclusiveTemp(opFile, Buffer.from(JSON.stringify(data, null, 2), 'utf8'), [userDataReal], 0o600);
}

/**
 * Watches local capability directories (degrading external volumes to polling)
 * and tracks monotonic revisions only when normalized Merkle root changes.
 */
class ControlPlaneWatcher {
  constructor({ scanFn, watchDirs = [], debounceMs = 800, maxHistory = 50, pollIntervalMs = 5000 } = {}) {
    if (typeof scanFn !== 'function') {
      throw new TypeError('ControlPlaneWatcher requires a scanFn function');
    }
    this._scanFn = scanFn;
    this._watchDirs = Array.isArray(watchDirs) ? watchDirs.filter(d => typeof d === 'string' && path.isAbsolute(d)) : [];
    this._debounceMs = Math.max(20, Number(debounceMs) || 800);
    this._maxHistory = Math.max(1, Number(maxHistory) || 50);
    this._pollIntervalMs = Math.max(100, Number(pollIntervalMs) || 5000);

    this._epoch = 1;
    this._revision = 0;
    this._prevMerkle = null;
    this._lastRefreshedAt = null;
    this._lastSummary = {};
    this._deltas = [];
    this._oldestRevision = 1;
    this._listeners = new Set();

    this._watchers = [];
    this._debounceTimer = null;
    this._pollTimer = null;
    this._inFlight = null;
    this._running = false;

    this._watchedDirsCount = 0;
    this._degradedDirsCount = 0;
    this._classifyDirs();
  }

  _classifyDirs() {
    let watched = 0;
    let degraded = 0;
    const nativeTargets = [];
    for (const dir of this._watchDirs) {
      if (isExternalVolumePath(dir)) {
        degraded++;
      } else {
        watched++;
        nativeTargets.push(dir);
      }
    }
    this._watchedDirsCount = watched;
    this._degradedDirsCount = degraded;
    return nativeTargets;
  }

  start() {
    if (this._running) return;
    this._running = true;
    const nativeTargets = this._classifyDirs();
    const activeNative = [];

    for (const dir of nativeTargets) {
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory() || !isSameUid(st)) {
          this._watchedDirsCount = Math.max(0, this._watchedDirsCount - 1);
          this._degradedDirsCount++;
          continue;
        }
        const watcher = fs.watch(dir, { persistent: false }, () => {
          this._scheduleRefresh('fs-watch');
        });
        watcher.on('error', () => {
          // Degrade cleanly on watcher errors without crashing
        });
        this._watchers.push(watcher);
        activeNative.push(dir);
      } catch (_) {
        this._watchedDirsCount = Math.max(0, this._watchedDirsCount - 1);
        this._degradedDirsCount++;
      }
    }

    if (this._degradedDirsCount > 0) {
      this._pollTimer = setInterval(() => {
        this.refreshNow({ reason: 'poll' }).catch(() => {});
      }, this._pollIntervalMs);
      if (typeof this._pollTimer.unref === 'function') this._pollTimer.unref();
    }
  }

  stop() {
    this._running = false;
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    for (const w of this._watchers) {
      try { w.close(); } catch (_) {}
    }
    this._watchers = [];
  }

  _scheduleRefresh(reason) {
    if (!this._running) return;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.refreshNow({ reason }).catch(() => {});
    }, this._debounceMs);
    if (typeof this._debounceTimer.unref === 'function') this._debounceTimer.unref();
  }

  async refreshNow({ reason = 'manual' } = {}) {
    if (this._inFlight) return this._inFlight;
    const run = async () => {
      const capabilities = await this._scanFn({ reason });
      const nextMerkle = computeControlPlaneMerkle(capabilities);
      const prevMerkle = this._prevMerkle;
      const changed = !prevMerkle || nextMerkle.merkleRoot !== prevMerkle.merkleRoot;

      this._lastRefreshedAt = new Date().toISOString();
      this._lastSummary = capabilities && typeof capabilities.summary === 'object' ? { ...capabilities.summary } : {};

      if (changed) {
        this._revision += 1;
        const delta = computeControlPlaneDelta(
          prevMerkle || { merkleRoot: '', agentRoots: {}, assetHashes: {} },
          nextMerkle,
          { epoch: this._epoch, revision: this._revision }
        );
        delta.reason = reason;
        delta.timestamp = this._lastRefreshedAt;
        this._deltas.push(delta);
        if (this._deltas.length > this._maxHistory) {
          this._deltas.shift();
          this._oldestRevision = this._deltas[0].revision;
        }
        this._prevMerkle = nextMerkle;
        const status = this.getStatus();
        for (const listener of [...this._listeners]) {
          try { listener({ status, delta }); } catch (_) {}
        }
      }
      return this.getStatus();
    };
    this._inFlight = run().finally(() => {
      this._inFlight = null;
    });
    return this._inFlight;
  }

  getStatus() {
    const watcherMode = this._degradedDirsCount > 0 || (this._watchDirs.length > 0 && this._watchedDirsCount === 0)
      ? 'degraded-polling'
      : 'native-watch';
    return {
      epoch: this._epoch,
      revision: this._revision,
      merkleRoot: this._prevMerkle ? this._prevMerkle.merkleRoot : null,
      watcherMode,
      watchedDirsCount: this._watchedDirsCount,
      degradedDirsCount: this._degradedDirsCount,
      lastRefreshedAt: this._lastRefreshedAt,
      driftCount: Number(this._lastSummary?.driftCount) || 0,
      sharedLiveCount: Number(this._lastSummary?.sharedLiveCount) || 0,
      summary: this._lastSummary,
    };
  }

  getDiff(sinceRevision = 0) {
    const since = Number.isSafeInteger(sinceRevision) && sinceRevision >= 0 ? sinceRevision : 0;
    const truncated = this._deltas.length > 0 && since < this._oldestRevision - 1;
    return {
      epoch: this._epoch,
      currentRevision: this._revision,
      sinceRevision: since,
      truncated,
      deltas: this._deltas.filter(d => d.revision > since),
    };
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }
}

const botCommitQueues = new Map();

/**
 * In-process per-bot AsyncMutex queue serializing state & skill mutations.
 */
function withBotLock(botId, fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('withBotLock requires a callback function');
  }
  const key = String(botId || '__default__');
  const prev = botCommitQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  const settled = next.catch(() => {}).finally(() => {
    if (botCommitQueues.get(key) === settled) botCommitQueues.delete(key);
  });
  botCommitQueues.set(key, settled);
  return next;
}

function enqueueBotCommit(botId, taskFn) {
  return withBotLock(botId, taskFn);
}

function validateUserDataRoot(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir) || userDataDir.includes('\0')) {
    throw fail('INVALID_USER_DATA_DIR', 'userDataDir 必须是绝对路径');
  }
  const st = fs.lstatSync(userDataDir);
  if (st.isSymbolicLink() || !st.isDirectory() || !isSameUid(st)) {
    throw fail('UNSAFE_USER_DATA_DIR', 'userDataDir 不可为符号链接或非本人目录');
  }
  return fs.realpathSync(userDataDir);
}

/**
 * Apply a verified control-plane sync plan transactionally with idempotent locking,
 * per-bot serialized commits, TOCTOU-safe backups, and automatic failure compensation.
 */
async function applySyncPlan(plan, options = {}) {
  const {
    expectedPlanHash,
    operationId,
    userDataDir,
    allowedRoots = [],
    resolveSkillSource,
    commitBotUpdate,
    allowExternalVolumeWrite = false,
  } = options;

  if (!verifyPlanHash(plan, expectedPlanHash)) {
    throw fail('PLAN_HASH_MISMATCH', '同步计划校验失败：planHash 不匹配');
  }
  if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId)) {
    throw fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  }

  const userDataReal = validateUserDataRoot(userDataDir);
  const rollbackRoot = path.join(userDataReal, 'control-plane-rollback');
  const opsDir = path.join(rollbackRoot, 'ops');
  const backupsDir = path.join(rollbackRoot, operationId, 'backups');
  ensureSafeDirectory(rollbackRoot, userDataReal);
  ensureSafeDirectory(opsDir, userDataReal);

  const opFile = path.join(opsDir, `${operationId}.json`);
  const initialLedger = {
    schemaVersion: 'openbot.control-plane-rollback/1',
    operationId,
    planHash: plan.planHash,
    status: 'running',
    createdAt: new Date().toISOString(),
    fileBackups: [],
    botSnapshots: [],
    receipt: null,
  };

  let lockFd;
  try {
    lockFd = fs.openSync(
      opFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600
    );
  } catch (err) {
    if (err.code === 'EEXIST') {
      const raw = safeReadNoFollow(opFile, 2 * 1024 * 1024).toString('utf8');
      const existing = JSON.parse(raw);
      if (existing.status === 'committed' && existing.receipt) {
        if (existing.planHash !== plan.planHash) {
          throw fail('OPERATION_ID_CONFLICT', 'operationId 已被另一份同步计划占用');
        }
        return existing.receipt;
      }
      if (existing.status === 'running') {
        throw fail('OPERATION_IN_PROGRESS', '同 ID 同步操作正在执行');
      }
      throw fail('OPERATION_ALREADY_EXISTS', `operationId 当前状态为 ${existing.status}，请使用新的 operationId`);
    }
    throw err;
  }

  try {
    fs.writeFileSync(lockFd, JSON.stringify(initialLedger, null, 2), 'utf8');
    fs.fsyncSync(lockFd);
  } finally {
    fs.closeSync(lockFd);
  }

  const allowedRealRoots = resolveAllowedRealRoots(allowedRoots);
  const ledger = initialLedger;

  const compensate = async () => {
    for (let i = ledger.fileBackups.length - 1; i >= 0; i--) {
      const b = ledger.fileBackups[i];
      try {
        if (b.existed) {
          const buf = safeReadNoFollow(b.backupPath, MAX_SKILL_BYTES_LIMIT);
          if (sha256Buffer(buf) === b.sha256) {
            atomicWriteExclusiveTemp(b.targetPath, buf, allowedRealRoots, 0o600);
          }
        } else {
          const { normalized } = verifyNoSymlinkChainWithinRoot(b.targetPath, allowedRealRoots);
          try {
            const st = fs.lstatSync(normalized);
            if (!st.isSymbolicLink() && st.isFile() && isSameUid(st)) {
              fs.unlinkSync(normalized);
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
    for (let i = ledger.botSnapshots.length - 1; i >= 0; i--) {
      const snap = ledger.botSnapshots[i];
      if (typeof commitBotUpdate === 'function') {
        try {
          await enqueueBotCommit(snap.botId, () => commitBotUpdate({
            type: 'rollback-bot',
            botId: snap.botId,
            snapshot: snap,
            operationId,
          }));
        } catch (_) {}
      }
    }
  };

  try {
    for (let i = 0; i < plan.actions.length; i++) {
      const action = plan.actions[i];
      if (action.type === 'upgrade-bot-pin') {
        if (typeof commitBotUpdate !== 'function') {
          throw fail('COMMIT_BOT_UPDATE_REQUIRED', '缺少 commitBotUpdate 回调');
        }
        const snap = await enqueueBotCommit(action.botId, async () => {
          return await commitBotUpdate({ type: 'upgrade-bot-pin', action, operationId });
        });
        ledger.botSnapshots.push({
          botId: action.botId,
          slug: action.slug || null,
          previousState: snap && typeof snap === 'object' ? (snap.previousState ?? snap) : null,
        });
        continue;
      }

      if (action.type === 'promote-to-shared-pool' || action.type === 'align-agent-copy') {
        let rawContent = typeof action.raw === 'string' ? action.raw : null;
        if (rawContent === null && typeof resolveSkillSource === 'function') {
          const resolved = await resolveSkillSource(action);
          rawContent = typeof resolved === 'string' ? resolved : (resolved?.raw ?? null);
        }
        if (typeof rawContent !== 'string') {
          throw fail('MISSING_SKILL_SOURCE', `无法解析技能内容：${action.slug || i}`);
        }
        const buf = Buffer.from(rawContent, 'utf8');
        if (buf.length > MAX_SKILL_BYTES_LIMIT) {
          throw fail('MAX_BYTES_EXCEEDED', '技能内容超过 1 MiB 安全上限');
        }
        const scan = detectSecretMaterial(rawContent);
        if (!scan.safe) {
          throw fail('UNSAFE_SKILL_CONTENT', `技能内容包含敏感信息：${scan.reasons.join(', ')}`);
        }

        const targetPath = action.targetPath;
        const { normalized } = verifyNoSymlinkChainWithinRoot(targetPath, allowedRealRoots);
        if (isExternalVolumePath(normalized) && !allowExternalVolumeWrite) {
          throw fail('EXTERNAL_VOLUME_WRITE_DENIED', '默认禁止向外置卷写入，需显式授权 allowExternalVolumeWrite');
        }

        let backupEntry = { targetPath: normalized, existed: false, backupPath: null, sha256: null };
        try {
          const existingBuf = safeReadNoFollow(normalized, MAX_SKILL_BYTES_LIMIT);
          ensureSafeDirectory(path.join(rollbackRoot, operationId), userDataReal);
          ensureSafeDirectory(backupsDir, userDataReal);
          const digest = sha256Buffer(existingBuf);
          const backupPath = path.join(backupsDir, `${i}-${digest.slice(0, 16)}.bak`);
          atomicWriteExclusiveTemp(backupPath, existingBuf, [userDataReal], 0o600);
          backupEntry = { targetPath: normalized, existed: true, backupPath, sha256: digest };
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }

        ledger.fileBackups.push(backupEntry);
        atomicWriteExclusiveTemp(normalized, buf, allowedRealRoots, 0o600);
        continue;
      }

      throw fail('UNSUPPORTED_ACTION_TYPE', `不支持的同步动作：${action.type}`);
    }

    const receipt = {
      ok: true,
      operationId,
      planHash: plan.planHash,
      status: 'committed',
      appliedCount: plan.actions.length,
      appliedAt: new Date().toISOString(),
    };
    ledger.status = 'committed';
    ledger.receipt = receipt;
    writeLedgerAtomic(opFile, ledger, userDataReal);
    return receipt;
  } catch (err) {
    await compensate();
    ledger.status = 'failed_partial';
    ledger.error = { code: err.code || 'APPLY_FAILED', message: err.message };
    try { writeLedgerAtomic(opFile, ledger, userDataReal); } catch (_) {}
    throw err;
  }
}

/**
 * Roll back a previously applied sync operation atomically using its ledger.
 */
async function rollbackSyncOperation(operationId, { userDataDir, allowedRoots = [], commitBotUpdate } = {}) {
  if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId)) {
    throw fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  }
  const userDataReal = validateUserDataRoot(userDataDir);
  const opFile = path.join(userDataReal, 'control-plane-rollback', 'ops', `${operationId}.json`);
  const raw = safeReadNoFollow(opFile, 2 * 1024 * 1024).toString('utf8');
  const ledger = JSON.parse(raw);

  if (ledger.status === 'rolled_back') {
    return {
      ok: true,
      operationId,
      status: 'rolled_back',
      alreadyRolledBack: true,
      restoredFiles: 0,
      restoredBots: 0,
    };
  }

  const allowedRealRoots = resolveAllowedRealRoots(allowedRoots);
  let restoredFiles = 0;
  let restoredBots = 0;

  const fileBackups = Array.isArray(ledger.fileBackups) ? ledger.fileBackups : [];
  for (let i = fileBackups.length - 1; i >= 0; i--) {
    const b = fileBackups[i];
    if (b.existed) {
      const buf = safeReadNoFollow(b.backupPath, MAX_SKILL_BYTES_LIMIT);
      if (sha256Buffer(buf) !== b.sha256) {
        throw fail('BACKUP_CORRUPTED', `备份文件校验失败：${b.targetPath}`);
      }
      atomicWriteExclusiveTemp(b.targetPath, buf, allowedRealRoots, 0o600);
      restoredFiles++;
    } else {
      const { normalized } = verifyNoSymlinkChainWithinRoot(b.targetPath, allowedRealRoots);
      try {
        const st = fs.lstatSync(normalized);
        if (st.isSymbolicLink() || !st.isFile() || !isSameUid(st)) {
          throw fail('UNSAFE_ROLLBACK_TARGET', '回滚目标不是普通本人文件');
        }
        fs.unlinkSync(normalized);
        restoredFiles++;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
  }

  const botSnapshots = Array.isArray(ledger.botSnapshots) ? ledger.botSnapshots : [];
  for (let i = botSnapshots.length - 1; i >= 0; i--) {
    const snap = botSnapshots[i];
    if (typeof commitBotUpdate === 'function') {
      await enqueueBotCommit(snap.botId, () => commitBotUpdate({
        type: 'rollback-bot',
        botId: snap.botId,
        snapshot: snap,
        operationId,
      }));
      restoredBots++;
    }
  }

  ledger.status = 'rolled_back';
  ledger.rolledBackAt = new Date().toISOString();
  writeLedgerAtomic(opFile, ledger, userDataReal);

  return {
    ok: true,
    operationId,
    status: 'rolled_back',
    alreadyRolledBack: false,
    restoredFiles,
    restoredBots,
  };
}

const READY_SENTINEL_FILE = '.ready';
const SKILLS_MANIFEST_FILE = '.openbot-skills-manifest.json';
const MAX_AUDIT_READ_BYTES = 8 * 1024 * 1024;
const DEFAULT_AUDIT_LIMIT = 100;

function validTxId(txId) {
  return typeof txId === 'string' && OPERATION_ID_RE.test(txId);
}

function safeSlugSegment(slug) {
  if (typeof slug !== 'string' || !slug.trim()) return '';
  const cleaned = slug.trim();
  if (cleaned === '.' || cleaned === '..' || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    return '';
  }
  return cleaned;
}

function normalizeMaterializedSkills(skills = []) {
  const out = [];
  const seen = new Set();
  for (const s of Array.isArray(skills) ? skills : []) {
    if (!s || typeof s !== 'object') continue;
    const rawSlug = String(s.slug || s.id || s.name || '').trim().toLowerCase()
      .replace(/[^a-z0-9_.\-\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const slug = safeSlugSegment(s.slug) || safeSlugSegment(rawSlug);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const name = String(s.name || slug).replace(/[\u0000-\u001f\u007f]/g, '').trim() || slug;
    const desc = String(s.description ?? s.desc ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const body = String(s.body ?? desc ?? '').trim();
    const rawMarkdown = typeof s.rawMarkdown === 'string' && s.rawMarkdown.trim()
      ? s.rawMarkdown.replace(/\u0000/g, '')
      : `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(desc || name)}\n---\n\n${body ? body + '\n' : ''}`;

    const bytes = Buffer.byteLength(rawMarkdown, 'utf8');
    if (bytes > MAX_SKILL_BYTES_LIMIT) {
      throw fail('MAX_BYTES_EXCEEDED', `技能 ${slug} 超出 1 MiB 限制`);
    }
    const sec = detectSecretMaterial(rawMarkdown);
    if (!sec.safe) {
      throw fail('UNSAFE_SKILL_CONTENT', `技能 ${slug} 包含敏感信息：${sec.reasons.join(', ')}`);
    }

    const canonical = canonicalizeSkillContent ? canonicalizeSkillContent(rawMarkdown) : rawMarkdown;
    out.push({
      slug,
      name,
      layer: s.layer || 'bot',
      sourceKind: s.sourceKind || 'bot',
      requiresLocalCli: Boolean(s.requiresLocalCli),
      rawMarkdown,
      sha256: sha256Buffer(Buffer.from(rawMarkdown, 'utf8')),
      canonicalHash: sha256Buffer(Buffer.from(canonical, 'utf8')),
      bytes,
    });
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

function computeVersionManifestHash(normalizedSkills = []) {
  if (!normalizedSkills.length) {
    return sha256Buffer(Buffer.from(JSON.stringify({ schema: 1, entries: {} }), 'utf8'));
  }
  const entries = {};
  for (const s of normalizedSkills) {
    entries[s.slug] = {
      slug: s.slug,
      name: s.name,
      layer: s.layer,
      sourceKind: s.sourceKind,
      sha256: s.sha256,
      bytes: s.bytes,
      requiresLocalCli: Boolean(s.requiresLocalCli),
    };
  }
  return sha256Buffer(Buffer.from(JSON.stringify({ schema: 1, entries }), 'utf8'));
}

function readBotsDocumentSafe(vaultReal) {
  const botsFile = path.join(vaultReal, 'bots.json');
  verifyNoSymlinkChainWithinRoot(botsFile, [vaultReal]);
  const buf = safeReadNoFollow(botsFile, 64 * 1024 * 1024);
  const doc = JSON.parse(buf.toString('utf8'));
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.bots)) {
    throw fail('INVALID_BOTS_DOCUMENT', 'bots.json 格式无效');
  }
  return { botsFile, doc, rawBuf: buf };
}

function writeBotsDocumentAtomic(vaultReal, nextDoc, priorBuf = null) {
  const botsFile = path.join(vaultReal, 'bots.json');
  if (priorBuf && priorBuf.length > 0) {
    try { JSON.parse(priorBuf.toString('utf8')); atomicWriteExclusiveTemp(botsFile + '.bak', priorBuf, [vaultReal], 0o600); } catch (_) {}
  }
  const nextBuf = Buffer.from(JSON.stringify(nextDoc, null, 2) + '\n', 'utf8');
  atomicWriteExclusiveTemp(botsFile, nextBuf, [vaultReal], 0o600);
}

function writeImmutableVersionDir(vaultReal, botId, manifestHash, normalizedSkills, meta = {}) {
  const runtimeRoot = path.join(vaultReal, 'runtime-skills');
  const versionsRoot = path.join(runtimeRoot, '.versions');
  const botVersionsDir = path.join(versionsRoot, botId);
  const versionDir = path.join(botVersionsDir, manifestHash);
  ensureSafeDirectory(runtimeRoot, vaultReal);
  ensureSafeDirectory(versionsRoot, vaultReal);
  ensureSafeDirectory(botVersionsDir, vaultReal);
  ensureSafeDirectory(versionDir, vaultReal);

  const manifestEntries = {};
  for (const s of normalizedSkills) {
    const skillMdPath = path.join(versionDir, s.slug, 'SKILL.md');
    atomicWriteExclusiveTemp(skillMdPath, Buffer.from(s.rawMarkdown, 'utf8'), [vaultReal], 0o644);
    manifestEntries[s.slug] = {
      slug: s.slug,
      name: s.name,
      layer: s.layer,
      sourceKind: s.sourceKind,
      sha256: s.sha256,
      bytes: s.bytes,
      requiresLocalCli: Boolean(s.requiresLocalCli),
    };
  }

  const manifestPayload = JSON.stringify({
    schema: 1,
    botId,
    manifestHash,
    entries: manifestEntries,
  }, null, 2) + '\n';
  atomicWriteExclusiveTemp(path.join(versionDir, SKILLS_MANIFEST_FILE), Buffer.from(manifestPayload, 'utf8'), [vaultReal], 0o644);

  const readyPayload = JSON.stringify({
    schema: 1,
    botId,
    manifestHash,
    txId: meta.txId || null,
    metaRev: Number.isInteger(meta.metaRev) ? meta.metaRev : null,
    preparedAt: new Date().toISOString(),
  }, null, 2) + '\n';
  atomicWriteExclusiveTemp(path.join(versionDir, READY_SENTINEL_FILE), Buffer.from(readyPayload, 'utf8'), [vaultReal], 0o644);

  return versionDir;
}

function removeUnreferencedVersionDir(vaultReal, botId, manifestHash) {
  if (!validBotId(botId) || !manifestHash || !/^[a-f0-9]{64}$/i.test(manifestHash)) return false;
  const runtimeRoot = path.join(vaultReal, 'runtime-skills');
  const versionDir = path.join(runtimeRoot, '.versions', botId, manifestHash);
  const livePath = path.join(runtimeRoot, botId);
  try {
    const verSt = fs.lstatSync(versionDir);
    if (verSt.isSymbolicLink() || !verSt.isDirectory() || !isSameUid(verSt)) return false;
    const verReal = fs.realpathSync(versionDir);
    try {
      const liveReal = fs.realpathSync(livePath);
      if (liveReal === verReal) return false; // Live pointer still targets this version
    } catch (_) {}
    fs.rmSync(verReal, { recursive: true, force: true });
    return true;
  } catch (_) {
    return false;
  }
}

function atomicSwitchRuntimePointer(vaultReal, botId, manifestHash) {
  const runtimeRoot = path.join(vaultReal, 'runtime-skills');
  const versionsDir = path.join(runtimeRoot, '.versions', botId);
  const targetDir = path.join(versionsDir, manifestHash);
  verifyNoSymlinkChainWithinRoot(targetDir, [vaultReal]);

  const relTarget = path.join('.versions', botId, manifestHash);
  const liveLink = path.join(runtimeRoot, botId);
  const tmpLink = path.join(runtimeRoot, `.tmp-ptr-${botId}-${crypto.randomUUID()}`);

  fs.symlinkSync(relTarget, tmpLink);
  try {
    let existingSt = null;
    try { existingSt = fs.lstatSync(liveLink); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (existingSt && !existingSt.isSymbolicLink() && existingSt.isDirectory()) {
      if (!isSameUid(existingSt)) throw fail('UNSAFE_TARGET_DIR', 'runtime-skills 目录权限异常');
      const legacyTmp = path.join(runtimeRoot, `.legacy-${botId}-${crypto.randomUUID()}`);
      fs.renameSync(liveLink, legacyTmp);
      fs.renameSync(tmpLink, liveLink);
      fs.rmSync(legacyTmp, { recursive: true, force: true });
    } else {
      fs.renameSync(tmpLink, liveLink);
    }
  } catch (err) {
    try { fs.unlinkSync(tmpLink); } catch (_) {}
    throw err;
  }

  atomicWriteExclusiveTemp(
    path.join(versionsDir, '.current'),
    Buffer.from(JSON.stringify({ manifestHash, switchedAt: new Date().toISOString() }) + '\n', 'utf8'),
    [vaultReal],
    0o600
  );
  return liveLink;
}

/**
 * Append a redacted audit line into `<vaultRoot>/.bot-studio/evolution-events.jsonl`.
 */
function appendEvolutionEvent(vaultRoot, event) {
  const vaultReal = validateUserDataRoot(vaultRoot);
  const record = {
    schemaVersion: 'openbot.evolution-event/1',
    ts: typeof event?.ts === 'string' && event.ts ? event.ts : new Date().toISOString(),
    ...event,
  };
  const leakScan = scanPayloadForLeaks(record);
  if (!leakScan.ok) {
    throw fail('ERR_AUDIT_EVENT_LEAK', `审计事件含敏感泄漏风险：${leakScan.findings.map(f => f.type || f.reason).join(', ')}`);
  }

  const studioDir = path.join(vaultReal, '.bot-studio');
  ensureSafeDirectory(studioDir, vaultReal);
  const logPath = path.join(studioDir, 'evolution-events.jsonl');
  verifyNoSymlinkChainWithinRoot(logPath, [vaultReal]);

  const lineBuf = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
  const fd = fs.openSync(
    logPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
    0o600
  );
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !isSameUid(st)) throw fail('UNSAFE_AUDIT_LOG', '审计日志文件状态异常');
    fs.writeSync(fd, lineBuf, 0, lineBuf.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return record;
}

/**
 * Read bounded chronological audit timeline from `<vaultRoot>/.bot-studio/evolution-events.jsonl`.
 */
function readEvolutionTimeline(vaultRoot, assetId = null, limit = DEFAULT_AUDIT_LIMIT) {
  const vaultReal = validateUserDataRoot(vaultRoot);
  const logPath = path.join(vaultReal, '.bot-studio', 'evolution-events.jsonl');
  try {
    verifyNoSymlinkChainWithinRoot(logPath, [vaultReal]);
    const buf = safeReadNoFollow(logPath, MAX_AUDIT_READ_BYTES);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    const events = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object') continue;
        if (assetId && parsed.assetId !== assetId && parsed.botId !== assetId && parsed.slug !== assetId) continue;
        events.push(parsed);
      } catch (_) {}
    }
    const maxItems = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_AUDIT_LIMIT;
    return events.slice(-maxItems);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function collectActiveSkillsForMaterialization(botRecord, materializeSkills) {
  if (typeof materializeSkills === 'function') {
    return normalizeMaterializedSkills(materializeSkills(botRecord));
  }
  const combined = [];
  const seen = new Set();
  for (const s of Array.isArray(botRecord?.skills) ? botRecord.skills : []) {
    if (!s || typeof s !== 'object') continue;
    const slug = safeSlugSegment(s.slug || s.id || s.name);
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      combined.push({ ...s, slug, layer: 'bot', sourceKind: 'bot' });
    }
  }
  for (const att of Array.isArray(botRecord?.attachedLocalSkills) ? botRecord.attachedLocalSkills : []) {
    if (!att || typeof att !== 'object') continue;
    if (att.status === 'promoted_to_manual' || att.status === 'unlinked_by_user') continue;
    const slug = safeSlugSegment(att.slug || att.id || att.name);
    if (!slug || seen.has(slug)) continue;
    if (att.pinnedRawMarkdown || att.pinnedBody || att.body || att.description || att.desc) {
      seen.add(slug);
      combined.push({
        slug,
        name: att.pinnedName || att.name || slug,
        description: att.pinnedDescription ?? att.description ?? att.desc ?? '',
        body: att.pinnedBody ?? att.body ?? '',
        rawMarkdown: att.pinnedRawMarkdown || att.rawMarkdown || undefined,
        layer: 'bot',
        sourceKind: 'attached-local',
      });
    }
  }
  return normalizeMaterializedSkills(combined);
}

/**
 * Single-ledger atomic evolution transaction with 4-state WAL (`PREPARED | COMMITTING | COMMITTED | ABORTED`),
 * immutable version staging + `.ready` sentinel, atomic pointer switch, and managed persona protection.
 */
async function applyEvolutionTransaction({
  vaultRoot,
  botId,
  txId,
  expectedManagedPersonaHash,
  mutateBot,
  materializeSkills,
  eventMeta = null,
  _onStage = null,
} = {}) {
  if (!validBotId(botId)) throw fail('INVALID_BOT_ID', 'Bot ID 无效');
  if (!validTxId(txId)) throw fail('INVALID_TX_ID', 'txId 格式无效');
  if (typeof mutateBot !== 'function') throw fail('MUTATE_BOT_REQUIRED', '缺少 mutateBot 回调');

  const vaultReal = validateUserDataRoot(vaultRoot);

  return withBotLock(botId, async () => {
    const studioDir = path.join(vaultReal, '.bot-studio');
    const journalDir = path.join(studioDir, 'tx-journal');
    ensureSafeDirectory(studioDir, vaultReal);
    ensureSafeDirectory(journalDir, vaultReal);

    const journalPath = path.join(journalDir, `${txId}.json`);
    verifyNoSymlinkChainWithinRoot(journalPath, [vaultReal]);
    try {
      const existingRaw = safeReadNoFollow(journalPath, 4 * 1024 * 1024).toString('utf8');
      const existingJournal = JSON.parse(existingRaw);
      if (existingJournal.status === 'COMMITTED' && existingJournal.receipt) {
        return existingJournal.receipt;
      }
      if (existingJournal.status === 'PREPARED' || existingJournal.status === 'COMMITTING') {
        throw fail('TX_IN_PROGRESS', `事务 ${txId} 处于未完成状态 (${existingJournal.status})，请先执行恢复`);
      }
      throw fail('TX_ALREADY_EXISTS', `事务 ${txId} 当前状态为 ${existingJournal.status}`);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const { doc, rawBuf } = readBotsDocumentSafe(vaultReal);
    const botIdx = doc.bots.findIndex(b => b && b.id === botId);
    if (botIdx < 0) throw fail('BOT_NOT_FOUND', `未找到 BOT: ${botId}`);

    const previousBotSnapshot = structuredClone(doc.bots[botIdx]);
    const prevMetaRev = Number.isInteger(previousBotSnapshot.metaRev) ? previousBotSnapshot.metaRev : 0;

    const mutationResult = await mutateBot(structuredClone(previousBotSnapshot), doc);
    let nextBot;
    let personaUpdateContent;
    let effectiveExpectedPersonaHash = expectedManagedPersonaHash;

    if (mutationResult && typeof mutationResult === 'object' && mutationResult.bot && typeof mutationResult.bot === 'object') {
      nextBot = structuredClone(mutationResult.bot);
      if (typeof mutationResult.personaBlock === 'string') {
        personaUpdateContent = mutationResult.personaBlock;
      } else if (typeof mutationResult.newPersonaContent === 'string') {
        personaUpdateContent = mutationResult.newPersonaContent;
      }
      if (effectiveExpectedPersonaHash === undefined && mutationResult.expectedManagedPersonaHash !== undefined) {
        effectiveExpectedPersonaHash = mutationResult.expectedManagedPersonaHash;
      }
    } else {
      nextBot = structuredClone(mutationResult);
    }

    if (!nextBot || typeof nextBot !== 'object' || nextBot.id !== botId) {
      throw fail('INVALID_BOT_MUTATION', 'mutateBot 必须返回合法的同一 Bot 对象');
    }

    nextBot.metaRev = prevMetaRev + 1;

    if (typeof personaUpdateContent === 'string') {
      const personaRes = replaceManagedPersonaBlock(nextBot.persona || '', {
        expectedManagedHash: effectiveExpectedPersonaHash,
        newContent: personaUpdateContent,
        txId,
      });
      if (!personaRes.ok) {
        throw fail(personaRes.code || 'ERR_MANAGED_MARKER_CORRUPTED', personaRes.error || '受管人设更新失败');
      }
      nextBot.persona = personaRes.persona;
    } else if (effectiveExpectedPersonaHash !== undefined && effectiveExpectedPersonaHash !== null) {
      const parsedPersona = parseManagedPersonaBlock(nextBot.persona || '');
      if (!parsedPersona.ok) {
        throw fail(parsedPersona.code || 'ERR_MANAGED_MARKER_CORRUPTED', '受管人设标记损坏');
      }
      if (parsedPersona.hasBlock && parsedPersona.managedHash !== effectiveExpectedPersonaHash) {
        throw fail('ERR_MANAGED_HASH_MISMATCH', '受管人设哈希不匹配');
      }
    }

    const normalizedSkills = collectActiveSkillsForMaterialization(nextBot, materializeSkills);
    const manifestHash = computeVersionManifestHash(normalizedSkills);
    nextBot.runtimeManifestHash = manifestHash;

    const nextDoc = { ...doc, bots: [...doc.bots] };
    nextDoc.bots[botIdx] = nextBot;

    const versionRelPath = path.join('runtime-skills', '.versions', botId, manifestHash);
    const journal = {
      schemaVersion: 'openbot.evolution-tx/1',
      txId,
      botId,
      status: 'PREPARED',
      createdAt: new Date().toISOString(),
      versionRelPath,
      manifestHash,
      metaRev: nextBot.metaRev,
      previousBotSnapshot,
      nextBotPayload: nextBot,
      skillsSnapshot: normalizedSkills,
      eventMeta: eventMeta || null,
      auditAppended: false,
      rolledBack: false,
      receipt: null,
    };

    // Stage 1: PREPARED (stage immutable version directory + write WAL; live state untouched)
    let versionDir;
    try {
      versionDir = writeImmutableVersionDir(vaultReal, botId, manifestHash, normalizedSkills, {
        txId,
        metaRev: nextBot.metaRev,
      });
      writeLedgerAtomic(journalPath, journal, vaultReal);
      if (typeof _onStage === 'function') await _onStage('PREPARED', journal);
    } catch (err) {
      journal.status = 'ABORTED';
      journal.abortedAt = new Date().toISOString();
      journal.error = { code: err.code || 'PREPARE_FAILED', message: err.message };
      try { writeLedgerAtomic(journalPath, journal, vaultReal); } catch (_) {}
      removeUnreferencedVersionDir(vaultReal, botId, manifestHash);
      throw err;
    }

    // Stage 2: COMMITTING (atomic bots.json write + atomic runtime-skills/<botId> pointer switch)
    let liveLink;
    try {
      journal.status = 'COMMITTING';
      journal.committingAt = new Date().toISOString();
      writeLedgerAtomic(journalPath, journal, vaultReal);
      if (typeof _onStage === 'function') await _onStage('COMMITTING', journal);

      writeBotsDocumentAtomic(vaultReal, nextDoc, rawBuf);
      liveLink = atomicSwitchRuntimePointer(vaultReal, botId, manifestHash);
    } catch (err) {
      // Remain in COMMITTING so recoverEvolutionJournal can deterministically Roll-Forward!
      journal.error = { code: err.code || 'COMMITTING_INTERRUPTED', message: err.message };
      try { writeLedgerAtomic(journalPath, journal, vaultReal); } catch (_) {}
      throw err;
    }

    // Stage 3: COMMITTED + append audit event
    const receipt = {
      ok: true,
      txId,
      botId,
      status: 'COMMITTED',
      metaRev: nextBot.metaRev,
      manifestHash,
      versionDir,
      liveLink,
      bot: nextBot,
      committedAt: new Date().toISOString(),
    };
    journal.status = 'COMMITTED';
    journal.committedAt = receipt.committedAt;
    journal.receipt = receipt;

    try {
      appendEvolutionEvent(vaultReal, {
        kind: eventMeta?.kind || 'evolution-tx-committed',
        txId,
        botId,
        assetId: eventMeta?.assetId || null,
        slug: eventMeta?.slug || null,
        metaRev: nextBot.metaRev,
        manifestHash,
        status: 'COMMITTED',
      });
      journal.auditAppended = true;
    } catch (_) {}

    writeLedgerAtomic(journalPath, journal, vaultReal);
    return receipt;
  });
}

/**
 * Recover unfinished WAL entries in `<vaultRoot>/.bot-studio/tx-journal/`:
 * - `PREPARED` -> `ABORTED` (cleanup unreferenced `.versions` directory)
 * - `COMMITTING` -> Roll-Forward Only (idempotent bots.json + pointer switch -> `COMMITTED`)
 */
async function recoverEvolutionJournal(vaultRoot) {
  const vaultReal = validateUserDataRoot(vaultRoot);
  const journalDir = path.join(vaultReal, '.bot-studio', 'tx-journal');
  try {
    verifyNoSymlinkChainWithinRoot(journalDir, [vaultReal]);
    const st = fs.lstatSync(journalDir);
    if (!st.isDirectory()) return { ok: true, checked: 0, aborted: [], rolledForward: [] };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true, checked: 0, aborted: [], rolledForward: [] };
    throw err;
  }

  const entries = fs.readdirSync(journalDir)
    .filter(name => name.endsWith('.json') && !name.startsWith('.'))
    .sort();

  const aborted = [];
  const rolledForward = [];
  let checked = 0;

  for (const name of entries) {
    const jPath = path.join(journalDir, name);
    let jSt;
    try {
      jSt = fs.lstatSync(jPath);
    } catch (_) {
      continue;
    }
    if (jSt.isSymbolicLink() || !jSt.isFile() || !isSameUid(jSt)) continue;

    let journal;
    try {
      journal = JSON.parse(safeReadNoFollow(jPath, 4 * 1024 * 1024).toString('utf8'));
    } catch (_) {
      continue;
    }
    if (!journal || !validBotId(journal.botId) || !validTxId(journal.txId)) continue;
    checked++;

    if (journal.status === 'PREPARED') {
      await withBotLock(journal.botId, async () => {
        journal.status = 'ABORTED';
        journal.abortedAt = new Date().toISOString();
        journal.abortReason = 'crash_before_commit';
        writeLedgerAtomic(jPath, journal, vaultReal);
        removeUnreferencedVersionDir(vaultReal, journal.botId, journal.manifestHash);
        aborted.push({ txId: journal.txId, botId: journal.botId, manifestHash: journal.manifestHash });
      });
    } else if (journal.status === 'COMMITTING') {
      await withBotLock(journal.botId, async () => {
        const { doc, rawBuf } = readBotsDocumentSafe(vaultReal);
        const idx = doc.bots.findIndex(b => b && b.id === journal.botId);
        const nextBot = journal.nextBotPayload;
        if (idx >= 0 && nextBot && typeof nextBot === 'object') {
          const curRev = Number.isInteger(doc.bots[idx].metaRev) ? doc.bots[idx].metaRev : 0;
          const targetRev = Number.isInteger(nextBot.metaRev) ? nextBot.metaRev : curRev + 1;
          if (curRev < targetRev) {
            const nextDoc = { ...doc, bots: [...doc.bots] };
            nextDoc.bots[idx] = nextBot;
            writeBotsDocumentAtomic(vaultReal, nextDoc, rawBuf);
          }
        }

        const skillsList = Array.isArray(journal.skillsSnapshot) ? journal.skillsSnapshot : [];
        const versionDir = writeImmutableVersionDir(vaultReal, journal.botId, journal.manifestHash, skillsList, {
          txId: journal.txId,
          metaRev: nextBot?.metaRev ?? journal.metaRev,
        });
        const liveLink = atomicSwitchRuntimePointer(vaultReal, journal.botId, journal.manifestHash);

        journal.status = 'COMMITTED';
        journal.recoveredAt = new Date().toISOString();
        journal.rolledForward = true;
        journal.receipt = journal.receipt || {
          ok: true,
          txId: journal.txId,
          botId: journal.botId,
          status: 'COMMITTED',
          metaRev: nextBot?.metaRev ?? journal.metaRev ?? null,
          manifestHash: journal.manifestHash,
          versionDir,
          liveLink,
          rolledForward: true,
        };

        if (!journal.auditAppended) {
          try {
            appendEvolutionEvent(vaultReal, {
              kind: 'evolution-tx-rolled-forward',
              txId: journal.txId,
              botId: journal.botId,
              assetId: journal.eventMeta?.assetId || null,
              slug: journal.eventMeta?.slug || null,
              metaRev: nextBot?.metaRev ?? journal.metaRev ?? null,
              manifestHash: journal.manifestHash,
              status: 'COMMITTED',
            });
            journal.auditAppended = true;
          } catch (_) {}
        }
        writeLedgerAtomic(jPath, journal, vaultReal);
        rolledForward.push({ txId: journal.txId, botId: journal.botId, manifestHash: journal.manifestHash });
      });
    }
  }

  return { ok: true, checked, aborted, rolledForward };
}

function readReadySentinel(vaultReal, botId, expectedManifestHash) {
  const runtimeRoot = path.join(vaultReal, 'runtime-skills');
  const liveLink = path.join(runtimeRoot, botId);
  const versionsBotRoot = path.join(runtimeRoot, '.versions', botId);
  try {
    const liveSt = fs.lstatSync(liveLink);
    if (!isSameUid(liveSt)) return { ok: false, reason: 'UID_MISMATCH' };
    const liveReal = fs.realpathSync(liveLink);
    const verRootReal = fs.realpathSync(versionsBotRoot);
    if (!withinRoot(liveReal, verRootReal) || liveReal === verRootReal) {
      return { ok: false, reason: 'NOT_VERSIONED_POINTER' };
    }
    const readyPath = path.join(liveReal, READY_SENTINEL_FILE);
    const readyBuf = safeReadNoFollow(readyPath, 64 * 1024);
    const ready = JSON.parse(readyBuf.toString('utf8'));
    if (!ready || ready.manifestHash !== expectedManifestHash) {
      return { ok: false, reason: 'SENTINEL_MISMATCH' };
    }
    return { ok: true, runtimeDir: liveReal, ready };
  } catch (err) {
    return { ok: false, reason: err.code || 'READY_CHECK_FAILED' };
  }
}

/**
 * O(1) runtime read barrier: checks `.ready === expectedManifestHash`;
 * if mismatched or missing, acquires `withBotLock` and self-heals the immutable version + pointer.
 */
async function ensureMaterialized(vaultRoot, botId, botRecord, options = {}) {
  if (!validBotId(botId)) throw fail('INVALID_BOT_ID', 'Bot ID 无效');
  const vaultReal = validateUserDataRoot(vaultRoot);
  const normalizedSkills = collectActiveSkillsForMaterialization(botRecord, options.materializeSkills);
  const expectedManifestHash = (typeof options.expectedManifestHash === 'string' && options.expectedManifestHash)
    || (typeof botRecord?.runtimeManifestHash === 'string' && botRecord.runtimeManifestHash)
    || computeVersionManifestHash(normalizedSkills);

  // Fast O(1) path
  const fastCheck = readReadySentinel(vaultReal, botId, expectedManifestHash);
  if (fastCheck.ok) {
    return {
      ok: true,
      healed: false,
      manifestHash: expectedManifestHash,
      runtimeDir: fastCheck.runtimeDir,
    };
  }

  // Locked self-heal rebuild path
  return withBotLock(botId, async () => {
    const doubleCheck = readReadySentinel(vaultReal, botId, expectedManifestHash);
    if (doubleCheck.ok) {
      return {
        ok: true,
        healed: false,
        manifestHash: expectedManifestHash,
        runtimeDir: doubleCheck.runtimeDir,
      };
    }

    const versionDir = writeImmutableVersionDir(vaultReal, botId, expectedManifestHash, normalizedSkills, {
      txId: options.txId || 'self-heal',
      metaRev: Number.isInteger(botRecord?.metaRev) ? botRecord.metaRev : null,
    });
    const liveLink = atomicSwitchRuntimePointer(vaultReal, botId, expectedManifestHash);

    return {
      ok: true,
      healed: true,
      manifestHash: expectedManifestHash,
      runtimeDir: fs.realpathSync(liveLink),
      versionDir,
      healReason: fastCheck.reason,
    };
  });
}

/**
 * Roll back an evolution / bot-forge WAL transaction (`txId`) under per-bot lock,
 * restoring both skill slots and managed persona block while preserving unmanaged user persona edits.
 */
async function rollbackEvolutionTransaction({
  vaultRoot,
  botId = '',
  txId,
  preserveUnmanagedPersonaEdits = true,
} = {}) {
  if (!validTxId(txId)) throw fail('INVALID_TX_ID', 'txId 格式无效');
  const vaultReal = validateUserDataRoot(vaultRoot);
  const journalPath = path.join(vaultReal, '.bot-studio', 'tx-journal', `${txId}.json`);
  verifyNoSymlinkChainWithinRoot(journalPath, [vaultReal]);

  const rawJournal = safeReadNoFollow(journalPath, 4 * 1024 * 1024).toString('utf8');
  const initialJournal = JSON.parse(rawJournal);
  const targetBotId = botId || initialJournal.botId;
  if (!validBotId(targetBotId) || targetBotId !== initialJournal.botId) {
    throw fail('BOT_ID_MISMATCH', 'txId 与 botId 不匹配');
  }

  return withBotLock(targetBotId, async () => {
    const journal = JSON.parse(safeReadNoFollow(journalPath, 4 * 1024 * 1024).toString('utf8'));
    if (journal.rolledBack === true) {
      return {
        ok: true,
        txId,
        botId: targetBotId,
        alreadyRolledBack: true,
        metaRev: journal.rollbackMetaRev ?? null,
      };
    }
    if (journal.status !== 'COMMITTED') {
      throw fail('TX_NOT_COMMITTED', `事务 ${txId} 状态为 ${journal.status}，无法回滚`);
    }

    const prevBot = journal.previousBotSnapshot;
    if (!prevBot || typeof prevBot !== 'object') {
      throw fail('MISSING_PREVIOUS_SNAPSHOT', '事务缺少回滚快照');
    }

    const { doc, rawBuf } = readBotsDocumentSafe(vaultReal);
    const botIdx = doc.bots.findIndex(b => b && b.id === targetBotId);
    if (botIdx < 0) throw fail('BOT_NOT_FOUND', `未找到 BOT: ${targetBotId}`);

    const currentBot = doc.bots[botIdx];
    const nextRev = (Number.isInteger(currentBot.metaRev) ? currentBot.metaRev : 0) + 1;
    const restoredBot = structuredClone(currentBot);

    restoredBot.skills = structuredClone(Array.isArray(prevBot.skills) ? prevBot.skills : []);
    if (Array.isArray(prevBot.attachedLocalSkills)) {
      restoredBot.attachedLocalSkills = structuredClone(prevBot.attachedLocalSkills);
    } else {
      delete restoredBot.attachedLocalSkills;
    }
    restoredBot.disabledSkillIds = Array.isArray(prevBot.disabledSkillIds) ? [...prevBot.disabledSkillIds] : [];
    restoredBot.metaRev = nextRev;

    if (preserveUnmanagedPersonaEdits) {
      const prevParsed = parseManagedPersonaBlock(typeof prevBot.persona === 'string' ? prevBot.persona : '');
      const curParsed = parseManagedPersonaBlock(typeof currentBot.persona === 'string' ? currentBot.persona : '');
      if (prevParsed.ok && curParsed.ok) {
        if (prevParsed.hasBlock) {
          const rep = replaceManagedPersonaBlock(currentBot.persona || '', {
            newContent: prevParsed.managedContent,
            txId: prevParsed.txId || `rb-${txId}`,
          });
          if (!rep.ok) throw fail(rep.code, rep.error);
          restoredBot.persona = rep.persona;
        } else if (curParsed.hasBlock) {
          const stripped = `${curParsed.prefix.replace(/\n+$/, '')}${curParsed.suffix ? '\n' + curParsed.suffix.replace(/^\n+/, '') : ''}`.trimEnd();
          restoredBot.persona = stripped ? stripped + '\n' : '';
        }
      } else {
        restoredBot.persona = typeof prevBot.persona === 'string' ? prevBot.persona : '';
      }
    } else {
      restoredBot.persona = typeof prevBot.persona === 'string' ? prevBot.persona : '';
    }

    const restoredSkills = collectActiveSkillsForMaterialization(restoredBot);
    const prevManifestHash = typeof prevBot.runtimeManifestHash === 'string' && prevBot.runtimeManifestHash
      ? prevBot.runtimeManifestHash
      : computeVersionManifestHash(restoredSkills);
    restoredBot.runtimeManifestHash = prevManifestHash;

    const nextDoc = { ...doc, bots: [...doc.bots] };
    nextDoc.bots[botIdx] = restoredBot;
    writeBotsDocumentAtomic(vaultReal, nextDoc, rawBuf);

    writeImmutableVersionDir(vaultReal, targetBotId, prevManifestHash, restoredSkills, {
      txId: `rb-${txId}`,
      metaRev: nextRev,
    });
    const liveLink = atomicSwitchRuntimePointer(vaultReal, targetBotId, prevManifestHash);

    journal.rolledBack = true;
    journal.rolledBackAt = new Date().toISOString();
    journal.rollbackMetaRev = nextRev;
    writeLedgerAtomic(journalPath, journal, vaultReal);

    try {
      appendEvolutionEvent(vaultReal, {
        kind: 'evolution-tx-rolled-back',
        txId,
        botId: targetBotId,
        assetId: journal.eventMeta?.assetId || null,
        slug: journal.eventMeta?.slug || null,
        metaRev: nextRev,
        manifestHash: prevManifestHash,
        status: 'ROLLED_BACK',
      });
    } catch (_) {}

    return {
      ok: true,
      txId,
      botId: targetBotId,
      alreadyRolledBack: false,
      metaRev: nextRev,
      manifestHash: prevManifestHash,
      liveLink,
      bot: restoredBot,
    };
  });
}

/**
 * Pure causal reconciler for renderer save requests (`saveRendererState`),
 * preventing stale renderer snapshots from clobbering `promoted_to_manual` skills.
 */
function reconcileCausalRendererSave({ existingBot, incomingBot, lastServedRev = 0 } = {}) {
  const existing = existingBot && typeof existingBot === 'object' ? existingBot : {};
  const incoming = incomingBot && typeof incomingBot === 'object' ? incomingBot : {};
  const servedRev = Number.isFinite(Number(lastServedRev)) ? Number(lastServedRev) : 0;

  const existingSkills = Array.isArray(existing.skills) ? existing.skills : [];
  const incomingSkills = Array.isArray(incoming.skills) ? [...incoming.skills] : [];
  const existingAttachments = Array.isArray(existing.attachedLocalSkills) ? existing.attachedLocalSkills : [];

  const normSlug = s => String(s?.slug || s?.id || s?.name || '').trim().toLowerCase();
  const incomingSlugs = new Set(incomingSkills.map(normSlug).filter(Boolean));
  const incomingIds = new Set(incomingSkills.map(s => String(s?.id || '')).filter(Boolean));

  const nextAttachments = existingAttachments.map(att => (att && typeof att === 'object' ? { ...att } : att));
  const changes = [];
  const nowIso = new Date().toISOString();
  const nextRev = Math.max(Number(existing.metaRev) || 0, Number(incoming.metaRev) || 0) + 1;

  for (let i = 0; i < nextAttachments.length; i++) {
    const att = nextAttachments[i];
    if (!att || typeof att !== 'object' || att.status !== 'promoted_to_manual') continue;
    const slugKey = String(att.slug || att.id || att.name || '').trim().toLowerCase();
    const skillId = att.promotedSkillId || att.skillId || att.id || '';
    const presentInIncoming = Boolean(
      (slugKey && incomingSlugs.has(slugKey)) ||
      (skillId && incomingIds.has(String(skillId)))
    );
    if (presentInIncoming) continue;

    const promotedAtRev = Number.isFinite(Number(att.promotedAtRev)) ? Number(att.promotedAtRev) : 0;
    if (servedRev < promotedAtRev) {
      // Stale renderer snapshot predates promotion: auto-restore the promoted skill!
      const restoredSkill = att.promotedSkill && typeof att.promotedSkill === 'object'
        ? structuredClone(att.promotedSkill)
        : structuredClone(existingSkills.find(s => normSlug(s) === slugKey || (skillId && s?.id === skillId)));
      if (restoredSkill) {
        incomingSkills.push(restoredSkill);
        if (slugKey) incomingSlugs.add(slugKey);
        if (restoredSkill.id) incomingIds.add(String(restoredSkill.id));
        changes.push({ slug: slugKey, action: 'restored_stale_save', promotedAtRev, lastServedRev: servedRev });
      }
    } else {
      // User intentionally removed the promoted skill after seeing it: transition to unlinked_by_user!
      att.status = 'unlinked_by_user';
      att.unlinkedAt = nowIso;
      att.unlinkedAtRev = nextRev;
      changes.push({ slug: slugKey, action: 'unlinked_by_user', promotedAtRev, lastServedRev: servedRev });
    }
  }

  return {
    bot: {
      ...incoming,
      skills: incomingSkills,
      attachedLocalSkills: nextAttachments,
      metaRev: nextRev,
    },
    changes,
  };
}

module.exports = {
  isExternalVolumePath,
  ControlPlaneWatcher,
  withBotLock,
  applySyncPlan,
  rollbackSyncOperation,
  appendEvolutionEvent,
  readEvolutionTimeline,
  applyEvolutionTransaction,
  recoverEvolutionJournal,
  ensureMaterialized,
  rollbackEvolutionTransaction,
  reconcileCausalRendererSave,
};
