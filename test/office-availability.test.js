'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { officeAvailability, withMagpieAvailabilityCache } = require('../src/office-availability');
const { configRevision } = require('../src/agent-workspace-service');
const { normalizeCodexQuota } = require('../src/agent-workspace/quota.cjs');
const { createMagpieHost } = require('../vendor/dsh-magpie-openbot/src/host');
const { MagpieManager } = require('../vendor/dsh-magpie-openbot/src/magpie-manager');
const NOW = Date.parse('2026-10-23T10:00:00Z');
const receipt = status => ({ status, checkedAt: NOW - 1000, expiresAt: NOW + 1000,
  fingerprint: 'private-fingerprint', reason: 'https://secret.test sk-secret-token /Users/private', raw: 'secret' });
function fixture() {
  const a = { id: 'a', providerId: 'account-a', model: 'shared-model', harness: 'dsh' };
  const b = { id: 'b', providerId: 'account-b', model: 'shared-model', harness: 'dsh' };
  const core = { id: 'core', model: 'gpt-6-sol', reasoningEffort: 'high', specialties: [],
    binding: { agentId: 'codex', agentInstanceId: 'instance', scopeKey: 'local-context-a', transport: 'cli' } };
  const native = { id: 'native', toolsEnabled: false, executionLocation: 'local',
    agent: { id: 'codex', model: core.model, transport: 'cli' },
    workspaceBinding: { workspaceId: 'workspace', botId: core.id, agentInstanceId: 'instance', configRevision: configRevision(core) } };
  const quota = normalizeCodexQuota({ rateLimits: { primary: { usedPercent: 100, resetsAt: NOW / 1000 + 120 } } },
    { observedAt: new Date(NOW).toISOString(), scopeKey: 'local-context-a' });
  const workspace = { id: 'workspace', bots: [core],
    agents: [{ id: 'instance', agentId: 'codex', installed: true, scopeKey: 'local-context-a' }],
    pools: [{ scopeKey: 'local-context-a', quota }] };
  const options = { now: () => NOW, getState: () => ({ bots: [a, b, native] }),
    bindingForBot: bot => ({ executorId: bot.agent ? 'agent:' + bot.agent.id : bot.harness, model: bot.agent?.model || bot.model }),
    describeHarness: id => ({ kind: id.startsWith('agent:') ? 'native' : 'api', name: id === 'agent:kimi' ? 'Kimi Code Harness' : id }),
    inspectHealth: bot => receipt(bot.providerId === 'account-a' ? 'unavailable' : 'healthy'),
    getWorkspaceSnapshot: () => workspace, contextForAgent: () => 'local-context-a' };
  return { a, b, native, core, quota, workspace, options };
}
test('same model on another account keeps independent light; secret data never leaves cache projection', () => {
  const { options } = fixture();
  const result = officeAvailability(options);
  assert.equal(result.bots[0].light, 'off'); assert.equal(result.bots[1].light, 'on');
  assert.equal(result.bots[2].quota.state, 'depleted'); assert.equal(result.bots[2].light, 'off');
  const json = JSON.stringify(result);
  for (const sensitive of ['secret', 'fingerprint', '/Users', 'https:', 'scopeKey', 'account-a', 'connectionRef', 'raw']) assert.ok(!json.includes(sensitive), sensitive);
});
test('quota expires or reset passes => unknown, never persistent darkness', () => {
  const { options, quota } = fixture();
  quota.observedAt = new Date(NOW - 300001).toISOString();
  assert.equal(officeAvailability(options).bots[2].light, 'unknown');
  quota.observedAt = new Date(NOW).toISOString(); quota.buckets[0].resetAt = new Date(NOW).toISOString();
  assert.equal(officeAvailability(options).bots[2].quota.state, 'unknown');
  quota.observedAt = new Date(NOW + 1000).toISOString();
  assert.equal(officeAvailability(options).bots[2].quota.state, 'unknown');
});
test('quota requires exact current local binding and authoritative Codex source', () => {
  for (const change of [
    f => f.native.workspaceBinding.agentInstanceId = 'other',
    f => f.native.workspaceBinding.botId = 'other',
    f => f.native.workspaceBinding.workspaceId = 'other',
    f => f.native.workspaceBinding.configRevision = 'other',
    f => f.native.agent.model = 'other-model',
    f => f.native.agent.transport = 'acp',
    f => f.quota.scopeKey = 'other-account-context',
    f => f.options.contextForAgent = () => 'other-context',
    f => f.quota.source = 'magpie:guessed',
    f => f.native.agentWorkspaceNeedsSetup = true,
    f => f.native.agent.id = 'kimi'
  ]) {
    const f = fixture(); change(f);
    assert.equal(officeAvailability(f.options).bots[2].quota.state, 'unknown');
  }
});
test('unknown, checking and stale health stay neutral; invalid receipts cannot switch off', () => {
  const { options } = fixture();
  for (const [health, state, light] of [[null, 'unknown', 'unknown'], [receipt('checking'), 'checking', 'dim'],
    [{ ...receipt('unavailable'), expiresAt: NOW }, 'stale', 'dim'],
    [{ status: 'unavailable' }, 'unknown', 'unknown'],
    [{ ...receipt('healthy'), checkedAt: NOW + 1 }, 'stale', 'dim']]) {
    options.inspectHealth = () => health;
    const bot = officeAvailability(options).bots[0];
    assert.equal(bot.health.state, state); assert.equal(bot.light, light);
  }
});
test('model and harness remain distinct; no API or native probes; failed caches are unknown', () => {
  const { options, native } = fixture();
  native.agent.id = 'kimi'; native.agent.model = 'kimi-k2.5';
  options.getState = () => ({ bots: [native] });
  options.inspectHealth = () => { throw Error('must not inspect unscoped native receipts'); };
  options.getWorkspaceSnapshot = () => { throw Error('cache absent'); };
  const bot = officeAvailability(options).bots[0];
  assert.equal(bot.harnessName, 'Kimi Code Harness'); assert.equal(bot.model, 'kimi-k2.5');
  assert.equal(bot.light, 'unknown');
});
test('unobserved Magpie does not alter independent BOT health or invoke refresh/stop', () => {
  const { options } = fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-peek-'));
  const originalRefresh = MagpieManager.prototype.refresh, originalStop = MagpieManager.prototype.stop;
  MagpieManager.prototype.refresh = MagpieManager.prototype.stop = () => { throw Error('lifecycle touched'); };
  try {
    const host = withMagpieAvailabilityCache(createMagpieHost({ home: dir, config: { upsertProfile() { throw Error('config touched'); } } }));
    options.peekMagpie = () => host.peekStatus();
    const result = officeAvailability(options);
    assert.deepEqual(result.magpie, { installed: null, enabled: null, state: 'unknown', modelCount: 0 });
    assert.equal(result.bots[1].light, 'on'); assert.equal(result.bots[2].light, 'off');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    MagpieManager.prototype.refresh = originalRefresh; MagpieManager.prototype.stop = originalStop;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('actual IPC handler and preload entry only read caches; no lifecycle or scan/ensure paths', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf("  handle('office:availability'");
  const end = main.indexOf("  handle('agents:health'", start);
  assert.ok(start > 0 && end > start);
  const f = fixture(); let handler, healthReads = 0, cacheReads = 0;
  const forbidden = () => { throw Error('active operation'); };
  const context = { officeAvailability, handle: (channel, fn) => { assert.equal(channel, 'office:availability'); handler = fn; },
    currentState: f.options.getState(), executorCatalog: { bindingForBot: f.options.bindingForBot, describe: f.options.describeHarness },
    runtimeHealth: { inspect: () => { healthReads++; return receipt('unknown'); }, check: forbidden },
    botHealthPlan: () => ({ identity: {}, probe: forbidden }),
    agentWorkspace: { snapshot: forbidden, refresh: forbidden, _ensure: forbidden, workspace: {
      snapshot: () => { cacheReads++; return f.workspace; }, contextKey: () => 'local-context-a', scan: forbidden } },
    magpieManager: { peekStatus: () => ({ state: 'stopped' }), refresh: forbidden, invoke: forbidden } };
  vm.runInNewContext(main.slice(start, end), context);
  const result = handler();
  assert.equal(result.bots.length, 3); assert.equal(healthReads, 2); assert.equal(cacheReads, 1);
  const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  assert.ok(preload.includes("officeAvailability: () => ipcRenderer.invoke('office:availability')"));
});

test('Magpie cache observes explicit host calls only and sheds raw configuration', async () => {
  let calls = 0;
  const host = withMagpieAvailabilityCache({ invoke: async () => {
    calls++;
    return { status: { installed: { version: '0.7.2' }, enabled: false, state: 'stopped',
      models: [{ id: 'model' }], gatewayUrl: 'http://private', apiKey: 'secret' } };
  }, importSelectedBundle: async () => ({}), close: () => {} });
  assert.equal(host.peekStatus(), null); assert.equal(calls, 0);
  await host.invoke('disable');
  assert.deepEqual(host.peekStatus(), { installed: true, enabled: false, state: 'stopped', modelCount: 1 });
  assert.equal(calls, 1); const copy = host.peekStatus(); copy.enabled = true;
  assert.equal(host.peekStatus().enabled, false);
  assert.ok(!JSON.stringify(host.peekStatus()).includes('secret'));
  const { options } = fixture(); options.peekMagpie = () => host.peekStatus();
  const result = officeAvailability(options);
  assert.equal(result.magpie.state, 'stopped');
  assert.equal(result.bots[1].light, 'on'); assert.equal(result.bots[2].light, 'off');
});
test('available quota alone never claims verified model health or turns the light on', () => {
  const { options, quota } = fixture();
  quota.buckets[0].usedPercent = 10; quota.buckets[0].remainingPercent = 90;
  const bot = officeAvailability(options).bots[2];
  assert.equal(bot.quota.state, 'available'); assert.equal(bot.health.state, 'unknown');
  assert.equal(bot.light, 'unknown'); assert.equal(bot.reason, 'quota-available');
});
