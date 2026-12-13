'use strict';

// Locate native Claude Code sessions through owned filesystem metadata and bounded
// JSONL header identity checks without touching credentials or rewriting history.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readOnlyFiles: { ownedFile, safeRead } } = require('./codex-history/index.cjs');
const { sameDevInoIdentity } = require('./fs-identity');

const MAX_PREFIX_BYTES = 256 * 1024;
const MAX_PREFIX_LINES = 200;
const MAX_WORKSPACES = 12000;
const UUID_RE = /^[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}$/;
const identity = stat => stat.dev + ':' + stat.ino;
const sourceIdentity = home => 'claude-source-' + createHash('sha256').update(home).digest('hex').slice(0, 32);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validAbsolute(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value) && !value.includes('\0');
}

function effectiveClaudeConfigDir(env = process.env, home = os.homedir()) {
  const configured = env.CLAUDE_CONFIG_DIR;
  if (typeof configured === 'string' && configured.length > 0) {
    return validAbsolute(configured) ? path.resolve(configured) : null;
  }
  return validAbsolute(home) ? path.resolve(path.join(home, '.claude')) : null;
}

function validProjectDirKey(key) {
  return typeof key === 'string' && key.length > 0 && Buffer.byteLength(key) <= 255 &&
    key !== '.' && key !== '..' && !/[/\\\x00-\x1f\x7f]/.test(key);
}

function ownedDirectory(directory) {
  let stat;
  try {
    stat = fs.lstatSync(directory, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') fail('CLAUDE_NATIVE_SOURCE_UNAVAILABLE', '找不到 Claude Code 原生会话目录');
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== directory ||
      (stat.mode & 0o022n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid()))) {
    fail('CLAUDE_NATIVE_SOURCE_UNSAFE', 'Claude Code 原生会话的来源目录不安全');
  }
  return stat;
}

function checkSessionFile(sessionFile) {
  let st;
  try {
    st = ownedFile(sessionFile);
  } catch (error) {
    if (error.code === 'CODEX_HISTORY_SOURCE_MISSING') {
      fail('CLAUDE_NATIVE_SOURCE_UNAVAILABLE', '找不到原 Claude Code 会话记录');
    }
    if (error.code === 'CODEX_HISTORY_UNSAFE_SOURCE') {
      fail('CLAUDE_NATIVE_SOURCE_UNSAFE', 'Claude Code 原生会话记录的来源不安全');
    }
    throw error;
  }
  if (st.mode & 0o022) {
    fail('CLAUDE_NATIVE_SOURCE_UNSAFE', 'Claude Code 原生会话记录的文件权限不安全');
  }
  return st;
}

function readPrefixLines(sessionFile) {
  const before = checkSessionFile(sessionFile);
  let text;
  if (before.size <= MAX_PREFIX_BYTES) {
    text = safeRead(sessionFile, MAX_PREFIX_BYTES);
  } else {
    const fd = fs.openSync(sessionFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (opened.ino !== before.ino || opened.dev !== before.dev) {
        fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话记录在读取期间发生变化');
      }
      const buf = Buffer.alloc(MAX_PREFIX_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, MAX_PREFIX_BYTES, 0);
      const after = checkSessionFile(sessionFile);
      if (after.ino !== before.ino || after.dev !== before.dev) {
        fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话记录在读取期间发生变化');
      }
      const slice = buf.subarray(0, bytesRead).toString('utf8');
      const lastNewline = slice.lastIndexOf('\n');
      text = lastNewline >= 0 ? slice.slice(0, lastNewline) : slice;
    } finally {
      fs.closeSync(fd);
    }
  }
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    lines.push(raw);
    if (lines.length >= MAX_PREFIX_LINES) break;
  }
  return lines;
}

function readSession(home, projectDirKey, nativeThreadId) {
  if (!validProjectDirKey(projectDirKey)) {
    fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话工作区标识无效');
  }
  const projectDir = path.join(home, 'projects', projectDirKey);
  const projectDirStat = ownedDirectory(projectDir);
  const projectDirIdentity = identity(projectDirStat);
  const sessionFile = path.join(projectDir, nativeThreadId + '.jsonl');
  const lines = readPrefixLines(sessionFile);
  let rawCwd = null;
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话记录格式无效');
    }
    if (!record || typeof record !== 'object') continue;
    if (record.sessionId && record.sessionId !== nativeThreadId) {
      fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话身份或原工作目录无法核对');
    }
    if (!rawCwd && validAbsolute(record.cwd)) {
      rawCwd = record.cwd;
    }
  }
  if (!rawCwd) {
    fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话缺少有效原工作目录');
  }
  let canonicalCwd;
  try {
    canonicalCwd = fs.realpathSync(rawCwd);
    if (!fs.statSync(canonicalCwd).isDirectory()) {
      fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话的原工作目录无效');
    }
  } catch (error) {
    if (error.code?.startsWith('CLAUDE_NATIVE_SOURCE_')) throw error;
    fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话的原工作目录不可用');
  }
  if (identity(ownedDirectory(projectDir)) !== projectDirIdentity) {
    fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话目录在核对期间发生变化');
  }
  return { cwd: canonicalCwd, projectDirIdentity, projectDirStat };
}

