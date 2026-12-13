'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CodexHomeBridge, cliEnvironment } = require('../src/codexhome-bridge');
const { validateCodexHome } = require('../src/codex-workspace-executor');
const binary = path.resolve(__dirname, '../vendor/codexhome-manager/bin/darwin-arm64/codexhome');
const supported = process.platform === 'darwin' && process.arch === 'arm64';
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'bridge-')));
  const userHome = path.join(dir, 'user'); fs.mkdirSync(userHome);
  const home = path.join(dir, 'application'); fs.mkdirSync(home);
  const registryPath = path.join(userHome, 'registry.json'), managedRoot = path.join(home, 'managed');
  const launches = [];
  const options = { home, userHome, registryPath, managedRoot, bin: binary, env: { PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'ambient-secret' },
    spawnChild: (bin, args, opts) => { launches.push({ bin, args: [...args], options: opts }); return spawn(bin, args, opts); } };
  const bridge = new CodexHomeBridge(options);
  t.after(async () => { await bridge.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, bridge, options, registryPath, managedRoot, launches };
}

test('real vendored CLI lists isolated registry and previews create without changing disk, then applies exactly once', { skip: !supported }, async t => {
  const x = fixture(t);
  assert.equal(x.bridge.available(), true);
  assert.deepEqual(await x.bridge.list(), { revision: 0, homes: [] });
  assert.equal(fs.existsSync(x.registryPath), false);
  const beforePreview = { user: fs.readdirSync(x.options.userHome), app: fs.readdirSync(x.options.home) };
  const plan = await x.bridge.plan({ kind: 'create', alias: 'Research', label: 'Research Home' });
  assert.deepEqual({ user: fs.readdirSync(x.options.userHome), app: fs.readdirSync(x.options.home) }, beforePreview);
  assert.equal(plan.alias, '@research'); assert.equal(plan.path, path.join(x.managedRoot, 'research'));
  assert.equal(fs.existsSync(plan.path), false); assert.equal(fs.existsSync(x.registryPath), false);
  const applied = await x.bridge.apply(plan.id);
  assert.match(applied.homeId, /^[a-f0-9]{12}$/); assert.equal(applied.revision, 1);
  const listing = await x.bridge.list(); assert.equal(listing.revision, 1); assert.equal(listing.homes.length, 1);
  assert.equal(listing.homes[0].path, plan.path); assert.equal(listing.homes[0].alias, '@research');
  assert.equal(fs.statSync(plan.path).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(plan.path).sort(), ['config.toml', 'hooks', 'rules', 'skills']);
  assert.equal(fs.existsSync(path.join(plan.path, 'auth.json')), false);
  const descriptor = await x.bridge.resolveHome(applied.homeId);
  assert.equal(descriptor.credentialStore, 'file'); assert.equal(descriptor.path, plan.path); assert.match(descriptor.identity, /^\d+:\d+$/);
  await assert.rejects(x.bridge.apply(plan.id), { code: 'CODEXHOME_PLAN_EXPIRED' });
  assert(x.launches.every(call => call.bin === fs.realpathSync(binary) && call.args[0] === '--registry' && call.args[1] === x.registryPath));
  assert(x.launches.every(call => call.options.env.HOME === x.options.userHome && call.options.env.OPENAI_API_KEY === undefined));
});

test('registry revision changes invalidate a retained preview before mutation', { skip: !supported }, async t => {
  const x = fixture(t);
  const stale = await x.bridge.plan({ kind: 'create', alias: '@first' });
  const other = await x.bridge.plan({ kind: 'create', alias: '@second' }); await x.bridge.apply(other.id);
  await assert.rejects(x.bridge.apply(stale.id), { code: 'CODEXHOME_PLAN_CHANGED' });
  assert.equal(fs.existsSync(stale.path), false);
  const listing = await x.bridge.list(); assert.equal(listing.revision, 1); assert.deepEqual(listing.homes.map(h => h.alias), ['@second']);
});

