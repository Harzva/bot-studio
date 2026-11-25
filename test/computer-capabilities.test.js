'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { describeComputerCapabilities } = require('../src/computer-capabilities');
const ui = require('../renderer/openbot-computer-capabilities');
const { planApiDispatch } = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');
const HOST = 'local_73e92d36-27a2-48e2-ad1f-c8d203dab683';
const NODE = 'node_0033970b-f7d1-4eb0-ae81-f3a7aeec93fa';

// Use the actual driver description, without ever constructing a real window.
function driverDescription() {
  const manager = {};
  for (const name of ['list', 'status', 'navigate', 'capture', 'act', 'control', 'waitForAgent', 'checkCondition', 'close', 'show', 'shots', 'shotsDir', 'closeAll', 'browserSnapshot', 'browserAct']) {
    manager[name] = () => { throw new Error('Capability projection must not execute anything'); };
  }
  return new BrowserScreenDriver({ manager, hostId: HOST }).describe();
}
function fixture(overrides = {}) {
  return { bot: { id: 'worker', toolsEnabled: true },
    host: { id: HOST, name: 'This Mac', kind: 'local', available: true },
    screenDriver: driverDescription(), ...overrides };
}
function project(overrides) { return describeComputerCapabilities(fixture(overrides)); }
function remoteFixture() {
  const bot = { id: 'worker', toolsEnabled: true, desktopEnabled: true, executionLocation: 'node', nodeHostId: NODE };
  const host = { id: NODE, kind: 'node', available: true, connected: true };
  const browser = { ...driverDescription(), hostId: NODE, remote: true };
  const desktop = { id: 'linux-desktop', kind: 'desktop', hostId: NODE, configured: true, available: true,
    nativeDesktop: true, acceptanceVersion: 'linux-desktop-v1',
    capabilities: ['capture', 'input', 'preview', 'takeover', 'desktop-open', 'desktop-launch', 'desktop-files'] };
  const plan = mode => planApiDispatch(bot, { apiKey: 'owned-fixture-key', baseUrl: 'https://owned.invalid/v1', model: 'owned-model' },
    describeAgentDriver('legacy'), { mode, screenDriverId: mode === 'desktop' ? desktop.id : browser.id });
  const remoteBot = { id: bot.id, toolsEnabled: true, desktopEnabled: true, screenDrivers: [browser, desktop], plans: [plan('browser'), plan('desktop')] };
  return { bot, host, remoteBot, screenDrivers: remoteBot.screenDrivers };
}

