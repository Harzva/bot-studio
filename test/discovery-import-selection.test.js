'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { LocalDiscoveryHost } = require('../src/local-discovery-host');
const { scanLocalDiscovery } = require('../src/local-discovery');
const { parseDiscoveryImport } = require('../src/discovery-import');
const scope = { spaceId: 'personal', scopeRevision: 1 };

// Keep the real scanner and import fixture contract used by discovery-import.test.js.
async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'meta-import-selection-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"Project"}');
  const agentHomes = ['codex', 'kimi'].map(runtime => ({ runtime, path: path.join(base, runtime) }));
  for (const home of agentHomes) await fs.mkdir(home.path);
  const inventory = await scanLocalDiscovery({ roots: [root] }), project = inventory.projects[0];
  const proposal = {
    schemaVersion: 'openbot.discovery-recommendations/1',
    workspaces: [{ id: 'workspace', name: 'Business', projectIds: [project.id], botIds: ['draft'], evidenceRefs: project.evidenceRefs, reason: 'Observed project' }],
    bots: [{ id: 'draft', name: 'Engineer', role: 'Delivery', action: 'create', projectIds: [project.id], skillIds: [], evidenceRefs: project.evidenceRefs, reason: 'Delivery role' }],
    skills: [], continuity: []
  };
  const document = { schemaVersion: 'openbot.meta-profile-export/1', roots: [root], inventory, proposal };
  const scans = [];
  let applications = 0;
  const deps = {
    dir: path.join(base, 'state'), agentHomes,
    authorize: s => s.spaceId === 'personal' && s.scopeRevision === 1,
    getBots: () => [],
    analyze: async () => { throw Error('Import must not call a model'); },
    scanner: args => { scans.push(args.agentHomes); return scanLocalDiscovery(args); },
    apply: async input => { applications++; return { status: 'complete', profileId: input.profileId, spaces: [{ id: 'created_once' }] }; }
  };
  const host = new LocalDiscoveryHost(deps);
  const load = async (h = host) => {
    await h.importProfile(scope, parseDiscoveryImport(document));
    await h.job;
    return h.state(scope);
  };
  return { base, root, agentHomes, host, deps, scans, load, applications: () => applications };
}

test('fresh Meta Profile import with no sources scans only project roots', async t => {
  const f = await fixture(t);
  f.host.selectAgents(scope, []);
  const state = await f.load();
  assert.equal(state.status, 'ready');
  assert.deepEqual(state.selectedAgentIds, []);
  assert.deepEqual(f.scans, [[]]);
  assert.deepEqual(state.inventory.agentSources, []);
});

test('fresh Meta Profile import scans only the selected Kimi home', async t => {
  const f = await fixture(t);
  f.host.selectAgents(scope, ['kimi']);
  const state = await f.load();
  assert.equal(state.status, 'ready');
  assert.deepEqual(state.selectedAgentIds, ['kimi']);
  assert.deepEqual(f.scans, [[f.agentHomes[1]]]);
});

test('cached reimport preserves applied identity and current selection without rescanning', async t => {
  const f = await fixture(t);
  f.host.selectAgents(scope, ['codex']);
  const imported = await f.load();
  f.host.apply(scope, imported.proposal);
  await f.host.job;
  const applied = f.host.state(scope);
  f.host.selectAgents(scope, ['kimi']);
  const restarted = new LocalDiscoveryHost(f.deps);
  const restored = await f.load(restarted);
  assert.equal(restored.status, 'applied');
  assert.equal(restored.profileId, applied.profileId);
  assert.deepEqual(restored.application, applied.application);
  assert.deepEqual(restored.inventory, applied.inventory, 'cached evidence stays historical');
  assert.deepEqual(restored.selectedAgentIds, ['kimi']);
  assert.equal(f.scans.length, 1);
  assert.equal(f.applications(), 1, 'reimport never creates the applied objects again');
});

test('legacy cache without a selection field keeps current empty selection and completed receipt', async t => {
  const f = await fixture(t);
  const state = await f.load();
  f.host.apply(scope, state.proposal);
  await f.host.job;
  const before = f.host.state(scope);
  const receiptFile = path.join(f.host.dir, 'imports', f.host.snapshotKey() + '.json');
  const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
  delete receipt.snapshot.selectedAgentIds;
  await fs.writeFile(receiptFile, JSON.stringify(receipt));
  f.host.selectAgents(scope, []);
  const after = await f.load();
  assert.deepEqual(after.selectedAgentIds, []);
  assert.equal(after.profileId, before.profileId);
  assert.deepEqual(after.application, before.application);
  assert.equal(f.scans.length, 1);
  assert.equal(f.applications(), 1);
});

test('selected source disappearing before imported scan fails before the scanner', async t => {
  const f = await fixture(t);
  f.host.selectAgents(scope, ['kimi']);
  const verifyRoots = f.host.verifyRoots.bind(f.host);
  f.host.verifyRoots = async (...args) => {
    await verifyRoots(...args);
    await fs.rename(f.agentHomes[1].path, f.agentHomes[1].path + '-moved');
  };
  const state = await f.load();
  assert.equal(state.status, 'failed');
  assert.equal(state.error.code, 'DISCOVERY_AGENT_UNAVAILABLE');
  assert.equal(f.scans.length, 0);
});

test('cached source selection does not bypass replaced project identity checks', async t => {
  const f = await fixture(t);
  await f.load();
  f.host.selectAgents(scope, []);
  await fs.rename(f.root, f.root + '-old');
  await fs.mkdir(f.root);
  await fs.writeFile(path.join(f.root, 'package.json'), '{"name":"Replacement"}');
  const state = await f.load();
  assert.equal(state.status, 'failed');
  assert.equal(state.error.code, 'DISCOVERY_ROOT_CHANGED');
  assert.equal(f.scans.length, 1);
  assert.equal(f.applications(), 0);
});

test('interrupted initialization blocks selection changes and reimport', async t => {
  const f = await fixture(t), state = await f.load();
  f.host.applyPlan = async () => { throw Error('Interrupted'); };
  f.host.apply(scope, state.proposal);
  await f.host.job;
  assert.throws(() => f.host.selectAgents(scope, []), { code: 'DISCOVERY_APPLY_PENDING' });
  await assert.rejects(f.load(), { code: 'DISCOVERY_APPLY_PENDING' });
  assert.equal(f.scans.length, 1);
});
