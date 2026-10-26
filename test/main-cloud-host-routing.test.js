'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { Config } = require('../src/config');
const cloudHostBindings = require('../src/cloud-host-bindings');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-host-main-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = new Config(dir);
  for (const id of ['a', 'b']) config.upsertNode({ id, hostId: 'host_' + id, url: 'https://' + id + '.example', token: 'private_' + id });
  const handlers = new Map(), tasks = [], calls = [];
  const statuses = new Map(['a', 'b'].map(id => [id, { ok: true, nodeId: id, connected: true, epoch: 1, host: { id: 'host_' + id }, bots: [{ id: 'worker', available: true, toolsEnabled: true }], screenDrivers: [] }]));
  const context = { config, cloudHostBindings, cloudOnboarding: {}, assertExecutionOpen() {},
    currentState: { bots: [{ id: 'worker', executionLocation: 'node', nodeHostId: '', settingsRevision: 0, toolsEnabled: true }] },
    screens: { status: () => ({ running: false }) },
    board: { list: () => tasks }, remoteTaskProjection: { clear() {} },
    sendWorkbench() {}, workbenchScreenList: async () => [],
    handle: (name, fn) => handlers.set(name, fn) };
  const selected = () => statuses.get(config.nodeView().defaultNodeId);
  context.botById = id => context.currentState.bots.find(bot => bot.id === id);
  context.applyImportedState = next => { context.currentState = next; return { ok: true }; };
  context.remoteExecution = { status: () => ({ ...selected(), nodes: [...statuses.values()], defaultNodeId: config.nodeView().defaultNodeId }),
    statusForBot: id => statuses.get((context.botById(id).nodeHostId || selected().host.id).slice(-1)),
    statusForHost: hostId => [...statuses.values()].find(item => item.host.id === hostId) || { connected: false },
    resolvedBotHost: id => context.botById(id)?.nodeHostId || selected().host.id,
    connect: async id => { calls.push(['connect', id]); return { selectedStatus: statuses.get(id || config.nodeView().defaultNodeId) }; },
    disconnect: async id => { calls.push(['disconnect', id]); return { ok: true }; },
    screen: async () => ({ ok: true, running: false }) };
  const start = source.indexOf('  const cloudHandle = fn =>'), end = source.indexOf("  handle('node:test'", start);
  assert(start > 0 && end > start); vm.runInNewContext(source.slice(start, end), context);
  const bindStart = source.indexOf('async function cloudConnect('), bindEnd = source.indexOf('\nfunction fleetBundle(', bindStart);
  assert(bindStart > 0 && bindEnd > bindStart); vm.runInNewContext(source.slice(bindStart, bindEnd), context);
  return { config, context, tasks, calls, statuses, invoke: (name, value) => handlers.get(name)({}, value),
    connect: result => context.cloudConnect(result) };
}
test('actual main connects and edits the selected host without disconnecting another host', async t => {
  const f = fixture(t);
  assert.equal((await f.invoke('node:execution-connect', { nodeId: 'b' })).ok, true);
  assert.equal((await f.invoke('node:set', { id: 'b', url: 'https://b.example', token: 'new_b', hostId: 'spoofed' })).ok, true);
  assert.deepEqual(f.calls, [['connect', 'b'], ['disconnect', 'b']]);
  assert.equal(f.config.nodeConfig().token, 'private_a'); assert.equal(f.config.nodeConfig({}, 'b').hostId, 'host_b');
});
test('actual main rejects default changes while inheriting Bot has pending work', async t => {
  const f = fixture(t); f.tasks.push({ botId: 'worker', status: 'done', remoteCancelPending: true });
  assert.equal((await f.invoke('node:default', { nodeId: 'b' })).code, 'CLOUD_BOT_BUSY');
  assert.equal(f.config.nodeView().defaultNodeId, 'a'); f.tasks.length = 0;
  assert.equal((await f.invoke('node:default', { nodeId: 'b' })).ok, true);
  assert.equal(f.config.nodeView().defaultNodeId, 'b'); assert.deepEqual(f.calls, []);
});
test('actual main applies explicit/default Bot host choices with revision fencing', async t => {
  const f = fixture(t);
  assert.equal((await f.invoke('node:bind-bot', { botId: 'worker', hostId: 'host_b', expectedRevision: 0 })).ok, true);
  assert.equal(f.context.currentState.bots[0].nodeHostId, 'host_b');
  assert.equal((await f.invoke('node:bind-bot', { botId: 'worker', hostId: '', expectedRevision: 0 })).code, 'CLOUD_BINDING_CHANGED');
  assert.equal((await f.invoke('node:bind-bot', { botId: 'worker', hostId: '', expectedRevision: 1 })).ok, true);
  assert.equal(f.context.currentState.bots[0].nodeHostId, '');
});