test('actual browser driver enables DOM, with screenshot understanding honestly unknown', () => {
  const value = project();
  assert.equal(value.browserDom.state, 'ready');
  assert.equal(value.browserVisual.state, 'unknown');
  assert.equal(value.modelVision.state, 'unknown');
  assert.equal(value.target.id, HOST);
  assert.equal(value.target.verified, true);
  assert.equal(value.nativeBrowserSupported, false);
});
test('capability check does not probe devices, call descriptions, or mutate frozen input', () => {
  const input = fixture();
  const before = JSON.stringify(input);
  Object.freeze(input.bot); Object.freeze(input.host); Object.freeze(input.screenDriver.capabilities); Object.freeze(input.screenDriver); Object.freeze(input);
  const result = describeComputerCapabilities(input);
  assert.equal(JSON.stringify(input), before);
  result.target.id = 'changed';
  assert.equal(input.host.id, HOST);
  assert.equal(project({ screenDriver: { describe() { throw new Error('No probing'); } } }).browserDom.state, 'unknown');
});
test('missing Bot and missing verified host stay unknown', () => {
  assert.equal(describeComputerCapabilities().browserDom.code, 'BOT_UNAVAILABLE');
  for (const host of [{}, { id: HOST, available: false, kind: 'local' }, { id: HOST, available: true }]) {
    assert.equal(project({ host }).browserDom.code, 'EXECUTION_TARGET_UNVERIFIED');
  }
});
test('known vision support affects visual use only, not DOM controls', () => {
  const yes = project({ modelVision: true }), no = project({ modelVision: false });
  assert.equal(yes.browserVisual.state, 'ready');
  assert.equal(no.browserVisual.state, 'unsupported');
  assert.equal(no.browserVisual.code, 'MODEL_VISION_UNSUPPORTED');
  assert.equal(no.browserDom.state, 'ready');
  assert.equal(project({ modelVision: 'true' }).browserVisual.state, 'unknown');
});
test('description does not turn disabled tools on, including the Main Bot', () => {
  for (const toolsEnabled of [undefined, false, 'true', 1]) {
    const bot = { id: 'main', isPrimary: true, toolsEnabled };
    const result = project({ bot, modelVision: true });
    assert.equal(result.browserDom.state, 'disabled');
    assert.equal(result.browserVisual.state, 'disabled');
    assert.equal(bot.toolsEnabled, toolsEnabled);
  }
});
test('advertised browser features are per driver rather than inferred from a name', () => {
  const description = driverDescription();
  const withoutDom = project({ screenDriver: { ...description, capabilities: ['navigate', 'capture', 'input'] }, modelVision: true });
  assert.equal(withoutDom.browserDom.state, 'unsupported');
  assert.equal(withoutDom.browserVisual.state, 'ready');
  assert.equal(project({ screenDriver: { ...description, capabilities: ['browser-dom', 'capture'] } }).browserVisual.state, 'unsupported');
  assert.equal(project({ screenDriver: { ...description, capabilities: undefined } }).browserDom.state, 'unsupported');
});
test('mismatched and unbound drivers are never advertised as ready', () => {
  for (const change of [{ hostId: NODE }, { hostId: null }, { id: '' }, { kind: 'desktop' }]) {
    assert.equal(project({ screenDriver: { ...driverDescription(), ...change } }).browserDom.code, 'SCREEN_DRIVER_UNVERIFIED');
  }
});
test('native CLI support needs explicit adapter proof, independent of permissions', () => {
  const bot = { id: 'cli', toolsEnabled: true, agent: { id: 'codex', name: 'Codex', transport: 'cli' } };
  assert.equal(project({ bot }).browserDom.code, 'AGENT_BRIDGE_UNSUPPORTED');
  assert.equal(project({ bot, cliBridgeSupported: 'true' }).nativeBrowserSupported, false);
  const supported = project({ bot, cliBridgeSupported: true });
  assert.equal(supported.nativeBrowserSupported, true);
  assert.equal(supported.browserDom.state, 'ready');
  assert.equal(supported.requestRequired, true);
  assert.deepEqual(supported.executor, { kind: 'cli', id: 'codex', name: 'Codex' });
  const off = project({ bot: { ...bot, toolsEnabled: false }, cliBridgeSupported: true });
  assert.equal(off.nativeBrowserSupported, true);
  assert.equal(off.browserDom.state, 'disabled');
});
test('ACP support is adapter proof, not an inference from the provider label', () => {
  const bot = { id: 'acp', toolsEnabled: true, agent: { id: 'other', transport: 'acp' } };
  const available = project({ bot, cliBridgeSupported: true });
  assert.equal(available.executor.kind, 'acp');
  assert.equal(available.nativeBrowserSupported, true);
  assert.equal(project({ bot }).browserDom.state, 'unsupported');
});
test('workspace binding and setup boundary override browser capability', () => {
  for (const change of [{ workspaceBinding: {} }, { workspaceBinding: false }, { agentWorkspaceNeedsSetup: true }]) {
    const value = project({ bot: { id: 'worker', toolsEnabled: true, agent: { id: 'codex' }, ...change }, cliBridgeSupported: true, modelVision: true });
    assert.equal(value.browserDom.code, 'WORKSPACE_BROWSER_UNSUPPORTED');
    assert.equal(value.browserVisual.state, 'unsupported');
    assert.equal(value.nativeBrowserSupported, false);
  }
});
test('remote selection cannot borrow a local host or driver', () => {
  const bot = { id: 'worker', toolsEnabled: true, executionLocation: 'node', nodeHostId: NODE };
  const local = project({ bot });
  assert.equal(local.target.kind, 'node');
  assert.equal(local.target.id, NODE);
  assert.equal(local.target.verified, false);
  assert.equal(local.browserDom.state, 'unknown');
  const remoteHost = { id: NODE, kind: 'node', available: true, connected: true };
  assert.equal(project({ bot, host: remoteHost }).browserDom.code, 'REMOTE_BOT_UNVERIFIED');
});
test('remote capabilities need exact selected identity, this Bot’s report and a current handshake', () => {
  const input = remoteFixture();
  assert.equal(project(input).browserDom.state, 'ready');
  for (const change of [{ connected: false }, { available: false }, { id: HOST }]) {
    assert.equal(project({ ...input, host: { ...input.host, ...change } }).browserDom.state, 'unknown');
  }
  assert.equal(project({ ...input, bot: { ...input.bot, nodeHostId: '' } }).browserDom.state, 'unknown');
  assert.equal(project({ ...input, remoteBot: null }).browserDom.state, 'unknown');
});
test('remote native CLI bridge stays unsupported even with a verified remote browser', () => {
  const value = project({ bot: { id: 'cli', toolsEnabled: true, executionLocation: 'node', nodeHostId: NODE, agent: { id: 'codex' } },
    host: { id: NODE, kind: 'node', available: true, connected: true },
    screenDriver: { ...driverDescription(), hostId: NODE }, cliBridgeSupported: true });
  assert.equal(value.browserDom.code, 'REMOTE_AGENT_BRIDGE_UNSUPPORTED');
  assert.equal(value.nativeBrowserSupported, false);
});
test('a local Mac never borrows native desktop or takeover capability from arbitrary flags', () => {
  const input = fixture(); input.host.nativeDesktop = true; input.host.remoteDesktop = true;
  input.screenDriver.nativeDesktop = true; input.screenDriver.remoteDesktop = true;
  input.screenDriver.capabilities.push('native-desktop', 'remote-desktop');
  const result = describeComputerCapabilities(input);
  assert.equal(result.nativeDesktop.state, 'unsupported');
  assert.equal(result.remoteDesktop.state, 'unsupported');
});

