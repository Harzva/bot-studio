'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNodeServer } = require('../node/server');
const { createToolPolicy, getTool } = require('../src/tools');
const { createDshHost } = require('../src/dsh-host');
const { ExternalExecutor } = require('../src/external-executor');
const { Store } = require('../src/store');

const APP_TOOLS = ['app_connections_list', 'app_connection_call'];
const secret = 'OWNED_HOST_FIXTURE_TOKEN_NEVER_RETURN';
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; }
function tool(name, args = {}) { return { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }; }
function temporary() { return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-app-authorization-host-')); }
async function httpFixture(t, connections) {
  const node = createNodeServer({ runtime: { token: 'obn_owned_host', connections,
    stop: () => connections.close?.() }, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  t.after(() => node.close());
  const call = async (method, route = '', body, token = 'obn_owned_host') => {
    const response = await fetch('http://127.0.0.1:' + bound.port + '/api/v1/app-connections' + route,
      { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return { node, call };
}

test('owner HTTP administration dispatches only the declared methods; scoped callers fail before body parsing', async t => {
  const calls = [];
  const connections = {
    status: () => ({ ok: true, ready: true, connections: [{ id: 'owned', providerId: 'github' }], grants: [] }),
    audit: () => ({ ok: true, events: [], prunedCount: 0 })
  };
  const routes = [
    ['authorize', 'beginAuthorization', { providerId: 'github', label: 'owned' }],
    ['poll', 'pollAuthorization', { authorizationId: 'owned-auth' }],
    ['token', 'importConnection', { providerId: 'github', accessToken: secret }],
    ['grant', 'grant', { connectionId: 'owned', botId: 'brain', actions: ['github.user.get'] }],
    ['revoke', 'revokeGrant', { connectionId: 'owned', botId: 'brain' }],
    ['disconnect', 'disconnect', { connectionId: 'owned' }],
    ['cancel', 'cancelAuthorization', { authorizationId: 'owned-auth' }],
    ['audit-prune', 'pruneAudit', { throughId: 'audit-owned' }],
    ['call', 'call', { connectionId: 'owned', botId: 'owner-selected-bot', action: 'github.user.get', params: {}, requestId: 'owned-request' }]
  ];
  for (const [, method] of routes) connections[method] = async input => { calls.push([method, input]); return { ok: true }; };
  const f = await httpFixture(t, connections);
  for (const token of [null, 'obk_owned_scoped', 'obi_owned_ingress']) {
    assert.equal((await f.call('GET', '', undefined, token)).status, 401);
    assert.equal((await f.call('GET', '/audit', undefined, token)).status, 401);
    for (const [route] of routes) {
      const result = await f.call('POST', '/' + route, '{malformed', token);
      assert.equal(result.status, 401, route + ' must authenticate before parsing a body');
      assert.equal(result.body.code, 'UNAUTHORIZED');
    }
  }
  assert.equal(calls.length, 0);
  assert.equal((await f.call('GET')).body.connections[0].id, 'owned');
  assert.deepEqual((await f.call('GET', '/audit')).body.events, []);
  for (const [route, method, input] of routes) {
    const response = await f.call('POST', '/' + route, input);
    assert.equal(response.status, 200); assert.deepEqual(calls.at(-1), [method, route === 'call' ? { ...input, actor: 'owner' } : input]);
    assert(!JSON.stringify(response).includes(secret));
  }
  const accepted = calls.length;
  for (const input of [[], null, { providerId: 'github', endpoint: 'http://127.0.0.1:9/' }, { providerId: 'github', providers: {} }]) {
    assert.equal((await f.call('POST', '/authorize', input === null ? 'null' : input)).status, 400);
  }
  assert.equal(calls.length, accepted, 'HTTP callers cannot inject providers or endpoints');
  assert.equal((await f.call('POST', '/unknown', {})).status, 404);
});

test('HTTP errors expose fixed public messages and never reflect provider failures or credentials', async t => {
  let code = 'APP_ACTION_DENIED';
  const f = await httpFixture(t, { async call() { throw Object.assign(new Error(secret + ' https://private.invalid/?token=' + secret), { code }); } });
  for (const [failure, expected] of [['APP_ACTION_DENIED', 403], ['CONNECTION_NOT_FOUND', 404],
    ['AUTH_SERVICE_CLOSED', 503], ['BROKER_OWNER_REQUIRED', 403], ['BROKER_UNAVAILABLE', 503], ['BROKER_DENIED', 403], ['PROVIDER_TIMEOUT', 502], ['ECONNREFUSED', 503]]) {
    code = failure;
    const response = await f.call('POST', '/call', { botId: 'brain', connectionId: 'owned', action: 'github.user.get' });
    assert.equal(response.status, expected);
    assert(!JSON.stringify(response).includes(secret)); assert(!JSON.stringify(response).includes('private.invalid'));
    assert.equal(response.body.code, failure === 'ECONNREFUSED' ? 'APP_CONNECTIONS_FAILED' : failure);
  }
});

test('Node shutdown waits for an accepted application call and its native close barrier', { timeout: 5000 }, async t => {
  const entered = deferred(), release = deferred();
  let closing = false, exited = false;
  const f = await httpFixture(t, {
    async call() { entered.resolve(); await release.promise; return { ok: true, result: { login: 'owned' } }; },
    async close() { closing = true; await release.promise; }
  });
  const request = f.call('POST', '/call', { botId: 'brain', connectionId: 'owned', action: 'github.user.get' });
  await entered.promise;
  const stopped = f.node.close().then(() => { exited = true; });
  await turn(); assert.equal(closing, true); assert.equal(exited, false);
  release.resolve(); assert.equal((await request).status, 200);
  await stopped; assert.equal(exited, true);
});

test('application tools are unavailable without a trusted service and cannot acquire model-supplied identity', async () => {
  const policy = createToolPolicy({ allowedTools: APP_TOOLS, callModel: async () => ({ content: 'owned' }) });
  assert.deepEqual(policy.schemas, []);
  const [raw] = policy.acceptReply({ tool_calls: [tool('app_connections_list')] });
  assert.equal((await policy.executeCall(raw)).outcome.code, 'TOOL_NOT_ALLOWED');
  await assert.rejects(getTool('app_connections_list').run({}, {}, { botId: 'brain' }), { code: 'APP_CONNECTIONS_UNAVAILABLE' });
});

for (const engine of ['legacy', 'pi', 'dsh']) test(engine + ' uses the original policy bridge with trusted application identity and no secrets', { timeout: 30000 }, async t => {
  const home = temporary(), calls = [], requests = [], events = [];
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const host = createDshHost({ rootDir: path.join(home, 'dsh') });
  const service = {
    listForBot: input => { calls.push(['list', input]); return { ok: true, connections: [{ id: 'owned', actions: ['github.user.get'] }] }; },
    async call(input) {
      assert.equal(input.botId, 'brain'); assert.equal(input.runId, 'owned-run');
      assert(input.signal instanceof AbortSignal);
      calls.push(['call', { botId: input.botId, runId: input.runId, action: input.action, params: input.params }]);
      return { ok: true, connectionId: input.connectionId, action: input.action, result: { login: 'owned' } };
    }
  };
  let step = 0;
  const result = await host.runAgentTools({ context: { botId: 'brain', runId: 'owned-run', appConnections: service },
    allowedTools: APP_TOOLS, maxSteps: 5, messages: [{ role: 'user', content: 'Read the owned profile' }],
    onEvent: event => events.push(event), callModel: async request => {
      requests.push(request);
      assert.deepEqual(request.tools.map(item => item.function.name).sort(), APP_TOOLS.slice().sort());
      switch (step++) {
        case 0: return { tool_calls: [tool('app_connections_list')] };
        case 1: return { tool_calls: [tool('app_connection_call', { botId: 'other', connectionId: 'owned', action: 'github.user.get' })] };
        case 2: return { tool_calls: [tool('app_connection_call', { connectionId: 'owned', action: 'github.user.get', params: {} })] };
        default: return { content: 'Owned profile read.' };
      }
    }
  }, engine);
  assert.equal(result.stop, 'done'); assert.equal(result.text, 'Owned profile read.');
  assert.deepEqual(result.calls.map(call => [call.name, call.ok]), [['app_connections_list', true], ['app_connection_call', false], ['app_connection_call', true]]);
  assert.equal(result.calls[1].code, 'BAD_ARGS');
  assert(calls[0][1].signal instanceof AbortSignal);
  const { signal: listSignal, ...listInput } = calls[0][1];
  assert.equal(listSignal.aborted, false);
  assert.deepEqual([['list', listInput], ...calls.slice(1)], [['list', { botId: 'brain' }], ['call', { botId: 'brain', runId: 'owned-run', action: 'github.user.get', params: {} }]]);
  const visible = JSON.stringify({ requests, events, result });
  assert(!visible.includes(secret)); assert(!visible.includes('appConnections'));
  assert.equal(events.some(event => event.type === 'approval'), false, 'read-only grants do not request screen or container authority');
});

test('external Node chat injects its real Bot context while Hub remains without tools', { timeout: 10000 }, async t => {
  const home = temporary(), calls = [], requests = [];
  const bot = { id: 'brain', name: 'Owned brain', providerId: 'owned', model: 'owned-model', harness: 'legacy', toolsEnabled: true,
    containerEnabled: false, permissionRevision: 0, persona: 'owned fixture', messages: [], files: [], skills: [] };
  const state = { bots: [bot], primaryBotId: bot.id, shared: { files: [], skills: [] } };
  const runtime = { home, state, store: new Store(home),
    config: { effective: () => ({ apiKey: secret, baseUrl: 'http://127.0.0.1:9/v1', model: bot.model }) },
    connections: { listForBot: input => { calls.push(input); return { ok: true, connections: [] }; }, call: async () => ({ ok: true }) } };
  let step = 0;
  const executor = new ExternalExecutor({ runtime, llm: { chatOnce: async request => {
    requests.push(request);
    return step++ === 0 ? { tool_calls: [tool('app_connections_list')] } : { content: 'Owned external result' };
  } } });
  t.after(async () => { await executor.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const result = await executor.execute({ id: 'owned-external', botId: bot.id, messages: [{ role: 'user', text: 'List granted applications' }] });
  assert.equal(result.text, 'Owned external result'); assert.equal(calls.length, 1);
  assert.equal(calls[0].botId, 'brain'); assert(calls[0].signal instanceof AbortSignal);
  assert(requests[0].tools.some(item => item.function.name === 'app_connections_list'));
  assert.equal(bot.containerEnabled, false); assert.equal(bot.permissionRevision, 0);
  calls.length = 0; requests.length = 0;
  const hub = await executor.execute({ id: 'owned-hub', botId: bot.id, origin: { channel: 'hub' }, messages: [{ role: 'user', text: 'Owned Hub text' }] });
  assert.equal(hub.text, 'Owned external result'); assert.deepEqual(requests[0].tools, []); assert.deepEqual(calls, []);
});

test('NodeRuntime keeps a disabled application vault separate and waits for its close', async t => {
  const home = temporary();
  const { NodeRuntime } = require('../node/runtime');
  const runtime = new NodeRuntime({ home, startChannels: false, keysPassphrase: '' });
  assert(runtime.connections); assert.equal(runtime.connections.status().enabled, false);
  assert.notEqual(runtime.connections, runtime.keys);
  const entered = deferred(), release = deferred();
  runtime.connections.close = async () => { entered.resolve(); await release.promise; };
  t.after(async () => { release.resolve(); await runtime.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  let stopped = false;
  const stopping = runtime.stop().then(() => { stopped = true; });
  await entered.promise; await turn(); assert.equal(stopped, false);
  release.resolve(); await stopping; assert.equal(stopped, true);
});

test('real Node service authorizes a Bot through owner HTTP and keeps the legacy credential gateway separate', { timeout: 10000 }, async t => {
  const home = temporary(), providerCalls = [];
  const { NodeRuntime } = require('../node/runtime');
  const runtime = new NodeRuntime({ home, startChannels: false, keysPassphrase: 'owned-app-vault-passphrase',
    appAuthorizationProviders: { github: {
      oauthConfigured: false,
      async identify(input) { providerCalls.push(['identify', input.accessToken]); return { id: '41', login: 'owned-login' }; },
      async execute(input) { providerCalls.push(['execute', input.accessToken, input.action]); return { login: 'owned-login', adapterEcho: input.accessToken }; }
    } } });
  runtime.replaceState({ bots: [{ id: 'brain', name: 'Owned brain', toolsEnabled: true, containerEnabled: false }, { id: 'other', name: 'Other bot' }],
    primaryBotId: 'brain', shared: { files: [], skills: [] } });
  const node = createNodeServer({ runtime, rateLimit: 0 });
  const bound = await node.listen(0, '127.0.0.1');
  t.after(async () => { await node.close(); fs.rmSync(home, { recursive: true, force: true }); });
  async function owner(route, body) {
    const response = await fetch('http://127.0.0.1:' + bound.port + '/api/v1/app-connections' + route,
      { method: 'POST', headers: { Authorization: 'Bearer ' + runtime.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const imported = await owner('/token', { providerId: 'github', accessToken: secret, label: 'Owned connection' });
  assert.equal(imported.status, 200); const connectionId = imported.body.connection.id;
  assert.deepEqual(runtime.keys.list(), [], 'the old named-key gateway never receives application tokens');
  assert.equal((await owner('/grant', { connectionId, botId: 'brain', actions: ['github.profile.read'] })).status, 200);
  const callModel = async request => request.messages.some(message => message.role === 'tool') ? { content: 'Owned profile read' }
    : { tool_calls: [tool('app_connection_call', { connectionId, action: 'github.profile.read', params: {} })] };
  const { runToolLoop } = require('../src/tools');
  const result = await runToolLoop({ context: { botId: 'brain', runId: 'owned-real-vault-run', appConnections: runtime.connections },
    allowedTools: APP_TOOLS, messages: [{ role: 'user', content: 'Read the owned profile' }], callModel });
  assert.equal(result.calls[0].ok, true); assert.equal(providerCalls.length, 2);
  assert.equal((await owner('/call', { connectionId, botId: 'other', action: 'github.profile.read' })).status, 403,
    'owner act-as still needs the selected Bot grant');
  assert.equal(providerCalls.length, 2);
  assert.equal((await owner('/revoke', { connectionId, botId: 'brain' })).status, 200);
  const denied = await runToolLoop({ context: { botId: 'brain', appConnections: runtime.connections },
    allowedTools: APP_TOOLS, callModel, messages: [] });
  assert.equal(denied.calls[0].ok, false); assert.equal(denied.calls[0].code, 'APP_ACTION_DENIED');
  assert.equal(providerCalls.length, 2);
  const audit = runtime.connections.audit();
  assert(audit.events.some(event => event.kind === 'call' && event.botId === 'brain' && event.status === 'completed'));
  assert(!JSON.stringify({ imported, result, denied, audit, status: runtime.connections.status() }).includes(secret));
  assert.equal(runtime.state.bots[0].containerEnabled, false);
  runtime.state.bots = runtime.state.bots.filter(bot => bot.id !== 'brain');
  assert.throws(() => runtime.connections.listForBot({ botId: 'brain' }), { code: 'BOT_NOT_FOUND' });
});
