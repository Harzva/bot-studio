'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');
const { AgentWorkspaceService } = require('../src/agent-workspace-service');

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

// Only this owned child is executed. It reads/writes its fixture log and native
// session counter, not provider settings, login files, keys or user homes.
function fixtureAgent() {
  const fs = require('node:fs'), readline = require('node:readline');
  const id = process.env.OWNED_PROVIDER, log = process.env.OWNED_ACP_LOG;
  const record = value => fs.appendFileSync(log, JSON.stringify({ provider: id, pid: process.pid, ...value }) + '\n');
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const reply = (request, result) => send({ id: request.id, result });
  let session, waiting;
  record({ type: 'start', args: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME });
  // The runtime sends cancel immediately before terminating its owned process.
  // Let this fixture consume the already-written RPC before graceful SIGTERM
  // exit; the test checks process reaping, not an unpromised stdin EOF path.
  process.on('SIGTERM', () => { record({ type: 'terminated' }); setTimeout(() => process.exit(0), 40); });
  function complete(request, text, stopReason = 'end_turn') {
    send({ method: 'session/update', params: { sessionId: session, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }
    } } });
    reply(request, { stopReason });
  }
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.id === 'owned-permission' && !request.method) {
      record({ type: 'permission-result', outcome: request.result?.outcome });
      if (request.result?.outcome?.optionId === 'allow-once') record({ type: 'effect-applied' });
      complete(waiting, request.result?.outcome?.optionId === 'allow-once' ? 'owned allowed' : 'owned denied');
      return;
    }
    record({ type: request.method, sessionId: request.params?.sessionId });
    if (request.method === 'initialize') reply(request, { protocolVersion: process.env.OWNED_BAD_INIT === '1' ? 2 : 1,
      agentInfo: { name: id, version: '1.0.0' }, agentCapabilities: { loadSession: true } });
    else if (request.method === 'session/new') {
      record({ type: 'new-input', cwd: request.params.cwd, mcpServers: request.params.mcpServers });
      let counter = 0;
      try { counter = Number(fs.readFileSync(process.env.OWNED_NATIVE_STATE, 'utf8')); } catch (_) {}
      fs.writeFileSync(process.env.OWNED_NATIVE_STATE, String(counter + 1));
      session = id + '-session-' + (counter + 1); reply(request, { sessionId: session });
    } else if (request.method === 'session/load') {
      session = request.params.sessionId;
      send({ method: 'session/update', params: { sessionId: session, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OWNED_HISTORY_REPLAY' }
      } } });
      reply(request, { sessionId: session });
    } else if (request.method === 'session/prompt') {
      const prompt = request.params.prompt.map(v => v.text || '').join('');
      if (prompt === 'wait-for-cancel') { waiting = request; return; }
      if (prompt === 'permission') {
        waiting = request;
        send({ id: 'owned-permission', method: 'session/request_permission', params: { sessionId: session,
          toolCall: { toolCallId: 'owned-call', kind: 'execute', title: 'Owned fixture operation' },
          options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' }] } });
      } else complete(request, id + ':' + prompt);
    } else if (request.method === 'session/cancel') {
      if (waiting) reply(waiting, { stopReason: 'cancelled' });
    } else if (request.id !== undefined) send({ id: request.id, error: { code: -32601, message: 'Owned unsupported method' } });
  }).on('close', () => { record({ type: 'stdin-closed' }); process.exit(0); });
}