// A tiny DOM double lets this test inspect the real rendering code without
// installing dependencies or loading the full app and its private profiles.
function documentFixture() {
  const doc = { createElement(tag) { return new Element(tag); } };
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.ownerDocument = doc; this.attributes = {}; this.textContent = ''; }
    appendChild(child) { this.children.push(child); return child; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; }
    get firstChild() { return this.children[0] || null; }
    setAttribute(name, value) { this.attributes[name] = value; }
    set innerHTML(_) { throw new Error('Capability rendering must use textContent'); }
  }
  const flatten = element => [element, ...element.children.flatMap(flatten)];
  return { container: doc.createElement('div'), flatten };
}
test('capability UI is compact, semantic, read-only, and safely renders external names', () => {
  const { container, flatten } = documentFixture();
  const snapshot = project(); snapshot.executor.name = '<img src=x onerror=alert(1)>';
  const before = JSON.stringify(snapshot);
  const mounted = ui.render(container, snapshot);
  const all = flatten(container);
  assert.equal(container.children.length, 2);
  assert.equal(mounted.details.tagName, 'details');
  assert.equal(mounted.details.attributes.open, undefined);
  assert.equal(all.filter(el => el.tagName === 'dt').length, 6);
  assert.equal(all.filter(el => el.tagName === 'dd').length, 6);
  assert.equal(all.filter(el => ['button', 'input', 'a', 'img', 'script'].includes(el.tagName)).length, 0);
  assert(all.some(el => el.textContent === snapshot.executor.name));
  assert.equal(JSON.stringify(snapshot), before);
});
test('rerender replaces old device information and uses the existing translator', () => {
  const { container, flatten } = documentFixture();
  ui.render(container, project());
  ui.render(container, project({ bot: { id: 'worker', executionLocation: 'node', nodeHostId: NODE } }), { tr: zh => zh });
  const all = flatten(container);
  assert.equal(container.children.length, 2);
  assert(all.some(el => el.textContent.includes('所选节点')));
  assert(!all.some(el => el.textContent === 'This Mac'));
  assert(!all.some(el => el.textContent === 'This device'));
});
test('empty projection produces explanatory unknown states without controls', () => {
  const { container, flatten } = documentFixture();
  assert.equal(ui.render(null, {}), null);
  ui.render(container, null);
  assert(flatten(container).some(el => el.textContent.includes('Capability information is not available')));
});

