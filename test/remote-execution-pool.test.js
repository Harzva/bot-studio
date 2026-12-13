'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('../src/config');
const { RemoteExecutionPool } = require('../src/remote-execution-pool');
const { RemoteTaskProjection } = require('../src/remote-task-projection');
const { planApiDispatch } = require('../src/delegation');
const { describeAgentDriver } = require('../src/agent-driver');

function fixture(t) {
  const nodes = [{ id: 'host_a', hostId: 'host_a', name: 'A', url: 'http://127.0.0.1:4718', token: 'secret_a' },
    { id: 'host_b', hostId: 'host_b', name: 'B', url: 'http://127.0.0.1:4719', token: 'secret_b' }];
  const bots = { default_one: '', default_two: '', override: 'host_b', missing_host: 'host_missing' };
  let defaultNodeId = 'host_a';
  const calls = [], events = [], statuses = [], clients = new Map();
  for (const node of nodes) {
    const actualHostId = node.hostId;
    const plans = Object.keys(bots).map(id => ({ id, plan: planApiDispatch({ id, model: 'fixture-model', toolsEnabled: true },
      { apiKey: 'unused_fixture', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model' }, describeAgentDriver('legacy'),
      { mode: 'browser', screenDriverId: 'chromium-browser' }) }));
    const client = { ...node,
      executionDescribe: async () => ({ ok: true, available: true, protocol: 1, host: { id: actualHostId }, bots: plans,
        screenDriver: { id: 'chromium-browser', capabilities: ['browser-dom', 'browser-files'] } }),
      executionOpen: async () => { calls.push([node.id, 'open']); return { ok: true, sessionId: 'session_' + node.id }; },
      executionClose: async () => { calls.push([node.id, 'close']); return { ok: true }; },
      executionHeartbeat: async () => ({ ok: true }), executionEvents: async () => ({ ok: true, events: [], cursor: 1 }),
      executionTasks: async () => ({ ok: true, tasks: [] }),
      executionScreens: async () => ({ ok: true, screens: Object.keys(bots).map(botId => ({ hostId: actualHostId, botId, screenId: 'screen_' + botId })) }),
      executionScreen: async (botId, operation, body) => { calls.push([node.id, operation, botId, body]); return { ok: true, hostId: actualHostId }; },
      executionAudit: async botId => { calls.push([node.id, 'audit', botId]); return { ok: true }; },
      executionApprove: async (session, id, allow) => { calls.push([node.id, 'approve', id, allow]); return { ok: true }; },
      executionSubmit: async input => { calls.push([node.id, 'submit', input.botId]); return { ok: true, task: { id: 'same_task_id', hostId: actualHostId, botId: input.botId } }; },
      executionTask: async () => ({ ok: true, task: { id: 'same_task_id', hostId: actualHostId, botId: node.id === 'host_a' ? 'default_one' : 'override', status: 'done', output: node.id } })
    };
    clients.set(node.id, client);
  }
  const pool = new RemoteExecutionPool({ getNodes: () => nodes, getDefaultNodeId: () => defaultNodeId,
    getClient: id => clients.get(id), getBotHost: id => Object.hasOwn(bots, id) ? bots[id] : null, pollMs: 100000,
    onEvent: (channel, payload) => events.push([channel, payload]), onStatus: status => statuses.push(status) });
  t.after(() => pool.disconnectAll());
  return { pool, nodes, bots, calls, clients, events, statuses, setDefault: id => { defaultNodeId = id; } };
}

test('legacy migration preserves credentials, unrelated settings and default selection', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-config-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = { node: { url: 'https://a.example/node', token: 'secret_a' }, device: 'owned', apiKey: 'private_model' };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(before));
  const config = new Config(dir);
  assert.equal(config.nodeView().defaultNodeId, 'legacy');
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file)), before, 'read is not a migration write');
  assert.equal(config.upsertNode({ id: 'host_b', hostId: 'host_b', url: 'https://b.example', token: 'secret_b' }).ok, true);
  assert.equal(config.nodeConfig().token, 'secret_a'); assert.equal(config.nodeConfigs().length, 2);
  assert.equal(config.setDefaultNode('host_b').ok, true);
  assert.equal(config.nodeConfig().token, 'secret_b'); assert.equal(config.data.node.token, 'secret_b');
  assert.equal(config.data.apiKey, 'private_model'); assert.equal(config.nodeView().device, 'owned');
  assert.equal(JSON.stringify(config.nodeView()).includes('secret_'), false);
  const reloaded = new Config(dir); assert.equal(reloaded.nodeConfig().id, 'host_b'); assert.equal(reloaded.nodeConfigs().length, 2);
});

