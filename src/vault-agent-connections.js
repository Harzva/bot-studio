'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { VaultHistoryLibrary, canonicalDesktopVaultPaths, directoryId, readDocument } = require('./vault-history-library');
const { atomicWrite } = require('./unified-thread-store');

const SCHEMA = 'botstudio.vault-agent-connections/1';
const GRANT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SOURCE_ID = /^codex-source-[a-f0-9]{32}$/;
const IDENTITY = /^\d+:\d+$/;
const HISTORY_INDEXES = [['state_5.sqlite', 'file'], ['sessions', 'directory'], ['archived_sessions', 'directory']];
const validPath = value => typeof value === 'string' && value.length <= 8192 && path.isAbsolute(value) &&
  path.resolve(value) === value && !/[\x00-\x1f\x7f]/.test(value);
const inside = (parent, candidate) => candidate === parent || candidate.startsWith(parent + path.sep);
const error = (code, message) => Object.assign(new Error(message), { code });
const invalidState = () => error('VAULT_AGENT_CONNECTION_INVALID_STATE', '当前资料库的智能体连接记录无法核对。');
const unavailable = () => error('VAULT_AGENT_VAULT_UNAVAILABLE', '当前资料库无法核对，不能更改智能体连接。');
const grantRequired = () => error('VAULT_AGENT_CONNECTION_REQUIRED', '这次原生会话的智能体授权已失效，请在此资料库重新连接并选择会话。');

function codexSourceId(home) {
  return 'codex-source-' + createHash('sha256').update(home).digest('hex').slice(0, 32);
}

function ownedEntry(file, kind) {
  const stat = fs.lstatSync(file);
  if ((kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) || fs.realpathSync(file) !== file ||
      stat.uid !== process.getuid() || (stat.mode & 0o022)) return null;
  return `${stat.dev}:${stat.ino}`;
}

function hasHistoryIndex(home) {
  return HISTORY_INDEXES.some(([name, kind]) => {
    try { return Boolean(ownedEntry(path.join(home, name), kind)); }
    catch { return false; }
  });
}

function inspectCodexHome(selectedPath) {
  try {
    if (validPath(selectedPath)) {
      const identity = ownedEntry(selectedPath, 'directory');
      if (identity && hasHistoryIndex(selectedPath) && ownedEntry(selectedPath, 'directory') === identity) {
        const name = path.basename(selectedPath).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 112);
        return { sourceId: codexSourceId(selectedPath), label: name && name !== '.codex' ? 'Codex · ' + name : 'Codex',
          path: selectedPath, identity };
      }
    }
  } catch { /* Report the selection safely without exposing filesystem details. */ }
  throw error('VAULT_AGENT_SOURCE_UNAVAILABLE', '请选择可访问的 Codex 历史目录。');
}

function validGrant(grant) {
  return grant && typeof grant.id === 'string' && GRANT_ID.test(grant.id) &&
    typeof grant.sourceId === 'string' && SOURCE_ID.test(grant.sourceId) &&
    validPath(grant.path) && grant.sourceId === codexSourceId(grant.path) &&
    typeof grant.identity === 'string' && IDENTITY.test(grant.identity) &&
    typeof grant.label === 'string' && grant.label.length <= 128;
}

class VaultAgentConnections {
  // Only the host supplies userData and the canonical depot. The optional depot
  // lets tests exercise physical Vaults without using the owner's library.
  constructor({ userData, env = process.env, depot = canonicalDesktopVaultPaths().depot } = {}) {
    this.dataDir = path.resolve(userData);
    this.depot = path.resolve(depot);
    this.launchVaultId = Object.hasOwn(env, 'OPENBOT_STUDIO_VAULT_ID') ? env.OPENBOT_STUDIO_VAULT_ID : null;
    this.file = path.join(this.dataDir, 'agent-connections.json');
  }

  managed() {
    if (this.launchVaultId !== null || inside(this.depot, this.dataDir)) return true;
    try { return inside(this.depot, fs.realpathSync(this.dataDir)); }
    catch { return false; }
  }

  scope() {
    const vaultDir = path.dirname(this.dataDir);
    const vaultId = path.basename(vaultDir);
    if (path.basename(this.dataDir) !== 'data' || path.dirname(vaultDir) !== this.depot ||
        this.launchVaultId !== null && this.launchVaultId !== vaultId) return null;
    try {
      const catalog = new VaultHistoryLibrary({ dataDir: this.dataDir, root: this.depot });
      const location = catalog.vaultLocation(vaultId);
      const identity = [this.depot, location.vaultDir, location.dataDir, location.homeDir].map(directoryId).join('|');
      return { vaultId, identity };
    } catch { return null; }
  }

