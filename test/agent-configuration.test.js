'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AgentRuntime } = require('../src/agent-runtime');
const { AcpClient } = require('../src/agents');
const fake = path.join(__dirname, 'fake-agent.js');
function fixture(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-agent-config-')), log = path.join(dir, 'wire.jsonl');
  const runtime = new AgentRuntime({ dir });
  t.after(async () => { await runtime.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const opts = { sessionKey: 'desktop:owned', spec: { id: 'owned', name: 'Fixture', bin: process.execPath, acp: { args: [fake, 'acp'] } },
    transport: 'acp', cwd: dir, timeoutMs: 2000, env: { ...process.env, FAKE_AGENT_ACP_CONFIG: '1', FAKE_AGENT_FAST: '1', FAKE_AGENT_LOG: log, ...env } };
  return { runtime, opts, events: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
}

test('explicit initialization discovers current configuration without prompting; repeated initialize reuses it', async t => {
  const f = fixture(t);
  assert.equal(f.runtime.status(f.opts.sessionKey).active, false);
  assert.deepEqual(f.events(), []);
  const first = await f.runtime.initialize(f.opts), second = await f.runtime.initialize(f.opts);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.adapterState.session.configOptions[0].currentValue, 'model-a');
  assert.equal(f.events().filter(row => row.method === 'initialize').length, 1);
  assert.equal(f.events().filter(row => row.method === 'session/new').length, 1);
  assert.equal(f.events().filter(row => row.method === 'session/prompt').length, 0);
  assert.deepEqual(f.events()[0].params.clientCapabilities.session.configOptions, { boolean: {} });
});

test('queued configuration uses v1 select, boolean and mode wire and returns confirmed state', async t => {
  const f = fixture(t), init = await f.runtime.initialize(f.opts);
  const options = { ...f.opts, expectedProvider: init.provider };
  const [model, boolean, mode] = await Promise.all([
    f.runtime.configure({ ...options, configuration: { sessionId: init.sessionId, configId: 'provider-model', value: 'model-b' } }),
    f.runtime.configure({ ...options, configuration: { sessionId: init.sessionId, configId: 'fast', value: true } }),
    f.runtime.configure({ ...options, configuration: { sessionId: init.sessionId, modeId: 'code' } })
  ]);
  assert.equal(model.adapterState.session.configOptions[0].currentValue, 'model-b');
  assert.equal(boolean.adapterState.session.configOptions[1].currentValue, true);
  assert.equal(mode.adapterState.session.modes.currentModeId, 'code');
  const requests = f.events().filter(row => row.method?.startsWith('session/set'));
  assert.deepEqual(requests.map(row => row.params), [
    { sessionId: init.sessionId, configId: 'provider-model', value: 'model-b' },
    { sessionId: init.sessionId, configId: 'fast', type: 'boolean', value: true },
    { sessionId: init.sessionId, modeId: 'code' }
  ]);
});

test('saved model preference is confirmed before both persistent and one-shot prompts', async t => {
  const f = fixture(t);
  await f.runtime.run({ ...f.opts, model: 'model-b', prompt: 'persistent' });
  await f.runtime.runOnce({ ...f.opts, model: 'model-b', prompt: 'one-shot' });
  const relevant = f.events().filter(row => ['session/new', 'session/set_config_option', 'session/prompt'].includes(row.method));
  assert.deepEqual(relevant.map(row => row.method), ['session/new', 'session/set_config_option', 'session/prompt',
    'session/new', 'session/set_config_option', 'session/prompt']);
  assert.ok(relevant.filter(row => row.method === 'session/set_config_option').every(row => row.params.value === 'model-b'));
});

test('unknown or unconfirmed model never submits a prompt', async t => {
  for (const scenario of [{ model: 'absent', code: 'ACP_MODEL_SELECTION_UNSUPPORTED' },
    { model: 'model-b', env: { FAKE_AGENT_CONFIG_UNCONFIRMED: '1' }, code: 'ACP_MODEL_UNCONFIRMED' }]) {
    await t.test(scenario.code, async t => {
      const f = fixture(t, scenario.env);
      await assert.rejects(f.runtime.run({ ...f.opts, model: scenario.model, prompt: 'must not send' }), { code: scenario.code });
      assert.equal(f.events().filter(row => row.method === 'session/prompt').length, 0);
      assert.equal(f.runtime.status(f.opts.sessionKey).active, false);
    });
  }
});

test('stale session/provider configuration never starts a new process or reuses saved options', async t => {
  const f = fixture(t), init = await f.runtime.initialize(f.opts), count = f.events().length;
  await assert.rejects(f.runtime.configure({ ...f.opts, expectedProvider: 'wrong',
    configuration: { sessionId: init.sessionId, modeId: 'code' } }), { code: 'ACP_STALE_SESSION' });
  await f.runtime.reset(f.opts.sessionKey);
  await assert.rejects(f.runtime.configure({ ...f.opts, expectedProvider: init.provider,
    configuration: { sessionId: init.sessionId, modeId: 'code' } }), { code: 'ACP_STALE_SESSION' });
  assert.equal(f.events().length, count);
});

test('late config acknowledgement cannot replace another session and full list removes obsolete options', async () => {
  const client = new AcpClient({ bin: process.execPath });
  client.acpState.applyInitialize({ protocolVersion: 1 });
  const options = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'a',
    options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }];
  client.acpState.applySession({ sessionId: 'old', configOptions: options }); client.sessionId = 'old';
  let respond;
  client.request = () => new Promise(resolve => { respond = resolve; });
  const pending = client.configureSession({ sessionId: 'old', configId: 'model', value: 'b' });
  client.sessionEpoch++; client.sessionId = 'new';
  client.acpState.applySession({ sessionId: 'new', configOptions: options });
  respond({ configOptions: [] });
  await assert.rejects(pending, { code: 'ACP_STALE_SESSION' });
  assert.equal(client.snapshot().session.configOptions.length, 1);
  client.request = async () => ({ configOptions: [] });
  await client.configureSession({ sessionId: 'new', configId: 'model', value: 'b' });
  assert.deepEqual(client.snapshot().session.configOptions, []);
});

