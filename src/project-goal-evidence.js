'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { openScopedFile } = require('./scoped-file-io');

const MAX_FILE_BYTES = 256 * 1024;
const INVALID = 'GOAL_SUPERVISION_INVALID';
const UNSAFE = 'GOAL_EVIDENCE_UNSAFE';
const CHANGED = 'GOAL_EVIDENCE_CHANGED';
const UNAVAILABLE = 'GOAL_EVIDENCE_UNAVAILABLE';
const TOO_LARGE = 'GOAL_EVIDENCE_TOO_LARGE';
const NON_TEXT = 'GOAL_EVIDENCE_NOT_UTF8';
const REGRESSION_CHECK_ID = 'goal-status-retry';
const REGRESSION_INPUT = 'renderer/openbot-session-health.js';

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function exactFields(value, names) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === names.length &&
    names.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) || {}, 'value'));
}

function normalizeCheck(check) {
  if (exactFields(check, ['kind', 'checkId']) && check.kind === 'regression' && check.checkId === REGRESSION_CHECK_ID) {
    return { kind: 'regression', checkId: REGRESSION_CHECK_ID };
  }
  if (!exactFields(check, ['file', 'contains'])) fail(INVALID, '请选择文件并填写要验证的文字。');
  const { file, contains } = check;
  if (typeof file !== 'string' || !file || !file.isWellFormed() || file.trim() !== file ||
      Buffer.byteLength(file) > 180 || /[\x00-\x1f\x7f\\:]/u.test(file) ||
      file.split('/').some(part => !part || /^\.{1,2}$|^\.git$|^\.env(?:\.|$)/iu.test(part))) {
    fail(INVALID, '核验文件必须使用隔离工作树内的普通相对路径。');
  }
  if (typeof contains !== 'string' || !contains.trim() || !contains.isWellFormed() ||
      Buffer.byteLength(contains) > 1000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(contains)) {
    fail(INVALID, '核验文字须非空且不超过 1000 字节。');
  }
  return { file, contains };
}

function normalizeGoalSupervision(value) {
  if (value === undefined || value === null) return null;
  const flags = ['autoRepair', 'reviewDiscussion'].filter(key => Object.hasOwn(value, key));
  const fields = ['supervisorBotId', 'check', ...flags];
  if (!exactFields(value, fields) || typeof value.supervisorBotId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/u.test(value.supervisorBotId) ||
      ['constructor', 'prototype'].includes(value.supervisorBotId) ||
      flags.some(key => typeof value[key] !== 'boolean')) {
    fail(INVALID, '请选择有效的监督 Bot 和核验条件。');
  }
  const check = normalizeCheck(value.check);
  if (check.kind === 'regression' && value.autoRepair === true) fail(INVALID, '此回归检查仅支持一轮执行。');
  return { supervisorBotId: value.supervisorBotId, check,
    ...Object.fromEntries(flags.map(key => [key, value[key]])) };
}

const sha256 = input => createHash('sha256').update(input).digest('hex');
const lstat = name => fs.lstatSync(name, { bigint: true });
const fstat = fd => fs.fstatSync(fd, { bigint: true });
const nodeIdentity = stat => ({ dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) });
const fileVersion = stat => ({ ...nodeIdentity(stat), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs),
  size: Number(stat.size), mode: String(stat.mode), nlink: String(stat.nlink) });
const sameIdentity = (a, b) => !!a && !!b && Object.keys(a).length === Object.keys(b).length &&
  Object.keys(b).every(key => Object.hasOwn(a, key) && a[key] === b[key]);

function readProjectGoalDirectoryIdentity(lease) {
  const root = lease?.worktreePath;
  if (typeof root !== 'string' || !path.isAbsolute(root) || root !== path.resolve(root) || root === path.parse(root).root) {
    fail(UNSAFE, '隔离工作树路径无效。');
  }
  try {
    const stat = lstat(root);
    if (!stat.isDirectory() || fs.realpathSync(root) !== root) fail(UNSAFE, '隔离工作树必须是真实目录。');
    const identity = nodeIdentity(stat);
    if (!sameIdentity(identity, nodeIdentity(lstat(root)))) fail(CHANGED, '隔离工作树身份已变化。');
    return identity;
  } catch (error) {
    if ([UNSAFE, CHANGED].includes(error?.code)) throw error;
    fail(UNAVAILABLE, '无法核对隔离工作树。');
  }
}

