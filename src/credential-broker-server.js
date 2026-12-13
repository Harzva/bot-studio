'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { timingSafeEqual } = require('node:crypto');
const { validBotId } = require('./persistence');

const HASH = /^[a-f0-9]{64}$/;
const ACTIONS = new Set(['github.profile.read', 'github.repos.list']);
const MAX_BODY = 32 * 1024, MAX_RESPONSE = 1024 * 1024, DEADLINE = 20000, CAPACITY = 4;
const ERRORS = Object.freeze({
  BROKER_INVALID: [400, 'Invalid credential broker request.'],
  BROKER_DENIED: [403, 'Credential broker request denied.'],
  BROKER_CAPACITY: [429, 'Credential broker capacity reached.'],
  BROKER_REPLAY: [409, 'Credential broker request already consumed.'],
  BROKER_BUSY: [409, 'Credential broker mutation is busy.'],
  BROKER_CLOSED: [503, 'Credential broker is closed.'],
  BROKER_FAULT: [503, 'Credential broker requires owner recovery.'],
  BROKER_UNAVAILABLE: [503, 'Credential backend is unavailable.'],
  BROKER_CALL_FAILED: [502, 'Credential broker operation failed.'],
  BROKER_TIMEOUT: [504, 'Credential broker request timed out.']
});
const fail = (code = 'BROKER_INVALID') => { throw Object.assign(new Error(ERRORS[code][1]), { code }); };
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const text = value => typeof value === 'string';
const id = prefix => value => text(value) && new RegExp(`^${prefix}_[a-f0-9]{32}$`).test(value);
const digest = value => text(value) && HASH.test(value);
const action = value => ACTIONS.has(value);
const integer = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const validators = {
  providerId: value => value === 'github', label: value => text(value) && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value),
  authorizationId: id('aa'), connectionId: id('ac'), deviceId: id('bd'), botId: validBotId,
  code: digest, nonce: digest, epoch: digest, action, grantRevision: integer(1, Number.MAX_SAFE_INTEGER),
  actions: value => Array.isArray(value) && value.length >= 1 && value.length <= 2 && value.every(action) && new Set(value).size === value.length,
  throughId: value => id('ae')(value) || id('be')(value),
  params: plain
};
function route(method, required = [], optional = []) { return Object.freeze({ method, required, optional }); }
const ADMIN = Object.freeze({
  status: route('status'), 'connections.list': route('listConnections'),
  'authorization.begin': route('beginAuthorization', ['providerId'], ['label']),
  'authorization.poll': route('pollAuthorization', ['authorizationId']),
  'authorization.cancel': route('cancelAuthorization', ['authorizationId']),
  grant: route('grant', ['deviceId', 'botId', 'connectionId', 'actions']),
  revoke: route('revokeGrant', ['deviceId', 'botId', 'connectionId']),
  'connection.disconnect': route('disconnect', ['connectionId']), 'connection.cleanup': route('cleanupConnection', ['connectionId']),
  'device.pairing': route('issuePairing'), 'device.register': route('registerBot', ['deviceId', 'botId']),
  'device.revoke': route('revokeDevice', ['deviceId']),
  activation: route('activation', ['epoch', 'nonce', 'deviceId', 'botId', 'connectionId', 'action', 'grantRevision']),
  audit: route('audit'), 'audit.prune': route('pruneAudit', ['throughId'])
});
const RUNTIME = Object.freeze({
  pair: route('pair', ['code']), 'connections.list': route('listForBot', ['botId']),
  capability: route('mintCapability', ['botId', 'connectionId', 'action', 'epoch', 'nonce']),
  call: route('call', ['botId', 'connectionId', 'action', 'epoch'], ['params'])
});
function bodyFields(body, spec) {
  if (!plain(body) || spec.required.some(key => !Object.hasOwn(body, key)) ||
      Object.keys(body).some(key => ![...spec.required, ...spec.optional].includes(key) || !validators[key](body[key]))) fail();
  if (Object.hasOwn(body, 'params')) {
    const keys = body.action === 'github.repos.list' ? ['page', 'perPage'] : [];
    if (Object.keys(body.params).some(key => !keys.includes(key)) ||
        Object.hasOwn(body.params, 'page') && !integer(1, 100)(body.params.page) ||
        Object.hasOwn(body.params, 'perPage') && !integer(1, 30)(body.params.perPage)) fail();
  }
  return body;
}
function parseBody(raw) {
  try {
    const input = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    const result = JSON.parse(input);
    // JSON.parse accepts duplicate keys. Reject them (including escaped names)
    // and prototype keys before any identity-bearing field reaches authority.
    const tokens = input.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/g) || [], stack = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === '{') stack.push(new Set());
      else if (token === '[') stack.push(null);
      else if (token === '}' || token === ']') stack.pop();
      else if (token.startsWith('"') && tokens[i + 1] === ':') {
        const key = JSON.parse(token), keys = stack[stack.length - 1];
        if (!keys || keys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) fail();
        keys.add(key);
      }
    }
    return result;
  } catch { fail(); }
}
function readBody(req, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const cleanup = () => { req.removeListener('data', data); req.removeListener('end', end); req.removeListener('error', error); signal.removeEventListener('abort', aborted); };
    const error = () => { cleanup(); reject(Object.assign(new Error(ERRORS.BROKER_INVALID[1]), { code: 'BROKER_INVALID' })); };
    const aborted = () => { cleanup(); req.resume(); reject(Object.assign(new Error(ERRORS.BROKER_CLOSED[1]), { code: 'BROKER_CLOSED' })); };
    const data = chunk => {
      if ((size += chunk.length) > MAX_BODY) { error(); req.resume(); }
      else chunks.push(chunk);
    };
    const end = () => { cleanup(); try { resolve(parseBody(Buffer.concat(chunks, size))); } catch (e) { reject(e); } };
    req.on('data', data); req.once('end', end); req.once('error', error); signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });
}
function responseJSON(result, operation, secrets) {
  let nodes = 0, bytes = 0;
  const sensitive = new Set(['accessToken', 'refreshToken', 'credentialRef', 'token', 'tokenHash', 'deviceCode', 'passphrase', 'rootToken', 'unsealKey']);
  const once = { pair: 'deviceToken', capability: 'capability', 'device.pairing': 'code' }[operation];
  function visit(value, depth) {
    if (++nodes > 100000 || depth > 32) fail('BROKER_CALL_FAILED');
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'number') { if (!Number.isFinite(value)) fail('BROKER_CALL_FAILED'); return; }
    if (text(value)) {
      if ((bytes += Buffer.byteLength(value)) > MAX_RESPONSE || secrets.some(secret => secret && value.includes(secret))) fail('BROKER_CALL_FAILED');
      return;
    }
    if (!Array.isArray(value) && !plain(value)) fail('BROKER_CALL_FAILED');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (Array.isArray(value) && key === 'length') continue;
      const descriptor = descriptors[key];
      if (!text(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || sensitive.has(key) ||
          ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key) ||
          ['deviceToken', 'capability'].includes(key) && !(depth === 0 && key === once)) fail('BROKER_CALL_FAILED');
      if ((bytes += Buffer.byteLength(key)) > MAX_RESPONSE) fail('BROKER_CALL_FAILED');
      if (depth === 0 && key === once && !digest(descriptor.value)) fail('BROKER_CALL_FAILED');
      visit(descriptor.value, depth + 1);
    }
  }
  visit(result, 0);
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output) > MAX_RESPONSE) fail('BROKER_CALL_FAILED');
  return output;
}
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
async function missing(file) { try { await fs.lstat(file); return false; } catch (e) { if (e.code === 'ENOENT') return true; throw e; } }
async function unlinkOwned(file, identity) {
  if (!identity) return;
  try { const current = await fs.lstat(file); if (current.isSocket() && same(current, identity)) await fs.unlink(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function bounded(promise, ms, code) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => { try { fail(code); } catch (e) { reject(e); } }, ms); })]); }
  finally { clearTimeout(timer); }
}