test('selected host credentials never cross origins or IDs and failed writes roll back all nodes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-config-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = new Config(dir);
  assert.equal(config.setNode({ vaultDir: '/owned/vault', device: 'owned-device' }).ok, true);
  assert.equal(config.nodeConfigs().length, 0, 'shared repository settings must not create an empty default host');
  for (const id of ['a', 'b']) assert.equal(config.upsertNode({ id, hostId: 'host_' + id, url: 'https://' + id + '.example', token: 'secret_' + id }).ok, true);
  assert.equal(config.nodeConfig({ url: 'https://b.example' }, 'a').token, '');
  assert.equal(config.nodeConfig({ url: 'https://b.example' }, 'b').token, 'secret_b');
  assert.throws(() => config.nodeConfig({}, 'unknown'), error => error.code === 'NODE_NOT_FOUND');
  assert.equal(config.upsertNode({ id: 'duplicate', hostId: 'host_a', url: 'https://c.example' }).code, 'DUPLICATE_NODE_HOST');
  assert.equal(config.setNode({ id: 'a', hostId: 'replacement' }).code, 'REMOTE_TARGET_MISMATCH');
  assert.equal(config.setNode({ id: 'b', url: 'https://changed.example' }).hasToken, false);
  const before = structuredClone(config.data); config._write = () => false;
  assert.equal(config.setDefaultNode('b').ok, false); assert.deepEqual(config.data, before);
  assert.equal(config.setNode({ id: 'a', token: 'changed' }).ok, false); assert.deepEqual(config.data, before);
});

test('two hosts connect simultaneously; default Bots share A and an override routes B', async t => {
  const f = fixture(t); await Promise.all([f.pool.connect('host_a'), f.pool.connect('host_b')]);
  assert.equal(f.pool.status().nodes.filter(n => n.connected).length, 2);
  assert.equal(f.pool.status().defaultHostId, 'host_a'); assert.equal(f.pool.status().anyConnected, true);
  for (const id of ['default_one', 'default_two']) assert.equal(f.pool.plan(id).hostId, 'host_a');
  assert.equal(f.pool.plan('override').hostId, 'host_b');
  await f.pool.screen('default_two', 'input', { hostId: 'host_a', action: { type: 'click' } });
  await f.pool.screen('override', 'browser-upload', { hostId: 'host_b', name: 'a.txt', data: 'YQ==' });
  await f.pool.audit('override');
  assert.deepEqual(f.calls.filter(c => ['input', 'browser-upload', 'audit'].includes(c[1])).map(c => c.slice(0, 3)),
    [['host_a', 'input', 'default_two'], ['host_b', 'browser-upload', 'override'], ['host_b', 'audit', 'override']]);
  assert.deepEqual((await f.pool.screens()).map(s => [s.hostId, s.botId]), [['host_a', 'default_one'], ['host_a', 'default_two'], ['host_b', 'override']]);
  assert.throws(() => f.pool.plan('missing_host'), error => error.code === 'REMOTE_TARGET_MISMATCH');
  assert.throws(() => f.pool.plan('unknown'), error => error.code === 'REMOTE_DISCONNECTED');
});

