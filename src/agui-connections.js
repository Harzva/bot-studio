'use strict';

const crypto = require('node:crypto');
const { ChatGPTPlanStore } = require('./chatgpt-plan-store');
const fail = (code, message) => Object.assign(new Error(message), { code });
const validId = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const validRevision = value => Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER;
function plain(value, keys) {
  return value && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).every(key =>
    typeof key === 'string' && keys.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}
function normalizeAguiEndpoint(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\r\n\0]/.test(value)) {
    throw fail('AGUI_ENDPOINT_INVALID', '请输入有效的外部 Agent 地址。');
  }
  let url;
  try { url = new URL(value.trim()); } catch (_) { throw fail('AGUI_ENDPOINT_INVALID', '请输入完整的 HTTP 或 HTTPS 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      url.protocol === 'http:' && (!['127.0.0.1', '[::1]'].includes(url.hostname) ||
        !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:\/|$)/i.test(value.trim()))) {
    throw fail('AGUI_ENDPOINT_INVALID', '远端地址需要 HTTPS；本机 HTTP 请使用 127.0.0.1 或 [::1]。地址不能包含凭据、查询参数或片段。');
  }
  return url.toString();
}
function view(row) {
  return { id: row.id, name: row.name, endpoint: row.endpoint, revision: row.revision,
    enabled: row.enabled, hasCredential: Boolean(row.token) };
}

