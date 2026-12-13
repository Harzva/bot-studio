'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CANONICAL_CLI_TARGETS = Object.freeze([
  '.agents/skills',
  '.codex/skills',
  '.claude/skills',
  '.dsh/skills'
]);

const STATE_RELATIVE_PATH = '.openbot/skill-install-state.json';
const MAX_SKILL_BYTES = 1024 * 1024;
const VALID_SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORBIDDEN_ROOT_PATTERN = /(?:^|[\\/])(?:\.codex|(?:[^\\/]*\.)?chatgpt-plan|chatgpt-plan-homes|(?:[^\\/]*\.)?codex-homes|auth\.json)(?:[\\/]|$)/i;

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch (_) {
    return targetPath;
  }
}

function isForbiddenSyncRoot(candidatePath, userHomeTargets, codexHomeTargets) {
  const parsedRoot = path.parse(candidatePath).root;
  if (candidatePath === parsedRoot) return true;
  if (userHomeTargets.includes(candidatePath)) return true;
  for (const codexHome of codexHomeTargets) {
    if (codexHome && (candidatePath === codexHome || candidatePath.startsWith(codexHome + path.sep))) {
      return true;
    }
  }
  return FORBIDDEN_ROOT_PATTERN.test(candidatePath);
}

function assertSafeSyncRoot(rootInput) {
  if (typeof rootInput !== 'string' || !rootInput.trim() || /\0/.test(rootInput)) {
    throw fail('SKILL_SYNC_ROOT_INVALID', '请提供有效的绝对项目根目录路径');
  }
  if (!path.isAbsolute(rootInput)) {
    throw fail('SKILL_SYNC_ROOT_INVALID', '技能同步根目录必须是绝对路径');
  }
  const resolved = path.resolve(rootInput);
  const userHome = path.resolve(os.homedir());
  const userHomeTargets = Array.from(new Set([userHome, safeRealpath(userHome)]));
  const codexHomeRaw = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : '';
  const codexHomeTargets = codexHomeRaw ? Array.from(new Set([codexHomeRaw, safeRealpath(codexHomeRaw)])) : [];
  if (isForbiddenSyncRoot(resolved, userHomeTargets, codexHomeTargets)) {
    throw fail('SKILL_SYNC_FORBIDDEN_ROOT', '技能同步仅限项目工作区目录，禁止指向用户主目录或 Codex 登录凭据目录');
  }
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    throw fail('SKILL_SYNC_ROOT_INVALID', `项目根目录不可访问：${error.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw fail('SKILL_SYNC_SYMLINK_REFUSED', '拒绝通过符号链接目录同步技能', { path: resolved });
  }
  if (!stat.isDirectory()) {
    throw fail('SKILL_SYNC_ROOT_INVALID', '技能同步根目录必须是文件夹');
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolved);
  } catch (error) {
    throw fail('SKILL_SYNC_ROOT_INVALID', `项目根目录不可访问：${error.message}`);
  }
  if (isForbiddenSyncRoot(realRoot, userHomeTargets, codexHomeTargets)) {
    throw fail('SKILL_SYNC_FORBIDDEN_ROOT', '技能同步仅限项目工作区目录，禁止指向用户主目录或 Codex 登录凭据目录');
  }
  return resolved;
}

function assertNoSymlinkSegments(rootDir, relativeSegments, { createDirs = false, dirMode = 0o755 } = {}) {
  let cursor = rootDir;
  for (let i = 0; i < relativeSegments.length; i++) {
    const seg = relativeSegments[i];
    if (typeof seg !== 'string' || !seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || /\0/.test(seg)) {
      throw fail('SKILL_SYNC_PATH_INVALID', '检测到非法路径段');
    }
    cursor = path.join(cursor, seg);
    const isLast = i === relativeSegments.length - 1;
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (createDirs && !isLast) {
          fs.mkdirSync(cursor, { mode: dirMode });
          stat = fs.lstatSync(cursor);
        } else {
          return { exists: false, path: cursor, stat: null };
        }
      } else {
        throw fail('SKILL_SYNC_IO_ERROR', `检查路径失败：${error.message}`, { path: cursor });
      }
    }
    if (stat.isSymbolicLink()) {
      throw fail('SKILL_SYNC_SYMLINK_REFUSED', `安全拒绝：路径包含符号链接 (${seg})`, { path: cursor });
    }
    if (!isLast && !stat.isDirectory()) {
      throw fail('SKILL_SYNC_PATH_INVALID', `中间路径不是目录：${seg}`, { path: cursor });
    }
    if (isLast) {
      return { exists: true, path: cursor, stat };
    }
  }
  return { exists: true, path: cursor, stat: fs.lstatSync(cursor) };
}

function readRegularFileNoFollow(filePath, maxBytes = MAX_SKILL_BYTES) {
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw fail('SKILL_SYNC_PATH_INVALID', '目标不是常规文件', { path: filePath });
    }
    if (stat.nlink !== 1) {
      throw fail('SKILL_SYNC_SYMLINK_REFUSED', '安全拒绝：文件存在硬链接', { path: filePath });
    }
    if (stat.size > maxBytes) {
      throw fail('SKILL_SYNC_FILE_TOO_LARGE', 'SKILL.md 文件体积超出 1 MiB 限制', { path: filePath });
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buf.subarray(0, offset);
  } catch (error) {
    if (error.code === 'ELOOP') {
      throw fail('SKILL_SYNC_SYMLINK_REFUSED', '安全拒绝：检测到符号链接文件', { path: filePath });
    }
    if (error.code && error.code.startsWith('SKILL_SYNC_')) throw error;
    throw fail('SKILL_SYNC_IO_ERROR', `读取文件失败：${error.message}`, { path: filePath });
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function writeFileAtomicSafe(rootDir, relativeSegments, contentBuf, mode = 0o644) {
  const info = assertNoSymlinkSegments(rootDir, relativeSegments, { createDirs: true, dirMode: 0o755 });
  if (info.exists && info.stat) {
    if (info.stat.isSymbolicLink() || !info.stat.isFile() || info.stat.nlink !== 1) {
      throw fail('SKILL_SYNC_SYMLINK_REFUSED', '安全拒绝：目标位置不是独立的常规文件', { path: info.path });
    }
  }
  const dir = path.dirname(info.path);
  const base = path.basename(info.path);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
    fs.writeSync(fd, contentBuf, 0, contentBuf.length);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, info.path);
    return info.path;
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw error;
  }
}

function validateTargets(targets) {
  const list = Array.isArray(targets) && targets.length ? targets : CANONICAL_CLI_TARGETS;
  const out = [];
  for (const t of list) {
    if (!CANONICAL_CLI_TARGETS.includes(t)) {
      throw fail('SKILL_SYNC_TARGET_INVALID', `不支持的同步目标目录：${String(t)}`);
    }
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

function listCanonicalSkills({ root } = {}) {
  const safeRoot = assertSafeSyncRoot(root);
  const skillsDirCheck = assertNoSymlinkSegments(safeRoot, ['skills']);
  if (!skillsDirCheck.exists) {
    return { ok: true, root: safeRoot, skills: [] };
  }
  if (!skillsDirCheck.stat.isDirectory()) {
    throw fail('SKILL_SYNC_PATH_INVALID', 'skills 必须是目录', { path: skillsDirCheck.path });
  }
  const entries = fs.readdirSync(skillsDirCheck.path, { withFileTypes: true });
  const skills = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const itemDirCheck = assertNoSymlinkSegments(safeRoot, ['skills', entry.name]);
    if (entry.isSymbolicLink() || itemDirCheck.stat?.isSymbolicLink()) {
      throw fail('SKILL_SYNC_SYMLINK_REFUSED', `安全拒绝：技能目录 ${entry.name} 是符号链接`, { path: itemDirCheck.path });
    }
    if (!VALID_SKILL_ID.test(entry.name) || entry.name === '.' || entry.name === '..') continue;
    if (!itemDirCheck.stat?.isDirectory()) continue;
    const skillMdCheck = assertNoSymlinkSegments(safeRoot, ['skills', entry.name, 'SKILL.md']);
    if (!skillMdCheck.exists) continue;
    const buf = readRegularFileNoFollow(skillMdCheck.path);
    skills.push({
      id: entry.name,
      path: skillMdCheck.path,
      bytes: buf.length,
      sha256: sha256(buf),
      content: buf
    });
  }
  skills.sort((a, b) => a.id.localeCompare(b.id));
  return { ok: true, root: safeRoot, skills };
}

function readInstallState(safeRoot) {
  const stateSegments = ['.openbot', 'skill-install-state.json'];
  const check = assertNoSymlinkSegments(safeRoot, stateSegments);
  if (!check.exists) {
    return { schema: 1, updatedAt: null, entries: {} };
  }
  const raw = readRegularFileNoFollow(check.path, 4 * 1024 * 1024).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw fail('SKILL_SYNC_STATE_CORRUPT', `安装状态文件格式错误：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw fail('SKILL_SYNC_STATE_CORRUPT', '安装状态文件格式无效');
  }
  return {
    schema: 1,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    entries: parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries) ? parsed.entries : {}
  };
}

