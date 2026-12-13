'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const vm = require('node:vm');
const { ChatGPTPlanHost } = require('../src/chatgpt-plan-host');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { CodexHomeServerPool, homeServerEnv } = require('../src/codex-home-servers');
const { CodexAppServerClient } = require('../src/codex-app-server');
const { MultiCodexHomeManager } = require('../src/multi-codex-home-manager');
const { PROVIDER_ARGS, CLIENT_INFO } = require('../src/chatgpt-plan-homes');
const { planRuntime } = require('../src/codex-plan-runtime');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'plan-integration-')));
  const managedRoot = path.join(dir, 'managed'); fs.mkdirSync(managedRoot, { mode: 0o700 });
  const homes = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'].map(id => {
    const file = path.join(managedRoot, id); fs.mkdirSync(file, { mode: 0o700 });
    fs.writeFileSync(path.join(file, 'config.toml'), '# Synthetic empty Home\n');
    const stat = fs.statSync(file); return { id, path: file, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  });
  const bin = path.join(dir, 'codex-fixture');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' +
    'const fs=require("node:fs");fs.appendFileSync(process.env.START_LOG,JSON.stringify({pid:process.pid,args:process.argv.slice(2),home:process.env.CODEX_HOME,tokenDigest:require("node:crypto").createHash("sha256").update(process.env.ACCESS_TOKEN||"").digest("hex"),ambientKeyPresent:!!process.env.OPENAI_API_KEY})+"\\n");\n' +
    'require(' + JSON.stringify(path.join(__dirname, 'fixtures/codex-app-server.cjs')) + ');\n', { mode: 0o700 });
  const cleanups = [];
  t.after(async () => { for (const close of cleanups.reverse()) await close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const lease = (home = homes[0], options = {}) => {
    const value = { authKind: 'chatgpt-plan', accountId: 'cccccccccccc', home,
      authorizationIdentity: 'd'.repeat(64), expiresAt: Date.now() + 3600000,
      providerArgs: [...PROVIDER_ARGS], clientInfo: { ...CLIENT_INFO }, guard() {}, markUsed() {}, ...options };
    Object.defineProperty(value, 'env', { value: { ACCESS_TOKEN: options.token || 'SYNTHETIC-PLAN-BEARER-A' }, enumerable: false });
    return value;
  };
  const logs = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const run = (extra = {}) => ({ botId: 'bot-plan', homeId: homes[0].id, bin, cwd: dir, sessionKey: 'plan-chat', prompt: 'synthetic task',
    env: { PATH: process.env.PATH, START_LOG: path.join(dir, 'starts.jsonl'), FAKE_LOG: path.join(dir, 'requests.jsonl'),
      ACCESS_TOKEN: 'AMBIENT-MUST-BE-REMOVED', OPENAI_API_KEY: 'AMBIENT-API-KEY' }, ...extra });
  return { dir, managedRoot, homes, bin, cleanups, lease, logs, run };
}
function hostFixture(t, options = {}) {
  const f = fixture(t), stopped = [], key = crypto.randomBytes(32);
  const safeStorage = { isEncryptionAvailable: () => true,
    encryptString: text => { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv); const bytes = Buffer.concat([cipher.update(text), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), bytes]); },
    decryptString: bytes => { const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(); } };
  const config = { directory: path.join(f.dir, 'profile.chatgpt-plan'), safeStorage, managedRoot: f.managedRoot,
    resolveHome: async id => f.homes.find(home => home.id === id), openExternal: async () => {},
    fetchImpl: async () => { throw new Error('Synthetic network disabled'); }, stopHome: async id => { stopped.push(id); }, ...options };
  const create = () => { const host = new ChatGPTPlanHost(config); f.cleanups.push(() => host.close()); return host; };
  const host = create();
  const seed = async () => {
    await host.load(true);
    host.auth.commit({ ...host.auth.state, selectedAccountId: 'cccccccccccc', accounts: [{ id: 'cccccccccccc',
      clientId: 'oaiapp_synthetic', subject: 'synthetic-subject', issuer: 'https://auth.openai.com', authEpoch: 1,
      status: 'connected', planEnabled: true, scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'],
      tokens: { accessToken: 'SYNTHETIC-OWNED-BEARER', idToken: 'SYNTHETIC-ID', refreshToken: null, expiresAt: Date.now() + 3600000, earliestRefreshAt: Date.now() + 3300000 },
      homeBinding: { codexHomeId: f.homes[0].id, codexHomeIdentity: f.homes[0].identity }, email: 'synthetic@example.test' }] });
  };
  return { ...f, host, create, config, stopped, seed };
}

