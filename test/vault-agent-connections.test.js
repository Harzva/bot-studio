'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { VaultAgentConnections } = require('../src/vault-agent-connections');
const { createCodexHistoryAdapter } = require('../src/codex-history/index.cjs');

const grantRequired = { code: 'VAULT_AGENT_CONNECTION_REQUIRED' };
const vaultUnavailable = { code: 'VAULT_AGENT_VAULT_UNAVAILABLE' };
const sourceUnavailable = { code: 'VAULT_AGENT_SOURCE_UNAVAILABLE' };

function privateDirectory(directory) {
  fs.mkdirSync(directory, { mode: 0o700 });
  return directory;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vault-agent-connections-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const depot = privateDirectory(path.join(root, 'Bot Studio Vaults'));
  const makeVault = (id, env = {}) => {
    const vault = privateDirectory(path.join(depot, id));
    const userData = privateDirectory(path.join(vault, 'data'));
    privateDirectory(path.join(vault, 'home'));
    const marker = path.join(vault, 'vault.json');
    fs.writeFileSync(marker, JSON.stringify({ schema: 'botstudio.vault/1', vaultId: id, name: '工程全景' }), { mode: 0o600 });
    const open = () => new VaultAgentConnections({ userData, depot, env });
    return { open, store: open(), userData, marker, document: path.join(userData, 'agent-connections.json') };
  };
  const makeCodex = (name = '.codex') => {
    const home = privateDirectory(path.join(root, name));
    privateDirectory(path.join(home, 'sessions'));
    return home;
  };
  return { root, depot, makeVault, makeCodex };
}

function continuation(candidate, id) {
  return { sourceId: candidate.sourceId, home: candidate.path, homeIdentity: candidate.identity, vaultAgentConnectionId: id };
}

test('confirmed physical Codex home is persistent and private to this Vault', t => {
  const { depot, makeVault, makeCodex, root } = fixture(t);
  const first = makeVault('panorama');
  const second = makeVault('another');
  const home = makeCodex();
  const credential = path.join(home, 'auth.json');
  fs.writeFileSync(credential, 'fixture-only-marker', { mode: 0o600 });
  const expectedEmpty = { managed: true, revision: 0, homes: [], connections: [] };
  assert.deepEqual(first.store.snapshot(), expectedEmpty);
  const candidate = first.store.inspectCodexHome(home);
  const snapshot = first.store.connectCodex(candidate.path, candidate.identity);
  assert.equal(snapshot.managed, true);
  assert.equal(snapshot.revision, 1);
  const [grant] = snapshot.connections;
  assert.deepEqual(snapshot.homes, [{ runtime: 'codex', reader: 'codex', path: home, label: 'Codex', identity: candidate.identity }]);
  const reader = createCodexHistoryAdapter({ homes: snapshot.homes });
  assert.equal(reader.discoverSources()[0].id, grant.sourceId);
  assert.equal(grant.path, home);
  assert.equal(grant.available, true);
  assert.equal(fs.statSync(first.document).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(first.document, 'utf8'), /fixture-only-marker|auth\.json/);
  assert.deepEqual(first.open().snapshot(), snapshot);
  assert.deepEqual(first.open().connectCodex(home, candidate.identity), snapshot);
  assert.equal(first.open().authorizationId(candidate.sourceId, home, candidate.identity), grant.id);
  assert.throws(() => first.open().authorizationId(candidate.sourceId, home, '0:0'), grantRequired);
  assert.throws(() => first.open().assertContinuation({ ...continuation(candidate, grant.id), homeIdentity: undefined }), grantRequired);
  assert.doesNotThrow(() => first.open().assertContinuation(continuation(candidate, grant.id)));
  assert.throws(() => first.open().assertContinuation(continuation(candidate)), grantRequired);
  assert.deepEqual(second.store.snapshot(), expectedEmpty);
  assert.throws(() => second.store.assertContinuation(continuation(candidate, grant.id)), grantRequired);

  const legacy = new VaultAgentConnections({ userData: path.join(root, 'legacy'), depot, env: {} });
  assert.equal(legacy.managed(), false);
  assert.equal(legacy.authorizationId(candidate.sourceId, home), null);
  assert.doesNotThrow(() => legacy.assertContinuation(continuation(candidate)));
  assert.throws(() => legacy.assertContinuation(continuation(candidate, grant.id)), grantRequired);
});

