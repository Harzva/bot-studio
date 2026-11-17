'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { createDshHubService } = require('../src/dsh-hub-service');
const { projectInstalledWorkbenchesToPanels } = require('../src/dsh-workbench-catalog');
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

test('workbench market is opt-in for !kind catalog, while kind="workbench" normalizes slugs, sorts official first, caches 5-min TTL, and searches all entries', async t => {
  const { options } = await fixture(t);
  let wbFetches = 0;
  const communityEntries = Array.from({ length: 55 }, (_, i) => ({
    repo: i < 2 ? 'hyzyn/dsh-plugin-kit' : `community/tool-${i}`,
    package: i === 0 ? 'alpha' : i === 1 ? 'beta' : '',
    name: `Community Tool ${i}`,
    nameEn: `Community Tool ${i}`,
    description: i === 42 ? 'Special needle search target' : `Description ${i}`,
    category: '效率',
    version: '0.1.0',
    source: 'community',
    href: `https://github.com/community/tool-${i}`
  }));
  const officialEntry = {
    repo: '1445688048/dsh-upcv-workspace',
    name: '求职工作台',
    nameEn: 'Job Search Workbench',
    description: '简历与岗位工作台',
    category: '效率',
    version: '0.25.5',
    source: 'official',
    href: 'https://github.com/1445688048/dsh-upcv-workspace',
    identity: 'wb-1445688048-dsh-upcv-workspace'
  };
  const fetchImpl = async url => {
    const u = new URL(url);
    if (u.hostname === 'harzva.github.io') {
      wbFetches++;
      return Response.json({ entries: [...communityEntries, officialEntry] });
    }
    return Response.json({ total: 2, items: [
      { id: 'upstream-bundle', kind: 'bundle', displayName: 'Upstream Bundle' },
      { id: 'upstream-skill', kind: 'skill', displayName: 'Upstream Skill' }
    ] });
  };
  const defaultService = createDshHubService({ ...options, client: undefined, fetchImpl });
  const defaultAll = await defaultService.request('bot_a', 'catalog', {});
  assert.deepEqual(defaultAll.items.map(i => i.kind), ['bundle', 'skill']);
  assert.equal(wbFetches, 0, 'default service makes 0 workbench fetches for !kind');

  const enabledService = createDshHubService({ ...options, client: undefined, fetchImpl, enableWorkbenchMarket: true });
  const wbOnly = await enabledService.request('bot_a', 'catalog', { kind: 'workbench' });
  assert.equal(wbFetches, 1);
  assert.equal(wbOnly.total, 56);
  assert.equal(wbOnly.items.length, 50);
  assert.equal(wbOnly.items[0].id, 'wb-1445688048-dsh-upcv-workspace', 'official entry sorted first before slice');
  assert.equal(wbOnly.items[0].verified, true);
  assert.equal(new Set(wbOnly.items.map(i => i.id)).size, 50, 'monorepo duplicates receive unique wb-... IDs');

  // 2nd call hits 5-minute TTL cache
  const searched = await enabledService.request('bot_a', 'catalog', { kind: 'workbench', q: 'needle' });
  assert.equal(wbFetches, 1, 'TTL cache reuses catalog within 5 minutes');
  assert.equal(searched.total, 1);
  assert.equal(searched.items[0].displayName, 'Community Tool 42');

  // !kind merges workbenches when enableWorkbenchMarket is true, while model search stays bundle-scoped
  const mergedAll = await enabledService.request('bot_a', 'catalog', {});
  assert.equal(mergedAll.items.some(i => i.kind === 'workbench'), true);
  assert.equal(mergedAll.total, 2 + 56);
  const run = enabledService.openRun({ botId: 'bot_a', runId: 'wb-search-run' });
  t.after(() => run.close());
  assert.deepEqual((await run.invoke('search')).items.map(i => i.kind), ['bundle', 'skill']);
});