test('connection wizard cannot bypass an inherited Bot open-screen fence', async t => {
  const f = fixture(t), before = JSON.stringify(f.config.data);
  f.statuses.get('a').screenDrivers = [{ id: 'linux-desktop' }];
  f.context.remoteExecution.screen = async () => ({ ok: true, running: true });
  await assert.rejects(f.connect({ hostId: 'host_b', url: 'https://b.example', token: 'new_b', bots: [{ id: 'worker', toolsEnabled: true }] }), { code: 'CLOUD_SCREEN_OPEN' });
  assert.equal(JSON.stringify(f.config.data), before); assert.deepEqual(f.calls, []);
});

test('connection wizard keeps default-host Bots inherited and cannot overwrite a concurrent host choice', async t => {
  const f = fixture(t), request = { hostId: 'host_a', url: 'https://a.example', token: 'private_a', bots: [{ id: 'worker', toolsEnabled: true }] };
  assert.equal((await f.connect(request)).ok, true); assert.equal(f.context.currentState.bots[0].nodeHostId, '');
  f.context.remoteExecution.connect = async () => { f.context.currentState.bots[0].nodeHostId = 'host_b'; };
  assert.equal((await f.connect(request)).ok, false); assert.equal(f.context.currentState.bots[0].nodeHostId, 'host_b');
});

test('same-host device reconnect preserves open desktops, pending work and existing Bot settings', async t => {
  const f = fixture(t), before = JSON.stringify(f.context.currentState);
  f.statuses.get('a').screenDrivers = [{ id: 'linux-desktop' }];
  f.context.remoteExecution.screen = async () => { throw Error('same-host reconnect must not demand a closed screen'); };
  f.tasks.push({ botId: 'worker', executorKind: 'remote', status: 'running', remoteExecution: { hostId: 'host_a' } });
  f.context.applyImportedState = () => { throw Error('existing Bot must not be re-imported'); };
  const result = await f.connect({ hostId: 'host_a', url: 'https://a.example', token: 'private_a', bots: [{ id: 'worker', toolsEnabled: false }] });
  assert.equal(result.ok, true); assert.equal(result.reused, true);
  assert.equal(JSON.stringify(f.context.currentState), before);
  assert.deepEqual(f.calls, [['connect', 'a']]);
  assert.equal(f.tasks[0].status, 'running'); assert.equal(f.config.nodeView().defaultNodeId, 'a');
});

test('same-host reconnect cannot change credentials underneath pending work', async t => {
  const f = fixture(t), before = JSON.stringify(f.config.data);
  f.tasks.push({ botId: 'worker', executorKind: 'remote', status: 'running', remoteExecution: { hostId: 'host_a' } });
  const result = await f.connect({ hostId: 'host_a', url: 'https://a.example', token: 'different', bots: [{ id: 'worker', toolsEnabled: true }] });
  assert.equal(result.ok, false); assert.equal(result.code, 'CLOUD_BOT_BUSY');
  assert.equal(JSON.stringify(f.config.data), before); assert.deepEqual(f.calls, []);
});

test('disconnected same-host tasks can reconnect without creating or dispatching a replacement Bot', async t => {
  const f = fixture(t); f.statuses.get('a').connected = false;
  f.tasks.push({ botId: 'worker', executorKind: 'remote', status: 'canceled', remoteCancelPending: true, remoteExecution: { hostId: 'host_a' } });
  const result = await f.connect({ hostId: 'host_a', url: 'https://a.example', token: 'private_a', bots: [{ id: 'worker', toolsEnabled: true }] });
  assert.equal(result.ok, true); assert.equal(f.context.currentState.bots.length, 1);
  assert.deepEqual(f.calls, [['connect', 'a']]); assert.equal(f.tasks.length, 1);
});

test('AG-UI cloud binding and same-ID wizard import reject before host/config side effects', async t => {
  const f = fixture(t), bot = f.context.currentState.bots[0];
  bot.executionLocation = 'local'; bot.harness = 'agui:0123456789abcdef';
  const before = JSON.stringify(f.config.data), state = JSON.stringify(f.context.currentState);
  assert.equal((await f.invoke('node:bind-bot', { botId: bot.id, hostId: 'host_b', expectedRevision: 0 })).code, 'AGUI_LOCAL_REQUIRED');
  await assert.rejects(f.connect({ hostId: 'host_b', url: 'https://b.example', token: 'new', bots: [{ id: bot.id, toolsEnabled: true }] }), { code: 'AGUI_LOCAL_REQUIRED' });
  assert.equal(JSON.stringify(f.config.data), before); assert.equal(JSON.stringify(f.context.currentState), state); assert.deepEqual(f.calls, []);
});

