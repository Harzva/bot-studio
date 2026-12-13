'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./persistence');

const SCHEMA = 'openbot.sop-playbooks/1';
const FILE_NAME = 'sop-playbooks.json';
const MAX_PLAYBOOKS = 100;
const MAX_STEPS = 24;
const ALLOWED_PLAYBOOK_KEYS = ['id', 'title', 'rolePrompt', 'steps', 'sourceDeliveryRef', 'createdAt', 'updatedAt'];
const ALLOWED_INPUT_KEYS = ['id', 'title', 'rolePrompt', 'steps', 'sourceDeliveryRef'];
const ALLOWED_REF_KEYS = ['botId', 'taskId', 'runId', 'messageId', 'file', 'fileSha256'];
const FORBIDDEN_EXECUTION_KEYS = new Set(['checkCommand', 'command', 'shell', 'script', 'exec', 'eval', 'subprocess', 'argv']);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertPlainObject(value, allowed, errorMsg) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw fail('SOP_PLAYBOOK_INVALID', errorMsg);
  }
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    if (typeof key !== 'string' || FORBIDDEN_EXECUTION_KEYS.has(key) || (allowed && !allowed.includes(key))) {
      throw fail('SOP_PLAYBOOK_INVALID', `${errorMsg}（非法字段：${String(key)}）`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, 'value')) {
      throw fail('SOP_PLAYBOOK_INVALID', errorMsg);
    }
  }
}