test('read-only Home projection creates no credentials; encrypted association survives host restart', async t => {
  const f = hostFixture(t);
  let keychainChecks = 0;
  f.config.safeStorage.isEncryptionAvailable = () => { keychainChecks++; return true; };
  const unopened = await f.host.snapshot();
  assert.equal(unopened.available, true); assert.equal(unopened.encryption, 'unchecked');
  assert.equal((await f.host.describeHome(f.homes[0].id)).planEligible, true);
  assert.equal(keychainChecks, 0, 'Reading an unused Home must not initialize or prompt for the keychain.');
  assert.equal(fs.existsSync(f.config.directory), false);
  assert.equal((await f.host.prepareRuntime(f.homes[0].id)).authKind, 'native-codex');
  await f.seed(); assert(keychainChecks > 0, 'Explicit creation must check real secure-storage availability.');
  assert.equal((await f.host.snapshot()).encryption, 'available');
  const before = await f.host.prepareRuntime(f.homes[0].id);
  const display = await f.host.describeHome(f.homes[0].id);
  assert.equal(display.authKind, 'chatgpt-plan'); assert.equal(display.planAccount.verifiedUseAt, null);
  assert.doesNotMatch(JSON.stringify(display), /BEARER|clientId|synthetic-subject/);
  assert.doesNotMatch(fs.readFileSync(f.host.store.file, 'utf8'), /SYNTHETIC|synthetic@example/);
  await f.host.close(); const restarted = f.create();
  assert.equal((await restarted.prepareRuntime(f.homes[0].id)).authorizationIdentity, before.authorizationIdentity);
  assert.equal((await restarted.describeHome(f.homes[1].id)).authKind, 'native-codex');
});