function inspectPath(root, relativePath, device) {
  const segments = relativePath.split('/');
  const parents = [];
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let stat;
    try { stat = lstat(current); }
    catch (error) {
      if (error?.code === 'ENOENT') return { parents, missing: index };
      throw error;
    }
    if (String(stat.dev) !== device) fail(UNSAFE, '核验文件路径跨出隔离工作树所在卷。');
    if (index === segments.length - 1) {
      if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync(current) !== current) {
        fail(UNSAFE, '核验目标必须是独立的普通文件。');
      }
      if (stat.size > BigInt(MAX_FILE_BYTES)) fail(TOO_LARGE, '核验文件超过 256 KiB。');
      return { parents, fileIdentity: fileVersion(stat) };
    }
    if (!stat.isDirectory()) fail(UNSAFE, '核验路径包含链接或非目录节点。');
    parents.push(nodeIdentity(stat));
  }
}

function samePath(before, after) {
  return before.missing === after.missing && before.parents.length === after.parents.length &&
    before.parents.every((identity, index) => sameIdentity(identity, after.parents[index])) &&
    (before.missing !== undefined || sameIdentity(before.fileIdentity, after.fileIdentity));
}

function readBounded(fd) {
  const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
  let total = 0;
  while (total < buffer.length) {
    const count = fs.readSync(fd, buffer, total, buffer.length - total, total);
    if (!count) break;
    total += count;
  }
  if (total > MAX_FILE_BYTES) fail(TOO_LARGE, '核验文件超过 256 KiB。');
  return buffer.subarray(0, total);
}

function readGoalEvidence(lease, check, onSource) {
  const result = { status: 'unknown', path: null, sha256: null, checkSha256: null,
    directoryIdentity: null, fileIdentity: null, parentSha256: null, bytes: null, code: null, reason: null };
  const root = lease?.worktreePath;
  try {
    const normalized = normalizeCheck(check);
    const regression = normalized.kind === 'regression';
    const { contains } = normalized;
    const file = regression ? REGRESSION_INPUT : normalized.file;
    if (regression) Object.assign(result, normalized);
    result.path = file;
    result.checkSha256 = sha256(regression ? JSON.stringify(normalized) : contains);
    const directoryIdentity = readProjectGoalDirectoryIdentity(lease);
    result.directoryIdentity = directoryIdentity;
    const before = inspectPath(root, file, directoryIdentity.dev);
    const assertStable = () => {
      if (!sameIdentity(directoryIdentity, readProjectGoalDirectoryIdentity(lease)) ||
          !samePath(before, inspectPath(root, file, directoryIdentity.dev))) fail(CHANGED, '核验期间工作树或文件发生变化。');
    };
    let opened;
    try { opened = openScopedFile({ root, path: file }); }
    catch (error) {
      if (error?.code !== 'ENOENT' || before.missing === undefined) throw error;
      assertStable();
      return { ...result, status: regression ? 'unknown' : 'failed', parentSha256: sha256(JSON.stringify([before.parents, before.missing])),
        code: 'GOAL_EVIDENCE_FILE_MISSING', reason: '未找到指定核验文件。' };
    }
    let bytes;
    try {
      if (!opened.stat.isFile() || !sameIdentity(before.fileIdentity, fileVersion(opened.stat))) {
        fail(CHANGED, '核验文件在打开时发生变化。');
      }
      assertStable();
      bytes = readBounded(opened.fd);
      opened.verify();
      if (!sameIdentity(before.fileIdentity, fileVersion(fstat(opened.fd))) || bytes.length !== before.fileIdentity.size) {
        fail(CHANGED, '核验文件在读取时发生变化。');
      }
      assertStable();
    } finally {
      try { opened.close(); }
      catch { fail(UNAVAILABLE, '无法确认核验文件已关闭。'); }
    }
    let content;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { fail(NON_TEXT, '核验文件必须为有效的 UTF-8 文本。'); }
    if (content.includes('\0')) fail(NON_TEXT, '核验文件必须为有效的 UTF-8 文本。');
    const read = { ...result, sha256: sha256(bytes), bytes: bytes.length, fileIdentity: before.fileIdentity,
      parentSha256: sha256(JSON.stringify(before.parents)) };
    if (regression) {
      onSource?.(content);
      return { ...read, status: 'captured' };
    }
    const passed = content.includes(contains);
    return { ...read, status: passed ? 'passed' : 'failed',
      code: passed ? null : 'GOAL_EVIDENCE_LITERAL_MISSING', reason: passed ? null : '核验文件未包含指定文字。' };
  } catch (error) {
    const code = error?.code;
    if ([INVALID, UNSAFE, CHANGED, UNAVAILABLE, TOO_LARGE, NON_TEXT].includes(code)) {
      return { ...result, code, reason: error.message };
    }
    if (['SCOPED_PATH_CHANGED', 'ENOENT'].includes(code)) {
      return { ...result, code: CHANGED, reason: '核验期间工作树或文件发生变化。' };
    }
    if (['SCOPED_PATH_DENIED', 'FS_NOT_REGULAR_FILE', 'ELOOP', 'ENOTDIR'].includes(code)) {
      return { ...result, code: UNSAFE, reason: '核验路径包含链接或不安全节点。' };
    }
    return { ...result, code: UNAVAILABLE, reason: '无法安全读取核验文件。' };
  }
}

