'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { listModels } = require('../src/llm');
const { listExecutorModels, executorApiSources, resolveExecutorApiSource, prepareExecutorApiSource } = require('../src/executor-model-discovery');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');

async function server(t, handler) {
  const calls = [], sockets = new Set();
  const instance = http.createServer((request, response) => {
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    handler(request, response);
  });
  instance.on('connection', socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
  });
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    instance.close(resolve);
    for (const socket of sockets) socket.destroy();
  }));
  return { calls, baseUrl: 'http://127.0.0.1:' + instance.address().port + '/v1' };
}
function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

test('real GET models normalizes names and duplicate IDs without any chat request', async t => {
  const fixture = await server(t, (_request, response) => json(response, { data: [
    { id: 'deepseek-flash', name: 'DeepSeek\nFlash', context_window: 131072, max_output_tokens: 8192 },
    { id: 'provider/model', display_name: ' Provider Model ' },
    { id: 'deepseek-flash', name: 'duplicate' }, { id: ' padded' }, { id: '' }, { id: 'control\u0000id' },
    { id: 'x'.repeat(121) }, null, { id: 'long-name', name: 'n'.repeat(200), private: 'must-not-return' }
  ] }));
  const result = await listModels({ apiKey: 'owned-key', baseUrl: fixture.baseUrl });
  assert.deepEqual(result.models.map(({ id, name }) => ({ id, name })), [
    { id: 'deepseek-flash', name: 'DeepSeek Flash' }, { id: 'provider/model', name: 'Provider Model' },
    { id: 'long-name', name: 'n'.repeat(160) }
  ]);
  const flash = result.models.find(model => model.id === 'deepseek-flash');
  assert.equal(flash.contextWindowTokens, 131072);
  assert.equal(flash.maxOutputTokens, 8192);
  assert.equal(flash.capabilitySource, 'provider-catalog');
  assert.equal(result.models.find(model => model.id === 'provider/model').contextWindowTokens, null);
  assert.deepEqual(fixture.calls, [{ method: 'GET', url: '/v1/models', authorization: 'Bearer owned-key' }]);
});

test('404 discovery rejects without a chat fallback and errors redact the credential', async t => {
  const fixture = await server(t, (_request, response) => json(response, { error: { message: 'owned-secret-key rejected' } }, 404));
  await assert.rejects(listModels({ apiKey: 'owned-secret-key', baseUrl: fixture.baseUrl }), error => {
    assert.equal(error.code, 'API_ERROR');
    assert(!error.message.includes('owned-secret-key'));
    return true;
  });
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].url, '/v1/models');
});

test('authenticated redirects are not followed and never deliver the key to their target', async t => {
  const target = await server(t, (_request, response) => json(response, { data: [{ id: 'untrusted' }] }));
  const origin = await server(t, (_request, response) => {
    response.writeHead(302, { Location: target.baseUrl + '/models' }); response.end();
  });
  await assert.rejects(listModels({ apiKey: 'owned-redirect-key', baseUrl: origin.baseUrl }), { code: 'NETWORK' });
  assert.equal(origin.calls.length, 1);
  assert.equal(target.calls.length, 0, 'redirect target receives neither a request nor credentials');
});

test('missing key and invalid URL fail before transport', async () => {
  await assert.rejects(listModels({ baseUrl: 'http://127.0.0.1:1/v1' }), { code: 'NO_KEY' });
  for (const baseUrl of ['file:///tmp/owned', 'https://user:pass@owned.example/v1']) {
    await assert.rejects(listModels({ apiKey: 'owned-key', baseUrl }), { code: 'INVALID_URL' });
  }
});

for (const mode of ['headers', 'body']) {
  test('discovery deadline bounds a stalled ' + mode, async t => {
    const fixture = await server(t, (_request, response) => {
      if (mode === 'body') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.write('{"data":['); }
    });
    await assert.rejects(listModels({ apiKey: 'owned-key', baseUrl: fixture.baseUrl, timeoutMs: 50 }), { code: 'TIMEOUT' });
    assert.equal(fixture.calls.length, 1);
  });
}