test('workbench market falls back seamlessly to curated offline snapshot on fetch failure', async t => {
  const { options } = await fixture(t);
  const service = createDshHubService({
    ...options,
    client: undefined,
    enableWorkbenchMarket: true,
    fetchImpl: async () => new Response('down', { status: 500 })
  });
  const catalog = await service.request('bot_a', 'catalog', { kind: 'workbench' });
  const ids = new Set(catalog.items.map(item => item.id));
  for (const requiredId of [
    'wb-1445688048-dsh-upcv-workspace',
    'wb-aloneatwar-dsh-explainroo',
    'wb-andoaidlaksldk-dsh-mind-workbench',
    'wb-andoaidlaksldk-dshdrawworkbench',
    'wb-beianbai-cross-platform-account-dashboard',
    'wb-caisiyang123-llm-api-perf-workbench',
    'wb-cinderzhan-dsh-contract-review-workbench',
    'wb-cinderzhan-dsh-bid-workbench'
  ]) {
    assert.equal(ids.has(requiredId), true, `missing curated fallback entry ${requiredId}`);
  }
});

test('wb-... detail, non-blocking 1-click install/remove, per-Bot workbenches.json persistence (0o600), and state.json isolation', async t => {
  let approveCalls = 0;
  const { service, options, changes } = await fixture(t, { approve: () => { approveCalls++; return true; } });
  const enabledService = createDshHubService({
    ...options,
    enableWorkbenchMarket: true,
    workbenchFetchImpl: async () => new Response('offline', { status: 503 })
  });
  const wbId = 'wb-1445688048-dsh-upcv-workspace';
  const detail = await enabledService.request('bot_a', 'detail', { artifactId: wbId, locale: 'zh-CN' });
  assert.equal(detail.id, wbId);
  assert.equal(detail.kind, 'workbench');
  assert.equal(detail.displayName, '求职工作台');
  assert.match(detail.readmeMarkdown, /求职工作台/);

  const installed = await enabledService.request('bot_a', 'install', { artifactId: wbId });
  assert.equal(approveCalls, 0, 'wb-... install is non-blocking and skips native dialog approval');
  assert.equal(installed.restartRequired, false);
  assert.equal(installed.enabled, true);
  assert.equal(installed.kind, 'workbench');

  const wbFile = path.join(options.home, 'dsh-hub', 'workbenches.json');
  const st = await fs.stat(wbFile);
  assert.equal(st.mode & 0o777, 0o600);

  const stateA = await enabledService.request('bot_a', 'state');
  const stateB = await enabledService.request('bot_b', 'state');
  assert.equal(stateA.installed.length, 1);
  assert.equal(stateA.installed[0].id, wbId);
  assert.equal(stateA.installed[0].artifactId, wbId);
  assert.equal(stateA.installed[0].displayName, '求职工作台');
  assert.equal(stateA.boundPlugins.length, 0, 'workbenches must not pollute boundPlugins');
  assert.equal(stateB.installed.length, 0, 'workbenches are isolated per Bot');

  // Mixing regular hub-... preference + workbench persistence keeps state.json valid
  enabledService.setAutoInstall('bot_a', true, 0);
  const reloaded = createDshHubService({ ...options, enableWorkbenchMarket: true });
  assert.equal(reloaded.listInstalledWorkbenches('bot_a').length, 1);
  assert.equal(reloaded.getPreference('bot_a').autoInstall, true);

  // LLM openRun cannot install wb-...
  const run = reloaded.openRun({ botId: 'bot_a', runId: 'wb-run-guard' });
  await assert.rejects(run.invoke('install', { artifactId: wbId }), { code: 'DSH_HUB_UNSUPPORTED_PLAN' });
  run.close();

  const removed = await reloaded.request('bot_a', 'remove', { artifactId: wbId });
  assert.equal(approveCalls, 0);
  assert.equal(removed.enabled, false);
  assert.equal(removed.restartRequired, false);
  assert.equal(reloaded.listInstalledWorkbenches('bot_a').length, 0);
  assert.equal(changes.some(c => c.phase === 'workbench-installed' && c.artifactId === wbId), true);
  assert.equal(changes.some(c => c.phase === 'workbench-removed' && c.artifactId === wbId), true);
});

