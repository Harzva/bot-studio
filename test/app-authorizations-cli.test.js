'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');

const cli = path.resolve(__dirname, '../node/app-authorizations-cli.js');
const PROVIDER_TOKEN = 'ghp_owned_cli_fixture_never_in_arguments_123456';
const DEVICE_CODE = 'owned_private_cli_device_code';

function childEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENBOT_|GROKBOT_)/.test(key) || /^(?:NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/.test(key) ||
        /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}
function execute(args, { env, cwd, stdin = '', preload } = {}) {
  const argv = [...(preload ? ['--require', preload] : []), cli, ...args];
  const child = spawn(process.execPath, argv, { env: childEnv(env), cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = { stdout: [], stderr: [] };
  child.stdout.on('data', value => chunks.stdout.push(value));
  child.stderr.on('data', value => chunks.stderr.push(value));
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout: Buffer.concat(chunks.stdout).toString('utf8'),
      stderr: Buffer.concat(chunks.stderr).toString('utf8'), spawnargs: child.spawnargs }));
  });
  child.stdin.on('error', () => {}); // Early argument rejection may close stdin.
  child.stdin.end(stdin);
  return done;
}
function noSecrets(result, values = [PROVIDER_TOKEN, DEVICE_CODE]) {
  for (const value of values) {
    assert(!result.stdout.includes(value), 'CLI stdout must not contain a credential');
    assert(!result.stderr.includes(value), 'CLI stderr must not contain a credential');
  }
  assert.equal(result.signal, null);
}
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-app-auth-cli-'));
  const cwd = path.join(dir, 'cli-work'); fs.mkdirSync(cwd);
  const requests = [], providers = [];
  const runtime = new NodeRuntime({ home: path.join(dir, 'node'), startChannels: false,
    keysPassphrase: 'owned-cli-vault-passphrase', appAuthorizationProviders: { github: {
      oauthConfigured: true,
      async identify({ accessToken }) { providers.push({ kind: 'identify', correctToken: accessToken === PROVIDER_TOKEN }); return { id: '71', login: 'owned-cli' }; },
      async execute({ accessToken, action, signal }) {
        providers.push({ kind: 'execute', correctToken: accessToken === PROVIDER_TOKEN, action, hasSignal: signal instanceof AbortSignal });
        return { login: 'owned-cli', defensiveAdapterEcho: accessToken };
      },
      async beginDevice() { providers.push({ kind: 'begin' }); return { deviceCode: DEVICE_CODE, userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 }; },
      async pollDevice() { providers.push({ kind: 'poll' }); return { status: 'pending' }; }
    } } });
  assert.equal(runtime.replaceState({ bots: [{ id: 'brain', name: 'Owned CLI Bot', toolsEnabled: false, containerEnabled: false },
    { id: 'other', name: 'Other owned Bot', toolsEnabled: false }], primaryBotId: 'brain', shared: { files: [], skills: [] } }).ok, true);
  const node = createNodeServer({ runtime, rateLimit: 0 });
  node.server.on('request', req => requests.push({ method: req.method, path: req.url,
    ownerAuthenticated: req.headers.authorization === 'Bearer ' + runtime.token }));
  const bound = await node.listen(0, '127.0.0.1');
  const env = { OPENBOT_NODE_URL: 'http://127.0.0.1:' + bound.port, OPENBOT_NODE_TOKEN: runtime.token,
    OPENBOT_HOME: path.join(dir, 'cli-must-not-open-home') };
  t.after(async () => { await node.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const run = async (args, options = {}) => {
    const result = await execute(args, { cwd, env: { ...env, ...options.env }, stdin: options.stdin });
    noSecrets(result, [PROVIDER_TOKEN, DEVICE_CODE, runtime.token]);
    assert(!result.spawnargs.some(arg => arg.includes(runtime.token)), 'owner credential is environment-only');
    return result;
  };
  return { dir, cwd, runtime, node, env, requests, providers, run };
}

test('real child CLI uses owner HTTP for stdin import, grant, call, revoke, audit and disconnect without storing credentials', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const status = await f.run(['status']);
  assert.equal(status.code, 0); assert.deepEqual(JSON.parse(status.stdout).connections, []);
  const imported = await f.run(['token', 'github', '--label', 'Owned CLI connection'], { stdin: PROVIDER_TOKEN + '\n' });
  assert.equal(imported.code, 0); assert(!imported.spawnargs.some(arg => arg.includes(PROVIDER_TOKEN)), 'provider credential comes through stdin');
  const cid = JSON.parse(imported.stdout).connection.id;
  const granted = await f.run(['grant', cid, '--bot', 'brain', '--actions', 'github.profile.read']);
  assert.equal(granted.code, 0); assert.deepEqual(JSON.parse(granted.stdout).grant.actions, ['github.profile.read']);
  const called = await f.run(['call', cid, '--bot', 'brain', '--actions', 'github.profile.read']);
  assert.equal(called.code, 0); assert.equal(JSON.parse(called.stdout).result.login, 'owned-cli');
  assert.equal(JSON.parse(called.stdout).result.defensiveAdapterEcho, '[redacted]');
  assert.deepEqual(f.providers.map(call => call.kind), ['identify', 'execute']);
  assert(f.providers.every(call => call.correctToken)); assert.equal(f.providers[1].hasSignal, true);
  assert.equal((await f.run(['call', cid, '--bot', 'other'])).code, 1, 'owner act-as cannot bypass the selected Bot grant');
  assert.equal((await f.run(['revoke', cid, '--bot', 'brain'])).code, 0);
  const denied = await f.run(['call', cid, '--bot', 'brain']);
  assert.equal(denied.code, 1); assert.equal(denied.stdout, '');
  assert.deepEqual(f.providers.map(call => call.kind), ['identify', 'execute'], 'revoked or missing grants must deny before provider I/O');
  const audit = await f.run(['audit']); assert.equal(audit.code, 0);
  const exported = JSON.parse(audit.stdout);
  assert(exported.events.some(event => event.kind === 'call' && event.botId === 'brain' && event.status === 'completed'));
  assert(exported.events.some(event => event.kind === 'call.denied' && event.botId === 'brain'));
  const pruned = await f.run(['audit-prune', '--through', exported.events.at(-1).id]);
  assert.equal(pruned.code, 0); assert.equal(JSON.parse(pruned.stdout).prunedCount, exported.events.length);
  const disconnected = await f.run(['disconnect', cid]);
  assert.equal(disconnected.code, 0); assert.equal(JSON.parse(disconnected.stdout).providerRevoked, false);
  const final = JSON.parse((await f.run(['status'])).stdout);
  assert.equal(final.connections[0].status, 'disconnected'); assert.deepEqual(final.grants, []);
  assert.equal(f.runtime.state.bots[0].toolsEnabled, false); assert.equal(f.runtime.state.bots[0].containerEnabled, false);
  assert(f.requests.every(request => request.ownerAuthenticated));
  assert(f.requests.every(request => request.path.startsWith('/api/v1/app-connections')));
  assert(f.requests.every(request => !request.path.includes(PROVIDER_TOKEN) && !request.path.includes(f.runtime.token)));
  assert.deepEqual(fs.readdirSync(f.cwd), [], 'the CLI must not write credentials in its working directory');
  assert.equal(fs.existsSync(f.env.OPENBOT_HOME), false, 'the online CLI must not open a second writable Node home');
  const sealed = fs.readFileSync(path.join(f.dir, 'node', 'app-authorizations', 'authorizations.json'), 'utf8');
  assert(!sealed.includes(PROVIDER_TOKEN)); assert(!sealed.includes(f.runtime.token));
  assert.deepEqual(f.runtime.keys.list(), [], 'application credentials must not enter the old named-key gateway');
});

