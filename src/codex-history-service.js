'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const failure = (code, message) => Object.assign(new Error(message), { code });
const METHODS = Object.freeze({
  sources: 'discoverSources', projects: 'listProjects', threads: 'listThreads', thread: 'readThread',
  previewSources: 'previewSources', sessionPreview: 'listSessionPreview'
});
const MAX_PREVIEW_READERS = 4;
const MAX_WAITING_PREVIEWS = 16;
const INSPECT_THREAD = 'inspectThread';
const PROJECT_SESSIONS = 'projectSessions';
const PROJECT_DIRECTORIES = 'projectDirectories';
const RESOLVE_NATIVE_THREAD = 'resolveNativeThread';

function defaultHomes(env = process.env, home = os.homedir()) {
  if (env.OPENBOT_CODEX_HISTORY_SOURCES !== undefined) {
    let selected;
    try { selected = JSON.parse(env.OPENBOT_CODEX_HISTORY_SOURCES); } catch (_) {}
    if (!Array.isArray(selected) || selected.length > 16 || selected.some(value => typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0'))) throw failure('CODEX_HISTORY_INVALID_SOURCES', 'Codex 历史来源配置无效');
    return selected.map(value => ({ path: value, label: 'Codex · ' + path.basename(value) }));
  }
  return require('./codex-homes').localCodexHomes(env, home);
}

function assertPersonalScope(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.spaceId !== 'personal' || !Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0) {
    throw failure('CODEX_HISTORY_SCOPE_DENIED', 'Codex 历史仅在个人空间可见');
  }
}

function request(input, { inspectThread = false } = {}) {
  assertPersonalScope(input);
  if (!Object.hasOwn(METHODS, input.action) && !(inspectThread && input.action === INSPECT_THREAD)) throw failure('CODEX_HISTORY_INVALID_REQUEST', '不支持的历史读取操作');
  const allowed = ['spaceId', 'scopeRevision', 'action', 'sourceId', 'projectId', 'threadId', 'archived', 'query', 'cursor', 'limit'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw failure('CODEX_HISTORY_INVALID_REQUEST', '历史读取参数无效');
  const string = (name, max, required = false) => {
    const value = input[name];
    if (!required && value == null) return;
    if (typeof value !== 'string' || (required && !value) || value.length > max || /[\0\r\n]/.test(value)) throw failure('CODEX_HISTORY_INVALID_REQUEST', '历史读取参数无效：' + name);
  };
  string('sourceId', 512, !['sources', 'previewSources'].includes(input.action));
  string('threadId', 512, input.action === 'thread' || input.action === INSPECT_THREAD);
  string('projectId', 512); string('query', 256); string('cursor', 8192);
  if (input.archived !== undefined && typeof input.archived !== 'boolean') throw failure('CODEX_HISTORY_INVALID_REQUEST', '归档筛选无效');
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)) throw failure('CODEX_HISTORY_INVALID_REQUEST', '分页大小无效');
  return structuredClone(input);
}

// This service has no execution or write interface. Source homes are supplied
// by the host, never by renderer IPC. SQLite and rollout reads run off-main.
class CodexHistoryService {
  constructor({ homes = defaultHomes(), authorize, timeoutMs = 15000, workerFile = path.join(__dirname, 'codex-history-host-worker.js') } = {}) {
    if (typeof authorize !== 'function' || !Array.isArray(homes) || homes.length > 32 || homes.some(home => !path.isAbsolute(home?.path || '') || home.path.includes('\0'))) throw failure('CODEX_HISTORY_HOST_REQUIRED', '缺少历史来源宿主');
    this.homes = structuredClone(homes); this.authorize = authorize; this.timeoutMs = timeoutMs; this.workerFile = workerFile;
    this.sequence = 0; this.pending = new Map(); this.worker = null; this.closed = false; this.stopping = new Set();
    this.previewReaders = new Set();
    this.previewSlots = 0;
    this.previewWaiters = [];
  }
  startWorker() {
    if (this.worker) return this.worker;
    const snapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-codex-history-'));
    fs.chmodSync(snapshotRoot, 0o700);
    let worker;
    try { worker = new Worker(this.workerFile, { workerData: { homes: this.homes, snapshotRoot } }); }
    catch (error) { fs.rmSync(snapshotRoot, { recursive: true, force: true }); throw error; }
    worker.historySnapshotRoot = snapshotRoot;
    this.worker = worker;
    worker.on('message', message => {
      if (worker !== this.worker) return;
      const pending = this.pending.get(message.id); if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(message.id);
      if (message.error) pending.reject(failure(message.error.code || 'CODEX_HISTORY_FAILED', message.error.message || '无法读取 Codex 历史'));
      else pending.resolve(message.result);
    });
    worker.on('error', () => this.stopWorker(worker, failure('CODEX_HISTORY_WORKER_FAILED', '历史读取进程异常，请重试')));
    worker.on('exit', () => {
      if (worker === this.worker) this.stopWorker(worker, failure('CODEX_HISTORY_WORKER_EXITED', '历史读取已中断，请重试'));
    });
    return worker;
  }
  stopWorker(worker, error) {
    if (worker !== this.worker) return;
    this.worker = null;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    const stopping = worker.terminate().then(() => fs.promises.rm(worker.historySnapshotRoot, { recursive: true, force: true }))
      .then(() => { this.stopping.delete(stopping); });
    // Keep the rejected cleanup promise available for close(), while avoiding
    // an unhandled rejection during a timeout followed by a user retry.
    stopping.catch(() => {});
    this.stopping.add(stopping);
  }
  async read(input, options) {
    const args = request(input, options);
    if (args.action === 'sessionPreview') return this.#readPreview(args);
    return this.#read(args, METHODS[args.action] || INSPECT_THREAD);
  }

