'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { AgentRuntime } = require('../src/agent-runtime');
const { AcpClient, getSpec } = require('../src/agents');

const unverified = { code: 'KIMI_NATIVE_RESUME_UNVERIFIED' };
const originalSession = 'session_original';
const chunk = (sessionId, sessionUpdate = 'agent_message_chunk') => ({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text: 'history' } } },
});

function clientFixture(response, notifications = []) {
  const updates = [];
  const client = new AcpClient({ spec: getSpec('kimi'), onUpdate: update => updates.push(update) });
  client.capabilities = { loadSession: true };
  client.acpState.applyInitialize({ protocolVersion: 1, agentCapabilities: client.capabilities });
  client.request = async (method, params) => {
    assert.deepEqual({ method, params }, {
      method: 'session/load', params: { sessionId: originalSession, cwd: client.cwd, mcpServers: [] },
    });
    for (const notification of notifications) client.handleLine(JSON.stringify(notification));
    return typeof response === 'function' ? response(client) : response;
  };
  return { client, updates };
}

test('Kimi ACP accepts a matching explicit reply or matching message replay and suppresses historical output', async () => {
  for (const [response, notifications] of [
    [client => ({ sessionId: originalSession, cwd: client.cwd }), []],
    [{}, [chunk(originalSession, 'user_message_chunk'), chunk(originalSession)]],
  ]) {
    const { client, updates } = clientFixture(response, notifications);
    const proof = await client.loadExactSession(originalSession, client.cwd);
    assert.deepEqual(proof, { sessionId: originalSession, cwd: client.cwd, sessionEvidence: 'kimi-acp-session-load' });
    assert.equal(client.snapshot().session.id, originalSession);
    assert.deepEqual(updates, []);
  }
});

test('Kimi ACP refuses unrelated replies and replay or an acknowledgment without identity evidence', async () => {
  for (const [response, notifications] of [
    [{}, []],
    [{}, [chunk(originalSession, 'tool_call')]],
    [{ sessionId: 'unrelated' }, [chunk(originalSession)]],
    [{ cwd: path.join(process.cwd(), 'other') }, [chunk(originalSession)]],
    [client => ({ sessionId: originalSession, cwd: client.cwd }), [chunk('unrelated'), chunk(originalSession)]],
  ]) {
    const { client, updates } = clientFixture(response, notifications);
    await assert.rejects(client.loadExactSession(originalSession, client.cwd), unverified);
    assert.equal(client.sessionId, null);
    assert.deepEqual(updates, []);
  }
});

function runtimeFixture(t, { supportsLoad = true, load } = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-kimi-resume-')));
  const events = [], runtimes = [];
  class FixtureClient {
    constructor({ onUpdate }) { this.onUpdate = onUpdate; }
    async start() { events.push('start'); this.started = true; }
    async initialize() { events.push('initialize'); return { agentCapabilities: { loadSession: supportsLoad } }; }
    async loadExactSession(sessionId, cwd) {
      events.push(['load', sessionId, cwd]);
      this.onUpdate({ text: 'historical text' });
      await load?.();
      return { sessionId, cwd, sessionEvidence: 'kimi-acp-session-load' };
    }
    async newSession() { events.push('new'); throw new Error('Native continuation must not create a new session'); }
    async prompt(sessionId, prompt) {
      events.push(['prompt', sessionId, prompt]);
      this.onUpdate({ text: 'current output' });
      return { stopReason: 'end_turn' };
    }
    async close() { this.closed = true; }
    cancel() {}
  }
  const open = () => {
    const runtime = new AgentRuntime({ dir: directory, AcpClient: FixtureClient });
    runtimes.push(runtime);
    return runtime;
  };
  t.after(async () => {
    for (const runtime of runtimes) await runtime.closeAll();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const opts = { cwd: directory, spec: getSpec('kimi'), bin: process.execPath, transport: 'acp', sessionKey: 'project:resume',
    env: { ...process.env, KIMI_CODE_HOME: path.join(directory, 'original-account') },
    nativeResume: { sessionId: originalSession, cwd: directory }, verifyNativeResume: () => true, prompt: 'continue',
    onSession: proof => events.push(['confirmed', proof.sessionId, proof.cwd, proof.sessionEvidence]),
    onDispatch: () => events.push('dispatch'),
  };
  return { events, directory, open, opts };
}

test('runtime verifies exact Kimi identity before sending and reloads it after restart', async t => {
  const { opts, events, directory, open } = runtimeFixture(t);
  const runtime = open();
  const first = await runtime.run(opts);
  assert.equal(first.sessionMode, 'loaded');
  assert.equal(first.sessionEvidence, 'kimi-acp-session-load');
  assert.equal(first.cwd, directory);
  assert.equal(first.text, 'current output');
  assert.deepEqual(events, ['start', 'initialize', ['load', originalSession, directory],
    ['confirmed', originalSession, directory, 'kimi-acp-session-load'], 'dispatch', ['prompt', originalSession, 'continue']]);
  const second = await runtime.run(opts);
  assert.equal(second.sessionMode, 'reused');
  assert.equal(events.filter(event => event[0] === 'load').length, 1);
  await runtime.closeAll();

  const reopened = open();
  const { nativeResume, verifyNativeResume, ...ordinary } = opts;
  await assert.rejects(reopened.run(ordinary), unverified);
  await assert.rejects(reopened.run({ ...opts, env: { ...opts.env, KIMI_CODE_HOME: path.join(directory, 'other') } }), unverified);
  await assert.rejects(reopened.run({ ...opts, nativeResume: { ...nativeResume, sessionId: 'unrelated' } }), unverified);
  assert.equal(events.filter(event => event[0] === 'prompt').length, 2);
  assert.equal((await reopened.run(opts)).sessionMode, 'loaded');
  assert.equal(events.filter(event => event[0] === 'load').length, 2);
});

test('runtime refuses native Kimi continuation after loss of verification or load failure, with no fallback', async t => {
  let live = true;
  const lost = runtimeFixture(t, { load: () => { live = false; } });
  await assert.rejects(lost.open().run({ ...lost.opts, verifyNativeResume: () => live }), { code: 'HOST_DENIED' });
  assert.deepEqual(lost.events, ['start', 'initialize', ['load', originalSession, lost.directory]]);

  const rejected = runtimeFixture(t, { load: () => { throw Object.assign(new Error('rejected'), unverified); } });
  await assert.rejects(rejected.open().run(rejected.opts), unverified);
  assert.deepEqual(rejected.events, ['start', 'initialize', ['load', originalSession, rejected.directory]]);

  const unsupported = runtimeFixture(t, { supportsLoad: false });
  const runtime = unsupported.open();
  await assert.rejects(runtime.run(unsupported.opts), unverified);
  assert.deepEqual(unsupported.events, ['start', 'initialize']);
  await assert.rejects(runtime.run({ ...unsupported.opts, transport: 'cli' }), unverified);
  await assert.rejects(runtime.run({ ...unsupported.opts, nativeResume: { sessionId: originalSession, cwd: path.dirname(unsupported.directory) } }), unverified);
  await assert.rejects(runtime.run({ ...unsupported.opts, verifyNativeResume: async () => true }), { code: 'ASYNC_EXECUTION_GUARD' });
  assert.deepEqual(unsupported.events, ['start', 'initialize']);
});