test('CLI rejects missing, malformed and scoped owner credentials without disclosing them', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  for (const token of ['', 'obk_owned_cli_scope', 'obi_owned_cli_ingress', 'owned-cli-secret\nextra']) {
    const result = await f.run(['status'], { env: { OPENBOT_NODE_TOKEN: token } });
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    noSecrets(result, token ? [token] : []);
  }
  assert.equal(f.providers.length, 0);
  assert(f.requests.every(request => !request.ownerAuthenticated));
});

test('invalid public HTTP and credential-bearing origins reject before any child fetch', { timeout: 10000 }, async t => {
  const f = await fixture(t), marker = path.join(f.dir, 'fetch-was-attempted');
  const guard = path.join(f.dir, 'reject-network.cjs');
  fs.writeFileSync(guard, "const fs=require('node:fs');globalThis.fetch=async()=>{fs.writeFileSync(process.env.OPENBOT_CLI_TEST_FETCH_MARKER,'attempted');throw new Error('owned network guard');};\n");
  const urls = ['http://public.example.invalid', 'http://192.0.2.1:4718',
    'http://owned:' + PROVIDER_TOKEN + '@127.0.0.1:4718', 'https://owned:' + PROVIDER_TOKEN + '@public.example.invalid',
    f.env.OPENBOT_NODE_URL + '/nested', f.env.OPENBOT_NODE_URL + '/?credential=' + PROVIDER_TOKEN, f.env.OPENBOT_NODE_URL + '/#fragment'];
  for (const url of urls) {
    const result = await execute(['status'], { cwd: f.cwd, preload: guard,
      env: { ...f.env, OPENBOT_NODE_URL: url, OPENBOT_CLI_TEST_FETCH_MARKER: marker } });
    assert.equal(result.code, 1); assert.equal(result.stdout, ''); noSecrets(result, [PROVIDER_TOKEN, f.runtime.token]);
    assert.equal(fs.existsSync(marker), false, 'invalid origins must be rejected before fetch');
  }
  assert.equal(f.requests.length, 0); assert.equal(f.providers.length, 0);
});

