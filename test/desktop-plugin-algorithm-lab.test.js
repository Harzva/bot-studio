'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { fixture } = require('./desktop-plugin-fixture');
const protocol = require('../src/desktop-plugin-algorithm-protocol');
const { createDesktopAlgorithmHost } = require('../src/desktop-plugin-algorithm-host');
const { openDesktopPluginStore, identity } = require('../src/desktop-plugin-store');
const { createDesktopPluginService } = require('../src/desktop-plugin-service');
const { createDesktopPluginContributions } = require('../src/desktop-plugin-contributions');
const { createWorkbenchLocalTool, protectWorkbenchLocalTool, PLUGIN_ID, CONTRIBUTION_ID } = require('../src/bot-workbench-local-tool');
const { Store } = require('../src/store');
const { validateManifest, assertCompatible } = require('../src/desktop-plugin-contract');
const trust = require('../src/desktop-plugin-trust.json');

const source = path.join(__dirname, '..', 'plugins', 'algorithm-lab');

test('Algorithm Lab manifest matches its host contract, rejects Host API 1.0, and is registered in trust.json', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'desktop-plugin.json'), 'utf8'));
  assert.deepEqual(manifest, protocol.manifest(require('../plugins/algorithm-lab/package.json').version));
  validateManifest(manifest);

  assert.throws(() => assertCompatible(manifest, { api: '1.0.0' }), { code: 'DESKTOP_PLUGIN_INCOMPATIBLE' });
  assertCompatible(manifest, { api: '1.1.0', osVersion: os.release() });

  const key = trust.keys.find(k => k.id === 'openbot-algorithm-lab-2026-11');
  assert.ok(key, 'trust.json must include openbot-algorithm-lab-2026-11');
  assert.deepEqual(key.pluginIds, ['algorithm-lab']);
});

async function hostFixture(t, customManifest, assertUnreferenced) {
  const f = await fixture(t);
  f.keys[0].pluginIds = ['algorithm-lab'];
  const store = await openDesktopPluginStore({ home: f.home, keys: f.keys });
  f.cleanup.push(() => store.close());

  const state = { bots: [{ id: 'bot-main', name: 'Main Bot' }, { id: 'bot-other', name: 'Other Bot' }] };
  let service;
  const host = createDesktopAlgorithmHost({
    getService: () => service,
    resolveBot: id => state.bots.some(b => b.id === id),
    home: f.home
  });
  f.cleanup.push(() => host.close());

  service = createDesktopPluginService({
    store,
    broker: host.broker,
    authorize: async () => true,
    assertUnreferenced,
    onChanged: () => host.sync(),
    processOptions: { deadlineMs: 5000 }
  });
  f.cleanup.push(() => service.close());

  const workerCode = fs.readFileSync(path.join(source, 'worker.cjs'), 'utf8');
  const artifact = f.archive('0.1.0', {
    manifest: customManifest || protocol.manifest('0.1.0'),
    code: workerCode
  });
  await service.acceptCatalog(f.sign([artifact.release]));
  await service.admit({
    publisher: 'test-publisher',
    id: 'algorithm-lab',
    version: '0.1.0',
    sourcePath: artifact.file
  });
  await service.activate(service.proposal('algorithm-lab', identity(artifact.release)), { enabled: true });

  const contributions = createDesktopPluginContributions({
    getService: () => service,
    assertOpen: () => {}
  });
  f.cleanup.push(() => contributions.close());

  const context = {
    scope: { botId: 'bot-main', cwd: '/owned/bot-main' },
    capabilities: ['algorithm.read', 'algorithm.configure', 'algorithm.benchmark', 'algorithm.analyze']
  };
  const invoke = (method, input = {}, ctx = context) =>
    service.invoke('algorithm-lab', 'algorithm.' + method, input, ctx);
  const invokeContribution = (contributionId, input = {}, scope = context.scope) =>
    contributions.invoke(
      { pluginId: 'algorithm-lab', contributionId, input },
      { scope, approve: async () => true }
    );

  return { ...f, store, host, service, contributions, context, invoke, invokeContribution };
}

