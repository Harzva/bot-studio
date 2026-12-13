'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { LocalSessionInsights } = require('../src/local-session-insights');
const { VaultAgentConnections } = require('../src/vault-agent-connections');

const schema = 'botstudio.local-session-insights/1';
const invalid = { code: 'LOCAL_SESSION_INSIGHTS_INVALID' };
const connectionRequired = { code: 'LOCAL_SESSION_INSIGHTS_CONNECTION_REQUIRED' };
const invalidState = { code: 'LOCAL_SESSION_INSIGHTS_INVALID_STATE' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'local-session-insights-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function directory(target) { fs.mkdirSync(target, { mode: 0o700 }); return target; }
  const depot = directory(path.join(root, 'vaults'));
  const codexHome = directory(path.join(root, '.codex'));
  directory(path.join(codexHome, 'sessions'));

  function create(vaultId) {
    const vault = directory(path.join(depot, vaultId));
    const userData = directory(path.join(vault, 'data'));
    directory(path.join(vault, 'home'));
    fs.writeFileSync(path.join(vault, 'vault.json'), JSON.stringify({
      schema: 'botstudio.vault/1', vaultId, name: '会话统计'
    }), { mode: 0o600 });
    const agentConnections = new VaultAgentConnections({ userData, depot, env: {} });
    const connect = () => agentConnections.connectCodex(codexHome).connections[0];
    const open = () => new LocalSessionInsights({ userData, agentConnections });
    return { agentConnections, connect, open, file: path.join(userData, 'local-session-insights.json') };
  }

  const importFile = path.join(root, 'import.json');
  function saveImport(value) { fs.writeFileSync(importFile, JSON.stringify(value)); return importFile; }
  return { root, depot, codexHome, create, saveImport };
}

function bundle(sourceId) {
  return {
    schema, sourceId, analyzedAt: '2026-11-20T10:20:00.000Z',
    sessions: [
      { nativeId: 'session-one', title: '本地会话', clusterId: '7', userTurns: 2, assistantTurns: 3, informativeTurns: null },
      { nativeId: 'session-two', title: 'Second session', clusterId: null, userTurns: 0, assistantTurns: 0, informativeTurns: 0 }
    ],
    edges: [{ from: 'session-one', to: 'session-two', weight: 0.75 }]
  };
}

test('an approved import opens again under the same Vault grant and stores only approved metadata', t => {
  const { create, saveImport } = fixture(t);
  const vault = create('panorama');
  const grant = vault.connect();
  const store = vault.open();
  const input = bundle(grant.sourceId);
  const inspected = store.inspect(saveImport(input));
  assert.deepEqual(inspected, input);
  assert.equal(fs.existsSync(vault.file), false);
  const { schema: ignored, ...projected } = input;
  assert.deepEqual(store.install(inspected, grant.id), projected);
  assert.equal(fs.statSync(vault.file).mode & 0o777, 0o600);
  assert.deepEqual(vault.open().read(), projected);
  assert.deepEqual(JSON.parse(fs.readFileSync(vault.file, 'utf8')), { grantId: grant.id, bundle: input });
});

test('revocation, reconnecting the same source, and copying the file to another Vault cannot restore access', t => {
  const { create } = fixture(t);
  const first = create('first');
  const second = create('second');
  const grant = first.connect();
  const input = bundle(grant.sourceId);
  first.open().install(input, grant.id);

  const otherGrant = second.connect();
  assert.equal(otherGrant.sourceId, grant.sourceId);
  fs.copyFileSync(first.file, second.file);
  assert.equal(second.open().read(), null);
  first.agentConnections.revoke(grant.id);
  assert.equal(first.open().read(), null);
  assert.throws(() => first.open().install(input, grant.id), connectionRequired);
  const replacement = first.connect();
  assert.equal(replacement.sourceId, grant.sourceId);
  assert.notEqual(replacement.id, grant.id);
  assert.equal(first.open().read(), null);
  assert.throws(() => first.open().install(input, grant.id), connectionRequired);
  first.open().install(input, replacement.id);
  assert.equal(first.open().read().sourceId, grant.sourceId);
});

test('a foreign Codex source and an unregistered legacy directory cannot be imported', t => {
  const { create, root, depot } = fixture(t);
  const vault = create('panorama');
  const grant = vault.connect();
  const otherSource = 'codex-source-' + 'a'.repeat(32);
  assert.notEqual(grant.sourceId, otherSource);
  assert.throws(() => vault.open().install(bundle(otherSource), grant.id), connectionRequired);
  assert.equal(fs.existsSync(vault.file), false);

  const userData = path.join(root, 'legacy');
  fs.mkdirSync(userData, { mode: 0o700 });
  const agentConnections = new VaultAgentConnections({ userData, depot, env: {} });
  const legacy = new LocalSessionInsights({ userData, agentConnections });
  assert.equal(legacy.read(), null);
  assert.throws(() => legacy.install(bundle(grant.sourceId), grant.id), connectionRequired);
  assert.deepEqual(fs.readdirSync(userData), []);
});

test('strict schema rejects transcripts, malformed values, duplicate sessions and bidirectional edges', t => {
  const { create, saveImport } = fixture(t);
  const vault = create('panorama');
  const grant = vault.connect();
  const valid = bundle(grant.sourceId);
  const store = vault.open();
  store.install(valid, grant.id);
  const before = fs.readFileSync(vault.file);
  for (const alter of [
    value => { value.transcript = []; },
    value => { value.sessions[0].messages = []; },
    value => { value.sessions[0].title = 'a'.repeat(161); },
    value => { value.sessions[0].userTurns = -1; },
    value => { value.sessions[0].clusterId = 'a'.repeat(41); },
    value => { value.analyzedAt = '2026-02-31T00:00:00.000Z'; },
    value => { value.sessions.push(value.sessions[0]); },
    value => { value.sessions.length = 5001; },
    value => { value.edges[0].to = 'missing-session'; },
    value => { value.edges[0].weight = 1.5; },
    value => { value.edges.length = 20001; },
    value => { value.edges.unshift({ from: 'session-two', to: 'session-one', weight: 0.75 }); }
  ]) {
    const malformed = structuredClone(valid);
    alter(malformed);
    assert.throws(() => store.inspect(saveImport(malformed)), invalid);
    assert.throws(() => store.install(malformed, grant.id), invalid);
  }
  assert.deepEqual(fs.readFileSync(vault.file), before);
});

test('both reads reject symlinks and oversized files, and saved data must be private', t => {
  const { create, root, saveImport } = fixture(t);
  const vault = create('panorama');
  const grant = vault.connect();
  const store = vault.open();
  const input = bundle(grant.sourceId);
  const file = saveImport(input);
  const symlink = path.join(root, 'alias.json');
  fs.symlinkSync(file, symlink);
  assert.throws(() => store.inspect(symlink), invalid);
  assert.throws(() => store.inspect(root), invalid);
  const oversized = path.join(root, 'oversized.json');
  fs.writeFileSync(oversized, '');
  fs.truncateSync(oversized, 8 * 1024 * 1024 + 1);
  assert.throws(() => store.inspect(oversized), invalid);

  fs.symlinkSync(file, vault.file);
  assert.throws(() => store.read(), invalidState);
  fs.unlinkSync(vault.file);
  store.install(input, grant.id);
  const hardlink = path.join(root, 'copied-link.json');
  fs.linkSync(vault.file, hardlink);
  assert.throws(() => store.read(), invalidState);
  fs.unlinkSync(hardlink);
  fs.chmodSync(vault.file, 0o644);
  assert.throws(() => store.read(), invalidState);
});