test('pool snapshot revisions order default changes and added hosts without changing connection epochs', async t => {
  const f = fixture(t);
  const first = f.pool.status(), second = f.pool.status();
  assert.equal(first.statusRevision, 1); assert.equal(second.statusRevision, 2);
  const scoped = f.pool.statusForBot('default_one'), absent = f.pool.statusForHost('missing');
  assert(scoped.statusRevision > second.statusRevision); assert(absent.statusRevision > scoped.statusRevision);
  const connected = await f.pool.connect('host_a'), before = f.pool.status(), calls = f.calls.length, events = f.statuses.length;
  assert(connected.statusRevision > absent.statusRevision); assert(before.statusRevision > connected.statusRevision);
  f.setDefault('host_b');
  const changed = f.pool.status();
  assert(changed.statusRevision > before.statusRevision); assert.equal(changed.defaultNodeId, 'host_b');
  assert.deepEqual(changed.nodes.map(n => n.epoch), before.nodes.map(n => n.epoch));
  f.nodes.push({ id: 'host_c', hostId: 'host_c', name: 'C', url: 'http://127.0.0.1:4720', token: 'fixture_c' });
  const added = f.pool.status();
  assert(added.statusRevision > changed.statusRevision); assert.equal(added.nodes.length, 3);
  assert.equal(before.nodes.length, 2, 'earlier snapshots retain their original host list');
  assert.equal(f.calls.length, calls); assert.equal(f.statuses.length, events, 'reading snapshots does not publish connection events');
  assert.equal(f.pool.statusForHost('host_a').epoch, before.nodes[0].epoch);
});

test('disconnecting one host leaves the other session, screens, and routing available', async t => {
  const f = fixture(t); await f.pool.connect('host_a'); await f.pool.connect('host_b'); await f.pool.disconnect('host_a');
  assert.equal(f.pool.status().connected, false); assert.equal(f.pool.status().anyConnected, true);
  assert.equal(f.pool.statusForBot('override').connected, true); assert.equal(f.pool.plan('override').hostId, 'host_b');
  assert.deepEqual((await f.pool.screens()).map(s => s.botId), ['override']);
  assert.equal(f.statuses.at(-1).changedHostId, 'host_a');
});

test('reselecting a verified live host preserves its epoch, approvals and control lease', async t => {
  const f = fixture(t); await f.pool.connect('host_a'); await f.pool.connect('host_b');
  const before = f.pool.statusForHost('host_a'), calls = f.calls.length;
  f.pool.children.get('host_a').approvals.set('pending', { id: 'pending', botId: 'default_one' });
  const result = await f.pool.connect('host_a');
  assert.equal(result.selectedStatus.epoch, before.epoch);
  assert.equal(f.calls.length, calls, 'no close/open request may be sent');
  assert.equal(f.pool.approvals.size, 1); assert.equal(f.pool.statusForHost('host_b').connected, true);
  f.clients.get('host_a').token = 'rotated';
  const changed = await f.pool.connect('host_a');
  assert(changed.selectedStatus.epoch > before.epoch, 'changed credentials must undergo explicit reconnection');
  assert.deepEqual(f.calls.slice(calls).map(c => c.slice(0, 2)), [['host_a', 'close'], ['host_a', 'open']]);
});

test('duplicate actual hosts and saved identity mismatches are rejected before executionOpen', async t => {
  const f = fixture(t); await f.pool.connect('host_a');
  const b = f.clients.get('host_b'), original = b.executionDescribe;
  b.executionDescribe = async () => ({ ...(await original()), host: { id: 'host_a' } });
  await assert.rejects(f.pool.connect('host_b'), error => error.code === 'REMOTE_TARGET_MISMATCH');
  assert.equal(f.calls.filter(c => c[0] === 'host_b' && c[1] === 'open').length, 0);
  f.nodes[1].hostId = '';
  await assert.rejects(f.pool.connect('host_b'), error => error.code === 'DUPLICATE_NODE_HOST');
  assert.equal(f.calls.filter(c => c[0] === 'host_b' && c[1] === 'open').length, 0);
  assert.equal(f.pool.statusForBot('default_one').connected, true);
});

