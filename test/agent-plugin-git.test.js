'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { openAgentPluginManager, discoverPreparationNode } = require('../src/agent-plugin-manager');
const { prepareGit, selectedFiles } = require('../src/agent-plugin-git.cjs');
const { resolveDshRuntimeModule } = require('../src/dsh-module');

function tar(entries) {
  const blocks = [];
  for (const [name, content, type = '0'] of entries) {
    const bytes = Buffer.from(content || ''); const header = Buffer.alloc(512);
    const field = (offset, size, value) => header.write(String(value), offset, Math.min(size, Buffer.byteLength(String(value))), 'utf8');
    const octal = (offset, size, value) => field(offset, size, value.toString(8).padStart(size - 1, '0'));
    field(0, 100, name); octal(100, 8, 0o600); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, type === '5' ? 0 : bytes.length);
    octal(136, 12, 0); header.fill(32, 148, 156); field(156, 1, type); field(257, 6, 'ustar\0'); field(263, 2, '00');
    octal(148, 8, header.reduce((a, b) => a + b, 0)); blocks.push(header);
    if (type !== '5') { blocks.push(bytes); blocks.push(Buffer.alloc((512 - bytes.length % 512) % 512)); }
  }
  blocks.push(Buffer.alloc(1024)); return zlib.gzipSync(Buffer.concat(blocks));
}

