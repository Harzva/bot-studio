'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { TextDecoder } = require('node:util');

const fail = (code, message, fields = {}) => Object.assign(new Error(message), { code, ...fields });
const integer = (value, min, max, name) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fail('NATIVE_CONFIG', `Invalid ${name}`);
  return value;
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The upstream stdio diagnostic proxy blocks while awaiting an operation. Use
// its supported shared socket protocol so cancellation can reach active input.
// This transport is not an authorization boundary: the owning host scopes apps,
// windows, approval and source identity before exposing requests to an agent.
class DshMacClient {
  constructor({ helperPath, runtimeDirectory = `/tmp/ob-cua-${process.getuid?.() ?? 'user'}`,
    timeoutMs = 30000, connectTimeoutMs = 5000, cleanupTimeoutMs = 7000,
    axTimeoutMs = 3000, screenshotTimeoutMs = 5000, maxRequestBytes = 1024 * 1024,
    maxResponseBytes = 32 * 1024 * 1024, maxQueue = 64 } = {}) {
    for (const [name, value] of Object.entries({ helperPath, runtimeDirectory })) {
      if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
        throw fail('NATIVE_CONFIG', `${name} must be an absolute trusted path`);
      }
    }
    if (Buffer.byteLength(path.join(runtimeDirectory, 'a'.repeat(64) + '.sock')) >= 104) {
      throw fail('NATIVE_CONFIG', 'Native Unix socket path is too long');
    }
    this.helperPath = helperPath;
    this.runtimeDirectory = runtimeDirectory;
    this.timeoutMs = integer(timeoutMs, 1, 2147483647, 'timeoutMs');
    this.connectTimeoutMs = integer(connectTimeoutMs, 1, 60000, 'connectTimeoutMs');
    this.cleanupTimeoutMs = integer(cleanupTimeoutMs, 1, 60000, 'cleanupTimeoutMs');
    this.axTimeoutMs = integer(axTimeoutMs, 1, 30000, 'axTimeoutMs');
    this.screenshotTimeoutMs = integer(screenshotTimeoutMs, 1, 60000, 'screenshotTimeoutMs');
    this.maxRequestBytes = integer(maxRequestBytes, 1024, 16 * 1024 * 1024, 'maxRequestBytes');
    this.maxResponseBytes = integer(maxResponseBytes, 1024, 64 * 1024 * 1024, 'maxResponseBytes');
    this.maxQueue = integer(maxQueue, 1, 256, 'maxQueue');
    this.queue = [];
    this.active = null;
    this.closed = false;
    this.failure = null;
    this.buffer = Buffer.alloc(0);
    this.diagnosticBytes = 0;
    this.waiters = [];
    this.decoder = new TextDecoder('utf-8', { fatal: true });
  }

  // Trusted host preconnect: no native RPC, permission or application discovery.
  // Ordinary request() retains its original enqueue-time timeout semantics.
  start() {
    if (this.closed || this.failure) return Promise.reject(this.failure || fail('NATIVE_CLOSED', 'Native client is closed'));
    return this._start();
  }

  request(method, params = {}, { signal, timeoutMs = this.timeoutMs } = {}) {
    if (this.closed || this.failure) return Promise.reject(this.failure || fail('NATIVE_CLOSED', 'Native client is closed'));
    if (signal?.aborted) return Promise.reject(fail('NATIVE_CANCELLED', 'Native request cancelled before dispatch', { requestDispatched: false }));
    let data;
    const id = randomUUID();
    try {
      integer(timeoutMs, 1, 2147483647, 'timeoutMs');
      if (typeof method !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method) || !object(params)) {
        throw fail('NATIVE_ARGUMENT', 'Expected native method and parameter object');
      }
      if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
        throw fail('NATIVE_ARGUMENT', 'Invalid AbortSignal');
      }
      data = Buffer.from(JSON.stringify({ id, method, params }) + '\n');
      if (data.length > this.maxRequestBytes) throw fail('NATIVE_REQUEST_LIMIT', 'Native request exceeds byte limit');
      if (this.queue.length + Number(Boolean(this.active)) >= this.maxQueue) throw fail('NATIVE_QUEUE_LIMIT', 'Native request queue is full');
    } catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const entry = { id, data, resolve, reject, signal, sent: false, settled: false, cancellation: null };
      entry.abort = () => this._cancel(entry, fail('NATIVE_CANCELLED', 'Native request cancelled'));
      entry.timer = setTimeout(() => this._cancel(entry, fail('NATIVE_TIMEOUT', 'Native request deadline exceeded')), timeoutMs);
      signal?.addEventListener('abort', entry.abort, { once: true });
      this.queue.push(entry);
      // Catch aborts delivered between the initial check and listener registration.
      if (signal?.aborted) entry.abort();
      this._pump();
    });
  }

  _cancel(entry, reason) {
    if (entry.settled || entry.cancellation) return;
    entry.cancellation = reason;
    if (!entry.sent) {
      this.queue = this.queue.filter(item => item !== entry);
      this._settle(entry, Object.assign(reason, { requestDispatched: false, outcomeUnknown: false }));
      return;
    }
    // Do not release the serial slot or resolve cancellation until native cleanup
    // is acknowledged. A late successful response still cannot become success.
    this.socket?.write(JSON.stringify({ type: 'cancel', id: entry.id }) + '\n', error => {
      if (error) this._break(fail('NATIVE_IO', 'Cannot send native cancellation', { cause: error }));
    });
    entry.cleanupTimer = setTimeout(() => this._break(fail('NATIVE_CLEANUP_TIMEOUT',
      'Native cancellation cleanup was not acknowledged', { outcomeUnknown: true, cleanupConfirmed: false })), this.cleanupTimeoutMs);
  }

  _settle(entry, error, value) {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    clearTimeout(entry.cleanupTimer);
    entry.signal?.removeEventListener('abort', entry.abort);
    error ? entry.reject(error) : entry.resolve(value);
    if (this.active === entry) this.active = null;
    if (!this.active) this.waiters.splice(0).forEach(resolve => resolve());
  }

  async _pump() {
    if (this.pumping || this.active || this.closed || this.failure || !this.queue.length) return;
    this.pumping = true;
    try {
      await this._start();
      if (this.closed || this.failure || this.active) return;
      const entry = this.queue.shift();
      if (!entry) return;
      this.active = entry;
      entry.sent = true;
      this.diagnosticBytes = 0;
      this.socket.write(entry.data, error => {
        if (error) this._break(fail('NATIVE_IO', 'Native request write failed', { cause: error }));
      });
    } catch (error) { this._break(error); }
    finally { this.pumping = false; }
  }

  _start() {
    if (!this.startPromise) this.startPromise = this._launchAndConnect();
    return this.startPromise;
  }

  async _launchAndConnect() {
    const helperPath = await fs.promises.realpath(this.helperPath);
    const before = await fs.promises.stat(helperPath);
    if (!before.isFile() || before.size > 256 * 1024 * 1024) throw fail('NATIVE_HELPER', 'Invalid native helper file');
    await fs.promises.access(helperPath, fs.constants.X_OK);
    const bytes = await fs.promises.readFile(helperPath);
    const after = await fs.promises.stat(helperPath);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw fail('NATIVE_HELPER_CHANGED', 'Native helper changed while reading identity');
    }
    this.runtimeKey = createHash('sha256').update(bytes).digest('hex');
    await fs.promises.mkdir(this.runtimeDirectory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const dir = await fs.promises.lstat(this.runtimeDirectory);
    if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o777) !== 0o700 ||
        (process.getuid && dir.uid !== process.getuid())) throw fail('NATIVE_RUNTIME_DIRECTORY', 'Native runtime directory must be an owned real 0700 directory');
    const ready = await this._launch(helperPath);
    this._validateReady(ready);
    this.serviceIdentity = ready;
    const socketPath = path.join(this.runtimeDirectory, `${this.runtimeKey}.sock`);
    const stat = await fs.promises.lstat(socketPath);
    if (!stat.isSocket() || (stat.mode & 0o777) !== 0o600 || (process.getuid && stat.uid !== process.getuid())) {
      throw fail('NATIVE_SOCKET', 'Native endpoint must be an owned 0600 Unix socket');
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = error => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.handshake = null;
        error ? reject(error) : resolve();
      };
      const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
      this.socket = socket;
      this.socketClosed = new Promise(resolveClose => socket.once('close', resolveClose));
      const timer = setTimeout(() => { done(fail('NATIVE_STARTUP_TIMEOUT', 'Native handshake timed out')); socket.destroy(); }, this.connectTimeoutMs);
      this.handshake = frame => {
        try { this._validateReady(frame, ready); done(); }
        catch (error) { done(error); socket.destroy(); }
      };
      socket.on('connect', () => socket.write(JSON.stringify({ type: 'hello', protocol: 1, runtimeKey: this.runtimeKey,
        config: { maxRequestBytes: this.maxRequestBytes, maxResponseBytes: this.maxResponseBytes,
          axTimeoutMs: this.axTimeoutMs, textEventIntervalMs: 0.25,
          screenshotTimeoutMs: this.screenshotTimeoutMs, timeoutMs: this.timeoutMs, graceMs: this.cleanupTimeoutMs } }) + '\n'));
      socket.on('data', chunk => this._data(chunk));
      socket.on('error', error => { done(error); this._break(fail('NATIVE_IO', 'Native socket failed', { cause: error })); });
      socket.on('end', () => {
        this.peerEnded = true;
        if (this.buffer.length || this.active || !this.closed) this._break(fail('NATIVE_EOF', 'Native connection ended before orderly cleanup'));
        socket.end();
      });
      socket.on('close', () => {
        done(fail('NATIVE_EOF', 'Native connection closed during handshake'));
        if (!this.peerEnded && !this.failure) this._break(fail('NATIVE_EOF', 'Native connection closed without cleanup EOF'));
      });
    });
  }

  _validateReady(frame, expected) {
    if (!object(frame) || frame.type !== 'ready' || frame.protocol !== 1 || frame.runtimeKey !== this.runtimeKey ||
        !Number.isSafeInteger(frame.pid) || frame.pid <= 0 || typeof frame.instanceId !== 'string' || !frame.instanceId ||
        (expected && (frame.pid !== expected.pid || frame.instanceId !== expected.instanceId))) {
      throw fail('NATIVE_PROTOCOL', 'Invalid native helper readiness identity');
    }
  }

  _launch(helperPath) {
    return new Promise((resolve, reject) => {
      // Environment is intentionally narrow: no model credentials, loader hooks,
      // dynamic-library injection, or caller-selected shell command.
      const child = spawn(helperPath, ['--ensure-shared', '--runtime-key', this.runtimeKey,
        '--runtime-directory', this.runtimeDirectory, '--startup-timeout-ms', String(this.connectTimeoutMs)],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' } });
      this.launcher = child;
      let output = Buffer.alloc(0), stderrBytes = 0, launchError;
      const timer = setTimeout(() => { launchError = fail('NATIVE_STARTUP_TIMEOUT', 'Native launcher timed out'); child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), this.cleanupTimeoutMs); }, this.connectTimeoutMs + 500);
      let killTimer;
      child.stdout.on('data', chunk => {
        if (output.length + chunk.length > 16384) { launchError = fail('NATIVE_RESPONSE_LIMIT', 'Native readiness exceeds byte limit'); child.kill('SIGTERM'); return; }
        output = Buffer.concat([output, chunk]);
      });
      child.stderr.on('data', chunk => { stderrBytes += chunk.length;
        if (stderrBytes > 65536) { launchError = fail('NATIVE_RESPONSE_LIMIT', 'Native launcher diagnostics exceed limit'); child.kill('SIGTERM'); } });
      child.once('error', error => { launchError = fail('NATIVE_STARTUP', 'Cannot start native helper', { cause: error }); });
      child.once('close', code => {
        clearTimeout(timer); clearTimeout(killTimer); this.launcher = null;
        if (launchError) return reject(launchError);
        if (code !== 0) return reject(fail('NATIVE_STARTUP', `Native launcher exited with code ${code}`));
        try { resolve(JSON.parse(this.decoder.decode(output).trim())); }
        catch (cause) { reject(fail('NATIVE_PROTOCOL', 'Malformed native readiness', { cause })); }
      });
    });
  }

  _data(chunk) {
    if (this.failure) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length) {
      const newline = this.buffer.indexOf(10);
      if (newline < 0) {
        if (this.buffer.length >= this.maxResponseBytes) this._break(fail('NATIVE_RESPONSE_LIMIT', 'Native response exceeds byte limit'));
        return;
      }
      if (newline + 1 > this.maxResponseBytes) { this._break(fail('NATIVE_RESPONSE_LIMIT', 'Native response exceeds byte limit')); return; }
      const data = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      let frame;
      try { frame = JSON.parse(this.decoder.decode(data)); }
      catch (cause) { this._break(fail('NATIVE_PROTOCOL', 'Malformed native JSONL response', { cause })); return; }
      if (this.handshake) { this.handshake(frame); continue; }
      if (object(frame) && frame.type === 'diagnostic') {
        // Native screenshot diagnostics may trail the result. Retain no UI data;
        // bound the complete diagnostic stream separately from image responses.
        this.diagnosticBytes += data.length;
        if (this.diagnosticBytes > 16384) { this._break(fail('NATIVE_RESPONSE_LIMIT', 'Native diagnostic stream exceeds byte limit')); return; }
        continue;
      }
      const entry = this.active;
      if (!entry || !object(frame) || frame.id !== entry.id ||
          Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error') ||
          (Object.hasOwn(frame, 'error') && (!object(frame.error) || typeof frame.error.code !== 'string' || typeof frame.error.message !== 'string'))) {
        this._break(fail('NATIVE_PROTOCOL', 'Unexpected native response identity or envelope')); return;
      }
      if (entry.cancellation) this._settle(entry, Object.assign(entry.cancellation,
        { requestDispatched: true, outcomeUnknown: true, cleanupConfirmed: true }));
      else if (frame.error) this._settle(entry, fail(frame.error.code, frame.error.message,
        { requestDispatched: true, ...frame.error }));
      else this._settle(entry, null, frame.result);
      // Defer the next write until all frames in this chunk have been parsed.
      queueMicrotask(() => this._pump());
    }
  }

  _break(error) {
    if (this.failure) return;
    this.failure = error;
    if (this.active) this._settle(this.active, Object.assign(error,
      { requestDispatched: true, outcomeUnknown: true, cleanupConfirmed: false }));
    for (const entry of this.queue.splice(0)) this._settle(entry, fail(error.code || 'NATIVE_IO', error.message,
      { requestDispatched: false, outcomeUnknown: false }));
    this.socket?.destroy();
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const entry of this.queue.splice(0)) this._settle(entry,
      fail('NATIVE_CLOSED', 'Native client closed before dispatch', { requestDispatched: false, outcomeUnknown: false }));
    this.closePromise = (async () => {
      if (this.startPromise) await this.startPromise.catch(() => {});
      if (this.active) {
        const drained = new Promise(resolve => this.waiters.push(resolve));
        this._cancel(this.active, fail('NATIVE_CLOSED', 'Native client closing'));
        await drained;
      }
      if (this.socket && !this.socket.destroyed) {
        this.socket.end(); // EOF tells the service to cancel/join connection cleanup.
        let timer;
        const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
          this.socket.destroy(); reject(fail('NATIVE_CLEANUP_TIMEOUT', 'Native connection cleanup EOF was not acknowledged', { cleanupConfirmed: false }));
        }, this.cleanupTimeoutMs); });
        try { await Promise.race([this.socketClosed, deadline]); } finally { clearTimeout(timer); }
      }
      if (this.failure) throw this.failure;
    })();
    return this.closePromise;
  }
}

module.exports = { DshMacClient };