test('supported existing workspace bindings expose per-turn browser use without changing their tools flag', () => {
  const bot = { id: 'bound', toolsEnabled: false, executionLocation: 'local', agentWorkspaceNeedsSetup: false,
    agent: { id: 'claude', transport: 'cli' }, workspaceBinding: { workspaceId: 'aw_owned', botId: 'workspace_worker', agentInstanceId: 'agent_' + 'a'.repeat(24) } };
  const before = structuredClone(bot);
  const result = project({ bot, cliBridgeSupported: true, workspaceBrowserSupported: true });
  assert.equal(result.nativeBrowserSupported, true); assert.equal(result.permissionMode, 'per-turn');
  assert.equal(result.browserDom.state, 'ready'); assert.equal(result.requestRequired, true); assert.deepEqual(bot, before);
  assert.equal(project({ bot, cliBridgeSupported: true }).nativeBrowserSupported, false);
  for (const change of [{ toolsEnabled: true }, { workspaceBinding: {} }, { agentWorkspaceNeedsSetup: true }, { agent: { id: 'kimi', transport: 'cli' } }, { agent: { id: 'codex', transport: 'cli' } }, { agent: { id: 'codex', transport: 'acp' } }]) {
    const value = project({ bot: { ...bot, ...change }, cliBridgeSupported: true, workspaceBrowserSupported: true });
    assert.equal(value.nativeBrowserSupported, false); assert.equal(value.browserDom.state, 'unsupported');
  }
  const ordinary = project({ bot: { id: 'ordinary', toolsEnabled: false, agent: { id: 'claude' } }, cliBridgeSupported: true });
  assert.equal(ordinary.permissionMode, 'tools'); assert.equal(ordinary.browserDom.state, 'disabled');
});

test('Linux desktop and remote takeover reflect this Bot’s cached accepted driver and matching plan', () => {
  const input = remoteFixture(), value = project(input);
  assert.equal(value.nativeDesktop.state, 'ready'); assert.equal(value.remoteDesktop.state, 'ready');
  assert.match(value.nativeDesktop.reasonZh, /节点上次报告.*执行前仍会复核/);
  assert.match(value.remoteDesktop.reasonZh, /节点上次报告.*操作前仍会复核/);
  assert.equal(value.target.kind, 'node');
  assert.equal(value.nativeBrowserSupported, false, 'Remote API desktop is not a local CLI bridge');
  const localFlagOff = project({ ...input, bot: { ...input.bot, toolsEnabled: false, desktopEnabled: false } });
  assert.equal(localFlagOff.nativeDesktop.state, 'ready', 'Use the actual node Bot permission rather than a local mirror flag');
  assert.equal(localFlagOff.browserDom.state, 'ready');
});

test('aggregate host drivers and another Bot’s available desktop cannot become this Bot’s capability', () => {
  const input = remoteFixture();
  const aggregateOnly = project({ ...input, host: { ...input.host, screenDrivers: input.screenDrivers, nativeDesktop: true }, screenDrivers: undefined });
  assert.equal(aggregateOnly.nativeDesktop.state, 'unknown'); assert.equal(aggregateOnly.browserDom.state, 'unknown');
  assert.equal(project({ ...input, remoteBot: { ...input.remoteBot, id: 'another_bot' } }).nativeDesktop.state, 'unknown');
  assert.equal(project({ ...input, screenDrivers: input.screenDrivers.map(driver => ({ ...driver, hostId: HOST })) }).nativeDesktop.state, 'unknown');
  assert.equal(project({ ...input, host: { ...input.host, connected: false } }).nativeDesktop.state, 'unknown');
  assert.equal(project({ ...input, screenDrivers: [...input.screenDrivers, input.screenDrivers[1]] }).nativeDesktop.state, 'unknown');
});

