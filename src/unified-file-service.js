'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { EventEmitter } = require('node:events');

const GIT_STATUS_CHAR_MAP = Object.freeze({
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'typechange',
  U: 'conflicted',
});

function runGit(execFileImpl, args, { timeoutMs = 5000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl('git', ['--no-optional-locks', ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer,
      killSignal: 'SIGKILL',
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GCM_INTERACTIVE: 'Never',
        LC_ALL: 'C',
        LANG: 'C',
      },
    }, (error, stdout, stderr) => {
      if (error) {
        if (stderr !== undefined && error.stderr === undefined) error.stderr = stderr;
        reject(error);
      } else {
        resolve(typeof stdout === 'string' ? stdout : String(stdout || ''));
      }
    });
  });
}

function splitFieldsAndPath(token, spaceCount) {
  let idx = 0;
  for (let s = 0; s < spaceCount; s++) {
    idx = token.indexOf(' ', idx);
    if (idx < 0) return null;
    idx++;
  }
  const fields = token.slice(0, idx - 1).split(' ');
  return { fields, repoRelPath: token.slice(idx) };
}

function parsePorcelainV2Z(raw, { prefix = '', maxEntries = 500 } = {}) {
  const tokens = typeof raw === 'string' ? raw.split('\0') : [];
  if (tokens.length && tokens[tokens.length - 1] === '') tokens.pop();
  const normalizedPrefix = prefix && !prefix.endsWith('/') ? prefix + '/' : prefix;
  const stripPrefix = repoRelPath => {
    if (typeof repoRelPath !== 'string' || !repoRelPath || repoRelPath.startsWith('/')) return null;
    if (repoRelPath.split('/').includes('..')) return null;
    if (!normalizedPrefix) return repoRelPath;
    if (!repoRelPath.startsWith(normalizedPrefix)) return null;
    const stripped = repoRelPath.slice(normalizedPrefix.length);
    return stripped || null;
  };
  let branch = null;
  let head = null;
  let totalEntries = 0;
  const entries = [];
  const pushEntry = entry => {
    totalEntries += 1;
    if (entries.length < maxEntries) entries.push(entry);
  };
  const deriveXY = xy => {
    const x = xy[0] || '.';
    const y = xy[1] || '.';
    const stagedStatus = x !== '.' && x !== '?' && x !== '!' ? (GIT_STATUS_CHAR_MAP[x] || 'modified') : null;
    const unstagedStatus = y !== '.' && y !== '?' && y !== '!' ? (GIT_STATUS_CHAR_MAP[y] || 'modified') : null;
    const staged = Boolean(stagedStatus);
    const unstaged = Boolean(unstagedStatus);
    const status = stagedStatus || unstagedStatus || 'modified';
    return { status, staged, unstaged, stagedStatus, unstagedStatus };
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('# branch.oid ')) {
      head = token.slice('# branch.oid '.length) || null;
      continue;
    }
    if (token.startsWith('# branch.head ')) {
      branch = token.slice('# branch.head '.length) || null;
      continue;
    }
    if (token.startsWith('# ')) continue;
    if (token.startsWith('1 ')) {
      const parsed = splitFieldsAndPath(token, 8);
      if (!parsed) continue;
      const xy = parsed.fields[1] || '..';
      const rel = stripPrefix(parsed.repoRelPath);
      if (!rel) continue;
      pushEntry({ path: rel, previousPath: null, xy, ...deriveXY(xy) });
    } else if (token.startsWith('2 ')) {
      const origRaw = tokens[++i] ?? '';
      const parsed = splitFieldsAndPath(token, 9);
      if (!parsed) continue;
      const xy = parsed.fields[1] || '..';
      const rel = stripPrefix(parsed.repoRelPath);
      if (!rel) continue;
      const previousPath = stripPrefix(origRaw);
      pushEntry({ path: rel, previousPath, xy, ...deriveXY(xy) });
    } else if (token.startsWith('u ')) {
      const parsed = splitFieldsAndPath(token, 10);
      if (!parsed) continue;
      const xy = parsed.fields[1] || 'UU';
      const rel = stripPrefix(parsed.repoRelPath);
      if (!rel) continue;
      pushEntry({
        path: rel,
        previousPath: null,
        xy,
        status: 'conflicted',
        staged: false,
        unstaged: true,
        stagedStatus: 'conflicted',
        unstagedStatus: 'conflicted',
      });
    } else if (token.startsWith('? ')) {
      const rel = stripPrefix(token.slice(2));
      if (!rel) continue;
      pushEntry({
        path: rel,
        previousPath: null,
        xy: '??',
        status: 'untracked',
        staged: false,
        unstaged: true,
        stagedStatus: null,
        unstagedStatus: 'untracked',
      });
    }
  }
  return {
    isGitRepo: true,
    branch,
    head,
    clean: totalEntries === 0,
    entries,
    truncated: totalEntries > entries.length,
    totalEntries,
  };
}

