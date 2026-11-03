'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { ChatGPTPlanStore } = require('./chatgpt-plan-store');
const { CredentialBrokerClient } = require('./credential-broker-client');
const { validBotId } = require('./persistence');

const HASH = /^[a-f0-9]{64}$/;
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
const digest = value => typeof value === 'string' && HASH.test(value);
const deviceId = value => typeof value === 'string' && /^bd_[a-f0-9]{32}$/.test(value);
function fields(value, required = [], optional = [], ignored = []) {
  if (!plain(value)) fail();
  const descriptors = Object.getOwnPropertyDescriptors(value), output = {};
  if (required.some(key => !Object.hasOwn(descriptors, key))) fail();
  for (const key of Reflect.ownKeys(descriptors)) {
    const d = descriptors[key];
    if (typeof key !== 'string' || ![...required, ...optional, ...ignored].includes(key) || !d.enumerable || !Object.hasOwn(d, 'value')) fail();
    if (!ignored.includes(key)) output[key] = d.value;
  }
  if (output.signal !== undefined && !(output.signal instanceof AbortSignal)) fail();
  return output;
}
function privateSocket(socket) {
  if (typeof socket !== 'string' || !path.isAbsolute(socket) || socket.includes('\0') || Buffer.byteLength(socket) > 100 || typeof process.getuid !== 'function') fail();
  try {
    const parent = fs.lstatSync(path.dirname(socket)), stat = fs.lstatSync(socket);
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700 ||
        !stat.isSocket() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600) fail();
  } catch { fail(); }
}
function validState(state) {
  try {
    const paired = state?.phase === 'paired';
    fields(state, ['version', 'phase', 'endpoint', 'adminToken', ...(paired ? ['deviceId', 'deviceToken'] : [])]);
    fields(state.endpoint, ['runtimeAddress', 'adminSocket']);
    if (state.version !== 1 || !['configured', 'paired'].includes(state.phase) || !digest(state.adminToken) ||
        paired && (!deviceId(state.deviceId) || !digest(state.deviceToken))) return false;
    // Validate persisted transport configuration without opening a connection or
    // requiring the SSH forward to be running while the host starts.
    new CredentialBrokerClient(state.endpoint);
    return true;
  } catch { return false; }
}