// Reuse the existing encrypted, atomic, owner-locked blob implementation in a
// separate directory. No credentials enter bots.json or renderer snapshots.
class AguiConnections {
  constructor({ directory, encrypt, decrypt, storage, assertAllowed = () => {}, onChange = () => {} } = {}) {
    this.storage = storage || new ChatGPTPlanStore({ directory, encrypt, decrypt });
    Object.assign(this, { assertAllowed, onChange });
    this.data = { schema: 1, connections: [] }; this.ready = false; this.fault = false;
  }
  async open() {
    if (this.opening) return this.opening;
    this.opening = (async () => {
      try {
        await this.storage.open();
        const data = this.storage.read();
        if (data !== null) {
          if (!plain(data, ['schema', 'connections']) || data.schema !== 1 || !Array.isArray(data.connections) || data.connections.length > 100) throw Error('invalid');
          const seen = new Set();
          for (const row of data.connections) {
            if (!plain(row, ['id', 'name', 'endpoint', 'revision', 'enabled', 'token']) || !validId(row.id) || seen.has(row.id) ||
                !validRevision(row.revision) || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 64 ||
                typeof row.enabled !== 'boolean' || typeof row.token !== 'string' || row.token.length > 8192 || /[\r\n\0]/.test(row.token) ||
                normalizeAguiEndpoint(row.endpoint) !== row.endpoint) throw Error('invalid');
            seen.add(row.id);
          }
          this.data = structuredClone(data);
        }
        this.ready = true;
        return this.list();
      } catch (_) {
        this.fault = true;
        throw fail('AGUI_CONNECTION_STORE_UNAVAILABLE', '外部 Agent 安全存储不可用，请检查钥匙串和资料目录。');
      }
    })();
    return this.opening;
  }
  _guard() {
    if (!this.ready || this.fault) throw fail('AGUI_CONNECTION_STORE_UNAVAILABLE', '外部 Agent 连接存储不可用。');
    try { this.storage.guard?.(); }
    catch (_) { this.fault = true; throw fail('AGUI_CONNECTION_STORE_UNAVAILABLE', '外部 Agent 连接存储不可用。'); }
  }
  list() { this._guard(); return this.data.connections.map(view); }
  describe(id) { this._guard(); const row = this.data.connections.find(item => item.id === id); return row ? view(row) : null; }
  assertCurrent(id, revision) {
    this._guard();
    const row = this.data.connections.find(item => item.id === id);
    if (!row) throw fail('AGUI_CONNECTION_MISSING', '外部 Agent 连接不存在，请重新选择执行器。');
    if (!row.enabled) throw fail('AGUI_CONNECTION_DISABLED', '外部 Agent 连接已停用；远端已有工作需另行核查。');
    if (row.revision !== revision) throw fail('AGUI_CONNECTION_CHANGED', '外部 Agent 连接已变化，请重新绑定后继续。');
    return true;
  }
  resolve(id, revision) {
    this.assertCurrent(id, revision);
    return Object.freeze({ ...this.data.connections.find(item => item.id === id) });
  }
  _commit(next, id) {
    try { this.storage.write(next); }
    catch (_) {
      // A rename followed by an fsync failure is uncertain. Keep this process
      // closed to new work instead of pretending that the previous config won.
      this.fault = true;
      throw fail('AGUI_CONNECTION_SAVE_FAILED', '外部 Agent 连接未确认保存，已暂停此入口，请重启后核查。');
    }
    this.data = next;
    const result = this.describe(id);
    // A notification failure cannot undo an already committed credential edit.
    try { this.onChange(result); } catch (_) {}
    return { ok: true, connection: result, connections: this.list() };
  }
  save(request) {
    this._guard(); this.assertAllowed();
    if (!plain(request, ['action', 'id', 'expectedRevision', 'name', 'endpoint', 'enabled', 'credential']) ||
        request.action !== 'save' || typeof request.name !== 'string' || !request.name.trim() || request.name.trim().length > 64 ||
        /[\r\n\0]/.test(request.name) || typeof request.enabled !== 'boolean' ||
        !plain(request.credential, ['operation', 'token']) || !['keep', 'set', 'clear'].includes(request.credential.operation)) {
      throw fail('AGUI_CONNECTION_INPUT_INVALID', '连接设置不完整或包含不支持的字段。');
    }
    const endpoint = normalizeAguiEndpoint(request.endpoint);
    const prior = request.id === undefined ? null : this.data.connections.find(row => row.id === request.id);
    if (request.id !== undefined && (!validId(request.id) || !prior)) throw fail('AGUI_CONNECTION_MISSING', '外部 Agent 连接不存在。');
    if (prior ? request.expectedRevision !== prior.revision : request.expectedRevision !== undefined) {
      throw fail('AGUI_CONNECTION_STALE', '连接设置已变化，请刷新后再保存。');
    }
    if (!prior && this.data.connections.length >= 100) throw fail('AGUI_CONNECTION_LIMIT', '外部 Agent 连接数量已达上限。');
    const credential = request.credential;
    if (credential.operation !== 'set' && credential.token !== undefined) throw fail('AGUI_CREDENTIAL_INVALID', '保留或清除凭据时不应提交令牌。');
    let token = '';
    if (credential.operation === 'set') {
      if (typeof credential.token !== 'string' || !credential.token.trim() || credential.token.length > 8192 || /[\r\n\0]/.test(credential.token)) {
        throw fail('AGUI_CREDENTIAL_INVALID', 'Bearer 令牌无效。');
      }
      token = credential.token.trim();
    } else if (credential.operation === 'keep' && prior?.token) {
      if (endpoint !== prior.endpoint) throw fail('AGUI_CREDENTIAL_REENTER_REQUIRED', '地址变化后请重新输入或清除凭据。');
      token = prior.token;
    }
    const revision = (prior?.revision || 0) + 1;
    if (!validRevision(revision)) throw fail('AGUI_CONNECTION_REVISION_LIMIT', '连接修订已达上限，请创建新的连接。');
    const row = { id: prior?.id || crypto.randomBytes(8).toString('hex'), name: request.name.trim(), endpoint, revision, enabled: request.enabled, token };
    return this._commit({ schema: 1, connections: prior ? this.data.connections.map(item => item.id === row.id ? row : item) : [...this.data.connections, row] }, row.id);
  }
  disable(request) {
    this._guard(); this.assertAllowed();
    if (!plain(request, ['action', 'id', 'expectedRevision']) || request.action !== 'disable' || !validId(request.id)) throw fail('AGUI_CONNECTION_INPUT_INVALID', '连接设置无效。');
    const row = this.data.connections.find(item => item.id === request.id);
    if (!row) throw fail('AGUI_CONNECTION_MISSING', '外部 Agent 连接不存在。');
    if (request.expectedRevision !== row.revision) throw fail('AGUI_CONNECTION_STALE', '连接设置已变化，请刷新后再停用。');
    return this.save({ action: 'save', id: row.id, expectedRevision: row.revision, name: row.name, endpoint: row.endpoint,
      enabled: false, credential: { operation: 'keep' } });
  }
  async close() { this.ready = false; await this.storage.close(); }
}

module.exports = { AguiConnections, normalizeAguiEndpoint, validAguiConnectionId: validId };