function checkedSource(read) {
  try {
    return read();
  } catch (error) {
    if (error.code?.startsWith('CLAUDE_NATIVE_SOURCE_')) throw error;
    if (error.code === 'CODEX_HISTORY_UNSAFE_SOURCE') fail('CLAUDE_NATIVE_SOURCE_UNSAFE', 'Claude Code 原生会话的来源不安全');
    if (error.code === 'CODEX_HISTORY_SOURCE_CHANGED') fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话在核对期间发生变化');
    fail('CLAUDE_NATIVE_SOURCE_UNAVAILABLE', '无法读取 Claude Code 原生会话的来源记录');
  }
}

function locateClaudeNativeSource({ home, sourceId, threadId }) {
  if (!home || home !== effectiveClaudeConfigDir() || sourceId !== sourceIdentity(home)) {
    fail('CLAUDE_NATIVE_SOURCE_UNAVAILABLE', '请选择当前 Claude Code 运行环境的原生会话');
  }
  const prefix = sourceId + ':thread:';
  const nativeThreadId = typeof threadId === 'string' && threadId.startsWith(prefix) ? threadId.slice(prefix.length) : '';
  if (!UUID_RE.test(nativeThreadId)) {
    fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话标识无效');
  }
  return checkedSource(() => {
    const homeIdentity = identity(ownedDirectory(home));
    const projectsDir = path.join(home, 'projects');
    ownedDirectory(projectsDir);
    let selected = null;
    let visited = 0;
    const entries = fs.opendirSync(projectsDir);
    try {
      for (let entry; (entry = entries.readSync()); ) {
        visited++;
        if (visited > MAX_WORKSPACES) {
          fail('CLAUDE_NATIVE_SOURCE_UNAVAILABLE', 'Claude Code 工作区过多，无法安全核对原生会话');
        }
        if (entry.isSymbolicLink() || !entry.isDirectory() || !validProjectDirKey(entry.name)) continue;
        const candidateFile = path.join(projectsDir, entry.name, nativeThreadId + '.jsonl');
        try {
          fs.lstatSync(candidateFile);
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        if (selected) {
          fail('CLAUDE_NATIVE_SOURCE_MISMATCH', '同一 Claude Code 原生会话标识对应多个目录');
        }
        selected = entry.name;
      }
    } finally {
      entries.closeSync();
    }
    if (!selected) {
      fail('CLAUDE_NATIVE_SOURCE_UNAVAILABLE', '找不到原 Claude Code 会话');
    }
    const sessionInfo = readSession(home, selected, nativeThreadId);
    if (identity(ownedDirectory(home)) !== homeIdentity) {
      fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话来源在核对期间发生变化');
    }
    return {
      adapterId: 'claude',
      sourceId,
      sourceThreadId: threadId,
      nativeThreadId,
      homeIdentity,
      projectDirKey: selected,
      projectDirIdentity: sessionInfo.projectDirIdentity,
      cwd: sessionInfo.cwd
    };
  });
}

function assertClaudeNativeSource(source, { env = process.env, cwd } = {}) {
  const home = effectiveClaudeConfigDir(env);
  if (!home || source?.adapterId !== 'claude' || source.sourceId !== sourceIdentity(home) ||
      !UUID_RE.test(source.nativeThreadId || '') || source.sourceThreadId !== source.sourceId + ':thread:' + source.nativeThreadId ||
      !validProjectDirKey(source.projectDirKey) || (cwd !== undefined && source.cwd !== cwd)) {
    fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话的来源或原工作目录已变化');
  }
  return checkedSource(() => {
    const homeStat = ownedDirectory(home);
    const homeIdentity = identity(homeStat);
    ownedDirectory(path.join(home, 'projects'));
    const current = readSession(home, source.projectDirKey, source.nativeThreadId);
    if (!sameDevInoIdentity(source.homeIdentity, homeStat) || identity(ownedDirectory(home)) !== homeIdentity ||
        current.cwd !== source.cwd || !sameDevInoIdentity(source.projectDirIdentity, current.projectDirStat)) {
      fail('CLAUDE_NATIVE_SOURCE_MISMATCH', 'Claude Code 原生会话的来源或原工作目录已变化');
    }
    return source;
  });
}

module.exports = { effectiveClaudeConfigDir, sourceIdentity, locateClaudeNativeSource, assertClaudeNativeSource };
