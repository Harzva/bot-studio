'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { validBotId } = require('./persistence');

const MAX_BODY = 32 * 1024, MAX_RESPONSE = 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ACTIONS = new Set(['github.profile.read', 'github.repos.list']);
const MESSAGES = Object.freeze({
  BROKER_INVALID: 'Invalid credential broker request.',
  BROKER_DENIED: 'Credential broker request denied.',
  BROKER_CAPACITY: 'Credential broker capacity reached.',
  BROKER_REPLAY: 'Credential broker request already consumed.',
  BROKER_BUSY: 'Credential broker mutation is busy.',
  BROKER_CLOSED: 'Credential broker is closed.',
  BROKER_FAULT: 'Credential broker requires owner recovery.',
  BROKER_CALL_FAILED: 'Credential broker operation failed.',
  BROKER_TIMEOUT: 'Credential broker request timed out.',
  BROKER_ABORTED: 'Credential broker request cancelled.',
  BROKER_UNAVAILABLE: 'Credential broker is unavailable.',
  BROKER_INVALID_RESPONSE: 'Invalid credential broker response.'
});
const failure = code => Object.assign(new Error(MESSAGES[code]), { code });
const fail = (code = 'BROKER_INVALID') => { throw failure(code); };
const digest = value => typeof value === 'string' && HASH.test(value);
const id = prefix => value => typeof value === 'string' && new RegExp(`^${prefix}_[a-f0-9]{32}$`).test(value);
const integer = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const validators = {
  providerId: value => value === 'github',
  label: value => typeof value === 'string' && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value),
  authorizationId: id('aa'), connectionId: id('ac'), deviceId: id('bd'), botId: validBotId,
  code: digest, nonce: digest, epoch: digest, action: value => ACTIONS.has(value),
  grantRevision: integer(1, Number.MAX_SAFE_INTEGER),
  actions: value => Array.isArray(value) && value.length >= 1 && value.length <= 2 && value.every(a => ACTIONS.has(a)) && new Set(value).size === value.length,
  throughId: value => id('ae')(value) || id('be')(value)
};
const ADMIN = Object.freeze({
  status: [[], []], 'connections.list': [[], []],
  'authorization.begin': [['providerId'], ['label']], 'authorization.poll': [['authorizationId'], []],
  'authorization.cancel': [['authorizationId'], []], grant: [['deviceId', 'botId', 'connectionId', 'actions'], []],
  revoke: [['deviceId', 'botId', 'connectionId'], []], 'connection.disconnect': [['connectionId'], []],
  'connection.cleanup': [['connectionId'], []], 'device.pairing': [[], []],
  'device.register': [['deviceId', 'botId'], []], 'device.revoke': [['deviceId'], []],
  activation: [['epoch', 'nonce', 'deviceId', 'botId', 'connectionId', 'action', 'grantRevision'], []],
  audit: [[], []], 'audit.prune': [['throughId'], []]
});

// Read data descriptors only: a caller cannot use getters or toJSON to change
// identity, request shape, or the bytes after validation.
function fields(value, required, optional = [], ignored = []) {
  if (!plain(value)) fail();
  const descriptors = Object.getOwnPropertyDescriptors(value), output = {};
  if (required.some(key => !Object.hasOwn(descriptors, key))) fail();
  for (const key of Reflect.ownKeys(descriptors)) {
    const d = descriptors[key];
    if (typeof key !== 'string' || ![...required, ...optional, ...ignored].includes(key) || !d.enumerable || !Object.hasOwn(d, 'value')) fail();
    if (ignored.includes(key)) continue;
    const item = d.value;
    if (validators[key] && !validators[key](item)) fail();
    if (key === 'signal' && item !== undefined && !(item instanceof AbortSignal)) fail();
    output[key] = Array.isArray(item) ? [...item] : item;
  }
  return output;
}
function paramsFor(action, value = {}) {
  const output = fields(value, [], action === 'github.repos.list' ? ['page', 'perPage'] : []);
  if (Object.hasOwn(output, 'page') && !integer(1, 100)(output.page) ||
      Object.hasOwn(output, 'perPage') && !integer(1, 30)(output.perPage)) fail();
  return output;
}
function safeResult(value, operation, secrets) {
  const once = { pair: 'deviceToken', capability: 'capability', 'device.pairing': 'code' }[operation];
  const sensitive = new Set(['accessToken', 'refreshToken', 'credentialRef', 'token', 'tokenHash', 'deviceCode', 'passphrase', 'rootToken', 'unsealKey']);
  let nodes = 0;
  function visit(item, depth) {
    if (++nodes > 100000 || depth > 32) fail('BROKER_INVALID_RESPONSE');
    if (typeof item === 'string') {
      if (secrets.some(secret => secret && item.includes(secret))) fail('BROKER_INVALID_RESPONSE');
      return;
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
    if (!Array.isArray(item) && !plain(item)) fail('BROKER_INVALID_RESPONSE');
    for (const [key, child] of Object.entries(item)) {
      if (secrets.some(secret => secret && key.includes(secret)) || sensitive.has(key) || ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key) ||
          ['deviceToken', 'capability'].includes(key) && !(depth === 0 && key === once)) fail('BROKER_INVALID_RESPONSE');
      if (depth === 0 && key === once && !digest(child)) fail('BROKER_INVALID_RESPONSE');
      visit(child, depth + 1);
    }
  }
  if (!plain(value)) fail('BROKER_INVALID_RESPONSE');
  visit(value, 0);
  return value;
}

