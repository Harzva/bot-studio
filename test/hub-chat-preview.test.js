'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { NodeRuntime } = require('../node/runtime');
const { ExternalGateway } = require('../src/external-gateway');
const { ExternalExecutor } = require('../src/external-executor');
const { createHubChatPreview } = require('../src/hub-chat-preview');

const hubSource = process.env.OPENBOT_HUB_SOURCE || path.resolve(__dirname, '../../0.9.3-self-hosted-hub');
assert(fs.existsSync(path.join(hubSource, 'src/hub-store.js')),
  'Real HubStore is required: set OPENBOT_HUB_SOURCE to the reviewed Hub worktree; no fake fallback is allowed.');
const { HubStore } = require(path.join(hubSource, 'src/hub-store.js'));
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) assert.fail('Owned chat fixture timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
const request = (requestId = 'owned-one', patch = {}) => ({ requestId, conversationId: 'main', text: '本机受控文字问题 ' + requestId, ...patch });

async function fixture(fn, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-hub-chat-'));
  const runtime = new NodeRuntime({ home: path.join(home, 'node'), startChannels: false });
  runtime.replaceState({ version: 6, primaryBotId: 'brain', activeId: 'worker', shared: { files: [], skills: [] },
    bots: ['worker', 'brain'].map(id => ({ id, name: id === 'brain' ? 'PRIVATE_PRIMARY_NAME' : 'WorkerBot', harness: 'legacy', model: 'owned-model',
      messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_HISTORY' }], persona: 'PRIVATE_SYSTEM_PROMPT', memory: { profile: 'PRIVATE_MEMORY' }, files: [], skills: [], toolsEnabled: true })) });
  let configured = true;
  runtime.config.effective = () => ({ apiKey: configured ? 'OWNED_API_KEY_NEVER_RETURN' : '',
    model: configured ? 'owned-model' : '', baseUrl: 'http://127.0.0.1:9/v1' });
  const calls = [];
  const executor = { ready() {}, current: bot => ExternalExecutor.prototype.current.call({ runtime }, bot),
    async execute(input) {
      calls.push(input);
      if (options.execute) return options.execute(input, calls);
      return { text: '受控答复：' + input.messages.at(-1).text };
    }, close() {} };
  let gateway = runtime.enableIntegrations({ executor });
  let handle;
  const server = http.createServer((req, res) => {
    handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end('not matched'); } }, error => {
      res.writeHead(500); res.end(error.message);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const store = new HubStore(path.join(home, 'hub'));
  await store.initialize({ issuer: options.secureIssuer ? 'https://127.0.0.1:4818' : base,
    node: { url: 'http://127.0.0.1:9', token: runtime.token, hostId: 'owned-node-host' },
    username: 'owner', password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', bots: ['brain', 'worker'] });
  const login = async (username = 'owner', bots = ['brain', 'worker']) => {
    if (!store.data.users.some(user => user.username === username)) {
      await store.addUser({ username, password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', bots });
    }
    return store.login({ username, password: 'OWNED_PASSWORD_FOR_TESTS_ONLY', name: 'Owned device ' + username, kind: 'native' });
  };
  const owner = await login();
  handle = createHubChatPreview({ store, gateway });
  const call = async (route, { method = 'GET', input, auth = owner, cookie = false, headers = {}, raw } = {}) => {
    const response = await fetch(base + '/api/hub/chat' + route, { method,
      headers: { ...(auth ? (cookie ? { Cookie: (options.secureIssuer ? '__Host-openbot_hub' : 'openbot_hub') + '=' + auth.token }
        : { Authorization: 'Bearer ' + auth.token }) : {}), ...(input !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: raw === undefined ? input === undefined ? undefined : JSON.stringify(input) : raw });
    const body = await response.json();
    const bytes = JSON.stringify(body);
    for (const secret of [runtime.token, 'obi_', 'OWNED_API_KEY_NEVER_RETURN', 'PRIVATE_DESKTOP_HISTORY', 'PRIVATE_SYSTEM_PROMPT', 'PRIVATE_MEMORY']) {
      assert(!bytes.includes(secret), 'Response leaked a protected field: ' + secret.slice(0, 16));
    }
    return { status: response.status, body, headers: response.headers };
  };
  const submit = (value, extra = {}) => call('/requests', { method: 'POST', input: value, ...extra });
  const restart = async () => {
    await gateway.close();
    gateway = new ExternalGateway({ runtime, executor }); runtime.integrations = gateway;
    handle = createHubChatPreview({ store: new HubStore(path.join(home, 'hub')), gateway });
  };
  try { await fn({ home, runtime, store, owner, login, call, submit, calls, executor, configure: value => { configured = value; },
    gateway: () => gateway, restart, base, server }); }
  finally {
    await gateway.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('real Hub authentication, strict Origin and cookie CSRF precede all chat access', async () => {
  await fixture(async f => {
    assert.equal((await f.call('/identity', { auth: null })).status, 401);
    assert.equal((await f.call('/identity', { headers: { Origin: 'https://foreign.example' } })).status, 403);
    assert.equal((await f.call('/identity', { headers: { Origin: '' } })).status, 403);
    assert.equal((await f.submit(request(), { cookie: true })).body.code, 'HUB_CSRF');
    assert.equal((await f.submit(request(), { cookie: true, headers: { Origin: f.store.data.issuer } })).body.code, 'HUB_CSRF');
    assert.equal((await f.submit(request(), { cookie: true, headers: { Origin: f.store.data.issuer, 'X-OpenBot-CSRF': 'wrong' } })).status, 403);
    assert.equal(f.gateway().data.bindings.length, 0);
    const accepted = await f.submit(request(), { cookie: true, headers: { Origin: f.store.data.issuer, 'X-OpenBot-CSRF': f.owner.csrf } });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.request.clientRequestId, 'owned-one');
    assert.equal(accepted.headers.get('access-control-allow-origin'), null);
    await until(() => f.calls.length === 1 && f.gateway().active.size === 0);
  });
});

test('HTTPS issuer accepts only the __Host cookie name and exact configured Origin', async () => {
  await fixture(async f => {
    const wrong = await f.call('/identity', { auth: null, headers: { Cookie: 'openbot_hub=' + f.owner.token } });
    assert.equal(wrong.status, 401);
    assert.equal((await f.call('/identity', { cookie: true })).status, 200);
    assert.equal((await f.submit(request(), { cookie: true, headers: { Origin: f.store.data.issuer, 'X-OpenBot-CSRF': f.owner.csrf } })).status, 200);
    await until(() => f.gateway().active.size === 0);
  }, { secureIssuer: true });
});

test('read-only identity/history never create a binding and unknown caller permissions are rejected', async () => {
  await fixture(async f => {
    const identity = await f.call('/identity');
    assert.equal(identity.body.primaryBotId, 'brain'); assert.equal(identity.body.available, true);
    assert.equal((await f.call('/history?conversationId=main')).body.turns.length, 0);
    assert.equal(f.gateway().data.bindings.length, 0);
    for (const patch of [{ userId: 'someone-else' }, { botId: 'worker' }, { providerId: 'injected' }, { harness: 'pi' },
      { allowTextDelegation: true }, { allowBrowserDelegation: true }, { beforeEnqueue: 'injected' }]) {
      assert.equal((await f.submit(request('invalid', patch))).status, 400);
    }
    assert.equal((await f.submit(request('long', { text: 'x'.repeat(6001) }))).status, 400);
    assert.equal((await f.call('/history?conversationId=main&botId=worker')).status, 400);
    assert.equal((await f.call('/requests', { method: 'POST', raw: '{invalid' })).status, 400);
    assert.equal((await f.call('/requests', { method: 'POST', raw: 'x'.repeat(65537) })).status, 413);
    assert.equal(f.gateway().data.bindings.length, 0); assert.equal(f.calls.length, 0);
  });
});

test('authentication is checked again after a slow body and failed persistence accepts no new execution', async () => {
  await fixture(async f => {
    const raw = JSON.stringify(request());
    let received;
    const started = new Promise(resolve => { received = resolve; });
    f.server.once('request', received);
    const pending = new Promise((resolve, reject) => {
      const upload = http.request(f.base + '/api/hub/chat/requests', { method: 'POST',
        headers: { Authorization: 'Bearer ' + f.owner.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } }, response => {
        let body = ''; response.on('data', chunk => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
      });
      upload.on('error', reject);
      upload.write(raw.slice(0, 8));
      started.then(() => {
        f.store.revoke(f.store.authenticate(f.owner.token), f.owner.deviceId);
        upload.end(raw.slice(8));
      }).catch(reject);
    });
    assert.equal((await pending).status, 401);
    assert.equal(f.gateway().data.jobs.length, 0); assert.equal(f.gateway().data.bindings.length, 0); assert.equal(f.calls.length, 0);
  });
  await fixture(async f => {
    await f.submit(request()); await until(() => f.gateway().active.size === 0);
    f.gateway().persist = () => { throw new Error('OWNED_CHAT_STORAGE_FAILURE'); };
    const failed = await f.submit(request('storage-failure'));
    assert.equal(failed.status, 503); assert.equal(failed.body.code, 'INTEGRATIONS_STORAGE_UNAVAILABLE');
    assert.equal(f.gateway().data.jobs.length, 1); assert.equal(f.calls.length, 1);
  });
});

test('each account owns its binding/history; same-account devices share receipts without sharing credentials', async () => {
  await fixture(async f => {
    const secondDevice = await f.login(), other = await f.login('another');
    const accepted = await f.submit(request());
    await until(() => f.gateway().active.size === 0);
    const id = accepted.body.request.id;
    const same = await f.call('/requests/' + id, { auth: secondDevice });
    assert.equal(same.status, 200); assert.equal(same.body.request.status, 'done');
    assert.equal((await f.call('/requests/' + id, { auth: other })).status, 404);
    assert.equal((await f.call('/requests/' + id + '/cancel', { method: 'POST', input: {}, auth: other })).status, 404);
    assert.equal((await f.call('/history?conversationId=main', { auth: other })).body.turns.length, 0);
    const history = (await f.call('/history?conversationId=main', { auth: secondDevice })).body;
    assert.equal(history.turns.length, 1); assert.equal(history.turns[0].instruction, request().text);
    assert.equal(history.turns[0].clientRequestId, 'owned-one');
    const binding = f.gateway().data.bindings[0];
    assert.equal(binding.channel, 'hub'); assert.deepEqual(binding.allowedUsers, [f.owner.user.id]);
    assert.equal(binding.allowTextDelegation, false); assert.equal(binding.allowBrowserDelegation, false);
    assert.equal(f.calls[0].allowTextDelegation, false); assert.equal(f.calls[0].allowBrowserDelegation, false);
    const duplicated = await f.submit(request(), { auth: secondDevice });
    assert.equal(duplicated.body.duplicate, true); assert.equal(duplicated.body.request.id, id);
    assert.equal(f.calls.length, 1);
  });
});

test('device revocation denies that device while the account task and other device remain intact', async () => {
  await fixture(async f => {
    const otherDevice = await f.login();
    const accepted = await f.submit(request());
    await until(() => f.gateway().active.size === 0);
    f.store.revoke(f.store.authenticate(otherDevice.token), f.owner.deviceId);
    assert.equal((await f.call('/identity')).status, 401);
    assert.equal((await f.call('/requests/' + accepted.body.request.id)).status, 401);
    assert.equal((await f.submit(request('revoked'))).status, 401);
    const permitted = await f.call('/requests/' + accepted.body.request.id, { auth: otherDevice });
    assert.equal(permitted.status, 200); assert.equal(permitted.body.request.status, 'done');
    assert.equal(f.gateway().data.bindings[0].enabled, true);
    assert.equal(f.calls.length, 1);
  });
});

test('current account/device scope hides the primary and gates old request reads and cancellations', async () => {
  await fixture(async f => {
    const accepted = await f.submit(request()); await until(() => f.gateway().active.size === 0);
    f.store.update(data => { data.users.find(user => user.id === f.owner.user.id).bots = ['worker']; });
    for (const route of ['/identity', '/history?conversationId=main', '/requests/' + accepted.body.request.id]) {
      const response = await f.call(route); assert.equal(response.status, 403);
      assert(!JSON.stringify(response.body).includes('PRIVATE_PRIMARY_NAME'));
    }
    assert.equal((await f.call('/requests/' + accepted.body.request.id + '/cancel', { method: 'POST', input: {} })).status, 403);
    assert.equal((await f.submit(request('restricted'))).status, 403);
    assert.equal(f.calls.length, 1);
    f.store.update(data => { data.users.find(user => user.id === f.owner.user.id).bots = ['brain', 'worker'];
      data.devices.find(device => device.id === f.owner.deviceId).bots = ['worker']; });
    assert.equal((await f.call('/identity')).status, 403, 'device grants cannot widen with its account');
  });
});

test('a changed primary cannot use old receipt conflicts to inspect a Bot outside the device grant', async () => {
  await fixture(async f => {
    await f.submit(request()); await until(() => f.gateway().active.size === 0);
    f.runtime.state.primaryBotId = 'worker';
    f.store.update(data => { data.devices.find(device => device.id === f.owner.deviceId).bots = ['worker']; });
    for (const value of [request(), request('owned-one', { text: 'changed body' })]) {
      const response = await f.submit(value);
      assert.equal(response.status, 403); assert.equal(response.body.code, 'HUB_FORBIDDEN');
      assert(!JSON.stringify(response.body).includes('PRIVATE_PRIMARY_NAME'));
    }
    assert.equal(f.calls.length, 1); assert.equal(f.gateway().data.jobs.length, 1);
  });
});

test('request identity conflicts and history survive restart; unavailable models never create new jobs', async () => {
  await fixture(async f => {
    f.configure(false);
    assert.equal((await f.call('/identity')).body.available, false);
    assert.equal((await f.submit(request())).status, 409);
    assert.equal(f.gateway().data.jobs.length, 0); assert.equal(f.calls.length, 0);
    f.configure(true);
    const accepted = await f.submit(request()); await until(() => f.gateway().active.size === 0);
    await f.restart();
    f.configure(false);
    const duplicate = await f.submit(request());
    assert.equal(duplicate.body.duplicate, true); assert.equal(duplicate.body.request.id, accepted.body.request.id);
    assert.equal((await f.submit(request('owned-one', { text: 'changed content' }))).body.code, 'REQUEST_CONFLICT');
    const history = (await f.call('/history?conversationId=main')).body;
    assert.equal(history.turns.length, 1); assert.equal(history.turns[0].status, 'done');
    assert.equal(history.turns[0].clientRequestId, 'owned-one'); assert.equal(f.calls.length, 1);
    assert.equal((await f.submit(request('unavailable-new'))).status, 409);
    assert.equal(f.gateway().data.jobs.length, 1);
  });
});

test('cancellation uses the same durable task and rejects fields in its body', async () => {
  await fixture(async f => {
    const accepted = await f.submit(request()); await until(() => f.calls.length === 1);
    const route = '/requests/' + accepted.body.request.id + '/cancel';
    assert.equal((await f.call(route, { method: 'POST', input: { botId: 'worker' } })).status, 400);
    const canceled = await f.call(route, { method: 'POST', input: {} });
    assert.equal(canceled.body.request.status, 'canceled');
    await until(() => f.gateway().active.size === 0);
    assert.equal(f.calls[0].signal.aborted, true);
    assert.equal((await f.submit(request())).body.duplicate, true); assert.equal(f.calls.length, 1);
  }, { execute: input => new Promise((_resolve, reject) => input.signal.addEventListener('abort',
    () => reject(Object.assign(new Error('owned cancel'), { code: 'ABORTED' })), { once: true })) });
});

test('new submissions have account-wide busy and rate limits while duplicate/conflict never spend extra calls', async () => {
  await fixture(async f => {
    const accepted = [];
    for (let index = 0; index < 3; index++) accepted.push(await f.submit(request('busy-' + index, { conversationId: 'session-' + index })));
    assert(accepted.every(value => value.status === 200));
    const sameAccountDevice = await f.login();
    assert.equal((await f.submit(request('busy-four'), { auth: sameAccountDevice })).body.code, 'HUB_CHAT_BUSY');
    assert.equal((await f.submit(request('busy-0', { conversationId: 'session-0' }))).body.duplicate, true);
    assert.equal((await f.submit(request('busy-0', { conversationId: 'session-0', text: 'conflict' }))).body.code, 'REQUEST_CONFLICT');
    assert.equal(f.gateway().data.jobs.length, 3); assert(f.calls.length <= 2);
    for (const value of accepted) await f.call('/requests/' + value.body.request.id + '/cancel', { method: 'POST', input: {} });
    await until(() => f.gateway().active.size === 0);
  }, { execute: input => new Promise((_resolve, reject) => input.signal.addEventListener('abort',
    () => reject(Object.assign(new Error('owned busy cancel'), { code: 'ABORTED' })), { once: true })) });
  await fixture(async f => {
    for (let index = 0; index < 10; index++) {
      assert.equal((await f.submit(request('rate-' + index))).status, 200);
      await until(() => f.gateway().active.size === 0);
    }
    const otherDevice = await f.login();
    assert.equal((await f.submit(request('rate-eleven'), { auth: otherDevice })).body.code, 'HUB_CHAT_RATE_LIMIT');
    assert.equal((await f.submit(request('rate-0'))).body.duplicate, true);
    assert.equal((await f.submit(request('rate-0', { text: 'changed' }))).body.code, 'REQUEST_CONFLICT');
    assert.equal(f.calls.length, 10); assert.equal(f.gateway().data.jobs.length, 10);
  });
});

test('missing primary never falls back to selected Bot, and saved history is bounded to the current actual Bot', async () => {
  await fixture(async f => {
    f.runtime.state.primaryBotId = 'missing';
    const identity = (await f.call('/identity')).body;
    assert.equal(identity.primaryBotId, null); assert.equal(identity.available, false);
    assert.equal((await f.submit(request())).status, 409); assert.equal(f.calls.length, 0);
    f.runtime.state.primaryBotId = 'brain';
    await f.submit(request()); await until(() => f.gateway().active.size === 0);
    const binding = f.gateway().data.bindings[0];
    for (let index = 0; index < 35; index++) f.gateway().data.jobs.push({ ...f.gateway().data.jobs[0], id: 'history_' + index,
      clientRequestId: 'client_' + index, instruction: 'own ' + index, createdAt: index, updatedAt: index });
    f.gateway().data.jobs.push({ ...f.gateway().data.jobs[0], id: 'another-account', userId: 'other-user', instruction: 'PRIVATE_OTHER_ACCOUNT' });
    const history = (await f.call('/history?conversationId=main')).body;
    assert.equal(history.turns.length, 30); assert(!JSON.stringify(history).includes('PRIVATE_OTHER_ACCOUNT'));
    f.runtime.state.primaryBotId = 'worker';
    assert.equal((await f.call('/history?conversationId=main')).body.turns.length, 0);
    assert.throws(() => f.gateway().conversation(binding, { userId: 'other-user', conversationId: 'main' }), { code: 'USER_NOT_ALLOWED' });
  });
});