function readProjectGoalEvidence(lease, check) {
  return readGoalEvidence(lease, check);
}

function readProjectGoalRegressionInput(lease, check) {
  let source;
  const evidence = readGoalEvidence(lease, check, text => { source = text; });
  return { evidence, source };
}

function sameReceiptLocation(before, after) {
  return !!before && !!after &&
    typeof before.path === 'string' && before.path === after.path &&
    typeof before.checkSha256 === 'string' && before.checkSha256 === after.checkSha256 &&
    typeof before.parentSha256 === 'string' && before.parentSha256 === after.parentSha256 &&
    sameIdentity(before.directoryIdentity, after.directoryIdentity);
}

function sameReceiptFile(before, after) {
  return typeof before.sha256 === 'string' && before.sha256 === after.sha256 &&
    sameIdentity(before.fileIdentity, after.fileIdentity);
}

function sameProjectGoalEvidence(before, after) {
  return before?.status === 'passed' && (before.kind === 'regression'
    ? after?.status === 'captured' && before.checkId === after.checkId && after.kind === before.kind
    : after?.status === 'passed') && sameReceiptLocation(before, after) && sameReceiptFile(before, after);
}

function sameProjectGoalRegressionInput(before, after) {
  return before?.kind === 'regression' && before.kind === after?.kind && before.checkId === after.checkId &&
    after.status === 'captured' && sameReceiptLocation(before, after) && sameReceiptFile(before, after);
}

function sameProjectGoalFailure(before, after) {
  if (before?.status !== 'failed' || after?.status !== 'failed' ||
      before.code !== after.code || !sameReceiptLocation(before, after)) return false;
  if (before.code === 'GOAL_EVIDENCE_FILE_MISSING') {
    return before.fileIdentity === null && after.fileIdentity === null;
  }
  return before.code === 'GOAL_EVIDENCE_LITERAL_MISSING' && sameReceiptFile(before, after);
}

module.exports = { normalizeGoalSupervision, readProjectGoalDirectoryIdentity, readProjectGoalEvidence,
  sameProjectGoalEvidence, sameProjectGoalFailure, readProjectGoalRegressionInput, sameProjectGoalRegressionInput,
  REGRESSION_INPUT };
