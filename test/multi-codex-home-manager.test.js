'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexHomeBridge } = require('../src/codexhome-bridge');
const { MultiCodexHomeManager } = require('../src/multi-codex-home-manager');
const supported = process.platform === 'darwin' && process.arch === 'arm64';
async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'manager-')));
  const userHome = path.join(dir, 'user'), application = path.join(dir, 'application'); fs.mkdirSync(userHome); fs.mkdirSync(application);
  const bridge = new CodexHomeBridge({ home: application, userHome, registryPath: path.join(userHome, 'registry.json'), managedRoot: path.join(application, 'managed'),
    bin: path.resolve(__dirname, '../vendor/codexhome-manager/bin/darwin-arm64/codexhome'), env: { PATH: '/usr/bin:/bin' } });
  let homeId;
  if (supported) { const plan = await bridge.plan({ kind: 'create', alias: '@testing' }); homeId = (await bridge.apply(plan.id)).homeId; }
  else homeId = 'abcdef012345';
  const calls = [], changed = [], bindings = [];
  let active = 0, busy = false, mutationChecks = 0;
  const pool = { status: () => { calls.push(['status']); return []; },
    start: async id => { calls.push(['start', id]); return { id, state: 'running' }; },
    stop: async id => { calls.push(['stop', id]); },
    readAccount: async id => { calls.push(['readAccount', id]); return { account: null }; },
    login: async (id, options) => { calls.push(['login', id, options]); return { type: options.type, loginId: 'fixture' }; },
    cancelLogin: async id => { calls.push(['cancelLogin', id]); return { status: 'canceled' }; },
    close: async () => { calls.push(['close']); } };
  const state = { bots: [{ id: 'bot-local', name: 'Local Codex', executionLocation: 'local', model: 'previous-model' },
    { id: 'bot-node', name: 'Remote', executionLocation: 'node' }, { id: 'bot-remote', executionLocation: 'remote' }] };
  const manager = new MultiCodexHomeManager({ bridge, pool, resolveBinary: () => process.execPath,
    runtime: { activeForHome: id => id === homeId ? active : 0, closeAll: async () => { calls.push(['runtime-close']); } },
    getState: () => state, bindingForBot: () => ({ executorId: 'legacy', transport: null, model: 'previous-model', revision: 3 }),
    bindBot: async request => { bindings.push(request); return { binding: { executorId: request.executorId, transport: request.transport, codexHomeId: request.codexHomeId, revision: 4 } }; },
    isBotBusy: () => busy, beforeMutation: () => { mutationChecks++; }, onChanged: () => changed.push('changed') });
  t.after(async () => { await manager.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { manager, bridge, pool, state, homeId, calls, changed, bindings, busy: value => { busy = value; }, active: value => { active = value; }, mutationChecks: () => mutationChecks };
}

test('status reads real vendored registry while leaving account processes and login stopped', { skip: !supported }, async t => {
  const x = await fixture(t), before = structuredClone(x.state);
  const status = await x.manager.action('status');
  assert.equal(status.ok, true); assert.equal(status.status.available, true);
  assert.deepEqual(status.status.runtime, { available: true, path: fs.realpathSync(process.execPath), source: 'local-cli' });
  assert.equal(status.status.version, '0.3.0-alpha.1', 'This version belongs only to the Home manager.');
  assert.equal(status.status.homes.length, 1); assert.equal(status.status.homes[0].id, x.homeId);
  assert.deepEqual(status.status.servers, []); assert.deepEqual(status.status.runs, [{ homeId: x.homeId, active: 0 }]);
  assert.deepEqual(status.status.bots.map(b => b.id), ['bot-local']);
  assert.deepEqual(x.calls, [['status']]); assert.equal(x.mutationChecks(), 0); assert.equal(x.bindings.length, 0);
  assert.deepEqual(x.state, before);
  await x.manager.action('scan');
  assert.deepEqual(x.calls, [['status']]); assert.equal(x.mutationChecks(), 0);
});

test('missing execution binary still permits Home management but blocks native runtime and binding', { skip: !supported }, async t => {
  const x = await fixture(t);
  x.manager.resolveBinary = () => '';
  const status = (await x.manager.action('status')).status;
  assert.equal(status.available, true); assert.deepEqual(status.runtime, { available: false });
  assert.equal(status.homes.length, 1);
  assert.deepEqual(await x.manager.choices(), []);
  await x.manager.action('scan');
  const plan = (await x.manager.action('plan', { kind: 'create', alias: '@without-runtime' })).plan;
  const created = await x.manager.action('apply', { planId: plan.id });
  assert(created.homeId);
  for (const action of ['start','refreshAccount','login','bind']) {
    const input = action === 'bind' ? { botId: 'bot-local', homeId: x.homeId, expectedRevision: 3 } :
      { homeId: x.homeId, ...(action === 'login' ? { type: 'chatgptDeviceCode' } : {}) };
    await assert.rejects(x.manager.action(action, input), { code: 'CODEX_RUNTIME_UNAVAILABLE' });
  }
  assert.equal(x.calls.some(call => ['start','readAccount','login'].includes(call[0])), false);
  assert.equal(x.bindings.length, 0);
  await x.manager.action('stop', { homeId: x.homeId });
  await x.manager.action('cancelLogin', { homeId: x.homeId });
  assert(x.calls.some(call => call[0] === 'stop')); assert(x.calls.some(call => call[0] === 'cancelLogin'));
  x.manager.resolveBinary = () => { throw new Error('synthetic resolver failure'); };
  assert.deepEqual(await x.manager.runtimeStatus(), { available: false });
});

test('explicit bind resolves real Home then calls the sole executor binding writer with bounded fields', { skip: !supported }, async t => {
  const x = await fixture(t), before = structuredClone(x.state);
  const result = await x.manager.action('bind', { botId: 'bot-local', homeId: x.homeId, expectedRevision: 3, model: 'fixture-model' });
  assert.equal(result.ok, true); assert.equal(result.binding.codexHomeId, x.homeId);
  assert.equal(x.bindings.length, 1);
  const request = x.bindings[0];
  assert.deepEqual({ ...request, requestId: '<generated>' }, { botId: 'bot-local', executorId: 'agent:codex', transport: 'appserver', codexHomeId: x.homeId,
    expectedRevision: 3, model: 'fixture-model', requestId: '<generated>' });
  assert.match(request.requestId, /^[a-f0-9-]{36}$/); assert(!Object.hasOwn(request, 'path')); assert(!Object.hasOwn(request, 'codexHomeIdentity'));
  assert.deepEqual(x.state, before); assert.deepEqual(x.calls, [['status']]); assert.equal(x.changed.length, 1);
  for (const botId of ['bot-node', 'bot-remote', 'missing']) await assert.rejects(x.manager.action('bind', { botId, homeId: x.homeId, expectedRevision: 3 }), { code: 'CODEX_HOME_BOT_INVALID' });
  assert.equal(x.bindings.length, 1);
});

test('busy execution blocks stop and login; a busy bot blocks bind before the executor writer', async t => {
  const x = await fixture(t); x.active(1);
  for (const action of ['stop', 'login']) await assert.rejects(x.manager.action(action, { homeId: x.homeId, ...(action === 'login' ? { type: 'chatgpt' } : {}) }), { code: 'CODEX_HOME_BUSY' });
  x.busy(true);
  await assert.rejects(x.manager.action('bind', { botId: 'bot-local', homeId: x.homeId, expectedRevision: 3 }), { code: 'CODEX_HOME_BOT_BUSY' });
  assert.deepEqual(x.calls, []); assert.equal(x.bindings.length, 0);
});

test('unknown actions and extra fields are rejected before mutation guards or subprocesses', async t => {
  const x = await fixture(t);
  for (const [action, input] of [['shell', {}], ['toString', {}], ['constructor', {}], ['status', { extra: true }], ['login', { homeId: x.homeId, type: 'chatgpt', command: 'anything' }],
    ['bind', { botId: 'bot-local', homeId: x.homeId, expectedRevision: 3, executorId: 'legacy' }], ['apply', { planId: 'missing', args: [] }], ['start', []], ['status', { [Symbol('unexpected')]: true }]]) {
    await assert.rejects(x.manager.action(action, input), { code: 'CODEXHOME_INVALID_INPUT' });
  }
  assert.equal(x.mutationChecks(), 0); assert.deepEqual(x.calls, []); assert.equal(x.bindings.length, 0);
});

test('close drains owned pool/runtime, closes CLI bridge, and rejects further actions', async t => {
  const x = await fixture(t);
  await x.manager.close();
  assert(x.calls.some(call => call[0] === 'close')); assert(x.calls.some(call => call[0] === 'runtime-close'));
  assert.equal(x.bridge.closed, true);
  await assert.rejects(x.manager.action('status'), { code: 'CODEXHOME_CLOSED' });
});

test('action rejects accessors before reading caller-supplied field values', async t => {
  const x = await fixture(t), input = {};
  Object.defineProperty(input, 'homeId', { enumerable: true, get: () => { throw new Error('accessor was evaluated'); } });
  await assert.rejects(x.manager.action('start', input), { code: 'CODEXHOME_INVALID_INPUT' });
  assert.equal(x.mutationChecks(), 0); assert.deepEqual(x.calls, []);
});

test('explicit login admission prevents task resolution while starting and while native login remains pending', { skip: !supported }, async t => {
  const x = await fixture(t); let release, entered, loginCalls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  x.pool.login = async () => { loginCalls++; entered(); await pending; return { loginId: 'fixture-only', type: 'chatgptDeviceCode' }; };
  const login = x.manager.action('login', { homeId: x.homeId, type: 'chatgptDeviceCode' });
  await assert.rejects(async () => x.manager.resolveHome(x.homeId), { code: 'CODEX_LOGIN_BUSY' });
  await assert.rejects(x.manager.action('login', { homeId: x.homeId, type: 'chatgptDeviceCode' }), { code: 'CODEX_LOGIN_BUSY' });
  await started;
  assert.equal(loginCalls, 1);
  x.pool.status = () => [{ id: x.homeId, state: 'running', login: { status: 'pending' } }];
  release(); assert.equal((await login).ok, true);
  await assert.rejects(async () => x.manager.resolveHome(x.homeId), { code: 'CODEX_LOGIN_BUSY' });
  x.pool.status = () => [];
  assert.equal((await x.manager.resolveHome(x.homeId)).id, x.homeId);
});

test('terminal reservations block login until actual release and cannot begin during login', async t => {
  const x = await fixture(t);
  const a = x.manager.reserveHome(x.homeId), b = x.manager.reserveHome(x.homeId);
  assert.equal(x.manager.activeForHome(x.homeId), 2);
  await assert.rejects(x.manager.action('login', { homeId: x.homeId, type: 'chatgpt' }), { code: 'CODEX_HOME_BUSY' });
  a.release(); a.release();
  assert.equal(x.manager.activeForHome(x.homeId), 1);
  await assert.rejects(x.manager.action('stop', { homeId: x.homeId }), { code: 'CODEX_HOME_BUSY' });
  b.release(); assert.equal(x.manager.activeForHome(x.homeId), 0);
  x.pool.status = () => [{ id: x.homeId, login: { status: 'pending' } }];
  assert.throws(() => x.manager.reserveHome(x.homeId), { code: 'CODEX_LOGIN_BUSY' });
});

test('an account inventory read cannot recursively trigger account refresh notifications', async t => {
  const x = await fixture(t);
  const accounts = { ok: true, available: true, accounts: [], login: { status: 'idle' } };
  x.manager.planProvider = () => ({
    directAccounts: async () => structuredClone(accounts),
    directCancelSignIn: async () => structuredClone(accounts),
    close: async () => {},
  });
  assert.deepEqual(await x.manager.action('directPlanAccounts'), { ok: true, directPlan: accounts });
  assert.deepEqual(x.changed, [], 'read-only inventory must not announce changes');
  assert.equal(x.mutationChecks(), 0);
  await x.manager.action('directPlanCancelSignIn');
  assert.deepEqual(x.changed, ['changed']);
  assert.equal(x.mutationChecks(), 1);
});
