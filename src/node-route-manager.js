'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { writeJson } = require('./persistence');
const { validate } = require('./route-policy');
const { createEnrolledConnector } = require('./enrolled-connector');
const { NodeClient } = require('./remote');
const { pinnedTlsFetch } = require('./pinned-tls-fetch');
const fail = code => Object.assign(new Error(code), { code });
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const logicalOrigin = binding => 'https://route-' + sha(binding.nodeConfigId).slice(0, 32) + '.invalid';

function readOwnedFile(file, secret = false) {
  if (!path.isAbsolute(file)) throw fail('ROUTE_PRIVATE_FILE');
  let cursor = '/';
  for (const part of file.slice(1).split('/')) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw fail('ROUTE_PRIVATE_FILE');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || (st.mode & (secret ? 0o077 : 0o022)) || st.size < 1 || st.size > 1024 * 1024) throw fail('ROUTE_PRIVATE_FILE');
    const bytes = fs.readFileSync(fd), after = fs.fstatSync(fd), current = fs.lstatSync(file);
    if (st.ino !== current.ino || st.dev !== current.dev || after.size !== st.size || after.mtimeMs !== st.mtimeMs || bytes.length !== st.size) throw fail('ROUTE_PRIVATE_FILE');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function normalizeBinding(input) {
  if (!input || typeof input !== 'object') throw fail('ROUTE_INVALID');
  const allowed = ['nodeConfigId', 'target', 'hostKeyAlias', 'machine', 'nodeId', 'routes', 'sshUser', 'identityFile', 'knownHostsFile', 'remotePort', 'tls'];
  if (Object.keys(input).some(k => !allowed.includes(k)) || allowed.some(k => input[k] === undefined)) throw fail('ROUTE_INVALID');
  validate(input);
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(input.nodeConfigId) || !/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(input.sshUser) || !path.isAbsolute(input.identityFile) || !path.isAbsolute(input.knownHostsFile) || !Number.isInteger(input.remotePort) || input.remotePort < 1 || input.remotePort > 65535) throw fail('ROUTE_INVALID');
  const tls = input.tls;
  if (!tls || Object.keys(tls).sort().join(',') !== 'ca,pins,serverName' || typeof tls.ca !== 'string' || tls.ca.length > 131072 || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(tls.serverName) || !Array.isArray(tls.pins) || tls.pins.length < 1 || tls.pins.length > 2 || tls.pins.some(p => !/^[a-f0-9]{64}$/.test(p))) throw fail('TLS_ENROLLMENT_REQUIRED');
  new crypto.X509Certificate(tls.ca);
  return structuredClone(input);
}
// Cleanup only this receipt's files and inode identities; an unexpected file is
// retained for review. Never recursively delete an SSH process's live material.
function materialReceipt() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'route-')));
  fs.chmodSync(dir, 0o700);
  const directory = fs.lstatSync(dir), files = new Map();
  return {
    dir,
    put(name, bytes) { const file = path.join(dir, name); fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' }); files.set(name, fs.lstatSync(file)); },
    remove() {
      let actual; try { actual = fs.lstatSync(dir); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      if (!actual.isDirectory() || actual.isSymbolicLink() || actual.ino !== directory.ino || actual.dev !== directory.dev) throw fail('ROUTE_CLEANUP_IDENTITY');
      if (fs.readdirSync(dir).some(name => !files.has(name))) throw fail('ROUTE_CLEANUP_UNEXPECTED');
      for (const [name, expected] of files) {
        const file = path.join(dir, name); let st;
        try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (!st.isFile() || st.isSymbolicLink() || st.ino !== expected.ino || st.dev !== expected.dev) throw fail('ROUTE_CLEANUP_IDENTITY');
        fs.unlinkSync(file);
      }
      fs.rmdirSync(dir);
    }
  };
}
class NodeRouteManager {
  constructor({ dir, confirm, assertOpen, getConfig, connector = createEnrolledConnector() }) {
    this.dir = dir; this.file = path.join(dir, 'routes.json'); this.confirm = confirm; this.assertOpen = assertOpen; this.getConfig = getConfig; this.connector = connector;
    this.connections = new Map(); this.epochs = new Map(); this.starts = new Map(); this.closed = false; this.pending = new Set(); this.cleanup = new Set();
    try {
      this.saved = JSON.parse(readOwnedFile(this.file, true).toString('utf8'));
      if (this.saved.schema !== 1 || !Array.isArray(this.saved.bindings) || this.saved.bindings.length > 64) throw fail('ROUTE_STORE_FAULT');
      this.saved.bindings = this.saved.bindings.map(normalizeBinding);
      if (new Set(this.saved.bindings.map(b => b.nodeConfigId)).size !== this.saved.bindings.length) throw fail('ROUTE_STORE_FAULT');
    } catch (error) { if (error.code !== 'ENOENT') throw error; this.saved = { schema: 1, bindings: [] }; }
  }
  guard() { if (this.closed) throw fail('ROUTE_CLOSED'); this.assertOpen(); }
  binding(id) { this.guard(); return this.saved.bindings.find(b => b.nodeConfigId === id); }
  state() {
    this.guard();
    return { ok: true, cleanupPending: this.cleanup.size, bindings: this.saved.bindings.map(b => {
      const lease = this.connections.get(b.nodeConfigId);
      return { nodeConfigId: b.nodeConfigId, nodeId: b.nodeId, routes: b.routes, serverName: b.tls.serverName, pins: b.tls.pins, connected: !!lease?.active && lease.connection.isAlive(), route: lease?.connection.route || null };
    }), preferLan: this.getConfig().preferLan === true };
  }
  save(next) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(this.dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o077)) throw fail('ROUTE_STORE_FAULT');
    writeJson(this.file, next); this.saved = next;
  }
  async enroll(input) {
    this.guard(); const binding = normalizeBinding(input);
    const previous = JSON.stringify(this.saved);
    if (!await this.confirm(binding)) return { ok: false, code: 'OWNER_CANCELED' };
    this.guard();
    if (JSON.stringify(this.saved) !== previous) throw fail('ROUTE_ENROLLMENT_CHANGED');
    if (!this.binding(binding.nodeConfigId) && this.saved.bindings.length >= 64) throw fail('ROUTE_STORE_LIMIT');
    await this.disconnect(binding.nodeConfigId); this.guard();
    if (JSON.stringify(this.saved) !== previous) throw fail('ROUTE_ENROLLMENT_CHANGED');
    this.save({ schema: 1, bindings: [...this.saved.bindings.filter(b => b.nodeConfigId !== binding.nodeConfigId), binding] });
    return this.state();
  }
  async disconnect(id) {
    const lease = this.connections.get(id); this.connections.delete(id);
    this.epochs.set(id, (this.epochs.get(id) || 0) + 1); this.starts.get(id)?.abort();
    if (lease) {
      lease.active = false; lease.controller.abort();
      const cleanup = async () => { await lease.connection.close(); lease.material.remove(); };
      this.cleanup.add(cleanup);
      await cleanup(); this.cleanup.delete(cleanup);
    }
    return { ok: true };
  }
  connect(selected) { const work = this._connect(selected); this.pending.add(work); work.then(() => this.pending.delete(work), () => this.pending.delete(work)); return work; }
  async _connect(selected) {
    this.guard(); const binding = this.binding(selected.id);
    if (!binding) throw fail('ROUTE_NOT_ENROLLED');
    if (typeof selected.token !== 'string' || !selected.token) throw fail('ROUTE_TOKEN_REQUIRED');
    // disconnect advances the epoch synchronously. Capture this request's
    // epoch before awaiting its cleanup; a concurrent connect must supersede it.
    const closing = this.disconnect(selected.id), generation = this.epochs.get(selected.id);
    await closing; this.guard();
    if (generation !== this.epochs.get(selected.id)) throw fail('STALE_ROUTE');
    const controller = new AbortController(), fixed = JSON.stringify(binding), tokenDigest = sha(selected.token), preference = this.getConfig().preferLan === true;
    let connection, material; this.starts.set(selected.id, controller);
    const current = () => !this.closed && generation === this.epochs.get(selected.id) && JSON.stringify(this.binding(selected.id)) === fixed && sha(this.getConfig().nodeConfig(null, selected.id).token || '') === tokenDigest && !controller.signal.aborted;
    try {
      material = materialReceipt();
      const key = readOwnedFile(binding.identityFile, true), known = readOwnedFile(binding.knownHostsFile);
      try { material.put('key', key); } finally { key.fill(0); }
      material.put('known', known);
      for (const name of ['route-proxy.py', 'relay.py']) material.put(name, fs.readFileSync(path.join(__dirname, name)));
      const record = { ...binding, identityFile: path.join(material.dir, 'key'), knownHostsFile: path.join(material.dir, 'known'), proxyDirectory: material.dir };
      connection = await this.connector(record, preference, { remotePort: binding.remotePort, token: selected.token, nodeUrl: logicalOrigin(binding), isCurrent: current, signal: controller.signal });
      if (!current()) throw fail('STALE_ROUTE');
      const lease = { active: true, controller, connection, binding: fixed, tokenDigest, material, generation };
      this.connections.set(selected.id, lease); this.starts.delete(selected.id);
      return { ok: true, nodeId: connection.nodeId, route: connection.route, preferLan: preference };
    } catch (error) {
      if (this.starts.get(selected.id) === controller) this.starts.delete(selected.id);
      controller.abort();
      const cleanup = async () => { if (error.cleanupFailed) await error.retryCleanup(); else if (connection) await connection.close(); material?.remove(); };
      this.cleanup.add(cleanup);
      try { await cleanup(); this.cleanup.delete(cleanup); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Route cleanup incomplete'); }
      throw error;
    }
  }
  client(selected) {
    const binding = this.binding(selected.id); if (!binding) return null;
    const lease = this.connections.get(selected.id);
    const check = () => {
      this.guard();
      if (!lease || !lease.active || this.connections.get(selected.id) !== lease || !lease.connection.isAlive() || lease.controller.signal.aborted || JSON.stringify(this.binding(selected.id)) !== lease.binding || sha(selected.token || '') !== lease.tokenDigest || sha(this.getConfig().nodeConfig(null, selected.id).token || '') !== lease.tokenDigest) {
        if (lease) { lease.active = false; lease.controller.abort(); }
        throw fail('ROUTE_RECONNECT_REQUIRED');
      }
    };
    check();
    const raw = pinnedTlsFetch(lease.connection.socketPath, logicalOrigin(binding), { ca: binding.tls.ca, serverName: binding.tls.serverName, pins: binding.tls.pins.map(p => Buffer.from(p, 'hex')) });
    const fetch = async (url, options = {}) => {
      check(); const signal = options.signal ? AbortSignal.any([options.signal, lease.controller.signal]) : lease.controller.signal;
      const response = await raw(url, { ...options, signal }); check();
      const reader = response.body.getReader();
      response.body = new ReadableStream({ async pull(stream) { try { check(); const next = await reader.read(); check(); next.done ? stream.close() : stream.enqueue(next.value); } catch (error) { await reader.cancel(error).catch(() => {}); stream.error(error); } }, cancel: reason => reader.cancel(reason) });
      return response;
    };
    return new NodeClient({ url: logicalOrigin(binding), token: selected.token, fetch, timeout: 6000 });
  }
  async action(request, selected) {
    this.guard();
    if (request?.action === 'state') return this.state();
    if (request?.action === 'enroll') return this.enroll(request.input);
    if (request?.action === 'connect') return this.connect(selected);
    if (request?.action === 'disconnect') return this.disconnect(selected.id);
    if (request?.action === 'remove') { await this.disconnect(selected.id); this.save({ schema: 1, bindings: this.saved.bindings.filter(b => b.nodeConfigId !== selected.id) }); return this.state(); }
    throw fail('ROUTE_INVALID');
  }
  async close() {
    this.closed = true;
    for (const controller of this.starts.values()) controller.abort();
    const results = await Promise.allSettled([...this.connections.keys()].map(id => this.disconnect(id)));
    await Promise.allSettled([...this.pending]);
    const retries = await Promise.allSettled([...this.cleanup].map(async cleanup => { await cleanup(); this.cleanup.delete(cleanup); }));
    if (this.cleanup.size) throw new AggregateError([...results, ...retries].filter(r => r.status === 'rejected').map(r => r.reason), 'Route cleanup incomplete');
  }
}
module.exports = { NodeRouteManager, normalizeBinding, readOwnedFile };