async function fixture(t) {
  const runtime = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-git-plugin-')));
  const home = path.join(dir, 'home'), profiles = path.join(dir, 'profiles');
  const name = '@openbot-test/git-plugin', version = '1.0.0', commit = 'a'.repeat(40);
  const source = { type: 'git', url: 'https://github.com/harzva/dsh-git-fixture', commit, path: 'plugins/example' };
  const archiveUrl = `https://codeload.github.com/harzva/dsh-git-fixture/tar.gz/${commit}`;
  const root = 'dsh-git-fixture-' + commit;
  const archive = tar([
    ['pax_global_header', `52 comment=${commit}\n`, 'g'],
    [root + '/', '', '5'], [root + '/plugins/', '', '5'], [root + '/plugins/example/', '', '5'],
    [root + '/plugins/example/package.json', JSON.stringify({ name, version, type: 'module', dsh: { bundle: { patch: './cordis.patch.yml' } }, scripts: { postinstall: "node -e \"require('fs').writeFileSync('SCRIPT_RAN','yes')\"" } })],
    [root + '/plugins/example/cordis.patch.yml', JSON.stringify([{ insert: [{ id: 'git_fixture', name: './fixture.js' }] }])],
    [root + '/plugins/example/fixture.js', "export const name='git-fixture'; export function apply() {}\n"]
  ]);
  const indexUrl = 'https://market.example.test/index.json';
  const index = { format: 1, title: 'Git source fixture', plugins: [{ name, versions: [{ version, publishTimestamp: 1, source }] }] };
  const fetchImpl = async url => {
    if (url === indexUrl) return Response.json(index);
    if (url === archiveUrl) return new Response(archive);
    throw new Error('Unexpected fetch ' + url);
  };
  let prepares = 0;
  const options = { home, profileRoots: [profiles], runtime, fetchImpl,
    prepareBundle: async ({ market, indexUrl, packageName, version, storeRoot, signal }) => {
      prepares++;
      return prepareGit({ market, indexUrl, packageName, version, storeRoot, runtime, fetchImpl, signal, timeoutMs: 15000 });
    } };
  let manager = await openAgentPluginManager(options);
  t.after(async () => { await manager.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  const selection = { indexUrl, packageName: name, version, id: 'git.fixture', capabilities: [{ id: 'git.read', title: 'Git read', tools: ['git_read'] }] };
  return { dir, home, profiles, runtime, source, archive, index, selection, options, get manager() { return manager; }, get prepares() { return prepares; },
    async reopen() { await manager.close(); manager = await openAgentPluginManager(options); } };
}

test('Git source installs a pinned, disabled artifact through official index and profile admission', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const listing = await f.manager.list({ indexUrl: f.selection.indexUrl });
  assert.equal(listing.plugins[0].versions[0].source.type, 'git');
  assert.equal(listing.plugins[0].versions[0].source.commit, f.source.commit);
  await assert.rejects(f.manager.install(f.selection), { code: 'PLUGIN_APPROVAL_REQUIRED' }); assert.equal(f.prepares, 0);
  const phases = []; const admitted = await f.manager.install(f.selection, { authorize: async request => { phases.push(request.phase); assert.equal(request.git.commit, f.source.commit); return true; } });
  assert.deepEqual(phases, ['prepare', 'admit', 'commit']);
  assert.equal(admitted.enabled, false); assert.equal(admitted.source.git.commit, f.source.commit);
  assert.equal(admitted.source.archiveSha256.length, 64);
  const bundle = f.manager.getCatalog()[0].bundlePath;
  assert.equal(fs.existsSync(path.join(bundle, 'SCRIPT_RAN')), false);
  const configured = await f.manager.configure({ rootDir: f.profiles, botId: 'git_bot', expectedRevision: null, plugins: [{ id: f.selection.id }] });
  assert.deepEqual(configured.allowedTools, ['git_read']);
  await f.reopen();
  assert.deepEqual((await f.manager.inspect({ rootDir: f.profiles, botId: 'git_bot' })).allowedTools, ['git_read']);
  fs.appendFileSync(path.join(bundle, 'fixture.js'), '\n// altered');
  assert.throws(() => f.manager.getCatalog(), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
});

test('Git receipt rejects archive tampering at restart', { timeout: 30000 }, async t => {
  const f = await fixture(t); await f.manager.install(f.selection, { authorize: async () => true });
  const receipt = JSON.parse(fs.readFileSync(path.join(f.home, 'catalog.json'))).records[0].receipt;
  await f.manager.close(); fs.appendFileSync(path.join(receipt.artifactDir, 'archive.tgz'), 'changed');
  await assert.rejects(openAgentPluginManager(f.options), { code: 'PLUGIN_GIT_CHANGED' });
});

test('preparing another approved Git entry reuses the verified artifact store', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const first = await f.manager.install(f.selection, { authorize: async () => true });
  const second = await f.manager.install({ ...f.selection, id: 'git.fixture.second', capabilities: [{ id: 'git.second', title: 'Second Git read', tools: ['git_second'] }] }, { authorize: async () => true });
  assert.equal(first.source.archiveSha256, second.source.archiveSha256);
  assert.equal(f.manager.getCatalog().length, 2);
  await f.reopen(); assert.equal(f.manager.getCatalog().length, 2);
});

test('Git archive parser rejects traversal, symlinks and file parents', () => {
  const prefix = 'repo-' + 'a'.repeat(40) + '/';
  assert.throws(() => selectedFiles(tar([[prefix + 'package.json', '{}'], [prefix + '../escape', 'bad']]), ''), { code: 'PLUGIN_GIT_INVALID' });
  assert.throws(() => selectedFiles(tar([[prefix + 'package.json', '{}'], [prefix + 'link', 'elsewhere', '2']]), ''), { code: 'PLUGIN_GIT_INVALID' });
  assert.throws(() => selectedFiles(tar([[prefix + 'package.json', '{}'], [prefix + 'file', 'x'], [prefix + 'file/child', 'x']]), ''), { code: 'PLUGIN_GIT_INVALID' });
  assert.throws(() => selectedFiles(tar([['pax_global_header', `52 comment=${'a'.repeat(40)}\n`, 'g'], [prefix + 'package.json', '{}']]), '', 'b'.repeat(40)), { code: 'PLUGIN_GIT_COMMIT_MISMATCH' });
});

test('failing npm ci rejects cleanly and leaves no admitted Git artifact', { timeout: 20000 }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-git-npm-failure-')));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const commit = 'a'.repeat(40), name = '@openbot-test/invalid-lock', version = '1.0.0';
  const source = { type: 'git', url: 'https://github.com/harzva/dsh-git-fixture', commit };
  const root = 'dsh-git-fixture-' + commit;
  const archive = tar([
    ['pax_global_header', `52 comment=${commit}\n`, 'g'],
    [root + '/package.json', JSON.stringify({ name, version, dependencies: { '@openbot-test/missing-dependency': '1.0.0' }, dsh: { bundle: { patch: './cordis.patch.yml' } } })],
    [root + '/package-lock.json', JSON.stringify({ name, version, lockfileVersion: 3, packages: { '': { name, version, dependencies: { '@openbot-test/missing-dependency': '1.0.0' } } } })],
    [root + '/cordis.patch.yml', '[]']
  ]);
  // Production preparation uses a discovered Node/npm pair, not Electron or
  // the test runner's possibly npm-less embedded Node binary.
  const node = discoverPreparationNode();
  const input = { name, version, source, storeRoot: path.join(dir, 'prepared'), archive: archive.toString('base64'),
    module: require.resolve('../src/agent-plugin-git.cjs'), runtimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime') };
  const code = `(async()=>{const i=JSON.parse(process.argv[1]);
    const market={list:async()=>({indexSha256:'b'.repeat(64),plugins:[{name:i.name,versions:[{version:i.version,source:i.source,compatible:true}]}]})};
    try{await require(i.module).prepareGit({market,indexUrl:'https://market.example.test/index.json',packageName:i.name,version:i.version,
      storeRoot:i.storeRoot,runtime:await import(i.runtimeModule),fetchImpl:async()=>new Response(Buffer.from(i.archive,'base64')),timeoutMs:15000});
      process.stdout.write(JSON.stringify({ok:true}));}
    catch(error){process.stdout.write(JSON.stringify({code:error.code,message:error.message}));}})().catch(()=>process.exitCode=1);`;
  const { stdout } = await promisify(execFile)(node, ['-e', code, JSON.stringify(input)], { timeout: 18000,
    env: { PATH: path.dirname(node) + ':/usr/bin:/bin', TMPDIR: dir, HOME: dir }, maxBuffer: 65536 });
  assert.equal(JSON.parse(stdout).code, 'PLUGIN_GIT_DEPENDENCIES');
  assert.equal(fs.readdirSync(path.join(dir, 'prepared', 'artifacts')).length, 0);
});
