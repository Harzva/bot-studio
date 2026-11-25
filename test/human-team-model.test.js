'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHumanTeamModel } = require('../src/human-team-model');

function fixture(t, options = {}) {
  const bot = { id: 'b', model: 'model', providerId: 'p', ...options.bot };
  for (const key of ['messages', 'memory', 'memories', 'persona', 'files', 'skills', 'projectFiles']) {
    Object.defineProperty(bot, key, { get() { throw Error('private Bot context read: ' + key); } });
  }
  const api = { apiKey: 'fixture-key', baseUrl: 'http://127.0.0.1:1/v1', model: 'model' };
  const calls = [];
  const model = createHumanTeamModel({ getBot: id => id === 'b' ? bot : null, getApi: () => api,
    chatOnce: async request => { calls.push(request); return { text: 'reply' }; }, ...options, });
  t.after(() => model.close());
  return { bot, api, calls, model, run: extra => model.run({ botId: 'b', context: [{ role: 'user', content: 'room only' }], scopeKey: 'instance1', ...extra }) };
}

test('API uses only supplied role/content and fresh connection; never reads private Bot fields', async t => {
  const f = fixture(t);
  assert.equal(f.model.available('b'), true);
  assert.equal(await f.run({ context: [{ role: 'user', content: 'room only', secret: 'drop me' }] }), 'reply');
  assert.deepEqual(f.calls[0].messages, [{ role: 'user', content: 'room only' }]);
  assert.deepEqual(f.calls[0].tools, []); assert.equal(f.calls[0].maxTokens, 2048);
  f.api.apiKey = 'rotated-key';
  await f.run({ context: [{ role: 'user', content: 'new room' }] });
  assert.equal(f.calls[1].apiKey, 'rotated-key');
  assert.deepEqual(f.calls[1].messages, [{ role: 'user', content: 'new room' }]);
});

test('changed Bot binding or API connection discards result', async t => {
  for (const mutation of ['bot', 'api']) {
    let f;
    f = fixture(t, { chatOnce: async () => { (mutation === 'bot' ? f.bot : f.api).model = 'different'; return { text: 'discard' }; } });
    await assert.rejects(f.run(), { code: 'HT_MODEL_BINDING_CHANGED' });
  }
});

test('rejects tool responses, malformed context, unsupported executors and async resolver', async t => {
  const f = fixture(t, { chatOnce: async () => ({ text: 'bad', tool_calls: [{ id: 'tool' }] }) });
  await assert.rejects(f.run(), { code: 'HT_MODEL_TOOL_RESPONSE' });
  await assert.rejects(f.run({ context: [{ role: 'tool', content: 'bad' }] }), { code: 'HT_MODEL_CONTEXT_INVALID' });
  for (const bot of [{ agent: { id: 'claude' } }, { executionLocation: 'remote' }, { workspaceBinding: {} }]) {
    assert.equal(fixture(t, { bot }).model.available('b'), false);
  }
  assert.equal(fixture(t, { getApi: async () => ({}) }).model.available('b'), false);
});

test('cancels API execution, refuses duplicate scopes, closes and scrubs provider errors', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const f = fixture(t, { chatOnce: request => new Promise((resolve, reject) => {
    started(); request.signal.addEventListener('abort', () => reject(Error('fixture-key')));
  }) });
  const run = f.run();
  await ready;
  await assert.rejects(f.run(), { code: 'HT_MODEL_SCOPE_BUSY' });
  const cancelled = assert.rejects(run, { code: 'HT_MODEL_CANCELLED' });
  await f.model.close(); await cancelled;
  await assert.rejects(f.run(), { code: 'HT_MODEL_CANCELLED' });
  const failure = fixture(t, { chatOnce: async () => { throw Error('fixture-key private payload'); } });
  await assert.rejects(failure.run(), error => error.code === 'HT_MODEL_FAILED' && !error.message.includes('fixture-key'));
});

test('native executors, including App Server-only Codex, never answer room suggestions or spawn a CLI', async t => {
  let spawned = 0;
  for (const agent of [{ id: 'codex', transport: 'appserver' }, { id: 'codex', transport: 'cli' }, { id: 'codex' }, { id: 'claude', transport: 'cli' }]) {
    const f = fixture(t, { bot: { agent }, getApi: () => { throw Error('native path must not acquire API'); },
      runNativeTask: async () => { spawned++; return { text: 'must not run' }; } });
    assert.equal(f.model.available('b'), false);
    assert.equal(f.model.availableForSuggestion('b'), false);
    await assert.rejects(f.run({ privateSuggestion: true }), { code: 'HT_EXECUTOR_UNAVAILABLE' });
  }
  assert.equal(spawned, 0);
});
