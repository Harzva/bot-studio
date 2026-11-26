'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { openScopedFile, writeScopedText } = require('./scoped-file-io');

const MAX_GOAL_WORKFLOW_PACKAGE_BYTES = 1024;
const MANIFEST = Object.freeze({
  schema: 'botstudio.goal-workflow/1',
  id: 'botstudio-goal-status-retry',
  version: 1,
  checkId: 'goal-status-retry',
  reviewer: 'agy',
});
const MANIFEST_FIELDS = Object.entries(MANIFEST);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function invalidPackage() {
  return fail('GOAL_WORKFLOW_INVALID_PACKAGE', '请选择当前版本支持的 Goal 工作流清单。');
}

function makeGoalWorkflowPackage() {
  return { ...MANIFEST };
}

function normalizeGoalWorkflowPackage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidPackage();
  const prototype = Object.getPrototypeOf(raw);
  if ((prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(raw).length !== MANIFEST_FIELDS.length) throw invalidPackage();
  for (const [key, value] of MANIFEST_FIELDS) {
    const field = Object.getOwnPropertyDescriptor(raw, key);
    if (!field?.enumerable || field.value !== value) throw invalidPackage();
  }
  return makeGoalWorkflowPackage();
}

function parseGoalWorkflowPackage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_GOAL_WORKFLOW_PACKAGE_BYTES) {
    throw invalidPackage();
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const raw = JSON.parse(text);
    // A valid manifest is flat. Counting key tokens after parsing also rejects
    // duplicate fields that JSON.parse otherwise discards.
    const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/gu);
    if (keys?.length !== MANIFEST_FIELDS.length) throw invalidPackage();
    return normalizeGoalWorkflowPackage(raw);
  } catch {
    throw invalidPackage();
  }
}

function scopedFile(file) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) {
    throw fail('GOAL_WORKFLOW_FILE_FAILED', '请选择有效的工作流文件路径。');
  }
  const target = path.resolve(file);
  return { root: path.dirname(target), path: path.basename(target) };
}

function readGoalWorkflowPackage(file) {
  let opened;
  try {
    opened = openScopedFile(scopedFile(file));
    if (opened.stat.nlink !== 1n || opened.stat.size > BigInt(MAX_GOAL_WORKFLOW_PACKAGE_BYTES)) throw invalidPackage();
    const buffer = Buffer.alloc(MAX_GOAL_WORKFLOW_PACKAGE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(opened.fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(opened.fd, { bigint: true });
    if (after.nlink !== 1n || after.size !== BigInt(offset) || after.size !== opened.stat.size ||
        after.mtimeNs !== opened.stat.mtimeNs || after.ctimeNs !== opened.stat.ctimeNs) throw invalidPackage();
    opened.verify();
    return parseGoalWorkflowPackage(buffer.subarray(0, offset));
  } catch (error) {
    if (error.code === 'GOAL_WORKFLOW_INVALID_PACKAGE') throw error;
    throw fail('GOAL_WORKFLOW_FILE_FAILED', '无法读取工作流文件。请选择普通文件。');
  } finally { opened?.close(); }
}

async function writeGoalWorkflowPackage(file) {
  const manifest = makeGoalWorkflowPackage();
  try {
    await writeScopedText({
      ...scopedFile(file),
      content: JSON.stringify(manifest, null, 2) + '\n',
      expected: { kind: 'createIfAbsent' },
    });
  } catch (error) {
    if (error.code === 'FS_NOT_OBSERVED' || error.code === 'EEXIST') {
      throw fail('GOAL_WORKFLOW_FILE_EXISTS', '此文件已存在。请选用新文件名导出。');
    }
    if (error.actionApplied) {
      throw fail('GOAL_WORKFLOW_EXPORT_UNCONFIRMED', '工作流文件可能已写入，请核查后再试。');
    }
    throw fail('GOAL_WORKFLOW_FILE_FAILED', '无法导出工作流文件。请选择可写文件夹。');
  }
  return manifest;
}

function goalWorkflowDefaults(raw) {
  const { checkId } = normalizeGoalWorkflowPackage(raw);
  return {
    goal: '修复 Goal 工作树状态读取失败后的刷新恢复',
    prompt: [
      '仅编辑当前隔离工作树的 renderer/openbot-session-health.js，修复正在运行的 Goal 遇到 WORKTREE_L1_STATUS_FAILED 后无法恢复的问题。',
      '读取失败时以 role=alert 提示“读取工作树状态失败”，并显示可访问名称为“刷新工作树状态”的原生按钮。使用现有双语机制提供英文 Refresh worktree status，保持键盘操作与焦点。',
      '复用已有项目刷新逻辑，每次点击只发起一次当前个人项目范围内的 worktreeL1Status。成功恢复原 Goal 卡片和有效停止操作，清除错误；切换项目时也清除旧错误。',
      '读取未确认时禁用过时的停止、采纳、续轮和派发操作。保留普通 L1 行为与现有刷新序号及上下文保护。复现过程共 3 次状态读取，0 次写入。',
      '只改指定脚本。不要修改宿主、测试、样式、构建、配置或权限，不访问外部资源，不提交。说明改动及实际检查结果。',
    ].join('\n'),
    acceptanceCriteria: '宿主固定回归须复现基线失败，验证候选恢复原 Goal，并记录 3 次状态读取和 0 次写入操作。',
    check: { kind: 'regression', checkId },
  };
}

module.exports = {
  makeGoalWorkflowPackage,
  normalizeGoalWorkflowPackage,
  parseGoalWorkflowPackage,
  readGoalWorkflowPackage,
  writeGoalWorkflowPackage,
  goalWorkflowDefaults,
  MAX_GOAL_WORKFLOW_PACKAGE_BYTES,
};
