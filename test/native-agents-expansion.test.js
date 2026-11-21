'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CATALOG, getSpec, buildCliArgs, extractEventText, runAgent } = require('../src/agents');
const { createRegistry } = require('../src/agent-adapter-manifest');
const { createAcpState } = require('../src/agent-acp-state');
const { CATALOG: HISTORY_CATALOG, defaultAgentHomes } = require('../src/agent-history-catalog');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorConfiguration } = require('../src/executor-configuration');
const { ExecutorService } = require('../src/executor-service');
const { ExecutorDispatch } = require('../src/executor-dispatch');

function makeTempDir(t, prefix = 'native-agents-exp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutableScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

test('CATALOG registers hermes, openclaw, zcode, muse while keeping agy untouched', () => {
  const ids = new Map(CATALOG.map(spec => [spec.id, spec]));
  assert.equal(ids.get('hermes')?.bin, 'hermes');
  assert.equal(ids.get('hermes')?.defaultTransport, 'acp');
  assert.deepEqual(ids.get('hermes')?.acp, { args: ['acp'] });

  assert.equal(ids.get('openclaw')?.bin, 'openclaw');
  assert.equal(ids.get('openclaw')?.defaultTransport, 'acp');
  assert.deepEqual(ids.get('openclaw')?.acp, { args: ['acp'] });

  assert.equal(ids.get('zcode')?.bin, 'zcode-agent');
  assert.equal(ids.get('zcode')?.defaultTransport, 'cli');
  assert.equal(ids.get('zcode')?.acp, null);
  assert.deepEqual(ids.get('zcode')?.cli, { args: ['run', '--json', '--task', '{prompt}'], stdin: false });

  assert.equal(ids.get('muse')?.bin, 'muse');
  assert.equal(ids.get('muse')?.defaultTransport, 'acp');
  assert.deepEqual(ids.get('muse')?.acp, { args: ['acp'] });

  // Antigravity remains untouched by this track.
  assert.equal(ids.get('agy')?.acp, null);

  const registry = createRegistry({ builtinSpecs: CATALOG });
  assert.ok(registry.get('hermes'));
  assert.ok(registry.get('openclaw'));
  assert.ok(registry.get('zcode'));
  assert.ok(registry.get('muse'));

  const historyRuntimes = new Set(HISTORY_CATALOG.map(entry => entry.runtime));
  assert.ok(historyRuntimes.has('hermes'));
  assert.ok(historyRuntimes.has('zcode'));
  assert.ok(historyRuntimes.has('openclaw'));
  assert.ok(historyRuntimes.has('muse'));
  const homes = defaultAgentHomes({});
  assert.ok(homes.length <= 32);
});

test('buildCliArgs splices zcode --cwd and extractEventText reads part.text', () => {
  const zcode = getSpec('zcode');
  const args = buildCliArgs(zcode, 'hello zcode', '/tmp/demo');
  assert.deepEqual(args, ['run', '--cwd', path.resolve('/tmp/demo'), '--json', '--task', 'hello zcode']);
  assert.equal(extractEventText({ type: 'text', part: { text: 'ok' } }), 'ok');
});

test('runAgent passes pi --thinking and captures pi native session id', async (t) => {
  const dir = makeTempDir(t);
  const argvLog = path.join(dir, 'pi-argv.json');
  const bin = writeExecutableScript(dir, 'pi', `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ type: 'session', id: 'pi-sess-001' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi ok' } }) + '\\n');
`);
  const result = await runAgent({
    spec: getSpec('pi'),
    transport: 'cli',
    bin,
    cwd: dir,
    prompt: 'check pi',
    reasoningEffort: 'high'
  });
  const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.deepEqual(argv.slice(0, 3), ['-p', '--mode', 'json']);
  const idx = argv.indexOf('--thinking');
  assert.ok(idx >= 0);
  assert.equal(argv[idx + 1], 'high');
  assert.equal(result.sessionId, 'pi-sess-001');
  assert.equal(result.text.trim(), 'pi ok');
});

test('runAgent passes grok model, reasoning-effort and mapped permission-mode', async (t) => {
  const dir = makeTempDir(t);
  const argvLog = path.join(dir, 'grok-argv.json');
  const bin = writeExecutableScript(dir, 'grok', `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ update: { sessionUpdate: 'agent_message_chunk', content: { text: 'grok ok' } } }) + '\\n');
`);
  const result = await runAgent({
    spec: getSpec('grok'),
    transport: 'cli',
    bin,
    cwd: dir,
    prompt: 'check grok',
    model: 'grok-4',
    reasoningEffort: 'high',
    executionMode: 'turbo'
  });
  const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  const mIdx = argv.indexOf('--model');
  assert.ok(mIdx >= 0 && argv[mIdx + 1] === 'grok-4');
  const eIdx = argv.indexOf('--reasoning-effort');
  assert.ok(eIdx >= 0 && argv[eIdx + 1] === 'high');
  const pIdx = argv.indexOf('--permission-mode');
  assert.ok(pIdx >= 0 && argv[pIdx + 1] === 'bypassPermissions');
  assert.equal(result.text.trim(), 'grok ok');
});

test('runAgent passes zcode --cwd and --mode and extracts part.text and session_id', async (t) => {
  const dir = makeTempDir(t);
  const argvLog = path.join(dir, 'zcode-argv.json');
  const bin = writeExecutableScript(dir, 'zcode-agent', `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ session_id: 'zcode-s1', type: 'text', part: { text: 'zcode ok' } }) + '\\n');
`);
  const result = await runAgent({
    spec: getSpec('zcode'),
    transport: 'cli',
    bin,
    cwd: dir,
    prompt: 'check zcode',
    executionMode: 'guarded'
  });
  const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.equal(argv[0], 'run');
  assert.equal(argv[1], '--cwd');
  assert.equal(argv[2], path.resolve(dir));
  const modeIdx = argv.indexOf('--mode');
  assert.ok(modeIdx >= 0 && argv[modeIdx + 1] === 'guarded');
  const taskIdx = argv.indexOf('--task');
  assert.ok(taskIdx >= 0 && argv[taskIdx + 1] === 'check zcode');
  assert.equal(result.sessionId, 'zcode-s1');
  assert.equal(result.text.trim(), 'zcode ok');
});

test('agent-acp-state retains up to 512 model choices while capping configOptions at 128', () => {
  const state = createAcpState();
  state.applyInitialize({ protocolVersion: 1, agentInfo: { name: 'opencode', version: '2.2.7' } });
  const modelChoices = Array.from({ length: 180 }, (_, idx) => ({ value: `provider/model-${idx}`, name: `Model ${idx}` }));
  const extraOptions = Array.from({ length: 140 }, (_, idx) => ({
    id: `opt-${idx}`,
    name: `Opt ${idx}`,
    category: '_vendor/extra',
    type: 'boolean',
    currentValue: false
  }));
  const snap = state.applySession({
    sessionId: 'oc-sess-1',
    configOptions: [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'provider/model-0', options: modelChoices },
      ...extraOptions
    ]
  }, { source: 'new' });
  assert.equal(snap.session.configOptions.length, 128);
  assert.equal(snap.session.configOptions[0].options.length, 180);
});

