'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { projectExecutorAssets } = require('../src/executor-assets');

// Bot owner fakes. Each test owns its objects; nothing touches the real Home,
// runtime, network, or provider.
function makeBot(id, extra = {}) {
  return { id, settingsRevision: 3, executionLocation: 'local', nodeHostId: '', workspaceBinding: null,
    skills: [{ id: 'sk1', name: `private instruction of ${id}` }], ...extra };
}
const localBinding = (executorId, extra = {}) => ({ executorId, transport: 'app-server',
  codexHomeId: null, ...extra });
const dshProfile = (botId, extra = {}) => ({ botId, revision: 7,
  configuration: { plugins: [{ id: 'p1', enabled: true, config: { token: 'SECRET-CFG' }, secret: 'SECRET-X' }] },
  capabilities: [{ id: 'c1', title: 'Read', pluginId: 'p1', tools: ['read_a'], rawConfig: 'RAW-CAP' }],
  allowedTools: ['read_a'], ...extra });

function harness({ bots = { 'bot-a': makeBot('bot-a') }, binding = localBinding('dsh'), read, assertCurrent } = {}) {
  const calls = { read: [], inspect: [] };
  const deps = {
    getBot: id => bots[id],
    inspect: id => { calls.inspect.push(id); return { binding: typeof binding === 'function' ? binding(id) : binding }; },
    assertCurrent: assertCurrent || (() => {}),
    readDshProfile: read ? async id => { calls.read.push(id); return read(id); } : undefined
  };
  return { deps, calls };
}

test('same Home dual Bots: each projection reads only its own instructions and profile', async () => {
  const bots = { 'bot-a': makeBot('bot-a'), 'bot-b': makeBot('bot-b') };
  const { deps, calls } = harness({ bots, binding: localBinding('agent:codex', { codexHomeId: 'shared-home' }), read: id => dshProfile(id) });
  const a = await projectExecutorAssets({ ...deps, botId: 'bot-a' });
  const b = await projectExecutorAssets({ ...deps, botId: 'bot-b' });
  assert.deepEqual(a.instructions.private, [{ id: 'sk1', text: 'private instruction of bot-a' }]);
  assert.deepEqual(b.instructions.private, [{ id: 'sk1', text: 'private instruction of bot-b' }]);
  assert.equal(JSON.stringify(a).includes('bot-b'), false);
  assert.equal(JSON.stringify(b).includes('bot-a'), false);
  assert.deepEqual(calls.read, ['bot-a', 'bot-b']);
  assert.equal(a.instructions.nativeSkillLoad, 'not_observed');
  assert.equal(a.native.homeId, b.native.homeId);
});

test('stale active identity after an async DSH read rejects without a result', async () => {
  let active = true;
  const { deps } = harness({ read: async id => { active = false; return dshProfile(id); },
    assertCurrent: () => { if (!active) throw Object.assign(new Error('scope'), { code: 'EXECUTOR_ASSETS_SCOPE' }); } });
  await assert.rejects(projectExecutorAssets({ ...deps, botId: 'bot-a' }), { code: 'EXECUTOR_ASSETS_SCOPE' });
});

test('active identity already changed before read rejects before any owner read', async () => {
  const { deps, calls } = harness({ read: id => dshProfile(id),
    assertCurrent: () => { throw Object.assign(new Error('scope'), { code: 'EXECUTOR_ASSETS_SCOPE' }); } });
  await assert.rejects(projectExecutorAssets({ ...deps, botId: 'bot-a' }), { code: 'EXECUTOR_ASSETS_SCOPE' });
  assert.deepEqual(calls.read, []);
});

test('binding drift during async DSH read is rejected as stale', async () => {
  let current = localBinding('dsh');
  const { deps } = harness({ binding: () => current, read: async id => { current = localBinding('agent:codex'); return dshProfile(id); } });
  await assert.rejects(projectExecutorAssets({ ...deps, botId: 'bot-a' }), { code: 'EXECUTOR_ASSETS_STALE' });
});

test('settings revision drift during async DSH read is rejected as stale', async () => {
  const bots = { 'bot-a': makeBot('bot-a') };
  const { deps } = harness({ bots, read: async id => { bots[id] = makeBot(id, { settingsRevision: 4 }); return dshProfile(id); } });
  await assert.rejects(projectExecutorAssets({ ...deps, botId: 'bot-a' }), { code: 'EXECUTOR_ASSETS_STALE' });
});

test('remote and workspace Bots never read the local DSH owner', async () => {
  for (const extra of [{ executionLocation: 'remote' }, { executionLocation: 'node' }, { nodeHostId: 'host-1' },
    { workspaceBinding: { id: 'w1' } }]) {
    const { deps, calls } = harness({ bots: { 'bot-a': makeBot('bot-a', extra) }, read: id => dshProfile(id) });
    const out = await projectExecutorAssets({ ...deps, botId: 'bot-a' });
    assert.deepEqual(calls.read, [], JSON.stringify(extra));
    assert.equal(out.dsh.status, 'unverified');
    assert.equal(out.dsh.reason, 'remote_or_workspace');
    assert.deepEqual(out.dsh.plugins, []);
  }
});

