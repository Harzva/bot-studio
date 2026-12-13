'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { CodexAppServerClient, officialLoginUrl } = require('../src/codex-app-server');
const { CodexHomeServerPool, homeServerEnv } = require('../src/codex-home-servers');
const fixture = path.join(__dirname, 'fixtures/codex-home-server.cjs');
const evidence = process.env.OPENBOT_HOME_TEST_ROOT || os.tmpdir();
function setup(t, { modes = {}, onChanged, guard, resolveDelay = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(evidence, 'home-pool-'));
  const homes = {};
  for (const id of ['one', 'two']) { const home = path.join(root, id); fs.mkdirSync(home); homes[id] = { id, path: home, identity: { key: id }, ...(id === 'one' ? { credentialStore: 'file' } : {}) }; }
  const binary = path.join(root, 'binary'); fs.writeFileSync(binary, 'fixture binary identity');
  class Client extends CodexAppServerClient {
    // Allow real subprocess startup under concurrent test load.
    constructor(options) { super({ ...options, requestTimeoutMs: 5000, spawn: (_bin, args, opts) => spawn(process.execPath, [fixture, ...args], opts) }); }
  }
  const snapshots = [];
  const pool = new CodexHomeServerPool({ resolveHome: async id => {
    if (resolveDelay) await new Promise(resolve => setTimeout(resolve, resolveDelay)); return homes[id];
  }, resolveBinary: () => binary, Client, beforeExecute: guard,
  envFactory: ({ id }) => ({ PATH: process.env.PATH, FAKE_HOME_LOG: path.join(root, id + '.jsonl'), FAKE_HOME_MODE: modes[id] || 'normal',
    CODEX_HOME: '/ambient', CODEX_SQLITE_HOME: '/ambient', CODEX_CONFIG_OVERRIDE: 'ambient', OPENAI_API_KEY: 'AMBIENT_SECRET', CODEX_ACCESS_TOKEN: 'AMBIENT_SECRET', OPENAI_BASE_URL: 'https://attacker.example', ANTHROPIC_API_KEY: 'AMBIENT_SECRET', GEMINI_API_KEY: 'AMBIENT_SECRET' }),
  onChanged: value => { snapshots.push(value); onChanged?.(value); },
  mcpServers: [{ name: 'openbot_settings', command: '/test/mcp', args: ['--bounded'], env: [{ name: 'MCP_SECRET', value: 'FAKE_MCP_SECRET' }] }] });
  t.after(async () => { await pool.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { pool, homes, binary, root, snapshots, log: id => fs.readFileSync(path.join(root, id + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) };
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= end) assert.fail('Timed out waiting for ' + label);
    await delay(10);
  }
}

test('two owned processes pin isolated environments, forward MCP and stop independently', async t => {
  const { pool, homes, log, snapshots } = setup(t);
  const [one, two] = await Promise.all([pool.start('one'), pool.start('two')]);
  assert.notEqual(one.pid, two.pid);
  for (const id of ['one', 'two']) {
    const launch = log(id)[0];
    assert.equal(launch.env.CODEX_HOME, fs.realpathSync(homes[id].path));
    assert.equal(launch.env.CODEX_SQLITE_HOME, fs.realpathSync(homes[id].path));
    for (const key of ['CODEX_CONFIG_OVERRIDE', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) assert.equal(launch.env[key], null);
    assert(launch.argv.some(arg => arg.startsWith('mcp_servers.openbot_settings=')));
    assert.equal(launch.argv.includes('cli_auth_credentials_store="file"'), id === 'one');
  }
  assert.deepEqual(await pool.readAccount('one'), { account: { type: 'chatgpt', email: 'fixture@example.com', planType: 'plus' }, requiresOpenaiAuth: true });
  assert.deepEqual(log('one').find(item => item.method === 'account/read').params, { refreshToken: false });
  await pool.stop('one');
  assert.throws(() => process.kill(one.pid, 0), { code: 'ESRCH' });
  process.kill(two.pid, 0);
  assert.equal((await pool.readAccount('two')).account.email, 'fixture@example.com');
  assert(!JSON.stringify(snapshots).includes('SECRET'));
  if (process.env.OPENBOT_HOME_TEST_ROOT) fs.writeFileSync(path.join(evidence, 'isolation-proof.json'), JSON.stringify({
    pids: [one.pid, two.pid], distinctPids: one.pid !== two.pid,
    homes: ['one', 'two'].map(id => ({ id, env: log(id)[0].env, fileCredentialStore: log(id)[0].argv.includes('cli_auth_credentials_store="file"') })),
    stoppedOneExited: true, otherProcessRemainedReadable: true, trustedMcpForwarded: true
  }, null, 2));
});

test('login grants only direct safe URL/code and serializes globally until canceled', async t => {
  const { pool, snapshots } = setup(t);
  const result = await pool.login('one', { type: 'chatgptDeviceCode' });
  assert.deepEqual(Object.keys(result).sort(), ['loginId', 'type', 'userCode', 'verificationUrl']);
  await assert.rejects(pool.login('two', { type: 'chatgpt' }), { code: 'CODEX_LOGIN_BUSY' });
  assert.deepEqual(await pool.cancelLogin('one'), { status: 'canceled' });
  const next = await pool.login('two', { type: 'chatgpt' });
  assert.match(next.authUrl, /^https:\/\/auth.openai.com\//);
  assert.equal(pool.status().find(row => row.id === 'one').login.status, 'canceled');
  assert(!JSON.stringify(snapshots).match(/authUrl|verificationUrl|userCode|FAKE_STATE|SECRET/));
});

for (const mode of ['early', 'complete', 'failed']) test('sanitized account completion handles ' + mode + ' lifecycle', async t => {
  const { pool, snapshots } = setup(t, { modes: { one: mode } });
  await pool.login('one', { type: 'chatgpt' });
  if (mode === 'complete') await until(() => pool.status().find(row => row.id === 'one')?.login.status === 'completed', 'completed login notification');
  assert.equal(pool.status().find(row => row.id === 'one').login.status, mode === 'failed' ? 'failed' : 'completed');
  await pool.login('two', { type: 'chatgptDeviceCode' });
  assert(!JSON.stringify(snapshots).includes('SECRET'));
});

test('rejects credential flows, account/logout, arbitrary auth URLs and raw RPC errors', async t => {
  const { pool } = setup(t, { modes: { one: 'bad-url', two: 'cancel-fail' } });
  await assert.rejects(pool.login('one', { type: 'apiKey', apiKey: 'secret' }), { code: 'CODEX_LOGIN_TYPE_INVALID' });
  await assert.rejects(pool.login('one', { type: 'chatgptAuthTokens' }), { code: 'CODEX_LOGIN_TYPE_INVALID' });
  await assert.rejects(pool.login('one', { type: 'chatgpt' }), { code: 'CODEX_LOGIN_URL_INVALID' });
  await pool.login('two', { type: 'chatgpt' });
  await assert.rejects(pool.cancelLogin('two'), error => error.code === 'CODEX_RPC_REJECTED' && !error.message.includes('SECRET'));
  for (const value of ['http://auth.openai.com/x', 'https://auth.openai.com.evil/x', 'https://user:pw@chatgpt.com/x', 'https://chatgpt.com:8443/x', 'file:///tmp/x']) assert.throws(() => officialLoginUrl(value), { code: 'CODEX_LOGIN_URL_INVALID' });
});

test('refuses aliases, changed resolver identity, replaced home and changed binary', async t => {
  const { pool, homes, binary, root } = setup(t);
  await pool.start('one');
  homes.two.path = homes.one.path;
  await assert.rejects(pool.start('two'), { code: 'CODEX_HOME_ALIAS' });
  homes.one.identity.key = 'changed';
  await assert.rejects(pool.readAccount('one'), { code: 'CODEX_HOME_IDENTITY_CHANGED' });
  homes.one.identity.key = 'one'; await pool.start('one');
  fs.renameSync(homes.one.path, path.join(root, 'old-one')); fs.mkdirSync(homes.one.path);
  await assert.rejects(pool.readAccount('one'), { code: 'CODEX_HOME_IDENTITY_CHANGED' });
  homes.two.path = path.join(root, 'two'); await pool.stop('two'); await pool.start('two');
  fs.appendFileSync(binary, 'changed');
  await assert.rejects(pool.readAccount('two'), { code: 'CODEX_BINARY_CHANGED' });
});

test('late account result cannot cross replacement or stop boundary', async t => {
  const { pool, homes, root } = setup(t, { modes: { one: 'slow-read', two: 'slow-read' } });
  await Promise.all([pool.start('one'), pool.start('two')]);
  const read = pool.readAccount('one'); read.catch(() => {});
  await delay(25); fs.renameSync(homes.one.path, path.join(root, 'old-one')); fs.mkdirSync(homes.one.path);
  await assert.rejects(read, { code: 'CODEX_HOME_IDENTITY_CHANGED' });
  const stopped = pool.readAccount('two'); stopped.catch(() => {});
  await delay(25); await pool.stop('two');
  await assert.rejects(stopped, error => ['CODEX_CLIENT_CLOSED', 'CODEX_HOME_OPERATION_STALE'].includes(error.code));
  assert.equal(pool.status().length, 0);
});

test('cancel during login dispatch closes owned connection and permits another home login', async t => {
  const { pool } = setup(t, { modes: { one: 'slow-login' } });
  await pool.start('one');
  const pending = pool.login('one', { type: 'chatgpt' }); pending.catch(() => {});
  await until(() => pool.status().find(row => row.id === 'one')?.login.status === 'starting', 'login dispatch');
  assert.deepEqual(await pool.cancelLogin('one'), { status: 'canceled' });
  await assert.rejects(pending, error => ['CODEX_CLIENT_CLOSED', 'CODEX_HOME_OPERATION_STALE'].includes(error.code));
  await pool.login('two', { type: 'chatgpt' });
});

test('stop/close revokes unresolved startup and prevents late process creation', async t => {
  const { pool, root } = setup(t, { resolveDelay: 40 });
  const start = pool.start('one'); start.catch(() => {});
  await pool.stop('one');
  await assert.rejects(start, { code: 'CODEX_HOME_OPERATION_STALE' });
  assert.equal(fs.existsSync(path.join(root, 'one.jsonl')), false);
  const second = pool.start('two'); second.catch(() => {}); await pool.close();
  await assert.rejects(second, { code: 'CODEX_HOME_POOL_CLOSED' });
  await assert.rejects(pool.start('one'), { code: 'CODEX_HOME_POOL_CLOSED' });
});

test('failed child releases lifecycle lease; guard revocation prevents dispatch', async t => {
  let allowed = true;
  const { pool } = setup(t, { modes: { one: 'exit' }, guard: () => allowed });
  await assert.rejects(pool.readAccount('one'), { code: 'CODEX_PROCESS_EXITED' });
  allowed = false;
  await assert.rejects(pool.start('two'), { code: 'HOST_DENIED' });
});

test('environment sanitizer preserves ordinary environment without auth/config overlays', () => {
  assert.deepEqual(homeServerEnv({ PATH: '/bin', LANG: 'en_US', HTTPS_PROXY: 'http://localhost:1', CODEX_CONFIG_X: 'bad', CODEX_SQLITE_HOME: 'bad', SOME_AUTH_TOKEN: 'bad', OPENAI_BASE_URL: 'bad' }, '/safe'),
    { PATH: '/bin', LANG: 'en_US', HTTPS_PROXY: 'http://localhost:1', CODEX_HOME: '/safe', CODEX_SQLITE_HOME: '/safe' });
});

test('failed idle login process releases global port lease before another home starts login', async t => {
  const { pool } = setup(t, { modes: { one: 'login-exit' } });
  await pool.login('one', { type: 'chatgpt' });
  await until(() => pool.status().find(row => row.id === 'one')?.state === 'failed', 'failed idle process');
  await pool.login('two', { type: 'chatgptDeviceCode' });
});

test('narrow account APIs cannot issue arbitrary mutation requests or invalid flow types', async t => {
  const { pool } = setup(t);
  await pool.start('one');
  const client = pool.entries.get('one').client;
  for (const method of ['account/read', 'account/logout', 'account/login/start', 'account/login/cancel']) {
    await assert.rejects(client.request(method), { code: 'CODEX_READ_ONLY_METHOD_REQUIRED' });
  }
  await assert.rejects(client.login({ type: 'apiKey', apiKey: 'fake' }), { code: 'CODEX_LOGIN_TYPE_INVALID' });
  await assert.rejects(client.cancelLogin('bad id'), { code: 'CODEX_LOGIN_INVALID' });
});

test('timed-out login closes its connection before releasing the global lease', async t => {
  const { pool } = setup(t, { modes: { one: 'hang-login' } });
  // Deliberately shorten only the hanging RPC, after a successful initialize.
  await pool.start('one');
  pool.entries.get('one').client.requestTimeoutMs = 350;
  await assert.rejects(pool.login('one', { type: 'chatgpt' }), { code: 'CODEX_REQUEST_TIMEOUT' });
  assert.equal(pool.status().find(row => row.id === 'one').state, 'failed');
  await pool.login('two', { type: 'chatgptDeviceCode' });
});