async function fixture(t, { badInit = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-workspace-acp-'));
  const home = path.join(dir, 'owned-home'), cwd = path.join(dir, 'owned-bot-work');
  fs.mkdirSync(home, { mode: 0o700 }); fs.mkdirSync(cwd, { mode: 0o700 });
  const log = path.join(dir, 'protocol.jsonl'), specs = {}, bins = {};
  const ids = ['qwen', 'codebuddy'];
  for (const id of ids) {
    specs[id] = { ...structuredClone(native.getSpec(id)), defaultTransport: 'acp' };
    bins[id] = path.join(dir, 'owned-' + id);
    fs.writeFileSync(bins[id], '#!/usr/bin/env node\nprocess.env.OWNED_PROVIDER=' + JSON.stringify(id) +
      ';process.env.OWNED_NATIVE_STATE=' + JSON.stringify(path.join(dir, id + '.counter')) + ';\n(' + fixtureAgent.toString() + ')();\n', { mode: 0o700 });
  }
  const env = { PATH: path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin', HOME: home,
    USERPROFILE: home, OWNED_ACP_LOG: log, OWNED_BAD_INIT: badInit ? '1' : '0' };
  const calls = [], runtimes = [];
  let state = { version: 3, primaryBotId: 'brain', activeId: 'brain', agentWorkspaceRevision: 0,
    bots: [{ id: 'brain', name: 'Original', toolsEnabled: false, messages: [] }], shared: { files: [], skills: [] } };
  let allowed = true, service, executor;
  const runtime = { CATALOG: ids.map(id => specs[id]), getSpec: id => specs[id] || null,
    detectAgents: async () => ids.map(id => ({ id, name: specs[id].name, installed: true, path: bins[id],
      version: 'owned-fixture-1', transports: { cli: !!specs[id].cli, acp: true } })) };
  const options = { dir: path.join(dir, 'workspace'), runtime, env, getState: () => state,
    commitState: next => { state = structuredClone(next); return { ok: true }; }, assertAllowed: () => allowed,
    inspector: async () => { throw new Error('Non-Codex ACP fixture must not probe login or keys'); },
    executeNative: options => { native.checkBeforeExecute(options); calls.push(options); return executor.run(options); } };
  function restart() {
    executor = new AgentRuntime({ dir: path.join(dir, 'native-sessions') }); runtimes.push(executor);
    service = new AgentWorkspaceService(options); return service;
  }
  restart(); await service.onboard();
  t.after(async () => { for (const r of runtimes) await r.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const rows = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(v => JSON.parse(v)) : [];
  const bot = id => state.bots.find(b => b.workspaceBinding && b.agent.id === id);
  async function waitFor(predicate) {
    const until = Date.now() + 5000;
    while (!predicate(rows())) {
      if (Date.now() > until) throw new Error('Owned ACP fixture condition timed out');
      await new Promise(done => setTimeout(done, 10));
    }
  }
  return { dir, home, cwd, bins, calls, runtime, options, bot, rows, waitFor,
    service: () => service, executor: () => executor, state: () => state, restart,
    setAllowed: value => { allowed = value; },
    run(id = 'qwen', extra = {}) {
      const b = bot(id); return service.run({ botId: b.id, spec: runtime.getSpec(id), transport: 'acp',
        model: b.agent.model, prompt: 'OWNED_PROMPT', cwd, sessionKey: 'desktop:' + b.id, timeoutMs: 5000, ...extra });
    } };
}

test('real service binds ACP identities with tools disabled and keeps native sessions across a clean restart', async t => {
  const f = await fixture(t), before = structuredClone(f.bot('qwen'));
  assert.equal(before.agent.transport, 'acp'); assert.equal(before.toolsEnabled, false);
  assert.equal(before.executionLocation, 'local');
  const first = await f.run(), second = await f.run('qwen', { prompt: 'second turn' });
  assert.equal(first.transport, 'acp'); assert.equal(second.sessionId, first.sessionId); assert.equal(second.sessionMode, 'reused');
  assert.equal(first.text, 'qwen:OWNED_PROMPT'); assert.equal(second.text, 'qwen:second turn');
  assert.deepEqual(f.bot('qwen'), before);
  await f.executor().closeAll(); f.restart();
  const restored = await f.run('qwen', { prompt: 'after restart' });
  assert.equal(restored.sessionId, first.sessionId); assert.equal(restored.sessionMode, 'loaded');
  assert.equal(restored.text, 'qwen:after restart'); assert.doesNotMatch(restored.text, /HISTORY_REPLAY/);
  assert.equal(f.rows().filter(r => r.type === 'session/new' && r.provider === 'qwen').length, 1);
  assert.equal(f.rows().filter(r => r.type === 'session/load').length, 1);
  for (const row of f.rows().filter(r => r.type === 'new-input')) assert.deepEqual(row.mcpServers, []);
  const index = fs.readFileSync(path.join(f.dir, 'native-sessions', 'agent-sessions.json'), 'utf8');
  assert.doesNotMatch(index, /OWNED_PROMPT|after restart|HOME|protocol\.jsonl/);
});

test('transport/provider/model overrides fail before another native process or CLI fallback starts', async t => {
  const f = await fixture(t);
  for (const extra of [{ transport: 'cli' }, { transport: 'http' }, { agentId: 'codebuddy' }, { spec: f.runtime.getSpec('codebuddy') }, { model: 'unconfirmed-model' }]) {
    await assert.rejects(f.run('qwen', extra));
  }
  assert.equal(f.rows().length, 0); assert.equal(f.calls.length, 0);
  await f.run('qwen', { bin: '/untrusted/alternate', env: { HOME: '/untrusted/home' } });
  assert.equal(f.calls[0].bin, fs.realpathSync(f.bins.qwen)); assert.equal(f.calls[0].env.HOME, f.home);
  assert.deepEqual(f.rows().find(r => r.type === 'start').args, ['--acp']);
  assert(f.rows().every(r => r.provider === 'qwen'));
});

test('incompatible ACP handshake never downgrades transport or attempts a second provider', async t => {
  const f = await fixture(t, { badInit: true });
  await assert.rejects(f.run('qwen'), /ACP/);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].transport, 'acp');
  assert.equal(f.rows().filter(r => r.type === 'start').length, 1);
  assert.equal(f.rows().filter(r => r.type === 'session/prompt').length, 0);
  assert(f.rows().every(r => r.provider === 'qwen'));
});

test('cancel reaches and reaps the owned ACP process, then a later turn recovers only the same provider', async t => {
  const f = await fixture(t), controller = new AbortController();
  const pending = f.run('qwen', { prompt: 'wait-for-cancel', signal: controller.signal });
  const rejected = assert.rejects(pending);
  await f.waitFor(rows => rows.some(r => r.type === 'session/prompt')); controller.abort(); await rejected;
  await f.waitFor(rows => rows.some(r => r.type === 'session/cancel') && rows.some(r => r.type === 'terminated'));
  const firstPid = f.rows().find(r => r.type === 'start').pid;
  assert.throws(() => process.kill(firstPid, 0), { code: 'ESRCH' });
  const next = await f.run('qwen', { prompt: 'continued after cancellation' });
  assert.equal(next.transport, 'acp'); assert.equal(next.text, 'qwen:continued after cancellation');
  assert(f.rows().every(r => r.provider === 'qwen'));
});

test('explicit permission rejection produces no fixture effect and leaves other provider bindings untouched', async t => {
  const f = await fixture(t), other = structuredClone(f.bot('codebuddy')); let asked = 0;
  const result = await f.run('qwen', { prompt: 'permission', onPermission: () => { asked++; return null; } });
  assert.equal(asked, 1); assert.equal(result.text, 'owned denied');
  assert.equal(f.rows().some(r => r.type === 'effect-applied'), false); assert.deepEqual(f.bot('codebuddy'), other);
});

test('an unchanged binding releases only the exact approved ACP option for that turn', async t => {
  const f = await fixture(t); let asked = 0;
  const result = await f.run('qwen', { prompt: 'permission', onPermission: (request, context) => {
    asked++; assert.equal(request.sessionId.startsWith('qwen-session-'), true);
    assert.equal(request.toolCall.toolCallId, 'owned-call'); assert.equal(context.signal.aborted, false);
    return 'allow-once';
  } });
  assert.equal(asked, 1); assert.equal(result.text, 'owned allowed');
  assert.deepEqual(f.rows().filter(r => r.type === 'permission-result').map(r => r.outcome),
    [{ outcome: 'selected', optionId: 'allow-once' }]);
  assert.equal(f.rows().filter(r => r.type === 'effect-applied').length, 1);
});

test('binding, profile, transport or host permission revoked while approval waits cannot release a late allow to ACP', async t => {
  for (const change of ['binding', 'profile', 'transport', 'permission']) {
    const f = await fixture(t), entered = deferred(), answer = deferred();
    const pending = f.run('qwen', { prompt: 'permission', onPermission: () => { entered.resolve(); return answer.promise; } });
    await entered.promise;
    if (change === 'binding') f.bot('qwen').agent.id = 'codebuddy';
    else if (change === 'profile') f.bot('qwen').workspaceBinding.configRevision = 'changed-during-approval';
    else if (change === 'transport') f.bot('qwen').agent.transport = 'cli';
    else f.setAllowed(false);
    answer.resolve('allow-once'); await Promise.allSettled([pending]);
    assert.equal(f.rows().some(r => r.type === 'permission-result' && r.outcome?.outcome === 'selected'), false,
      change + ' must not release a selected approval response');
    assert.equal(f.rows().some(r => r.type === 'effect-applied'), false, change + ' changed during approval');
  }
});

test('cancellation during a permission dialog rejects a late allow without a selected protocol response', async t => {
  const f = await fixture(t), entered = deferred(), answer = deferred(), controller = new AbortController();
  const pending = f.run('qwen', { prompt: 'permission', signal: controller.signal,
    onPermission: () => { entered.resolve(); return answer.promise; } });
  const rejected = assert.rejects(pending);
  await entered.promise; controller.abort(); await rejected; answer.resolve('allow-once');
  await new Promise(done => setImmediate(done));
  assert.equal(f.rows().some(r => r.type === 'permission-result' && r.outcome?.outcome === 'selected'), false);
  assert.equal(f.rows().some(r => r.type === 'effect-applied'), false);
  assert.equal(f.rows().filter(r => r.type === 'session/prompt').length, 1);
});
