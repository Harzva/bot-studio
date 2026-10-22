'use strict';

// Owned MCP subprocess + real shared policy, ledger and browser driver. The
// page/window is a local fixture; no account, provider or external URL is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { DesktopTools } = require('../src/desktop-tools');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { ActionLedger } = require('../src/action-ledger');
const { contractForMessage } = require('../src/action-contract');
const { createNativeBrowserTools } = require('../src/native-browser-tools');
const { effectiveBotPermissions } = require('../src/bot-permissions');

const BOT = 'owned_workspace_worker', RUN = 'owned_workspace_browser_turn';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const fail = code => Object.assign(new Error(code), { code });
function windowFixture(inputs) {
  const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 820 }),
    toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]) };
  let url = '', destroyed = false;
  const webContents = Object.assign(new EventEmitter(), { getURL: () => url, getTitle: () => 'Owned page',
    stop() {}, setWindowOpenHandler() {}, executeJavaScript: async () => {}, capturePage: async () => image,
    sendInputEvent: event => inputs.push(event), insertText: text => inputs.push({ type: 'text', text }),
    invalidate() { this.emit('paint', {}, {}, image); } });
  return Object.assign(new EventEmitter(), { webContents, loadURL: async value => { url = value; },
    isDestroyed: () => destroyed, destroy() { destroyed = true; this.emit('closed'); } });
}
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-workspace-browser-policy-'));
  const state = { primaryBotId: 'owned_brain', agentWorkspaceRevision: 8, bots: [{ id: 'owned_brain' }, {
    id: BOT, toolsEnabled: false, desktopEnabled: false, containerEnabled: false, executionLocation: 'local',
    permissionRevision: 4, agent: { id: 'codex', transport: 'cli', model: 'owned-fixture' },
    workspaceBinding: { workspaceId: 'aw_owned_fixture', botId: BOT,
      agentInstanceId: 'agent_0123456789abcdef01234567', configRevision: 3 } }] };
  const persisted = structuredClone(state), inputs = [], observations = new Map(), touched = new Set(), grant = { live: true };
  const manager = new ScreenManager({ dir: directory, postInputFrameWaitMs: 1000, createWindow: () => windowFixture(inputs) });
  const screens = new BrowserScreenDriver({ manager });
  const host = new LocalExecutionHost({ dir: directory, screenDriver: screens });
  const desktop = new DesktopTools({ getState: () => state, screens, executionHost: host });
  const context = { botId: BOT, runId: RUN, hostId: host.describe().id, screenDriverId: screens.describe().id };
  const guard = options.guard || (() => {});
  const authorizeBrowser = options.noGrant ? undefined : options.authorizeBrowser || ((id, ctx) =>
    grant.live && id === BOT && ctx?.runId === RUN);
  const dependencyOptions = { selfOnly: true, beforeScreen: guard, authorizeBrowser };
  const deps = desktop.depsFor(BOT, observations, touched, dependencyOptions);
  const ledger = new ActionLedger(directory);
  const task = ledger.open({ botId: BOT, sourceMessageId: 'owned_workspace_message', runId: RUN,
    hostId: context.hostId, screenDriverId: context.screenDriverId,
    contract: contractForMessage({ botId: BOT, message: { role: 'user', text: '点击一次，不要重复。' } }) });
  const actionAuthority = { preflight: value => ledger.preflight(task.id, value),
    reserve: value => ledger.reserve(task.id, { ...value, runId: RUN }), settle: (id, value) => ledger.settle(task.id, id, value) };
  const bridge = await createNativeBrowserTools({ botId: BOT, guard, nodePath: process.execPath,
    signal: options.signal, abortRun: options.abortRun,
    policyOptions: { context, deps, actionAuthority, approve: options.approve || (async () => true) } });
  t.after(async () => { await bridge.close(); manager.closeAll(); await fs.rm(directory, { recursive: true, force: true }); });
  const opened = await screens.navigate(BOT, 'https://owned.invalid/workspace-fixture', { actor: 'agent' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return { state, persisted, inputs, observations, touched, grant, screens, bridge, desktop,
    dependencyOptions, deps, context, ledger, task };
}
function client(t, bridge) {
  const config = bridge.mcpServers[0];
  const processEnv = { ...process.env, ...Object.fromEntries(config.env.map(item => [item.name, item.value])) };
  const child = spawn(config.command, config.args, { env: processEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 0, buffer = '', exited = false, stderr = '';
  const pending = new Map();
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8'); let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
      const request = pending.get(message.id);
      if (request) { pending.delete(message.id); clearTimeout(request.timer); request.resolve(message); }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = new Promise(resolve => child.once('close', (code, signal) => {
    exited = true;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(fail('OWNED_MCP_CLOSED')); }
    pending.clear(); resolve({ code, signal });
  }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  function rpc(method, params) {
    const id = nextId++;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(fail('OWNED_MCP_TIMEOUT')); }, 5000);
      pending.set(id, { timer, resolve, reject });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); return response;
  }
  return { child, rpc, exit, get stderr() { return stderr; },
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'owned-workspace-policy', version: '1' } }),
    call: (name, args = {}) => rpc('tools/call', { name, arguments: args }) };
}
const assertUnchanged = fixture => {
  assert.deepEqual(fixture.state, fixture.persisted);
  assert.equal(effectiveBotPermissions(fixture.state, BOT).screen, false);
};

