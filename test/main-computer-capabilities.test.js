'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const agents = require('../src/agents');
const capabilityModule = require('../src/computer-capabilities');
const { hasWorkspaceBinding } = require('../src/agent-workspace-binding');
const { planApiDispatch } = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');
const MAIN = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const LOCAL = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const NODE = 'local_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa';
const OTHER = 'local_9933970b-f7d1-4eb0-ae81-f3a7aeec93fa';
const clone = value => structuredClone(value);
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze); Object.freeze(value);
  }
  return value;
}
function segment(from, until) {
  const start = MAIN.indexOf(from), end = MAIN.indexOf(until, start);
  assert(start >= 0 && end > start, 'Production source boundaries exist: ' + from);
  return MAIN.slice(start, end);
}
function browser(hostId) {
  return { id: 'chromium-browser', kind: 'browser', hostId, available: true,
    capabilities: ['navigate', 'capture', 'input', 'preview', 'takeover', 'browser-dom'] };
}
function desktop(hostId) {
  return { id: 'linux-desktop', kind: 'desktop', hostId, configured: true, available: true, nativeDesktop: true,
    acceptanceVersion: 'linux-desktop-v1', capabilities: ['capture', 'input', 'preview', 'takeover', 'desktop-open', 'desktop-launch'] };
}
function localBot(id = 'local_worker') { return { id, toolsEnabled: true, executionLocation: 'local' }; }
function nodeBot(id) { return { id, executionLocation: 'node', nodeHostId: NODE, toolsEnabled: true }; }
function remoteRow(id, { drivers = [browser(NODE), desktop(NODE)], ...extra } = {}) {
  const profile = { id, toolsEnabled: true, desktopEnabled: true };
  const api = { apiKey: 'owned-fixture-key', baseUrl: 'https://owned.invalid/v1', model: 'owned-model' };
  const runtime = describeAgentDriver('legacy');
  return { ...profile, screenDrivers: drivers, plans: [
    planApiDispatch(profile, api, runtime, { mode: 'browser', screenDriverId: 'chromium-browser' }),
    planApiDispatch(profile, api, runtime, { mode: 'desktop', screenDriverId: 'linux-desktop' })], ...extra };
}
function cachedReport(rows) {
  return { connected: true, epoch: 7, host: { id: NODE, kind: 'local', available: true, remote: true, name: 'Owned node' },
    screenDrivers: [browser(NODE), desktop(NODE)], screenDriver: browser(NODE), bots: rows };
}
function fixture({ bots = [localBot()], report = null } = {}) {
  const state = freeze({ bots: clone(bots) }), sourceBefore = JSON.stringify(state);
  let cache = report && freeze(clone(report)), handler;
  const calls = { status: 0, localDescription: 0, localScreenDescription: 0, forbidden: [] };
  const forbidden = name => () => { calls.forbidden.push(name); throw new Error('Read-only capabilities must never call ' + name); };
  const context = vm.createContext({ currentState: state, hasWorkspaceBinding,
    agents: { getSpec: agents.getSpec, runAgent: forbidden('runAgent'), detectAgents: forbidden('detectAgents') },
    require(name) { assert.equal(name, './src/computer-capabilities'); return capabilityModule; },
    remoteExecution: { statusForBot(id) { assert(state.bots.some(b => b.id === id)); calls.status++; return cache; },
      resolvedBotHost(id) { return state.bots.find(b => b.id === id)?.nodeHostId || cache?.host?.id || ''; }, screen: forbidden('remote.screen'),
      screens: forbidden('remote.screens'), connect: forbidden('remote.connect'), probe: forbidden('remote.probe'),
      plan: forbidden('remote.plan'), dispatch: forbidden('remote.dispatch') },
    executionHost: { describe() { calls.localDescription++; return { id: LOCAL, kind: 'local', available: true, screenDrivers: [browser(LOCAL)] }; },
      runNativeTask: forbidden('runNativeTask'), runAgentTask: forbidden('runAgentTask') },
    screens: { describe() { calls.localScreenDescription++; return browser(LOCAL); }, probe: forbidden('local.probe'),
      status: forbidden('local.screen.status'), open: forbidden('local.screen.open') },
    store: { save: forbidden('store.save'), ensureSpace: forbidden('store.ensureSpace') },
    handle(channel, callback) { assert.equal(channel, 'computer:capabilities'); handler = callback; }
  });
  // Load production lookup, route support and the exact IPC registration. No
  // test-side copy of selection/gating code can conceal a main-process error.
  vm.runInContext(segment('function botById(', '\nfunction assertExecutionOpen(') + '\n' +
    segment('function isNodeBot(', '\nfunction dispatchRemote(') + '\n' +
    segment('function nativeBrowserBridgeSupported(', '\nfunction runNativeBrowserChat(') + '\n' +
    segment("  handle('computer:capabilities',", "  handle('appearance:get',"), context);
  assert.equal(typeof handler, 'function');
  return { calls, state, context, read: id => handler({}, id),
    setReport(next) { cache = next && freeze(clone(next)); },
    assertReadOnly() { assert.equal(JSON.stringify(state), sourceBefore); assert.deepEqual(calls.forbidden, []); } };
}

