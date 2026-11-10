'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { openAgentPluginManager, discoverPreparationNode } = require('../src/agent-plugin-manager');
const { validateToolSchemas } = require('../src/dsh-plugin-inspect.cjs');

async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hub-install-')));
  const home = path.join(root, 'manager'), bundle = path.join(root, 'package');
  fs.mkdirSync(bundle, { mode: 0o700 });
  const privateFile = path.join(root, 'not-for-inspection');
  fs.writeFileSync(privateFile, 'local-only', { mode: 0o600 });
  const packageName = 'openbot-hub-install-fixture', version = '1.0.0';
  fs.writeFileSync(path.join(bundle, 'package.json'), JSON.stringify({ name: packageName, version, type: 'module',
    main: './index.js', exports: { '.': './index.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  fs.writeFileSync(path.join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'hub-inspection-fixture', name: packageName }] }]));
  fs.writeFileSync(path.join(bundle, 'index.js'), `
import fs from 'node:fs';
export const name = 'hub-inspection-fixture';
export const inject = ['tools'];
export async function apply(ctx) {
  if (process.env.OPENBOT_MODEL_TEST_TOKEN) throw new Error('The environment inherited a credential');
  if (process.platform === 'darwin') {
    let read = false;
    try { fs.readFileSync(${JSON.stringify(privateFile)}); read = true; } catch (_) {}
    if (read) throw new Error('The inspection was allowed to read outside its fence');
  }
  ctx.tools.register({ name: 'fixture_counter', description: 'Fixture counter',
    parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
    output: { schema: { type: 'integer' }, render: (_a, x) => [{ type: 'text', text: String(x) }] },
    async execute() { process.exit(42); }
  });
}`);
  const archive = path.join(root, 'bundle.tgz');
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', root, 'package']);
  const tarball = fs.readFileSync(archive);
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
  const tarballUrl = 'https://registry.npmjs.org/openbot-hub-install-fixture/-/fixture.tgz';
  const indexUrl = 'https://dsh.fish/api/v1/artifacts/openbot-hub-install-fixture/install-plan';
  const indexDocument = { format: 1, title: 'DSH Hub resolved plan', plugins: [{ name: packageName, versions: [{
    version, publishTimestamp: 1, source: { type: 'npm', registry: 'https://registry.npmjs.org/' }, engines: { dsh: '0.2.1-rc.2' },
  }] }] };
  let prepares = 0, manager;
  const downloads = [];
  const preparationNode = discoverPreparationNode();
  const options = { home, timeoutMs: 15000,
    prepareBundle: async ({ market, indexUrl, packageName, version, signal }) => {
      prepares++;
      const prevExecPath = process.execPath;
      process.execPath = preparationNode;
      try {
        return await market.prepare({ indexUrl, packageName, version, signal });
      } finally {
        process.execPath = prevExecPath;
      }
    },
    fetchImpl: async (address, options) => {
      downloads.push(address);
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      if (address === `https://registry.npmjs.org/${packageName}/${version}`) return Response.json({ name: packageName, version, dist: { tarball: tarballUrl, integrity } });
      if (address === tarballUrl) return new Response(tarball);
      assert.fail('Unexpected network request: ' + address);
    } };
  t.after(async () => { await manager?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { home, options, root, downloads, integrity, selection: { indexUrl, indexDocument, packageName, version, id: 'fixture-hub' },
    get prepares() { return prepares; },
    async open() { await manager?.close(); manager = null; manager = await openAgentPluginManager(options); return manager; } };
}

test('resolved installation uses the exact snapshot, discovers DSH tools under approval, and restores the admission', { timeout: 45000 }, async t => {
  const f = await fixture(t), manager = await f.open(), phases = [];
  const savedEnv = process.env.OPENBOT_MODEL_TEST_TOKEN;
  process.env.OPENBOT_MODEL_TEST_TOKEN = 'fixture-secret';
  t.after(() => { if (savedEnv === undefined) delete process.env.OPENBOT_MODEL_TEST_TOKEN; else process.env.OPENBOT_MODEL_TEST_TOKEN = savedEnv; });
  const result = await manager.installResolved(f.selection, { authorize: async stage => { phases.push(stage); return true; } });
  assert.deepEqual(phases.map(s => s.phase), ['prepare', 'admit', 'commit']);
  assert.equal(phases[1].inspectRunsPluginCode, true);
  assert.deepEqual(phases.slice(0, 2).map(s => s.capabilities), [[], []]);
  assert.deepEqual(phases[2].toolSchemas, result.toolSchemas);
  assert.deepEqual(result.toolSchemas, [{ name: 'fixture_counter', description: 'Fixture counter',
    parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] } }]);
  assert.deepEqual(result.capabilities, [{ id: 'fixture-hub.plugin-tools', title: f.selection.packageName, tools: ['fixture_counter'] }]);
  assert.equal(result.enabled, false);
  assert.equal(result.source.indexUrl, f.selection.indexUrl);
  assert.equal(result.source.integrity, f.integrity);
  assert.equal(f.downloads.length, 2);
  assert(!f.downloads.includes(f.selection.indexUrl));
  assert(!JSON.stringify(result).includes(f.root));
  const snapshot = JSON.stringify(f.selection.indexDocument);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  assert.equal(result.source.indexSha256, digest);
  const snapshotFile = path.join(f.home, 'resolved-indexes', digest + '.json');
  assert.equal(fs.readFileSync(snapshotFile, 'utf8'), snapshot);
  const reopened = await f.open();
  assert.deepEqual(reopened.catalogView().plugins[0].toolSchemas, result.toolSchemas);
  assert.deepEqual(reopened.getCatalog()[0].toolSchemas, result.toolSchemas);
  const detached = reopened.getCatalog();
  detached[0].toolSchemas[0].description = 'tampered caller copy';
  assert.deepEqual(reopened.getCatalog()[0].toolSchemas, result.toolSchemas);
  fs.appendFileSync(snapshotFile, ' ');
  assert.throws(() => reopened.getCatalog(), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
});

test('resolved authorization and fixed-source failures do not run the inspection or admit a plugin', { timeout: 30000 }, async t => {
  const f = await fixture(t), manager = await f.open();
  const inspect = async () => assert.fail('Inspection must not run before admission authorization');
  await assert.rejects(manager.installResolved({ ...f.selection, indexUrl: 'https://other.example/api/v1/artifacts/id/install-plan' }, { authorize: () => true, inspect }), { code: 'PLUGIN_SETTINGS_INVALID' });
  await assert.rejects(manager.installResolved({ ...f.selection, capabilities: [] }, { authorize: () => true, inspect }), { code: 'PLUGIN_SETTINGS_INVALID' });
  await assert.rejects(manager.installResolved(f.selection, { authorize: () => false, inspect }), { code: 'PLUGIN_APPROVAL_REQUIRED' });
  assert.equal(f.prepares, 0);
  await assert.rejects(manager.installResolved(f.selection, { authorize: ({ phase }) => phase === 'prepare', inspect }), { code: 'PLUGIN_APPROVAL_REQUIRED' });
  assert.equal(f.prepares, 1);
  assert.deepEqual(manager.catalogView().plugins, []);
});

test('inspection rejects reserved tool names, duplicates, and unsupported arguments before admission', () => {
  const schema = name => ({ name, description: 'Fixture', parameters: { type: 'object' } });
  for (const tools of [[schema('openbot_policy_execute')], [schema('hub_install')], [schema('bash')], [schema('fixture'), schema('fixture')],
    [{ ...schema('fixture'), parameters: { type: 'object', $ref: '#/outside' } }]]) {
    assert.throws(() => validateToolSchemas(tools), { code: 'PLUGIN_TOOL_SCHEMA_INVALID' });
  }
});

test('Git staging skips fetching only explicitly optional peers without dependencies or a source lock', { timeout: 30000 }, async t => {
  const { gzipSync } = require('node:zlib');
  const { prepareGit } = require('../src/agent-plugin-git.cjs');
  const { resolveDshRuntimeModule } = require('../src/dsh-module');
  const runtimeModule = resolveDshRuntimeModule('@openbot/bot-agent-runtime');
  const runtime = await import(runtimeModule);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hub-git-peers-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = 'git-optional-peer-fixture', version = '1.0.0';
  const manifest = { name, version, type: 'module', main: './index.js',
    engines: { dsh: '0.2.1-rc.2' }, dsh: { bundle: { patch: './cordis.patch.yml' } } };
  const key = '@deepseek-ai/dsh-tools';
  const source = { type: 'git', url: 'https://github.com/openbot-test/optional-peer', commit: '4'.repeat(40) };
  const archiveUrl = 'https://codeload.github.com/openbot-test/optional-peer/tar.gz/' + source.commit;
  const indexUrl = 'https://dsh.fish/api/v1/artifacts/git-optional-peer-fixture/install-plan';
  const market = { list: async () => ({ indexSha256: '1'.repeat(64), plugins: [{ name, versions: [{ version, compatible: true, source }] }] }) };
  function archive(pkg) {
    const files = [['pax_global_header', '52 comment=' + source.commit + '\n', 'g'],
      ['repo/package.json', JSON.stringify(pkg), '0'], ['repo/cordis.patch.yml', '[]', '0'],
      ['repo/index.js', 'export function apply() {}', '0']];
    const records = files.flatMap(([name, text, type]) => {
      const header = Buffer.alloc(512), bytes = Buffer.from(text);
      header.write(name); header.write(bytes.length.toString(8).padStart(11, '0'), 124);
      header.fill(32, 148, 156); header.write(type, 156); header.write('ustar', 257);
      header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(7, '0'), 148);
      return [header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512)];
    });
    return gzipSync(Buffer.concat([...records, Buffer.alloc(1024)]));
  }
  function prepare(label, patch) {
    const pkg = { ...manifest, ...patch };
    return prepareGit({ market, indexUrl, packageName: name, version, storeRoot: path.join(root, label), runtime, runtimeModule,
      fetchImpl: async (url, options) => { assert.equal(url, archiveUrl); assert.equal(options.redirect, 'error'); return new Response(archive(pkg)); } });
  }
  const peerDependencies = { [key]: '0.2.1-rc.2' }, peerDependenciesMeta = { [key]: { optional: true } };
  const receipt = await prepare('optional', { peerDependencies, peerDependenciesMeta });
  const lock = JSON.parse(fs.readFileSync(path.join(receipt.bundlePath, 'package-lock.json'), 'utf8'));
  assert.deepEqual(lock.packages, { '': { name, version, peerDependencies, peerDependenciesMeta } });
  assert(!fs.existsSync(path.join(receipt.bundlePath, 'node_modules')));
  await assert.rejects(prepare('required', { peerDependencies }), { code: 'PLUGIN_GIT_DEPENDENCIES' });
  await assert.rejects(prepare('explicit-false', { peerDependencies, peerDependenciesMeta: { [key]: { optional: false } } }), { code: 'PLUGIN_GIT_DEPENDENCIES' });
  await assert.rejects(prepare('dependency', { peerDependencies, peerDependenciesMeta, dependencies: { test: '1.0.0' } }), { code: 'PLUGIN_GIT_DEPENDENCIES' });
  await assert.rejects(prepare('optional-dependency', { peerDependencies, peerDependenciesMeta, optionalDependencies: { test: '1.0.0' } }), { code: 'PLUGIN_GIT_DEPENDENCIES' });
  await assert.rejects(prepare('incompatible', { peerDependencies: { [key]: '0.1.0' }, peerDependenciesMeta }), { code: 'PLUGIN_VERSION_UNAVAILABLE' });
  await assert.rejects(prepare('incompatible-runtime-dependency', { dependencies: { [key]: '0.1.0' } }), { code: 'PLUGIN_VERSION_UNAVAILABLE' });
  await assert.rejects(prepare('malicious', { peerDependencies: { [key]: 'file:../../private' }, peerDependenciesMeta }), { code: 'PLUGIN_GIT_INVALID' });
});