test('ExecutorConfiguration exposes readonly models, modeOptions, effortOptions and forwards configure()', async (t) => {
  const dir = makeTempDir(t);
  let configureCalls = [];
  let state = {
    bots: [{
      id: 'hermes-bot',
      agent: { id: 'hermes', transport: 'acp', model: '' },
      permissionRevision: 0
    }]
  };
  const spec = getSpec('hermes');
  const catalog = new ExecutorCatalog({
    runtime: {
      CATALOG: [spec],
      getSpec: () => spec,
      detectAgents: async () => [{ id: 'hermes', installed: true, path: process.execPath }]
    }
  });
  const acpSnapshot = {
    protocolVersion: 1,
    agentInfo: { name: 'hermes-agent', version: '0.16.0' },
    authMethods: [],
    session: {
      id: 'hermes-sess-1',
      models: {
        currentModelId: 'hermes/default-70b',
        availableModels: [{ modelId: 'hermes/default-70b', name: 'Hermes 70B' }]
      },
      modes: {
        currentModeId: 'plan',
        availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'auto', name: 'Auto' }]
      },
      configOptions: [
        {
          id: 'thought_level',
          name: 'Thought level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }]
        }
      ]
    }
  };
  const runtime = {
    status: () => ({
      active: true,
      sessionId: 'hermes-sess-1',
      provider: 'hermes',
      authentication: 'authenticated',
      queued: 0,
      cleanupPending: false,
      adapterState: acpSnapshot
    }),
    configure: async (opts) => {
      configureCalls.push({ expectedProvider: opts.expectedProvider, configuration: opts.configuration });
      if (opts.configuration.modeId) acpSnapshot.session.modes.currentModeId = opts.configuration.modeId;
      if (opts.configuration.configId === 'thought_level') acpSnapshot.session.configOptions[0].currentValue = opts.configuration.value;
      return { ok: true };
    }
  };
  const executor = new ExecutorService({
    catalog,
    getState: () => state,
    commitState: next => { state = next; return { ok: true }; },
    checkpoint: async () => ({}),
    authorize: () => true,
    closeSessions: async () => {}
  });
  const configSvc = new ExecutorConfiguration({
    executor,
    runtime,
    dispatch: new ExecutorDispatch(),
    getBot: id => state.bots.find(b => b.id === id),
    getSpec: () => spec,
    ensureSpace: () => dir,
    assertAllowed: () => {}
  });

  const snap = configSvc.snapshot('hermes-bot');
  assert.equal(snap.initialized, true);
  assert.equal(snap.modelConfiguration, 'readonly');
  assert.equal(snap.currentModel, 'hermes/default-70b');
  assert.deepEqual(snap.modelOptions, [{ value: 'hermes/default-70b', name: 'Hermes 70B' }]);
  assert.equal(snap.modeConfiguration, 'available');
  assert.equal(snap.currentMode, 'plan');
  assert.deepEqual(snap.modeOptions, [{ value: 'plan', name: 'Plan' }, { value: 'auto', name: 'Auto' }]);
  assert.equal(snap.effortConfiguration, 'available');
  assert.equal(snap.effortConfigId, 'thought_level');
  assert.equal(snap.currentEffort, 'medium');

  const afterMode = await configSvc.configure({ botId: 'hermes-bot', expectedRevision: 0, modeId: 'auto' });
  assert.equal(afterMode.currentMode, 'auto');
  assert.equal(afterMode.binding.revision, 1);
  const afterEffort = await configSvc.configure({ botId: 'hermes-bot', expectedRevision: 1, configId: 'thought_level', value: 'high' });
  assert.equal(afterEffort.currentEffort, 'high');
  assert.equal(afterEffort.binding.revision, 2);
  assert.deepEqual(configureCalls, [
    { expectedProvider: 'hermes', configuration: { sessionId: 'hermes-sess-1', modeId: 'auto' } },
    { expectedProvider: 'hermes', configuration: { sessionId: 'hermes-sess-1', configId: 'thought_level', value: 'high' } }
  ]);
});