test('metadata projection excludes plugin raw configuration, secrets, and raw capability fields', async () => {
  const { deps } = harness({ read: id => dshProfile(id) });
  const out = await projectExecutorAssets({ ...deps, botId: 'bot-a' });
  const text = JSON.stringify(out);
  for (const leak of ['SECRET-CFG', 'SECRET-X', 'RAW-CAP', '"config"', 'rawConfig']) assert.equal(text.includes(leak), false, leak);
  assert.deepEqual(out.dsh.plugins, [{ id: 'p1', enabled: true }]);
  assert.deepEqual(out.dsh.capabilities, [{ id: 'c1', title: 'Read', pluginId: 'p1', tools: ['read_a'] }]);
});

test('DSH current versus native historical executor: native is not_current and read-only', async () => {
  const dsh = await projectExecutorAssets({ ...harness({ read: id => dshProfile(id) }).deps, botId: 'bot-a' });
  assert.equal(dsh.dsh.current, true);
  assert.equal(dsh.dsh.readOnly, false);
  assert.equal(dsh.dsh.loadEvidence, 'profile_configuration');
  assert.equal(dsh.native, null);

  const native = await projectExecutorAssets({ ...harness({ binding: localBinding('agent:codex', { codexHomeId: 'home-1' }),
    read: id => dshProfile(id) }).deps, botId: 'bot-a' });
  assert.equal(native.dsh.current, false);
  assert.equal(native.dsh.readOnly, true);
  assert.equal(native.dsh.loadEvidence, 'not_current');
  assert.equal(native.native.executorId, 'agent:codex');
  assert.equal(native.native.homeId, 'home-1');
  assert.equal(native.native.configurationSource, 'bound_home');
  assert.equal(native.native.skillLoad, 'not_observed');
});

test('missing executor binding does not guess from Bot fields', async () => {
  const bots = { 'bot-a': makeBot('bot-a', { executorId: 'dsh' }) };
  for (const binding of [null, {}, localBinding(''), localBinding(123)]) {
    const { deps, calls } = harness({ bots, binding, read: id => dshProfile(id) });
    await assert.rejects(projectExecutorAssets({ ...deps, botId: 'bot-a' }), { code: 'EXECUTOR_BINDING_REQUIRED' });
    assert.deepEqual(calls.read, []);
  }
});

test('invalid or removed Bot ids are rejected before inspect', async () => {
  const { deps, calls } = harness({ read: id => dshProfile(id) });
  await assert.rejects(projectExecutorAssets({ ...deps, botId: '../x' }), { code: 'BOT_REMOVED' });
  await assert.rejects(projectExecutorAssets({ ...deps, botId: 'missing' }), { code: 'BOT_REMOVED' });
  assert.deepEqual(calls.inspect, []);
});

test('owner read failures map to a code or generic reason without leaking the message', async () => {
  const coded = await projectExecutorAssets({ ...harness({ read: async () => { throw Object.assign(new Error('/secret/path'), { code: 'PROFILE_LOCKED' }); } }).deps, botId: 'bot-a' });
  assert.equal(coded.dsh.status, 'unverified');
  assert.equal(coded.dsh.reason, 'PROFILE_LOCKED');
  const plain = await projectExecutorAssets({ ...harness({ read: async () => { throw new Error('/secret/path'); } }).deps, botId: 'bot-a' });
  assert.equal(plain.dsh.reason, 'owner_read_failed');
  assert.equal(JSON.stringify(plain).includes('/secret/path'), false);
});

test('profile identity mismatch or wrong field types are unverified, not trusted', async () => {
  const bad = [
    dshProfile('bot-b'),
    dshProfile('bot-a', { configuration: { plugins: 'nope' } }),
    dshProfile('bot-a', { capabilities: null }),
    dshProfile('bot-a', { allowedTools: 'read_a' })
  ];
  for (const profile of bad) {
    const out = await projectExecutorAssets({ ...harness({ read: async () => profile }).deps, botId: 'bot-a' });
    assert.equal(out.dsh.reason, 'EXECUTOR_ASSETS_UNVERIFIED');
    assert.equal(out.dsh.status, 'unverified');
  }
});

test('missing DSH owner reports owner_unavailable without reading', async () => {
  const out = await projectExecutorAssets({ ...harness({}).deps, botId: 'bot-a' });
  assert.equal(out.dsh.reason, 'owner_unavailable');
});

