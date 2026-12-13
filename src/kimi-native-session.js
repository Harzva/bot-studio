'use strict';

// Locate native Kimi Code sessions through owned metadata. Transcript bodies
// and credentials never participate in the identity check.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readOnlyFiles: { ownedFile, safeRead } } = require('./codex-history/index.cjs');
const { sameDevInoIdentity } = require('./fs-identity');

const MAX_STATE_BYTES = 1024 * 1024;
const MAX_WORKSPACES = 12000;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const SESSION_ID = new RegExp('^session_' + UUID + '$');
const MANAGED_WORKSPACE = new RegExp('^wm_' + UUID + '$');
const IMPLICIT_WORKSPACE = /^wd_[^/\\\x00-\x1f\x7f]+_[a-f0-9]{12}$/;
const identity = stat => stat.dev + ':' + stat.ino;
const sourceIdentity = home => 'kimi-source-' + createHash('sha256').update(home).digest('hex').slice(0, 32);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validAbsolute(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
}

function effectiveKimiCodeHome(env = process.env, home = os.homedir()) {
  const configured = env.KIMI_CODE_HOME;
  return validAbsolute(configured ?? home) ? path.resolve(configured ?? path.join(home, '.kimi-code')) : null;
}

function validWorkspace(key) {
  return typeof key === 'string' && Buffer.byteLength(key) <= 255 &&
    (MANAGED_WORKSPACE.test(key) || IMPLICIT_WORKSPACE.test(key));
}

function ownedDirectory(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory || (stat.mode & 0o022n) !== 0n ||
      (process.getuid && stat.uid !== BigInt(process.getuid()))) {
    fail('KIMI_NATIVE_SOURCE_UNSAFE', 'Kimi 原生会话的来源目录不安全');
  }
  return stat;
}

function readSession(home, workDirKey, nativeThreadId) {
  const workspace = path.join(home, 'sessions', workDirKey);
  ownedDirectory(workspace);
  const directory = path.join(workspace, nativeThreadId);
  const sessionDirStat = ownedDirectory(directory);
  const original = identity(sessionDirStat);
  const main = path.join(directory, 'agents', 'main');
  ownedDirectory(path.dirname(main));
  ownedDirectory(main);
  const stateFile = path.join(directory, 'state.json');
  const wireFile = path.join(main, 'wire.jsonl');
  if ((ownedFile(stateFile).mode & 0o022) || (ownedFile(wireFile).mode & 0o022)) {
    fail('KIMI_NATIVE_SOURCE_UNSAFE', 'Kimi 原生会话记录的文件权限不安全');
  }
  const state = JSON.parse(safeRead(stateFile, MAX_STATE_BYTES));
  if (state?.id !== nativeThreadId || !state.agents?.main || state.archived === true ||
      !validAbsolute(state.cwd) || fs.realpathSync(state.cwd) !== state.cwd || !fs.statSync(state.cwd).isDirectory()) {
    fail('KIMI_NATIVE_SOURCE_MISMATCH', 'Kimi 原生会话身份或原工作目录无法核对');
  }
  if (identity(ownedDirectory(directory)) !== original) {
    fail('KIMI_NATIVE_SOURCE_MISMATCH', 'Kimi 原生会话目录在核对期间发生变化');
  }
  return { cwd: state.cwd, sessionDirectoryIdentity: original, sessionDirStat };
}

function locateKimiNativeSource({ home, sourceId, threadId }) {
  if (!home || home !== effectiveKimiCodeHome() || sourceId !== sourceIdentity(home)) {
    fail('KIMI_NATIVE_SOURCE_UNAVAILABLE', '请选择当前 Kimi Code 运行环境的原生会话');
  }
  const prefix = sourceId + ':thread:';
  const nativeThreadId = typeof threadId === 'string' && threadId.startsWith(prefix) ? threadId.slice(prefix.length) : '';
  if (!SESSION_ID.test(nativeThreadId)) fail('KIMI_NATIVE_SOURCE_MISMATCH', 'Kimi 原生会话标识无效');
  return checkedSource(() => {
    const homeIdentity = identity(ownedDirectory(home));
    const sessions = path.join(home, 'sessions');
    ownedDirectory(sessions);
    let selected = null;
    let visited = 0;
    const entries = fs.opendirSync(sessions);
    try {
      for (let entry; (entry = entries.readSync()); ) {
        visited++;
        if (visited > MAX_WORKSPACES) fail('KIMI_NATIVE_SOURCE_UNAVAILABLE', 'Kimi 工作区过多，无法安全核对原生会话');
        if (!validWorkspace(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
        const workspace = path.join(sessions, entry.name);
        ownedDirectory(workspace);
        try { fs.lstatSync(path.join(workspace, nativeThreadId)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (selected) fail('KIMI_NATIVE_SOURCE_MISMATCH', '同一 Kimi 原生会话标识对应多个目录');
        selected = entry.name;
      }
    } finally { entries.closeSync(); }
    if (!selected) fail('KIMI_NATIVE_SOURCE_UNAVAILABLE', '找不到原 Kimi 会话');
    const sessionInfo = readSession(home, selected, nativeThreadId);
    const source = { adapterId: 'kimi', sourceId, sourceThreadId: threadId, nativeThreadId, homeIdentity, workDirKey: selected,
      cwd: sessionInfo.cwd, sessionDirectoryIdentity: sessionInfo.sessionDirectoryIdentity };
    if (identity(ownedDirectory(home)) !== homeIdentity) {
      fail('KIMI_NATIVE_SOURCE_MISMATCH', 'Kimi 原生会话来源在核对期间发生变化');
    }
    return source;
  });
}

function checkedSource(read) {
  try { return read(); }
  catch (error) {
    if (error.code?.startsWith('KIMI_NATIVE_SOURCE_')) throw error;
    fail('KIMI_NATIVE_SOURCE_UNAVAILABLE', '无法读取 Kimi 原生会话的来源记录');
  }
}

function assertKimiNativeSource(source, { env = process.env, cwd } = {}) {
  const home = effectiveKimiCodeHome(env);
  if (!home || source?.adapterId !== 'kimi' || source.sourceId !== sourceIdentity(home) ||
      !SESSION_ID.test(source.nativeThreadId) || source.sourceThreadId !== source.sourceId + ':thread:' + source.nativeThreadId ||
      !validWorkspace(source.workDirKey) || (cwd !== undefined && source.cwd !== cwd)) {
    fail('KIMI_NATIVE_SOURCE_MISMATCH', 'Kimi 原生会话的来源或原工作目录已变化');
  }
  return checkedSource(() => {
    const homeStat = ownedDirectory(home);
    const homeIdentity = identity(homeStat);
    ownedDirectory(path.join(home, 'sessions'));
    const current = readSession(home, source.workDirKey, source.nativeThreadId);
    if (!sameDevInoIdentity(source.homeIdentity, homeStat) || identity(ownedDirectory(home)) !== homeIdentity ||
        current.cwd !== source.cwd || !sameDevInoIdentity(source.sessionDirectoryIdentity, current.sessionDirStat)) {
      fail('KIMI_NATIVE_SOURCE_MISMATCH', 'Kimi 原生会话的来源或原工作目录已变化');
    }
    return source;
  });
}

module.exports = { effectiveKimiCodeHome, locateKimiNativeSource, assertKimiNativeSource };
