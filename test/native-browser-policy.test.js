'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const { LocalExecutionHost } = require('../src/execution-hosts');
const { DesktopTools } = require('../src/desktop-tools');
const { ActionLedger } = require('../src/action-ledger');
const { contractForMessage } = require('../src/action-contract');
const { createNativeBrowserTools } = require('../src/native-browser-tools');

const BOT = 'owned_worker';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
function fakeWindow(inputs) {
  const image = { isEmpty: () => false, getSize: () => ({ width: 1280, height: 820 }), toPNG: () => PNG };
  let url = '', destroyed = false;
  const wc = Object.assign(new EventEmitter(), {
    getURL: () => url, getTitle: () => 'Owned fixture page', stop() {}, setWindowOpenHandler() {},
    capturePage: async () => image, executeJavaScript: async () => {},
    sendInputEvent: event => inputs.push(event), insertText: text => inputs.push({ type: 'text', text }),
    invalidate() { wc.emit('paint', {}, {}, image); }
  });
  return Object.assign(new EventEmitter(), { webContents: wc, async loadURL(next) { url = next; },
    isDestroyed: () => destroyed, destroy() { destroyed = true; this.emit('closed'); } });
}
async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-native-policy-'));
  const state = { primaryBotId: 'owned_brain', bots: [{ id: 'owned_brain' }, { id: BOT, toolsEnabled: true }] };
  const inputs = [], observations = new Map(), touched = new Set();
  const manager = new ScreenManager({ dir, recognizeText: options.recognizeText, postInputFrameWaitMs: 1000, createWindow: () => fakeWindow(inputs) });
  const screens = new BrowserScreenDriver({ manager });
  const host = new LocalExecutionHost({ dir, screenDriver: screens });
  const ledger = new ActionLedger(dir);
  const task = ledger.open({ botId: BOT, sourceMessageId: 'owned_message', runId: 'owned_run',
    contract: contractForMessage({ botId: BOT, message: { role: 'user', text: '点击一次，不要重复。' } }),
    hostId: host.describe().id, screenDriverId: screens.describe().id });
  const run = { runId: 'owned_run', botId: BOT, hostId: host.describe().id, screenDriverId: screens.describe().id };
  const guard = options.guard || (() => {});
  const desktop = new DesktopTools({ getState: () => state, screens, executionHost: host });
  const deps = desktop.depsFor(BOT, observations, touched, { selfOnly: true, beforeScreen: guard });
  let beforeModelCalls = 0;
  const authority = { preflight: value => ledger.preflight(task.id, value),
    reserve: value => ledger.reserve(task.id, { ...value, runId: 'owned_run' }), settle: (id, value) => ledger.settle(task.id, id, value) };
  const bridge = await createNativeBrowserTools({ botId: BOT, nodePath: process.execPath, guard,
    signal: options.signal, abortRun: options.abortRun,
    policyOptions: { context: run, deps, actionAuthority: authority, approve: options.approve || (async () => true),
      // This is the API hook from the shared policy. Calling it before an
      // already-decided CLI action silently replaces that action's observation.
      beforeModel: async ({ messages, signal }) => {
        beforeModelCalls++; await deps.screenCapture(BOT, { ...run, signal });
        messages.push({ role: 'user', content: 'A new frame which the CLI has not received' });
      } } });
  t.after(async () => { await bridge.close(); manager.closeAll(); await fs.rm(dir, { recursive: true, force: true }); });
  await screens.navigate(BOT, 'https://owned.invalid/fixture', { actor: 'agent' });
  return { bridge, screens, inputs, observations, ledger, task, state, beforeModelCalls: () => beforeModelCalls };
}
function client(t, bridge) {
  const config = bridge.mcpServers[0], env = Object.fromEntries(config.env.map(entry => [entry.name, entry.value]));
  const child = spawn(config.command, config.args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let sequence = 0, buffer = '', exited = false, stderr = '';
  const messages = [], events = new EventEmitter();
  child.stdin.on('error', () => {});
  child.stdout.on('data', data => {
    buffer += data.toString('utf8'); let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      if (line) { messages.push(JSON.parse(line)); events.emit('message'); }
    }
  });
  child.stderr.on('data', data => { stderr += data; });
  const exit = new Promise(resolve => child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); }));
  t.after(async () => { if (!exited) child.kill('SIGTERM'); await exit; });
  function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
  function rpc(method, params, id = sequence++) {
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { events.removeListener('message', check); reject(new Error('Owned protocol response timed out')); }, 5000);
      function check() {
        const response = messages.find(value => value.id === id);
        if (response) { clearTimeout(timer); events.removeListener('message', check); resolve(response); }
      }
      events.on('message', check);
    });
    send({ jsonrpc: '2.0', id, method, params }); return response;
  }
  return { child, rpc, send, messages, exit, get stderr() { return stderr; },
    initialize: () => rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'owned-native-policy', version: '1' } }),
    call: (name, args = {}, id) => rpc('tools/call', { name, arguments: args }, id) };
}

