'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('../src/config');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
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
test('native Kimi is a separate configured execution path and adapter changes fail closed', async t => {
  const f = fixture(t), binding = f.profiles.bind({ executionChoice: 'agent:kimi' });
  const bot = f.profiles.resolve({ binding, thread: { id: 'thread_native' } });
  assert.equal(bot.agent.id, 'kimi'); assert.equal(bot.agent.transport, 'acp');
  assert.equal((await f.profiles.catalog()).choices.find(c => c.id === 'api:deepseek').model, 'deepseek-test');
  f.native.acp.args.push('--changed');
  assert.throws(() => f.profiles.resolve({ binding, thread: { id: 'thread_native' } }), { code: 'EXECUTOR_CATALOG_CHANGED' });
});