test('projectInstalledWorkbenchesToPanels projects installed workbench records into panel cards', () => {
  const panels = projectInstalledWorkbenchesToPanels([{
    id: 'wb-1445688048-dsh-upcv-workspace',
    displayName: '求职工作台',
    summary: '[效率] 简历与面试',
    version: '0.25.5',
    category: '效率',
    sourceUrl: 'https://github.com/1445688048/dsh-upcv-workspace',
    verified: true
  }]);
  assert.deepEqual(panels, [{
    id: 'wb-1445688048-dsh-upcv-workspace',
    title: '求职工作台',
    kind: 'workbench',
    description: '[效率] 简历与面试',
    version: '0.25.5',
    category: '效率',
    sourceUrl: 'https://github.com/1445688048/dsh-upcv-workspace',
    verified: true,
    actions: [],
    fields: []
  }]);
});

test('dsh-workbench:view attaches installedWorkbenches and panels on normal and PROFILE_NOT_FOUND fallback while preserving DSH_PLUGIN_FLOW_UNAVAILABLE isolation', async t => {
  const { options } = await fixture(t);
  const service = createDshHubService({
    ...options,
    enableWorkbenchMarket: true,
    workbenchFetchImpl: async () => new Response('offline', { status: 503 })
  });
  await service.request('bot_a', 'install', { artifactId: 'wb-1445688048-dsh-upcv-workspace' });

  const mainSrc = await fs.readFile(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = mainSrc.indexOf("  handle('dsh-workbench:view',");
  const end = mainSrc.indexOf("  handle('dsh-workbench:action',");
  assert.ok(start > 0 && end > start);
  const handlerSnippet = mainSrc.slice(start, end);
  const handlers = new Map();
  let mode = 'normal';
  const vm = require('node:vm');
  vm.runInNewContext(handlerSnippet, {
    handle: (name, fn) => handlers.set(name, fn),
    assertExecutionOpen: () => {},
    validBotId: id => ['bot_a', 'codex_bot'].includes(id),
    botById: id => ({ id, harness: id === 'codex_bot' ? 'codex' : 'dsh' }),
    dshHubEligible: bot => bot?.id === 'bot_a',
    dshHubService: service,
    projectInstalledWorkbenchesToPanels,
    dshControllerRuntimeOptions: bot => ({ botId: bot.id }),
    normalizeDeepSeekL2BotSettings: () => ({ enabledTools: {} }),
    projectBotCapabilityManifest: ({ bot }) => ({ botId: bot.id, states: { installed: [] } }),
    buildCatalogFallbackInventory: () => [],
    redactSecrets: s => s,
    getDshStudioController: () => ({
      async getStudioWorkbenchView({ botId }) {
        if (botId === 'codex_bot') throw Object.assign(new Error('unavailable'), { code: 'DSH_PLUGIN_FLOW_UNAVAILABLE' });
        if (mode === 'no-profile') throw Object.assign(new Error('no profile'), { code: 'PROFILE_NOT_FOUND' });
        return { botId, workbench: { revision: 'rev1', panels: [{ id: 'panel_main', title: 'Main' }] } };
      }
    })
  });
  const viewFn = handlers.get('dsh-workbench:view');
  const normal = await viewFn({}, 'bot_a');
  assert.equal(normal.ok, true);
  assert.equal(normal.installedWorkbenches.length, 1);
  assert.equal(normal.workbench.panels.length, 2);
  assert.equal(normal.workbench.panels[1].id, 'wb-1445688048-dsh-upcv-workspace');

  mode = 'no-profile';
  const fallback = await viewFn({}, 'bot_a');
  assert.equal(fallback.ok, false);
  assert.equal(fallback.code, 'PROFILE_NOT_FOUND');
  assert.equal(fallback.installedWorkbenches.length, 1);
  assert.equal(fallback.workbench.panels.length, 1);

  const codex = await viewFn({}, 'codex_bot');
  assert.equal(codex.ok, false);
  assert.equal(codex.code, 'DSH_PLUGIN_FLOW_UNAVAILABLE');
  assert.deepEqual(Array.from(codex.installedWorkbenches), []);
  assert.equal(codex.workbench, undefined);
});
