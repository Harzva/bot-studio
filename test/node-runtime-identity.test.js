'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NodeRuntime, VERSION } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { ScreenManager } = require('../src/screen');
const { BrowserScreenDriver } = require('../src/screen-driver');
const APP_VERSION = require('../package.json').version;

function bot(id, name) {
  return { id, name, toolsEnabled: false, messages: [], files: [], skills: [],
    channels: { telegram: { token: 'OWNED_PRIVATE_CHANNEL_TOKEN' } }, memory: { profile: '', journal: [] } };
}
async function boot(home, { createIngress = true } = {}) {
  let executionStarts = 0, windowStarts = 0;
  const runtime = new NodeRuntime({ home, startChannels: false, device: 'owned-runtime-device' });
  runtime.replaceState({ primaryBotId: 'brain', activeId: 'worker', shared: { files: [], skills: [] },
    bots: [bot('worker', 'WorkerBot'), bot('brain', 'HarvisBrain')] });
  runtime.config.upsertProfile({ id: 'private_fixture', name: 'Owned only', apiKey: 'OWNED_PRIVATE_MODEL_KEY',
    baseUrl: 'http://127.0.0.1:1/v1', model: 'owned-no-network' });
  const manager = new ScreenManager({ dir: home, createWindow() { windowStarts++; throw Error('identity requests must not create a window'); } });
  const screens = new BrowserScreenDriver({ manager });
  runtime.enableExecution({ screens, runAgentTask() { executionStarts++; throw Error('identity requests must not execute'); } });
  const gateway = runtime.enableIntegrations({ executor: { execute() { executionStarts++; throw Error('identity requests must not execute'); }, close() {} } });
  const ingress = createIngress ? gateway.createBinding({ id: 'owned_ingress', channel: 'mcp', allowedUsers: ['owner'] }) : null;
  const server = createNodeServer({ runtime, rateLimit: 0, appVersion: 'fixture-fleet-export-only' });
  const bound = await server.listen(0, '127.0.0.1');
  const call = async (method, route, body, token = runtime.token) => {
    const response = await fetch('http://127.0.0.1:' + bound.port + '/api/v1/' + route, {
      method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
  };
  return { home, runtime, server, manager, call, ingress,
    assertNoExecution() { assert.equal(executionStarts, 0); assert.equal(windowStarts, 0); assert.equal(manager.resources().inUse, 0); assert.equal(runtime.execution.board.list().length, 0); },
    close: () => server.close() };
}
function temporaryHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-runtime-node-')); }
async function fixture(t) {
  const home = temporaryHome(), f = await boot(home);
  t.after(async () => { try { await f.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  return f;
}
function assertMetadata(value, expectedRuntime, home) {
  assert.equal(value.appVersion, APP_VERSION);
  assert.equal(value.runtime.runtimeId, expectedRuntime.runtimeId);
  assert.equal(value.runtime.appVersion, APP_VERSION);
  assert.equal(value.runtime.kind, 'node');
  assert.equal(value.runtime.build.scope, 'node-source-v1');
  assert.match(value.runtime.build.sourceSha256, /^[a-f0-9]{64}$/);
  const text = JSON.stringify(value.runtime);
  for (const privateValue of [home, 'OWNED_PRIVATE_CHANNEL_TOKEN', 'OWNED_PRIVATE_MODEL_KEY', 'fixture-fleet-export-only']) assert(!text.includes(privateValue));
  assert.equal(value.primaryBotId, 'brain');
  assert.deepEqual(value.primaryBot, { id: 'brain', name: 'HarvisBrain' });
  assert.equal(value.primaryStatus, 'ready');
}

test('Node captures one runtime descriptor and public reads cannot mutate its cached startup identity', async t => {
  const f = await fixture(t);
  const first = f.runtime.runtimeDescriptor();
  assert.equal(first.schema, 1); assert.match(first.runtimeId, /^runtime_[a-f0-9-]+$/);
  assert.equal(first.appVersion, APP_VERSION); assert(Number.isSafeInteger(first.startedAt));
  const mutated = f.runtime.info().runtime;
  mutated.appVersion = '999.0.0'; mutated.runtimeId = 'runtime_mutated'; mutated.build.status = 'unavailable';
  assert.deepEqual(f.runtime.runtimeDescriptor(), first);
  assert.equal(f.runtime.info().version, VERSION, 'legacy schema version remains compatible');
  assert.equal(f.runtime.info().identitySchemaVersion, VERSION);
  f.assertNoExecution();
});

test('authenticated health, describe, session open and heartbeat share product version, startup identity and current primary', async t => {
  const f = await fixture(t);
  const expected = f.runtime.runtimeDescriptor();
  const health = await f.call('GET', 'health'); assert.equal(health.status, 200);
  const described = await f.call('GET', 'execution/describe'); assert.equal(described.status, 200);
  const opened = await f.call('POST', 'execution/session/open', { clientId: 'owned_desktop' }); assert.equal(opened.status, 200);
  const heartbeat = await f.call('POST', 'execution/session/heartbeat', { sessionId: opened.body.sessionId }); assert.equal(heartbeat.status, 200);
  for (const reply of [health, described, opened, heartbeat]) assertMetadata(reply.body, expected, f.home);
  assert.equal(health.body.identitySchemaVersion, VERSION);
  assert.equal(described.body.protocol, 1);
  assert.equal(described.body.host.id, opened.body.hostId);
  assert.equal(opened.body.hostId, heartbeat.body.hostId);
  assert.notEqual(opened.body.sessionId, opened.body.runtime.runtimeId, 'runtime identity is not a control credential');
  f.assertNoExecution();
});

test('anonymous ping reports only additive appVersion and administrative runtime metadata still requires the master token', async t => {
  const f = await fixture(t);
  const ping = await f.call('GET', 'ping', undefined, null);
  assert.equal(ping.status, 200); assert.equal(ping.body.version, VERSION); assert.equal(ping.body.appVersion, APP_VERSION);
  for (const key of ['runtime', 'runtimeId', 'hostId', 'primaryBot', 'primaryBotId', 'build', 'identitySchemaVersion']) assert.equal(ping.body[key], undefined);
  for (const token of [null, f.ingress.token]) {
    for (const route of ['health', 'execution/describe']) assert.equal((await f.call('GET', route, undefined, token)).status, 401);
    assert.equal((await f.call('POST', 'execution/session/open', { clientId: 'not_owner' }, token)).status, 401);
  }
  assert.equal(f.runtime.execution.active(), null);
  f.assertNoExecution();
});

test('heartbeat reads primary changes and invalid identities live without changing startup identity or granting work', async t => {
  const f = await fixture(t);
  const opened = await f.call('POST', 'execution/session/open', { clientId: 'owned_desktop' });
  const heartbeat = () => f.call('POST', 'execution/session/heartbeat', { sessionId: opened.body.sessionId });
  const runtimeId = opened.body.runtime.runtimeId;
  f.runtime.state.primaryBotId = 'worker';
  let current = (await heartbeat()).body;
  assert.equal(current.primaryBotId, 'worker'); assert.equal(current.primaryBot.name, 'WorkerBot');
  assert.equal(current.runtime.runtimeId, runtimeId);
  f.runtime.state.primaryBotId = 'missing'; current = (await heartbeat()).body;
  assert.equal(current.primaryBotId, null); assert.equal(current.primaryBot, null); assert.equal(current.primaryStatus, 'missing');
  f.runtime.state.primaryBotId = 'worker'; f.runtime.state.bots.push({ ...f.runtime.state.bots[0] }); current = (await heartbeat()).body;
  assert.equal(current.primaryBotId, null); assert.equal(current.primaryStatus, 'ambiguous');
  assert.equal(current.runtime.runtimeId, runtimeId); assert.equal(current.appVersion, APP_VERSION);
  f.assertNoExecution();
});

test('closed and restarted sessions reject old control credentials while a restart gets a new runtime identity', async t => {
  const home = temporaryHome();
  const first = await boot(home);
  let last = first;
  t.after(async () => { try { await last.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } });
  const opened = await first.call('POST', 'execution/session/open', { clientId: 'owned_desktop' });
  const oldSession = opened.body.sessionId, firstRuntimeId = opened.body.runtime.runtimeId, firstHostId = opened.body.hostId;
  assert.equal((await first.call('POST', 'execution/session/close', { sessionId: oldSession })).status, 200);
  const closed = await first.call('POST', 'execution/session/heartbeat', { sessionId: oldSession });
  assert.equal(closed.status, 409); assert.equal(closed.body.code, 'EXECUTION_SESSION_REQUIRED');
  assert.equal(closed.body.runtime, undefined); assert.equal(first.runtime.execution.active(), null);
  await first.close();
  const second = last = await boot(home, { createIngress: false });
  const stale = await second.call('POST', 'execution/session/heartbeat', { sessionId: oldSession });
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'EXECUTION_SESSION_REQUIRED');
  assert.equal(second.runtime.execution.active(), null);
  const described = (await second.call('GET', 'execution/describe')).body;
  assert.notEqual(described.runtime.runtimeId, firstRuntimeId);
  assert.equal(described.hostId, firstHostId, 'persistent execution host remains distinct from process startup identity');
  assert.equal(described.primaryBotId, 'brain');
  first.assertNoExecution(); second.assertNoExecution();
});
