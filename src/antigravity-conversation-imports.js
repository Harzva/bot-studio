'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');

const AGENT = 'agent:agy';
const APP_DATA = 'antigravity';
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });

function recordPromptNotSent(lease, error) {
  if (!['AGY_IMPORT_UNAVAILABLE', 'AGY_RESUME_UNAVAILABLE'].includes(error?.code)) return;
  lease.dispatch?.markNotSent({
    adapterId: AGENT, evidenceRef: 'agy-restore:' + lease.dispatch.attemptId,
    boundary: 'before-business-write', businessBytesWritten: false, partialWrite: false,
    backpressure: false, writeThrew: false, firstAck: 'not-started', modelRequestCount: 0,
    toolEffectCount: 0, pluginEffectCount: 0, sideEffectHooksEntered: false
  });
}

class AntigravityConversationImports {
  constructor(dir) {
    this.dir = dir;
    this.importing = new Set();
  }

  directory(botId, binding) {
    if (binding?.executorId !== AGENT || binding.transport !== 'acp') return null;
    const key = createHash('sha256').update(JSON.stringify([botId, binding.generation])).digest('hex');
    return path.join(this.dir, key);
  }

  read(botId, binding) {
    const root = this.directory(botId, binding);
    if (!root) return null;
    let record;
    try { record = JSON.parse(fs.readFileSync(path.join(root, 'conversation.json'), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT' && !fs.existsSync(root)) return null;
      throw fail('AGY_IMPORT_UNAVAILABLE', '无法读取已接续的 Antigravity 会话。');
    }
    if (record?.version !== 1 || !SESSION_ID.test(record.sessionId) || typeof record.cwd !== 'string' ||
        !path.isAbsolute(record.cwd) || !Number.isSafeInteger(record.cwdDevice) || !Number.isSafeInteger(record.cwdInode) ||
        record.botId !== botId || record.generation !== binding.generation) {
      throw fail('AGY_IMPORT_UNAVAILABLE', '无法确认已接续的 Antigravity 会话。');
    }
    return { ...record, root };
  }

  options(botId, binding, originalKey) {
    const record = this.read(botId, binding);
    if (!record) return null;
    const store = path.join(record.root, APP_DATA, 'conversations', record.sessionId + '.db');
    const assertAvailable = () => {
      const workspace = fs.lstatSync(record.cwd, { throwIfNoEntry: false });
      if (!fs.lstatSync(store, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(store) !== store ||
          !workspace?.isDirectory() || workspace.dev !== record.cwdDevice || workspace.ino !== record.cwdInode ||
          fs.realpathSync(record.cwd) !== record.cwd) {
        throw fail('AGY_IMPORT_UNAVAILABLE', 'Antigravity 会话副本或原工作目录已不可用。');
      }
    };
    assertAvailable();
    return { sessionKey: originalKey + ':agy:' + record.sessionId, cwd: record.cwd,
      antigravityResume: { sessionId: record.sessionId, geminiDir: record.root, appData: APP_DATA }, assertAntigravityAvailable: assertAvailable };
  }

  detach(botId, binding) {
    const target = this.directory(botId, binding);
    if (!target) return;
    if (this.importing.has(target)) throw fail('AGY_IMPORT_BUSY', 'Antigravity 会话正在复制，稍后再重置。');
    if (!fs.existsSync(target)) return;
    const archive = path.join(this.dir, 'detached');
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    const backup = fs.mkdtempSync(path.join(archive, 'conversation-'));
    fs.renameSync(target, path.join(backup, 'data'));
  }

  async import({ botId, binding, source, cwd, guard }) {
    const target = this.directory(botId, binding);
    if (!target) throw fail('AGY_ACP_REQUIRED', '先给 Bot 绑定 Antigravity ACP 执行器。');
    if (this.importing.has(target) || fs.existsSync(target)) {
      throw fail('AGY_IMPORT_EXISTS', '这个 Bot 已接续或正在接续一条 Antigravity 会话。');
    }
    const sessionId = path.basename(source, '.db');
    if (!source.endsWith('.db') || !SESSION_ID.test(sessionId)) {
      throw fail('AGY_IMPORT_INVALID', '请选择 Antigravity conversations 目录下以会话 ID 命名的 .db 文件。');
    }
    const selected = fs.realpathSync(source);
    const before = fs.lstatSync(source);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_DATABASE_BYTES ||
        selected !== path.join(fs.realpathSync(path.dirname(source)), path.basename(source))) {
      throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话文件无效或超过大小上限。');
    }
    const work = fs.realpathSync(cwd);
    const workspace = fs.statSync(work);
    if (!workspace.isDirectory() || work === path.parse(work).root) throw fail('AGY_IMPORT_INVALID', '请选择这个会话原来使用的工作目录。');
    guard();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = fs.mkdtempSync(path.join(this.dir, '.import-'));
    this.importing.add(target);
    try {
      const conversations = path.join(temporary, APP_DATA, 'conversations');
      fs.mkdirSync(conversations, { recursive: true, mode: 0o700 });
      const copy = path.join(conversations, sessionId + '.db');
      const db = new DatabaseSync(selected, { readOnly: true });
      try {
        const pageSize = db.prepare('PRAGMA page_size').get().page_size;
        await backup(db, copy, { rate: 128, progress: ({ totalPages }) => {
          guard();
          if (totalPages * pageSize > MAX_DATABASE_BYTES) throw fail('AGY_IMPORT_INVALID', 'Antigravity 会话超过大小上限。');
        } });
      } finally { db.close(); }
      const after = fs.lstatSync(source);
      if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
        throw fail('AGY_IMPORT_CHANGED', 'Antigravity 会话文件已替换，请重新选择。');
      }
      fs.chmodSync(copy, 0o600);
      const snapshot = new DatabaseSync(copy, { readOnly: true });
      try {
        const valid = snapshot.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id = ?').get(sessionId);
        if (!valid || snapshot.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
          throw fail('AGY_IMPORT_INVALID', '会话内容与 Antigravity 会话 ID 不一致。');
        }
      } finally { snapshot.close(); }
      const record = { version: 1, botId, generation: binding.generation, sessionId, cwd: work,
        cwdDevice: workspace.dev, cwdInode: workspace.ino };
      fs.writeFileSync(path.join(temporary, 'conversation.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      guard();
      if (fs.existsSync(target)) throw fail('AGY_IMPORT_EXISTS', '这个 Bot 已接续一条 Antigravity 会话。');
      fs.renameSync(temporary, target);
      return record;
    } finally {
      this.importing.delete(target);
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

module.exports = { AntigravityConversationImports, recordPromptNotSent };
