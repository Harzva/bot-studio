'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { AppObservation } = require('../src/app-observation');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jzFUAAAAASUVORK5CYII=';
const dataUrl = 'data:image/png;base64,' + png;
const nativeImage = () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }), toPNG: () => Buffer.from(png, 'base64') });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-observation-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    webContents: { isDestroyed: () => false, capturePage: async () => nativeImage() } };
  const service = new AppObservation({ root, getWindow: () => win,
    captureSelf: async window => ({ image: await window.webContents.capturePage(), metadata: { sourceLabel: 'OpenBot', targetName: 'OpenBot' } }),
    getBot: id => ['a', 'b'].includes(id) ? { id } : id === 'remote' ? { id, executionLocation: 'node' } : null,
    getState: () => ({ activeId: 'a', view: 'chat' }), ...options });
  return { root, win, service };
}
test('without a capture plugin the host never captures implicitly, while saved attachments remain readable', async t => {
  const { service, win } = fixture(t);
  const saved = await service.capture('a', { persist: true });
  service.captureSelf = undefined;
  win.webContents.capturePage = () => { throw Error('Host must not bypass the missing plugin'); };
  await assert.rejects(service.capture('a'), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  await assert.rejects(service.capture('a', { source: 'screen' }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  assert.equal(service.read('a', saved.captureId).dataUrl, saved.dataUrl);
});
test('manual captures persist for their Bot only and reject paths and symlinks', async t => {
  const { service, root } = fixture(t);
  const shot = await service.capture('a', { persist: true });
  assert.match(shot.captureId, /^[a-f0-9]{32}$/);
  assert.equal(service.read('a', shot.captureId).dataUrl, dataUrl);
  assert.equal(fs.statSync(path.join(root, shot.captureId + '.json')).mode & 0o777, 0o600);
  assert.throws(() => service.read('b', shot.captureId), { code: 'APP_OBSERVATION_INVALID' });
  for (const id of ['../outside', '/tmp/capture', 'a'.repeat(31), 'A'.repeat(32)]) {
    assert.throws(() => service.read('a', id), { code: 'APP_OBSERVATION_INVALID' });
  }
  const other = 'b'.repeat(32);
  fs.symlinkSync(path.join(root, shot.captureId + '.json'), path.join(root, other + '.json'));
  assert.throws(() => service.read('a', other), { code: 'APP_OBSERVATION_MISSING' });
  await assert.rejects(service.capture('remote'), { code: 'APP_OBSERVATION_LOCAL_ONLY' });
});
test('hidden, minimized, destroyed windows and empty captures fail without persistence', async t => {
  const { service, root, win } = fixture(t);
  for (const key of ['isDestroyed', 'isVisible', 'isMinimized']) {
    const before = win[key]; win[key] = () => key !== 'isVisible';
    await assert.rejects(service.capture('a', { persist: true }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
    win[key] = before;
  }
  win.webContents.isDestroyed = () => true;
  await assert.rejects(service.capture('a'), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  win.webContents.isDestroyed = () => false;
  win.webContents.capturePage = async () => ({ isEmpty: () => true });
  await assert.rejects(service.capture('a', { persist: true }), { code: 'APP_OBSERVATION_EMPTY' });
  assert.deepEqual(fs.readdirSync(root), []);
});
test('capture rejection releases lock including synchronous native failure', async t => {
  const { service, win } = fixture(t);
  for (const synchronous of [false, true]) {
    win.webContents.capturePage = synchronous ? () => { throw Error('native failed'); } : async () => { throw Error('native failed'); };
    await assert.rejects(service.capture('a'), /native failed/);
    win.webContents.capturePage = async () => nativeImage();
    assert.equal((await service.capture('a')).dataUrl, dataUrl);
  }
});
test('a pending capture rejects concurrent work and discards canceled late pixels', async t => {
  const { service, win, root } = fixture(t);
  const pending = deferred(), entered = deferred(), controller = new AbortController();
  win.webContents.capturePage = () => { entered.resolve(); return pending.promise; };
  const capture = service.capture('a', { persist: true, signal: controller.signal });
  await entered.promise;
  await assert.rejects(service.capture('b'), { code: 'APP_OBSERVATION_BUSY' });
  controller.abort(); pending.resolve(nativeImage());
  await assert.rejects(capture, { code: 'ABORTED' });
  assert.deepEqual(fs.readdirSync(root), []);
  win.webContents.capturePage = async () => nativeImage();
  assert.equal((await service.capture('a')).ok, true);
});
test('attach inserts real image content on latest user without mutating source', async t => {
  const { service } = fixture(t);
  const shot = await service.capture('a', { persist: true });
  const messages = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'look' }];
  const attached = service.attach('a', shot.captureId, messages);
  assert.equal(messages[2].content, 'look');
  assert.equal(attached[0].content, 'old');
  assert.equal(attached[2].content.find(block => block.type === 'image_url').image_url.url, dataUrl);
  assert.throws(() => service.attach('b', shot.captureId, messages), { code: 'APP_OBSERVATION_INVALID' });
});
for (const driver of ['legacy', 'pi', 'dsh']) test(driver + ' app_observe feeds real image to subsequent model call', { timeout: 60000 }, async t => {
  const { root, service } = fixture(t);
  const { runAgentTools } = require('../src/agent-driver');
  let requests = 0;
  const result = await runAgentTools({ botId: 'a', context: { botId: 'a' }, allowedTools: ['app_observe'],
    dshRuntimeRoot: path.join(root, 'profiles'),
    dshRuntimeModule: process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || pathToFileURL(require.resolve('@openbot/bot-agent-runtime')).href,
    messages: [{ role: 'user', content: 'observe app' }],
    deps: { appObserve: async () => service.capture('a') },
    callModel: async request => {
      requests++;
      assert.ok(request.tools.some(tool => tool.function.name === 'app_observe'));
      if (requests === 1) return { content: '', tool_calls: [{ id: 'observe', type: 'function', function: { name: 'app_observe', arguments: '{}' } }] };
      const images = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'image_url');
      assert.equal(images.length, 1);
      assert.equal(images[0].image_url.url, dataUrl);
      assert.ok(request.messages.filter(message => message.role === 'tool').every(message => !message.content.includes(png)));
      return { content: 'Observed app image' };
    }
  }, driver);
  assert.equal(requests, 2);
  assert.equal(result.text, 'Observed app image');
});
test('app_observe is absent when host has not supplied capture authority', () => {
  const { createToolPolicy } = require('../src/tools');
  const policy = createToolPolicy({ messages: [], deps: {}, allowedTools: ['app_observe'], callModel: async () => ({ content: 'done' }) });
  assert.equal(policy.schemas.some(tool => tool.function.name === 'app_observe'), false);
});
test('native bridge advertises only app_observe and returns actual MCP image blocks', { timeout: 10000 }, async t => {
  const net = require('node:net');
  const { createNativeAppObservationTools } = require('../src/app-observation-tools');
  const { ENV } = require('../src/computer-tool-bridge');
  const observedArgs = [];
  const bridge = await createNativeAppObservationTools({ nodePath: process.execPath,
    guard: () => {}, observe: async args => { observedArgs.push(args); return args.action === 'list-apps' ? { ok: true, applications: [{ targetId: 'c'.repeat(32), name: 'Owned fixture', windowTitle: 'Owned window' }] } : { ok: true, dataUrl, captureId: 'a'.repeat(32) }; } });
  t.after(() => bridge.close());
  const env = Object.fromEntries(bridge.mcpServers[0].env.map(item => [item.name, item.value]));
  const socket = net.createConnection(env[ENV.endpoint]);
  t.after(() => socket.destroy());
  let buffer = '', id = 0;
  const waiting = new Map();
  socket.setEncoding('utf8');
  socket.on('data', data => {
    buffer += data;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const result = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
      const resolve = waiting.get(result.id); if (resolve) { waiting.delete(result.id); resolve(result); }
    }
  });
  const rpc = (method, params) => new Promise(resolve => {
    const callId = ++id; waiting.set(callId, resolve);
    socket.write(JSON.stringify({ key: env[ENV.key], request: { jsonrpc: '2.0', id: callId, method, params } }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-03-26' });
  const listed = await rpc('tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['app_observe']);
  const result = await rpc('tools/call', { name: 'app_observe', arguments: {} });
  const image = result.result.content.find(block => block.type === 'image');
  assert.equal(image.data, png); assert.equal(image.mimeType, 'image/png');
  assert.equal(result.result.content.find(block => block.type === 'text').text.includes(png), false);
  const denied = await rpc('tools/call', { name: 'app_observe', arguments: { botId: 'b' } });
  assert.equal(denied.error.code, -32602);
  for (const source of ['app', 'application', 'screen']) {
    const args = { source, ...(source === 'application' ? { targetId: 'c'.repeat(32) } : {}) };
    const capture = await rpc('tools/call', { name: 'app_observe', arguments: args });
    assert.equal(capture.result.content.find(block => block.type === 'image').data, png);
    assert.deepEqual(observedArgs.at(-1), args);
  }
  const targets = await rpc('tools/call', { name: 'app_observe', arguments: { action: 'list-apps' } });
  assert.deepEqual(targets.result.structuredContent.applications, [{ targetId: 'c'.repeat(32), name: 'Owned fixture', windowTitle: 'Owned window' }]);
  assert.equal(targets.result.content.some(block => block.type === 'image'), false);
  const saved = await rpc('tools/call', { name: 'app_observe', arguments: { captureId: 'a'.repeat(32) } });
  assert.equal(saved.result.content.find(block => block.type === 'image').data, png);
  assert.deepEqual(observedArgs.at(-1), { captureId: 'a'.repeat(32) });
  const count = observedArgs.length;
  for (const args of [{ source: 'arbitrary-app' }, { source: 'application' }, { source: 'screen', targetId: 'c'.repeat(32) }, { action: 'list-apps', source: 'app' }, { source: 'screen', captureId: 'a'.repeat(32) }]) {
    const rejected = await rpc('tools/call', { name: 'app_observe', arguments: args });
    assert.ok(rejected.error || rejected.result.isError);
    assert.equal(observedArgs.length, count, 'invalid native arguments cannot reach the capture host');
  }
});
test('observation authority cannot be forged, moved across Bots or configurations, or reused', () => {
  const { createAppObservationAuthority: create, assertAppObservationAuthority: check, claimAppObservationAuthority: claim } = require('../src/app-observation-tools');
  const bot = { id: 'a', agent: { id: 'codex', transport: 'cli' }, workspaceBinding: { workspaceId: 'w' } };
  const mcpServers = [{ name: 'app_observation', command: process.execPath, args: [], env: [] }];
  const controller = new AbortController();
  const lease = create({ bot, mcpServers, signal: controller.signal, guard: () => {} });
  assert.throws(() => check(bot, { kind: 'app-observation' }, { mcpServers }), { code: 'APP_OBSERVATION_AUTHORITY_REQUIRED' });
  assert.throws(() => check({ ...bot, id: 'b' }, lease, { mcpServers }), { code: 'APP_OBSERVATION_AUTHORITY_REQUIRED' });
  assert.throws(() => check(bot, lease, { mcpServers: [{ ...mcpServers[0], args: ['other'] }] }), { code: 'APP_OBSERVATION_AUTHORITY_REQUIRED' });
  assert.equal(check(bot, lease, { mcpServers }), true);
  claim(bot, lease, { mcpServers });
  assert.throws(() => claim(bot, lease, { mcpServers }), { code: 'APP_OBSERVATION_AUTHORITY_USED' });
  controller.abort();
  assert.throws(() => check(bot, lease, { mcpServers }), { code: 'APP_OBSERVATION_AUTHORITY_REQUIRED' });
});

test('late host guard rejection discards captured pixels before persistence', async t => {
  const { service, root } = fixture(t);
  let guards = 0;
  await assert.rejects(service.capture('a', { persist: true, guard: () => {
    if (++guards === 2) throw Object.assign(Error('turn expired'), { code: 'STALE_TURN' });
  } }), { code: 'STALE_TURN' });
  assert.deepEqual(fs.readdirSync(root), []);
  const shot = await service.capture('a');
  assert.equal(shot.dataUrl, dataUrl);
  assert.deepEqual(fs.readdirSync(root), [], 'tool captures remain ephemeral');
});
test('ACP reloads the saved session with each fresh observation bridge and isolates real configuration changes', { timeout: 10000 }, async t => {
  const { AgentRuntime } = require('../src/agent-runtime');
  const { createNativeAppObservationTools } = require('../src/app-observation-tools');
  const { ENV } = require('../src/computer-tool-bridge');
  const { root } = fixture(t);
  const clients = [], loaded = [];
  let nextSession = 0;
  class FakeAcpClient {
    constructor(options) { this.options = options; this.onUpdate = options.onUpdate; this.started = false; this.closed = false; clients.push(this); }
    async start() { this.started = true; }
    async initialize() { return { agentCapabilities: { loadSession: true } }; }
    async newSession() { return 'observation-session-' + (++nextSession); }
    async loadSession(sessionId) { loaded.push({ sessionId, mcpServers: this.options.mcpServers }); return sessionId; }
    async prompt() { this.onUpdate({ text: 'observed' }); return {}; }
    cancel() {}
    async close() { this.closed = true; }
  }
  const runtime = new AgentRuntime({ dir: root, AcpClient: FakeAcpClient });
  t.after(() => runtime.closeAll());
  const bridge = async () => {
    const value = await createNativeAppObservationTools({ botId: 'a', nodePath: process.execPath, guard: () => {},
      observe: async () => ({ ok: true, dataUrl }) });
    t.after(() => value.close()); return value;
  };
  const spec = { id: 'observation-fake', name: 'Observation Fake', bin: process.execPath, acp: { args: ['fake'] } };
  const base = { sessionKey: 'desktop:a', botId: 'a', spec, transport: 'acp', prompt: 'observe', cwd: root };
  const firstBridge = await bridge();
  const first = await runtime.run({ ...base, mcpServers: firstBridge.mcpServers, appObservationSessionIdentity: firstBridge.sessionIdentity });
  const firstProvider = runtime.status(base.sessionKey).provider;
  await firstBridge.close();
  const firstEnv = Object.fromEntries(firstBridge.mcpServers[0].env.map(item => [item.name, item.value]));
  assert.equal(fs.existsSync(firstEnv[ENV.endpoint]), false, 'completed turn removes the old bridge socket');
  const secondBridge = await bridge();
  assert.notDeepEqual(secondBridge.mcpServers, firstBridge.mcpServers);
  const second = await runtime.run({ ...base, mcpServers: secondBridge.mcpServers, appObservationSessionIdentity: secondBridge.sessionIdentity });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.sessionMode, 'loaded'); assert.equal(second.resumed, true);
  assert.equal(runtime.status(base.sessionKey).provider, firstProvider);
  assert.equal(clients[0].closed, true, 'old ACP client is closed before connecting the fresh bridge');
  assert.equal(clients.length, 2);
  assert.deepEqual(loaded, [{ sessionId: first.sessionId, mcpServers: secondBridge.mcpServers }]);
  assert.deepEqual(clients[1].options.mcpServers, secondBridge.mcpServers);
  const index = fs.readFileSync(runtime.file, 'utf8');
  const secondEnv = Object.fromEntries(secondBridge.mcpServers[0].env.map(item => [item.name, item.value]));
  assert.equal(index.includes(secondEnv[ENV.key]), false, 'durable ACP index excludes bridge secrets');
  const thirdBridge = await bridge();
  const changed = await runtime.run({ ...base, spec: { ...spec, acp: { args: ['different-real-config'] } },
    mcpServers: thirdBridge.mcpServers, appObservationSessionIdentity: thirdBridge.sessionIdentity });
  assert.notEqual(changed.sessionId, first.sessionId);
  assert.equal(changed.resumed, false); assert.equal(changed.sessionMode, 'new');
  assert.equal(loaded.length, 1, 'real executable configuration changes must not load prior session');
  assert.equal(clients[1].closed, true);
});
test('ACP rejects forged observation session identity and tampered bridge configuration before startup', async t => {
  const { AgentRuntime } = require('../src/agent-runtime');
  const { createNativeAppObservationTools } = require('../src/app-observation-tools');
  const { root } = fixture(t);
  let clients = 0;
  const runtime = new AgentRuntime({ dir: root, AcpClient: class { constructor() { clients++; } } });
  t.after(() => runtime.closeAll());
  const bridge = await createNativeAppObservationTools({ botId: 'a', nodePath: process.execPath, guard: () => {}, observe: async () => ({ dataUrl }) });
  t.after(() => bridge.close());
  const base = { sessionKey: 'desktop:a', botId: 'a', spec: { id: 'fake', name: 'fake', bin: process.execPath, acp: { args: [] } },
    transport: 'acp', prompt: 'observe', cwd: root, mcpServers: bridge.mcpServers };
  await assert.rejects(runtime.run({ ...base, appObservationSessionIdentity: { kind: 'app-observation-session' } }), { code: 'APP_OBSERVATION_AUTHORITY_REQUIRED' });
  const tampered = structuredClone(bridge.mcpServers); tampered[0].args.push('arbitrary-script');
  await assert.rejects(runtime.run({ ...base, mcpServers: tampered, appObservationSessionIdentity: bridge.sessionIdentity }), { code: 'APP_OBSERVATION_AUTHORITY_REQUIRED' });
  assert.equal(clients, 0);
});
test('three capture sources select their exact host path and persist actual target metadata', async t => {
  const external = [], labels = { application: '指定应用', screen: '当前屏幕' };
  const { service, win } = fixture(t, { captureExternal: async (source, context) => {
    external.push({ source, context });
    return { image: nativeImage(), metadata: { sourceLabel: labels[source], targetName: source === 'screen' ? 'Built-in Display' : 'Owned fixture app',
      ...(source === 'screen' ? { displayId: 17 } : { windowId: 23 }) } };
  } });
  let ownCaptures = 0;
  win.webContents.capturePage = async () => { ownCaptures++; return nativeImage(); };
  const own = await service.capture('a', { source: 'app', persist: true });
  assert.equal(own.source, 'app'); assert.ok(own.sourceLabel); assert.ok(own.targetName);
  assert.equal(ownCaptures, 1); assert.equal(external.length, 0);
  const controller = new AbortController();
  for (const source of ['application', 'screen']) {
    const shot = await service.capture('a', { source, ...(source === 'application' ? { targetId: 'c'.repeat(32) } : {}), persist: true, signal: controller.signal });
    assert.equal(shot.source, source); assert.equal(shot.sourceLabel, labels[source]);
    assert.equal(shot.targetName, source === 'screen' ? 'Built-in Display' : 'Owned fixture app');
    const stored = service.read('a', shot.captureId);
    assert.equal(stored.source, source); assert.equal(stored.targetName, shot.targetName); assert.equal(stored.sourceLabel, shot.sourceLabel);
    const attached = service.attach('a', shot.captureId, [{ role: 'user', content: 'analyze' }]);
    const text = attached[0].content.filter(block => block.type === 'text').map(block => block.text).join(' ');
    assert.ok(text.includes(shot.targetName), 'attachment identifies the real external target');
    assert.equal(attached[0].content.find(block => block.type === 'image_url').image_url.url, dataUrl);
    assert.throws(() => service.read('b', shot.captureId), { code: 'APP_OBSERVATION_INVALID' });
  }
  assert.equal(ownCaptures, 1, 'external captures do not fall back to OpenBot pixels');
  assert.deepEqual(external.map(item => item.source), ['application', 'screen']);
  assert.equal(external[0].context.targetId, 'c'.repeat(32));
  assert.equal(external[1].context.targetId, undefined);
  assert.equal(external[0].context.signal.aborted, false);
  controller.abort();
  assert(external.every(item => item.context.signal.aborted), 'caller cancellation reaches the combined capture deadline signal');
});
test('external sources work while OpenBot is hidden or minimized; own source still refuses', async t => {
  const { service, win } = fixture(t, { captureExternal: async () => ({ image: nativeImage(), metadata: { sourceLabel: '当前屏幕', targetName: 'Display' } }) });
  win.isVisible = () => false; win.isMinimized = () => true;
  for (const source of ['application', 'screen']) assert.equal((await service.capture('a', { source, ...(source === 'application' ? { targetId: 'c'.repeat(32) } : {}) })).ok, true);
  await assert.rejects(service.capture('a', { source: 'app' }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
});
test('unknown and unavailable external sources fail explicitly without own-app fallback', async t => {
  const { service, win } = fixture(t);
  let ownCaptures = 0;
  win.webContents.capturePage = async () => { ownCaptures++; return nativeImage(); };
  await assert.rejects(service.capture('a', { source: 'arbitrary-app' }), { code: 'APP_OBSERVATION_INVALID' });
  for (const source of ['application', 'screen']) await assert.rejects(service.capture('a', { source, ...(source === 'application' ? { targetId: 'c'.repeat(32) } : {}) }), { code: 'APP_OBSERVATION_UNAVAILABLE' });
  service.captureExternal = async () => { throw Object.assign(Error('system capture denied'), { code: 'SCREEN_PERMISSION_DENIED' }); };
  await assert.rejects(service.capture('a', { source: 'screen' }), { code: 'SCREEN_PERMISSION_DENIED' });
  assert.equal(ownCaptures, 0);
  assert.equal(service.busy, false);
});
test('canceled external late results stay unpersisted and share the capture busy boundary', async t => {
  const pending = deferred(), entered = deferred(), controller = new AbortController();
  const { service, root } = fixture(t, { captureExternal: async () => { entered.resolve(); return pending.promise; } });
  const work = service.capture('a', { source: 'screen', persist: true, signal: controller.signal });
  await entered.promise;
  await assert.rejects(service.capture('b', { source: 'app' }), { code: 'APP_OBSERVATION_BUSY' });
  controller.abort();
  pending.resolve({ image: nativeImage(), metadata: { sourceLabel: '当前屏幕', targetName: 'Display' } });
  await assert.rejects(work, { code: 'ABORTED' });
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal((await service.capture('a')).ok, true);
});
test('shared app_observe preserves source selection and legacy references while rejecting ambiguity', async () => {
  const { createAppObservationTool } = require('../src/app-observation-tools');
  const tool = createAppObservationTool(), calls = [], context = { signal: new AbortController().signal };
  const deps = { appObserve: async (args, ctx) => { calls.push({ args, ctx }); return { ok: true, dataUrl }; } };
  assert.deepEqual(tool.params.properties.source.enum, ['app', 'application', 'screen']);
  for (const args of [{}, { source: 'app' }, { source: 'application', targetId: 'c'.repeat(32) }, { source: 'screen' }, { captureId: 'a'.repeat(32) }]) {
    assert.equal((await tool.run(args, deps, context)).dataUrl, dataUrl);
    assert.deepEqual(calls.at(-1), { args, ctx: context });
  }
  const count = calls.length;
  for (const args of [{ source: 'other' }, { source: 'application' }, { source: 'application', targetId: '../escape' }, { source: 'screen', targetId: 'c'.repeat(32) }, { action: 'list-apps', captureId: 'a'.repeat(32) }, { source: 'screen', captureId: 'a'.repeat(32) }, { captureId: '../escape' }]) {
    await assert.rejects(tool.run(args, deps, context), { code: 'INVALID_PARAMS' });
  }
  assert.equal(calls.length, count, 'invalid parameters never reach the host');
});
test('legacy persisted screenshots without source fields remain readable attachments', async t => {
  const { service, root } = fixture(t);
  const shot = await service.capture('a', { persist: true });
  const filename = path.join(root, shot.captureId + '.json'), stored = JSON.parse(fs.readFileSync(filename, 'utf8'));
  delete stored.source; delete stored.sourceLabel; delete stored.targetName;
  fs.writeFileSync(filename, JSON.stringify(stored));
  assert.equal(service.read('a', shot.captureId).dataUrl, dataUrl);
  const attached = service.attach('a', shot.captureId, [{ role: 'user', content: 'legacy shot' }]);
  assert.equal(attached[0].content.find(block => block.type === 'image_url').image_url.url, dataUrl);
});

test('service rejects missing or misplaced application target IDs before capturing', async t => {
  let captures = 0;
  const { service } = fixture(t, { captureExternal: async () => { captures++; return { image: nativeImage(), metadata: {} }; } });
  for (const args of [{ source: 'application' }, { source: 'application', targetId: '../escape' }, { source: 'screen', targetId: 'c'.repeat(32) }, { source: 'app', targetId: 'c'.repeat(32) }]) {
    await assert.rejects(service.capture('a', args), { code: 'APP_OBSERVATION_INVALID' });
  }
  assert.equal(captures, 0);
});
test('shared list-apps action returns opaque targets without inventing an image result', async () => {
  const { createAppObservationTool } = require('../src/app-observation-tools');
  const targets = { ok: true, applications: [{ targetId: 'c'.repeat(32), name: 'Owned fixture', windowTitle: 'Owned window' }] };
  let called = 0;
  const actual = await createAppObservationTool().run({ action: 'list-apps' }, { appObserve: async args => {
    assert.deepEqual(args, { action: 'list-apps' }); called++; return targets;
  } }, {});
  assert.deepEqual(actual, targets); assert.equal(called, 1); assert.equal(actual.dataUrl, undefined);
});