  #waitForPreviewSlot() {
    if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    if (this.previewSlots < MAX_PREVIEW_READERS) {
      this.previewSlots++;
      return Promise.resolve();
    }
    if (this.previewWaiters.length >= MAX_WAITING_PREVIEWS) {
      throw failure('CODEX_HISTORY_BUSY', '历史读取忙碌，请稍后重试');
    }
    return new Promise((resolve, reject) => this.previewWaiters.push({ resolve, reject }));
  }

  #releasePreviewSlot() {
    const next = this.previewWaiters.shift();
    if (next) next.resolve();
    else this.previewSlots--;
  }

  async #readPreview(args) {
    await this.#waitForPreviewSlot();
    let reader, result;
    try {
      if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
      // Keep slow sources and timeouts off the ordinary history worker and out
      // of other sources' previews. Every reader uses the same scope checks.
      reader = new CodexHistoryService({
        homes: this.homes, authorize: this.authorize, timeoutMs: this.timeoutMs, workerFile: this.workerFile
      });
      this.previewReaders.add(reader);
      result = await reader.#read(args, METHODS.sessionPreview);
    } finally {
      try { if (reader) await reader.close(); }
      finally {
        this.previewReaders.delete(reader);
        this.#releasePreviewSlot();
      }
    }
    // The request or its authorization can change while the reader is closing.
    if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    await this.authorize(args);
    if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    return result;
  }
  // Host-only. The caller supplies the current, authorized RootBinding's
  // canonical path. Public history reads cannot select this method or pass cwd.
  async projectSessions(input) {
    assertPersonalScope(input);
    const { spaceId, scopeRevision, cwd } = input;
    if (Object.keys(input).some(key => !['spaceId', 'scopeRevision', 'cwd'].includes(key)) ||
        typeof cwd !== 'string' || cwd.length > 8192 || /[\x00-\x1f]/.test(cwd) ||
        !path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) {
      throw failure('CODEX_HISTORY_INVALID_REQUEST', '请选择确切的工程工作树');
    }
    return this.#read({ spaceId, scopeRevision, cwd, action: PROJECT_SESSIONS }, PROJECT_SESSIONS);
  }
  // Internal to explicit import discovery. Public history actions cannot call this method.
  async projectDirectories(input) {
    assertPersonalScope(input);
    const { spaceId, scopeRevision, sourceIds } = input;
    if (Object.keys(input).some(key => !['spaceId', 'scopeRevision', 'sourceIds'].includes(key)) ||
        (sourceIds !== undefined && (!Array.isArray(sourceIds) || sourceIds.length > 32 ||
          sourceIds.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}-source-[a-f0-9]{32}$/.test(id))))) {
      throw failure('CODEX_HISTORY_INVALID_REQUEST', '历史工程来源无效');
    }
    return this.#read({ spaceId, scopeRevision, sourceIds, action: PROJECT_DIRECTORIES }, PROJECT_DIRECTORIES);
  }
  async resolveNativeThread(nativeThreadId) {
    if (typeof nativeThreadId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nativeThreadId)) return null;
    const result = await this.#read({ spaceId: 'personal', scopeRevision: 0, nativeThreadId }, RESOLVE_NATIVE_THREAD);
    return result.parent;
  }
  async #read(args, method) {
    if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    await this.authorize(args);
    if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    if (this.pending.size >= 16) throw failure('CODEX_HISTORY_BUSY', '历史读取忙碌，请稍后重试');
    const worker = this.startWorker(), id = ++this.sequence;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stopWorker(worker, failure('CODEX_HISTORY_TIMEOUT', '历史读取超时，可重新加载')), this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, method, input: args });
    });
    await this.authorize(args);
    if (this.closed) throw failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    return { ok: true, spaceId: args.spaceId, scopeRevision: args.scopeRevision, ...result };
  }
  async close() {
    this.closed = true;
    const error = failure('CODEX_HISTORY_CLOSED', '历史读取已关闭');
    for (const waiter of this.previewWaiters.splice(0)) waiter.reject(error);
    if (this.worker) this.stopWorker(this.worker, error);
    await Promise.all([...this.stopping, ...Array.from(this.previewReaders, reader => reader.close())]);
  }
  // Host-only execution locator. Renderer receives opaque source IDs, never a
  // selectable credential directory. A successful read proves the thread exists
  // in precisely this admitted store before the owner binds native execution.
  async executionSource(input) {
    const result = await this.read({ ...input, action: INSPECT_THREAD }, { inspectThread: true });
    const source = this.homes.find(entry => {
      try { return 'codex-source-' + require('node:crypto').createHash('sha256').update(fs.realpathSync(entry.path)).digest('hex').slice(0, 32) === input.sourceId; }
      catch (_) { return false; }
    });
    if (!source || result.readOnly !== true || result.thread?.sourceId !== input.sourceId || result.thread?.id !== input.threadId || !result.thread.nativeId || !path.isAbsolute(result.thread.cwd || '')) throw failure('CODEX_HISTORY_SOURCE_MISMATCH', '无法核对原生会话来源');
    let home, stat, cwd, cwdStat;
    try {
      home = fs.realpathSync(source.path);
      stat = fs.statSync(home);
    } catch (_) {
      throw failure('CODEX_HISTORY_UNSAFE_SOURCE', '原生会话来源不可用');
    }
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw failure('CODEX_HISTORY_UNSAFE_SOURCE', '原生会话来源不可用');
    try {
      cwd = fs.realpathSync(result.thread.cwd);
      cwdStat = fs.statSync(cwd);
    } catch (_) {
      throw failure('CODEX_HISTORY_UNSAFE_SOURCE', '原生会话原工作目录不可用');
    }
    if (!cwdStat.isDirectory()) throw failure('CODEX_HISTORY_UNSAFE_SOURCE', '原生会话原工作目录不可用');
    return { sourceId: input.sourceId, sourceThreadId: input.threadId, nativeThreadId: result.thread.nativeId,
      cwd, home, homeIdentity: [stat.dev, stat.ino].join(':'),
      model: result.thread.model || null };
  }
  async kimiExecutionSource(input) {
    const result = await this.read({ ...input, action: INSPECT_THREAD }, { inspectThread: true });
    const source = result.nativeSource;
    if (result.readOnly !== true || source?.sourceId !== input.sourceId || source.sourceThreadId !== input.threadId) {
      throw failure('KIMI_NATIVE_SOURCE_MISMATCH', '无法核对 Kimi 原生会话来源');
    }
    return require('./kimi-native-session').assertKimiNativeSource(source);
  }
  async claudeExecutionSource(input) {
    const result = await this.read({ ...input, action: INSPECT_THREAD }, { inspectThread: true });
    const source = result.nativeSource;
    if (result.readOnly !== true || source?.sourceId !== input.sourceId || source.sourceThreadId !== input.threadId) {
      throw failure('CLAUDE_NATIVE_SOURCE_MISMATCH', '无法核对 Claude Code 原生会话来源');
    }
    return require('./claude-native-session').assertClaudeNativeSource(source);
  }
  async agyExecutionSource(input) {
    const result = await this.read({ ...input, action: INSPECT_THREAD }, { inspectThread: true });
    const source = result.nativeSource;
    if (result.readOnly !== true || source?.sourceId !== input.sourceId || source.sourceThreadId !== input.threadId) {
      throw failure('AGY_NATIVE_SOURCE_MISMATCH', '无法核对 Antigravity 原生会话来源');
    }
    return require('./antigravity-native-session').assertAntigravityNativeSource(source);
  }
}

module.exports = { CodexHistoryService, defaultHomes, request };