test('the real IPC handler reads one cached node report and never probes, opens, executes or saves', () => {
  const report = cachedReport([remoteRow('worker')]), before = JSON.stringify(report);
  const f = fixture({ bots: [nodeBot('worker')], report });
  const result = f.read('worker');
  assert.equal(result.nativeDesktop.state, 'ready'); assert.equal(result.remoteDesktop.state, 'ready'); assert.equal(result.browserDom.state, 'ready');
  assert.match(result.nativeDesktop.reasonZh, /节点上次报告.*执行前仍会复核/);
  assert.equal(f.calls.status, 1); assert.equal(f.calls.localDescription, 0); assert.equal(f.calls.localScreenDescription, 0);
  assert.equal(JSON.stringify(report), before); f.assertReadOnly();
});

test('the real IPC handler selects the current Bot row rather than aggregate or another Bot’s ready drivers', () => {
  const readyA = remoteRow('A');
  const driversB = [{ ...browser(NODE), capabilities: ['capture'] }, { ...desktop(NODE), configured: false, available: false, nativeDesktop: false }];
  const f = fixture({ bots: [nodeBot('A'), nodeBot('B')], report: cachedReport([readyA, remoteRow('B', { drivers: driversB })]) });
  const a = f.read('A'), b = f.read('B');
  assert.equal(a.nativeDesktop.state, 'ready'); assert.equal(a.browserDom.state, 'ready');
  assert.equal(b.nativeDesktop.state, 'unsupported'); assert.equal(b.nativeDesktop.code, 'DESKTOP_NOT_CONFIGURED');
  assert.equal(b.browserDom.state, 'unsupported');
  f.setReport(cachedReport([readyA]));
  assert.equal(f.read('B').nativeDesktop.state, 'unknown'); assert.equal(f.read('B').browserDom.state, 'unknown');
  f.setReport(cachedReport([remoteRow('B', { drivers: undefined, screenDrivers: undefined })]));
  assert.equal(f.read('B').nativeDesktop.state, 'unknown');
  f.assertReadOnly();
});

test('connection loss, stale host identity and mismatched driver reports cannot remain available', () => {
  const report = cachedReport([remoteRow('worker')]);
  const f = fixture({ bots: [nodeBot('worker')], report });
  for (const change of [{ connected: false }, { host: { ...report.host, available: false } }, { host: { ...report.host, id: OTHER } },
    { bots: [remoteRow('worker', { drivers: [browser(OTHER), desktop(OTHER)] })] }]) {
    f.setReport({ ...report, ...change }); const value = f.read('worker');
    assert.equal(value.nativeDesktop.state, 'unknown'); assert.equal(value.remoteDesktop.state, 'unknown'); assert.equal(value.browserDom.state, 'unknown');
  }
  f.setReport(null); assert.equal(f.read('worker').nativeDesktop.state, 'unknown');
  f.assertReadOnly();
});

test('bound Claude CLI browser use is explicitly per-turn while tools remain off and binding data stays intact', () => {
  const binding = { workspaceId: 'aw_owned', botId: 'workspace_worker', agentInstanceId: 'agent_' + 'a'.repeat(24) };
  for (const id of ['claude']) {
    const bot = { id: 'bound_' + id, toolsEnabled: false, executionLocation: 'local', workspaceBinding: binding,
      agentWorkspaceNeedsSetup: false, agent: { id, transport: 'cli' } };
    const f = fixture({ bots: [bot] }), result = f.read(bot.id);
    assert.equal(result.permissionMode, 'per-turn'); assert.equal(result.nativeBrowserSupported, true); assert.equal(result.browserDom.state, 'ready');
    assert.equal(f.state.bots[0].toolsEnabled, false); assert.deepEqual(f.state.bots[0].workspaceBinding, binding);
    assert.equal(f.calls.status, 0); assert.equal(f.calls.localDescription, 1); assert.equal(f.calls.localScreenDescription, 1);
    f.assertReadOnly();
  }
});

test('fake binding metadata, migrated profiles, unsupported adapters and a public request-like flag confer no per-turn permission', () => {
  const genuineBinding = { workspaceId: 'aw_owned', botId: 'workspace_worker', agentInstanceId: 'agent_' + 'a'.repeat(24) };
  const base = { id: 'worker', toolsEnabled: false, executionLocation: 'local', agent: { id: 'claude', transport: 'cli' } };
  for (const change of [{}, { workspaceBinding: {} }, { workspaceBinding: true },
    { workspaceBinding: genuineBinding, agentWorkspaceNeedsSetup: true },
    { workspaceBinding: genuineBinding, agent: { id: 'kimi', transport: 'cli' } },
    { workspaceBinding: genuineBinding, agent: { id: 'codex', transport: 'cli' } },
    { workspaceBinding: genuineBinding, agent: { id: 'codex', transport: 'acp' } },
    { workspaceBrowserSupported: true, computerUse: 'browser', workspaceBrowserAuthority: {} }]) {
    const f = fixture({ bots: [{ ...base, ...change }] }), value = f.read('worker');
    assert.notEqual(value.permissionMode, 'per-turn');
    assert.notEqual(value.browserDom.state, 'ready');
    f.assertReadOnly();
  }
});

test('ordinary CLI and API permissions preserve their original tools gate, with no implicit browser grant or executor launch', () => {
  const f = fixture({ bots: [localBot('api'), { ...localBot('cli'), toolsEnabled: false, agent: { id: 'codex', transport: 'cli' } }] });
  assert.equal(f.read('api').permissionMode, 'tools'); assert.equal(f.read('api').browserDom.state, 'ready');
  const cli = f.read('cli'); assert.equal(cli.permissionMode, 'tools'); assert.equal(cli.browserDom.state, 'disabled');
  assert.equal(cli.nativeBrowserSupported, true); assert.equal(f.calls.status, 0);
  assert.throws(() => f.read('missing_bot'), /找不到这个机器人/); f.assertReadOnly();
});
