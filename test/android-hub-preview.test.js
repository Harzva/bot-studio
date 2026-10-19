'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { startPreview, argsOf } = require('../scripts/android-hub-preview');

test('Android preview requires explicit isolated home/source and rejects unknown or duplicate flags', async () => {
  await assert.rejects(startPreview(), /Explicit --home and --hub-source/);
  assert.throws(() => argsOf(['--home']), /Use --home/);
  assert.throws(() => argsOf(['--host', '0.0.0.0']), /Use --home/);
  assert.throws(() => argsOf(['--home', 'one', '--home', 'two']), /Duplicate/);
  assert.throws(() => argsOf(['--with-model', '--with-model']), /Duplicate/);
  assert.throws(() => argsOf(['--with-model', 'false']), /Use --home/);
  assert.deepEqual(argsOf(['--home', 'one', '--hub-source', 'two']), { home: 'one', 'hub-source': 'two' });
  assert.deepEqual(argsOf(['--home', 'one', '--hub-source', 'two', '--with-model']), { home: 'one', 'hub-source': 'two', 'with-model': true });
});

const source = process.env.OPENBOT_HUB_SOURCE;
const browser = process.env.OPENBOT_TEST_BROWSER_EXECUTABLE || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('real local Hub preview pairs, filters, revokes and restarts without replacing identities', {
  timeout: 15000,
  skip: !source || !fs.existsSync(browser) ? 'Requires explicit OPENBOT_HUB_SOURCE development worktree and local browser executable.' : false
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obhp-'));
  const nodePort = await freePort();
  let hubPort;
  do { hubPort = await freePort(); } while (hubPort === nodePort);
  const options = { home, hubSource: source, browser, nodePort, hubPort };
  let preview;
  t.after(async () => { await preview?.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const unrelated = fs.mkdtempSync(path.join(os.tmpdir(), 'obhp-other-'));
  try {
    fs.writeFileSync(path.join(unrelated, 'keep.txt'), 'keep');
    await assert.rejects(startPreview({ ...options, home: unrelated }), /refusing unrelated data/);
    assert.deepEqual(fs.readdirSync(unrelated), ['keep.txt']);
  } finally { fs.rmSync(unrelated, { recursive: true, force: true }); }
  preview = await startPreview(options);
  const first = preview.receipt;
  const ownerBytes = fs.readFileSync(first.credentialFile);
  const owner = JSON.parse(ownerBytes);
  const nodeToken = JSON.parse(fs.readFileSync(path.join(home, 'node/node.json'), 'utf8')).token;
  for (const file of ['preview.json', 'owner.json', 'receipt.json', 'node/node.json', 'node/bots.json', 'hub/hub.json'])
    assert.equal(fs.statSync(path.join(home, file)).mode & 0o777, 0o600, file);
  for (const dir of ['', 'node', 'hub']) assert.equal(fs.statSync(path.join(home, dir)).mode & 0o777, 0o700);
  assert.equal(first.existingAppShared, false);
  assert.equal(first.modelCallsEnabled, false);
  assert.equal(first.primaryBotId, 'android_brain');
  assert(!JSON.stringify(first).includes(owner.password));
  assert(!JSON.stringify(first).includes(nodeToken));
  await assert.rejects(startPreview(options), /Node home lock/);
  assert.deepEqual(fs.readFileSync(first.credentialFile), ownerBytes);
  async function call(route, { body, token, cookie } = {}) {
    const response = await fetch(first.hubUrl + route, { method: body === undefined ? 'GET' : 'POST', headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: first.hubUrl }),
      ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(cookie ? { Cookie: cookie } : {})
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  }
  assert.equal((await call('/api/hub/info')).data.hubId, first.hubId);
  const mobile = await fetch(first.hubUrl + '/');
  assert.equal(mobile.status, 200);
  assert.match(mobile.headers.get('content-type'), /text\/html/);
  assert.match(await mobile.text(), /mobile\.js/);
  for (const asset of ['/mobile.css', '/mobile.js']) {
    const response = await fetch(first.hubUrl + asset);
    assert.equal(response.status, 200, asset);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert(!response.headers.get('access-control-allow-origin'));
  }
  const account = await fetch(first.hubUrl + '/account');
  assert.equal(account.status, 200);
  assert.match(await account.text(), /hub\.js/);
  assert.equal((await fetch(first.hubUrl + '/hub.js')).status, 200);
  assert.equal((await call('/api/hub/bots')).status, 401);
  const login = await call('/api/hub/login', { body: { username: owner.username, password: owner.password, name: 'Fixture Mac owner', kind: 'native' } });
  assert.equal(login.status, 200);
  const ownerToken = login.data.token;
  const chatIdentity = await call('/api/hub/chat/identity', { token: ownerToken });
  assert.equal(chatIdentity.status, 200);
  assert.equal(chatIdentity.data.available, false);
  const unavailable = await call('/api/hub/chat/requests', { token: ownerToken,
    body: { requestId: 'unconfigured-no-call', conversationId: 'main', text: 'This must not invoke a model.' } });
  assert([409, 503].includes(unavailable.status));
  const history = await call('/api/hub/chat/history?conversationId=main', { token: ownerToken });
  assert.equal(history.status, 200);
  assert.deepEqual(history.data.turns, [], 'missing model must not create a fake chat turn');
  const directory = await call('/api/hub/bots', { token: ownerToken });
  assert.equal(directory.data.host.id, first.hostId);
  assert.deepEqual(directory.data.bots.map(bot => bot.id), ['android_brain', 'android_worker']);
  assert(directory.data.bots.every(bot => !bot.toolsEnabled && !bot.available));
  const description = await call('/nodes/default/api/v1/execution/describe', { token: ownerToken });
  assert.equal(description.data.primaryBotId, undefined, 'legacy Hub has no principal-aware global role projection');
  assert.equal(description.data.primaryBot, undefined);
  assert.equal(description.data.primaryStatus, undefined);
  assert.equal(description.data.bots.find(bot => bot.id === 'android_brain').isPrimary, true);
  const pair = await call('/api/hub/pairing/start', { body: { name: 'Fixture phone', kind: 'browser' } });
  assert.equal(pair.status, 200);
  const approved = await call('/api/hub/pairing/confirm', { token: ownerToken,
    body: { userCode: pair.data.userCode, approve: true, bots: ['android_brain'] } });
  assert.equal(approved.status, 200);
  const paired = await call('/api/hub/pairing/token', { body: { deviceCode: pair.data.deviceCode } });
  assert.equal(paired.status, 200);
  assert.equal(paired.data.token, undefined, 'browser credentials must remain HttpOnly');
  assert.match(paired.cookie, /HttpOnly/);
  const cookie = paired.cookie.split(';')[0];
  const phoneBots = await call('/api/hub/bots', { cookie });
  assert.equal(phoneBots.data.host.id, first.hostId);
  assert.deepEqual(phoneBots.data.bots.map(bot => bot.id), ['android_brain']);
  assert.equal((await call('/api/hub/devices/' + paired.data.deviceId + '/revoke', { token: ownerToken, body: {} })).status, 200);
  assert.equal((await call('/api/hub/bots', { cookie })).status, 401);
  const workerPair = await call('/api/hub/pairing/start', { body: { name: 'Worker-only fixture phone', kind: 'browser' } });
  assert.equal((await call('/api/hub/pairing/confirm', { token: ownerToken,
    body: { userCode: workerPair.data.userCode, approve: true, bots: ['android_worker'] } })).status, 200);
  const worker = await call('/api/hub/pairing/token', { body: { deviceCode: workerPair.data.deviceCode } });
  const workerDescription = await call('/nodes/default/api/v1/execution/describe', { cookie: worker.cookie.split(';')[0] });
  assert.equal(workerDescription.status, 200);
  assert.equal(workerDescription.data.host.id, first.hostId);
  assert.deepEqual(workerDescription.data.bots.map(bot => bot.id), ['android_worker']);
  assert.equal(workerDescription.data.bots[0].isPrimary, false);
  assert(!JSON.stringify(workerDescription.data).includes('android_brain'));
  assert(!JSON.stringify(workerDescription.data).includes('HarvisBrain'));
  for (const key of ['primaryBotId', 'primaryBot', 'primaryStatus']) assert.equal(workerDescription.data[key], undefined);
  const closing = preview.close();
  assert.strictEqual(preview.close(), closing);
  await closing;
  assert.equal(JSON.parse(fs.readFileSync(first.receiptFile, 'utf8')).status, 'stopped');
  assert(!fs.existsSync(path.join(home, 'hub/hub-instance.sock')));
  assert(!fs.existsSync(path.join(home, 'node/.node-instance.lock')));
  preview = await startPreview(options);
  assert.equal(preview.receipt.hostId, first.hostId);
  assert.equal(preview.receipt.hubId, first.hubId);
  assert.deepEqual(fs.readFileSync(first.credentialFile), ownerBytes);
  await preview.close();
  const socket = path.join(home, 'hub/hub-instance.sock');
  fs.writeFileSync(socket, 'do not steal');
  await assert.rejects(startPreview(options), /Hub socket already exists/);
  assert.equal(fs.readFileSync(socket, 'utf8'), 'do not steal');
  fs.unlinkSync(socket);
});

test('model opt-in requires a private explicit named profile and never borrows ambient credentials', {
  timeout: 10000,
  skip: !source || !fs.existsSync(browser) ? 'Requires explicit OPENBOT_HUB_SOURCE development worktree and local browser executable.' : false
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obhp-model-'));
  const nodePort = await freePort();
  let hubPort;
  do { hubPort = await freePort(); } while (hubPort === nodePort);
  const options = { home, hubSource: source, browser, nodePort, hubPort };
  let preview;
  const savedEnvironment = process.env.OPENBOT_API_KEY;
  try {
    preview = await startPreview(options);
    const first = preview.receipt;
    await preview.close();
    process.env.OPENBOT_API_KEY = 'owned-ambient-key-must-not-be-used';
    await assert.rejects(startPreview({ ...options, withModel: true }), /selected named profile/);
    const file = path.join(home, 'node/config.json');
    const config = { activeProfileId: 'android_preview', profiles: [{ id: 'android_preview', name: 'Owned local profile',
      baseUrl: 'http://127.0.0.1:9/v1', model: 'owned-local-model', apiKey: '' }] };
    fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    await assert.rejects(startPreview({ ...options, withModel: true }), /ambient credentials are not accepted/);
    config.profiles[0].apiKey = 'owned-profile-key-never-sent';
    fs.writeFileSync(file, JSON.stringify(config));
    fs.chmodSync(file, 0o644);
    await assert.rejects(startPreview({ ...options, withModel: true }), /Cannot safely read preview metadata/);
    fs.chmodSync(file, 0o600);
    const bytes = fs.readFileSync(file);
    preview = await startPreview({ ...options, withModel: true });
    assert.equal(preview.receipt.modelCallsEnabled, true);
    assert.equal(preview.receipt.hostId, first.hostId);
    assert.equal(preview.receipt.hubId, first.hubId);
    assert.deepEqual(fs.readFileSync(file), bytes, 'startup must not rewrite model configuration');
    assert(!JSON.stringify(preview.receipt).includes('owned-profile-key'));
    const owner = JSON.parse(fs.readFileSync(first.credentialFile, 'utf8'));
    const response = await fetch(first.hubUrl + '/api/hub/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: first.hubUrl },
      body: JSON.stringify({ username: owner.username, password: owner.password, name: 'Owned config check', kind: 'native' }) });
    const login = await response.json();
    const identity = await fetch(first.hubUrl + '/api/hub/chat/identity', { headers: { Authorization: 'Bearer ' + login.token } });
    assert.equal(identity.status, 200);
    assert.equal((await identity.json()).available, true, 'identity checks configuration without invoking a model');
    const bots = JSON.parse(fs.readFileSync(path.join(home, 'node/bots.json'), 'utf8')).bots;
    assert(bots.every(bot => bot.toolsEnabled === false && !bot.agent && !bot.model && bot.harness === 'legacy'));
    await preview.close();
    preview = await startPreview(options);
    assert.equal(preview.receipt.modelCallsEnabled, false, 'an existing key does not imply model opt-in');
    assert.deepEqual(fs.readFileSync(file), bytes);
  } finally {
    if (savedEnvironment === undefined) delete process.env.OPENBOT_API_KEY;
    else process.env.OPENBOT_API_KEY = savedEnvironment;
    await preview?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('preview retains both writers until a late Hub login finishes its persistence', {
  timeout: 10000,
  skip: !source || !fs.existsSync(browser) ? 'Requires explicit OPENBOT_HUB_SOURCE development worktree and local browser executable.' : false
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obhp-drain-'));
  const nodePort = await freePort();
  let hubPort;
  do { hubPort = await freePort(); } while (hubPort === nodePort);
  const options = { home, hubSource: source, browser, nodePort, hubPort };
  const { HubStore } = require(path.join(path.resolve(source), 'src/hub-store.js'));
  const original = HubStore.prototype.login;
  let enter, release, preview, request, closing;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  try {
    preview = await startPreview(options);
    const owner = JSON.parse(fs.readFileSync(preview.receipt.credentialFile, 'utf8'));
    HubStore.prototype.login = async function (input) { enter(); await held; return original.call(this, input); };
    request = fetch(preview.receipt.hubUrl + '/api/hub/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: preview.receipt.hubUrl },
      body: JSON.stringify({ username: owner.username, password: owner.password, name: 'Held Mac login', kind: 'native' })
    }).then(response => response.text(), () => 'socket closed during shutdown');
    await entered;
    closing = preview.close();
    let settled = false;
    closing.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert(fs.existsSync(path.join(home, 'node/.node-instance.lock')));
    assert(fs.existsSync(path.join(home, 'hub/hub-instance.sock')));
    await assert.rejects(startPreview(options), /Node home lock/);
    release();
    await closing;
    await request;
    const file = path.join(home, 'hub/hub.json');
    const saved = fs.readFileSync(file, 'utf8');
    assert.equal(JSON.parse(saved).devices.length, 1, 'close must include late Hub login writes');
    assert(!fs.existsSync(path.join(home, 'node/.node-instance.lock')));
    assert(!fs.existsSync(path.join(home, 'hub/hub-instance.sock')));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
  } finally {
    release();
    HubStore.prototype.login = original;
    await request;
    await (closing || preview?.close());
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shutdown drains an incomplete chat upload without creating a late task', {
  timeout: 6000,
  skip: !source || !fs.existsSync(browser) ? 'Requires explicit OPENBOT_HUB_SOURCE development worktree and local browser executable.' : false
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obhp-body-'));
  const nodePort = await freePort();
  let hubPort;
  do { hubPort = await freePort(); } while (hubPort === nodePort);
  let preview, upload;
  try {
    preview = await startPreview({ home, hubSource: source, browser, nodePort, hubPort });
    const owner = JSON.parse(fs.readFileSync(preview.receipt.credentialFile, 'utf8'));
    const response = await fetch(preview.receipt.hubUrl + '/api/hub/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: preview.receipt.hubUrl },
      body: JSON.stringify({ username: owner.username, password: owner.password, name: 'Owned body check', kind: 'native' }) });
    const login = await response.json();
    upload = http.request({ hostname: '127.0.0.1', port: hubPort, path: '/api/hub/chat/requests', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': 1000,
        Origin: preview.receipt.hubUrl, Authorization: 'Bearer ' + login.token } });
    upload.on('error', () => {});
    upload.write('{"requestId":"incomplete-close","conversationId":"main","text":"');
    await new Promise(resolve => setTimeout(resolve, 20));
    await preview.close();
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'node/external/gateway.json'), 'utf8'));
    assert.deepEqual(saved.jobs, []);
    assert.deepEqual(saved.requests, {});
    assert(!fs.existsSync(path.join(home, 'hub/hub-instance.sock')));
    assert(!fs.existsSync(path.join(home, 'node/.node-instance.lock')));
  } finally {
    upload?.destroy();
    await preview?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