function syncCanonicalSkills({ root, force = false, targets } = {}) {
  const safeRoot = assertSafeSyncRoot(root);
  const selectedTargets = validateTargets(targets);
  const { skills } = listCanonicalSkills({ root: safeRoot });
  const state = readInstallState(safeRoot);
  const nowIso = new Date().toISOString();

  const created = [];
  const updated = [];
  const overwritten = [];
  const unchanged = [];
  const conflicts = [];

  for (const skill of skills) {
    if (!state.entries[skill.id] || typeof state.entries[skill.id] !== 'object') {
      state.entries[skill.id] = { sourceSha256: skill.sha256, targets: {} };
    }
    const entryState = state.entries[skill.id];
    entryState.sourceSha256 = skill.sha256;
    if (!entryState.targets || typeof entryState.targets !== 'object') {
      entryState.targets = {};
    }

    for (const targetDir of selectedTargets) {
      const targetSegs = [...targetDir.split('/'), skill.id, 'SKILL.md'];
      const existing = assertNoSymlinkSegments(safeRoot, targetSegs);
      if (!existing.exists) {
        const writtenPath = writeFileAtomicSafe(safeRoot, targetSegs, skill.content, 0o644);
        entryState.targets[targetDir] = { sha256: skill.sha256, syncedAt: nowIso };
        created.push({ skillId: skill.id, targetDir, path: writtenPath, sha256: skill.sha256 });
        continue;
      }

      const currentBuf = readRegularFileNoFollow(existing.path);
      const currentSha = sha256(currentBuf);
      const recordedSha = entryState.targets[targetDir]?.sha256 || null;

      if (currentSha === skill.sha256) {
        entryState.targets[targetDir] = { sha256: skill.sha256, syncedAt: entryState.targets[targetDir]?.syncedAt || nowIso };
        unchanged.push({ skillId: skill.id, targetDir, path: existing.path, sha256: currentSha });
        continue;
      }

      const managedUnedited = Boolean(recordedSha && currentSha === recordedSha);
      if (managedUnedited) {
        const writtenPath = writeFileAtomicSafe(safeRoot, targetSegs, skill.content, 0o644);
        entryState.targets[targetDir] = { sha256: skill.sha256, syncedAt: nowIso };
        updated.push({ skillId: skill.id, targetDir, path: writtenPath, sha256: skill.sha256 });
        continue;
      }

      if (force === true) {
        const writtenPath = writeFileAtomicSafe(safeRoot, targetSegs, skill.content, 0o644);
        entryState.targets[targetDir] = { sha256: skill.sha256, syncedAt: nowIso };
        overwritten.push({ skillId: skill.id, targetDir, path: writtenPath, sha256: skill.sha256, previousSha256: currentSha });
      } else {
        conflicts.push({
          skillId: skill.id,
          targetDir,
          path: existing.path,
          reason: recordedSha ? 'modified' : 'unmanaged',
          currentSha256: currentSha,
          expectedSha256: recordedSha
        });
      }
    }
  }

  state.updatedAt = nowIso;
  const statePath = writeFileAtomicSafe(
    safeRoot,
    ['.openbot', 'skill-install-state.json'],
    Buffer.from(JSON.stringify(state, null, 2) + '\n', 'utf8'),
    0o600
  );

  return {
    ok: conflicts.length === 0,
    ...(conflicts.length ? { code: 'SKILL_SYNC_CONFLICT' } : {}),
    root: safeRoot,
    stateFile: statePath,
    skillsCount: skills.length,
    targets: selectedTargets,
    created,
    updated,
    overwritten,
    unchanged,
    conflicts
  };
}

module.exports = {
  CANONICAL_CLI_TARGETS,
  STATE_RELATIVE_PATH,
  assertSafeSyncRoot,
  assertNoSymlinkSegments,
  listCanonicalSkills,
  syncCanonicalSkills
};