test('abort stops a response body and an already aborted signal makes no request', async t => {
  let began;
  const waiting = new Promise(resolve => { began = resolve; });
  const fixture = await server(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.write('{"data":['); began();
  });
  const controller = new AbortController();
  const pending = listModels({ apiKey: 'owned-key', baseUrl: fixture.baseUrl, signal: controller.signal });
  await waiting; controller.abort();
  await assert.rejects(pending, { code: 'ABORTED' });
  await assert.rejects(listModels({ apiKey: 'owned-key', baseUrl: fixture.baseUrl, signal: controller.signal }), { code: 'ABORTED' });
  assert.equal(fixture.calls.length, 1);
});

for (const declared of [true, false]) {
  test('discovery rejects oversized ' + (declared ? 'declared' : 'streamed') + ' response bodies', async t => {
    const fixture = await server(t, (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json', ...(declared ? { 'Content-Length': 4 * 1024 * 1024 + 1 } : {}) });
      response.end('x'.repeat(4 * 1024 * 1024 + 1));
    });
    await assert.rejects(listModels({ apiKey: 'owned-key', baseUrl: fixture.baseUrl }), { code: 'RESPONSE_TOO_LARGE' });
  });
}

for (const [label, data, code] of [
  ['missing array', {}, 'INVALID_RESPONSE'], ['more than 2000 rows', { data: Array.from({ length: 2001 }, () => ({ id: 'duplicate' })) }, 'INVALID_RESPONSE'],
  ['more than 500 usable models', { data: Array.from({ length: 501 }, (_, index) => ({ id: 'model-' + index })) }, 'RESPONSE_TOO_LARGE']
]) {
  test('model inventory bounds reject ' + label, async t => {
    const fixture = await server(t, (_request, response) => json(response, data));
    await assert.rejects(listModels({ apiKey: 'owned-key', baseUrl: fixture.baseUrl }), { code });
  });
}

function hostFixture() {
  const bot = { id: 'owned_bot', providerId: 'owned', model: 'bot-choice', harness: 'dsh', settingsRevision: 0,
    executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'bot-choice', revision: 0, generation: 0 } };
  const state = { bots: [bot] }, calls = [], providers = {
    owned: { profileId: 'owned', baseUrl: 'https://owned.invalid/v1', apiKey: 'owned-private-key', model: 'provider-choice' },
    other: { profileId: 'other', baseUrl: 'https://other.invalid/v1', apiKey: 'other-private-key', model: 'other-choice' }
  };
  const catalog = new ExecutorCatalog({ runtime: { CATALOG: [], getSpec() {}, detectAgents: async () => [] } });
  const executorService = new ExecutorService({ catalog, getState: () => state, commitState: () => ({ ok: true }), checkpoint() {} });
  let open = true, loader = async () => ({ models: [{ id: 'bot-choice', name: 'Bot choice' }, { id: 'provider-choice', name: 'Provider choice' }, { id: 'deepseek-flash', name: 'Flash' }] });
  const options = {
    getBot: id => state.bots.find(row => row.id === id), inspect: id => executorService.inspect(id),
    getProvider: current => providers[current.providerId],
    listModels: async request => { calls.push(request); return loader(request); },
    assertOpen() { if (!open) throw Object.assign(new Error('closed'), { code: 'EXECUTION_CLOSED' }); }
  };
  const request = { botId: bot.id, executorId: 'dsh', expectedRevision: 0 };
  return { bot, state, providers, calls, options, request, load: fn => { loader = fn; }, close: () => { open = false; },
    run: (input = request) => listExecutorModels(input, options) };
}

test('trusted host returns bounded public inventory and chooses only a listed preference', async () => {
  const fixture = hostFixture();
  const result = await fixture.run();
  assert.equal(result.preferredModel, 'bot-choice');
  assert.equal(result.botId, fixture.bot.id);
  assert.equal(result.bindingRevision, 0);
  assert.equal(result.bindingGeneration, 0);
  assert.equal(result.providerId, 'owned');
  assert.deepEqual(fixture.calls, [{ apiKey: 'owned-private-key', baseUrl: 'https://owned.invalid/v1', timeoutMs: 15000 }]);
  const publicBytes = JSON.stringify(result);
  assert(!publicBytes.includes('owned-private-key'));
  assert(!publicBytes.includes('https://owned.invalid'));
  assert(!Object.hasOwn(result, 'apiKey'));
  assert(!Object.hasOwn(result, 'baseUrl'));
  fixture.load(async () => ({ models: [{ id: 'provider-choice', name: 'Provider choice' }] }));
  assert.equal((await fixture.run()).preferredModel, 'provider-choice');
  fixture.load(async () => ({ models: [{ id: 'deepseek-flash', name: 'Flash' }] }));
  assert.equal((await fixture.run()).preferredModel, 'deepseek-flash');
  fixture.load(async () => ({ models: [{ id: 'unlisted-other', name: 'Other' }] }));
  assert.equal((await fixture.run()).preferredModel, '', 'neither saved model nor Flash is invented as an option');
});

