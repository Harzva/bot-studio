'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { createDshHubService } = require('../src/dsh-hub-service');
const { createDshHubClient, identity } = require('../src/dsh-hub-client');
const { createDshHubTools } = require('../src/dsh-hub-tools');

const id = 'example-bundle';
const { id: pluginId, indexUrl } = identity(id);
const version = '1.2.3', packageName = '@example/tool', commit = 'a'.repeat(40);
const source = { type: 'git', url: 'https://github.com/example/tool', commit };
const plan = { artifactId: id, profile: 'openbot', kind: 'bundle', scannedAtCommit: commit,
  steps: [{ type: 'add-package', profile: 'openbot', spec: 'github:example/tool', requiresBuildAllowance: false }] };
const indexDocument = { format: 1, title: 'test', plugins: [{ name: packageName,
  versions: [{ version, publishTimestamp: 1, source }] }] };
const capabilities = [{ id: 'example.tools', title: 'Example', tools: ['example_tool'] }];
const profileHash = config => createHash('sha256').update(JSON.stringify(config)).digest('hex');
const artifactSource = { indexUrl, indexSha256: 'b'.repeat(64), packageName, version, type: 'git',
  git: source, bundleSha256: 'c'.repeat(64), integrity: null };
const entry = { id: pluginId, version, source: artifactSource, resolved: true, capabilities,
  toolSchemas: [{ name: 'example_tool' }] };

async function fixture(t, { approve, alterSource, preexisting = true } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-hub-service-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const db = new Map(), changes = [], calls = [], records = [];
  let insideAdmission = false;
  const previous = { plugins: [{ id: 'legacy', enabled: false, config: { keep: true } }], capabilityIds: [],
    specialization: { fixture: true }, workbench: { fixture: 'unchanged' } };
  if (preexisting) db.set('bot_a', previous);
  const manager = {
    catalogView: () => ({ plugins: structuredClone(records) }),
    getCatalog: () => structuredClone(records),
    async getConfiguration({ botId }) { return structuredClone(db.get(botId) || null); },
    async inspect({ botId }) {
      assert.equal(insideAdmission, false, 'no nested manager queue read');
      const config = db.get(botId);
      const enabled = config?.plugins.filter(plugin => plugin.enabled !== false && plugin.id === pluginId) || [];
      return { revision: config ? profileHash(config) : null, plugins: enabled.map(row => ({ id: row.id, version })),
        allowedTools: enabled.length ? ['example_tool'] : [],
        capabilities: enabled.length ? capabilities.map(row => ({ ...row, pluginId })) : [] };
    },
    async installResolved(request, { authorize }) {
      calls.push(['admit', request.id]);
      assert.deepEqual(request.indexDocument, indexDocument);
      insideAdmission = true;
      try {
        for (const phase of ['prepare', 'admit', 'commit']) {
          const detail = { phase, id: request.id, packageName, indexUrl, version, lifecycleScripts: 'blocked',
            sourceType: 'git', git: alterSource && phase === 'admit' ? { ...source, commit: 'd'.repeat(40) } : source,
            ...(phase === 'commit' ? { capabilities } : {}) };
          assert.equal(await authorize(detail), true);
        }
      } finally { insideAdmission = false; }
      records.push(entry);
      return { ok: true, ...structuredClone(entry) };
    },
    async configure({ botId, expectedRevision, signal, rootDir, ...config }, { assertCurrent }) {
      assert.equal(rootDir, path.join(home, 'profiles'));
      assert.equal((await this.inspect({ botId })).revision, expectedRevision);
      await assertCurrent();
      signal?.throwIfAborted();
      db.set(botId, structuredClone(config));
      calls.push(['configure', botId]);
      return { ok: true, ...(await this.inspect({ botId })) };
    }
  };
  const client = { plan: async () => plan, resolve: async () => ({ id: pluginId, indexUrl, version, packageName, indexDocument, source }) };
  const options = { home, rootDir: path.join(home, 'profiles'), manager, client,
    assertBot: botId => ['bot_a', 'bot_b'].includes(botId), approve, onChange: row => changes.push(row) };
  return { service: createDshHubService(options), options, db, records, calls, changes, previous, manager };
}

