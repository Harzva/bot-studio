'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const {randomInt}=require('node:crypto');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { CredentialBrokerClient } = require('./credential-broker-client');

const MESSAGES = Object.freeze({
  BROKER_INVALID: 'Invalid credential broker request.', BROKER_DENIED: 'Credential broker request denied.',
  BROKER_UNAVAILABLE: 'Credential broker is unavailable.', BROKER_FAULT: 'Credential broker requires owner recovery.',
  BROKER_CLOSED: 'Credential broker is closed.', BROKER_ABORTED: 'Credential broker request cancelled.',
  BROKER_TIMEOUT: 'Credential broker request timed out.', BROKER_CAPACITY: 'Credential broker capacity reached.',
  BROKER_BUSY: 'Credential broker mutation is busy.', BROKER_REPLAY: 'Credential broker request already consumed.',
  BROKER_CALL_FAILED: 'Credential broker operation failed.', BROKER_INVALID_RESPONSE: 'Invalid credential broker response.'
});
const failure = code => Object.assign(new Error(MESSAGES[code]), { code });
const fail = (code = 'BROKER_INVALID') => { throw failure(code); };
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
function fields(value, allowed) {
  if (!plain(value)) fail();
  const output = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!allowed.includes(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail();
    output[key] = descriptor.value;
  }
  if (Object.getOwnPropertySymbols(value).length || output.signal !== undefined && !(output.signal instanceof AbortSignal)) fail();
  return output;
}
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function within(promise, ms) {
  let timer;
  try { await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}
const known = error => Object.hasOwn(MESSAGES, error?.code) ? error.code : 'BROKER_UNAVAILABLE';

async function reservePort(signal) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); let finished = false;
    const aborted = () => finish('BROKER_ABORTED');
    const finish = (code, port) => {
      if (finished) return; finished = true; signal.removeEventListener('abort', aborted);
      const done = () => code ? reject(failure(code)) : resolve(port);
      if (server.listening) server.close(done); else done();
    };
    server.once('error', () => finish('BROKER_UNAVAILABLE'));
    server.once('listening', () => { if (finished) { server.close(() => {}); return; } const port = server.address().port; if (signal.aborted) finish('BROKER_ABORTED'); else finish(null, port); });
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) { finish('BROKER_ABORTED'); return; }
    server.listen({ host: '127.0.0.1', port: 0 });
  });
}
async function probe(port, signal, timeoutMs) {
  return new Promise(resolve => {
    let socket, done = false;
    const finish = ok => { if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', aborted); socket?.destroy(); resolve(ok); };
    const aborted = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) { finish(false); return; }
    socket = net.createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false));
  });
}