class CredentialBrokerHost {
  #directory; #safeStorage; #getBot; #assertOpen; #clientFactory;
  #store; #state = null; #identity = null; #opening; #client;
  #closed = false; #fault = false; #setup = false; #requests = new Set();
  constructor({ directory, safeStorage, getBot, assertOpen = () => {}, clientFactory = options => new CredentialBrokerClient(options) } = {}) {
    if (!path.isAbsolute(directory || '') || !safeStorage || typeof getBot !== 'function' || typeof assertOpen !== 'function' || typeof clientFactory !== 'function') fail();
    this.#directory = directory; this.#safeStorage = safeStorage; this.#getBot = getBot; this.#assertOpen = assertOpen; this.#clientFactory = clientFactory;
    Object.freeze(this);
  }
  #encryption() {
    const storage = this.#safeStorage;
    if (!['isEncryptionAvailable', 'encryptString', 'decryptString'].every(key => typeof storage[key] === 'function') ||
        !storage.isEncryptionAvailable() || typeof storage.getSelectedStorageBackend === 'function' && storage.getSelectedStorageBackend() === 'basic_text') fail('BROKER_FAULT');
  }
  #faultStore() {
    this.#fault = true; this.#client = undefined;
    for (const controller of this.#requests) controller.abort('BROKER_FAULT');
    if (this.#store) this.#store.close().catch(() => {});
    fail('BROKER_FAULT');
  }
  #guard() {
    if (this.#closed) fail('BROKER_CLOSED');
    let allowed;
    try { allowed = this.#assertOpen(); } catch { fail('BROKER_CLOSED'); }
    if (allowed === false || allowed && typeof allowed.then === 'function') fail('BROKER_CLOSED');
    if (this.#fault) fail('BROKER_FAULT');
    if (this.#state) {
      try {
        this.#encryption();
        const raw = this.#store.readRaw();
        if (!raw || raw.identity !== this.#identity) this.#faultStore();
      } catch { this.#faultStore(); }
    }
  }
  #readState() {
    const before = this.#store.readRaw(), state = this.#store.read(), after = this.#store.readRaw();
    if ((before?.identity || null) !== (after?.identity || null)) this.#faultStore();
    return { state, identity: after?.identity || null };
  }
  async #load(create = false) {
    this.#guard();
    if (this.#opening) { await this.#opening; this.#guard(); return !!this.#state; }
    if (this.#store) return !!this.#state;
    let exists = false;
    try { fs.lstatSync(this.#directory); exists = true; }
    catch (error) { if (error.code !== 'ENOENT') this.#faultStore(); }
    if (!exists && !create) return false;
    if (exists) {
      try { if (!fs.lstatSync(path.join(this.#directory, 'accounts.enc')).isFile()) this.#faultStore(); }
      catch { this.#faultStore(); }
    }
    try { this.#encryption(); } catch { this.#faultStore(); }
    this.#store = new ChatGPTPlanStore({ directory: this.#directory,
      encrypt: text => { this.#encryption(); return this.#safeStorage.encryptString(text); },
      decrypt: bytes => { this.#encryption(); return this.#safeStorage.decryptString(bytes); } });
    this.#opening = (async () => {
      await this.#store.open();
      this.#guard();
      const loaded = this.#readState(), value = loaded.state;
      if (exists && (!value || !loaded.identity) || value && !validState(value)) this.#faultStore();
      this.#state = value; this.#identity = loaded.identity;
      this.#guard();
    })();
    try { await this.#opening; return !!this.#state; }
    catch { if (this.#closed) fail('BROKER_CLOSED'); this.#faultStore(); }
    finally { this.#opening = undefined; }
  }
  #write(state) {
    this.#guard();
    try {
      this.#store.write(state);
      const loaded = this.#readState();
      if (!loaded.identity || JSON.stringify(loaded.state) !== JSON.stringify(state)) this.#faultStore();
      this.#state = state; this.#identity = loaded.identity;
    } catch { this.#faultStore(); }
    this.#guard();
  }
  #bot(botId) {
    if (!validBotId(botId)) fail();
    let bot;
    try { bot = this.#getBot(botId); } catch { fail('BROKER_DENIED'); }
    if (!plain(bot) || bot.id !== botId || typeof bot.then === 'function') fail('BROKER_DENIED');
    return botId;
  }
  #current(paired = false) {
    this.#guard();
    if (!this.#state || paired && (this.#state.phase !== 'paired' || this.#setup)) fail('BROKER_UNAVAILABLE');
    return this.#state;
  }
  #getClient() {
    const state = this.#current();
    if (!this.#client) {
      this.#client = this.#clientFactory({ ...state.endpoint,
        getAdminToken: () => this.#current().adminToken,
        getDeviceToken: () => this.#current(true).deviceToken });
      if (!this.#client || !['admin', 'pair', 'forBot'].every(key => typeof this.#client[key] === 'function')) fail('BROKER_FAULT');
    }
    return this.#client;
  }
  #public(value) {
    const secrets = [this.#state?.adminToken, this.#state?.deviceToken].filter(Boolean);
    const hidden = new Set(['adminToken', 'deviceToken', 'capability', 'accessToken', 'refreshToken', 'token', 'tokenHash', 'credentialRef',
      'deviceCode', 'code', 'passphrase', 'rootToken', 'unsealKey', 'endpoint', 'runtimeAddress', 'adminSocket', 'directory', 'file', 'path', 'epoch', 'nonce']);
    let nodes = 0;
    function visit(item, depth) {
      if (++nodes > 100000 || depth > 32) fail('BROKER_INVALID_RESPONSE');
      if (typeof item === 'string') {
        if (secrets.some(secret => item.includes(secret))) fail('BROKER_INVALID_RESPONSE');
        return item;
      }
      if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return item;
      if (!Array.isArray(item) && !plain(item)) fail('BROKER_INVALID_RESPONSE');
      const output = Array.isArray(item) ? [] : {};
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
        if (Array.isArray(item) && key === 'length') continue;
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key) ||
            secrets.some(secret => key.includes(secret))) fail('BROKER_INVALID_RESPONSE');
        if (!hidden.has(key)) output[key] = visit(descriptor.value, depth + 1);
      }
      return output;
    }
    const output = visit(value, 0);
    if (Buffer.byteLength(JSON.stringify(output)) > 1024 * 1024) fail('BROKER_INVALID_RESPONSE');
    return output;
  }
  #summary(status, error) {
    const paired = !this.#closed && !this.#fault && !this.#setup && this.#state?.phase === 'paired';
    return { ok: !error, configured: !!this.#state, paired: !!paired, ready: !!paired && status?.ready === true,
      metadataReady: !!paired && status?.metadataReady === true,
      fault: this.#fault, phase: this.#closed ? 'closed' : this.#fault ? 'fault' : this.#state?.phase || 'unconfigured',
      ...(this.#state?.deviceId ? { deviceId: this.#state.deviceId } : {}),
      connections: Array.isArray(status?.connections) ? status.connections : [], grants: Array.isArray(status?.grants) ? status.grants : [],
      devices: Array.isArray(status?.devices) ? status.devices : [], suspended: status?.suspended === true,
      ...(status?.backend !== undefined ? { backend: status.backend } : {}), ...(error ? { error } : {}) };
  }
  async #tracked(signal, work) {
    this.#guard();
    if (signal !== undefined && !(signal instanceof AbortSignal)) fail();
    if (signal?.aborted) fail('BROKER_ABORTED');
    const controller = new AbortController(); this.#requests.add(controller);
    let rejectStop;
    const stopped = new Promise((_, reject) => { rejectStop = reject; });
    const abort = () => rejectStop(failure(Object.hasOwn(MESSAGES, controller.signal.reason) ? controller.signal.reason : 'BROKER_ABORTED'));
    const callerAbort = () => controller.abort('BROKER_ABORTED');
    controller.signal.addEventListener('abort', abort, { once: true }); signal?.addEventListener('abort', callerAbort, { once: true });
    try {
      const result = await Promise.race([Promise.resolve().then(() => { this.#guard(); return work(controller.signal); }), stopped]);
      this.#guard();
      if (controller.signal.aborted) fail(Object.hasOwn(MESSAGES, controller.signal.reason) ? controller.signal.reason : 'BROKER_ABORTED');
      return result;
    } catch (error) {
      throw failure(this.#closed ? 'BROKER_CLOSED' : this.#fault ? 'BROKER_FAULT' : Object.hasOwn(MESSAGES, error?.code) ? error.code : 'BROKER_CALL_FAILED');
    } finally {
      this.#requests.delete(controller); controller.signal.removeEventListener('abort', abort); signal?.removeEventListener('abort', callerAbort);
    }
  }
  async configure(input = {}) {
    const config = fields(input, ['runtimeAddress', 'adminSocket', 'adminToken']);
    if (!digest(config.adminToken)) fail();
    new CredentialBrokerClient({ runtimeAddress: config.runtimeAddress, adminSocket: config.adminSocket });
    privateSocket(config.adminSocket);
    this.#guard(); if (this.#setup) fail('BROKER_BUSY'); this.#setup = true;
    for (const controller of this.#requests) controller.abort('BROKER_UNAVAILABLE');
    try {
      await this.#load(true);
      this.#write({ version: 1, phase: 'configured', endpoint: { runtimeAddress: config.runtimeAddress, adminSocket: config.adminSocket }, adminToken: config.adminToken });
      this.#client = undefined;
      await this.#tracked(undefined, async signal => {
        const client = this.#getClient();
        const pairing = await client.admin('device.pairing', {}, { signal });
        this.#guard(); if (signal.aborted) fail('BROKER_ABORTED');
        if (!plain(pairing) || pairing.ok !== true || !digest(pairing.code)) fail('BROKER_INVALID_RESPONSE');
        const paired = await client.pair({ code: pairing.code, signal });
        this.#guard(); if (signal.aborted) fail('BROKER_ABORTED');
        if (!plain(paired) || paired.ok !== true || !deviceId(paired.deviceId) || !digest(paired.deviceToken)) fail('BROKER_INVALID_RESPONSE');
        this.#write({ ...this.#state, phase: 'paired', deviceId: paired.deviceId, deviceToken: paired.deviceToken });
      });
      this.#setup = false;
      return this.#summary();
    } catch (error) { if (this.#closed) fail('BROKER_CLOSED'); this.#faultStore(); }
    finally { this.#setup = false; }
  }
  async snapshot() {
    try {
      if (!await this.#load()) return this.#summary();
      return await this.#tracked(undefined, async signal => {
        const status = this.#public(await this.#getClient().admin('status', {}, { signal }));
        if (!plain(status) || status.ok !== true) fail('BROKER_INVALID_RESPONSE');
        return this.#summary(status);
      });
    } catch (error) {
      return this.#summary(undefined, Object.hasOwn(MESSAGES, error?.code) ? error.code : 'BROKER_UNAVAILABLE');
    }
  }
  forBot(botId) {
    this.#guard(); this.#bot(botId);
    const invoke = (method, input) => {
      const { signal, ...body } = fields(input, method === 'call' ? ['connectionId', 'action'] : [], method === 'call' ? ['params', 'signal'] : ['signal'], ['botId', 'runId']);
      return this.#tracked(signal, async signal => {
        await this.#load(); this.#current(true); this.#bot(botId);
        const context = this.#getClient().forBot(botId);
        const result = await context[method]({ ...body, signal });
        this.#current(true); this.#bot(botId); return this.#public(result);
      });
    };
    return Object.freeze({ listForBot: (input = {}) => invoke('listForBot', input), call: (input = {}) => invoke('call', input) });
  }
  #manage(operation, input, required = [], optional = [], { bot = false, ownDevice = false } = {}) {
    const { signal, ...body } = fields(input, required, [...optional, 'signal']);
    return this.#tracked(signal, async signal => {
      await this.#load(); const state = this.#current(true);
      if (bot) this.#bot(body.botId);
      const result = await this.#getClient().admin(operation, { ...body, ...(ownDevice ? { deviceId: state.deviceId } : {}) }, { signal });
      if (bot) this.#bot(body.botId);
      return this.#public(result);
    });
  }
  beginAuthorization(input = {}) { return this.#manage('authorization.begin', { ...fields(input, [], ['label', 'signal']), providerId: 'github' }, ['providerId'], ['label']); }
  pollAuthorization(input = {}) { return this.#manage('authorization.poll', input, ['authorizationId']); }
  cancelAuthorization(input = {}) { return this.#manage('authorization.cancel', input, ['authorizationId']); }
  registerBot(input = {}) { return this.#manage('device.register', input, ['botId'], [], { bot: true, ownDevice: true }); }
  grant(input = {}) { return this.#manage('grant', input, ['botId', 'connectionId', 'actions'], [], { bot: true, ownDevice: true }); }
  revokeGrant(input = {}) { return this.#manage('revoke', input, ['botId', 'connectionId'], [], { bot: true, ownDevice: true }); }
  activate(input = {}) {
    const { signal, ...body } = fields(input, ['botId', 'connectionId', 'action', 'grantRevision'], ['signal']);
    return this.#tracked(signal, async signal => {
      await this.#load(); const state = this.#current(true); this.#bot(body.botId);
      const client = this.#getClient(), status = await client.admin('status', {}, { signal });
      this.#current(true); this.#bot(body.botId); if (signal.aborted) fail('BROKER_ABORTED');
      if (!plain(status) || !digest(status.epoch)) fail('BROKER_INVALID_RESPONSE');
      return this.#public(await client.admin('activation', { ...body, deviceId: state.deviceId, epoch: status.epoch, nonce: randomBytes(32).toString('hex') }, { signal }));
    });
  }
  disconnect(input = {}) { return this.#manage('connection.disconnect', input, ['connectionId']); }
  cleanupConnection(input = {}) { return this.#manage('connection.cleanup', input, ['connectionId']); }
  audit(input = {}) { return this.#manage('audit', input); }
  pruneAudit(input = {}) { return this.#manage('audit.prune', input, ['throughId']); }
  async close() {
    if (this.#closed) return;
    this.#closed = true; this.#client = undefined;
    for (const controller of this.#requests) controller.abort('BROKER_CLOSED');
    await this.#store?.close();
  }
}

module.exports = { CredentialBrokerHost };