test('Node-to-local IPC uses static screen/task admission, preserving pin and unknown evidence', async t => {
  const f = fixture(t), bot = f.context.currentState.bots[0];
  bot.nodeHostId = 'host_a'; bot.executorState = { status: 'unknown', runId: 'old' }; bot.aguiConversation = { messages: ['keep'] };
  f.context.remoteExecution.screen = async () => ({ ok: true, running: true });
  f.statuses.get('a').screenDrivers = [{ id: 'linux-desktop' }];
  assert.equal((await f.invoke('node:bind-bot', { botId: bot.id, expectedRevision: 0, executionLocation: 'local' })).code, 'CLOUD_SCREEN_OPEN');
  f.context.remoteExecution.screen = async () => ({ ok: true, running: false });
  f.tasks.push({ botId: bot.id, status: 'failed', remoteSubmission: 'unknown' });
  assert.equal((await f.invoke('node:bind-bot', { botId: bot.id, expectedRevision: 0, executionLocation: 'local' })).code, 'CLOUD_BOT_BUSY');
  f.tasks.length = 0;
  assert.equal((await f.invoke('node:bind-bot', { botId: bot.id, expectedRevision: 0, executionLocation: 'local' })).ok, true);
  const after = f.context.currentState.bots[0]; assert.equal(after.executionLocation, 'local'); assert.equal(after.nodeHostId, 'host_a');
  assert.equal(after.executorState.status, 'unknown'); assert.deepEqual(after.aguiConversation, { messages: ['keep'] });
});

test('abnormal AG-UI Node can explicitly return local before manual unknown resolution', async t => {
  const f = fixture(t), { ExecutorService } = require('../src/executor-service'), { ExecutorCatalog } = require('../src/executor-catalog');
  const bot = f.context.currentState.bots[0], id = '0123456789abcdef';
  Object.assign(bot, { harness: 'agui:' + id, model: '', providerId: '', agent: null, toolsEnabled: false,
    executorBinding: { schema: 1, executorId: 'agui:' + id, transport: 'agui', model: '', connectionId: id, connectionRevision: 1, revision: 0, generation: 0 },
    executorState: { status: 'unknown', runId: 'uncertain-agui' }, aguiConversation: { messages: ['confirmed-retained'] } });
  const before = JSON.stringify(bot.aguiConversation);
  const service = new ExecutorService({ catalog: new ExecutorCatalog(), getState: () => f.context.currentState,
    commitState: next => { f.context.currentState = next; return { ok: true }; }, authorize: (_action, { bot }) => bot.executionLocation !== 'node',
    checkpoint: () => ({}), reviewOutcome: () => {} });
  f.context.executorService = service;
  const review = { botId: bot.id, expectedRevision: 0, runId: 'uncertain-agui', confirmed: true, note: 'Human reviewed remote outcome' };
  await assert.rejects(service.resolveUnknown(review), { code: 'EXECUTOR_DENIED' });
  assert.equal((await f.invoke('node:bind-bot', { botId: bot.id, expectedRevision: 0, executionLocation: 'local' })).ok, true);
  assert.equal(f.context.currentState.bots[0].executorState.status, 'unknown');
  await service.resolveUnknown(review);
  assert.equal(f.context.currentState.bots[0].executorState.status, 'idle'); assert.equal(JSON.stringify(f.context.currentState.bots[0].aguiConversation), before);
});

test('same-ID wizard cannot move a busy ordinary local Bot before config/session side effects', async t => {
  for (const kind of ['stream', 'executor']) {
    const f = fixture(t); f.context.currentState.bots[0].executionLocation = 'local';
    if (kind === 'stream') f.context.streams = new Map([['active', { botId: 'worker' }]]);
    else f.context.executorService = { inspect: () => ({ busy: true }) };
    const beforeConfig = JSON.stringify(f.config.data), beforeState = JSON.stringify(f.context.currentState);
    await assert.rejects(f.connect({ hostId: 'host_a', url: 'https://a.example', token: 'private_a', bots: [{ id: 'worker', toolsEnabled: true }] }), { code: 'CLOUD_BOT_BUSY' });
    assert.deepEqual(f.calls, []); assert.equal(JSON.stringify(f.config.data), beforeConfig); assert.equal(JSON.stringify(f.context.currentState), beforeState);
  }
});
