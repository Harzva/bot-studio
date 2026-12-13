'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { StudioVaults, validateVaultName } = require('../src/studio-vaults');
const { VaultHistoryLibrary } = require('../src/vault-history-library');
const { exportProfile } = require('../src/meta-profile');
const { preflightUnifiedProfile } = require('../src/unified-workspace-profile');

function profile() {
  const bot = { id: 'notes', name: 'Notes', persona: 'Use api_key = example-secret-value only as test data.',
    model: 'fixture', providerId: 'fixture_api', harness: 'dsh', color: '#015dfa', temperature: 0.4,
    skills: [], toolsEnabled: true, containerEnabled: true, channels: { wechat: { connected: true } },
    messages: [{ text: 'Private original chat' }] };
  return exportProfile({ bots: [bot], primaryBotId: bot.id, shared: { skills: [], files: [] } }, {
    activeProfileId: bot.providerId, profiles: [{ id: bot.providerId, name: 'Fixture', baseUrl: 'https://example.invalid', model: 'fixture', apiKey: 'test key' }]
  }, { appVersion: '1', platform: 'darwin', arch: 'arm64', defaultHarness: 'dsh' });
}

function isolatedDirectory(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-vaults-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function addVault(root, id, name) {
  const vault = path.join(root, id);
  fs.mkdirSync(vault, { mode: 0o700 });
  const dataDir = path.join(vault, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.mkdirSync(path.join(vault, 'home'), { mode: 0o700 });
  fs.writeFileSync(path.join(vault, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: id, name }), { mode: 0o600 });
  return { vault, dataDir };
}

test('named inventory and launch share the history catalog, including vaults with no history index', async t => {
  const root = isolatedDirectory(t);
  const active = addVault(root, 'research', '研究内容');
  const dest = addVault(root, 'engineering', '工程运维');
  const corrupt = addVault(root, 'broken', '缺资料');
  fs.renameSync(corrupt.dataDir, corrupt.dataDir + '.old');
  fs.symlinkSync(dest.dataDir, corrupt.dataDir);
  const requests = [];
  let focused = 0;
  const studio = new StudioVaults({ dataDir: active.dataDir, launch: async target => requests.push(target), focusCurrent: () => { focused++; } });
  assert.deepEqual(studio.list(), { ok: true, canCreate: true, items: [
    { vaultId: 'engineering', vaultName: '工程运维', current: false },
    { vaultId: 'research', vaultName: '研究内容', current: true }
  ] });
  assert.deepEqual(await studio.open('research'), { ok: true, current: true });
  assert.equal(focused, 1);
  assert.deepEqual(await studio.open('engineering'), { ok: true, requested: true });
  assert.equal(requests[0].dataDir, dest.dataDir);
  assert.equal(requests[0].homeDir, path.join(dest.vault, 'home'));
  for (const id of ['@default', '../engineering', corrupt.vault, 'broken', '@current']) {
    await assert.rejects(studio.open(id), { code: 'VAULT_NOT_AVAILABLE' });
  }
  assert.equal(requests.length, 1);
  fs.unlinkSync(path.join(active.vault, 'vault.json'));
  await assert.rejects(studio.open('engineering'), { code: 'VAULT_NOT_AVAILABLE' });
});

test('creating a new Vault reuses Meta Profile porting and publishes a ready owner only at its permanent path', async t => {
  const root = isolatedDirectory(t);
  const active = addVault(root, 'research', '研究内容');
  const source = path.join(active.dataDir, 'bots.json');
  fs.writeFileSync(source, '{"bots":[{"id":"prior"}]}\n', { mode: 0o600 });
  const studio = new StudioVaults({ dataDir: active.dataDir, launch: () => assert.fail('create must not launch before the caller chooses to open it') });
  const original = profile();
  original.primaryBotId = null;
  const bundle = structuredClone(original);
  const created = await studio.create(' 新资料 ', bundle);
  assert.deepEqual(bundle, original);
  assert.deepEqual({ ...created, vaultId: 'fixture' }, { vaultId: 'fixture', vaultName: '新资料', bots: 1, primaryDefaulted: true });
  assert.deepEqual(Object.keys(created).sort(), ['bots', 'primaryDefaulted', 'vaultId', 'vaultName']);
  const { dataDir, vaultDir } = new VaultHistoryLibrary({ dataDir: active.dataDir }).vaultLocation(created.vaultId);
  const dir = fs.lstatSync(vaultDir);
  assert.equal(dir.mode & 0o777, 0o700);
  assert.equal(fs.lstatSync(path.join(vaultDir, 'vault.json')).mode & 0o777, 0o600);
  assert.equal(preflightUnifiedProfile({ home: dataDir }).recoveryAllowed, true);
  const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'bots.json'), 'utf8'));
  const activeConfig = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(data.primaryBotId, 'notes');
  assert.equal(data.bots.length, 1);
  assert.deepEqual(data.bots[0].messages, []);
  assert.deepEqual(data.bots[0].channels, {});
  assert.deepEqual(data.bots[0].files, []);
  assert.equal(data.bots[0].toolsEnabled, false);
  assert.equal(data.bots[0].containerEnabled, false);
  assert.equal(data.bots[0].agent, null);
  assert.match(data.bots[0].persona, /\[REDACTED\]/);
  assert.equal(activeConfig.profiles[0].baseUrl, '');
  assert.equal(activeConfig.profiles[0].apiKey, '');
  assert.equal(fs.readFileSync(source, 'utf8'), '{"bots":[{"id":"prior"}]}\n');
  assert(studio.list().items.some(item => item.vaultId === created.vaultId));
});

