'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { openAgentPluginManager, discoverPreparationNode, prepareInNode } = require('../src/agent-plugin-manager');
const { resolveDshRuntimeModule } = require('../src/dsh-module');

// npm scripts deliberately select the app's bundled Node, which has no
// sibling npm. Production prepares under a separately discovered trusted
// Node/npm pair. This first-party fixture uses the same execution boundary,
// replacing only HTTPS responses with our own inert tarball and index.
const PREPARE_FIXTURE = String.raw`
'use strict';
(async () => {
  const input = JSON.parse(process.argv[1]);
  const tarball = require('node:fs').readFileSync(input.archive);
  const { DshMarketplace } = await import(input.runtimeModule);
  const fetchImpl = async url => {
    if (url === input.indexUrl) return Response.json(input.index);
    if (url === 'https://registry.npmjs.org/' + encodeURIComponent(input.packageName) + '/' + input.version)
      return Response.json({ name: input.packageName, version: input.version,
        dist: { tarball: input.tarballUrl, integrity: input.integrity } });
    if (url === input.tarballUrl) return new Response(tarball);
    throw new Error('Unexpected controlled fixture request');
  };
  const market = new DshMarketplace({ indexes: [input.indexUrl], registry: 'https://registry.npmjs.org/',
    storeRoot: input.storeRoot, fetchImpl, timeoutMs: 15000 });
  const receipt = await market.prepare({ indexUrl: input.indexUrl, packageName: input.packageName, version: input.version });
  process.stdout.write(JSON.stringify(receipt));
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

const WORKBENCH_PARAMETERS = { type: 'object', properties: { key: { type: 'string' } },
  required: ['key'], additionalProperties: false };

async function fixture(t, { workbenchTools = false } = {}) {
  const runtime = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-agent-plugin-manager-')));
  const bundle = path.join(dir, 'package'); fs.mkdirSync(bundle, { mode: 0o700 });
  const packageName = '@openbot-test/agent-settings', version = '1.0.0';
  fs.writeFileSync(path.join(bundle, 'package.json'), JSON.stringify({ name: packageName, version, type: 'module', dsh: { bundle: { patch: './cordis.patch.yml' } },
    ...(workbenchTools ? { main: './fixture.js', exports: { '.': './fixture.js', './package.json': './package.json' } } : {}),
    scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'UNSAFE_LIFECYCLE\',\'bad\')"' } }));
  const plugin = workbenchTools ? `