test('HubClient uses upstream anonymous routes and pins a Git bundle to the scanned commit', async () => {
  const requested = [];
  const client = createDshHubClient({
    ...(process.env.OPENBOT_HUB_TEST_MODULE ? { modulePath: process.env.OPENBOT_HUB_TEST_MODULE } : {}),
    async fetchImpl(url, options) {
      requested.push(url);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(Object.hasOwn(options.headers, 'authorization'), false);
      if (url.startsWith('https://dsh.fish/api/v1/artifacts?')) return Response.json({ items: [], total: 0 });
      if (url.startsWith(indexUrl + '?')) {
        assert.equal(new URL(url).searchParams.get('record'), 'false');
        return Response.json(plan);
      }
      assert.equal(url, 'https://raw.githubusercontent.com/example/tool/' + commit + '/package.json');
      return Response.json({ name: packageName, version, dsh: { bundle: { patch: './cordis.patch.yml' } } });
    }
  });
  await client.search({ query: 'runner', kind: 'bundle', limit: 4 });
  const found = await client.plan(id);
  const resolved = await client.resolve(id, found);
  assert.deepEqual(resolved.source, source);
  assert.equal(resolved.version, version);
  assert.equal(requested.length, 3);
  for (const patch of [{ steps: [...plan.steps, { type: 'write-file' }] }, { kind: 'skill' }, { scannedAtCommit: undefined },
    { steps: [{ ...plan.steps[0], requiresBuildAllowance: true }] }]) {
    await assert.rejects(client.resolve(id, { ...plan, ...patch }), { code: patch.scannedAtCommit === undefined && Object.hasOwn(patch, 'scannedAtCommit')
      ? 'DSH_HUB_UNPINNED' : 'DSH_HUB_UNSUPPORTED_PLAN' });
  }
  assert.equal(requested.length, 3, 'unsupported plans stop before fetching source');
});

test('a run stages approved code, preserves profile settings, and enables only its own Bot after CAS', async t => {
  const approvals = [];
  const { service, manager, previous, db, calls } = await fixture(t, { approve: (detail, ctx) => {
    assert.equal(ctx.botId, 'bot_a');
    assert.equal(detail.artifactId, id);
    approvals.push(detail.phase);
    return true;
  } });
  const run = service.openRun({ botId: 'bot_a', runId: 'run_a' });
  const staged = await run.invoke('install', { artifactId: id });
  assert.deepEqual(approvals, ['prepare', 'admit', 'commit']);
  assert.equal(staged.activationPending, true);
  assert.equal(staged.enabled, false);
  assert.equal((await service.request('bot_a', 'state')).pendingActivation.artifactId, id);
  assert.equal((await service.request('bot_b', 'state')).installed.length, 0);
  assert.equal((await service.request('bot_b', 'state')).admitted.length, 0);
  assert.equal((await manager.inspect({ botId: 'bot_a' })).plugins.length, 0);
  await assert.rejects(service.request('bot_a', 'remove', { artifactId: id }), { code: 'DSH_HUB_BUSY' });
  assert.throws(() => service.setAutoInstall('bot_a', true, 0), { code: 'DSH_HUB_BUSY' });
  const result = await run.flow.activate({ profileRevision: profileHash(previous) });
  assert.deepEqual(result.allowedTools, ['example_tool']);
  assert.equal(run.flow.hasPendingActivation(), false);
  assert.deepEqual(db.get('bot_a'), { ...previous, plugins: [...previous.plugins, { id: pluginId, enabled: true }], capabilityIds: ['example.tools'] });
  const state = await service.request('bot_a', 'state');
  assert.equal(state.installed.length, 1);
  assert.equal(state.boundPlugins[0].enabled, true);
  assert.deepEqual(state.boundPlugins[0].inspection.tools, ['example_tool']);
  assert.equal(state.pendingActivation, null);
  assert.equal((await run.invoke('install', { artifactId: id })).alreadyEnabled, true);
  assert.deepEqual(calls, [['admit', pluginId], ['configure', 'bot_a']]);
  run.close();
});

test('the marketplace searches all types by default while Bot search defaults to bundles', async t => {
  const { options } = await fixture(t);
  const kinds = ['bundle', 'profile', 'skill', 'agent-preset'];
  const seen = [];
  const service = createDshHubService({ ...options, client: undefined, async fetchImpl(url) {
    const kind = new URL(url).searchParams.get('kind');
    seen.push(kind);
    const matched = kind === null ? kinds : kinds.filter(value => value === kind);
    return Response.json({ total: matched.length, items: matched.map(value => ({ id: 'example-' + value, kind: value })) });
  } });
  for (const args of [{}, { kind: '' }]) {
    assert.deepEqual((await service.request('bot_a', 'catalog', args)).items.map(item => item.kind), kinds);
  }
  for (const kind of kinds.slice(1)) {
    assert.deepEqual((await service.request('bot_a', 'catalog', { kind })).items.map(item => item.kind), [kind]);
  }
  const run = service.openRun({ botId: 'bot_a', runId: 'search-default' });
  t.after(() => run.close());
  assert.deepEqual((await run.invoke('search')).items.map(item => item.kind), ['bundle']);
  assert.deepEqual((await run.invoke('search', { kind: 'skill' })).items.map(item => item.kind), ['skill']);
  assert.deepEqual(seen, [null, null, 'profile', 'skill', 'agent-preset', 'bundle', 'skill']);
});