test('duplicate aliases are rejected; importing is non-destructive and never exposes auth contents', { skip: !supported }, async t => {
  const x = fixture(t), imported = path.join(x.dir, 'existing'); fs.mkdirSync(imported);
  const secret = 'fixture-credential-never-return-91fc73';
  fs.writeFileSync(path.join(imported, 'auth.json'), JSON.stringify({ api_key: secret }));
  fs.writeFileSync(path.join(imported, 'config.toml'), 'model = "fixture-model"\n');
  const before = new Map(fs.readdirSync(imported).map(name => [name, fs.readFileSync(path.join(imported, name))]));
  const plan = await x.bridge.plan({ kind: 'import', alias: '@existing', path: imported, label: 'Imported account' });
  assert.equal(fs.existsSync(x.registryPath), false);
  const applied = await x.bridge.apply(plan.id), listing = await x.bridge.list();
  assert.equal(listing.homes[0].hasAuth, true); assert.equal(listing.homes[0].hasConfig, true);
  const descriptor = await x.bridge.resolveHome(applied.homeId); assert.equal(descriptor.credentialStore, undefined);
  const scan = await x.bridge.scan();
  for (const value of [plan, applied, listing, descriptor, scan, JSON.parse(fs.readFileSync(x.registryPath, 'utf8'))]) assert(!JSON.stringify(value).includes(secret));
  assert.deepEqual(fs.readdirSync(imported).sort(), [...before.keys()].sort());
  for (const [name, bytes] of before) assert.deepEqual(fs.readFileSync(path.join(imported, name)), bytes);
  await assert.rejects(x.bridge.plan({ kind: 'create', alias: '@existing' }), { code: 'CODEXHOME_REJECTED' });
  assert.equal(fs.existsSync(path.join(x.managedRoot, 'existing')), false);
  await assert.rejects(x.bridge.plan({ kind: 'import', alias: '@duplicate', path: imported }), { code: 'CODEXHOME_REJECTED' });
  assert.equal((await x.bridge.list()).homes.length, 1);
});

test('saved directory identity rejects replacement and registry lookup refuses a symlink replacement', { skip: !supported }, async t => {
  const x = fixture(t); const plan = await x.bridge.plan({ kind: 'create', alias: '@identity' });
  const { homeId } = await x.bridge.apply(plan.id), original = await x.bridge.resolveHome(homeId);
  fs.renameSync(original.path, original.path + '-old'); fs.mkdirSync(original.path);
  await assert.rejects(async () => validateCodexHome(original), { code: 'CODEX_HOME_CHANGED' });
  await assert.rejects(x.bridge.resolveHome(homeId), { code: 'CODEXHOME_UNAVAILABLE' });
  fs.cpSync(original.path + '-old', original.path, { recursive: true });
  const replacement = await x.bridge.resolveHome(homeId); assert.notEqual(replacement.identity, original.identity);
  assert.throws(() => validateCodexHome(original), { code: 'CODEX_HOME_CHANGED' });
  fs.rmSync(original.path, { recursive: true }); fs.symlinkSync(original.path + '-old', original.path);
  await assert.rejects(x.bridge.resolveHome(homeId), error => ['CODEXHOME_SOURCE_CHANGED', 'CODEXHOME_UNAVAILABLE', 'CODEXHOME_REJECTED'].includes(error.code));
});