async function openCredentialBrokerServer({ authority, adminToken, adminSocket, runtimeHost = '127.0.0.1', runtimePort = 0, maxConcurrent = CAPACITY } = {}) {
  const required = new Set([...Object.values(ADMIN), ...Object.values(RUNTIME)].map(spec => spec.method).concat('close'));
  if (!authority || [...required].some(method => typeof authority[method] !== 'function') || !digest(adminToken) ||
      !text(adminSocket) || !path.isAbsolute(adminSocket) || Buffer.byteLength(adminSocket) > 100 || adminSocket.includes('\0') ||
      !['127.0.0.1', '::1', '10.203.0.1'].includes(runtimeHost) || !integer(0, 65535)(runtimePort) || !integer(1, CAPACITY)(maxConcurrent) || typeof process.getuid !== 'function') fail();
  let parent;
  try {
    parent = await fs.lstat(path.dirname(adminSocket));
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700 || !await missing(adminSocket)) fail();
  } catch { fail(); }
  let closing = false, closePromise, socketIdentity, bindDir, bindPath;
  const sockets = new Set(), answered = new WeakSet(), operations = new Set(), controllers = new Set(), servers = [];
  function send(res, status, output) {
    if (res.destroyed || res.writableEnded) return;
    if (res.socket) answered.add(res.socket);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(output),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
    res.end(output);
  }
  function reject(res, error) {
    const code = Object.hasOwn(ERRORS, error?.code) ? error.code : 'BROKER_CALL_FAILED', [status, message] = ERRORS[code];
    send(res, status, JSON.stringify({ ok: false, code, message }));
  }
  function headers(req, admin) {
    if (req.method !== 'POST' || req.rawHeaders.length > 48 || typeof req.url !== 'string' || !/^\/v1\/[a-z]+(?:\.[a-z]+)*$/.test(req.url) ||
        req.headers.origin !== undefined || req.headers['content-encoding'] !== undefined ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) fail();
    const seen = new Set();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      if (seen.has(name)) fail(); seen.add(name);
    }
    const length = req.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) fail();
    const operation = req.url.slice(4), routes = admin ? ADMIN : RUNTIME;
    if (!Object.hasOwn(routes, operation)) fail('BROKER_DENIED');
    const auth = req.headers.authorization, capability = req.headers['x-openbot-capability'];
    if (admin) {
      if (!text(auth) || !/^Bearer [a-f0-9]{64}$/.test(auth) || capability !== undefined ||
          !timingSafeEqual(Buffer.from(auth.slice(7), 'hex'), Buffer.from(adminToken, 'hex'))) fail('BROKER_DENIED');
    } else {
      if (operation === 'pair') { if (auth !== undefined) fail('BROKER_DENIED'); }
      else if (!text(auth) || !/^Bearer [a-f0-9]{64}$/.test(auth) || timingSafeEqual(Buffer.from(auth.slice(7), 'hex'), Buffer.from(adminToken, 'hex'))) fail('BROKER_DENIED');
      if (operation === 'call' ? !digest(capability) : capability !== undefined) fail('BROKER_DENIED');
    }
    return { operation, spec: routes[operation], token: auth?.slice(7), capability };
  }
  async function handle(req, res, admin) {
    const controller = new AbortController(); let timer, rejectStop, ownOperation;
    const onDisconnect = () => { if (!res.writableEnded) controller.abort(); };
    const stop = new Promise((_, rejectPromise) => { rejectStop = rejectPromise; });
    const aborted = () => rejectStop(Object.assign(new Error(ERRORS.BROKER_CLOSED[1]), { code: 'BROKER_CLOSED' }));
    try {
      if (closing) fail('BROKER_CLOSED');
      const selected = headers(req, admin);
      if (controllers.size >= maxConcurrent) fail('BROKER_CAPACITY');
      controllers.add(controller); controller.signal.addEventListener('abort', aborted, { once: true });
      req.once('aborted', onDisconnect); res.once('close', onDisconnect);
      timer = setTimeout(() => {
        rejectStop(Object.assign(new Error(ERRORS.BROKER_TIMEOUT[1]), { code: 'BROKER_TIMEOUT' })); controller.abort();
      }, DEADLINE);
      const body = bodyFields(await Promise.race([readBody(req, controller.signal), stop]), selected.spec);
      if (controller.signal.aborted || closing) fail('BROKER_CLOSED');
      const args = { ...body, ...(!admin && selected.operation !== 'pair' ? { deviceToken: selected.token } : {}),
        ...(!admin && selected.operation === 'call' ? { capability: selected.capability, signal: controller.signal } : {}) };
      // Track the actual operation beyond an HTTP deadline; its slot and owner
      // lock cannot be released merely because the response was abandoned.
      const operation = Promise.resolve().then(() => authority[selected.spec.method](args));
      ownOperation = operation;
      operations.add(operation);
      operation.finally(() => { operations.delete(operation); controllers.delete(controller); }).catch(() => {});
      const result = await Promise.race([operation, stop]);
      if (controller.signal.aborted || closing) fail('BROKER_CLOSED');
      send(res, 200, responseJSON(result, selected.operation, [adminToken, selected.token, selected.capability]));
    } catch (error) { reject(res, error); }
    finally {
      clearTimeout(timer); req.removeListener('aborted', onDisconnect); res.removeListener('close', onDisconnect);
      controller.signal.removeEventListener('abort', aborted);
      // Body/validation failures never created an authority operation.
      if (!ownOperation) controllers.delete(controller);
      req.resume();
    }
  }
  function create(admin) {
    const server = http.createServer({ maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, (req, res) => { handle(req, res, admin).catch(() => { res.destroy(); }); });
    server.headersTimeout = 5000; server.requestTimeout = DEADLINE; server.keepAliveTimeout = 1000; server.timeout = DEADLINE + 1000;
    // Keep all parsed headers: truncation could hide Origin or authentication.
    // maxHeaderSize and the explicit raw-header count above bound the input.
    server.maxHeadersCount = 0; server.maxRequestsPerSocket = 32; server.maxConnections = 16;
    server.on('timeout', socket => socket.destroy());
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.on('clientError', (error, socket) => {
      if (socket.destroyed || !socket.writable) return;
      if (answered.has(socket)) { socket.destroy(); return; }
      answered.add(socket);
      const code = error?.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 'BROKER_TIMEOUT' : 'BROKER_INVALID';
      const [status, message] = ERRORS[code], output = JSON.stringify({ ok: false, code, message });
      socket.setTimeout(1000, () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} Request Rejected\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: ${Buffer.byteLength(output)}\r\n\r\n${output}`);
    });
    server.on('error', () => {}); servers.push(server); return server;
  }
  async function listen(server, options) {
    await new Promise((resolve, rejectPromise) => {
      const error = () => { server.removeListener('listening', listening); rejectPromise(Object.assign(new Error(ERRORS.BROKER_INVALID[1]), { code: 'BROKER_INVALID' })); };
      const listening = () => { server.removeListener('error', error); resolve(); };
      server.once('error', error); server.once('listening', listening); server.listen(options);
    });
  }
  async function stopListeners() {
    const closed = servers.map(server => new Promise(resolve => { if (!server.listening) resolve(); else server.close(resolve); }));
    for (const controller of controllers) controller.abort();
    for (const socket of sockets) socket.destroy();
    await bounded(Promise.all(closed), DEADLINE, 'BROKER_BUSY');
    await unlinkOwned(adminSocket, socketIdentity);
    if (bindPath) await unlinkOwned(bindPath, socketIdentity);
    if (bindDir) { try { await fs.rmdir(bindDir); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; } }
  }
  try {
    // Publishing a hard link is atomic and cannot replace an existing path.
    // libuv auto-unlinks its bind name on close, so never bind the public name.
    bindDir = await fs.mkdtemp(path.join(path.dirname(adminSocket), '.cb-'));
    await fs.chmod(bindDir, 0o700); bindPath = path.join(bindDir, 's');
    if (Buffer.byteLength(bindPath) > 100) fail();
    const admin = create(true); await listen(admin, bindPath);
    socketIdentity = await fs.lstat(bindPath);
    await fs.chmod(bindPath, 0o600);
    const currentParent = await fs.lstat(path.dirname(adminSocket));
    if (!same(parent, currentParent) || currentParent.uid !== process.getuid() || (currentParent.mode & 0o7777) !== 0o700) fail();
    await fs.link(bindPath, adminSocket);
    await fs.unlink(bindPath); await fs.rmdir(bindDir);
    const runtime = create(false); await listen(runtime, { host: runtimeHost, port: runtimePort, ipv6Only: runtimeHost === '::1' });
    const port = runtime.address().port;
    const address = `http://${runtimeHost === '::1' ? `[${runtimeHost}]` : runtimeHost}:${port}`;
    return Object.freeze({ address, adminSocket, close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        await stopListeners();
        await bounded(Promise.allSettled([...operations]), DEADLINE, 'BROKER_BUSY');
        await bounded(Promise.resolve().then(() => authority.close()), DEADLINE, 'BROKER_BUSY');
      })().catch(() => { closePromise = undefined; fail('BROKER_BUSY'); });
      return closePromise;
    } });
  } catch {
    closing = true;
    try { await stopListeners(); } catch {}
    fail();
  }
}

module.exports = { openCredentialBrokerServer };