test('saved per-Bot opt-in never comes from model parameters; cancellation blocks pending activation', async t => {
  let approvalCount = 0;
  const { service, options, manager, previous, calls } = await fixture(t, { approve: () => { approvalCount++; return false; } });
  assert.deepEqual(service.getPreference('bot_a'), { autoInstall: false, revision: 0 });
  assert.deepEqual(service.setAutoInstall('bot_a', true, 0), { autoInstall: true, revision: 1 });
  assert.throws(() => service.setAutoInstall('bot_a', false, 0), { code: 'STALE_REVISION' });
  assert.deepEqual(createDshHubService(options).getPreference('bot_a'), { autoInstall: true, revision: 1 });
  assert.equal(service.getPreference('bot_b').autoInstall, false);
  const abort = new AbortController();
  const run = service.openRun({ botId: 'bot_a', runId: 'run_a', signal: abort.signal });
  await assert.rejects(run.invoke('install', { artifactId: id, botId: 'bot_b' }), { code: 'DSH_HUB_INVALID' });
  await assert.rejects(run.invoke('install', { artifactId: id, allowBuildScripts: true }), { code: 'DSH_HUB_INVALID' });
  await run.invoke('install', { artifactId: id });
  assert.equal(approvalCount, 0);
  abort.abort();
  assert.equal(run.flow.hasPendingActivation(), false);
  await assert.rejects(run.flow.activate({ profileRevision: profileHash(previous) }), { code: 'ABORTED' });
  assert.deepEqual(calls, [['admit', pluginId]]);
  assert.equal((await manager.inspect({ botId: 'bot_a' })).plugins.length, 0);
  run.close();
  const other = service.openRun({ botId: 'bot_b', runId: 'run_b' });
  await assert.rejects(other.invoke('install', { artifactId: id }), { code: 'DSH_HUB_APPROVAL_DENIED' });
  assert.equal(approvalCount, 1);
  other.close();
});

test('source drift, stale profile, and removal are isolated from global admission', async t => {
  const drift = await fixture(t, { approve: () => true, alterSource: true });
  await assert.rejects(drift.service.request('bot_a', 'install', { artifactId: id }), { code: 'DSH_HUB_SOURCE_CHANGED' });
  assert.equal(drift.records.length, 0);
  const { service, records, previous, db } = await fixture(t, { approve: () => true });
  const run = service.openRun({ botId: 'bot_a', runId: 'run_a' });
  await run.invoke('install', { artifactId: id });
  db.set('bot_a', { ...previous, workbench: { fixture: 'changed' } });
  await assert.rejects(run.flow.activate({ profileRevision: profileHash(previous) }), { code: 'STALE_REVISION' });
  run.close();
  await service.request('bot_a', 'install', { artifactId: id });
  await service.request('bot_b', 'install', { artifactId: id });
  await service.request('bot_a', 'remove', { artifactId: id });
  assert.equal(records.length, 1);
  assert.equal((await service.request('bot_a', 'state')).boundPlugins.length, 0);
  assert.equal((await service.request('bot_b', 'state')).boundPlugins.length, 1);
});

test('hub tools are host scoped and only install delegates its approval', async () => {
  const tools = createDshHubTools({ RISK: { safe: 'safe', confirm: 'confirm' } });
  assert.deepEqual(tools.map(tool => tool.name), ['hub_search', 'hub_show', 'hub_install', 'hub_list']);
  for (const tool of tools) {
    assert.equal(tool.params.additionalProperties, false);
    assert.equal(Object.hasOwn(tool.params.properties, 'botId'), false);
    assert.equal(Object.hasOwn(tool.params.properties, 'approve'), false);
    assert.equal(tool.delegatedSettings === true, tool.name === 'hub_install');
    assert.throws(() => tool.run({}, {}, {}), { code: 'DSH_HUB_UNAVAILABLE' });
  }
});