test('desktop configuration, acceptance, availability and permission remain distinct honest states', () => {
  const original = remoteFixture();
  function withDesktop(change) {
    return project({ ...original, screenDrivers: original.screenDrivers.map(driver => driver.kind === 'desktop' ? { ...driver, ...change } : driver) });
  }
  assert.equal(withDesktop({ configured: false }).nativeDesktop.state, 'unsupported');
  assert.equal(withDesktop({ configured: undefined }).nativeDesktop.state, 'unknown');
  assert.equal(withDesktop({ acceptanceVersion: undefined }).nativeDesktop.state, 'unknown');
  assert.equal(withDesktop({ acceptanceVersion: null }).nativeDesktop.state, 'unsupported');
  assert.equal(withDesktop({ acceptanceVersion: 'future-unverified' }).nativeDesktop.state, 'unsupported');
  assert.equal(withDesktop({ available: false }).nativeDesktop.state, 'unknown');
  assert.equal(withDesktop({ available: undefined }).nativeDesktop.state, 'unknown');
  assert.equal(withDesktop({ capabilities: undefined }).nativeDesktop.state, 'unknown');
  assert.equal(withDesktop({ nativeDesktop: false }).nativeDesktop.state, 'unknown');
  for (const desktopEnabled of [undefined, false]) {
    const value = project({ ...original, remoteBot: { ...original.remoteBot, desktopEnabled } });
    assert.equal(value.nativeDesktop.state, desktopEnabled === false ? 'disabled' : 'unknown');
    assert.equal(value.remoteDesktop.state, value.nativeDesktop.state);
  }
});

test('a desktop plan must match the current Bot, driver and API descriptor rather than a ready-looking summary', () => {
  const input = remoteFixture(), desktopPlan = input.remoteBot.plans[1];
  for (const plans of [[], [{ ...desktopPlan, screenDriverId: 'chromium-browser' }],
    [{ ...desktopPlan, apiExecution: { ...desktopPlan.apiExecution, botId: 'another_bot' } }],
    [{ ...desktopPlan, agentId: 'codex' }], [{ ...desktopPlan, apiExecution: { ...desktopPlan.apiExecution, fingerprint: 'broken' } }]]) {
    const value = project({ ...input, remoteBot: { ...input.remoteBot, available: true, plans } });
    assert.equal(value.nativeDesktop.state, 'unknown'); assert.equal(value.remoteDesktop.state, 'unknown');
  }
});

test('desktop screenshot/input support and human preview/takeover support are evaluated separately', () => {
  const input = remoteFixture();
  function value(caps) { return project({ ...input, screenDrivers: input.screenDrivers.map(driver => driver.kind === 'desktop' ? { ...driver, capabilities: caps } : driver) }); }
  assert.equal(value(['capture', 'input']).nativeDesktop.state, 'ready');
  assert.equal(value(['capture', 'input']).remoteDesktop.state, 'unsupported');
  assert.equal(value(['preview', 'takeover']).nativeDesktop.state, 'unsupported');
  assert.equal(value(['capture', 'input', 'preview', 'takeover']).remoteDesktop.state, 'ready');
});

test('remote browser support requires node tools and a matching browser plan, without borrowing the local driver', () => {
  const input = remoteFixture();
  assert.equal(project({ ...input, remoteBot: { ...input.remoteBot, toolsEnabled: false } }).browserDom.state, 'disabled');
  assert.equal(project({ ...input, remoteBot: { ...input.remoteBot, toolsEnabled: undefined } }).browserDom.state, 'unknown');
  assert.equal(project({ ...input, remoteBot: { ...input.remoteBot, plans: [input.remoteBot.plans[1]] } }).browserDom.state, 'unknown');
  assert.equal(project({ ...input, screenDrivers: [], screenDriver: driverDescription() }).browserDom.state, 'unknown');
});

test('the complete remote report remains a pure cached projection and cannot probe or change permissions', () => {
  const input = remoteFixture(), before = JSON.stringify(input);
  input.host.probe = () => { throw new Error('Must not probe a node'); };
  input.screenDrivers.forEach(driver => { driver.probe = input.host.probe; Object.freeze(driver.capabilities); Object.freeze(driver); });
  Object.freeze(input.remoteBot); Object.freeze(input.host); Object.freeze(input.bot); Object.freeze(input.screenDrivers); Object.freeze(input);
  const value = describeComputerCapabilities(input);
  assert.equal(value.nativeDesktop.state, 'ready'); assert.equal(JSON.stringify(input), before);
});