test('Vault import keeps Codex visible, hides fresh Claude and Pi, and gives the functional Bot the primary role', async t => {
  const root = isolatedDirectory(t);
  const active = addVault(root, 'research', '研究内容');
  const studio = new StudioVaults({ dataDir: active.dataDir });
  const bundle = profile();
  bundle.primaryBotId = null;
  const executor = (id, name) => ({ ...bundle.bots[0], id, name, agent: { id, name, transport: 'cli' } });
  bundle.bots.unshift(executor('codex', 'Codex execution'), executor('claude', 'Claude execution'), executor('pi', 'Pi execution'));
  const created = await studio.create('Portfolio', bundle);
  assert.equal(created.bots, 4);
  assert.equal(created.hiddenBots, 2);
  const { dataDir } = new VaultHistoryLibrary({ dataDir: active.dataDir }).vaultLocation(created.vaultId);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'bots.json')));
  assert.equal(saved.primaryBotId, 'notes');
  assert.deepEqual(saved.hiddenBotIds, ['claude', 'pi']);
  assert.deepEqual(saved.bots.map(bot => [bot.id, bot.agent]), [['codex', null], ['claude', null], ['pi', null], ['notes', null]]);

  bundle.bots = [executor('pi', 'Pi execution')];
  const only = await studio.create('Pi Portfolio', bundle);
  assert.equal(only.hiddenBots, undefined);
  const onlyData = new VaultHistoryLibrary({ dataDir: active.dataDir }).vaultLocation(only.vaultId).dataDir;
  const onlySaved = JSON.parse(fs.readFileSync(path.join(onlyData, 'bots.json')));
  assert.equal(onlySaved.primaryBotId, 'pi');
  assert.deepEqual(onlySaved.hiddenBotIds, []);
});