test('per-Bot Workbench bindings block uninstall of the real signed Algorithm Lab worker', async t => {
  let workbench;
  const f = await hostFixture(t, undefined, id => workbench.assertUnreferenced(id));
  const profile = new Store(path.join(f.root, 'workbench-profile'));
  let state = { activeId: 'bot-main', bots: [{ id: 'bot-main', name: 'Main Bot' }, { id: 'bot-other', name: 'Other Bot' }] };
  let approvals = 0, hold = null;
  const scopeFor = botId => ({ botId, cwd: path.join(f.root, botId) });
  const manager = { service: f.service, status: id => {
    const row = f.service.list().plugins.find(plugin => plugin.id === id);
    return { installed: !!row?.installed, enabled: row?.runtime?.phase === 'ready', version: row?.installed };
  } };
  workbench = createWorkbenchLocalTool({
    getState: () => state, getManager: () => manager, assertAllowed: () => {},
    commitState: next => { const saved = profile.save(next); if (saved.ok) state = next; return saved; },
    readStatus: ({ botId, guard }) => f.contributions.invoke({ pluginId: PLUGIN_ID, contributionId: CONTRIBUTION_ID, input: {} }, {
      scope: scopeFor(botId), guard, approve: async () => { approvals++; return hold ? hold.promise : true; },
    }),
  });
  const A = 'bot-main', B = 'bot-other';
  const request = (botId, action, expectedRevision) => workbench.request({ botId, action, expectedRevision });
  await request(A, 'bind', 0); await request(B, 'bind', 0);
  const firstEpoch = f.service.binding(PLUGIN_ID).epoch;
  assert.equal((await request(A, 'read', 1)).result.modules.length, 12);
  assert.equal((await request(A, 'unpin', 1)).bound, true);
  assert.equal((await request(B, 'list')).pinned, true);
  await assert.rejects(f.service.uninstall(PLUGIN_ID), { code: 'DESKTOP_PLUGIN_REFERENCED' });
  assert.equal(f.service.binding(PLUGIN_ID).epoch, firstEpoch);
  await request(A, 'pin', 2);
  hold = Promise.withResolvers();
  const pending = request(A, 'read', 3);
  assert.equal(approvals, 2);
  await request(A, 'unbind', 3);
  hold.resolve(true);
  await assert.rejects(pending, { code: 'WORKBENCH_TOOL_UNBOUND' });
  hold = null;
  state = protectWorkbenchLocalTool({ ...state, bots: state.bots.map(bot => ({ ...bot, workbenchLocalTool: { revision: 1, bindingId: 'renderer', pinned: false } })) }, state);
  assert.equal(profile.save(state).ok, true);
  state = profile.load();
  assert.equal((await request(A, 'list')).bound, false);
  assert.equal((await request(B, 'list')).bound, true);
  await assert.rejects(f.service.uninstall(PLUGIN_ID), { code: 'DESKTOP_PLUGIN_REFERENCED' });
  assert.equal((await request(B, 'read', 1)).result.version, 1);
  await request(B, 'unbind', 1);
  const existingDocument = path.join(f.root, 'summary.md');
  fs.writeFileSync(existingDocument, 'keep this artifact');
  await f.service.uninstall(PLUGIN_ID);
  assert.equal((await request(B, 'list')).installed, false);
  assert.equal(f.service.contributions().length, 0);
  assert.throws(() => f.service.binding(PLUGIN_ID), { code: 'DESKTOP_PLUGIN_DISABLED' });
  assert.equal(fs.readFileSync(existingDocument, 'utf8'), 'keep this artifact');
});

