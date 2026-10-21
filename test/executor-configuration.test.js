'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AgentRuntime } = require('../src/agent-runtime');
const { ExecutorConfiguration } = require('../src/executor-configuration');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorDispatch } = require('../src/executor-dispatch');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-executor-config-')), log = path.join(dir, 'wire.jsonl');
  const spec = { id: 'owned', name: 'Owned fixture', bin: 'owned', acp: { args: [path.join(__dirname, 'fake-agent.js'), 'acp'] } };
  let state = { bots: [{ id: 'owned', agent: { id: 'owned', transport: 'acp', model: '' }, permissionRevision: 0 }] }, allowed = true;
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [spec], getSpec: () => spec,
    detectAgents: async () => [{ id: 'owned', installed: true, path: process.execPath }] } });
  const runtime = new AgentRuntime({ dir, clientOptions: { env: { ...process.env, FAKE_AGENT_ACP_CONFIG: '1', FAKE_AGENT_FAST: '1', FAKE_AGENT_LOG: log } } });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const executor = new ExecutorService({ catalog, getState: () => state, commitState: next => { state = next; return { ok: true }; },
    checkpoint: async () => ({}), authorize: () => allowed, closeSessions: async () => runtime.closeAll() });
  const service = new ExecutorConfiguration({ executor, runtime, dispatch: new ExecutorDispatch(), getBot: id => state.bots.find(bot => bot.id === id),
    getSpec: () => spec, ensureSpace: () => dir, assertAllowed: () => { if (!allowed) throw Object.assign(Error('denied'), { code: 'DENIED' }); } });
  return { service, executor, runtime, state: () => state, deny: () => { allowed = false; },
    events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
}

test('host discovery is passive and explicit initialize shares real executor lease and session', async t => {
  const f = fixture(t), before = f.service.snapshot('owned');
  assert.equal(before.initialized, false); assert.deepEqual(before.modelOptions, []); assert.deepEqual(f.events(), []);
  const result = await f.service.initialize({ botId: 'owned', expectedRevision: 0 });
  assert.equal(result.initialized, true); assert.equal(result.protocol, 1); assert.equal(result.authentication, 'unknown');
  assert.deepEqual(result.modelOptions, [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }]);
  assert.equal(result.binding.revision, 1);
  assert.equal(f.executor.inspect('owned').state.status, 'idle');
  await f.service.initialize({ botId: 'owned', expectedRevision: 1 });
  assert.equal(f.events().filter(row => row.method === 'session/new').length, 1);
  assert.equal(f.events().filter(row => row.method === 'session/prompt').length, 0);
  assert.ok(!JSON.stringify(result).includes('sess_fake_'), 'native session IDs are not needed by the model picker');
});

test('host rejects stale revision, unknown outcomes and untrusted process arguments before launch', async t => {
  const f = fixture(t);
  await assert.rejects(f.service.initialize({ botId: 'owned', expectedRevision: 1 }), { code: 'EXECUTOR_STALE_REVISION' });
  await assert.rejects(f.service.initialize({ botId: 'owned', expectedRevision: 0, bin: '/arbitrary' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  f.state().bots[0].executorState = { status: 'unknown', runId: 'old-run' };
  await assert.rejects(f.service.initialize({ botId: 'owned', expectedRevision: 0 }), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  f.deny(); assert.throws(() => f.service.snapshot('owned'), { code: 'DENIED' });
  assert.deepEqual(f.events(), []);
});

test('inactive or changed generation does not expose old session model options', async t => {
  const f = fixture(t);
  await f.service.initialize({ botId: 'owned', expectedRevision: 0 });
  f.state().bots[0].executorBinding.generation++;
  assert.deepEqual(f.service.snapshot('owned').modelOptions, []);
  f.state().bots[0].executorBinding.generation--;
  await f.runtime.reset('desktop:owned:executor:agent:owned:0');
  assert.equal(f.service.snapshot('owned').initialized, false);
  assert.deepEqual(f.service.snapshot('owned').modelOptions, []);
});