test('native tool schemas expose a fixed personal browser and reject a forged Bot route before policy', async t => {
  const f = await fixture(t), x = client(t, f.bridge); await x.initialize();
  const tools = (await x.rpc('tools/list')).result.tools;
  assert(tools.some(tool => tool.name === 'screen_click'));
  for (const tool of tools) {
    assert.equal(tool.inputSchema.properties.botId, undefined);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const forged = await x.call('screen_click', { botId: 'owned_brain', x: 1, y: 2 });
  assert.equal(forged.error.code, -32602);
  assert.equal(f.bridge.calls, 0); assert.equal(f.inputs.length, 0);
});

test('cancelling an MCP call while approval is open prevents a later approval from sending input', async t => {
  const entered = deferred(), release = deferred(), cancelled = deferred(); let aborts = 0;
  t.after(() => release.resolve());
  const f = await fixture(t, { abortRun() { aborts++; cancelled.resolve(); },
    approve: async () => { entered.resolve(); await release.promise; return true; } });
  const x = client(t, f.bridge); await x.initialize();
  const image = await x.call('screen_capture'); assert.equal(image.result.isError, undefined, JSON.stringify(image));
  const pending = x.call('screen_click', { x: 20, y: 30 }, 'owned_cancel');
  await entered.promise;
  x.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'owned_cancel' } });
  await cancelled.promise; release.resolve();
  const result = await pending; await f.bridge.drain();
  assert.equal(result.result.structuredContent.code, 'ABORTED');
  assert.equal(aborts, 1); assert.equal(f.inputs.length, 0);
  assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
  const later = await x.call('screen_capture');
  assert.equal(later.result.structuredContent.code, 'ABORTED');
});

test('closing the provider transport while approval is open cancels its native policy work', async t => {
  const entered = deferred(), release = deferred(), cancelled = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, { abortRun: () => cancelled.resolve(),
    approve: async () => { entered.resolve(); await release.promise; return true; } });
  const x = client(t, f.bridge); await x.initialize(); await x.call('screen_capture');
  x.send({ jsonrpc: '2.0', id: 'owned_disconnect', method: 'tools/call', params: { name: 'screen_click', arguments: { x: 20, y: 30 } } });
  await entered.promise; x.child.stdin.end(); await x.exit; await cancelled.promise;
  release.resolve(); await f.bridge.drain();
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
});

test('after human takeover, old coordinates fail without hidden refresh and a fresh screenshot permits only the original budget', async t => {
  const f = await fixture(t), x = client(t, f.bridge); await x.initialize();
  const original = await x.call('screen_capture'); assert(original.result.content.some(block => block.type === 'image'), JSON.stringify(original));
  const generation = f.observations.get(BOT).generation;
  f.screens.control(BOT, 'takeover'); f.screens.control(BOT, 'release');
  assert(f.screens.status(BOT).generation > generation);
  const stale = await x.call('screen_click', { x: 20, y: 30 });
  assert.equal(stale.result.isError, true);
  assert(['STALE_SCREEN', 'SCREEN_NEEDS_OBSERVATION'].includes(stale.result.structuredContent.code));
  assert.equal(f.beforeModelCalls(), 0, 'A CLI decision must not run the API before-model refresh hook');
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
  const fresh = await x.call('screen_capture'); assert(fresh.result.content.some(block => block.type === 'image'));
  const applied = await x.call('screen_click', { x: 20, y: 30 });
  assert.notEqual(applied.result.isError, true, JSON.stringify(applied));
  const afterOne = f.inputs.length; assert(afterOne > 0);
  assert.equal(f.ledger.inspect(f.task.id).reservations.length, 1);
  const extra = await x.call('screen_click', { x: 20, y: 30 });
  assert.equal(extra.result.structuredContent.code, 'ACTION_BUDGET_EXCEEDED');
  assert.equal(f.inputs.length, afterOne);
});

