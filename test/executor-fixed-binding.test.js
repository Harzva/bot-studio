'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorCatalog, executorBindingFromBot, assertFixedExecutorSelection } = require('../src/executor-catalog');

function fixture(bot = { id: 'a', harness: 'dsh', model: 'm1', agent: null }) {
  let state = { bots: [structuredClone(bot)] }, preparations = 0, drains = 0, commits = 0;
  const catalog = {
    bindingForBot: b => ({ executorId: b.agent?.id ? 'agent:' + b.agent.id : b.harness,
      transport: b.agent?.transport, model: b.agent?.model || b.model || '' }),
    preflight: async request => { preparations++; return { id: request.executorId, kind: 'api', transport: null,
      agent: null, harness: request.executorId, model: request.model }; }
  };
  const service = new ExecutorService({ catalog, getState: () => state, commitState: next => { state = structuredClone(next); commits++; return { ok: true }; },
    authorize: () => true, checkpoint: async () => ({ version: 1 }), closeSessions: async () => { drains++; } });
  return { service, state: () => state, counts: () => ({ preparations, drains, commits }) };
}
const update = value => ({ botId: 'a', executorId: 'dsh', expectedRevision: 0, requestId: 'owned', ...value });

test('cross-executor switch and historical cross-switch duplicate fail before preflight or mutation', async () => {
  const x = fixture(), before = structuredClone(x.state());
  await assert.rejects(x.service.switch(update({ executorId: 'pi' })), { code: 'EXECUTOR_FIXED_BINDING' });
  assert.deepEqual(x.counts(), { preparations: 0, drains: 0, commits: 0 }); assert.deepEqual(x.state(), before);
  const receipt = { requestId: 'owned', from: 'legacy', to: 'dsh', inputHash: require('node:crypto').createHash('sha256').update(JSON.stringify(update())).digest('hex') };
  const y = fixture({ id: 'a', harness: 'dsh', model: 'm1', agent: null, executorState: { status: 'idle', switchReceipt: receipt } });
  await assert.rejects(y.service.switch(update()), { code: 'EXECUTOR_FIXED_BINDING' });
  assert.equal(y.state().bots[0].executorState.switchReceipt.from, 'legacy'); assert.deepEqual(y.counts(), { preparations: 0, drains: 0, commits: 0 });
});

test('same-executor model update keeps executor generation and does not substitute the model when omitted', async () => {
  const x = fixture();
  const changed = await x.service.switch(update({ model: 'm2' }));
  assert.equal(changed.binding.executorId, 'dsh'); assert.equal(changed.binding.model, 'm2');
  assert.equal(changed.binding.generation, 0); assert.equal(changed.binding.revision, 1);
  const unchanged = await x.service.switch(update({ expectedRevision: 1, requestId: 'next' }));
  assert.equal(unchanged.binding.model, 'm2'); assert.equal(unchanged.binding.generation, 0);
});

test('single-run executor and transport overrides fail before preflight, persistence or execution', async () => {
  for (const conflict of [{ executorId: 'pi' }, { transport: 'cli' }, { codexHomeId: 'abcdef012345' }]) {
    const x = fixture(); let executed = false;
    await assert.rejects(x.service.run({ botId: 'a', ...conflict }, async () => { executed = true; return {}; }), { code: 'EXECUTOR_FIXED_BINDING' });
    assert.equal(executed, false); assert.deepEqual(x.counts(), { preparations: 0, drains: 0, commits: 0 });
  }
});

test('legacy binding is inferred only from valid explicit historical executor, never the global default', () => {
  for (const bot of [{ id: 'none', model: 'm' }, { id: 'empty', harness: '', model: 'm' },
    { id: 'bad', harness: 'not-a-harness', model: 'm' }, { id: 'bad-model', harness: 'dsh', model: 42 },
    { id: 'bad-agent', harness: 'dsh', agent: {} }, { id: 'unknown', agent: { id: 'not-installed-id' } },
    { id: 'missing-home', agent: { id: 'codex', transport: 'appserver' } }]) {
    assert.throws(() => executorBindingFromBot(bot), { code: 'EXECUTOR_BINDING_INVALID' });
  }
  assert.deepEqual(executorBindingFromBot({ harness: 'legacy', model: 'm' }), { executorId: 'legacy', model: 'm' });
  const catalog = new ExecutorCatalog({ resolveApiBinding: () => ({ executorId: 'pi', model: 'm' }) });
  assert.throws(() => catalog.bindingForBot({ harness: 'dsh', model: 'm' }), { code: 'EXECUTOR_BINDING_INVALID' });
});

test('persisted binding conflicts and entry overrides reject; matching configuration stays valid', () => {
  const bot = { harness: 'dsh', model: 'm', executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'm', revision: 2, generation: 1 } };
  assert.equal(executorBindingFromBot(bot).executorId, 'dsh');
  assert.throws(() => executorBindingFromBot({ ...bot, harness: 'pi' }), { code: 'EXECUTOR_BINDING_INVALID' });
  assert.throws(() => executorBindingFromBot({ ...bot, agent: { id: 'codex', transport: 'cli' } }), { code: 'EXECUTOR_BINDING_INVALID' });
  const bound = { ...bot.executorBinding, codexHomeId: 'abcdef012345', codexHomeIdentity: '1:2' };
  assert.doesNotThrow(() => assertFixedExecutorSelection(bound, { executorId: 'dsh', model: 'other' }));
  for (const selection of [{ executorId: 'pi' }, { transport: 'cli' }, { codexHomeId: '000000000000' }, { codexHomeIdentity: '1:3' }]) {
    assert.throws(() => assertFixedExecutorSelection(bound, selection), { code: 'EXECUTOR_FIXED_BINDING' });
  }
});

test('new Bot creation persists the chosen executor and rejects substituted preflight before saving', async () => {
  const { BotCreationService } = require('../src/bot-creation-service');
  let state = { bots: [] }, substituted = false, commits = 0;
  const service = new BotCreationService({ getState: () => state, ensureSpace: () => {},
    commitState: next => { commits++; state = structuredClone(next); return { ok: true }; },
    executorCatalog: { preflight: async input => ({ id: substituted ? 'pi' : input.executorId, transport: null,
      kind: 'api', harness: substituted ? 'pi' : input.executorId, model: input.model, agent: null }) } });
  const created = await service.create({ name: 'fixed', executorId: 'dsh', model: 'm', requestId: 'one' });
  assert.equal(created.state.bots[0].executorBinding.executorId, 'dsh');
  assert.equal(created.state.bots[0].executorBinding.model, 'm');
  substituted = true;
  await assert.rejects(service.create({ name: 'other', executorId: 'dsh', model: 'm', requestId: 'two' }), { code: 'EXECUTOR_BINDING_INVALID' });
  assert.equal(commits, 1); assert.equal(state.bots.length, 1);
});