test('creating an empty Vault publishes an isolated, restartable owner with zero Bots or inherited credentials', async t => {
  const root = isolatedDirectory(t);
  const active = addVault(root, 'research', '研究内容');
  const originalBots = '{"bots":[{"id":"prior"}]}\n';
  const originalConfig = '{"apiKey":"fixture-source-key","profiles":[{"id":"source"}]}\n';
  fs.writeFileSync(path.join(active.dataDir, 'bots.json'), originalBots, { mode: 0o600 });
  fs.writeFileSync(path.join(active.dataDir, 'config.json'), originalConfig, { mode: 0o600 });
  fs.writeFileSync(path.join(active.vault, 'home', 'private-agent-fixture'), 'source home only', { mode: 0o600 });
  const requested = [];
  const studio = new StudioVaults({ dataDir: active.dataDir, launch: target => requested.push(target) });
  const created = await studio.createEmpty(' 新用户 ');
  assert.deepEqual(created, { vaultId: created.vaultId, vaultName: '新用户', bots: 0 });
  assert.deepEqual(requested, []);
  assert.deepEqual(await studio.open(created.vaultId), { ok: true, requested: true });
  const [{ dataDir, homeDir, vaultDir }] = requested;
  assert.notEqual(dataDir, active.dataDir);
  assert.deepEqual(fs.readdirSync(homeDir), []);
  for (const file of [path.join(dataDir, 'bots.json'), path.join(dataDir, 'config.json'), path.join(vaultDir, 'vault.json')]) {
    assert.equal(fs.lstatSync(file).mode & 0o777, 0o600);
  }
  const read = which => JSON.parse(fs.readFileSync(path.join(dataDir, which), 'utf8'));
  assert.deepEqual(read('bots.json'), { version: 3, bots: [], activeId: '', primaryBotId: '', shared: { files: [], skills: [] } });
  assert.deepEqual(read('config.json'), { profiles: [], studioVaultInitialization: 'empty' });
  assert.equal(preflightUnifiedProfile({ home: dataDir }).recoveryAllowed, true);
  assert(new StudioVaults({ dataDir }).list().items.some(item => item.current && item.vaultId === created.vaultId));
  assert.equal(fs.readFileSync(path.join(active.dataDir, 'bots.json'), 'utf8'), originalBots);
  assert.equal(fs.readFileSync(path.join(active.dataDir, 'config.json'), 'utf8'), originalConfig);
});

test('a fresh Vault retries a different directory when its fixed gate belongs to another listener', async t => {
  const root = isolatedDirectory(t);
  const active = addVault(root, 'research', '研究内容');
  const studio = new StudioVaults({ dataDir: active.dataDir });
  const randomBytes = crypto.randomBytes;
  const first = randomBytes(8), next = randomBytes(8);
  const occupiedId = 'new-vault-' + first.toString('hex');
  const occupiedDir = path.join(root, occupiedId);
  const port = 20000 + crypto.createHash('sha256').update(path.join(occupiedDir, 'data')).digest().readUInt32BE(0) % 25000;
  const gate = net.createServer(socket => socket.end());
  t.after(() => new Promise(resolve => gate.close(() => resolve())));
  const listening = once(gate, 'listening');
  gate.listen({ port, host: '127.0.0.1', exclusive: true });
  await listening;
  const suffixes = [first, next];
  t.mock.method(crypto, 'randomBytes', (size, ...args) => size === 8 && suffixes.length ? suffixes.shift() : randomBytes(size, ...args));
  const created = await studio.create('New Vault', profile());
  assert.equal(created.vaultId, 'new-vault-' + next.toString('hex'));
  assert.equal(fs.existsSync(occupiedDir), false);
  assert.equal(gate.listening, true);
  assert.equal(gate.address().port, port);
  assert.deepEqual(fs.readdirSync(root).sort(), [created.vaultId, 'research'].sort());
});

test('invalid imports and unregistered data directories do not create any files', async t => {
  const root = isolatedDirectory(t);
  const active = addVault(root, 'research', '研究内容');
  const studio = new StudioVaults({ dataDir: active.dataDir });
  assert.equal(validateVaultName('  文献  '), '文献');
  for (const bad of [null, '', '../out', '..', 'one/two', 'bad\u202e', 'bad\nname', '一'.repeat(49)]) {
    await assert.rejects(studio.create(bad, profile()), { code: 'VAULT_NAME_INVALID' });
    await assert.rejects(studio.createEmpty(bad), { code: 'VAULT_NAME_INVALID' });
  }
  await assert.rejects(studio.create('Wrong bundle', { schema: 'openbot.fleet/1' }), { code: 'UNSUPPORTED_META_PROFILE_SCHEMA' });
  const scratch = path.join(root, 'standalone-test-profile');
  fs.mkdirSync(scratch, { mode: 0o700 });
  const separated = new StudioVaults({ dataDir: scratch });
  assert.deepEqual(separated.list(), { ok: true, canCreate: false, items: [{ vaultId: '@current', vaultName: '当前资料库', current: true }] });
  await assert.rejects(separated.create('Foreign', profile()), { code: 'VAULT_CREATE_UNAVAILABLE' });
  await assert.rejects(separated.createEmpty('Foreign'), { code: 'VAULT_CREATE_UNAVAILABLE' });
  assert.deepEqual(fs.readdirSync(root).sort(), ['research', 'standalone-test-profile']);
});
