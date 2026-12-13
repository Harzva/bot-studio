'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { executorApiSources, listExecutorModels } = require('../src/executor-model-discovery');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { BotCreationService } = require('../src/bot-creation-service');
const { ExecutorDispatch, validateApiExecutorResult } = require('../src/executor-dispatch');
const { runAgentTools } = require('../src/agent-driver');
const { ChatGPTPlanHost } = require('../src/chatgpt-plan-host');
const plan = require('../src/chatgpt-plan-provider');
const account = '123456789abc';
const providerId = plan.PREFIX + account;
const model = 'fixture-model';
const source = { kind: 'chatgpt-plan', accountId: account, authorizationIdentity: 'a'.repeat(64), authEpoch: 1 };
const row = { id: account, providerId, label: '个人测试账号', status: 'connected', planEnabled: true, welcomeSeen: true };
const config = { view: () => ({ profiles: [{ id: 'regular', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', hasKey: true }] }) };

test('only eligible independent subscription accounts appear as model sources', () => {
  const bot = { id: 'owner', providerId: 'regular', executionLocation: 'local' };
  const input = [row, { ...row }, { ...row, id: '111111111111' },
    { ...row, id: '222222222222', providerId: plan.PREFIX + '222222222222', codexHomeId: 'home' },
    { ...row, id: '333333333333', providerId: plan.PREFIX + '333333333333', requiresSignIn: true },
    { ...row, id: '444444444444', providerId: plan.PREFIX + '444444444444', planEnabled: false },
    { ...row, id: '555555555555', providerId: plan.PREFIX + '555555555555', welcomeSeen: false }];
  const result = executorApiSources(bot, { executorId: 'dsh' }, config, { planAccounts: input });
  assert.deepEqual(result.options.map(x => x.id), ['regular', providerId, plan.PREFIX + '555555555555']);
  assert.equal(result.options[1].kind, 'chatgpt-plan');
  assert.equal(result.options[2].kind, 'chatgpt-plan');
  assert.deepEqual(Object.keys(result.options[1]).sort(), ['id', 'kind', 'label']);
  const remote = executorApiSources({ ...bot, executionLocation: 'remote' }, { executorId: 'dsh' }, config, { planAccounts: input });
  assert(!remote.options.some(x => x.kind === 'chatgpt-plan'));
  const unavailable = executorApiSources({ ...bot, providerId }, { executorId: 'dsh' }, config);
  assert.equal(unavailable.current.kind, 'chatgpt-plan');
  assert.equal(unavailable.currentId, providerId);
});

function catalogFixture() {
  const bot = { id: 'owner', providerId: 'regular', executionLocation: 'local', model, settingsRevision: 0 };
  const binding = { executorId: 'legacy', revision: 0, generation: 0, model, transport: null };
  let queries = 0;
  const deps = { getBot: () => bot, inspect: () => ({ botId: bot.id, binding }),
    getProvider: () => assert.fail('ordinary API route must not be used'),
    resolveSource: () => assert.fail('ordinary source must not be used'),
    listModels: () => assert.fail('ordinary model discovery must not be used'),
    listPlanModels: async id => { queries++; assert.equal(id, account); return { accountId: id, models: [{ id: model, name: 'Fixture' }, { id: 'auto' }, { id: model }] }; }
  };
  const request = { botId: bot.id, executorId: binding.executorId, expectedRevision: 0, providerId };
  return { bot, binding, deps, request, queries: () => queries, run: () => listExecutorModels(request, deps) };
}
test('model discovery uses only the chosen account and returns a deduplicated bounded model list', async () => {
  const f = catalogFixture(), result = await f.run();
  assert.equal(result.providerId, providerId);
  assert.deepEqual(result.models.map(x => x.id), [model]);
  assert.equal(result.preferredModel, model);
  assert.equal(f.queries(), 1);
  assert.equal(f.bot.providerId, 'regular');
});
test('wrong account, stale binding and unsupported location cannot publish a model catalog', async () => {
  const f = catalogFixture();
  f.deps.listPlanModels = async () => ({ accountId: 'ffffffffffff', models: [{ id: model }] });
  await assert.rejects(f.run(), { code: 'EXECUTOR_MODELS_CHANGED' });
  f.deps.listPlanModels = async () => { f.bot.settingsRevision++; return { accountId: account, models: [{ id: model }] }; };
  await assert.rejects(f.run(), { code: 'EXECUTOR_MODELS_CHANGED' });
  f.bot.executionLocation = 'remote';
  f.deps.listPlanModels = async () => assert.fail('remote account lookup must not occur');
  await assert.rejects(f.run(), { code: 'EXECUTOR_SOURCE_UNAVAILABLE' });
});

function serviceFixture() {
  let state = { bots: [] };
  const commit = next => { state = structuredClone(next); return { ok: true }; };
  const catalog = new ExecutorCatalog({ checkApi: async (_input, { bot }) => plan.reserved(bot?.providerId) ? { ok: true, modelSource: source } : true });
  const creation = new BotCreationService({ executorCatalog: catalog, getState: () => state, commitState: commit });
  const service = new ExecutorService({ catalog, getState: () => state, commitState: commit, authorize: () => true,
    checkpoint: () => ({}), prepareApiSource: async () => () => {} });
  const dispatch = new ExecutorDispatch();
  return { catalog, creation, service, dispatch, state: () => state };
}
test('creation and ordinary ExecutorService lease retain one account identity and one completion receipt', async () => {
  const f = serviceFixture();
  const created = await f.creation.create({ name: 'Fixture', executorId: 'legacy', model, providerId, requestId: 'create-fixture' });
  const bot = f.state().bots.find(b => b.id === created.botId);
  assert.equal(bot.providerId, providerId);
  assert.deepEqual(bot.executorBinding.modelSource, plan.sourceBinding(source));
  assert.equal(bot.routingPolicy.fallbackEnabled, false);
  let modelCalls = 0;
  // Only a deterministic host stub; no subscription network or credential store.
  const host = { runDirectAgent: async req => {
    assert.deepEqual(req.expectedSource, source);
    assert.equal(req.accountId, account);
    assert.equal(req.model, model);
    return req.executeDriver({ ...req.options, callModel: async () => { modelCalls++; req.assertCurrent(); return { message: { content: 'Fixture complete' } }; } }, req.driver);
  } };
  const result = await f.service.run({ botId: bot.id, runId: 'run-fixture' }, lease => f.dispatch.withLease(lease, async () =>
    validateApiExecutorResult(await plan.runLeasedProviderTask({ lease, dispatch: f.dispatch, engine: 'legacy', host, runDriver: runAgentTools,
      options: { botId: bot.id, planConversation: plan.PERSONAL_CHAT, allowedTools: [], messages: [{ role: 'user', content: 'test' }], callModel: () => assert.fail('old provider') } }))));
  assert.equal(result.text, 'Fixture complete');
  assert.equal(modelCalls, 1);
  assert.equal(result.executorReceipt.execution.modelSourceKind, 'chatgpt-plan');
  assert.equal(f.service.inspect(bot.id).state.status, 'idle');
});
test('an existing API Bot can explicitly bind and unbind a source through the same versioned service', async () => {
  const f = serviceFixture();
  const id = (await f.creation.create({ name: 'Existing', executorId: 'legacy', model: 'ordinary' })).botId;
  const old = f.service.binding(id);
  const changed = await f.service.switch({ botId: id, executorId: 'legacy', model, providerId, expectedRevision: old.revision, requestId: 'switch-plan' });
  assert.equal(changed.binding.modelSource.accountId, account);
  assert.equal(f.state().bots.find(b => b.id === id).providerId, providerId);
  await assert.rejects(f.service.switch({ botId: id, executorId: 'legacy', model, providerId, expectedRevision: old.revision, requestId: 'stale-switch' }), { code: 'EXECUTOR_STALE_REVISION' });
  const returned = await f.service.switch({ botId: id, executorId: 'legacy', model: 'ordinary', providerId: 'regular', expectedRevision: changed.binding.revision, requestId: 'switch-api' });
  assert.equal(returned.binding.modelSource, undefined);
});
test('connected subscription preflight proceeds without a first-use notice gate even for legacy welcomeSeen:false rows', async () => {
  const owner = { load: async () => true, direct: { assertAccount: () => ({ id: account, status: 'connected', planEnabled: true, welcomeSeen: false }) },
    auth: { access: async () => source, assertAccess() {},
      models: async () => ({ accountId: account, models: [{ id: model }] }) } };
  const prepared = await ChatGPTPlanHost.prototype.prepareDirectSource.call(owner, providerId, model);
  assert.equal(prepared.modelSource.kind, 'chatgpt-plan');
  assert.equal(prepared.modelSource.accountId, account);
  assert.doesNotThrow(() => prepared.assertCurrent());
});
test('unapproved entry and disabled tool policy do not reach the subscription host', async () => {
  const f = serviceFixture();
  const id = (await f.creation.create({ name: 'Fixture', executorId: 'legacy', model, providerId })).botId;
  for (const [index, extra] of [{ planConversation: true }, { planConversation: plan.PERSONAL_CHAT, allowedTools: ['files_write'] }].entries()) {
    await assert.rejects(f.service.run({ botId: id, runId: 'denied-' + index }, lease => f.dispatch.withLease(lease, () =>
      plan.runLeasedProviderTask({ lease, dispatch: f.dispatch, engine: 'legacy',
        host: { runDirectAgent: () => assert.fail('unadmitted host call') }, runDriver: runAgentTools,
        options: { botId: id, allowedTools: [], ...extra } }))), { code: 'CHATGPT_DIRECT_ROUTE_UNSUPPORTED' });
    assert.equal(f.service.inspect(id).state.status, 'idle');
  }
});

test('subscription preflight rejects a foreign catalog and rechecks cancellation before model discovery', async () => {
  const controller = new AbortController();
  let lookups = 0;
  const owner = { load: async () => true, direct: { assertAccount: () => row },
    auth: { access: async () => source, assertAccess() {},
      models: async () => { lookups++; return { accountId: 'ffffffffffff', models: [{ id: model }] }; } } };
  const prepare = () => ChatGPTPlanHost.prototype.prepareDirectSource.call(owner, providerId, model, controller.signal);
  await assert.rejects(prepare(), { code: 'CHATGPT_ACCOUNT_CHANGED' });
  owner.auth.access = async () => { controller.abort(); return source; };
  await assert.rejects(prepare(), { name: 'AbortError' });
  assert.equal(lookups, 1);
});

test('a lease prepared for another model never reaches either provider', async () => {
  const binding = { model, modelSource: plan.sourceBinding(source), transport: null, executorId: 'legacy' };
  const lease = { binding, guard() {}, bot: { id: 'owner', providerId, model, executorBinding: binding },
    prepared: { id: 'legacy', kind: 'api', model: 'other-model', modelSource: source } };
  const unexpected = () => assert.fail('no request should be sent');
  await assert.rejects(plan.runLeasedProviderTask({ lease, engine: 'legacy',
    host: { runDirectAgent: unexpected }, runDriver: unexpected, dispatch: { api: unexpected, markPreDispatchNotSent() {} },
    options: { botId: 'owner', planConversation: plan.PERSONAL_CHAT, allowedTools: [] } }), { code: 'CHATGPT_DIRECT_ROUTE_UNSUPPORTED' });
});

for (const scenario of ['catalog-stop', 'stale-attempt', 'forged-error', 'after-driver-entry',
  'after-model-send', 'tool-boundary', 'tampered-checkpoint', 'cleanup-failure', 'internal-stop',
  'foreign-error', 'harness-start', 'unobserved', 'turn-reported', 'new-binding', 'commit-failure', 'long-run']) {
  test('subscription stop evidence stays bound to one pre-driver attempt: ' + scenario, async () => {
    const { ChatGPTPlanDirectRuntime } = require('../src/chatgpt-plan-direct');
    const f = serviceFixture(), stop = new AbortController();
    const id = (await f.creation.create({ name: 'Fixture', executorId: 'legacy', model, providerId })).botId;
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    let models = 0, entries = 0, requests = 0;
    const auth = {
      snapshot: () => ({ accounts: [row] }),
      access: async () => ({ ...source, accessToken: 'local-fixture' }),
      assertAccess() {},
      models: async () => {
        models++;
        if (!scenario.startsWith('after-')) { held.resolve(); await release.promise; }
        if (scenario === 'foreign-error') throw Object.assign(new Error('upstream'), { code: 'ABORTED' });
        return { accountId: account, models: [{ id: model }] };
      }
    };
    const runtime = new ChatGPTPlanDirectRuntime({ auth, check() {}, fetchImpl: async () => {
      requests++; held.resolve(); await release.promise;
      throw Object.assign(new Error('test transport ended'), { code: 'ABORTED' });
    } });
    if (scenario === 'cleanup-failure') f.service.closeSessions = async () => { throw new Error('test cleanup failed'); };
    const host = { runDirectAgent: async request => {
      if (scenario === 'stale-attempt') request.dispatchAttemptId = 'dispatch_wrong';
      const execute = request.executeDriver;
      try {
        return await runtime.run({ ...request, executeDriver: async (...args) => {
          entries++;
          if (scenario === 'after-driver-entry') { held.resolve(); await release.promise; }
          return execute(...args);
        } });
      } catch (error) {
        if (scenario === 'forged-error') throw Object.assign(new Error(error.message), { code: 'ABORTED' });
        throw error;
      }
    } };
    const run = f.service.run({ botId: id, signal: stop.signal, runId: scenario === 'long-run' ? 'long-id-'.repeat(15) : 'stop-' + scenario }, lease =>
      f.dispatch.withLease(lease, () => {
        if (scenario === 'unobserved') lease.dispatch.markUnknown();
        if (scenario === 'turn-reported') lease.options.onExecutionOutcome({ turnId: 'prior-turn' });
        if (scenario === 'harness-start') lease.dispatch.markSent({ kind: 'harness-start' });
        if (scenario === 'tool-boundary') lease.dispatch.markSent({ kind: 'tool-effect' });
        return plan.runLeasedProviderTask({ lease, dispatch: f.dispatch, host, engine: 'legacy', runDriver: runAgentTools,
          options: { botId: id, signal: stop.signal, planConversation: plan.PERSONAL_CHAT, allowedTools: [],
            messages: [{ role: 'user', content: 'Offline stop' }] } });
      }));
    const outcome = run.then(() => assert.fail('stop must not resolve normally'), error => error);
    await Promise.race([held.promise, outcome.then(error => { throw error; })]);
    if (scenario === 'tampered-checkpoint') f.state().bots[0].executorState.dispatch.attemptId = 'other';
    if (scenario === 'internal-stop') await runtime.stopRequests(account);
    if (scenario === 'new-binding') f.state().bots[0].executorBinding.generation++;
    if (scenario === 'commit-failure') f.service.commitState = () => ({ ok: false });
    stop.abort(); release.resolve();
    const failure = await outcome, state = f.state().bots[0].executorState;
    assert.equal(models, 1); assert.equal(requests, scenario === 'after-model-send' ? 1 : 0);
    assert.equal(entries, scenario.startsWith('after-') ? 1 : 0);
    if (scenario === 'catalog-stop' || scenario === 'long-run') {
      assert.equal(failure.code, 'ABORTED'); assert.equal(failure.outcomeUnknown, false);
      assert.equal(state.status, 'idle'); assert.equal(state.effectMayHaveStarted, false);
      assert.equal(state.nativeTerminal.state, 'pending');
      assert.equal(state.nativeTerminal.turnId, undefined);
      assert.equal(state.dispatch.notSentEvidence.businessBytesWritten, false);
      assert.equal(state.dispatch.state, 'not-sent');
      assert.equal(state.dispatch.evidenceRef, 'plan-pre-driver-stop:' + state.dispatch.attemptId);
    } else {
      assert.equal(failure.outcomeUnknown, true);
      if (scenario === 'commit-failure') assert.equal(state.status, 'running');
      else { assert.equal(state.status, 'unknown'); assert.equal(state.effectMayHaveStarted, true); }
      assert.notEqual(state.dispatch.state, 'not-sent');
    }
    assert.equal(runtime.sessions.size, 0);
    await runtime.close();
  });
}