test('Admitted Algorithm Lab worker runs in child process, executes tools/actions/settings/panels, and respects lifecycle fences', async t => {
  const f = await hostFixture(t);

  // Contributions surface
  const items = f.contributions.list();
  assert.equal(items.length, 8);
  assert.ok(items.every(item => item.pluginId === 'algorithm-lab'));
  assert.equal(items.filter(item => item.kind === 'tools').length, 4);
  assert.equal(items.filter(item => item.kind === 'actions').length, 2);
  assert.equal(items.filter(item => item.kind === 'settings').length, 1);
  assert.equal(items.filter(item => item.kind === 'panels').length, 1);

  const scope = { botId: 'bot-main', cwd: '/owned/bot-main' };

  // 1. Read status panel contribution over child-process IPC
  const initialStatus = await f.invokeContribution('algorithm.status', {}, scope);
  assert.equal(initialStatus.version, 1);
  assert.equal(initialStatus.switches.taskMinSelect, false);
  assert.equal(initialStatus.modules.length, 12);

  // 2. Configure switches via settings contribution over child-process IPC
  const configured = await f.invokeContribution('algorithm.configure', {
    habblaudIndex: true,
    taskMinSelect: true,
    taskDependencyGraph: true,
    taskTopKPrune: true,
    intervalScheduleSweep: true
  }, scope);
  assert.equal(configured.revision, 1);
  assert.equal(configured.switches.habblaudIndex, true);
  assert.equal(configured.switches.taskMinSelect, true);
  assert.equal(configured.switches.taskDependencyGraph, true);
  assert.equal(configured.switches.taskTopKPrune, true);
  assert.equal(configured.switches.intervalScheduleSweep, true);
  assert.equal(f.host.isEnabled('taskMinSelect'), true);
  assert.equal(f.host.isEnabled('taskTopKPrune'), true);
  assert.equal(f.host.isEnabled('historyTimeBisect'), false);

  // 2b. Toggle individual switch & all switches via algorithm.toggle action contribution
  const toggledOne = await f.invokeContribution('algorithm.toggle', {
    key: 'lruResourceCache',
    enabled: true
  }, scope);
  assert.equal(toggledOne.switches.lruResourceCache, true);
  assert.equal(f.host.isEnabled('lruResourceCache'), true);

  const toggledAllOn = await f.invokeContribution('algorithm.toggle', {
    key: 'all',
    enabled: true
  }, scope);
  assert.ok(Object.values(toggledAllOn.switches).every(v => v === true));

  // 3. Run dual-path parity benchmark via action contribution over child-process IPC
  const bench = await f.invokeContribution('algorithm.benchmark', {
    suite: 'all',
    scale: 25,
    iterations: 2
  }, scope);
  assert.equal(bench.allParityPassed, true);
  assert.equal(bench.results.length, 12);

  // 4. Analyze DAG via tool contribution over child-process IPC
  const dag = await f.invokeContribution('algorithm.analyze-dag', {
    steps: [
      { taskId: 'verify', dependsOn: ['implement'] },
      { taskId: 'plan', dependsOn: [] },
      { taskId: 'implement', dependsOn: ['plan'] }
    ],
    tasks: [
      { id: 'plan', status: 'completed', acceptanceSatisfied: true },
      { id: 'implement', status: 'ready' },
      { id: 'verify', status: 'ready' }
    ]
  }, scope);
  assert.equal(dag.valid, true);
  assert.deepEqual(dag.topologicalOrder, ['plan', 'implement', 'verify']);
  assert.deepEqual(dag.readyTaskIds, ['implement']);

  // 5. Locate history via tool contribution over child-process IPC
  const history = await f.invokeContribution('algorithm.locate-history', {
    useBisect: true,
    targetMs: 2000,
    endMs: 4000,
    records: [
      { id: 'r1', timestamp: 1000 },
      { id: 'r2', timestamp: 2000 },
      { id: 'r3', timestamp: 3000 },
      { id: 'r4', timestamp: 5000 }
    ]
  }, scope);
  assert.equal(history.strategy, 'binary-search');
  assert.equal(history.startIndex, 1);
  assert.equal(history.count, 2);
  assert.equal(history.firstId, 'r2');
  assert.equal(history.lastId, 'r3');

  // 6. Evaluate context knapsack via tool contribution over child-process IPC
  const knapsack = await f.invokeContribution('algorithm.evaluate-context', {
    budgetChars: 1000,
    candidates: [
      { id: 'sys', chars: 300, score: 100, mandatory: true },
      { id: 'high-1', chars: 320, score: 95, mandatory: false },
      { id: 'high-2', chars: 320, score: 90, mandatory: false },
      { id: 'low-big', chars: 680, score: 10, mandatory: false }
    ]
  }, scope);
  assert.equal(knapsack.fitsMandatory, true);
  assert.ok(knapsack.knapsack.totalChars <= 1000);
  assert.deepEqual(knapsack.knapsack.selectedIds, ['sys', 'high-1', 'high-2']);

  // 6b. Analyze Bot collaboration provinces & LCA via tool contribution over child-process IPC
  const provinces = await f.invokeContribution('algorithm.analyze-provinces', {
    bots: ['bot-a', 'bot-b', 'bot-c'],
    edges: [{ from: 'bot-a', to: 'bot-b' }],
    taskTree: [
      { id: 't-root', parentTaskId: '' },
      { id: 't-1', parentTaskId: 't-root' },
      { id: 't-2', parentTaskId: 't-root' }
    ],
    lcaQuery: { taskA: 't-1', taskB: 't-2' }
  }, scope);
  assert.equal(provinces.provinceCount, 2);
  assert.equal(provinces.lcaTaskId, 't-root');

  // 7. Disable fences host.isEnabled(...) immediately; re-enabling restores persisted switches
  await f.service.setEnabled('algorithm-lab', false);
  assert.equal(f.host.isEnabled('taskMinSelect'), false);
  await assert.rejects(f.invoke('status'), { code: 'DESKTOP_PLUGIN_DISABLED' });

  await f.service.setEnabled('algorithm-lab', true);
  assert.equal(f.host.isEnabled('taskMinSelect'), true);
});

test('Capability denial and unknown BOT scopes are rejected fail-closed', async t => {
  const f = await hostFixture(t);

  // Unknown or remote BOT scope
  await assert.rejects(
    f.invoke('status', {}, { scope: { botId: 'bot-unknown' }, capabilities: ['algorithm.read'] }),
    { code: 'DESKTOP_PLUGIN_ALGORITHM_SCOPE' }
  );

  // Missing algorithm.configure capability
  await assert.rejects(
    f.invoke('configure', { habblaudIndex: true }, { scope: { botId: 'bot-main' }, capabilities: ['algorithm.read'] }),
    { code: 'DESKTOP_PLUGIN_DENIED' }
  );
});