test('Magpie preview reads all 74 models without mutating the Bot or accepting unlisted sources', async t => {
  const magpieId = 'magpie_a1b2c3d4e5f67890';
  const deep = 'owned';
  const models = Array.from({ length: 74 }, (_, i) => ({ id: 'route/model-' + i }));
  const gateway = await server(t, (_req, res) => json(res, { data: models }));
  const fixture = hostFixture();
  const byId = {
    [deep]: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'owned-deepseek-key', model: 'bot-choice' },
    [magpieId]: { baseUrl: gateway.baseUrl, apiKey: 'owned-magpie-key', model: 'retired-model' },
    magpie_deadbeef00000000: { baseUrl: 'https://foreign.invalid/v1', apiKey: 'owned-foreign-key' }
  };
  const config = { view: () => ({ profiles: Object.entries(byId).map(([id, row]) =>
    ({ id, name: id, baseUrl: row.baseUrl, hasKey: true })) }),
  effective: id => ({ ...byId[id], profileId: id }) };
  fixture.options.resolveSource = (bot, binding, id) => resolveExecutorApiSource(bot, binding, config, id);
  fixture.options.listModels = listModels;
  const original = structuredClone(fixture.bot);
  const sources = executorApiSources(fixture.bot, fixture.bot.executorBinding, config);
  assert.deepEqual(sources.options.map(row => row.kind), ['deepseek', 'magpie']);
  assert.equal(sources.currentId, deep);
  assert(!JSON.stringify(sources).includes(gateway.baseUrl));
  const result = await fixture.run({ ...fixture.request, providerId: magpieId });
  assert.deepEqual(result.models.map(row => row.id), models.map(row => row.id));
  assert.equal(result.preferredModel, '');
  assert.equal(result.providerId, magpieId);
  assert.deepEqual(fixture.bot, original);
  await assert.rejects(fixture.run({ ...fixture.request, providerId: 'magpie_deadbeef00000000' }), { code: 'EXECUTOR_SOURCE_UNAVAILABLE' });
  const args = { bot: fixture.bot, binding: fixture.bot.executorBinding, providerId: magpieId, model: 'route/model-73' };
  const assertCurrent = await prepareExecutorApiSource(args, { config, listModels });
  assert.equal(gateway.calls.length, 2);
  assert(gateway.calls.every(call => call.method === 'GET' && call.authorization === 'Bearer owned-magpie-key'));
  assertCurrent();
  byId[magpieId].apiKey = 'rotated-fixture-key';
  assert.throws(assertCurrent, { code: 'EXECUTOR_MODELS_CHANGED' });
  await assert.rejects(prepareExecutorApiSource({ ...args, model: 'retired-model' }, { config, listModels }), { code: 'EXECUTOR_MODEL_UNAVAILABLE' });
});

test('unavailable keys and malformed or provider-override requests never fetch', async () => {
  const fixture = hostFixture();
  fixture.providers.owned.apiKey = '';
  await assert.rejects(fixture.run(), { code: 'NO_KEY' });
  fixture.providers.owned.apiKey = 'owned-key';
  const accessor = { ...fixture.request };
  Object.defineProperty(accessor, 'botId', { get() { throw new Error('getter must not run'); } });
  for (const input of [null, [], {}, accessor, { ...fixture.request, expectedRevision: -1 },
    { ...fixture.request, expectedRevision: Number.MAX_SAFE_INTEGER }, { ...fixture.request, botId: '../not-a-bot' },
    { ...fixture.request, executorId: 'agent:codex' }, { ...fixture.request, executorId: 'unknown' },
    ...['providerId', 'baseUrl', 'apiKey', 'model', 'transport', 'constructor'].map(key => ({ ...fixture.request, [key]: 'forged' }))]) {
    await assert.rejects(fixture.run(input), { code: 'EXECUTOR_MODELS_INVALID' });
  }
  await assert.rejects(fixture.run({ ...fixture.request, botId: 'unknown' }), { code: 'BOT_REMOVED' });
  await assert.rejects(fixture.run({ ...fixture.request, expectedRevision: 2 }), { code: 'EXECUTOR_STALE_REVISION' });
  assert.equal(fixture.calls.length, 0);
});

