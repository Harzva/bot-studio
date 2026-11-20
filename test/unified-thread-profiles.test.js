'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('../src/config');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
const { rememberModelCapabilities, endpointDigest, clearModelCapabilities } = require('../src/model-capabilities');
test.beforeEach(() => clearModelCapabilities());
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-thread-profiles-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = new Config(home);
  config.data = { apiKey: 'owned-key', baseUrl: 'http://127.0.0.1:1234/v1', profiles: [
    { id: 'deepseek', name: 'DeepSeek', model: 'deepseek-test', baseUrl: 'http://127.0.0.1:1235/v1', apiKey: 'other-owned-key' }] };
  const native = { id: 'kimi', cli: { bin: 'kimi' }, acp: { bin: 'kimi', args: ['acp'] } };
  const executorCatalog = { describe: id => { assert.equal(id, 'agent:kimi'); return { kind: 'native', name: 'Kimi', transport: 'acp' }; },
    list: async () => ({ executors: [{ kind: 'native', id: 'agent:kimi', name: 'Kimi', available: true }] }) };
  let defaultModel = 'initial-model';
  const profiles = new ThreadExecutionProfiles({ config, executorCatalog, getDefaultModel: () => defaultModel, agents: { getSpec: () => native } });
  return { config, profiles, native, setModel(value) { defaultModel = value; } };
}
test('default DSH freezes connection and model independently of later active-profile and default-model changes', t => {
  const f = fixture(t), binding = f.profiles.bind({});
  f.config.data.activeProfileId = 'deepseek'; f.setModel('new-default');
  const bot = f.profiles.resolve({ binding, thread: { id: 'thread_one' } });
  assert.equal(bot.harness, 'dsh'); assert.equal(bot.model, 'initial-model');
  assert.equal(f.profiles.api(binding).baseUrl, 'http://127.0.0.1:1234/v1');
  assert(!JSON.stringify(binding).includes('owned-key'));
});
test('selected profile keeps its model, detects endpoint change and credential withdrawal without falling back', t => {
  const f = fixture(t), binding = f.profiles.bind({ executionChoice: 'api:deepseek' });
  f.config.data.profiles[0].model = 'next-model';
  assert.equal(f.profiles.api(binding).model, 'deepseek-test');
  f.config.data.profiles[0].apiKey = '';
  assert.throws(() => f.profiles.api(binding), { code: 'NO_KEY' });
  f.config.data.profiles[0].baseUrl = 'http://127.0.0.1:1236/v1';
  assert.throws(() => f.profiles.api(binding), { code: 'UW_THREAD_CONNECTION_CHANGED' });
});
test('API tuning preserves the frozen connection and refuses an unverifiable old binding', t => {
  const f = fixture(t), binding = f.profiles.bind({ executionChoice: 'api:deepseek' });
  const changed = f.profiles.bind({ fixedBinding: binding, model: 'requested-model' });
  assert.equal(changed.model, 'requested-model');
  assert.equal(changed.providerId, binding.providerId);
  assert.equal(changed.endpointDigest, binding.endpointDigest);
  assert.throws(() => f.profiles.bind({ executionChoice: 'default', fixedBinding: binding }), { code: 'EXECUTOR_FIXED_BINDING' });
  const { executorId, ...unknownExecutor } = binding;
  assert.throws(() => f.profiles.bind({ fixedBinding: unknownExecutor, model: 'requested-model' }), { code: 'EXECUTOR_BINDING_INVALID' });
  assert.throws(() => f.profiles.resolve({ binding: unknownExecutor, thread: { id: 'unverifiable' } }), { code: 'EXECUTOR_BINDING_INVALID' });
});
test('native Kimi is a separate configured execution path and adapter changes fail closed', async t => {
  const f = fixture(t), binding = f.profiles.bind({ executionChoice: 'agent:kimi' });
  const bot = f.profiles.resolve({ binding, thread: { id: 'thread_native' } });
  assert.equal(bot.agent.id, 'kimi'); assert.equal(bot.agent.transport, 'acp');
  assert.equal((await f.profiles.catalog()).choices.find(c => c.id === 'api:deepseek').model, 'deepseek-test');
  f.native.acp.args.push('--changed');
  assert.throws(() => f.profiles.resolve({ binding, thread: { id: 'thread_native' } }), { code: 'EXECUTOR_CATALOG_CHANGED' });
});

test('a thread binding freezes model capability and records later drift without mixing old values', t => {
  const f = fixture(t);
  const endpoint = 'http://127.0.0.1:1234/v1';
  rememberModelCapabilities({ providerId: '', endpoint, accountIdentityDigest: endpointDigest('owned-key'),
    models: [{ id: 'initial-model', contextWindowTokens: 1000, maxOutputTokens: 500 }] });
  const binding = f.profiles.bind({});
  assert.equal(binding.capabilityDigest.length, 64);
  assert.equal(binding.modelCapability.contextWindowTokens, 1000);
  assert.equal(JSON.stringify(binding).includes('owned-key'), false);

  rememberModelCapabilities({ providerId: '', endpoint, accountIdentityDigest: endpointDigest('owned-key'),
    models: [{ id: 'initial-model', contextWindowTokens: 2000, maxOutputTokens: 1000 }] });
  const bot = f.profiles.resolve({ binding, thread: { id: 'thread_drift' } });
  assert.equal(bot.modelCapability.contextWindowTokens, 2000);
  assert.equal(bot.capabilityDrift.previousDigest, binding.capabilityDigest);
  assert.equal(bot.capabilityDrift.currentDigest, bot.modelCapability.digest);
  assert.equal(binding.modelCapability.contextWindowTokens, 1000);
});

test('default Codex App Server thread resolves an authorized default-Home executor binding', t => {
  const f = fixture(t);
  const runtime = require('../src/agents');
  f.profiles.agents = runtime;
  const binding = f.profiles.bind({ executionChoice: 'codex-appserver' });
  const bot = f.profiles.resolve({ binding, thread: { id: 'default-codex-thread' } });
  const { executorBindingFromBot } = require('../src/executor-catalog');
  assert.deepEqual(executorBindingFromBot(bot), {
    executorId: 'agent:codex', model: '', transport: 'appserver', codexHomeMode: 'default',
  });
});