test('explicit owned browser turn operates the workspace Bot without changing its disabled persisted tool flag', async t => {
  const f = await fixture(t), x = client(t, f.bridge); await x.initialize();
  const capture = await x.call('screen_capture'); assert(capture.result.content.some(item => item.type === 'image'), JSON.stringify(capture));
  const schemas = (await x.rpc('tools/list')).result.tools;
  assert(!schemas.some(tool => /^(bots_|tasks_|desktop_|file_|memory_)/.test(tool.name)));
  assert(schemas.every(tool => tool.inputSchema.properties.botId === undefined));
  assertUnchanged(f); assert(f.touched.has(BOT)); assert(f.observations.has(BOT));
  const applied = await x.call('screen_click', { x: 20, y: 30 });
  assert.notEqual(applied.result.isError, true, JSON.stringify(applied));
  assert(f.inputs.length > 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 1);
  assertUnchanged(f); assert.equal(x.stderr, '');
});

test('workspace binding alone supplies no browser grant and a grant cannot access another Bot or run', async t => {
  const f = await fixture(t, { noGrant: true }), x = client(t, f.bridge); await x.initialize();
  assert.equal((await x.call('screen_capture')).result.structuredContent.code, 'SCREEN_PERMISSION_DENIED');
  assert.equal(f.inputs.length, 0); assert.equal(f.observations.size, 0); assertUnchanged(f);
  const live = await fixture(t);
  await assert.rejects(live.deps.screenCapture('owned_brain', live.context), { code: 'SCOPE_DENIED' });
  await assert.rejects(live.deps.screenCapture(BOT, { ...live.context, runId: 'other-turn' }), { code: 'SCREEN_PERMISSION_DENIED' });
  const unscoped = live.desktop.depsFor(BOT, new Map(), new Set(), { authorizeBrowser: () => true });
  await assert.rejects(unscoped.screenCapture(BOT, live.context), { code: 'SCREEN_PERMISSION_DENIED' });
  assertUnchanged(live);
});

test('new authorization is strictly synchronous true and cannot be supplied by tool arguments', async t => {
  const f = await fixture(t);
  for (const value of [false, undefined, 'true', 1, Promise.resolve(true)]) {
    const deps = f.desktop.depsFor(BOT, new Map(), new Set(), { selfOnly: true, authorizeBrowser: () => value });
    await assert.rejects(deps.screenCapture(BOT, f.context), { code: 'SCREEN_PERMISSION_DENIED' });
  }
  const x = client(t, f.bridge); await x.initialize();
  const forged = await x.call('screen_capture', { authorizeBrowser: true });
  assert.equal(forged.error.code, -32602); assert.equal(f.bridge.calls, 0);
  assertUnchanged(f);
});