test('identical remote approval IDs stay host scoped, and foreign/unbound Bots cannot approve', async t => {
  const f = fixture(t); await f.pool.connect('host_a'); await f.pool.connect('host_b');
  for (const [nodeId, botId] of [['host_a', 'default_one'], ['host_b', 'override']]) {
    const child = f.pool.children.get(nodeId), payload = { id: 'same_approval', botId, hostId: nodeId };
    child.approvals.set(payload.id, payload); child.onEvent('tool:approval', payload);
  }
  const approvals = [...f.pool.approvals.values()]; assert.equal(approvals.length, 2); assert.notEqual(approvals[0].id, approvals[1].id);
  for (const approval of approvals) assert.equal((await f.pool.approve(approval.id, true)).ok, true);
  assert.deepEqual(f.calls.filter(c => c[1] === 'approve').map(c => c.slice(0, 3)), [['host_a', 'approve', 'same_approval'], ['host_b', 'approve', 'same_approval']]);
  const a = f.pool.children.get('host_a'); assert.equal(a.getBotHost('unknown'), '__unbound_cloud_host__');
  assert.equal(a.getBotHost('override'), 'host_b');
});

test('task submission stays on its pinned descriptor and credential changes do not reroute it', async t => {
  const f = fixture(t); await f.pool.connect('host_a'); await f.pool.connect('host_b');
  const descriptor = f.pool.plan('default_one'), override = f.pool.plan('override');
  const makeTask = (id, d) => ({ id, botId: d.botId, remoteExecution: d, timeoutMs: 1000, instruction: id });
  const output = await Promise.all([f.pool.run(makeTask('local_a', descriptor), { save() {} }), f.pool.run(makeTask('local_b', override), { save() {} })]);
  assert.deepEqual(output.map(r => r.text), ['host_a', 'host_b']);
  f.setDefault('host_b');
  await assert.rejects(f.pool.run(makeTask('after_default_change', descriptor), { save() {} }), error => error.code === 'REMOTE_TARGET_MISMATCH');
  await assert.rejects(f.pool.screen('default_one', 'input', { hostId: 'host_a' }), error => error.code === 'REMOTE_TARGET_MISMATCH');
  f.setDefault('host_a'); f.clients.get('host_a').token = 'rotated';
  await assert.rejects(f.pool.run(makeTask('after_token_change', descriptor), { save() {} }), error => error.code === 'REMOTE_DISCONNECTED');
  assert.equal(f.calls.filter(c => c[1] === 'submit').length, 2);
});

test('task projections keep hosts independently, follow explicit default bindings, and clear only changed host', async t => {
  const f = fixture(t); await f.pool.connect('host_a'); await f.pool.connect('host_b');
  const projection = new RemoteTaskProjection(), state = { bots: Object.entries(f.bots).map(([id, nodeHostId]) => ({ id, nodeHostId, executionLocation: 'node' })) };
  for (const [hostId, botId] of [['host_a', 'default_one'], ['host_b', 'override']]) {
    const status = f.pool.statusForHost(hostId);
    assert.equal(projection.replace({ hostId, epoch: status.epoch, cursor: 1, tasks: [{ id: 'same_task', hostId, botId, status: 'running' }] }, f.pool.status(), state), true);
  }
  assert.deepEqual(projection.list([], f.pool.status(), state).map(task => [task.hostId, task.botId]), [['host_a', 'default_one'], ['host_b', 'override']]);
  assert.equal(new Set(projection.list([], f.pool.status(), state).map(task => task.id)).size, 2);
  projection.clear('host_a'); assert.deepEqual(projection.list([], f.pool.status(), state).map(task => task.botId), ['override']);
  await f.pool.disconnect('host_a'); assert.equal(projection.list([], f.pool.status(), state).length, 1);
});