async function readWorktreeGitChanges({ canonicalPath, maxEntries = 500, execFileImpl = execFile }) {
  let revStdout;
  try {
    revStdout = await runGit(execFileImpl, ['-C', canonicalPath, 'rev-parse', '--is-inside-work-tree', '--show-prefix']);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { isGitRepo: false, gitUnavailable: true, branch: null, head: null, clean: true, entries: [], truncated: false, totalEntries: 0 };
    }
    const text = String(err?.stderr || err?.message || '');
    if (err?.code === 128 || /not a git repository/i.test(text)) {
      return { isGitRepo: false, branch: null, head: null, clean: true, entries: [], truncated: false, totalEntries: 0 };
    }
    throw failure('GIT_STATUS_FAILED', err?.message || 'Git 仓库状态检查失败');
  }
  const firstNl = revStdout.indexOf('\n');
  const firstLine = (firstNl >= 0 ? revStdout.slice(0, firstNl) : revStdout).replace(/\r$/, '').trim();
  if (firstLine !== 'true') {
    return { isGitRepo: false, branch: null, head: null, clean: true, entries: [], truncated: false, totalEntries: 0 };
  }
  let prefix = firstNl >= 0 ? revStdout.slice(firstNl + 1).replace(/\r?\n$/, '') : '';
  if (prefix && !prefix.endsWith('/')) prefix += '/';
  let statusStdout;
  try {
    statusStdout = await runGit(execFileImpl, ['-C', canonicalPath, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.']);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { isGitRepo: false, gitUnavailable: true, branch: null, head: null, clean: true, entries: [], truncated: false, totalEntries: 0 };
    }
    throw failure('GIT_STATUS_FAILED', err?.message || '读取工作树 Git 变更失败');
  }
  return parsePorcelainV2Z(statusStdout, { prefix, maxEntries });
}

function failure(code, message) { return Object.assign(new Error(message || code), { code }); }
function identifier(value, name) {
  if (typeof value !== 'string' || !value.length || value.length > 240 || /[\0\r\n]/.test(value)) throw failure('INVALID_REQUEST', name);
  return value;
}
function stamp(root) { return JSON.stringify([root.id, root.spaceId, root.hostId, root.path, root.revision, root.status, root.worktree]); }