for (const [label, mutate] of [
  ['API key', fixture => { fixture.providers.owned.apiKey = 'changed-private-key'; }],
  ['provider URL', fixture => { fixture.providers.owned.baseUrl = 'https://changed.invalid/v1'; }],
  ['provider model', fixture => { fixture.providers.owned.model = 'changed-model'; }],
  ['Bot provider profile', fixture => { fixture.bot.providerId = 'other'; }],
  ['provider profile identity', fixture => { fixture.providers.owned.profileId = 'other'; }],
  ['binding generation', fixture => { fixture.bot.executorBinding.generation++; }],
  ['binding revision', fixture => { fixture.bot.executorBinding.revision++; }],
  ['settings revision', fixture => { fixture.bot.settingsRevision++; }],
  ['binding executor', fixture => { fixture.bot.executorBinding.executorId = 'pi'; }],
  ['Bot removal', fixture => { fixture.state.bots = []; }],
  ['credential removal', fixture => { fixture.providers.owned.apiKey = ''; }],
  ['shutdown', fixture => fixture.close()]
]) {
  test('late ' + label + ' discards the inventory and makes no follow-up fetch', async () => {
    const fixture = hostFixture();
    let release;
    const result = new Promise(resolve => { release = resolve; });
    fixture.load(() => result);
    const pending = fixture.run();
    assert.equal(fixture.calls.length, 1);
    mutate(fixture);
    release({ models: [{ id: 'private-old-provider-model', name: 'Old provider' }] });
    await assert.rejects(pending, error => {
      assert(['EXECUTOR_MODELS_CHANGED', 'EXECUTOR_STALE_REVISION', 'BOT_REMOVED', 'NO_KEY', 'EXECUTION_CLOSED'].includes(error.code));
      assert(!error.message.includes('private-old-provider-model'));
      assert(!error.message.includes('private-key'));
      return true;
    });
    assert.equal(fixture.calls.length, 1);
  });
}

test('caller mutation while awaiting discovery cannot change the captured Bot or target executor', async () => {
  const fixture = hostFixture();
  let release;
  fixture.load(() => new Promise(resolve => { release = resolve; }));
  const input = { ...fixture.request }, pending = fixture.run(input);
  input.botId = 'other_bot'; input.executorId = 'pi'; input.expectedRevision = 100;
  release({ models: [{ id: 'deepseek-flash', name: 'Flash' }] });
  const result = await pending;
  assert.equal(result.botId, fixture.request.botId);
  assert.equal(result.executorId, 'dsh');
});

test('echoed credentials cannot appear in public model IDs or display names', async t => {
  const fixture = await server(t, (_request, response) => json(response, { data: [
    { id: 'owned-catalog-secret', name: 'Should be omitted' },
    { id: 'safe-model', name: 'Echo owned-catalog-secret here', private: 'owned-catalog-secret' }
  ] }));
  const result = await listModels({ apiKey: 'owned-catalog-secret', baseUrl: fixture.baseUrl });
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].id, 'safe-model');
  assert(!JSON.stringify(result).includes('owned-catalog-secret'));
});

test('changing only the Bot model while loading invalidates the old preference', async () => {
  const fixture = hostFixture();
  let release;
  fixture.load(() => new Promise(resolve => { release = resolve; }));
  const result = fixture.run();
  fixture.bot.model = 'changed-choice';
  release({ models: [{ id: 'bot-choice', name: 'Old choice' }] });
  await assert.rejects(result, { code: 'EXECUTOR_MODELS_CHANGED' });
});