test('concurrent attempts cannot open two sessions on one node or claim one actual host twice', async t => {
  const f = fixture(t), a = f.clients.get('host_a'), b = f.clients.get('host_b');
  let resume; const wait = new Promise(resolve => { resume = resolve; }), originalOpen = a.executionOpen;
  a.executionOpen = async () => { await wait; return originalOpen(); };
  const first = f.pool.connect('host_a');
  await assert.rejects(f.pool.connect('host_a'), error => error.code === 'REMOTE_CONNECTING');
  f.nodes[1].hostId = '';
  const description = b.executionDescribe;
  b.executionDescribe = async () => ({ ...(await description()), host: { id: 'host_a' } });
  await assert.rejects(f.pool.connect('host_b'), error => error.code === 'DUPLICATE_NODE_HOST');
  resume(); await first;
  assert.equal(f.calls.filter(c => c[1] === 'open').length, 1);
});

test('discovered legacy host identity remains pinned across disconnect and URL changes', async t => {
  const f = fixture(t), a = f.clients.get('host_a'); f.nodes[0].hostId = '';
  await f.pool.connect('host_a'); await f.pool.disconnect('host_a');
  assert.equal(f.pool.resolvedBotHost('default_one'), 'host_a');
  const description = a.executionDescribe; a.url = 'http://127.0.0.1:9999';
  a.executionDescribe = async () => ({ ...(await description()), host: { id: 'replacement' } });
  await assert.rejects(f.pool.connect('host_a'), error => error.code === 'REMOTE_TARGET_MISMATCH');
  assert.equal(f.calls.filter(c => c[1] === 'open').length, 1);
});

test('malformed or duplicate saved identities and missing explicit defaults never select another host', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-config-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = new Config(dir);
  for (const nodes of [{}, [{ id: 'a' }, { id: 'a' }], [{ id: 'a', hostId: 'same' }, { id: 'b', hostId: 'same' }], Array.from({ length: 51 }, (_, n) => ({ id: 'node_' + n }))]) {
    config.data = { nodes }; assert.throws(() => config.nodeConfigs(), error => error.code === 'INVALID_NODE_CONFIG');
  }
  config.data = { nodes: [{ id: 'a', url: 'https://a.example' }], defaultNodeId: 'removed' };
  assert.throws(() => config.nodeConfig(), error => error.code === 'NODE_NOT_FOUND');
});

test('connection health is isolated by node and follows connect, reconnect, and disconnect', async t => {
  const f = fixture(t), unknown = { state: 'unknown', checkedAt: null };
  assert.deepEqual(f.pool.statusForHost('host_a').connectionHealth, unknown);
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, unknown);
  const client = f.clients.get('host_a'), describe = client.executionDescribe;
  client.executionDescribe = async () => { throw Object.assign(new Error('simulated timeout'), { code: 'ETIMEDOUT' }); };
  await assert.rejects(f.pool.connect('host_a'), error => error.code === 'ETIMEDOUT');
  const failed = f.pool.statusForHost('host_a').connectionHealth;
  assert.equal(failed.state, 'offline');
  assert(Number.isFinite(failed.checkedAt) && failed.checkedAt > 0, 'offline health needs a millisecond timestamp');
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, unknown);
  client.executionDescribe = describe;
  await f.pool.connect('host_a');
  const online = f.pool.statusForHost('host_a').connectionHealth;
  assert.equal(online.state, 'online');
  assert(Number.isFinite(online.checkedAt) && online.checkedAt >= failed.checkedAt);
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, unknown);
  await f.pool.disconnect('host_a');
  assert.deepEqual(f.pool.statusForHost('host_a').connectionHealth, unknown);
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, unknown);
});

