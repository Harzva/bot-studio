'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

test('personal phone capability fixes caller Bot in host closure', async () => {
  const start = source.indexOf('function feishuPhoneForBot(botId) {');
  const end = source.indexOf('const FEISHU_PHONE_TOOLS', start);
  let sent, listed;
  const sandbox = { feishuConnections: () => ({
    phoneTargets(botId) { listed = botId; return { ok: true }; },
    phoneNotify(input, context) { sent = { input, context }; return { ok: true }; }
  }) };
  vm.runInNewContext(source.slice(start, end) + '\nvar phone = feishuPhoneForBot("owned-bot");', sandbox);
  sandbox.phone.targets(); assert.equal(listed, 'owned-bot');
  const signal = new AbortController().signal;
  sandbox.phone.notify({ recipientOpenId: 'ou_alice' }, signal);
  assert.equal(sent.context.botId, 'owned-bot'); assert.equal(sent.context.signal, signal);
});

test('actual Feishu IPC uses owner-window guard, dispatches all operations and sanitizes failures', async () => {
  const start = source.indexOf('function registerIpc() {');
  const end = source.indexOf('\n}', start);
  assert(start >= 0 && end > start);
  const handlers = new Map(), calls = [], sender = { mainFrame: {} };
  let closed = false, failure;
  const service = Object.fromEntries(['status', 'save', 'probe', 'connect', 'disconnect', 'remove', 'view'].map(operation => [operation, async input => {
    if (failure) throw failure;
    calls.push({ operation, input }); return { ok: true, operation };
  }]));
  const sandbox = { win: { isDestroyed: () => false, webContents: sender },
    OWNER_SETTING_CHANNELS: new Set(), ownerSettingHandlers: new Map(), profileWriteBlocked: false, unifiedProfileShutdownFence: false,
    executionClosing: false, inFlightWorkbenchIpc: new Set(),
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    assertExecutionOpen() { if (closed) throw Object.assign(new Error('closed'), { code: 'APP_CLOSING' }); },
    feishuConnections: () => service, botServices: () => ({}), uiText: (_zh, en) => en };
  // Keep the main-frame checks and the real Feishu registrations together.
  vm.runInNewContext(source.slice(start, end + 2) + '\nregisterIpc();', {
    ...sandbox, mainDomainCtx: sandbox,
    registerDshAndMiscIpc: require('../src/main-domains/ipc-dsh-and-misc').registerDshAndMiscIpc,
    pluginHostsDomain: { registerPluginHostsIpc() {} }, registerWorkspaceIpc: () => ({}),
    registerBotsTasksIpc() {}, registerMediaToolsIpc() {}, registerSettingsModelsIpc() {},
  });
  for (const operation of Object.keys(service)) {
    const handler = handlers.get('feishu:' + operation); assert.equal(typeof handler, 'function');
    const input = { id: 'owned-fixture' };
    assert.equal((await handler({ sender, senderFrame: sender.mainFrame }, input)).ok, true);
    assert.equal(calls.at(-1).operation, operation); assert.equal(calls.at(-1).input, input);
    assert.throws(() => handler({ sender: {}, senderFrame: sender.mainFrame }, input), /拒绝/);
    assert.throws(() => handler({ sender, senderFrame: {} }, input), /拒绝/);
  }
  failure = new Error('SECRET_MUST_NOT_LEAK');
  let result = await handlers.get('feishu:connect')({ sender }, {});
  assert.equal(result.ok, false); assert.equal(result.code, 'FEISHU_FAILED');
  assert(!JSON.stringify(result).includes('SECRET_MUST_NOT_LEAK'));
  failure = Object.assign(new Error('SECRET_CODED_ERROR'), { code: 'FEISHU_AUTH_FAILED' });
  result = await handlers.get('feishu:probe')({ sender }, {});
  assert.equal(result.code, 'FEISHU_AUTH_FAILED'); assert(!JSON.stringify(result).includes('SECRET_CODED_ERROR'));
  failure = null; closed = true;
  assert.equal((await handlers.get('feishu:save')({ sender }, {})).code, 'APP_CLOSING');
  assert.equal(calls.length, 7);
});

test('actual preload exposes only the seven explicit Feishu invoke methods', async () => {
  const bridges = new Map(), invokes = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), {
    require(name) { assert.equal(name, 'electron'); return {
      contextBridge: { exposeInMainWorld(name, value) { assert(!bridges.has(name)); bridges.set(name, value); } },
      ipcRenderer: { on() {}, invoke(...args) { invokes.push(args); return Promise.resolve({ ok: true }); } }
    }; }, process: { platform: 'darwin', argv: [] },
  });
  assert.deepEqual([...bridges.keys()].sort(), ['grokbot', 'openbotPluginBridge', 'openbotSkinMaterials']);
  const bridge = bridges.get('grokbot');
  for (const [name, value] of bridges) {
    if (name !== 'grokbot') assert(!Object.keys(value).some(key => key.startsWith('feishu')));
  }
  for (const operation of ['Status', 'Save', 'Probe', 'Connect', 'Disconnect', 'Remove', 'View']) {
    await bridge['feishu' + operation]({ id: 'fixture' });
    assert.equal(invokes.at(-1)[0], 'feishu:' + operation.toLowerCase());
    assert.equal(invokes.at(-1).length, operation === 'Status' ? 1 : 2);
  }
  assert.deepEqual(Object.keys(bridge).filter(key => key.startsWith('feishu')).sort(),
    ['feishuConnect', 'feishuDisconnect', 'feishuProbe', 'feishuRemove', 'feishuSave', 'feishuStatus', 'feishuView']);
});

test('desktop Feishu factory provides the live executor binding check', () => {
  const start = source.indexOf('function feishuConnections() {');
  const end = source.indexOf("const { RemoteExecution }", start);
  let options, calls = 0, commitChecks = 0;
  const sandbox = { app: { getPath: () => '/owned-profile' }, process: { env: {} }, currentState: {}, config: {}, assertExecutionOpen() {},
    require: name => require('../' + name.slice(2)),
    settingsCommitContext: { assertCurrent() { commitChecks++; } },
    executorCatalog: { bindingForBot(bot) { calls++; return { executorId: bot.harness }; } },
    FeishuManager: class { constructor(input) { options = input; } } };
  vm.runInNewContext('let feishuManager;\n' + source.slice(start, end) + '\nfeishuConnections();', sandbox);
  assert.equal(options.bindingForBot({ harness: 'dsh' }).executorId, 'dsh'); assert.equal(calls, 1);
  assert.equal(options.manualPilotConnectionId, '');
  options.beforeMutation(); assert.equal(commitChecks, 1);
});