  verifyScope(scope) {
    const current = this.scope();
    if (!current || current.vaultId !== scope.vaultId || current.identity !== scope.identity) throw unavailable();
  }

  read(scope) {
    let document;
    try { document = readDocument(this.file, 32 * 1024).value; }
    catch (cause) {
      if (cause.code !== 'ENOENT') throw invalidState();
      document = { schema: SCHEMA, vaultId: scope.vaultId, vaultIdentity: scope.identity, revision: 0, grant: null };
    }
    this.verifyScope(scope);
    if (document?.schema !== SCHEMA || document.vaultId !== scope.vaultId || document.vaultIdentity !== scope.identity ||
        !Number.isSafeInteger(document.revision) || document.revision < 0 ||
        document.grant !== null && (!document.revision || !validGrant(document.grant))) throw invalidState();
    return { revision: document.revision, grant: document.grant };
  }

  write(scope, document, grant) {
    this.verifyScope(scope);
    if (document.revision === Number.MAX_SAFE_INTEGER) throw invalidState();
    atomicWrite(this.file, { schema: SCHEMA, vaultId: scope.vaultId, vaultIdentity: scope.identity,
      revision: document.revision + 1, grant });
  }

  snapshot() {
    const managed = this.managed();
    const scope = managed ? this.scope() : null;
    if (!scope) return { managed, revision: 0, homes: [], connections: [] };
    const { grant, revision } = this.read(scope);
    if (!grant) return { managed, revision, homes: [], connections: [] };
    const { id, sourceId, label, path: home, identity } = grant;
    let available = false;
    try { available = inspectCodexHome(home).identity === identity; }
    catch { /* A moved connection remains visible and can still be revoked. */ }
    return { managed, revision,
      homes: available ? [{ runtime: 'codex', reader: 'codex', path: home, label, identity }] : [],
      connections: [{ id, sourceId, label, path: home, available }] };
  }

  inspectCodexHome(selectedPath) { return inspectCodexHome(selectedPath); }

  connectCodex(selectedPath, expectedIdentity) {
    const scope = this.scope();
    if (!scope) throw unavailable();
    const document = this.read(scope);
    const candidate = this.inspectCodexHome(selectedPath);
    if (expectedIdentity !== undefined && candidate.identity !== expectedIdentity) {
      throw error('VAULT_AGENT_SOURCE_CHANGED', 'Codex 目录已变化，请重新选择并确认。');
    }
    if (document.grant?.path !== candidate.path || document.grant.identity !== candidate.identity) {
      this.write(scope, document, { id: randomUUID(), ...candidate });
    }
    return this.snapshot();
  }

  revoke(id) {
    const scope = this.scope();
    if (!scope) throw unavailable();
    if (typeof id !== 'string' || !GRANT_ID.test(id)) {
      throw error('VAULT_AGENT_INVALID_CONNECTION', '请选择有效的智能体连接。');
    }
    const document = this.read(scope);
    if (document.grant?.id === id) this.write(scope, document, null);
    return this.snapshot();
  }

  currentGrant(sourceId, home, expectedIdentity) {
    if (!this.managed()) return null;
    const scope = this.scope();
    if (!scope) throw grantRequired();
    const { grant } = this.read(scope);
    if (!grant || grant.sourceId !== sourceId || grant.path !== home ||
        expectedIdentity !== undefined && grant.identity !== expectedIdentity) throw grantRequired();
    let candidate;
    try { candidate = this.inspectCodexHome(home); }
    catch { throw grantRequired(); }
    if (candidate.identity !== grant.identity) throw grantRequired();
    return grant;
  }

  authorizationId(sourceId, home, expectedIdentity) { return this.currentGrant(sourceId, home, expectedIdentity)?.id ?? null; }

  assertContinuation(continuation) {
    if (!continuation) return;
    const grant = this.currentGrant(continuation.sourceId, continuation.home, continuation.homeIdentity);
    if ((grant?.id ?? null) !== (continuation.vaultAgentConnectionId ?? null) ||
        grant && continuation.homeIdentity === undefined) throw grantRequired();
  }
}

module.exports = { VaultAgentConnections };