test('narrow Home plans reject unsupported fields and aliases before launching anything', async t => {
  const x = fixture(t);
  for (const input of [{ kind: 'delete', alias: '@valid' }, { kind: 'create', alias: '@valid', command: 'run' },
    { kind: 'create', alias: '@valid;whoami' }, { kind: 'import', alias: '@valid', path: 'relative' },
    { kind: 'create', alias: '@valid', path: '/unexpected-target' }, { kind: 'create', alias: '@valid', label: 1 },
    { kind: 'create', alias: '@valid', label: {} }, { kind: 'create', alias: '@valid', [Symbol('unexpected')]: true }]) {
    await assert.rejects(x.bridge.plan(input), { code: 'CODEXHOME_INVALID_INPUT' });
  }
  assert.equal(x.launches.length, 0);
  assert.deepEqual(cliEnvironment('/isolated', '/isolated/registry', { PATH: '/bin', OPENAI_API_KEY: 'hidden', RANDOM_SECRET: 'hidden' }),
    { HOME: '/isolated', USERPROFILE: '/isolated', PATH: '/bin', LANG: 'en_US.UTF-8', CODEXHOME_REGISTRY: '/isolated/registry' });
});

test('an import preview pins directory identity even if a replacement has identical contents', { skip: !supported }, async t => {
  const x = fixture(t), imported = path.join(x.dir, 'import-target'); fs.mkdirSync(imported);
  fs.writeFileSync(path.join(imported, 'config.toml'), 'model = "fixture-model"\n');
  const plan = await x.bridge.plan({ kind: 'import', alias: '@pinned', path: imported });
  fs.renameSync(imported, imported + '-old'); fs.cpSync(imported + '-old', imported, { recursive: true });
  await assert.rejects(x.bridge.apply(plan.id), { code: 'CODEXHOME_PLAN_CHANGED' });
  assert.equal(fs.existsSync(x.registryPath), false);
});

test('plan rejects accessors before reading caller-supplied field values', async t => {
  const x = fixture(t), input = { kind: 'create' };
  Object.defineProperty(input, 'alias', { enumerable: true, get: () => { throw new Error('accessor was evaluated'); } });
  await assert.rejects(x.bridge.plan(input), { code: 'CODEXHOME_INVALID_INPUT' });
  assert.equal(x.launches.length, 0);
});

test('default managed Homes stay outside strict business-profile archives and preserve native helper links', { skip: !supported }, async t => {
  const x = fixture(t), bridge = new CodexHomeBridge({ ...x.options, managedRoot: undefined });
  t.after(() => bridge.close());
  const { prepareUnifiedProfile, archiveUnifiedProfileOnClose, businessInventory } = require('../src/unified-workspace-profile');
  const { verifyArchive } = require('../src/unified-workspace-recovery');
  const { DatabaseSync } = require('node:sqlite');
  const home = x.options.home;
  fs.writeFileSync(path.join(home, 'bots.json'), '{}');
  await prepareUnifiedProfile({ home, isBoundaryHeld: () => true });
  fs.mkdirSync(path.join(home, 'unified-workspace'));
  const db = new DatabaseSync(path.join(home, 'unified-workspace/workspace.db'));
  db.exec("PRAGMA user_version=1; CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES('preserved')"); db.close();
  const plan = await bridge.plan({ kind: 'create', alias: '@archived' }); await bridge.apply(plan.id);
  assert.equal(path.dirname(plan.path), home + '.codex-homes');
  fs.symlinkSync('/bin/sh', path.join(plan.path, 'native-helper'));
  fs.writeFileSync(path.join(plan.path, 'auth.json'), 'SYNTHETIC_AUTH_NOT_BUSINESS_DATA');
  const archive = await archiveUnifiedProfileOnClose({ home, isBoundaryHeld: () => true });
  assert.equal((await verifyArchive({ archiveDirectory: archive.archiveDirectory })).valid, true);
  assert.equal(fs.readlinkSync(path.join(plan.path, 'native-helper')), '/bin/sh');
  assert.equal(fs.readFileSync(path.join(plan.path, 'auth.json'), 'utf8'), 'SYNTHETIC_AUTH_NOT_BUSINESS_DATA');
  assert.equal(fs.existsSync(path.join(archive.archiveDirectory, 'data/profile.codex-homes')), false);
  fs.symlinkSync('/bin/sh', path.join(home, 'forbidden-business-link'));
  assert.throws(() => businessInventory(home), 'the existing business-profile boundary stays strict');
});