test('revoke and reconnect invalidate saved authorizations and stale revoke requests', t => {
  const { makeVault, makeCodex } = fixture(t);
  const { store, open } = makeVault('panorama');
  const home = makeCodex();
  const candidate = store.inspectCodexHome(home);
  const original = store.connectCodex(home).connections[0];
  assert.deepEqual(open().revoke(original.id), { managed: true, revision: 2, homes: [], connections: [] });
  assert.throws(() => store.assertContinuation(continuation(candidate, original.id)), grantRequired);
  const refreshed = open().connectCodex(home);
  assert.equal(refreshed.revision, 3);
  assert.notEqual(refreshed.connections[0].id, original.id);
  assert.throws(() => store.assertContinuation(continuation(candidate, original.id)), grantRequired);
  assert.deepEqual(store.revoke(original.id), refreshed);
  assert.doesNotThrow(() => store.assertContinuation(continuation(candidate, refreshed.connections[0].id)));
});

test('missing or replaced physical home cannot be used by old history or continuation', t => {
  const { makeVault, makeCodex } = fixture(t);
  const { store } = makeVault('panorama');
  const home = makeCodex();
  const candidate = store.inspectCodexHome(home);
  const original = store.connectCodex(home).connections[0];
  fs.renameSync(home, home + '-previous');
  assert.deepEqual(store.snapshot().homes, []);
  assert.equal(store.snapshot().connections[0].available, false);
  makeCodex();
  assert.deepEqual(store.snapshot().homes, []);
  assert.throws(() => store.assertContinuation(continuation(candidate, original.id)), grantRequired);
  assert.throws(() => store.connectCodex(home, candidate.identity), { code: 'VAULT_AGENT_SOURCE_CHANGED' });
  const refreshed = store.connectCodex(home, store.inspectCodexHome(home).identity);
  assert.equal(refreshed.revision, 2);
  assert.notEqual(refreshed.connections[0].id, original.id);
});

test('managed launch fails closed on invalid marker and does not accept copied grants or wrong Vault IDs', t => {
  const { depot, makeVault, makeCodex, root } = fixture(t);
  const first = makeVault('panorama');
  const second = makeVault('second', { OPENBOT_STUDIO_VAULT_ID: 'second' });
  const home = makeCodex();
  const candidate = first.store.inspectCodexHome(home);
  const original = first.store.connectCodex(home).connections[0];
  fs.copyFileSync(first.document, second.document);
  assert.throws(() => second.store.snapshot(), { code: 'VAULT_AGENT_CONNECTION_INVALID_STATE' });

  const wrongVault = new VaultAgentConnections({ userData: first.userData, depot, env: { OPENBOT_STUDIO_VAULT_ID: 'second' } });
  assert.equal(wrongVault.managed(), true);
  assert.deepEqual(wrongVault.snapshot().homes, []);
  assert.throws(() => wrongVault.connectCodex(home), vaultUnavailable);
  const outside = new VaultAgentConnections({ userData: path.join(root, 'legacy'), depot, env: { OPENBOT_STUDIO_VAULT_ID: 'second' } });
  assert.equal(outside.managed(), true);
  assert.throws(() => outside.assertContinuation(continuation(candidate, original.id)), grantRequired);

  fs.unlinkSync(first.marker);
  assert.equal(first.store.managed(), true);
  assert.deepEqual(first.store.snapshot().homes, []);
  assert.throws(() => first.store.connectCodex(home), vaultUnavailable);
  assert.throws(() => first.store.assertContinuation(continuation(candidate, original.id)), grantRequired);
});

test('ordinary folders, symlinked homes or indexes, and writable-by-others homes cannot be granted', t => {
  const { makeVault, makeCodex, root } = fixture(t);
  const { store } = makeVault('panorama');
  const home = makeCodex();
  const alias = path.join(root, 'alias');
  fs.symlinkSync(home, alias);
  assert.throws(() => store.inspectCodexHome(alias), sourceUnavailable);
  const ordinary = privateDirectory(path.join(root, 'ordinary'));
  assert.throws(() => store.inspectCodexHome(ordinary), sourceUnavailable);
  fs.symlinkSync(path.join(home, 'sessions'), path.join(ordinary, 'sessions'));
  assert.throws(() => store.connectCodex(ordinary), sourceUnavailable);
  fs.chmodSync(home, 0o770);
  assert.throws(() => store.connectCodex(home), sourceUnavailable);
  assert.deepEqual(store.snapshot().connections, []);
});