function cleanText(value, maxLen, fieldName, required = false) {
  if (value === undefined || value === null) {
    if (required) throw fail('SOP_PLAYBOOK_INVALID', `缺少字段：${fieldName}`);
    return '';
  }
  if (typeof value !== 'string' || /\0/.test(value)) {
    throw fail('SOP_PLAYBOOK_INVALID', `字段格式无效：${fieldName}`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    throw fail('SOP_PLAYBOOK_INVALID', `字段不能为空：${fieldName}`);
  }
  return trimmed.slice(0, maxLen);
}

function normalizeSourceRef(ref) {
  assertPlainObject(ref, ALLOWED_REF_KEYS, '来源交付引用无效');
  const botId = cleanText(ref.botId, 120, 'sourceDeliveryRef.botId', true);
  const taskId = cleanText(ref.taskId, 120, 'sourceDeliveryRef.taskId', true);
  const runId = cleanText(ref.runId, 120, 'sourceDeliveryRef.runId', true);
  const messageId = cleanText(ref.messageId, 120, 'sourceDeliveryRef.messageId', false);
  const file = ref.file === null ? null : cleanText(ref.file, 260, 'sourceDeliveryRef.file', false) || null;
  let fileSha256 = null;
  if (ref.fileSha256 !== undefined && ref.fileSha256 !== null && ref.fileSha256 !== '') {
    const hex = cleanText(ref.fileSha256, 64, 'sourceDeliveryRef.fileSha256', false);
    if (!/^[a-f0-9]{64}$/i.test(hex)) {
      throw fail('SOP_PLAYBOOK_INVALID', 'fileSha256 格式无效');
    }
    fileSha256 = hex.toLowerCase();
  }
  return {
    botId,
    taskId,
    runId,
    ...(messageId ? { messageId } : {}),
    file,
    fileSha256
  };
}

function normalizePlaybookInput(raw) {
  assertPlainObject(raw, ALLOWED_INPUT_KEYS, '标准流程输入无效');
  const title = cleanText(raw.title, 120, 'title', true);
  const rolePrompt = cleanText(raw.rolePrompt, 4000, 'rolePrompt', false);
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_STEPS) {
    throw fail('SOP_PLAYBOOK_INVALID', '标准流程必须包含 1 至 24 条纯文本步骤');
  }
  const steps = raw.steps.map((step, idx) => cleanText(step, 500, `steps[${idx}]`, true));
  const sourceDeliveryRef = normalizeSourceRef(raw.sourceDeliveryRef);
  const id = raw.id !== undefined ? cleanText(raw.id, 100, 'id', true) : ('sop_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16));
  if (!/^[A-Za-z0-9_-]{4,100}$/.test(id)) {
    throw fail('SOP_PLAYBOOK_INVALID', '标准流程 ID 格式无效');
  }
  return { id, title, rolePrompt, steps, sourceDeliveryRef };
}

function verifyPrivateNode(target, isDir) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw fail('SOP_PLAYBOOK_STORAGE_INVALID', `无法访问标准流程存储：${error.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw fail('SOP_PLAYBOOK_SYMLINK_REFUSED', '安全拒绝：标准流程存储不可为符号链接');
  }
  if (isDir ? !stat.isDirectory() : !stat.isFile()) {
    throw fail('SOP_PLAYBOOK_STORAGE_INVALID', '标准流程存储节点类型无效');
  }
  if (!isDir && stat.nlink !== 1) {
    throw fail('SOP_PLAYBOOK_SYMLINK_REFUSED', '安全拒绝：标准流程文件存在硬链接');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw fail('SOP_PLAYBOOK_STORAGE_INVALID', '标准流程存储所有者不匹配');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw fail('SOP_PLAYBOOK_STORAGE_INVALID', '标准流程存储权限过宽，必须为 0700/0600');
  }
  return stat;
}

function readPrivateJson(file) {
  const stat = verifyPrivateNode(file, false);
  if (!stat) return null;
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
  const fd = fs.openSync(file, flags);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.nlink !== 1 || fstat.size > 4 * 1024 * 1024) {
      throw fail('SOP_PLAYBOOK_STORAGE_INVALID', '标准流程文件校验失败');
    }
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.schema !== SCHEMA || !Number.isInteger(parsed.revision) || parsed.revision < 0 || !Array.isArray(parsed.playbooks)) {
      throw fail('SOP_PLAYBOOK_STORAGE_INVALID', '标准流程存储格式损坏');
    }
    for (const pb of parsed.playbooks) {
      assertPlainObject(pb, ALLOWED_PLAYBOOK_KEYS, '已保存的标准流程记录无效');
    }
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}

function formatSopRunPrompt(playbook) {
  if (!playbook || typeof playbook !== 'object') {
    throw fail('SOP_PLAYBOOK_INVALID', '缺少标准流程模板');
  }
  const title = cleanText(playbook.title, 120, 'title', true);
  const rolePrompt = cleanText(playbook.rolePrompt, 4000, 'rolePrompt', false);
  const steps = Array.isArray(playbook.steps) ? playbook.steps.map((s, i) => `${i + 1}. ${cleanText(s, 500, 'step', true)}`) : [];
  if (!steps.length) {
    throw fail('SOP_PLAYBOOK_INVALID', '标准流程缺少执行步骤');
  }
  const lines = [`请按标准流程「${title}」执行本轮任务：`];
  if (rolePrompt) lines.push(`角色与要求：${rolePrompt}`);
  lines.push('步骤清单：', ...steps);
  if (playbook.sourceDeliveryRef?.file) {
    lines.push(`参考交付模板文件：${playbook.sourceDeliveryRef.file}`);
  }
  return lines.join('\n');
}

function createSopPlaybookService({ home } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    throw fail('SOP_PLAYBOOK_HOME_REQUIRED', '必须提供绝对路径的 SOP 存储目录');
  }
  const resolvedHome = path.resolve(home);
  const filePath = path.join(resolvedHome, FILE_NAME);

  function loadStore() {
    verifyPrivateNode(resolvedHome, true);
    const existing = readPrivateJson(filePath);
    return existing || { schema: SCHEMA, revision: 0, playbooks: [] };
  }

  function saveStore(next) {
    fs.mkdirSync(resolvedHome, { recursive: true, mode: 0o700 });
    verifyPrivateNode(resolvedHome, true);
    writeJson(filePath, next);
    return next;
  }

  return {
    filePath,
    list({ botId } = {}) {
      const data = loadStore();
      const items = botId
        ? data.playbooks.filter(row => row?.sourceDeliveryRef?.botId === botId)
        : data.playbooks.slice();
      items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return { schema: data.schema, revision: data.revision, playbooks: items };
    },
    saveFromDelivery(rawInput) {
      const normalized = normalizePlaybookInput(rawInput);
      const data = loadStore();
      const now = Date.now();
      const idx = data.playbooks.findIndex(row =>
        row.id === normalized.id ||
        (row.sourceDeliveryRef?.botId === normalized.sourceDeliveryRef.botId &&
         row.sourceDeliveryRef?.runId === normalized.sourceDeliveryRef.runId)
      );
      let savedRecord;
      const playbooks = data.playbooks.slice();
      if (idx >= 0) {
        savedRecord = {
          ...playbooks[idx],
          title: normalized.title,
          rolePrompt: normalized.rolePrompt,
          steps: normalized.steps,
          sourceDeliveryRef: normalized.sourceDeliveryRef,
          updatedAt: now
        };
        playbooks[idx] = savedRecord;
      } else {
        if (playbooks.length >= MAX_PLAYBOOKS) {
          throw fail('SOP_PLAYBOOK_LIMIT', `标准流程数量已达上限 (${MAX_PLAYBOOKS})`);
        }
        savedRecord = {
          ...normalized,
          createdAt: now,
          updatedAt: now
        };
        playbooks.unshift(savedRecord);
      }
      const next = saveStore({
        schema: SCHEMA,
        revision: data.revision + 1,
        playbooks
      });
      return { ok: true, revision: next.revision, playbook: savedRecord, reused: idx >= 0 };
    },
    remove({ id, expectedRevision } = {}) {
      const cleanId = cleanText(id, 100, 'id', true);
      const data = loadStore();
      if (expectedRevision !== undefined && expectedRevision !== data.revision) {
        throw fail('SOP_PLAYBOOK_STALE', '标准流程列表版本已变更，请刷新后重试');
      }
      const playbooks = data.playbooks.filter(row => row.id !== cleanId);
      if (playbooks.length === data.playbooks.length) {
        return { ok: false, code: 'SOP_PLAYBOOK_NOT_FOUND', revision: data.revision };
      }
      const next = saveStore({
        schema: SCHEMA,
        revision: data.revision + 1,
        playbooks
      });
      return { ok: true, revision: next.revision };
    }
  };
}

module.exports = {
  SCHEMA,
  FILE_NAME,
  createSopPlaybookService,
  formatSopRunPrompt
};
