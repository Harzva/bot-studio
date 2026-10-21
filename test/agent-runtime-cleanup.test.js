'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { AgentRuntime } = require('../src/agent-runtime');
const { ExecutorService } = require('../src/executor-service');
const { sessionBotId } = require('../src/agent-workspace-binding');
const { createProcessOwner, stopOwnedProcesses, hasOwnedProcesses, runAgent } = require('../src/agents');
const FAKE = path.join(__dirname, 'fake-agent.js');
const spec = { id: 'owned', name: 'Owned', bin: process.execPath, cli: { args: [], output: 'text', stdin: true }, acp: { args: [FAKE, 'acp'] } };
const cleanupError = () => Object.assign(Error('owned process has not exited'), { code: 'AGENT_CLEANUP_FAILED' });

// Exercise agents.js's actual ownership and TERM/KILL timeout machinery. No PID
// is supplied, so the simulated refusal cannot signal a real process group.
function child() {
  const value = new EventEmitter();
  Object.assign(value, { exitCode: null, signalCode: null, finished: false, kills: [], stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }) });
  value.kill = signal => { value.kills.push(signal); return true; };
  value.finish = () => {
    if (value.finished) return;
    value.finished = true; value.exitCode = 0; value.stdout.end(); value.stderr.end();
    value.emit('exit', 0, null); value.emit('close', 0, null);
  };
  return value;
}
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-retained-cleanup-'));
  const runtime = new AgentRuntime({ dir });
  const children = [];
  t.after(async () => { children.forEach(value => value.finish()); await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { runtime, dir, child() { const value = child(); children.push(value); return value; },
    options(key, value) { return { sessionKey: key, spec, bin: process.execPath, transport: 'cli', cwd: dir, prompt: 'owned',
      timeoutMs: 10, killGraceMs: 1, spawn: () => value }; } };
}

test('failed one-shot cleanup remains discoverable after rejection and blocks queued/new runs and closeAll', async t => {
  const x = setup(t), stuck = x.child(); let spawns = 0;
  const opts = { ...x.options('desktop:a:executor:owned:0', stuck), spawn: () => { spawns++; return stuck; } };
  const first = x.runtime.run(opts), queued = x.runtime.run(opts);
  const rejected = assert.rejects(queued, { code: 'AGENT_CLEANUP_FAILED' });
  await assert.rejects(first, { code: 'AGENT_CLEANUP_FAILED' }); await rejected;
  assert.equal(spawns, 1); assert.equal(x.runtime.operations.size, 0); assert.equal(x.runtime.sessions.size, 0);
  assert.deepEqual([...x.runtime.sessionKeys()], [opts.sessionKey]); assert.equal(x.runtime.status(opts.sessionKey).cleanupPending, true);
  await assert.rejects(x.runtime.run(opts), { code: 'AGENT_CLEANUP_FAILED' }); assert.equal(spawns, 1);
  await assert.rejects(x.runtime.closeAll(), { code: 'AGENT_CLEANUP_FAILED' });
  assert.ok(x.runtime.sessionKeys().has(opts.sessionKey));
  stuck.finish(); await x.runtime.closeAll(); assert.equal(x.runtime.sessionKeys().size, 0);
});

test('explicit ExecutorService review cannot unlock until retained child exits; another Bot sharing cwd is untouched', async t => {
  const x = setup(t), a = x.child(), b = x.child();
  let state = { bots: ['a', 'b'].map(id => ({ id, agent: { id: 'owned', transport: 'cli', model: '' }, model: 'owned' })) }, dispatches = 0;
  const service = new ExecutorService({
    catalog: { bindingForBot: () => ({ executorId: 'agent:owned', transport: 'cli', model: '' }),
      preflight: async () => ({ id: 'agent:owned', kind: 'native', agent: { id: 'owned', transport: 'cli', model: '' }, transport: 'cli' }) },
    getState: () => state, commitState: next => { state = next; return { ok: true }; }, authorize: () => true,
    checkpoint: async bot => ({ botId: bot.id }),
    closeSessions: async id => { for (const key of x.runtime.sessionKeys()) if (sessionBotId(key) === id) await x.runtime.reset(key); }
  });
  await assert.rejects(service.run({ botId: 'a', runId: 'failed-a' }, () => { dispatches++; return x.runtime.run(x.options('oneshot:a', a)); }), { code: 'AGENT_CLEANUP_FAILED' });
  // B deliberately shares A's cwd: directory equality must not confer ownership.
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const bWork = x.runtime.run({ ...x.options('oneshot:b', b), timeoutMs: 20000, spawn: () => { started(); return b; } });
  bWork.catch(() => {}); await entered;
  const request = { botId: 'a', expectedRevision: 0, runId: 'failed-a', note: 'Checked actual output', confirmed: true };
  await assert.rejects(service.resolveUnknown(request), { code: 'AGENT_CLEANUP_FAILED' });
  assert.equal(service.inspect('a').state.status, 'unknown'); assert.equal(b.kills.length, 0);
  assert.ok(x.runtime.sessionKeys().has('oneshot:a')); assert.equal(dispatches, 1);
  a.finish(); await service.resolveUnknown(request);
  assert.equal(service.inspect('a').state.status, 'idle'); assert.equal(dispatches, 1, 'review never replays work');
  assert.equal(x.runtime.sessionKeys().has('oneshot:a'), false); assert.equal(b.kills.length, 0);
  b.stdout.write('B completed'); b.finish(); assert.equal((await bWork).text, 'B completed');
});

test('ACP close failure keeps its client for repeated reset and forbids a new run while draining', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-acp-cleanup-'));
  let released = false, closeGate = null;
  class Client {
    constructor() { this.started = false; this.closed = false; }
    async start() { this.started = true; }
    async initialize() { return { agentCapabilities: {} }; }
    async newSession() { return 'owned-session'; }
    async prompt() { throw Error('owned prompt failed'); }
    cancel() {}
    async close() { this.closed = true; if (!released) throw cleanupError(); if (closeGate) await closeGate; }
  }
  const runtime = new AgentRuntime({ dir, AcpClient: Client });
  t.after(async () => { released = true; closeGate = null; await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const opts = { sessionKey: 'workspace:w:host:a:bot:instance', spec, transport: 'acp', prompt: 'owned', cwd: dir };
  await assert.rejects(runtime.run(opts), { code: 'AGENT_CLEANUP_FAILED' });
  await assert.rejects(runtime.reset(opts.sessionKey), { code: 'AGENT_CLEANUP_FAILED' });
  assert.ok(runtime.sessions.has(opts.sessionKey));
  released = true; let finish;
  closeGate = new Promise(resolve => { finish = resolve; });
  const resetting = runtime.reset(opts.sessionKey);
  await assert.rejects(runtime.run(opts), { code: 'AGENT_CLEANUP_FAILED' });
  finish(); await resetting; assert.equal(runtime.sessionKeys().size, 0);
});

test('one-shot ACP uses real protocol child processes without saving or resuming a private session', async t => {
  const x = setup(t), log = path.join(x.dir, 'protocol.jsonl');
  const options = { sessionKey: 'oneshot:a', spec, bin: process.execPath, transport: 'acp', cwd: x.dir, prompt: 'owned', timeoutMs: 5000,
    env: { PATH: process.env.PATH, HOME: x.dir, FAKE_AGENT_FAST: '1', FAKE_AGENT_LOG: log, FAKE_AGENT_ECHO: '1' } };
  const first = await x.runtime.runOnce(options), second = await x.runtime.runOnce(options);
  assert.equal(first.sessionMode, 'oneshot'); assert.equal(second.sessionMode, 'oneshot'); assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(x.runtime.sessionKeys().size, 0); assert.deepEqual(Object.keys(x.runtime.saved), []);
  const events = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(row => row.method === 'initialize').length, 2);
  assert.equal(events.filter(row => row.method === 'session/load').length, 0);
});

test('only host-created owner tokens can drain children; empty or foreign tokens cannot act as global cleanup', async () => {
  for (const owner of [undefined, {}, 'bot-a']) {
    await assert.rejects(stopOwnedProcesses(owner), { code: 'AGENT_PROCESS_OWNER_REQUIRED' });
    await assert.rejects(runAgent({ processOwner: owner === undefined ? {} : owner, spec, prompt: 'owned' }), { code: 'AGENT_PROCESS_OWNER_REQUIRED' });
  }
  const owner = createProcessOwner(); assert.equal(hasOwnedProcesses(owner), false);
  assert.deepEqual(await stopOwnedProcesses(owner), { observed: false });
});

test('a reset index-write failure retains the saved session and can finish after storage recovers', async t => {
  const x = setup(t), saved = { sessionId: 'saved', provider: 'owned', cwd: x.dir };
  x.runtime.saved['desktop:a'] = saved;
  const persist = x.runtime.persist.bind(x.runtime); let unavailable = true;
  x.runtime.persist = () => { if (unavailable) throw Object.assign(Error('owned index unavailable'), { code: 'EIO' }); persist(); };
  await assert.rejects(x.runtime.reset('desktop:a'), { code: 'EIO' });
  assert.deepEqual(x.runtime.saved['desktop:a'], saved); assert.ok(x.runtime.sessionKeys().has('desktop:a'));
  unavailable = false; await x.runtime.reset('desktop:a'); assert.equal(x.runtime.sessionKeys().size, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(x.runtime.file, 'utf8')).sessions, {});
});