test('permission revocation during approval is rechecked before any native input or reservation', async t => {
  const entered = deferred(), release = deferred(); t.after(() => release.resolve());
  const f = await fixture(t, { approve: async () => { entered.resolve(); await release.promise; return true; } });
  const x = client(t, f.bridge); await x.initialize(); await x.call('screen_capture');
  const pending = x.call('screen_click', { x: 20, y: 30 }); await entered.promise;
  f.state.bots.find(bot => bot.id === BOT).toolsEnabled = false; release.resolve();
  const result = await pending;
  assert.equal(result.result.structuredContent.code, 'SCREEN_PERMISSION_DENIED');
  assert.equal(f.inputs.length, 0); assert.equal(f.ledger.inspect(f.task.id).reservations.length, 0);
});


test('OCR travels through the real private MCP bridge, preserving observation ID, approval and action budget', async t => {
  let approvals = 0;
  const f = await fixture(t, { approve: async () => { approvals++; return true; }, recognizeText: async () => ({
    engine: 'apple-vision', width: 1280, height: 820,
    blocks: [{ text: 'Save', confidence: .98, bounds: { x: .1, y: .2, width: .1, height: .05 } }]
  }) });
  const x = client(t, f.bridge); await x.initialize();
  const tools = (await x.rpc('tools/list')).result.tools;
  assert(tools.some(tool => tool.name === 'screen_ocr'));
  const read = await x.call('screen_ocr', { text: 'Save' });
  assert.notEqual(read.result.isError, true, JSON.stringify(read));
  const data = read.result.structuredContent.data;
  assert.equal(data.ocr.blocks[0].text, 'Save'); assert(data.observationId);
  assert.equal(read.result.content.filter(item => item.type === 'image').length, 1);
  assert.equal(approvals, 0); assert.equal(f.inputs.length, 0);
  const applied = await x.call('screen_click', { x: 192, y: 184, observationId: data.observationId });
  assert.notEqual(applied.result.isError, true, JSON.stringify(applied));
  assert.equal(approvals, 1);
  assert.equal(f.inputs.filter(event => event.type === 'mouseDown').length, 1);
  assert.equal(f.ledger.inspect(f.task.id).reservations.length, 1);
  await x.call('screen_ocr');
  const extra = await x.call('screen_click', { x: 192, y: 184, observationId: data.observationId });
  assert.equal(extra.result.structuredContent.code, 'ACTION_BUDGET_EXCEEDED');
  assert.equal(f.inputs.filter(event => event.type === 'mouseDown').length, 1);
});


test('OCR feedback remains valid JSON over MCP with long page URL/title and many recognized blocks', async t => {
  const f = await fixture(t, { recognizeText: async () => ({ engine: 'apple-vision', width: 1280, height: 820,
    blocks: Array.from({length: 100}, (_, i) => ({ text: 'Label ' + i + 'x'.repeat(50), confidence: .98,
      bounds: { x: .1, y: .2, width: .1, height: .05 } })) }) });
  const wc = f.screens._manager.sessions.get(BOT).win.webContents;
  wc.getURL = () => 'https://owned.invalid/' + 'x'.repeat(1800);
  wc.emit('page-title-updated', {}, 'x'.repeat(8000));
  const x = client(t, f.bridge); await x.initialize();
  const read = await x.call('screen_ocr');
  assert.notEqual(read.result.isError, true, JSON.stringify(read));
  const data = read.result.structuredContent.data;
  assert(data.observationId); assert(data.ocr.blocks.length); assert(data.ocr.truncated);
  assert(read.result.content.find(item => item.type === 'text').text.length < 4000);
});