const REAL = { skip: process.env.OPENBOT_REAL_PLUGIN_MANAGER === '1' ? false : 'needs loopback listen (node-instance-lock 127.0.0.1); set OPENBOT_REAL_PLUGIN_MANAGER=1 outside sandbox' };
test('real createAgentPluginManager inspect on an empty temp profile is read-only and configures nothing', REAL, async t => {
  const { openAgentPluginManager } = require('../src/agent-plugin-manager');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'openbot-executor-assets-')));

  const home = path.join(dir, 'manager'), rootDir = path.join(dir, 'profiles');
  fs.mkdirSync(rootDir, { mode: 0o700 });
  const manager = await openAgentPluginManager({ home, profileRoots: [rootDir] });
  t.after(async () => { await manager.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  const snapshot = () => { const out = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
    const p = path.join(d, e.name); out.push(path.relative(dir, p) + ':' + (e.isDirectory() ? 'd' : fs.readFileSync(p).toString('base64'))); if (e.isDirectory()) walk(p); } };
    walk(dir); return out.join('\n'); };
  const before = snapshot();
  const { deps, calls } = harness({ read: id => manager.inspect({ rootDir, botId: id }) });
  const out = await projectExecutorAssets({ ...deps, botId: 'bot-a' });
  assert.deepEqual(calls.read, ['bot-a']);
  assert.equal(out.dsh.status, 'not_configured');
  assert.equal(out.dsh.revision, null);
  assert.deepEqual(out.dsh.plugins, []);
  assert.deepEqual(out.dsh.allowedTools, []);
  assert.equal(snapshot(), before, 'profile/catalog files must be unchanged by read-only inspect');
  const raw = await manager.inspect({ rootDir, botId: 'bot-a' });
  assert.equal(typeof raw.botId, 'string'); assert.equal(raw.revision, null);
  assert.ok(Array.isArray(raw.plugins) && Array.isArray(raw.capabilities) && Array.isArray(raw.allowedTools));
  assert.ok(Array.isArray(raw.configuration.plugins));
  assert.ok(raw.configuration.capabilityIds === null || Array.isArray(raw.configuration.capabilityIds));
  await manager.ensureConfiguration({ rootDir, botId: 'bot-a', configuration: { plugins: [] } });
  const configuredBefore = snapshot();
  const historic = await projectExecutorAssets({ ...harness({ binding: localBinding('agent:codex', { codexHomeId: 'shared' }),
    read: id => manager.inspect({ rootDir, botId: id }) }).deps, botId: 'bot-a' });
  assert.equal(historic.dsh.status, 'available');
  assert.equal(historic.dsh.current, false); assert.equal(historic.dsh.readOnly, true);
  assert.equal(historic.dsh.loadEvidence, 'not_current');
  assert.equal(snapshot(), configuredBefore, 'reading a saved historical DSH profile cannot rewrite it');
});

test('real manager inspect result passes the projection identity and type gate', REAL, async t => {
  const { openAgentPluginManager } = require('../src/agent-plugin-manager');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'openbot-executor-assets-')));

  const manager = await openAgentPluginManager({ home: path.join(dir, 'manager'), profileRoots: [path.join(dir, 'profiles')] });
  t.after(async () => { await manager.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, 'profiles'), { mode: 0o700 });
  const { deps } = harness({ read: id => manager.inspect({ rootDir: path.join(dir, 'profiles'), botId: id }) });
  const out = await projectExecutorAssets({ ...deps, botId: 'bot-a' });
  assert.notEqual(out.dsh.reason, 'EXECUTOR_ASSETS_UNVERIFIED');
});

test('actual main assets IPC rejects foreign window, subframe, inactive Bot and non-chat before owner reads', async () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = src.indexOf("handle('executors:assets'");
  const block = src.slice(start, src.indexOf("handle('executors:models'", start));
  let handler, inspected = 0, reads = 0;
  const mainFrame = {}, sender = { mainFrame }, state = { activeId: 'bot-a', view: 'chat' };
  const context = { handle: (_name, fn) => { handler = fn; }, workspaceRequest: fn => Promise.resolve().then(fn),
    assertExecutionOpen: () => {}, win: { isDestroyed: () => false, webContents: sender }, currentState: state,
    botById: id => makeBot(id), executorService: { inspect: () => { inspected++; return { binding: localBinding('dsh') }; } },
    agentPluginManager: { inspect: async ({ botId }) => { reads++; return dshProfile(botId); } }, dshHost: { rootDir: '/unused-owned-fixture' },
    require: name => { assert.equal(name, './src/executor-assets'); return { projectExecutorAssets }; } };
  vm.runInNewContext(block, context);
  for (const fixture of [{ sender: { mainFrame }, senderFrame: mainFrame }, { sender, senderFrame: {} },
    { sender, senderFrame: mainFrame, activeId: 'bot-b' }, { sender, senderFrame: mainFrame, view: 'space' }]) {
    state.activeId = fixture.activeId || 'bot-a'; state.view = fixture.view || 'chat';
    await assert.rejects(handler(fixture, 'bot-a'), { code: 'EXECUTOR_ASSETS_SCOPE' });
    assert.equal(inspected, 0); assert.equal(reads, 0);
  }
  state.activeId = 'bot-a'; state.view = 'chat';
  assert.equal((await handler({ sender, senderFrame: mainFrame }, 'bot-a')).ok, true);
  assert.equal(reads, 1); assert.equal(inspected, 2);
});