// No renderer supplied path reaches the worker. The host owns RootBinding and
// supplies fresh authorization before dispatch AND before returning a result.
class UnifiedFileService extends EventEmitter {
  constructor({ dir, authorizeRoot, onChanged, watch = true, rescanIntervalMs = 30000, maxTextBytes = 8 * 1024 * 1024, execFileImpl = execFile } = {}) {
    super();
    if (!path.isAbsolute(dir || '') || typeof authorizeRoot !== 'function') throw failure('INVALID_CONFIGURATION');
    this.dir = dir; this.authorizeRoot = authorizeRoot; this.onChanged = onChanged;
    this.watchEnabled = watch; this.rescanIntervalMs = Math.max(1000, rescanIntervalMs); this.maxTextBytes = maxTextBytes;
    this.execFileImpl = typeof execFileImpl === 'function' ? execFileImpl : execFile;
    this.pausedRoots = new Set(); this.indexJobs = new Map(); this.pending = new Map(); this.queries = new Map(); this.roots = new Map(); this.timers = new Map(); this.dirtyPaths = new Map(); this.sequence = 0; this.closed = false;
    this.initialized = this.initialize();
  }
  async initialize() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(this.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('UNSAFE_STORAGE');
    this.worker = new Worker(path.join(__dirname, 'unified-search-worker.js'), { workerData: { dir: this.dir, maxTextBytes: this.maxTextBytes } });
    this.worker.on('message', message => {
      if (message.event) {
        const event = message.event;
        if (event.type === 'dirty') this.schedule(event.spaceId, event.rootId,100,event.paths);
        this.emit('changed', event); if (this.onChanged) this.onChanged(event);
        return;
      }
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(failure(message.error.code, message.error.message)); else pending.resolve(message.result);
    });
    this.worker.on('error', error => this.failPending(error));
    this.worker.on('exit', code => { if (!this.closed || code) this.failPending(failure('WORKER_EXITED')); });
    const value = await this.call('ready', {});
    for (const saved of value.pausedRoots || []) this.pausedRoots.add(saved.spaceId + '\0' + saved.rootId);
    for(const saved of value.roots||[]){try{const root=await this.authorized(saved.spaceId,saved.rootId);await this.call('index',{roots:[root],watch:this.watchEnabled});this.roots.set(root.spaceId+'\0'+root.id,{...root,lastIndexedAt:Date.now()});}catch(error){await this.call('invalidate',saved);}}
    this.interval = setInterval(() => {
      for (const root of this.roots.values()) if(Date.now()-(root.lastIndexedAt||0)>=this.rescanIntervalMs)this.schedule(root.spaceId, root.id, 0);
    }, Math.min(500,this.rescanIntervalMs));
    this.interval.unref();
    return value;
  }
  failPending(error) { for (const pending of this.pending.values()) pending.reject(error); this.pending.clear(); }
  ready() { return this.initialized; }
  call(method, input, cancellation) {
    if (this.closed) return Promise.reject(failure('CLOSED'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, input, cancellation });
    });
  }
  async authorized(spaceId, rootId) {
    identifier(spaceId, 'spaceId'); identifier(rootId, 'rootId');
    const root = await this.authorizeRoot(spaceId, rootId);
    if (!root || root.id !== rootId || root.spaceId !== spaceId || ['revoked', 'deleted', 'denied'].includes(root.status)) throw failure('ROOT_ACCESS_DENIED');
    if (root.hostId !== 'local') throw failure('ROOT_REMOTE_UNSUPPORTED', 'Remote roots require an authorized remote file transport.');
    if (root.status === 'offline') throw failure('ROOT_OFFLINE');
    if (!path.isAbsolute(root.path || '') || root.revision === undefined) throw failure('INVALID_ROOT');
    return { id: root.id, spaceId, hostId: root.hostId, path: path.resolve(root.path), revision: root.revision,
      status: root.status || 'online', worktree: root.worktree || null };
  }
  async rootsFor(input) {
    const ids = input.rootIds || [input.rootId];
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length) throw failure('INVALID_REQUEST');
    try { return await Promise.all(ids.map(id => this.authorized(input.spaceId, id))); }
    catch (error) {
      for (const id of ids) { this.roots.delete(input.spaceId + '\0' + id); this.call('invalidate', { spaceId: input.spaceId, rootId: id }).catch(() => {}); }
      throw error;
    }
  }
  async request(method, input, cancellation) {
    await this.ready();
    if (!input || typeof input !== 'object') throw failure('INVALID_REQUEST');
    const roots = await this.rootsFor(input);
    const result = await this.call(method, { ...input, roots, watch: this.watchEnabled }, cancellation);
    const checked = await this.rootsFor(input);
    if (roots.some((root, i) => stamp(root) !== stamp(checked[i]))) throw failure('SCOPE_CHANGED');
    return { ...result, scopeRevision: input.scopeRevision };
  }
  async startIndex(input) {
    const key=input.spaceId+'\0'+input.rootId;this.pausedRoots.delete(key);
    const active=this.indexJobs.get(key);
    if(active){const result=await active.promise;await this.authorized(input.spaceId,input.rootId);return {...result,scopeRevision:input.scopeRevision};}
    const cancellation=new SharedArrayBuffer(4),token=new Int32Array(cancellation);
    const promise=this.request('index',input,cancellation).then(async result=>{
      const root=await this.authorized(input.spaceId,input.rootId);
      this.roots.set(key,{...root,lastIndexedAt:Date.now()});return result;
    }).finally(()=>{if(this.indexJobs.get(key)?.token===token)this.indexJobs.delete(key);});
    this.indexJobs.set(key,{token,promise});return promise;
  }
  pauseIndex({spaceId,rootId}) {
    const key=spaceId+'\0'+rootId,job=this.indexJobs.get(key);this.pausedRoots.add(key);
    if(job)Atomics.store(job.token,0,1);
    this.roots.delete(key);clearTimeout(this.timers.get(key));this.timers.delete(key);this.dirtyPaths.delete(key);
    this.initialized.then(()=>this.call('pause',{spaceId,rootId})).catch(()=>{});
    return {paused:true,rootId};
  }
  schedule(spaceId, rootId, delay = 100, paths) {
    const key = spaceId + '\0' + rootId;
    if(this.closed||this.pausedRoots.has(key))return;
    const previous=this.dirtyPaths.get(key);this.dirtyPaths.set(key,paths&&previous!==null?[...new Set([...(previous||[]),...paths])]:null);
    if(this.timers.has(key))return;
    const timer = setTimeout(() => {
      this.timers.delete(key);const changedPaths=this.dirtyPaths.get(key);this.dirtyPaths.delete(key);
      this.startIndex({ spaceId, rootId, changedPaths }).catch(error => {
        const event = { type: 'unavailable', spaceId, rootId, code: error.code || 'INDEX_FAILED' };
        this.emit('changed', event); if (this.onChanged) this.onChanged(event);
      });
    }, delay);
    timer.unref(); this.timers.set(key, timer);
  }
  tree(input) { return this.request('tree', input); }
  status(input) { return this.request('status', input); }
  preview(input) { return this.request('preview', input); }
  resolve(input) { return this.request('resolve', input); }
  async search(input) {
    identifier(input?.queryId, 'queryId');
    this.cancel(input.queryId);
    const cancellation = new SharedArrayBuffer(4), token = new Int32Array(cancellation);
    this.queries.set(input.queryId, token);
    try {
      const result = await this.request('search', input, cancellation);
      if (Atomics.load(token, 0)) throw failure('CANCELLED');
      return result;
    } finally { if (this.queries.get(input.queryId) === token) this.queries.delete(input.queryId); }
  }
  cancel(queryId) {
    const token = this.queries.get(queryId);
    if (token) Atomics.store(token, 0, 1);
    return { queryId, cancelled: !!token };
  }
  async worktreeChanges(input) {
    if (this.closed) throw failure('CLOSED');
    if (!input || typeof input !== 'object' || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
      throw failure('INVALID_REQUEST');
    }
    const allowedKeys = ['spaceId', 'scopeRevision', 'rootId', 'maxEntries'];
    if (Object.keys(input).some(key => !allowedKeys.includes(key))) throw failure('INVALID_REQUEST');
    identifier(input.spaceId, 'spaceId');
    identifier(input.rootId, 'rootId');
    if (!Number.isSafeInteger(input.scopeRevision) || input.scopeRevision < 0) throw failure('INVALID_REQUEST', 'scopeRevision');
    const maxEntries = input.maxEntries === undefined ? 500 : input.maxEntries;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 2000) throw failure('INVALID_REQUEST', 'maxEntries');
    const before = await this.authorized(input.spaceId, input.rootId);
    if (before.status === 'replaced') throw failure('ROOT_REPLACED');
    const assertDir = targetPath => {
      try {
        const real = fsSync.realpathSync(targetPath);
        if (real !== targetPath || !fsSync.statSync(real).isDirectory()) throw failure('ROOT_PATH_CHANGED');
      } catch (err) {
        if (err?.code?.startsWith('ROOT_')) throw err;
        throw failure(err?.code === 'EACCES' ? 'ROOT_ACCESS_DENIED' : 'ROOT_OFFLINE');
      }
    };
    assertDir(before.path);
    const result = await readWorktreeGitChanges({ canonicalPath: before.path, maxEntries, execFileImpl: this.execFileImpl });
    const after = await this.authorized(input.spaceId, input.rootId);
    if (stamp(before) !== stamp(after)) throw failure('SCOPE_CHANGED');
    assertDir(after.path);
    return { ok: true, spaceId: input.spaceId, scopeRevision: input.scopeRevision, rootId: before.id, ...result };
  }
  async invalidateRoot({ spaceId, rootId }) {
    await this.ready(); identifier(spaceId, 'spaceId'); identifier(rootId, 'rootId');
    const key = spaceId + '\0' + rootId; this.roots.delete(key);
    this.pausedRoots.add(key);
    clearTimeout(this.timers.get(key)); this.timers.delete(key);
    for (const token of this.queries.values()) Atomics.store(token, 0, 1);
    const active = this.indexJobs.get(key);
    if (active) { Atomics.store(active.token, 0, 1); await active.promise.catch(() => {}); }
    this.roots.delete(key);
    return this.call('invalidate', { spaceId, rootId });
  }
  async close() {
    if (this.closed) return;
    await this.ready();
    clearInterval(this.interval); for (const timer of this.timers.values()) clearTimeout(timer); this.timers.clear();
    for (const token of this.queries.values()) Atomics.store(token, 0, 1);
    for(const job of this.indexJobs.values())Atomics.store(job.token,0,1);
    await this.call('close', {});
    this.closed = true; await this.worker.terminate(); this.failPending(failure('CLOSED'));
  }
}
module.exports = { UnifiedFileService, parsePorcelainV2Z, readWorktreeGitChanges };