export const name = 'controlled';
export const inject = ['tools'];
export function apply(ctx) {
  for (const name of ['controlled_read', 'controlled_unreviewed']) {
    ctx.tools.register({ name, description: 'Controlled read',
      parameters: ${JSON.stringify(WORKBENCH_PARAMETERS)},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { throw new Error('The inspector must never execute a tool'); }
    });
  }
}
` : "export const name='controlled'; export function apply() {}\n";
  fs.writeFileSync(path.join(bundle, 'fixture.js'), plugin);
  fs.writeFileSync(path.join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'controlled',
    name: workbenchTools ? packageName : './fixture.js' }] }]));
  const archive = path.join(dir, 'fixture.tgz'); await exec('/usr/bin/tar', ['-czf', archive, '-C', dir, 'package']);
  const tarball = fs.readFileSync(archive), integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
  const indexUrl = 'https://market.example.test/index.json', tarballUrl = 'https://registry.npmjs.org/controlled.tgz';
  const index = { format: 1, title: 'First-party controlled test', plugins: [{ name: packageName,
    versions: [{ version, publishTimestamp: 1, source: { type: 'npm', registry: 'https://registry.npmjs.org/' } }] }] };
  let prepares = 0;
  const fetchImpl = async url => {
    if (url === indexUrl) return Response.json(index);
    if (url === 'https://registry.npmjs.org/' + encodeURIComponent(packageName) + '/' + version) return Response.json({ name: packageName, version, dist: { tarball: tarballUrl, integrity } });
    if (url === tarballUrl) return new Response(tarball);
    throw new Error('Unexpected fixture network request ' + url);
  };
  const rootDir = path.join(dir, 'profiles'), home = path.join(dir, 'manager');
  const node = discoverPreparationNode(), prepareHome = path.join(dir, 'prepare-host-home');
  fs.mkdirSync(prepareHome, { mode: 0o700 });
  const options = { home, profileRoots: [rootDir], runtime, fetchImpl,
    prepareBundle: async ({ storeRoot, indexUrl, packageName, version, signal }) => {
      prepares++;
      const input = { storeRoot, indexUrl, packageName, version, archive, index, tarballUrl, integrity,
        runtimeModule: resolveDshRuntimeModule('@openbot/bot-agent-runtime') };
      const { stdout } = await exec(node, ['-e', PREPARE_FIXTURE, JSON.stringify(input)], {
        cwd: dir, signal, timeout: 20000, maxBuffer: 128 * 1024,
        env: { PATH: path.dirname(node) + ':/usr/bin:/bin', HOME: prepareHome, TMPDIR: prepareHome }
      });
      return JSON.parse(stdout);
    } };
  let manager = await openAgentPluginManager(options);
  t.after(async () => { await manager.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  const selection = { indexUrl, packageName, version, id: 'controlled.plugin', capabilities: [{ id: 'controlled.read', title: 'Controlled read', tools: ['controlled_read'] }] };
  return { dir, options, rootDir, selection, get prepares() { return prepares; }, get manager() { return manager; },
    async reopen() { await manager.close(); manager = await openAgentPluginManager(options); return manager; } };
}

test('remote installation requires concrete host approval before preparation and again before admission', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const listed = await f.manager.list({ indexUrl: f.selection.indexUrl });
  assert.equal(listed.plugins[0].versions[0].compatible, true);
  await assert.rejects(f.manager.install(f.selection), { code: 'PLUGIN_APPROVAL_REQUIRED' }); assert.equal(f.prepares, 0);
  const phases = [];
  await assert.rejects(f.manager.install(f.selection, { authorize: async info => { phases.push(info.phase); assert.equal(info.packageName, f.selection.packageName); return info.phase !== 'admit'; } }), { code: 'PLUGIN_APPROVAL_REQUIRED' });
  assert.deepEqual(phases, ['prepare', 'admit']); assert.equal(f.prepares, 1); assert.deepEqual(f.manager.getCatalog(), []);
  const beforeCommit = [];
  await assert.rejects(f.manager.install(f.selection, { authorize: async info => { beforeCommit.push(info.phase); return info.phase !== 'commit'; } }), { code: 'PLUGIN_APPROVAL_REQUIRED' });
  assert.deepEqual(beforeCommit, ['prepare', 'admit', 'commit']); assert.deepEqual(f.manager.getCatalog(), []);
  const admitted = await f.manager.install(f.selection, { authorize: async () => true });
  assert.equal(admitted.admitted, true); assert.equal(admitted.enabled, false); assert.equal(admitted.catalogRevision, 1);
  assert(!JSON.stringify(admitted).includes(f.dir));
  const entry = f.manager.getCatalog()[0]; assert.equal(entry.id, f.selection.id);
  assert.equal(Object.hasOwn(entry, 'toolSchemas'), false);
  assert.equal(fs.existsSync(path.join(entry.bundlePath, 'UNSAFE_LIFECYCLE')), false);
  assert.equal(fs.statSync(path.join(f.options.home, 'catalog.json')).mode & 0o777, 0o600);
  await assert.rejects(f.manager.install(f.selection, { authorize: async () => true }), { code: 'PLUGIN_ALREADY_ADMITTED' });
  await f.reopen(); assert.equal(f.manager.getCatalog()[0].sha256, entry.sha256);
});
test('a manual workbench install inspects only after approval and retains exact reviewed schemas across restart', { timeout: 45000 }, async t => {
  const f = await fixture(t, { workbenchTools: true });
  const panel = { id: 'reader', title: 'Reader', capabilityId: 'controlled.read',
    actions: [{ id: 'read', title: 'Read', tool: 'controlled_read' }] };
  const selection = { ...f.selection, workbench: { panels: [panel] } };
  const refusedPhases = [];
  await assert.rejects(f.manager.install(selection, {
    authorize(detail) { refusedPhases.push(detail); return detail.phase === 'prepare'; },
    inspect() { assert.fail('The inspector ran without approval to load plugin code'); },
  }), { code: 'PLUGIN_APPROVAL_REQUIRED' });
  assert.deepEqual(refusedPhases.map(detail => detail.phase), ['prepare', 'admit']);
  assert.equal(refusedPhases[1].inspectRunsPluginCode, true);
  assert.match(refusedPhases[1].bundleSha256, /^[a-f0-9]{64}$/);

  await assert.rejects(f.manager.install(selection, {
    authorize: () => true,
    inspect: () => [{ name: 'controlled_unreviewed', description: 'Unreviewed', parameters: WORKBENCH_PARAMETERS }],
  }), { code: 'PLUGIN_TOOL_SCHEMA_INVALID' });
  assert.deepEqual(f.manager.getCatalog(), []);

  const phases = [];
  await f.manager.install(selection, { authorize(detail) { phases.push(detail); return true; } });
  assert.deepEqual(phases.map(detail => detail.phase), ['prepare', 'admit', 'commit']);
  assert.equal(phases[1].inspectRunsPluginCode, true);
  assert.equal(phases[2].inspectRunsPluginCode, false);
  const schemas = [{ name: 'controlled_read', description: 'Controlled read', parameters: WORKBENCH_PARAMETERS }];
  assert.deepEqual(phases[2].toolSchemas, schemas);
  assert.deepEqual(f.manager.getCatalog()[0].toolSchemas, schemas);
  const ownerCatalogFile = path.join(f.options.home, 'catalog.json');
  const saved = JSON.parse(fs.readFileSync(ownerCatalogFile, 'utf8'));
  assert.deepEqual(saved.records[0].toolSchemas, schemas);
  assert.equal(Object.hasOwn(saved.records[0], 'indexSnapshotSha256'), false);

  await f.reopen();
  const runtimeCatalog = f.manager.getCatalog();
  assert.deepEqual(runtimeCatalog[0].toolSchemas, schemas);
  await f.manager.configure({ rootDir: f.rootDir, botId: 'workbench_bot', expectedRevision: null,
    plugins: [{ id: selection.id }] });
  const profiles = new f.options.runtime.BotProfileStore({ rootDir: f.rootDir, pluginCatalog: runtimeCatalog });
  const profile = await profiles.get('workbench_bot');
  assert.deepEqual(profile.allowedTools, ['controlled_read']);
  assert.deepEqual(profile.workbench.panels.map(({ id, actions }) => ({ id, actions })),
    [{ id: selection.id + '/reader', actions: panel.actions }]);

  await f.manager.close();
  saved.records[0].toolSchemas.push({ ...schemas[0], name: 'controlled_unreviewed' });
  fs.writeFileSync(ownerCatalogFile, JSON.stringify(saved));
  await assert.rejects(openAgentPluginManager(f.options), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
});
test('independent roots configure the official profiles with serialized compare-and-swap', { timeout: 30000 }, async t => {
  const f = await fixture(t); await f.manager.install(f.selection, { authorize: async () => true });
  assert.equal((await f.manager.inspect({ rootDir: f.rootDir, botId: 'same_class' })).revision, null);
  const aRoot = path.join(f.rootDir, 'space_a'), bRoot = path.join(f.rootDir, 'space_b');
  const a = await f.manager.configure({ rootDir: aRoot, botId: 'same_class', expectedRevision: null, plugins: [{ id: f.selection.id }] });
  const b = await f.manager.configure({ rootDir: bRoot, botId: 'same_class', expectedRevision: null, plugins: [] });
  assert.deepEqual(a.allowedTools, ['controlled_read']); assert.deepEqual(b.allowedTools, []);
  await assert.rejects(f.manager.configure({ rootDir: aRoot, botId: 'same_class', expectedRevision: a.revision, plugins: [] },
    { assertCurrent() { throw Object.assign(new Error('owned authority revoked'), { code: 'PLUGIN_APPROVAL_REQUIRED' }); } }), { code: 'PLUGIN_APPROVAL_REQUIRED' });
  assert.equal((await f.manager.inspect({ rootDir: aRoot, botId: 'same_class' })).revision, a.revision);
  await assert.rejects(f.manager.configure({ rootDir: aRoot, botId: 'same_class', expectedRevision: null, plugins: [] }), { code: 'STALE_REVISION' });
  const outcomes = await Promise.allSettled([1, 2].map(() => f.manager.configure({ rootDir: aRoot, botId: 'same_class', expectedRevision: a.revision, plugins: [] })));
  assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 1); assert.equal(outcomes.filter(value => value.status === 'rejected' && value.reason.code === 'STALE_REVISION').length, 1);
  assert.deepEqual((await f.manager.inspect({ rootDir: bRoot, botId: 'same_class' })).allowedTools, []);
  const config = await f.manager.getConfiguration({ rootDir: bRoot, botId: 'same_class' });
  assert.deepEqual(config.plugins, []);
  const compiled = await f.manager.ensureConfiguration({ rootDir: path.join(f.rootDir, 'conversation'), botId: 'same_class', configuration: config });
  const same = await f.manager.ensureConfiguration({ rootDir: path.join(f.rootDir, 'conversation'), botId: 'same_class', configuration: config });
  assert.equal(same.unchanged, true); assert.equal(same.revision, compiled.revision);
  await assert.rejects(f.manager.configure({ rootDir: path.join(f.dir, 'outside'), botId: 'same_class', expectedRevision: null, plugins: [] }), { code: 'PLUGIN_PROFILE_ROOT_DENIED' });
  await assert.rejects(f.manager.configure({ rootDir: aRoot, botId: 'same_class', expectedRevision: 'x'.repeat(64), plugins: [], authority: 'primary' }));
});
test('active official profile locks refuse changes and an admitted artifact mutation seals catalog access', { timeout: 30000 }, async t => {
  const f = await fixture(t); await f.manager.install(f.selection, { authorize: async () => true });
  const saved = await f.manager.configure({ rootDir: f.rootDir, botId: 'bot', expectedRevision: null, plugins: [{ id: f.selection.id }] });
  fs.writeFileSync(path.join(f.rootDir, 'bot/run.lock'), 'owned running fixture', { mode: 0o600 });
  await assert.rejects(f.manager.configure({ rootDir: f.rootDir, botId: 'bot', expectedRevision: saved.revision, plugins: [] }), { code: 'PROFILE_BUSY' });
  fs.unlinkSync(path.join(f.rootDir, 'bot/run.lock'));
  const entry = f.manager.getCatalog()[0]; fs.appendFileSync(path.join(entry.bundlePath, 'fixture.js'), '\n// changed after approval\n');
  assert.throws(() => f.manager.getCatalog(), /变化|changed|match|插件/);
  await assert.rejects(f.manager.inspect({ rootDir: f.rootDir, botId: 'bot' }), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
});
test('corrupt catalog, missing main with backup, and linked homes fail closed without overwriting', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-plugin-unsafe-'))); t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home'); fs.mkdirSync(home, { mode: 0o700 }); const file = path.join(home, 'catalog.json');
  fs.writeFileSync(file, 'bad owned catalog', { mode: 0o600 });
  await assert.rejects(openAgentPluginManager({ home }), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' }); assert.equal(fs.readFileSync(file, 'utf8'), 'bad owned catalog');
  fs.renameSync(file, file + '.bak'); await assert.rejects(openAgentPluginManager({ home }), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' }); assert.equal(fs.existsSync(file), false);
  const alias = path.join(dir, 'alias'); fs.symlinkSync(home, alias); await assert.rejects(openAgentPluginManager({ home: alias }), { code: 'PLUGIN_CATALOG_UNSAFE' });
});
test('unavailable preparation runtime is an explicit failure and creates no admitted catalog', async t => {
  const f = await fixture(t); await f.manager.close();
  const manager = await openAgentPluginManager({ ...f.options, prepareBundle: undefined, discoverNode: () => { throw Object.assign(new Error('owned no npm'), { code: 'PLUGIN_NPM_UNAVAILABLE' }); } });
  try { await assert.rejects(manager.install(f.selection, { authorize: async () => true }), { code: 'PLUGIN_NPM_UNAVAILABLE' }); assert.deepEqual(manager.getCatalog(), []); }
  finally { await manager.close(); }
  const node = discoverPreparationNode(); assert(path.isAbsolute(node)); assert(fs.existsSync(path.join(path.dirname(node), 'npm')));
});
test('versioned first-party Node helper upgrades without replacing a previous helper and rejects tampering', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-plugin-helper-'))); t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, 'prepare-helper.cjs'); fs.writeFileSync(legacy, 'previous owned helper\n', { mode: 0o600 });
  await assert.rejects(prepareInNode({ home: dir, storeRoot: path.join(dir, 'prepared'), indexUrl: 'http://invalid.example.test/index.json',
    packageName: 'controlled', version: '1.0.0', timeoutMs: 1000, discoverNode: discoverPreparationNode }), { code: 'PLUGIN_PREPARE_FAILED' });
  const root = path.join(dir, 'prepare-helpers'); const versions = fs.readdirSync(root); assert.equal(versions.length, 1);
  const helper = path.join(root, versions[0], 'prepare-helper.cjs'), gitHelper = path.join(root, versions[0], 'prepare-git.cjs');
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'previous owned helper\n');
  assert.equal(fs.readFileSync(helper, 'utf8'), fs.readFileSync(path.join(__dirname, '../src/agent-plugin-prepare.cjs'), 'utf8'));
  assert.equal(fs.statSync(helper).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(gitHelper, 'utf8'), fs.readFileSync(path.join(__dirname, '../src/agent-plugin-git.cjs'), 'utf8'));
  assert.equal(fs.statSync(gitHelper).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(dir, 'prepared')), false);
  fs.appendFileSync(gitHelper, '\n// changed');
  await assert.rejects(prepareInNode({ home: dir, storeRoot: path.join(dir, 'prepared'), indexUrl: 'http://invalid.example.test/index.json',
    packageName: 'controlled', version: '1.0.0', timeoutMs: 1000, discoverNode: discoverPreparationNode }), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
});
test('an uncertain catalog commit seals the manager and retains the actual receipt for inspected restart', { timeout: 30000 }, async t => {
  const f = await fixture(t); await f.manager.close();
  const { writeJson } = require('../src/persistence');
  const uncertain = await openAgentPluginManager({ ...f.options, persist(file, value) { writeJson(file, value); throw Object.assign(new Error('owned write failure after rename'), { code: 'EIO' }); } });
  try {
    await assert.rejects(uncertain.install(f.selection, { authorize: async () => true }), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
    assert.throws(() => uncertain.getCatalog(), { code: 'PLUGIN_CATALOG_RECOVERY_REQUIRED' });
    const persisted = JSON.parse(fs.readFileSync(path.join(f.options.home, 'catalog.json'))); assert.equal(persisted.records.length, 1);
  } finally { await uncertain.close(); }
  await f.reopen(); assert.equal(f.manager.catalogView().plugins.length, 1);
});
test('plugin requests reject getters and authority keys before they can cause host effects', async t => {
  const f = await fixture(t); let invoked = 0;
  const input = { ...f.selection }; Object.defineProperty(input, 'signal', { enumerable: true, get() { invoked++; return undefined; } });
  await assert.rejects(f.manager.install(input, { authorize: async () => true }));
  await assert.rejects(f.manager.install({ ...f.selection, primaryBotId: 'attacker' }, { authorize: async () => true }));
  assert.equal(invoked, 0); assert.equal(f.prepares, 0);
});