class CredentialBrokerClient {
  #runtime; #runtimeSocket; #adminSocket; #getDeviceToken; #getAdminToken; #timeoutMs;
  constructor(options = {}) {
    const { runtimeAddress, runtimeSocket, adminSocket, getDeviceToken, getAdminToken, timeoutMs = 20000 } = fields(options, ['runtimeAddress'], ['runtimeSocket','adminSocket', 'getDeviceToken', 'getAdminToken', 'timeoutMs']);
    // Reject URL normalization tricks (127.1, integer hosts, encoded hosts),
    // DNS, credentials, non-root paths and all redirect/proxy configuration.
    const match = typeof runtimeAddress === 'string' && /^http:\/\/(127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?\/?$/.exec(runtimeAddress);
    if (!match || match[2] && !integer(1, 65535)(Number(match[2])) || !integer(1, 20000)(timeoutMs) ||
        getDeviceToken !== undefined && typeof getDeviceToken !== 'function' || getAdminToken !== undefined && typeof getAdminToken !== 'function' ||
        adminSocket !== undefined && (typeof adminSocket !== 'string' || !path.isAbsolute(adminSocket) || adminSocket.includes('\0') || Buffer.byteLength(adminSocket) > 100)) fail();
    if(runtimeSocket!==undefined&&(typeof runtimeSocket!=='string'||!path.isAbsolute(runtimeSocket)||runtimeSocket.includes('\0')||Buffer.byteLength(runtimeSocket)>100))fail();
    this.#runtimeSocket=runtimeSocket;this.#runtime = runtimeSocket ? {socketPath:runtimeSocket} : { hostname: match[1] === '[::1]' ? '::1' : match[1], port: match[2] ? Number(match[2]) : 80 };
    this.#adminSocket = adminSocket; this.#getDeviceToken = getDeviceToken; this.#getAdminToken = getAdminToken; this.#timeoutMs = timeoutMs;
    Object.freeze(this);
  }
  async #operation(signal, work) {
    if (signal !== undefined && !(signal instanceof AbortSignal)) fail();
    if (signal?.aborted) fail('BROKER_ABORTED');
    const controller = new AbortController(); let stopped, rejectStop;
    const stop = new Promise((_, reject) => { rejectStop = reject; });
    // check() can reject before Promise.race is entered; always observe stop.
    stop.catch(() => {});
    const deadline = performance.now() + this.#timeoutMs;
    const abort = code => { if (!stopped) { stopped = code; controller.abort(); rejectStop(failure(code)); } };
    const onAbort = () => abort('BROKER_ABORTED');
    const check = () => { if (!stopped && performance.now() >= deadline) abort('BROKER_TIMEOUT'); if (stopped) fail(stopped); };
    const timer = setTimeout(() => abort('BROKER_TIMEOUT'), this.#timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      check();
      const result = await Promise.race([Promise.resolve().then(() => work(controller.signal, check)), stop]);
      check(); return result;
    } catch (error) {
      throw failure(stopped || (Object.hasOwn(MESSAGES, error?.code) ? error.code : 'BROKER_CALL_FAILED'));
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }
  async #credential(callback, check) {
    check();
    if (!callback) fail('BROKER_DENIED');
    let token;
    try { token = await callback(); } catch { fail('BROKER_DENIED'); }
    check(); if (!digest(token)) fail('BROKER_DENIED'); return token;
  }
  async #privateSocket(check, socketPath=this.#adminSocket) {
    check();
    if (!socketPath || typeof process.getuid !== 'function') fail('BROKER_DENIED');
    try {
      const [parent, socket] = await Promise.all([fs.lstat(path.dirname(socketPath)), fs.lstat(socketPath)]);
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700 ||
          !socket.isSocket() || socket.isSymbolicLink() || socket.uid !== process.getuid() || (socket.mode & 0o7777) !== 0o600) fail('BROKER_DENIED');
    } catch { fail('BROKER_DENIED'); }
    check();
  }
  async #request(operation, body, { admin = false, token, capability, signal, check }) {
    if(!admin&&this.#runtimeSocket)await this.#privateSocket(check,this.#runtimeSocket);
    check();
    const raw = JSON.stringify(body);
    if (Buffer.byteLength(raw) > MAX_BODY) fail();
    return new Promise((resolve, reject) => {
      let req, res, settled = false;
      const finish = (error, value) => {
        if (settled) return; settled = true;
        signal.removeEventListener('abort', aborted);
        if (error) { res?.destroy(); req?.destroy(); reject(failure(error)); } else resolve(value);
      };
      const aborted = () => finish('BROKER_ABORTED');
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) { aborted(); return; }
      try {
        req = http.request({ ...(admin ? { socketPath: this.#adminSocket } : this.#runtime), path: `/v1/${operation}`, method: 'POST',
          agent: false, maxHeaderSize: 8192, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), Connection: 'close',
            ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(capability ? { 'X-OpenBot-Capability': capability } : {}) } }, response => {
          res = response;
          if (res.statusCode >= 300 && res.statusCode < 400 || !/^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] || '') ||
              res.headers['content-length'] !== undefined && (!/^\d+$/.test(res.headers['content-length']) || Number(res.headers['content-length']) > MAX_RESPONSE)) {
            finish('BROKER_INVALID_RESPONSE'); return;
          }
          const chunks = []; let size = 0;
          res.on('data', chunk => { if ((size += chunk.length) > MAX_RESPONSE) finish('BROKER_INVALID_RESPONSE'); else chunks.push(chunk); });
          res.once('aborted', () => finish('BROKER_UNAVAILABLE')); res.once('error', () => finish('BROKER_UNAVAILABLE'));
          res.once('end', () => {
            if (settled) return;
            try {
              check();
              const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
              if (res.statusCode !== 200 || value?.ok === false) {
                finish(plain(value) && Object.hasOwn(MESSAGES, value.code) ? value.code : 'BROKER_CALL_FAILED'); return;
              }
              finish(null, safeResult(value, operation, [token, capability]));
            } catch (error) { finish(Object.hasOwn(MESSAGES, error?.code) ? error.code : 'BROKER_INVALID_RESPONSE'); }
          });
        });
        req.once('error', () => finish('BROKER_UNAVAILABLE')); req.end(raw);
      } catch { finish('BROKER_UNAVAILABLE'); }
    });
  }
  pair(input = {}) {
    const { code, signal } = fields(input, ['code'], ['signal']);
    return this.#operation(signal, async (signal, check) => {
      const result = await this.#request('pair', { code }, { signal, check });
      if (result.ok !== true || !id('bd')(result.deviceId) || !digest(result.deviceToken)) fail('BROKER_INVALID_RESPONSE');
      return result;
    });
  }
  admin(operation, input = {}, options = {}) {
    if (typeof operation !== 'string' || !Object.hasOwn(ADMIN, operation)) fail();
    const body = fields(input, ...ADMIN[operation]), { signal } = fields(options, [], ['signal']);
    return this.#operation(signal, async (signal, check) => {
      await this.#privateSocket(check);
      const token = await this.#credential(this.#getAdminToken, check);
      return this.#request(operation, body, { admin: true, token, signal, check });
    });
  }
  forBot(botId) {
    if (!validBotId(botId)) fail();
    const list = async (token, signal, check) => {
      const result = await this.#request('connections.list', { botId }, { token, signal, check });
      if (result.ok !== true || !digest(result.epoch) || !Array.isArray(result.connections) || result.connections.some(c =>
        !plain(c) || !id('ac')(c.id) || !Array.isArray(c.actions) || c.actions.some(a => !ACTIONS.has(a)) || new Set(c.actions).size !== c.actions.length)) fail('BROKER_INVALID_RESPONSE');
      return result;
    };
    return Object.freeze({
      listForBot: (input = {}) => {
        const { signal } = fields(input, [], ['signal'], ['botId', 'runId']);
        return this.#operation(signal, async (signal, check) => list(await this.#credential(this.#getDeviceToken, check), signal, check));
      },
      call: (input = {}) => {
        const { connectionId, action, params, signal } = fields(input, ['connectionId', 'action'], ['params', 'signal'], ['botId', 'runId']);
        const body = { botId, connectionId, action, params: paramsFor(action, params) };
        return this.#operation(signal, async (signal, check) => {
          const token = await this.#credential(this.#getDeviceToken, check), current = await list(token, signal, check);
          if (!current.connections.some(c => c.id === connectionId && c.actions.includes(action))) fail('BROKER_DENIED');
          check();
          const minted = await this.#request('capability', { botId, connectionId, action, epoch: current.epoch, nonce: randomBytes(32).toString('hex') }, { token, signal, check });
          if (minted.ok !== true || minted.epoch !== current.epoch || !digest(minted.capability)) fail('BROKER_INVALID_RESPONSE');
          check();
          return this.#request('call', { ...body, epoch: current.epoch }, { token, capability: minted.capability, signal, check });
        });
      }
    });
  }
}

module.exports = { CredentialBrokerClient };
