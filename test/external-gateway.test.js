'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ExternalGateway } = require('../src/external-gateway');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check, label = 'gateway fixture') {
  const end = Date.now() + 2500;
  while (Date.now() < end) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Timed out: ' + label);
}
const seed = () => ({ version: 6, primaryBotId: 'brain', activeId: 'writer', shared: { files: [], skills: [] },
  bots: ['brain', 'writer', 'research'].map(id => ({ id, name: id + 'Bot', model: id + '-model', providerId: id,
    harness: 'legacy', messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_HISTORY_' + id }],
    summary: { text: 'PRIVATE_DESKTOP_SUMMARY_' + id, upTo: 1 }, memory: { profile: 'PRIVATE_DESKTOP_MEMORY' },
    persona: id, files: [], skills: [], toolsEnabled: id === 'brain' })) });
const input = (requestId = 'one', patch = {}) => ({ requestId, conversationId: 'chat-one', userId: 'alice', text: '请处理这件事 ' + requestId, ...patch });

async function fixture(fn, execute, expectedCloseError) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-owned-gateway-'));
  const runtime = new NodeRuntime({ home, startChannels: false, device: 'owned-gateway-test' });
  assert.equal(runtime.replaceState(seed()).ok, true);
  const calls = [];
  const executor = { execute: async options => {
    calls.push({ ...options, messages: structuredClone(options.messages) });
    return execute ? execute(options, calls) : { text: '真实夹具结果：' + options.botId };
  }, close() {} };
  const gateway = runtime.enableIntegrations({ executor });
  const node = createNodeServer({ runtime, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  const url = 'http://127.0.0.1:' + bound.port;
  const call = async (method, route, body, token = runtime.token) => {
    const response = await fetch(url + route, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const create = (id = 'codex', patch = {}) => gateway.createBinding({ id, channel: 'mcp', allowedUsers: ['alice', 'bob'], ...patch });
  const submit = (binding, value) => call('POST', '/api/v1/integrations/requests', value, binding.token);
  const read = (binding, id) => call('GET', '/api/v1/integrations/requests/' + id, undefined, binding.token);
  try { await fn({ home, runtime, gateway, node, url, calls, call, create, submit, read }); }
  finally {
    if (expectedCloseError) await assert.rejects(node.close(), expectedCloseError);
    else await node.close();
    try { await until(() => gateway.active.size === 0, 'owned gateway shutdown'); }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
}

test('default external target is primary, never active; fixed bindings survive primary changes', async () => {
  await fixture(async f => {
    const main = f.create();
    assert.equal(f.runtime.state.activeId, 'writer');
    assert.deepEqual(main.integration.target, { mode: 'primary' });
    const identity = await f.call('GET', '/api/v1/integrations/identity', undefined, main.token);
    assert.equal(identity.body.bot.id, 'brain');
    assert.equal(identity.body.integration.tokenHash, undefined);
    const first = await f.submit(main, input());
    assert.equal(first.status, 200); assert.equal(first.body.request.botId, 'brain');
    await until(() => f.calls.length === 1);
    f.runtime.state.primaryBotId = 'research';
    f.gateway.sync();
    const changed = await f.submit(main, input('two'));
    assert.equal(changed.body.request.botId, 'research');
    const fixed = f.create('fixed', { botId: 'writer' });
    assert.deepEqual(fixed.integration.target, { mode: 'fixed', botId: 'writer' });
    const pinned = await f.submit(fixed, input('three'));
    assert.equal(pinned.body.request.botId, 'writer');
    await until(() => f.calls.length === 3);
    f.runtime.state.primaryBotId = 'missing';
    const missing = await f.submit(main, input('four'));
    assert.equal(missing.status, 409); assert.equal(missing.body.code, 'BOT_NOT_FOUND');
    assert.equal(f.calls.length, 3, 'missing primary must not fall back to active or first Bot');
  });
});

test('receipts deduplicate and reject conflicting content without executing twice', async () => {
  await fixture(async f => {
    const binding = f.create();
    const first = await f.submit(binding, input());
    await until(() => f.calls.length === 1 && f.gateway.active.size === 0);
    const repeated = await f.submit(binding, input());
    assert.equal(repeated.body.duplicate, true);
    assert.equal(repeated.body.request.id, first.body.request.id);
    for (const patch of [{ text: '同一个标识却更换内容' }, { conversationId: 'different-chat' }]) {
      const conflict = await f.submit(binding, input('one', patch));
      assert.equal(conflict.status, 409); assert.equal(conflict.body.code, 'REQUEST_CONFLICT');
    }
    assert.equal(f.calls.length, 1);
    const otherUser = await f.submit(binding, input('one', { userId: 'bob' }));
    assert.equal(otherUser.body.duplicate, false);
    await until(() => f.calls.length === 2);
    const stored = fs.readFileSync(f.gateway.file, 'utf8');
    assert(!stored.includes(binding.token));
    assert.equal(fs.statSync(f.gateway.file).mode & 0o777, 0o600);
  });
});

test('browser delegation is separately granted by administrators and cannot be injected by callers', async () => {
  await fixture(async f => {
    const defaults = f.create();
    assert.equal(defaults.integration.allowBrowserDelegation, false);
    assert.throws(() => f.create('invalid-browser', { allowBrowserDelegation: 'yes' }), { code: 'INVALID_INTEGRATION_REQUEST' });
    const browser = f.create('browser', { allowBrowserDelegation: true });
    assert.equal(browser.integration.allowTextDelegation, false);
    assert.equal(browser.integration.allowBrowserDelegation, true);
    assert.equal((await f.submit(defaults, input('injected-browser', { allowBrowserDelegation: true }))).status, 400);
    await f.submit(defaults, input('default'));
    await f.submit(browser, input('granted'));
    await until(() => f.calls.length === 2);
    assert.equal(f.calls[0].allowBrowserDelegation, false);
    assert.equal(f.calls[1].allowBrowserDelegation, true);
  });
});

test('execution guard rechecks live route and delegation policy before accepting a late result', async () => {
  let release;
  await fixture(async f => {
    const binding = f.create('guarded', { allowBrowserDelegation: true });
    const response = await f.submit(binding, input('guarded'));
    await until(() => f.calls.length === 1);
    const options = f.calls[0];
    assert.equal(options.guard(), true);
    f.gateway.data.bindings.find(item => item.id === binding.integration.id).allowBrowserDelegation = false;
    assert.throws(() => options.guard(), { code: 'DELEGATION_REVOKED' });
    release({ text: 'MUST_NOT_PUBLISH_AFTER_POLICY_REVOCATION' });
    await until(() => f.gateway.active.size === 0);
    const state = await f.read(binding, response.body.request.id);
    assert.equal(state.body.request.status, 'failed');
    assert.equal(state.body.request.error.code, 'DELEGATION_REVOKED');
    assert.equal(state.body.request.text, '');
    assert.equal(Object.keys(f.gateway.data.sessions).length, 0);
  }, () => new Promise(resolve => { release = resolve; }));
});

test('guard detects a route change even without an explicit sync, and approval progress stays simple', async () => {
  let release;
  await fixture(async f => {
    const binding = f.create();
    const response = await f.submit(binding, input('route-guard'));
    await until(() => f.calls.length === 1);
    const options = f.calls[0];
    options.onProgress({ phase: 'waiting-approval', privateToolArgs: 'NOT_DISPLAYED' });
    assert.equal((await f.read(binding, response.body.request.id)).body.request.progress, '等待批准');
    options.onProgress({ phase: 'waiting-control' });
    assert.equal((await f.read(binding, response.body.request.id)).body.request.progress, '等待连接或结束接管');
    f.runtime.state.primaryBotId = 'research';
    assert.throws(() => options.guard(), { code: 'BOT_ROUTE_CHANGED' });
    release({ text: 'WRONG_ROUTE_RESULT' });
    await until(() => f.gateway.active.size === 0);
    const state = await f.read(binding, response.body.request.id);
    assert.equal(state.body.request.status, 'failed');
    assert.equal(state.body.request.error.code, 'BOT_ROUTE_CHANGED');
    assert.equal(state.body.request.text, '');
  }, () => new Promise(resolve => { release = resolve; }));
});

test('restart marks crash snapshots interrupted and never replays an accepted message', async () => {
  let release;
  await fixture(async f => {
    const binding = f.create();
    const original = await f.submit(binding, input());
    await until(() => f.calls.length === 1);
    await f.submit(binding, input('queued'));
    const crashSnapshot = fs.readFileSync(f.gateway.file);
    const coldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-owned-gateway-cold-'));
    const coldRuntime = { home: coldHome, state: seed() };
    fs.mkdirSync(path.join(coldHome, 'external'));
    fs.writeFileSync(path.join(coldHome, 'external/gateway.json'), crashSnapshot, { mode: 0o600 });
    let replay = 0;
    const cold = new ExternalGateway({ runtime: coldRuntime, executor: { execute: () => { replay++; }, close() {} } });
    try {
      cold.pump(); await tick();
      const auth = cold.authenticate(binding.token);
      const recovered = cold.submit(auth, input());
      assert.equal(recovered.duplicate, true);
      assert.equal(recovered.request.id, original.body.request.id);
      assert.equal(recovered.request.status, 'interrupted');
      assert(cold.data.jobs.every(job => job.status === 'interrupted'));
      assert.equal(replay, 0);
    } finally { await cold.close(); fs.rmSync(coldHome, { recursive: true, force: true }); }
    release({ text: '崩溃前原夹具结束' });
    await until(() => f.gateway.active.size === 0);
  }, (_options, calls) => calls.length === 1 ? new Promise(resolve => { release = resolve; }) : { text: '原夹具中的排队任务结束' });
});

test('dedicated integration credentials cannot administer Node or change identities and targets', async () => {
  await fixture(async f => {
    const binding = f.create();
    const denied = await f.submit(binding, input('outsider', { userId: 'mallory' }));
    assert.equal(denied.status, 403); assert.equal(denied.body.code, 'USER_NOT_ALLOWED');
    for (const [method, route, body] of [
      ['GET', '/api/v1/health'], ['GET', '/api/v1/bots'], ['GET', '/api/v1/integrations/bindings'],
      ['POST', '/api/v1/integrations/bindings', { id: 'evil', channel: 'mcp', allowedUsers: ['mallory'] }],
      ['GET', '/api/v1/execution/tasks']
    ]) {
      const response = await f.call(method, route, body, binding.token);
      assert.equal(response.status, 401, method + ' ' + route);
    }
    assert.equal((await f.call('GET', '/api/v1/integrations/identity', undefined, null)).status, 401);
    assert.equal((await f.call('GET', '/api/v1/integrations/identity', undefined, f.runtime.token)).status, 401);
    const injected = await f.submit(binding, { ...input('inject'), botId: 'writer' });
    assert.equal(injected.status, 400); assert.equal(injected.body.code, 'INVALID_INTEGRATION_REQUEST');
    assert.equal(f.calls.length, 0);
  });
});

test('other bindings cannot query or cancel a task; revocation cancels running and queued work', async () => {
  const releases = [];
  await fixture(async f => {
    const own = f.create(), other = f.create('claude');
    const accepted = await f.submit(own, input());
    const queued = await f.submit(own, input('queued'));
    const id = accepted.body.request.id;
    await until(() => f.calls.length === 1);
    assert.equal((await f.read(other, id)).status, 404);
    assert.equal((await f.call('POST', '/api/v1/integrations/requests/' + id + '/cancel', {}, other.token)).status, 404);
    const revoked = await f.call('POST', '/api/v1/integrations/bindings/codex/revoke', {});
    assert.equal(revoked.status, 200);
    assert.equal(f.calls[0].signal.aborted, true);
    assert.equal(f.gateway.data.jobs.find(job => job.id === id).status, 'canceled');
    assert.equal(f.gateway.data.jobs.find(job => job.id === queued.body.request.id).status, 'canceled');
    assert.equal((await f.read(own, id)).status, 401);
    releases.forEach(resolve => resolve({ text: '撤销后到达的内容不能交付' }));
    await until(() => f.gateway.active.size === 0);
    assert.equal(f.gateway.data.jobs.find(job => job.id === id).text, '');
    assert.equal(f.calls.length, 1);
  }, () => new Promise(resolve => { releases.push(resolve); }));
});

test('conversation history is scoped by binding, actor, conversation and actual Bot', async () => {
  await fixture(async f => {
    const binding = f.create();
    const submitDone = async (entry, value) => {
      const response = await f.submit(entry, value);
      await until(() => f.gateway.data.jobs.find(job => job.id === response.body.request.id)?.status === 'done');
      return f.calls.at(-1);
    };
    await submitDone(binding, input('a', { text: 'ALICE_PRIVATE_CHAT_ONE' }));
    const same = await submitDone(binding, input('b', { text: '续接前一条' }));
    assert(same.messages.some(message => message.text === 'ALICE_PRIVATE_CHAT_ONE'));
    const bob = await submitDone(binding, input('c', { userId: 'bob', text: 'BOB_CHAT' }));
    assert(!JSON.stringify(bob.messages).includes('ALICE_PRIVATE'));
    const different = await submitDone(binding, input('d', { conversationId: 'chat-two' }));
    assert(!JSON.stringify(different.messages).includes('ALICE_PRIVATE'));
    const alternate = f.create('feishu', { channel: 'feishu' });
    const otherBinding = await submitDone(alternate, input('e'));
    assert(!JSON.stringify(otherBinding.messages).includes('ALICE_PRIVATE'));
    f.runtime.state.primaryBotId = 'writer';
    const differentBot = await submitDone(binding, input('f'));
    assert(!JSON.stringify(differentBot.messages).includes('ALICE_PRIVATE'));
    assert(f.calls.every(call => !JSON.stringify(call.messages).includes('PRIVATE_DESKTOP_')));
  });
});

test('same-conversation messages serialize while unrelated conversations can execute concurrently', async () => {
  const pending = [];
  await fixture(async f => {
    const binding = f.create();
    await f.submit(binding, input('first'));
    await f.submit(binding, input('second'));
    await f.submit(binding, input('parallel', { conversationId: 'another-chat' }));
    await until(() => f.calls.length === 2);
    assert.equal(f.calls[0].messages.at(-1).text, input('first').text);
    assert.equal(f.calls[1].messages.at(-1).text, input('parallel').text);
    pending[0]({ text: 'FIRST_DELIVERED' });
    await until(() => f.calls.length === 3);
    assert(f.calls[2].messages.some(message => message.text === 'FIRST_DELIVERED'));
    pending[1]({ text: 'PARALLEL_DELIVERED' }); pending[2]({ text: 'SECOND_DELIVERED' });
    await until(() => f.gateway.active.size === 0);
  }, () => new Promise(resolve => { pending.push(resolve); }));
});

test('cancel is durable and ignores late output from a non-cooperative executor', async () => {
  let release;
  await fixture(async f => {
    const binding = f.create();
    const response = await f.submit(binding, input('late', { text: 'CANCELED_PROMPT' }));
    await until(() => f.calls.length === 1);
    const canceled = await f.call('POST', '/api/v1/integrations/requests/' + response.body.request.id + '/cancel', {}, binding.token);
    assert.equal(canceled.body.request.status, 'canceled');
    assert.equal(f.calls[0].signal.aborted, true);
    release({ text: 'LATE_SECRET_OUTPUT' });
    await until(() => f.gateway.active.size === 0);
    const state = await f.read(binding, response.body.request.id);
    assert.equal(state.body.request.status, 'canceled'); assert.equal(state.body.request.text, '');
    assert.equal(Object.keys(f.gateway.data.sessions).length, 0);
    assert(!fs.readFileSync(f.gateway.file, 'utf8').includes('LATE_SECRET_OUTPUT'));
  }, () => new Promise(resolve => { release = resolve; }));
});

test('failed persistence rolls back receipt acceptance and starts no executor', async () => {
  await fixture(async f => {
    const binding = f.create(), original = f.gateway.persist.bind(f.gateway);
    f.gateway.persist = () => { throw new Error('OWNED_DISK_FAILURE_SECRET'); };
    const rejected = await f.submit(binding, input());
    assert.equal(rejected.status, 503);
    assert.equal(rejected.body.code, 'INTEGRATIONS_STORAGE_UNAVAILABLE');
    assert(!JSON.stringify(rejected).includes('OWNED_DISK_FAILURE_SECRET'));
    await tick(); assert.equal(f.calls.length, 0); assert.equal(f.gateway.data.jobs.length, 0);
    f.gateway.persist = original;
    const stillClosed = await f.submit(binding, input());
    assert.equal(stillClosed.status, 503, 'restoring writes alone must not silently resume uncertain state');
    assert.equal(f.calls.length, 0);
  });
});

test('a queued job cannot reach execution if its running-state commit fails', async () => {
  await fixture(async f => {
    const binding = f.create(), auth = f.gateway.authenticate(binding.token);
    const accepted = f.gateway.submit(auth, input());
    f.gateway.persist = () => { throw new Error('OWNED_RUNNING_STATE_FAILURE'); };
    await until(() => f.gateway.warning);
    assert.equal(f.calls.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(f.gateway.file)).jobs[0].status, 'queued');
    assert.equal(f.gateway.data.jobs.find(job => job.id === accepted.request.id).status, 'queued');
  });
});

for (const operation of ['cancel', 'revoke']) {
  test(operation + ' persistence failure fails closed and aborts every active external turn', async () => {
    await fixture(async f => {
      const binding = f.create();
      const first = await f.submit(binding, input('first-active'));
      await f.submit(binding, input('second-active', { conversationId: 'second-active-chat' }));
      await until(() => f.calls.length === 2);
      f.gateway.persist = () => { throw new Error('OWNED_CANCEL_REVOKE_STORAGE_FAILURE'); };
      const route = operation === 'cancel'
        ? '/api/v1/integrations/requests/' + first.body.request.id + '/cancel'
        : '/api/v1/integrations/bindings/codex/revoke';
      const response = await f.call('POST', route, {}, operation === 'cancel' ? binding.token : f.runtime.token);
      assert.equal(response.status, 503);
      assert.equal(response.body.code, 'INTEGRATIONS_STORAGE_UNAVAILABLE');
      assert(f.gateway.warning);
      assert(f.calls.every(call => call.signal.aborted));
      await until(() => f.gateway.active.size === 0);
      assert.equal(f.gateway.data.bindings[0].enabled, true, 'an uncommitted revocation must not pretend to be saved');
      assert.equal((await f.submit(binding, input('never-resume'))).status, 503);
      assert.equal(f.calls.length, 2);
    }, options => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('owned aborted execution'), { code: 'ABORTED' })), { once: true });
    }));
  });
}

test('shutdown still closes the executor and aborts running turns when its final state commit fails', async () => {
  await fixture(async f => {
    const binding = f.create();
    await f.submit(binding, input());
    await until(() => f.calls.length === 1);
    let closed = 0;
    f.gateway.executor.close = () => { closed++; };
    f.gateway.persist = () => { throw new Error('OWNED_SHUTDOWN_STORAGE_FAILURE'); };
    await assert.rejects(f.gateway.close(), error => error.code === 'INTEGRATIONS_STORAGE_UNAVAILABLE');
    assert.equal(f.gateway.closed, true);
    assert.equal(closed, 1);
    assert.equal(f.calls[0].signal.aborted, true);
    await until(() => f.gateway.active.size === 0);
    await assert.rejects(f.gateway.close(), { code: 'INTEGRATIONS_STORAGE_UNAVAILABLE' });
    assert.equal(closed, 1, 'repeat shutdown must remain idempotent');
  }, options => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('owned shutdown'), { code: 'ABORTED' })), { once: true });
  }), { code: 'INTEGRATIONS_STORAGE_UNAVAILABLE' });
});