test('ExecutorCatalog & ExecutorService validate and persist mode, effort and UTF-8 ACP models', async (t) => {
  const dir = makeTempDir(t);
  for (const binName of ['hermes', 'openclaw', 'zcode-agent', 'muse', 'pi', 'grok', 'claude']) {
    writeExecutableScript(dir, binName, 'process.exit(0);');
  }
  const specs = ['hermes', 'openclaw', 'zcode', 'muse', 'pi', 'grok', 'claude'].map(id => getSpec(id));
  const catalog = new ExecutorCatalog({
    runtime: {
      CATALOG: specs,
      getSpec: id => specs.find(s => s.id === id) || null,
      detectAgents: async opts => (opts?.catalog || specs).map(s => ({ id: s.id, installed: true, path: path.join(dir, s.bin) }))
    },
    env: { PATH: dir }
  });

  for (const executorId of ['agent:hermes', 'agent:openclaw', 'agent:zcode', 'agent:muse']) {
    const prep = await catalog.preflight({ executorId });
    assert.equal(prep.id, executorId);
  }
  const utf8Model = 'anthropic/claude-opus-4-中文测试';
  const musePrep = await catalog.preflight({ executorId: 'agent:muse', transport: 'acp', model: utf8Model });
  assert.equal(musePrep.agent.model, utf8Model);

  const piPrep = await catalog.preflight({ executorId: 'agent:pi', transport: 'cli', reasoningEffort: 'xhigh' });
  assert.equal(piPrep.agent.reasoningEffort, 'xhigh');

  const grokPrep = await catalog.preflight({ executorId: 'agent:grok', transport: 'cli', reasoningEffort: 'high', executionMode: 'turbo' });
  assert.equal(grokPrep.agent.reasoningEffort, 'high');
  assert.equal(grokPrep.agent.executionMode, 'turbo');

  const zcodePrep = await catalog.preflight({ executorId: 'agent:zcode', transport: 'cli', executionMode: 'guarded' });
  assert.equal(zcodePrep.agent.executionMode, 'guarded');

  await assert.rejects(catalog.preflight({ executorId: 'agent:zcode', transport: 'cli', executionMode: 'turbo' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  await assert.rejects(catalog.preflight({ executorId: 'agent:zcode', transport: 'cli', reasoningEffort: 'high' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  await assert.rejects(catalog.preflight({ executorId: 'agent:claude', transport: 'cli', model: 'sonnet' }), { code: 'BOT_EXECUTOR_MODEL_UNSUPPORTED' });
  await assert.rejects(catalog.preflight({ executorId: 'agent:pi', transport: 'cli', model: 'foo' }), { code: 'BOT_EXECUTOR_MODEL_UNSUPPORTED' });

  let state = { bots: [{ id: 'grok-bot', agent: { id: 'grok', transport: 'cli', model: '' }, permissionRevision: 0 }] };
  const service = new ExecutorService({
    catalog,
    getState: () => state,
    commitState: next => { state = next; return { ok: true }; },
    checkpoint: async () => ({}),
    authorize: () => true,
    closeSessions: async () => {}
  });
  const switched = await service.switch({
    botId: 'grok-bot',
    executorId: 'agent:grok',
    transport: 'cli',
    model: 'grok-4',
    reasoningEffort: 'high',
    executionMode: 'turbo',
    expectedRevision: 0,
    requestId: 'req-grok-1'
  });
  assert.equal(switched.binding.revision, 1);
  assert.equal(state.bots[0].agent.executionMode, 'turbo');
  assert.equal(state.bots[0].agent.reasoningEffort, 'high');

  await service.switch({
    botId: 'grok-bot',
    executorId: 'agent:grok',
    transport: 'cli',
    model: 'grok-4',
    reasoningEffort: '',
    executionMode: '',
    expectedRevision: 1,
    requestId: 'req-grok-2'
  });
  assert.equal(Object.hasOwn(state.bots[0].agent, 'executionMode'), false);
  assert.equal(Object.hasOwn(state.bots[0].agent, 'reasoningEffort'), false);
});