test('turn grant covers no organization browser identity, node host, desktop, or management dependency', async t => {
  const f = await fixture(t);
  for (const key of ['orgSpaceId', 'workspaceId', 'instanceId']) {
    const context = { ...f.context, [key]: 'organization-instance' };
    await assert.rejects(f.deps.screenCapture(BOT, context), { code: 'SCREEN_PERMISSION_DENIED' });
    await assert.rejects(f.deps.browserSnapshot(BOT, context), { code: 'SCREEN_PERMISSION_DENIED' });
  }
  const desktop = f.desktop.depsFor(BOT, new Map(), new Set(), {
    ...f.dependencyOptions, screenDriverId: 'linux-desktop' });
  await assert.rejects(desktop.screenCapture(BOT, f.context), { code: 'DESKTOP_PERMISSION_DENIED' });
  for (const name of ['listBots', 'createBot', 'dispatch', 'writeMemory', 'writeFile', 'desktopOpen', 'desktopLaunch']) assert.equal(f.deps[name], undefined);
  const worker = f.state.bots.find(bot => bot.id === BOT);
  worker.executionLocation = 'node';
  await assert.rejects(f.deps.screenCapture(BOT, f.context), { code: 'REMOTE_TASK_REQUIRED' });
  worker.executionLocation = 'local'; assertUnchanged(f);
});

test('the ephemeral grant preserves approval refusal and creates no input or budget reservation', async t => {
  let approvals = 0;
  const f = await fixture(t, { approve: async () => { approvals++; return false; } }), x = client(t, f.bridge); await x.initialize();
  await x.call('screen_capture');
  const denied = await x.call('screen_click', { x: 20, y: 30 });
  assert.equal(denied.result.structuredContent.code, 'DENIED'); assert.equal(approvals, 1);
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0); assertUnchanged(f);
});

test('revoking an in-memory browser grant while approval waits is checked again before effect and budget', async t => {
  const entered = deferred(), release = deferred(); t.after(() => release.resolve());
  const f = await fixture(t, { approve: async () => { entered.resolve(); await release.promise; return true; } });
  const x = client(t, f.bridge); await x.initialize(); await x.call('screen_capture');
  const pending = x.call('screen_click', { x: 20, y: 30 }); await entered.promise;
  f.grant.live = false; release.resolve();
  assert.equal((await pending).result.structuredContent.code, 'SCREEN_PERMISSION_DENIED');
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
  assertUnchanged(f);
});

test('turn cancellation while approval waits rejects a later answer and preserves no side effect', async t => {
  const controller = new AbortController(), entered = deferred(), release = deferred(); t.after(() => release.resolve());
  const f = await fixture(t, { signal: controller.signal,
    approve: async () => { entered.resolve(); await release.promise; return true; } });
  const x = client(t, f.bridge); await x.initialize(); await x.call('screen_capture');
  const pending = x.call('screen_click', { x: 20, y: 30 }); await entered.promise;
  const disconnected = assert.rejects(pending, { code: 'OWNED_MCP_CLOSED' });
  controller.abort(); release.resolve(); await f.bridge.drain(); await x.exit;
  // A turn abort closes MCP; it does not fabricate a successful tool response.
  await disconnected;
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0); assertUnchanged(f);
});

test('human takeover invalidates old coordinates and re-observation never replenishes the original one-click budget', async t => {
  const f = await fixture(t), x = client(t, f.bridge); await x.initialize();
  const original = await x.call('screen_capture'); assert.notEqual(original.result.isError, true, JSON.stringify(original));
  const originalGeneration = f.observations.get(BOT).generation;
  f.screens.control(BOT, 'takeover'); f.screens.control(BOT, 'release');
  assert(f.screens.status(BOT).generation > originalGeneration);
  const stale = await x.call('screen_click', { x: 20, y: 30 });
  assert(['STALE_SCREEN', 'SCREEN_NEEDS_OBSERVATION'].includes(stale.result.structuredContent.code));
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
  await x.call('screen_capture');
  const applied = await x.call('screen_click', { x: 20, y: 30 }); assert.notEqual(applied.result.isError, true, JSON.stringify(applied));
  const count = f.inputs.length; assert(count > 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 1);
  const extra = await x.call('screen_click', { x: 20, y: 30 });
  assert.equal(extra.result.structuredContent.code, 'ACTION_BUDGET_EXCEEDED'); assert.equal(f.inputs.length, count);
  assertUnchanged(f);
});
