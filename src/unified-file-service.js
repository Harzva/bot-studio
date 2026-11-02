'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { EventEmitter } = require('node:events');

function failure(code, message) { return Object.assign(new Error(message || code), { code }); }
function identifier(value, name) {
  if (typeof value !== 'string' || !value.length || value.length > 240 || /[\0\r\n]/.test(value)) throw failure('INVALID_REQUEST', name);
  return value;
}
function stamp(root) { return JSON.stringify([root.id, root.spaceId, root.hostId, root.path, root.revision, root.status, root.worktree]); }

// No renderer supplied path reaches the worker. The host owns RootBinding and
// supplies fresh authorization before dispatch AND before returning a result.
class UnifiedFileService extends EventEmitter {
  constructor({ dir, authorizeRoot, onChanged, watch = true, rescanIntervalMs = 30000, maxTextBytes = 8 * 1024 * 1024 } = {}) {
    super();
    if (!path.isAbsolute(dir || '') || typeof authorizeRoot !== 'function') throw failure('INVALID_CONFIGURATION');
    this.dir = dir; this.authorizeRoot = authorizeRoot; this.onChanged = onChanged;
    this.watchEnabled = watch; this.rescanIntervalMs = Math.max(1000, rescanIntervalMs); this.maxTextBytes = maxTextBytes;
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
module.exports = { UnifiedFileService };