test('explicit polls refresh health without duplicate status broadcasts and report a dropped connection', { timeout: 2000 }, async t => {
  const f = fixture(t);
  f.pool.options.pollMs = 25;
  await f.pool.connect('host_a');
  const child = f.pool.children.get('host_a'), before = f.pool.statusForHost('host_a').connectionHealth;
  const broadcasts = f.statuses.length;
  await new Promise(resolve => setTimeout(resolve, 2));
  await child._poll();
  const healthy = f.pool.statusForHost('host_a').connectionHealth;
  assert.equal(healthy.state, 'online');
  assert(Number.isFinite(healthy.checkedAt) && healthy.checkedAt > before.checkedAt, 'a successful poll must refresh checkedAt');
  assert.equal(f.statuses.length, broadcasts, 'a healthy poll must not broadcast an unchanged status');
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, { state: 'unknown', checkedAt: null });
  const lost = new Promise(resolve => {
    const original = f.pool.onStatus;
    f.pool.onStatus = snapshot => {
      original(snapshot);
      if (snapshot.nodes.find(node => node.id === 'host_a').connectionHealth.state === 'offline') resolve();
    };
  });
  f.clients.get('host_a').executionEvents = async () => {
    throw Object.assign(new Error('simulated poll timeout'), { code: 'ETIMEDOUT' });
  };
  // The production interval turns this request failure into a lost session.
  child.timer.ref();
  await lost;
  const offline = f.pool.statusForHost('host_a').connectionHealth;
  assert.equal(offline.state, 'offline');
  assert(Number.isFinite(offline.checkedAt) && offline.checkedAt >= healthy.checkedAt);
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, { state: 'unknown', checkedAt: null });
});

test('health does not cross configuration changes and pool status never fetches a client or polls', async t => {
  const f = fixture(t);
  await Promise.all([f.pool.connect('host_a'), f.pool.connect('host_b')]);
  assert.equal(f.pool.statusForHost('host_a').connectionHealth.state, 'online');
  assert.equal(f.pool.statusForHost('host_b').connectionHealth.state, 'online');
  f.nodes[0].url += '/changed';
  f.nodes[1].token += '-changed';
  assert.deepEqual(f.pool.statusForHost('host_a').connectionHealth, { state: 'unknown', checkedAt: null });
  assert.deepEqual(f.pool.statusForHost('host_b').connectionHealth, { state: 'unknown', checkedAt: null });
  const getClient = f.pool.getClient;
  let clientReads = 0, describes = 0;
  f.pool.getClient = id => { clientReads++; return getClient(id); };
  for (const client of f.clients.values()) {
    const describe = client.executionDescribe;
    client.executionDescribe = async () => { describes++; return describe(); };
  }
  const snapshot = f.pool.status();
  assert.equal(clientReads, 0);
  assert.equal(describes, 0);
  assert.deepEqual(snapshot.nodes.map(node => node.connectionHealth), [
    { state: 'unknown', checkedAt: null }, { state: 'unknown', checkedAt: null }
  ]);
});

test('a delayed handshake cannot turn an explicitly disconnected node online or offline', async t => {
  for (const outcome of ['reject', 'success']) {
    const f = fixture(t), client = f.clients.get('host_a');
    const describe = client.executionDescribe;
    const started = Promise.withResolvers(), result = Promise.withResolvers();
    client.executionDescribe = () => { started.resolve(); return result.promise; };
    const pending = f.pool.connect('host_a');
    await started.promise;
    assert.deepEqual(f.pool.statusForHost('host_a').connectionHealth, { state: 'unknown', checkedAt: null });
    await f.pool.disconnect('host_a');
    if (outcome === 'success') result.resolve(await describe());
    else result.reject(new Error('owned error'));
    await assert.rejects(pending);
    assert.deepEqual(f.pool.statusForHost('host_a').connectionHealth, { state: 'unknown', checkedAt: null });
    assert.equal(f.calls.some(([,action]) => action === 'open'), false);
  }
});