// This transport is specific to the personal harzva broker. It never reads a
// credential, changes SSH configuration, or claims that the backend is ready.
class HarzvaCredentialTunnel {
  #spawn; #startupMs; #stopMs; #pollMs; #session; #starting; #closed = false; #closing; #generation = 0; #lastPort; #calls = new Set();
  constructor(options = {}) {
    const { spawnImpl = spawn, startupTimeoutMs = 12000, stopTimeoutMs = 1000, pollIntervalMs = 25 } = fields(options,
      ['spawnImpl', 'startupTimeoutMs', 'stopTimeoutMs', 'pollIntervalMs']);
    if (typeof spawnImpl !== 'function' || !Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > 15000 ||
        !Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs < 1 || stopTimeoutMs > 5000 || !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 200) fail();
    this.#spawn = spawnImpl; this.#startupMs = startupTimeoutMs; this.#stopMs = stopTimeoutMs; this.#pollMs = pollIntervalMs;
    // The host can pass this factory directly without rebinding its receiver.
    Object.defineProperty(this, 'clientFactory', { value: this.clientFactory.bind(this), enumerable: false });
    Object.freeze(this);
  }
  #alive(session) { return session?.alive && !session.exited && session.child && Number.isSafeInteger(session.child.pid) && session.child.pid > 0 && session.child.exitCode == null && session.child.signalCode == null; }
  #check(context) {
    if (this.#closed) fail('BROKER_CLOSED');
    if (context.controller.signal.aborted) fail(Object.hasOwn(MESSAGES, context.controller.signal.reason) ? context.controller.signal.reason : 'BROKER_ABORTED');
  }
  #endpoint(session) { return Object.freeze({ runtimeAddress: `http://127.0.0.1:${session.port}`, adminSocket: session.socket }); }
  async #socket(session, capture = false) {
    try {
      const [root, socket] = await Promise.all([fs.lstat(session.directory), fs.lstat(session.socket)]);
      if (!same(root, session.directoryIdentity) || !root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid() || (root.mode & 0o7777) !== 0o700 ||
          !socket.isSocket() || socket.isSymbolicLink() || socket.uid !== process.getuid() || (socket.mode & 0o7777) !== 0o600) return false;
      if (!session.socketIdentity && capture) session.socketIdentity = socket;
      return same(socket, session.socketIdentity);
    } catch { return false; }
  }
  async #runtimeSocket(session,capture=false){
    try{const root=await fs.lstat(session.directory),socket=await fs.lstat(session.runtimeSocket);if(!same(root,session.directoryIdentity)||!root.isDirectory()||root.isSymbolicLink()||root.uid!==process.getuid()||(root.mode&0o7777)!==0o700||!socket.isSocket()||socket.isSymbolicLink()||socket.uid!==process.getuid()||(socket.mode&0o7777)!==0o600)return false;if(!session.runtimeSocketIdentity&&capture)session.runtimeSocketIdentity=socket;return same(socket,session.runtimeSocketIdentity);}catch{return false;}
  }
  #abortCalls(session, code) { for (const call of this.#calls) if (!session || call.session === session) call.controller.abort(code); }
  async #cleanup(session) {
    // Never recursively remove a tunnel directory or unlink a replacement.
    if (!session.directory) return;
    try {
      const root = await fs.lstat(session.directory);
      if (!same(root, session.directoryIdentity) || !root.isDirectory() || root.isSymbolicLink()) return;
      if(session.runtimeSocketIdentity){try{const socket=await fs.lstat(session.runtimeSocket);if(socket.isSocket()&&same(socket,session.runtimeSocketIdentity))await fs.unlink(session.runtimeSocket);}catch(error){if(error.code!=='ENOENT')throw error;}}
      if (session.socketIdentity) {
        try { const socket = await fs.lstat(session.socket); if (socket.isSocket() && same(socket, session.socketIdentity)) await fs.unlink(session.socket); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      try { await fs.rmdir(session.directory); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    } catch (error) { if (error.code !== 'ENOENT') fail('BROKER_UNAVAILABLE'); }
  }
  #dispose(session) {
    if (!session) return Promise.resolve();
    if (session.disposing) return session.disposing;
    session.disposing = (async () => {
      session.alive = false; this.#abortCalls(session, this.#closed ? 'BROKER_CLOSED' : 'BROKER_UNAVAILABLE');
      let busy = false;
      try {
        if (session.child && !session.exited) {
          try { session.child.kill('SIGTERM'); } catch {}
          await within(session.exit, this.#stopMs);
          if (!session.exited) {
            try { session.child.kill('SIGKILL'); } catch {}
            await within(session.exit, this.#stopMs);
          }
          busy = !session.exited;
        }
      } finally { await this.#cleanup(session); if (!busy && this.#session === session) this.#session = undefined; }
      if (busy) fail('BROKER_BUSY');
    })();
    return session.disposing;
  }
  async #start(context) {
    const session = { generation: ++this.#generation, alive: false, exited: false, ready: false };
    let exited;
    session.exit = new Promise(resolve => { exited = resolve; });
    try {
      this.#check(context);
      session.directory = await fs.mkdtemp(path.join(os.tmpdir(),'obct-')); await fs.chmod(session.directory, 0o700);
      session.directoryIdentity = await fs.lstat(session.directory); session.socket = path.join(session.directory, 'a.sock');
      this.#check(context);
      // Logical endpoint identity only: runtime requests use the private Unix socket below.
      session.port = randomInt(1024,65536);session.runtimeSocket=path.join(session.directory,'r.sock');
      const args = ['-F', '/dev/null', '-N', '-T',
        '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'StreamLocalBindMask=0177', '-o', 'StreamLocalBindUnlink=no', '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=2', '-o', 'IdentitiesOnly=yes',
        '-o', 'HostName=100.96.0.3', '-o', 'User=root', '-o', 'IdentityFile=' + path.join(os.homedir(),'.ssh/id_ed25519_cluster') + '',
        '-o', 'UserKnownHostsFile=' + path.join(os.homedir(),'.ssh/known_hosts_tailnet') + '',
        '-L', `${session.runtimeSocket}:10.203.0.1:14719`, '-L', `${session.socket}:/run/openbot-credentials/admin.sock`, 'aliyun-ts'];
      const env = {};
      for (const key of ['PATH', 'LANG', 'SSH_AUTH_SOCK']) if (typeof process.env[key] === 'string') env[key] = process.env[key];
      session.child = this.#spawn('/usr/bin/ssh', args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'], env });
      if (!session.child || typeof session.child.once !== 'function' || typeof session.child.on !== 'function' || typeof session.child.kill !== 'function') fail('BROKER_UNAVAILABLE');
      session.alive = true; this.#session = session;
      const ended = () => { session.exited = true; session.alive = false; exited(); this.#abortCalls(session, 'BROKER_UNAVAILABLE'); };
      session.child.once('exit', ended);
      session.child.on('error', () => {
        session.alive = false; this.#abortCalls(session, 'BROKER_UNAVAILABLE');
        if (!Number.isSafeInteger(session.child.pid)) ended();
      });
      // Classify only a bounded sample and immediately discard it. Raw stderr,
      // configuration paths, and remote messages never reach callers or logs.
      let stderrBytes = 0;
      session.child.stderr?.on('data', chunk => {
        if (stderrBytes >= 8192) return;
        const sample = Buffer.from(chunk).subarray(0, 8192 - stderrBytes); stderrBytes += sample.length;
        if (/Permission denied|Host key verification failed/i.test(sample.toString('utf8'))) session.denied = true;
      });
      session.child.stderr?.on('error', () => {});
      const deadline = performance.now() + this.#startupMs;
      while (true) {
        this.#check(context);
        if (!this.#alive(session)) fail(session.denied ? 'BROKER_DENIED' : 'BROKER_UNAVAILABLE');
        if (performance.now() >= deadline) fail('BROKER_TIMEOUT');
        if (await this.#socket(session, true) && await this.#runtimeSocket(session,true)) {
          this.#check(context);
          if (performance.now() >= deadline) fail('BROKER_TIMEOUT');
          if (this.#alive(session) && await this.#socket(session) && await this.#runtimeSocket(session)) { session.ready = true; return this.#endpoint(session); }
        }
        await delay(Math.min(this.#pollMs, Math.max(1, deadline - performance.now())));
      }
    } catch (error) {
      try { await this.#dispose(session); } catch {}
      throw failure(this.#closed ? 'BROKER_CLOSED' : context.controller.signal.aborted ? Object.hasOwn(MESSAGES, context.controller.signal.reason) ? context.controller.signal.reason : 'BROKER_ABORTED' : known(error));
    }
  }
  async ensure(options = {}) {
    const { signal } = fields(options, ['signal']);
    if (this.#closed) fail('BROKER_CLOSED'); if (signal?.aborted) fail('BROKER_ABORTED');
    const current = this.#session;
    if (!this.#starting && current?.ready && this.#alive(current) && await this.#socket(current)) {
      if (this.#closed) fail('BROKER_CLOSED'); if (signal?.aborted) fail('BROKER_ABORTED');
      if (this.#session === current && this.#alive(current)) return this.#endpoint(current);
    }
    if (!this.#starting) {
      const context = { controller: new AbortController(), waiters: 0, settled: false };
      this.#starting = context;
      context.promise = (async () => { if (this.#session) await this.#dispose(this.#session); this.#check(context); return this.#start(context); })()
        .finally(() => { context.settled = true; if (this.#starting === context) this.#starting = undefined; });
      context.promise.catch(() => {});
    }
    const context = this.#starting; context.waiters++;
    let rejectStop;
    const stop = new Promise((_, reject) => { rejectStop = reject; });
    const aborted = () => rejectStop(failure('BROKER_ABORTED'));
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
    try {
      const endpoint = await Promise.race([context.promise, stop]);
      if (this.#closed) fail('BROKER_CLOSED'); if (signal?.aborted) fail('BROKER_ABORTED'); return endpoint;
    } catch (error) { throw failure(this.#closed ? 'BROKER_CLOSED' : known(error)); }
    finally {
      signal?.removeEventListener('abort', aborted); context.waiters--;
      if (!context.settled && context.waiters === 0 && signal?.aborted) {
        context.controller.abort('BROKER_ABORTED'); await context.promise.catch(() => {});
      }
    }
  }
  async #invoke(options, signal, work) {
    if (this.#closed) fail('BROKER_CLOSED'); if (signal !== undefined && !(signal instanceof AbortSignal)) fail(); if (signal?.aborted) fail('BROKER_ABORTED');
    const call = { controller: new AbortController(), session: null }; this.#calls.add(call);
    let rejectStop;
    const stop = new Promise((_, reject) => { rejectStop = reject; });
    const abort = () => rejectStop(failure(Object.hasOwn(MESSAGES, call.controller.signal.reason) ? call.controller.signal.reason : 'BROKER_ABORTED'));
    const callerAbort = () => call.controller.abort('BROKER_ABORTED');
    call.controller.signal.addEventListener('abort', abort, { once: true }); signal?.addEventListener('abort', callerAbort, { once: true });
    try {
      const result = await Promise.race([(async () => {
        const endpoint = await this.ensure({ signal: call.controller.signal });
        const session = this.#session; call.session = session;
        if (this.#closed) fail('BROKER_CLOSED');
        if (!this.#alive(session) || !session.ready || endpoint.adminSocket !== session.socket || call.controller.signal.aborted) fail('BROKER_UNAVAILABLE');
        if(!await this.#runtimeSocket(session))fail('BROKER_UNAVAILABLE');
        const client = new CredentialBrokerClient({ ...options, ...endpoint, runtimeSocket:session.runtimeSocket });
        const value = await work(client, call.controller.signal);
        if (this.#closed) fail('BROKER_CLOSED');
        if (this.#session !== session || session.generation !== this.#generation || !this.#alive(session) || call.controller.signal.aborted) fail('BROKER_UNAVAILABLE');
        return value;
      })(), stop]);
      return result;
    } catch (error) { throw failure(this.#closed ? 'BROKER_CLOSED' : call.controller.signal.aborted && Object.hasOwn(MESSAGES, call.controller.signal.reason) ? call.controller.signal.reason : known(error)); }
    finally { this.#calls.delete(call); call.controller.signal.removeEventListener('abort', abort); signal?.removeEventListener('abort', callerAbort); }
  }
  clientFactory(options = {}) {
    const config = fields(options, ['runtimeAddress', 'adminSocket', 'getDeviceToken', 'getAdminToken', 'timeoutMs']);
    const validate = new CredentialBrokerClient(config);
    return Object.freeze({
      admin: (operation, input = {}, requestOptions = {}) => {
        const { signal } = fields(requestOptions, ['signal']);
        return this.#invoke(config, signal, (client, signal) => client.admin(operation, input, { signal }));
      },
      pair: (input = {}) => {
        const body = fields(input, ['code', 'signal']);
        return this.#invoke(config, body.signal, (client, signal) => client.pair({ ...body, signal }));
      },
      forBot: botId => {
        validate.forBot(botId);
        return Object.freeze({
          listForBot: (input = {}) => {
            const body = fields(input, ['signal', 'botId', 'runId']);
            return this.#invoke(config, body.signal, (client, signal) => client.forBot(botId).listForBot({ ...body, signal }));
          },
          call: (input = {}) => {
            const body = fields(input, ['connectionId', 'action', 'params', 'signal', 'botId', 'runId']);
            return this.#invoke(config, body.signal, (client, signal) => client.forBot(botId).call({ ...body, signal }));
          }
        });
      }
    });
  }
  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true; this.#abortCalls(null, 'BROKER_CLOSED'); this.#starting?.controller.abort('BROKER_CLOSED');
    this.#closing = (async () => { if (this.#starting) await this.#starting.promise.catch(() => {}); if (this.#session) await this.#dispose(this.#session); })();
    return this.#closing;
  }
}

module.exports = { HarzvaCredentialTunnel };