test('missing association and unavailable encryption fail closed without a native fallback', async t => {
  const f = hostFixture(t); await f.seed(); const lease = await f.host.prepareRuntime(f.homes[0].id);
  fs.unlinkSync(f.host.store.file);
  assert.throws(() => lease.guard(), { code: 'CHATGPT_STORE_UNAVAILABLE' }); await tick();
  assert.deepEqual(f.stopped, [f.homes[0].id]);
  assert.equal((await f.host.snapshot()).available, false);
  await assert.rejects(f.host.describeHome(f.homes[1].id), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  await f.host.close(); const restarted = f.create();
  await assert.rejects(restarted.prepareRuntime(f.homes[0].id), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  assert.equal(fs.existsSync(f.host.store.file), false);
  const other = hostFixture(t); other.config.safeStorage.isEncryptionAvailable = () => false;
  assert.equal((await other.host.describeHome(other.homes[0].id)).planEligible, true);
  assert.equal((await other.host.snapshot()).encryption, 'unchecked');
  await assert.rejects(other.host.signIn(other.homes[0].id), { code: 'CHATGPT_STORE_UNAVAILABLE' });
  assert.equal(fs.existsSync(other.config.directory), false);
});

test('same manager exposes one classified list, denies native plan login, and signs out only its Home', async t => {
  const f = hostFixture(t); await f.seed(); const calls = [];
  const bridge = { managedRoot: f.managedRoot, registryPath: path.join(f.dir, 'registry'), available: () => true, isBusy: () => false,
    list: async () => ({ homes: f.homes.map(home => ({ ...home, origin: 'created', available: true })) }),
    resolveHome: async id => f.homes.find(home => home.id === id), close: async () => {} };
  const pool = { status: () => [], close: async () => {}, login: async () => { calls.push('login'); }, readAccount: async () => { calls.push('read'); } };
  const manager = new MultiCodexHomeManager({ bridge, pool, resolveBinary: () => process.execPath, plan: () => f.host, getState: () => ({ bots: [] }) });
  const status = (await manager.action('status')).status;
  assert.deepEqual(status.homes.map(home => home.authKind), ['chatgpt-plan', 'native-codex']);
  assert.equal((await manager.choices()).length, 2);
  for (const action of ['login', 'refreshAccount']) await assert.rejects(manager.action(action, { homeId: f.homes[0].id, ...(action === 'login' ? { type: 'chatgpt' } : {}) }), { code: 'CHATGPT_NATIVE_LOGIN_DISABLED' });
  assert.deepEqual(calls, []);
  for (const action of ['planSignIn', 'planModels']) await assert.rejects(manager.action(action, { homeId: f.homes[0].id, accessToken: 'forbidden' }), { code: 'CODEXHOME_INVALID_INPUT' });
  const result = await manager.action('planSignOut', { homeId: f.homes[0].id });
  assert.equal(result.plan.accounts[0].status, 'signed-out'); assert.deepEqual(f.stopped, [f.homes[0].id]);
  await assert.rejects(manager.prepareRuntime(f.homes[0].id), { code: 'CHATGPT_SIGN_IN_REQUIRED' });
  assert.equal((await manager.action('status')).status.homes[0].authKind, 'chatgpt-plan');
});

test('real child transport uses fixed plan provider, fresh bearer per turn and stable account continuation', async t => {
  const f = fixture(t); let token = 'SYNTHETIC-PLAN-BEARER-A', identity = 'd'.repeat(64), used = 0;
  const runtime = new CodexHomeRuntime({ dir: path.join(f.dir, 'sessions'), resolveHome: async () => f.homes[0],
    prepareRuntime: async () => f.lease(undefined, { token, authorizationIdentity: identity, markUsed: () => { used++; } }) });
  f.cleanups.push(() => runtime.closeAll());
  assert.equal((await runtime.run(f.run())).text, 'hello'); token = 'SYNTHETIC-PLAN-BEARER-B';
  assert.equal((await runtime.run(f.run())).text, 'hello'); assert.equal(used, 2);
  const launches = f.logs('starts.jsonl'); assert.equal(launches.length, 4);
  const emptyDigest = crypto.createHash('sha256').update('').digest('hex');
  assert.equal(launches[0].tokenDigest, emptyDigest); assert.equal(launches[2].tokenDigest, emptyDigest);
  assert.notEqual(launches[1].pid, launches[3].pid); assert.notEqual(launches[1].tokenDigest, launches[3].tokenDigest);
  assert.notEqual(launches[1].tokenDigest, emptyDigest); assert.notEqual(launches[3].tokenDigest, emptyDigest);
  for (const row of launches) { assert.equal(row.ambientKeyPresent, false); assert.equal(row.home, f.homes[0].path); for (const arg of PROVIDER_ARGS.filter(arg => arg !== '-c')) assert(row.args.includes(arg)); }
  const messages = f.logs('requests.jsonl');
  assert(messages.filter(row => row.method === 'initialize').every(row =>
    row.params.clientInfo.name === 'BotStudio' && row.params.clientInfo.title === 'Bot Studio'));
  assert.equal(messages.filter(row => row.method === 'thread/resume').length, 1);
  assert.equal(messages.filter(row => row.method === 'config/read').length, 6);
  assert.doesNotMatch(fs.readFileSync(runtime.file, 'utf8'), /SYNTHETIC|BEARER|accessToken/);
  identity = 'e'.repeat(64);
  await assert.rejects(runtime.run(f.run()), { code: 'CODEX_SESSION_ENVIRONMENT_CHANGED' });
  assert.equal(f.logs('requests.jsonl').filter(row => row.method === 'turn/start').length, 2);
});

test('configuration admission rejects unsafe token-free probes before any bearer process exists', async t => {
  const f = fixture(t), emptyDigest = crypto.createHash('sha256').update('').digest('hex');
  for (const mode of ['unsafe-mcp', 'invalid-shape']) {
    const client = new CodexAppServerClient({ bin: f.bin, cwd: f.dir, credentialStore: 'file', runtimeAuthorization: f.lease(),
      env: homeServerEnv({ ...f.run().env, FAKE_CONFIG_MODE: mode }, f.homes[0].path) });
    f.cleanups.push(() => client.close());
    await assert.rejects(client.attach(), { code: 'CHATGPT_CONFIG_UNSAFE' });
    assert.equal(client.child, null); assert.equal(client.closed, true);
  }
  const launches = f.logs('starts.jsonl'); assert.equal(launches.length, 2);
  assert(launches.every(row => row.tokenDigest === emptyDigest));
  for (const row of launches) assert.throws(() => process.kill(row.pid, 0), { code: 'ESRCH' });
  assert(!f.logs('requests.jsonl').some(row => /^(thread|turn)\//.test(row.method)));
});

test('a valid configuration change between processes or before attach blocks thread creation', async t => {
  const f = fixture(t);
  for (const mode of ['changed-process', 'changed-attach']) {
    const client = new CodexAppServerClient({ bin: f.bin, cwd: f.dir, credentialStore: 'file', runtimeAuthorization: f.lease(),
      env: homeServerEnv({ ...f.run().env, FAKE_CONFIG_MODE: mode }, f.homes[0].path) });
    f.cleanups.push(() => client.close());
    await assert.rejects(client.attach(), { code: 'CHATGPT_CONFIG_CHANGED' }); assert.equal(client.closed, true);
  }
  assert.equal(f.logs('starts.jsonl').length, 4);
  for (const row of f.logs('starts.jsonl')) assert.throws(() => process.kill(row.pid, 0), { code: 'ESRCH' });
  assert(!f.logs('requests.jsonl').some(row => /^(thread|turn)\//.test(row.method)));
});

test('closing a stalled configuration probe drains its process and never starts a bearer child', { timeout: 5000 }, async t => {
  const f = fixture(t), client = new CodexAppServerClient({ bin: f.bin, cwd: f.dir, credentialStore: 'file', runtimeAuthorization: f.lease(),
    env: homeServerEnv({ ...f.run().env, FAKE_CONFIG_MODE: 'hang' }, f.homes[0].path) });
  f.cleanups.push(() => client.close());
  const starting = client.initialize(); starting.catch(() => {});
  while (!f.logs('requests.jsonl').some(row => row.method === 'config/read')) await tick();
  await client.close(); await assert.rejects(starting, { code: 'CODEX_CLIENT_CLOSED' });
  assert.equal(client.closed, true); assert.equal(client.child, null);
  const launches = f.logs('starts.jsonl'); assert.equal(launches.length, 1);
  assert.equal(launches[0].tokenDigest, crypto.createHash('sha256').update('').digest('hex'));
  assert.throws(() => process.kill(launches[0].pid, 0), { code: 'ESRCH' });
});

test('Home stop cancels an initializing configuration probe without waiting for its RPC timeout', { timeout: 5000 }, async t => {
  const f = fixture(t), pool = new CodexHomeServerPool({ resolveHome: async () => f.homes[0], resolveBinary: () => f.bin,
    prepareRuntime: async () => f.lease(), envFactory: () => ({ ...f.run().env, FAKE_CONFIG_MODE: 'hang' }) });
  f.cleanups.push(() => pool.close());
  const starting = pool.start(f.homes[0].id); starting.catch(() => {});
  while (!f.logs('requests.jsonl').some(row => row.method === 'config/read')) await tick();
  await pool.stop(f.homes[0].id); await assert.rejects(starting);
  assert.deepEqual(pool.status(), []);
  const launches = f.logs('starts.jsonl'); assert.equal(launches.length, 1);
  assert.equal(launches[0].tokenDigest, crypto.createHash('sha256').update('').digest('hex'));
  assert.throws(() => process.kill(launches[0].pid, 0), { code: 'ESRCH' });
});

test('plan usage errors guide manual account follow-up without leaking provider details or confirming usage', async t => {
  const f = fixture(t); let used = 0;
  const runtime = new CodexHomeRuntime({ dir: path.join(f.dir, 'sessions'), resolveHome: async () => f.homes[0],
    prepareRuntime: async () => f.lease(undefined, { markUsed: () => { used++; } }) });
  f.cleanups.push(() => runtime.closeAll());
  for (const mode of ['usage-limit', 'http-limit']) await assert.rejects(runtime.run(f.run({ sessionKey: mode,
    env: { ...f.run().env, FAKE_MODE: mode } })), error => {
    assert.equal(error.code, 'CODEX_TURN_FAILED'); assert.equal(error.outcomeUnknown, false);
    assert.match(error.message, /管理用量/); assert.doesNotMatch(JSON.stringify(error) + error.message, /SYNTHETIC-SECRET/); return true;
  });
  assert.equal(used, 0); assert.equal(runtime.status().unknown, 0);
});

test('plan attach rejects a provider mismatch before dispatch in start, resume and fork', async t => {
  const f = fixture(t);
  for (const mode of ['start', 'resume', 'fork']) {
    const client = new CodexAppServerClient({ bin: f.bin, cwd: f.dir, credentialStore: 'file', runtimeAuthorization: f.lease(),
      env: homeServerEnv({ ...f.run().env, FAKE_MODE: 'wrong-provider' }, f.homes[0].path) });
    f.cleanups.push(() => client.close());
    await assert.rejects(client.attach({ mode, ...(mode === 'start' ? {} : { threadId: 'existing-thread' }) }), { code: 'CHATGPT_PROVIDER_MISMATCH' });
    assert.equal(client.closed, true);
  }
  assert.equal(f.logs('requests.jsonl').filter(row => row.method === 'turn/start').length, 0);
});

test('plan resume refuses a different configured model without starting a fresh session or marking use', async t => {
  const f = fixture(t);
  let used = 0;
  const runtime = new CodexHomeRuntime({ dir: path.join(f.dir, 'sessions'), resolveHome: async () => f.homes[0],
    prepareRuntime: async () => f.lease(undefined, { markUsed: () => { used++; } }) });
  f.cleanups.push(() => runtime.closeAll());
  await runtime.run(f.run({ model: 'verified-model' }));
  await assert.rejects(runtime.run(f.run({ model: 'different-model', env: { ...f.run().env, FAKE_MODE: 'wrong-model' } })),
    { code: 'CODEX_MODEL_SOURCE_MISMATCH', outcomeUnknown: false });
  assert.equal(used, 1);
  assert.deepEqual(f.logs('requests.jsonl').map(row => row.method).filter(method => ['thread/start', 'thread/resume', 'turn/start'].includes(method)),
    ['thread/start', 'turn/start', 'thread/resume']);
});

test('only successful terminal evidence marks usage; unknown dispatch is preserved on account revocation', async t => {
  const f = fixture(t); let used = 0, valid = true;
  const runtime = new CodexHomeRuntime({ dir: path.join(f.dir, 'sessions'), resolveHome: async () => f.homes[0],
    prepareRuntime: async () => f.lease(undefined, { markUsed: () => { used++; }, guard: () => { if (!valid) throw Object.assign(new Error('revoked'), { code: 'CHATGPT_ACCOUNT_CHANGED' }); } }) });
  f.cleanups.push(() => runtime.closeAll());
  await assert.rejects(runtime.run(f.run({ env: { ...f.run().env, FAKE_MODE: 'failed' } })), { code: 'CODEX_TURN_FAILED' });
  assert.equal(used, 0);
  const running = runtime.run(f.run({ sessionKey: 'revoked', env: { ...f.run().env, FAKE_MODE: 'hang' } })); running.catch(() => {});
  while (f.logs('requests.jsonl').filter(row => row.method === 'turn/start').length < 2) await tick();
  valid = false; await runtime.stopHome(f.homes[0].id); await assert.rejects(running);
  assert.equal(used, 0); assert.equal(runtime.status().unknown, 1);
  valid = true; await assert.rejects(runtime.run(f.run({ sessionKey: 'revoked' })), { code: 'CODEX_SESSION_OUTCOME_UNKNOWN' });
});

test('runtime projection cannot override provider or forward plan bearer to a trusted MCP subprocess', t => {
  const f = fixture(t), lease = f.lease();
  assert.doesNotMatch(JSON.stringify(planRuntime(lease, f.homes[0])), /BEARER/);
  assert.throws(() => planRuntime(f.lease(undefined, { providerArgs: ['-c', 'model_provider="other"'] }), f.homes[0]), { code: 'CHATGPT_RUNTIME_INVALID' });
  for (const server of [
    { name: 'openbot_settings', command: '/usr/bin/true', args: [], env: [{ name: 'ACCESS_TOKEN', value: 'different' }] },
    { name: 'openbot_settings', command: '/usr/bin/true', args: [lease.env.ACCESS_TOKEN] },
    { name: 'openbot_settings', command: '/usr/bin/true', args: [], env: [{ name: 'UNRELATED', value: lease.env.ACCESS_TOKEN }] }
  ]) assert.throws(() => new CodexAppServerClient({ cwd: f.dir, env: homeServerEnv({}, f.homes[0].path), credentialStore: 'file', runtimeAuthorization: lease, mcpServers: [server] }), { code: 'CHATGPT_MCP_CREDENTIAL_FORWARDING' });
});

test('account server rotation replaces only its own process, never discloses bearer and respects concurrent stop', async t => {
  const f = fixture(t); let token = 'SYNTHETIC-PLAN-BEARER-A', gate = null; const snapshots = [];
  class Client extends CodexAppServerClient {
    constructor(options) { super({ ...options, spawn: (_bin, args, opts) => spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-home-server.cjs'), ...args], opts) }); }
  }
  const pool = new CodexHomeServerPool({ resolveHome: async id => f.homes.find(home => home.id === id), resolveBinary: () => f.bin, Client,
    prepareRuntime: async id => { if (gate) await gate; return id === f.homes[0].id ? f.lease(undefined, { token }) : { authKind: 'native-codex' }; },
    onChanged: value => snapshots.push(value), envFactory: () => ({ PATH: process.env.PATH }) });
  f.cleanups.push(() => pool.close());
  const a = await pool.start(f.homes[0].id), b = await pool.start(f.homes[1].id);
  token = 'SYNTHETIC-PLAN-BEARER-B'; const rotated = await pool.start(f.homes[0].id);
  assert.notEqual(rotated.pid, a.pid); assert.throws(() => process.kill(a.pid, 0), { code: 'ESRCH' }); process.kill(b.pid, 0);
  assert.doesNotMatch(JSON.stringify(snapshots), /BEARER|ACCESS_TOKEN/);
  let release, entered; const preparing = new Promise(resolve => { entered = resolve; });
  gate = new Promise(resolve => { release = resolve; });
  const original = pool.prepareRuntime; pool.prepareRuntime = async id => { entered(); return original(id); };
  const refresh = pool.start(f.homes[0].id); refresh.catch(() => {}); await preparing;
  const stopping = pool.stop(f.homes[0].id); release();
  await stopping; await assert.rejects(refresh, { code: 'CODEX_HOME_OPERATION_STALE' });
  assert.equal(pool.status().some(row => row.id === f.homes[0].id), false); process.kill(b.pid, 0);
});

test('actual main terminal resolver releases reservation and rejects plan Home before PTY launch', async t => {
  const f = fixture(t); let released = 0;
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const body = source.match(/^async function terminalCodexHome\([^\n]*\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(body, 'actual terminalCodexHome declaration must be found');
  const context = { executorService: { binding: () => ({ codexHomeId: f.homes[0].id, codexHomeIdentity: f.homes[0].identity }) },
    multiCodexHomes: () => ({ reserveHome: () => ({ release: () => { released++; } }), resolveHome: async () => f.homes[0], describeHome: async () => ({ authKind: 'chatgpt-plan' }) }), assertExecutionOpen() {} };
  vm.runInNewContext(body + '\nthis.resolve = terminalCodexHome;', context);
  await assert.rejects(context.resolve('bot-plan'), { code: 'CHATGPT_TERMINAL_UNSUPPORTED' }); assert.equal(released, 1);
});