test('CLI refuses HTTP redirects and never forwards owner or stdin credentials to the redirect target', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let received = 0, redirected = 0, status = 302;
  const sink = http.createServer((req, res) => { redirected++; req.resume(); res.end('{"ok":true}'); });
  await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
  const source = http.createServer((req, res) => {
    received++; req.resume(); res.writeHead(status, { Location: 'http://127.0.0.1:' + sink.address().port + '/?credential=' + PROVIDER_TOKEN });
    res.end(JSON.stringify({ ok: true, accessToken: PROVIDER_TOKEN, authorization: f.runtime.token }));
  });
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    source.closeIdleConnections(); sink.closeIdleConnections();
    await Promise.all([new Promise(resolve => source.close(resolve)), new Promise(resolve => sink.close(resolve))]);
  });
  const env = { OPENBOT_NODE_URL: 'http://127.0.0.1:' + source.address().port };
  assert.equal((await f.run(['status'], { env })).code, 1);
  status = 307;
  const token = await f.run(['token', 'github'], { env, stdin: PROVIDER_TOKEN });
  assert.equal(token.code, 1); assert.equal(token.stdout, '');
  assert(!token.spawnargs.some(arg => arg.includes(PROVIDER_TOKEN)));
  assert.equal(received, 2); assert.equal(redirected, 0);
  assert.equal(f.providers.length, 0); assert.equal(f.requests.length, 0);
});

test('unknown commands, unknown flags and oversized stdin fail without reflecting secret-like input', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  for (const args of [[PROVIDER_TOKEN], ['status', '--unexpected', PROVIDER_TOKEN], ['token', 'github', '--access-token', PROVIDER_TOKEN],
    ['token', PROVIDER_TOKEN], ['status', '--url']]) {
    const result = await f.run(args);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
  }
  const oversized = await f.run(['token', 'github'], { stdin: PROVIDER_TOKEN + 'A'.repeat(8192) });
  assert.equal(oversized.code, 1); assert.equal(oversized.stdout, '');
  assert.equal(f.providers.length, 0); assert.equal(f.requests.length, 0);
  assert.deepEqual(fs.readdirSync(f.cwd), []);
});

test('begin, poll and cancel use the running Node and expose a user code without the internal device code', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const begin = await f.run(['begin', 'github', '--label', 'Owned device flow']);
  assert.equal(begin.code, 0); const flow = JSON.parse(begin.stdout);
  assert.equal(flow.status, 'pending'); assert.equal(flow.userCode, 'ABCD-1234');
  assert.equal(flow.verificationUri, 'https://github.com/login/device');
  const polled = await f.run(['poll', flow.authorizationId]);
  assert.equal(polled.code, 0); assert.equal(JSON.parse(polled.stdout).status, 'pending');
  const canceled = await f.run(['cancel', flow.authorizationId]);
  assert.equal(canceled.code, 0); assert.equal(JSON.parse(canceled.stdout).status, 'canceled');
  assert(f.providers.every(call => ['begin', 'poll'].includes(call.kind)));
  assert.deepEqual(f.runtime.connections.status().connections, []);
});
