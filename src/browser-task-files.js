'use strict';

// Task-owned, immutable file transfer. This is a host bridge, never a general
// filesystem tool: model/page code only sees opaque artifact IDs and metadata.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { safeName } = require('./store');
const { validBotId } = require('./persistence');
const { openSpaceFile, sniffKind } = require('./file-viewer');
const MAX_TRANSFER = 1024 * 1024, MAX_FILE = 25 * MAX_TRANSFER;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const unwrap = value => {
  if (!value || value.ok === false) fail(value?.code || 'BROWSER_FILES_UNAVAILABLE', value?.message || '浏览器附件不可用');
  return value;
};
function identity(value) { if (typeof value !== 'string' || !ID.test(value)) fail('BROWSER_FILE_IDENTITY', '附件执行归属无效'); return value; }
function checkedBytes(store, botId, name, maxBytes = MAX_FILE) {
  const opened = openSpaceFile(store, botId, name);
  try {
    if (opened.size > maxBytes) fail('BROWSER_FILE_LIMIT', '附件超过传输上限');
    const bytes = fs.readFileSync(opened.fd);
    if (bytes.length > maxBytes || bytes.length !== opened.size) fail('BROWSER_FILE_CHANGED', '读取时附件已变化');
    return bytes;
  } finally { fs.closeSync(opened.fd); }
}
function readTaskAttachments({ store, state, botId, attach = [], maxBytes = MAX_TRANSFER }) {
  const bot = state?.bots?.find(value => value.id === botId);
  if (!bot || !validBotId(botId)) fail('BROWSER_FILE_IDENTITY', '附件不属于当前 Bot');
  if (!Array.isArray(attach) || attach.length > 8) fail('BROWSER_FILE_LIMIT', '每项任务最多附带8个文件');
  let total = 0;
  return [...new Set(attach)].map(name => {
    if (typeof name !== 'string' || !bot.files?.some(file => file.name === name)) fail('BROWSER_ATTACHMENT_DENIED', '附件未包含在本次任务授权中');
    const bytes = checkedBytes(store, botId, name, maxBytes);
    total += bytes.length;
    if (total > maxBytes) fail('BROWSER_FILE_LIMIT', '任务附件总大小超过传输上限');
    return { name, data: bytes.toString('base64'), sha256: sha(bytes) };
  });
}
function artifactMetadata(value) {
  if (!value || !ID.test(value.artifactId || '') || !/^[a-f0-9]{64}$/.test(value.deliveryId || '') ||
      typeof value.name !== 'string' || !Number.isSafeInteger(value.bytes) || value.bytes < 0 ||
      value.bytes > MAX_FILE || !/^[a-f0-9]{64}$/.test(value.sha256 || '')) return null;
  return { artifactId: value.artifactId, deliveryId: value.deliveryId, name: value.name.slice(0, 160),
    originalName: safeName(value.originalName || value.name),
    bytes: value.bytes, sha256: value.sha256,
    ...(ID.test(value.hostId || value.sourceHostId || '') ? { hostId: value.hostId || value.sourceHostId } : {}),
    ...(ID.test(value.sourceTaskId || '') ? { sourceTaskId: value.sourceTaskId } : {}),
    ...(ID.test(value.sourceRunId || '') ? { sourceRunId: value.sourceRunId } : {}),
    transferable: value.bytes <= MAX_TRANSFER, ...(value.bytes > MAX_TRANSFER ? { transferCode: 'BROWSER_FILE_LIMIT' } : {}) };
}
function atomicBytes(store, botId, name, bytes) {
  const dir = store.ensureSpace(botId), target = path.join(dir, name);
  store._assertInside(target);
  if (fs.existsSync(target)) {
    if (sha(checkedBytes(store, botId, name)) !== sha(bytes)) fail('BROWSER_FILE_CHANGED', '已保存的浏览器文件内容不一致');
    return target;
  }
  const temp = path.join(dir, '.browser-' + crypto.randomBytes(12).toString('hex'));
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    store._assertInside(target);
    // Atomic publication without replacing another file, including a symlink.
    fs.linkSync(temp, target);
    return target;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch (_) {}
  }
}
class BrowserTaskFiles {
  constructor({ store, getState, saveState, publish, screens }) {
    Object.assign(this, { store, getState, saveState, publish, screens });
    this.runs = new Map();
  }
  importArtifact({ botId, artifactId, hostId, taskId, runId, name, bytes, sha256 }) {
    if (!validBotId(botId)) fail('BROWSER_FILE_IDENTITY', '附件 Bot 归属无效');
    identity(artifactId); identity(hostId); identity(runId); if (taskId) identity(taskId);
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_FILE) fail('BROWSER_FILE_LIMIT', '浏览器文件超过25MiB上限');
    const digest = sha(bytes);
    if (sha256 !== undefined && sha256 !== digest) fail('BROWSER_FILE_CHANGED', '浏览器文件摘要不一致');
    const bot = this.getState()?.bots?.find(value => value.id === botId);
    if (!bot) fail('BROWSER_FILE_IDENTITY', '附件 Bot 已不存在');
    const deliveryId = sha(JSON.stringify([hostId, botId, artifactId]));
    const existing = bot.files?.find(file => file.browserDeliveryId === deliveryId);
    if (existing) {
      if (existing.sha256 !== digest || existing.sourceRunId !== runId ||
          (existing.sourceTaskId || '') !== (taskId || '')) fail('BROWSER_FILE_IDENTITY', '附件交付归属已变化');
      // Refuse a deleted/changed file, not a phantom receipt.
      if (sha(checkedBytes(this.store, botId, existing.name)) !== digest) fail('BROWSER_FILE_CHANGED', '已交付文件内容已变化');
      return artifactMetadata({ ...existing, deliveryId });
    }
    const original = safeName(name || 'download');
    const ext = path.extname(original), stem = original.slice(0, original.length - ext.length);
    const savedName = safeName(stem.slice(0, 75) + '-' + deliveryId.slice(0, 16) + ext.slice(0, 20));
    atomicBytes(this.store, botId, savedName, bytes);
    const kind = sniffKind(savedName).kind;
    const meta = { id: 'f_browser_' + deliveryId, browserDeliveryId: deliveryId, artifactId,
      name: savedName, originalName: original, kind, bytes: bytes.length, sha256: digest,
      sourceHostId: hostId, sourceRunId: runId, ...(taskId ? { sourceTaskId: taskId } : {}), ts: Date.now() };
    const message = { id: 'msg_browser_' + deliveryId, browserDeliveryId: deliveryId, role: 'bot', kind: 'file-card',
      text: '浏览器下载文件「' + original + '」已保存。', fileView: { name: savedName, kind },
      sourceRunId: runId, ...(taskId ? { sourceTaskId: taskId } : {}), ts: Date.now() };
    const priorFiles = bot.files, priorMessages = bot.messages;
    bot.files = [...(bot.files || []), meta]; bot.messages = [...(bot.messages || []), message];
    try { unwrap(this.saveState ? this.saveState() : this.store.save(this.getState())); }
    catch (error) { bot.files = priorFiles; bot.messages = priorMessages; throw error; }
    // Persistence is the receipt; missing/closed UI cannot revoke a delivery.
    try { this.publish?.(this.getState()); } catch (_) {}
    return artifactMetadata({ ...meta, deliveryId });
  }
  readArtifact({ botId, artifact, maxBytes = MAX_TRANSFER }) {
    const meta = artifactMetadata(artifact);
    const file = this.getState()?.bots?.find(bot => bot.id === botId)?.files?.find(file =>
      file.browserDeliveryId === meta?.deliveryId && file.artifactId === meta.artifactId &&
      file.sourceTaskId === meta.sourceTaskId && file.sourceRunId === meta.sourceRunId);
    if (!meta || !file) fail('BROWSER_ARTIFACT_DENIED', '附件不属于该任务');
    const bytes = checkedBytes(this.store, botId, file.name, maxBytes);
    if (bytes.length !== meta.bytes || sha(bytes) !== meta.sha256) fail('BROWSER_FILE_CHANGED', '任务文件已变化');
    return { ...meta, bytes, name: file.name };
  }
  forRun({ botId, runId, taskId, hostId, attach = [], guard = () => {}, task, persistTask, signal }) {
    if (!validBotId(botId)) fail('BROWSER_FILE_IDENTITY', '附件 Bot 归属无效');
    identity(runId); if (taskId) identity(taskId);
    const key = botId + ':' + runId;
    if (this.runs.has(key)) return this.runs.get(key);
    const owner = this, uploads = new Set(), preparedNames = new Set(), handled = new Set();
    const startedAt = Date.now();
    let baseline = null, firstOpen = false, initialized = false, closed = false, queue = Promise.resolve();
    const active = () => {
      if (closed || signal?.aborted) fail('ABORTED', '浏览器附件任务已结束');
      guard();
    };
    const opts = () => ({ actor: 'agent', signal, beforeDispatch: active });
    const prepare = async () => {
      active();
      if (process.env.OPENBOT_BROWSER_LEGACY === '1' || typeof owner.screens?.browserFiles !== 'function' ||
          !owner.screens.status(botId).running) return null;
      const state = unwrap(await owner.screens.browserFiles(botId, opts())); active();
      if (!baseline) baseline = new Set(state.files.filter(file => file.direction === 'download' &&
        (!firstOpen || !Number.isSafeInteger(file.createdAt) || file.createdAt < startedAt)).map(file => file.artifactId));
      if (!initialized) {
        const bot = owner.getState()?.bots?.find(value => value.id === botId);
        if (!Array.isArray(attach) || attach.length > 8) fail('BROWSER_FILE_LIMIT', '每项任务最多附带8个文件');
        for (const name of [...new Set(attach)]) {
          if (preparedNames.has(name)) continue;
          if (!bot?.files?.some(file => file.name === name)) fail('BROWSER_ATTACHMENT_DENIED', '任务附件未获授权');
          const source = openSpaceFile(owner.store, botId, name);
          try {
            if (source.size > MAX_FILE) fail('BROWSER_FILE_LIMIT', '附件超过25MiB上限');
            const displayName = bot.files.find(file => file.name === name)?.originalName || name;
            const registered = unwrap(await owner.screens.registerBrowserUpload(botId, source.filePath, { name: displayName }, opts()));
            active(); uploads.add(registered.artifactId); preparedNames.add(name);
          } finally { fs.closeSync(source.fd); }
        }
        initialized = true;
      }
      return state;
    };
    const collect = async ({ waitPendingMs = 0 } = {}) => {
      let state = await prepare();
      if (!state) return { files: [] };
      const end = Date.now() + Math.min(Math.max(waitPendingMs, 0), 5000);
      while (state.files.some(file => file.direction === 'download' && file.status === 'pending' && !baseline.has(file.artifactId)) && Date.now() < end) {
        await new Promise(resolve => setTimeout(resolve, 40)); active();
        state = unwrap(await owner.screens.browserFiles(botId, opts()));
      }
      for (const file of state.files) {
        if (file.direction !== 'download' || file.status !== 'ready' || baseline.has(file.artifactId) || handled.has(file.artifactId)) continue;
        const result = unwrap(await owner.screens.readBrowserDownload(botId, file.artifactId, opts())); active();
        const receipt = owner.importArtifact({ botId, artifactId: file.artifactId,
          hostId: hostId || state.hostId, taskId, runId, name: result.name || file.name, bytes: result.bytes });
        if (task) {
          const previous = task.browserArtifacts;
          task.browserArtifacts = [...(previous || []).filter(item => item.artifactId !== receipt.artifactId), receipt];
          try { persistTask?.(); } catch (error) { task.browserArtifacts = previous; throw error; }
        }
        handled.add(file.artifactId);
      }
      // A newly registered upload may not have been in the initial list.
      state = unwrap(await owner.screens.browserFiles(botId, opts())); active();
      const files = state.files.filter(file => file.direction === 'upload' ? uploads.has(file.artifactId) : !baseline.has(file.artifactId));
      if (waitPendingMs > 0 && files.some(file => file.direction === 'download' && file.status === 'pending')) {
        fail('BROWSER_DOWNLOAD_PENDING', '下载尚未完成，请查看浏览器文件；未重新下载或宣称交付完成');
      }
      return { ...state, files };
    };
    const api = {
      sync(options) { const pending = queue.then(() => collect(options)); queue = pending.catch(() => {}); return pending; },
      grant(artifact) {
        artifact = artifact?.artifact || artifact;
        if (closed || !artifact || artifact.ok === false || !ID.test(artifact.artifactId || '') ||
            (artifact.direction && artifact.direction !== 'upload')) fail('BROWSER_ATTACHMENT_DENIED', '附件登记无效或任务已结束');
        uploads.add(artifact.artifactId);
      },
      wrap(deps) {
        return Object.fromEntries(Object.entries(deps).map(([name, fn]) => [name, async (...args) => {
          if (!/^(browser|screen)/.test(name)) return fn(...args);
          if (args[0] !== botId) fail('BROWSER_ATTACHMENT_DENIED', '附件不能跨 Bot 使用');
          active();
          if (name !== 'screenOpen' || owner.screens.status(botId).running) await api.sync();
          else firstOpen = true;
          if (name === 'browserAct' && args[1]?.type === 'upload' && !uploads.has(args[1].artifactId || args[1].fileId)) {
            fail('BROWSER_ATTACHMENT_DENIED', '该附件未授权给本轮任务，请重新选择任务附件');
          }
          if (name === 'browserFiles') return api.sync();
          const result = await fn(...args);
          if (name === 'screenOpen' && result?.ok !== false) {
            try { await api.sync(); }
            catch (error) {
              // Navigation was already sent. Never imply that replay is safe.
              error.actionApplied = true; error.requiresObservation = true; throw error;
            }
          }
          return result;
        }]));
      },
      close() { closed = true; owner.runs.delete(key); }
    };
    this.runs.set(key, api); return api;
  }
}

module.exports = { BrowserTaskFiles, readTaskAttachments, artifactMetadata, MAX_TRANSFER, MAX_FILE };
