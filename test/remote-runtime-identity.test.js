'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { RemoteExecution } = require('../src/remote-execution');
const { createRuntimeInfo } = require('../src/runtime-info');
const turn = () => new Promise(resolve => setImmediate(resolve));
const baseRuntime = createRuntimeInfo({ kind: 'node' });
const primary = id => ({ primaryStatus: 'ready', primaryBotId: id, primaryBot: { id, name: id } });
function fixture() {
  const events = [], statuses = [], calls = [];
  const metadata = { hostId: 'owned_host', appVersion: baseRuntime.appVersion, runtime: structuredClone(baseRuntime), ...primary('node_brain') };
  const client = { url: 'http://127.0.0.1:1', token: 'owned-fixture',
    executionDescribe: async () => ({ ok: true, available: true, protocol: 1, host: { id: 'owned_host' },
      bots: [{ id: 'node_brain', isPrimary: true }, { id: 'next_brain', isPrimary: false }], ...metadata }),
    executionOpen: async () => { calls.push('open'); return { ok: true, sessionId: 'owned_session', ...metadata }; },
    executionClose: async () => { calls.push('close'); return { ok: true }; },
    executionHeartbeat: async () => ({ ok: true, ...metadata }),
    executionTasks: async () => ({ ok: true, tasks: [] }),
    executionEvents: async after => ({ ok: true, cursor: 1, events: [], approvals: [],
      ...(!after ? { reset: true, snapshot: { cursor: 1, tasks: [], screens: [] } } : {}) })
  };
  const bridge = new RemoteExecution({ getClient: () => client, pollMs: 100000,
    onEvent: (channel, payload) => events.push({ channel, payload }), onStatus: value => statuses.push(value) });
  const heartbeat = async () => { bridge.connection.heartbeatAt = 0; await bridge._poll(); };
  return { bridge, client, metadata, events, statuses, calls, heartbeat };
}

test('legacy product metadata remains unreported, never interpreted from numeric version1', async () => {
  const f = fixture();
  f.client.executionDescribe = async () => ({ ok: true, available: true, version: 1, host: { id: 'owned_host' }, bots: [] });
  f.client.executionOpen = async () => ({ ok: true, sessionId: 'owned_session' });
  f.client.executionHeartbeat = async () => ({ ok: true });
  try {
    await f.bridge.connect();
    assert.equal(f.bridge.status().appVersion, null); assert.equal(f.bridge.status().runtime, null);
    assert.equal(f.bridge.status().primaryStatus, 'unreported'); assert.equal(f.bridge.status().protocol, null);
  } finally { await f.bridge.disconnect(); }
});

test('explicit unsupported protocol is rejected before opening a control session', async () => {
  const f = fixture(); f.client.executionDescribe = async () => ({ ok: true, available: true, protocol: 2, host: { id: 'owned_host' }, bots: [] });
  await assert.rejects(f.bridge.connect(), error => error.code === 'REMOTE_PROTOCOL_UNSUPPORTED');
  assert.deepEqual(f.calls, []); assert.equal(f.bridge.status().connected, false);
});

test('a different reported product version is inspectable without demanding client version equality', async () => {
  const f = fixture(); f.metadata.runtime.appVersion = '0.9.1'; f.metadata.appVersion = '0.9.1';
  try { await f.bridge.connect(); assert.equal(f.bridge.status().appVersion, '0.9.1'); }
  finally { await f.bridge.disconnect(); }
});

test('heartbeat updates primary display without clearing approvals or the task projection connection', async () => {
  const f = fixture();
  try {
    await f.bridge.connect();
    const statusCount = f.statuses.length, resets = f.events.filter(event => event.channel === 'execution:reset').length;
    f.bridge.approvals.set('owned_pending', { id: 'owned_pending' });
    const revision = f.bridge.status().identityRevision;
    Object.assign(f.metadata, primary('next_brain')); await f.heartbeat();
    assert.equal(f.bridge.status().primaryBotId, 'next_brain'); assert(f.bridge.status().identityRevision > revision);
    assert.deepEqual(f.bridge.status().bots.filter(bot => bot.isPrimary).map(bot => bot.id), ['next_brain']);
    assert.equal(f.bridge.approvals.size, 1); assert.equal(f.statuses.length, statusCount);
    assert.equal(f.events.filter(event => event.channel === 'execution:reset').length, resets);
    assert(f.events.some(event => event.channel === 'execution:identity'));
    const display = f.bridge.status(); display.runtime.appVersion = '9.9.9'; display.primaryBot.name = 'forged';
    assert.equal(f.bridge.status().appVersion, baseRuntime.appVersion); assert.equal(f.bridge.status().primaryBot.name, 'next_brain');
  } finally { await f.bridge.disconnect(); }
});

for (const change of ['host', 'runtime', 'invalid-runtime']) test('heartbeat closes old control when known ' + change + ' identity changes', async () => {
  const f = fixture();
  try {
    await f.bridge.connect();
    f.bridge.approvals.set('owned_pending', { id: 'owned_pending' });
    if (change === 'host') f.metadata.hostId = 'other_host';
    else if (change === 'runtime') f.metadata.runtime.runtimeId = 'runtime_' + crypto.randomUUID();
    else f.metadata.runtime = { runtimeId: 'not-valid' };
    await assert.rejects(f.heartbeat(), error => ['REMOTE_RUNTIME_CHANGED', 'REMOTE_TARGET_MISMATCH'].includes(error.code));
    assert.equal(f.bridge.status().connected, false); assert.equal(f.bridge.approvals.size, 0);
    assert.equal(f.calls.filter(call => call === 'open').length, 1, 'never reconnect or replay');
    assert.equal(f.calls.filter(call => call === 'close').length, 1);
  } finally { await f.bridge.disconnect(); }
});

test('a restart between describe and session open rejects and closes the new session instead of adopting it', async () => {
  const f = fixture();
  f.client.executionOpen = async () => ({ ok: true, sessionId: 'new_session', ...f.metadata,
    runtime: { ...f.metadata.runtime, runtimeId: 'runtime_' + crypto.randomUUID() } });
  await assert.rejects(f.bridge.connect(), error => error.code === 'REMOTE_RUNTIME_CHANGED');
  assert.equal(f.bridge.status().connected, false); assert.deepEqual(f.calls, ['close']);
});

test('a heartbeat cannot change the displayed version by omitting a previously known runtime', async () => {
  const f = fixture();
  try {
    await f.bridge.connect(); delete f.metadata.runtime; f.metadata.appVersion = '1.0.0';
    await assert.rejects(f.heartbeat(), error => error.code === 'REMOTE_RUNTIME_CHANGED');
    assert.equal(f.bridge.status().connected, false);
    assert.equal(f.calls.filter(call => call === 'open').length, 1);
  } finally { await f.bridge.disconnect(); }
});

test('late heartbeat cannot publish a new identity after credentials change', async () => {
  const f = fixture();
  try {
    await f.bridge.connect(); let finish;
    f.client.executionHeartbeat = () => new Promise(resolve => { finish = resolve; });
    const pending = f.heartbeat(); await turn(); f.client.token = 'rotated';
    finish({ ok: true, ...f.metadata, ...primary('late_brain') });
    await assert.rejects(pending, error => error.code === 'REMOTE_DISCONNECTED');
    assert.equal(f.bridge.status().primaryBotId, 'node_brain');
    assert.equal(f.events.filter(event => event.channel === 'execution:identity').length, 0);
  } finally { await f.bridge.disconnect(); }
});