test('one-shot adapter discovery cannot create or save a persistent session', async t => {
  const f = fixture(t);
  const opts = { ...f.opts, spec: { ...f.opts.spec, adapter: { capabilities: { sessions: 'oneshot', mcp: 'none' } } } };
  await assert.rejects(f.runtime.initialize(opts), { code: 'ACP_CONFIGURATION_UNSUPPORTED' });
  assert.deepEqual(f.events(), []);
  assert.equal(f.runtime.status(f.opts.sessionKey).sessionId, null);
  assert.deepEqual(Object.keys(f.runtime.saved), []);
});

test('malformed configuration responses preserve prior state, and ambiguous model controls are not guessed', async () => {
  const client = new AcpClient({ bin: process.execPath });
  client.acpState.applyInitialize({ protocolVersion: 1 });
  const model = { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'a',
    options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] };
  client.acpState.applySession({ sessionId: 'owned', configOptions: [model] }); client.sessionId = 'owned';
  const prior = client.snapshot();
  for (const configOptions of [[{}], [model, model], [{ ...model, currentValue: 'unknown' }], 'invalid']) {
    client.request = async () => ({ configOptions });
    await assert.rejects(client.configureSession({ sessionId: 'owned', configId: 'model', value: 'b' }), { code: 'ACP_INVALID_CONFIG_RESPONSE' });
    assert.deepEqual(client.snapshot(), prior);
  }
  client.acpState.applySession({ sessionId: 'owned', configOptions: [model, { ...model, id: 'secondary', options: [{ value: 'c', name: 'C' }], currentValue: 'c' }] });
  client.request = () => assert.fail('ambiguous model must not be guessed');
  await assert.rejects(client.configureModel('owned', 'b'), { code: 'ACP_MODEL_SELECTION_UNSUPPORTED' });
});
