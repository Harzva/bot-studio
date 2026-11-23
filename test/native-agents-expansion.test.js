'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  CATALOG, getSpec, buildCliArgs, extractEventText, runAgent, AcpClient,
  claudeNativeResumeUnverified, kimiNativeResumeUnverified, cliNativeResumeUnverified
} = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');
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

  // Antigravity ACP is integrated in the unified release (Track 5).
  assert.deepEqual(ids.get('agy')?.acp, { args: ['acp'] });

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
  await assert.rejects(catalog.preflight({ executorId: 'agent:zcode', transport: 'cli', model: 'glm-5' }), { code: 'BOT_EXECUTOR_MODEL_UNSUPPORTED' });

  const claudeDesc = catalog.describe('agent:claude');
  assert.equal(claudeDesc.capabilities.modelSelectionSupported, true);
  assert.equal(claudeDesc.capabilities.effortSelectionSupported, true);
  assert.equal(claudeDesc.capabilities.modeSelectionSupported, true);

  const claudePrep = await catalog.preflight({
    executorId: 'agent:claude',
    transport: 'cli',
    model: 'sonnet',
    reasoningEffort: 'xhigh',
    executionMode: 'dont-ask'
  });
  assert.equal(claudePrep.agent.model, 'sonnet');
  assert.equal(claudePrep.agent.reasoningEffort, 'xhigh');
  assert.equal(claudePrep.agent.executionMode, 'dont-ask');
  await assert.rejects(catalog.preflight({ executorId: 'agent:claude', transport: 'cli', reasoningEffort: 'ultra' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  await assert.rejects(catalog.preflight({ executorId: 'agent:claude', transport: 'cli', executionMode: 'guarded' }), { code: 'EXECUTOR_REQUEST_INVALID' });
  await assert.rejects(catalog.preflight({ executorId: 'agent:claude', transport: 'cli', model: '--bad' }), { code: 'EXECUTOR_REQUEST_INVALID' });

  const piDesc = catalog.describe('agent:pi');
  assert.equal(piDesc.capabilities.modelSelectionSupported, true);
  const piModelPrep = await catalog.preflight({ executorId: 'agent:pi', transport: 'cli', model: 'openai/gpt-4o:high', reasoningEffort: 'high' });
  assert.equal(piModelPrep.agent.model, 'openai/gpt-4o:high');
  assert.equal(piModelPrep.agent.reasoningEffort, 'high');

  const grokDontAskPrep = await catalog.preflight({ executorId: 'agent:grok', transport: 'cli', executionMode: 'dont-ask' });
  assert.equal(grokDontAskPrep.agent.executionMode, 'dont-ask');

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

function mockCliSpawn(resolveRun) {
  const calls = [];
  const spawn = (bin, args, spawnOpts) => {
    const child = new EventEmitter();
    child.pid = 52520 + calls.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      if (!child._closed) {
        child._closed = true;
        process.nextTick(() => child.emit('close', 0));
      }
      return true;
    };
    let stdinData = '';
    child.stdin.on('data', chunk => { stdinData += String(chunk); });
    child.stdin.on('end', () => {
      calls.push({ bin, args: args.slice(), cwd: spawnOpts.cwd, stdinData });
      process.nextTick(() => {
        const spec = typeof resolveRun === 'function' ? resolveRun(args, spawnOpts, stdinData) : resolveRun;
        for (const line of (spec.stdout || [])) {
          child.stdout.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n');
        }
        if (spec.stderr) child.stderr.write(spec.stderr);
        child._closed = true;
        child.emit('close', spec.code ?? 0);
      });
    });
    return child;
  };
  return { spawn, calls };
}

test('Claude CLI passes --model, --effort, all mapped --permission-mode values, and preserves --resume verification', async (t) => {
  const dir = fs.realpathSync(makeTempDir(t));
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(otherDir);
  const spec = getSpec('claude');
  const uuid = '91d6a1a4-b2c3-4d5e-8f7a-1234567890ab';

  const modePairs = [
    ['default', 'manual'],
    ['plan', 'plan'],
    ['accept-edits', 'acceptEdits'],
    ['auto', 'auto'],
    ['dont-ask', 'dontAsk'],
    ['turbo', 'bypassPermissions']
  ];
  for (const [mode, expectedFlag] of modePairs) {
    const mock = mockCliSpawn({
      stdout: [
        { type: 'system', subtype: 'init', session_id: uuid, cwd: dir },
        { type: 'result', subtype: 'success', session_id: uuid, result: 'claude ok' }
      ]
    });
    const res = await runAgent({
      spec,
      cwd: dir,
      prompt: 'hi claude',
      model: 'sonnet',
      reasoningEffort: 'xhigh',
      executionMode: mode,
      nativeResume: { sessionId: uuid, cwd: dir },
      spawn: mock.spawn
    });
    const argv = mock.calls[0].args;
    assert.equal(argv[argv.indexOf('--model') + 1], 'sonnet');
    assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], expectedFlag);
    assert.equal(argv[argv.indexOf('--resume') + 1], uuid);
    assert.equal(res.resumed, true);
    assert.equal(res.sessionEvidence, 'claude-cli-resume');
  }

  const unused = mockCliSpawn({ stdout: [] });
  await assert.rejects(runAgent({ spec, cwd: dir, prompt: 'x', reasoningEffort: 'ultra', spawn: unused.spawn }), /推理深度无效/);
  await assert.rejects(runAgent({ spec, cwd: dir, prompt: 'x', executionMode: 'guarded', spawn: unused.spawn }), /执行模式无效/);
  await assert.rejects(runAgent({ spec, cwd: dir, prompt: 'x', model: '--bad', spawn: unused.spawn }), /模型名无效/);
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'bad', cwd: dir }, spawn: unused.spawn }),
    { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' }
  );
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: uuid, cwd: otherDir }, spawn: unused.spawn }),
    { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' }
  );
  assert.equal(unused.calls.length, 0);
});

test('Pi CLI supports --model provider/model-id and bounded --session nativeResume with fail-closed checks', async (t) => {
  const dir = fs.realpathSync(makeTempDir(t));
  const otherDir = path.join(dir, 'other');
  const linkDir = path.join(path.dirname(dir), 'pi-cwd-link-' + path.basename(dir));
  fs.mkdirSync(otherDir);
  fs.symlinkSync(dir, linkDir);
  t.after(() => fs.rmSync(linkDir, { force: true }));
  const spec = getSpec('pi');

  const okMock = mockCliSpawn({
    stdout: [
      { type: 'session', id: 'pi-sess-001', cwd: dir },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi resumed' } }
    ]
  });
  const okRes = await runAgent({
    spec,
    cwd: dir,
    prompt: 'continue pi',
    model: 'openai/gpt-4o:high',
    reasoningEffort: 'medium',
    nativeResume: { sessionId: 'pi-sess-001', cwd: linkDir },
    spawn: okMock.spawn
  });
  const argv = okMock.calls[0].args;
  assert.equal(argv[argv.indexOf('--model') + 1], 'openai/gpt-4o:high');
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'medium');
  assert.equal(argv[argv.indexOf('--session') + 1], 'pi-sess-001');
  assert.equal(okRes.resumed, true);
  assert.equal(okRes.sessionId, 'pi-sess-001');
  assert.equal(okRes.sessionMode, 'loaded');
  assert.equal(okRes.sessionEvidence, 'pi-cli-resume');

  // Also succeeds when pi omits the session header event during --session resume.
  const noHeaderMock = mockCliSpawn({
    stdout: [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi quiet ok' } }]
  });
  const noHeaderRes = await runAgent({
    spec,
    cwd: dir,
    prompt: 'continue pi without header',
    nativeResume: { sessionId: 'pi-sess-001', cwd: dir },
    spawn: noHeaderMock.spawn
  });
  assert.equal(noHeaderRes.resumed, true);
  assert.equal(noHeaderRes.sessionId, 'pi-sess-001');

  // Negative pre-spawn guards
  const unused = mockCliSpawn({ stdout: [] });
  for (const badId of ['', 'bad/id', '../x', '--flag', 'a'.repeat(201), 'bad id']) {
    await assert.rejects(
      runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: badId, cwd: dir }, spawn: unused.spawn }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );
  }
  for (const badCwd of ['', 'relative/dir', otherDir, path.join(dir, 'missing'), `${dir}\0`]) {
    await assert.rejects(
      runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'pi-sess-001', cwd: badCwd }, spawn: unused.spawn }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );
  }
  assert.equal(unused.calls.length, 0);

  // Negative post-spawn mismatch/CWD checks fail closed
  for (const badEvents of [
    [{ type: 'session', id: 'other-session', cwd: dir }, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } }],
    [{ type: 'session', id: 'pi-sess-001', cwd: otherDir }, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } }],
    [{ type: 'session', id: '--bad-id', cwd: dir }, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } }]
  ]) {
    const badMock = mockCliSpawn({ stdout: badEvents });
    await assert.rejects(
      runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'pi-sess-001', cwd: dir }, spawn: badMock.spawn }),
      err => {
        assert.equal(err.code, 'NATIVE_RESUME_UNVERIFIED');
        assert.notEqual(err.nativeEvidence?.resumed, true);
        return true;
      }
    );
  }
});

test('ZCode CLI supports bounded --resume and rejects invalid sessionId, CWD or mismatched output identity', async (t) => {
  const dir = fs.realpathSync(makeTempDir(t));
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(otherDir);
  const spec = getSpec('zcode');

  const okMock = mockCliSpawn({
    stdout: [{ session_id: 'sess_zcode.1:2', type: 'text', part: { text: 'zcode resumed' } }]
  });
  const okRes = await runAgent({
    spec,
    cwd: dir,
    prompt: 'resume zcode',
    executionMode: 'edit',
    nativeResume: { sessionId: 'sess_zcode.1:2', cwd: dir },
    spawn: okMock.spawn
  });
  const argv = okMock.calls[0].args;
  assert.equal(argv[0], 'run');
  assert.equal(argv[argv.indexOf('--mode') + 1], 'edit');
  assert.equal(argv[argv.indexOf('--resume') + 1], 'sess_zcode.1:2');
  assert.equal(okRes.resumed, true);
  assert.equal(okRes.sessionId, 'sess_zcode.1:2');
  assert.equal(okRes.sessionEvidence, 'zcode-cli-resume');

  const unused = mockCliSpawn({ stdout: [] });
  for (const badId of ['', 'a/b', 'a..b', '--resume', 'a'.repeat(201)]) {
    await assert.rejects(
      runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: badId, cwd: dir }, spawn: unused.spawn }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );
  }
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'sess_zcode.1:2', cwd: otherDir }, spawn: unused.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
  assert.equal(unused.calls.length, 0);

  const mismatchMock = mockCliSpawn({
    stdout: [{ conversation_id: 'different-id', type: 'text', part: { text: 'wrong' } }]
  });
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'sess_zcode.1:2', cwd: dir }, spawn: mismatchMock.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
});

test('Grok CLI maps dont-ask -> dontAsk, extracts streaming-json sessionId, and supports bounded --resume', async (t) => {
  const dir = fs.realpathSync(makeTempDir(t));
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(otherDir);
  const spec = getSpec('grok');

  for (const [label, event] of [
    ['session_id', { session_id: 'grok-s1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok1' } } }],
    ['sessionId', { sessionId: 'grok-s2', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok2' } } }],
    ['params.sessionId', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-s3', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ok3' } } } }]
  ]) {
    const mock = mockCliSpawn({ stdout: [event] });
    const res = await runAgent({
      spec,
      cwd: dir,
      prompt: 'grok ' + label,
      executionMode: 'dont-ask',
      spawn: mock.spawn
    });
    const argv = mock.calls[0].args;
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(res.sessionId, event.session_id || event.sessionId || event.params.sessionId);
    assert.equal(res.resumed, false);
  }

  const resumeMock = mockCliSpawn({
    stdout: [{ params: { sessionId: 'grok-s3', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'resumed' } } } }]
  });
  const resumed = await runAgent({
    spec,
    cwd: dir,
    prompt: 'continue grok',
    executionMode: 'dont-ask',
    nativeResume: { sessionId: 'grok-s3', cwd: dir },
    spawn: resumeMock.spawn
  });
  assert.equal(resumeMock.calls[0].args[resumeMock.calls[0].args.indexOf('--resume') + 1], 'grok-s3');
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.sessionEvidence, 'grok-cli-resume');

  const unused = mockCliSpawn({ stdout: [] });
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: '--flag', cwd: dir }, spawn: unused.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'grok-s3', cwd: otherDir }, spawn: unused.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
  assert.equal(unused.calls.length, 0);

  const conflictMock = mockCliSpawn({
    stdout: [{ sessionId: 'other-grok-session', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'bad' } } }]
  });
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'x', nativeResume: { sessionId: 'grok-s3', cwd: dir }, spawn: conflictMock.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
});

test('Codex CLI wires nativeResume to codex exec resume without --sandbox/--color and validates thread_id/cwd', async (t) => {
  const dir = fs.realpathSync(makeTempDir(t));
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(otherDir);
  const spec = getSpec('codex');
  const fakeCodexBin = writeExecutableScript(dir, 'codex', 'process.exit(0);');
  const threadId = '019a1111-2222-3333-4444-555566667777';

  // Normal non-resume codex exec still includes --sandbox workspace-write and --color never.
  const normalMock = mockCliSpawn({
    stdout: [
      { type: 'thread.started', thread_id: threadId },
      { type: 'item.completed', item: { type: 'agent_message', text: 'normal codex' } }
    ]
  });
  const normalRes = await runAgent({
    spec,
    bin: fakeCodexBin,
    cwd: dir,
    prompt: 'start codex',
    model: 'gpt-5.4',
    spawn: normalMock.spawn
  });
  const normalArgs = normalMock.calls[0].args;
  assert.equal(normalArgs[0], 'exec');
  assert.ok(!normalArgs.includes('resume'));
  assert.equal(normalArgs[normalArgs.indexOf('--sandbox') + 1], 'workspace-write');
  assert.equal(normalArgs[normalArgs.indexOf('--color') + 1], 'never');
  assert.equal(normalRes.sessionEvidence, 'codex-thread-started');

  // Resume builds `codex exec resume --json --skip-git-repo-check ... <sessionId> -` with NO --sandbox or --color.
  const resumeMock = mockCliSpawn({
    stdout: [
      { type: 'thread.started', thread_id: threadId },
      { type: 'item.completed', item: { type: 'agent_message', text: 'resumed codex' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 4 } }
    ]
  });
  const resumeRes = await runAgent({
    spec,
    bin: fakeCodexBin,
    cwd: dir,
    prompt: 'resume codex',
    model: 'gpt-5.4',
    mcpServers: [{ name: 'openbot_settings', command: process.execPath, args: ['-e', '0'], env: [] }],
    nativeResume: { sessionId: threadId, cwd: dir },
    spawn: resumeMock.spawn
  });
  const rArgs = resumeMock.calls[0].args;
  assert.deepEqual(rArgs.slice(0, 4), ['exec', 'resume', '--json', '--skip-git-repo-check']);
  assert.ok(!rArgs.includes('--sandbox'), 'codex exec resume rejects --sandbox');
  assert.ok(!rArgs.includes('--color'), 'codex exec resume rejects --color');
  assert.ok(rArgs.includes('-c'), 'codex exec resume accepts -c MCP config');
  assert.equal(rArgs[rArgs.indexOf('--model') + 1], 'gpt-5.4');
  assert.deepEqual(rArgs.slice(-2), [threadId, '-']);
  assert.equal(resumeMock.calls[0].stdinData, 'resume codex');
  assert.equal(resumeRes.resumed, true);
  assert.equal(resumeRes.sessionId, threadId);
  assert.equal(resumeRes.sessionMode, 'loaded');
  assert.equal(resumeRes.sessionEvidence, 'codex-cli-resume');
  assert.deepEqual(resumeRes.usage, { input_tokens: 10, output_tokens: 4, evidence: 'codex-turn-completed' });

  const unused = mockCliSpawn({ stdout: [] });
  for (const badId of ['', '--last', 'bad/thread', 'a'.repeat(201)]) {
    await assert.rejects(
      runAgent({ spec, bin: fakeCodexBin, cwd: dir, prompt: 'x', nativeResume: { sessionId: badId, cwd: dir }, spawn: unused.spawn }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );
  }
  await assert.rejects(
    runAgent({ spec, bin: fakeCodexBin, cwd: dir, prompt: 'x', nativeResume: { sessionId: threadId, cwd: otherDir }, spawn: unused.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
  assert.equal(unused.calls.length, 0);

  const mismatchMock = mockCliSpawn({
    stdout: [
      { type: 'thread.started', thread_id: 'different-thread' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'wrong' } }
    ]
  });
  await assert.rejects(
    runAgent({ spec, bin: fakeCodexBin, cwd: dir, prompt: 'x', nativeResume: { sessionId: threadId, cwd: dir }, spawn: mismatchMock.spawn }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
});

test('OpenClaw ACP reports OPENCLAW_GATEWAY_UNAVAILABLE on gateway refused / 19001 / pre-initialize EOF without masking abort or ENOENT', async (t) => {
  const dir = makeTempDir(t);
  const openclaw = getSpec('openclaw');
  const hermes = getSpec('hermes');
  const expectedMessage = 'OpenClaw Gateway 未启动或无法连接（默认 127.0.0.1:19001），请先启动 OpenClaw Gateway 后重试';

  const econnBin = writeExecutableScript(dir, 'openclaw-econn', `
process.stderr.write('ACP bridge failed: connect ECONNREFUSED 127.0.0.1:19001\\n');
process.exit(1);
`);
  await assert.rejects(
    runAgent({ spec: openclaw, bin: econnBin, transport: 'acp', cwd: dir, prompt: 'hi' }),
    err => err.code === 'OPENCLAW_GATEWAY_UNAVAILABLE' && err.message === expectedMessage
  );

  const eofBin = writeExecutableScript(dir, 'openclaw-eof', `
process.exit(0);
`);
  await assert.rejects(
    runAgent({ spec: openclaw, bin: eofBin, transport: 'acp', cwd: dir, prompt: 'hi' }),
    err => err.code === 'OPENCLAW_GATEWAY_UNAVAILABLE' && err.message === expectedMessage
  );

  const rpcErrBin = writeExecutableScript(dir, 'openclaw-rpc-err', `
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  for (const line of chunk.trim().split('\\n')) {
    const req = JSON.parse(line);
    if (req.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Gateway connection refused on 127.0.0.1:19001' } }) + '\\n');
    }
  }
});
`);
  await assert.rejects(
    runAgent({ spec: openclaw, bin: rpcErrBin, transport: 'acp', cwd: dir, prompt: 'hi' }),
    err => err.code === 'OPENCLAW_GATEWAY_UNAVAILABLE' && err.message === expectedMessage
  );

  // Non-OpenClaw pre-initialize exit retains standard ACP exit error.
  await assert.rejects(
    runAgent({ spec: hermes, bin: eofBin, transport: 'acp', cwd: dir, prompt: 'hi' }),
    err => err.code !== 'OPENCLAW_GATEWAY_UNAVAILABLE' && /ACP 进程退出/.test(err.message)
  );

  // Missing OpenClaw binary retains spawn error rather than claiming Gateway is unavailable.
  const missingClient = new AcpClient({ spec: openclaw, bin: path.join(dir, 'missing-openclaw'), cwd: dir });
  await assert.rejects(missingClient.start(), err => err.code !== 'OPENCLAW_GATEWAY_UNAVAILABLE' && /起不来/.test(err.message));

  // Caller abort during startup/initialize stays aborted, not gateway error.
  const hangBin = writeExecutableScript(dir, 'openclaw-hang', 'setInterval(() => {}, 1000);');
  const ac = new AbortController();
  const pending = runAgent({ spec: openclaw, bin: hangBin, transport: 'acp', cwd: dir, prompt: 'hi', signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(pending, err => err.code !== 'OPENCLAW_GATEWAY_UNAVAILABLE' && /已停止/.test(err.message));
});

test('AgentRuntime wires nativeResume safely for pi, zcode, grok, codex while keeping Claude & Kimi fail-closed guards intact', async (t) => {
  const dir = fs.realpathSync(makeTempDir(t));
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(otherDir);

  for (const [id, sessionId, evidence] of [
    ['pi', 'pi-rt-1', 'pi-cli-resume'],
    ['zcode', 'sess_zcode.rt:1', 'zcode-cli-resume'],
    ['grok', 'grok-rt-1', 'grok-cli-resume'],
    ['codex', 'thr_codex_rt_1', 'codex-cli-resume']
  ]) {
    const events = [];
    const runtime = new AgentRuntime({
      dir: path.join(dir, 'rt-' + id),
      runAgent: async (opts) => {
        assert.deepEqual(opts.nativeResume, { sessionId, cwd: dir });
        return {
          text: `${id} runtime ok`,
          model: `${id} · CLI`,
          transport: 'cli',
          sessionId,
          cwd: dir,
          resumed: true,
          sessionMode: 'loaded',
          sessionEvidence: evidence
        };
      }
    });
    t.after(() => runtime.closeAll());

    const spec = getSpec(id);
    const fakeBin = writeExecutableScript(dir, 'bin-' + id, 'process.exit(0);');

    // Missing or rejected verifyNativeResume fails closed before dispatch.
    await assert.rejects(
      runtime.run({ cwd: dir, spec, bin: fakeBin, transport: 'cli', sessionKey: `${id}:missing-verify`, prompt: 'hi', nativeResume: { sessionId, cwd: dir } }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );
    await assert.rejects(
      runtime.run({ cwd: dir, spec, bin: fakeBin, transport: 'cli', sessionKey: `${id}:false-verify`, prompt: 'hi', nativeResume: { sessionId, cwd: dir }, verifyNativeResume: () => false }),
      { code: 'HOST_DENIED' }
    );
    await assert.rejects(
      runtime.run({ cwd: dir, spec, bin: fakeBin, transport: 'cli', sessionKey: `${id}:async-verify`, prompt: 'hi', nativeResume: { sessionId, cwd: dir }, verifyNativeResume: async () => true }),
      { code: 'ASYNC_EXECUTION_GUARD' }
    );
    await assert.rejects(
      runtime.run({ cwd: dir, spec, bin: fakeBin, transport: 'cli', sessionKey: `${id}:wrong-cwd`, prompt: 'hi', nativeResume: { sessionId, cwd: otherDir }, verifyNativeResume: () => true }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );
    await assert.rejects(
      runtime.runOnce({ cwd: dir, spec, bin: fakeBin, transport: 'cli', sessionKey: `${id}:oneshot`, prompt: 'hi', nativeResume: { sessionId, cwd: dir }, verifyNativeResume: () => true }),
      { code: 'NATIVE_RESUME_UNVERIFIED' }
    );

    const out = await runtime.run({
      cwd: dir,
      spec,
      bin: fakeBin,
      transport: 'cli',
      sessionKey: `${id}:ok`,
      prompt: 'continue',
      nativeResume: { sessionId, cwd: dir },
      verifyNativeResume: () => true,
      onDispatch: () => events.push('dispatch'),
      onSession: proof => events.push(proof)
    });
    assert.equal(out.sessionEvidence, evidence);
    assert.equal(events.length, 2);
    assert.equal(events[0], 'dispatch');
    assert.equal(events[1].sessionId, sessionId);
    assert.equal(events[1].resumed, true);
    assert.equal(events[1].sessionMode, 'loaded');
  }

  // Unsupported agent still rejects cleanly, and Claude/Kimi error codes remain intact.
  const rt = new AgentRuntime({ dir: path.join(dir, 'rt-check'), runAgent: async () => { throw new Error('must not run'); } });
  t.after(() => rt.closeAll());
  await assert.rejects(
    rt.run({ cwd: dir, spec: getSpec('gemini'), bin: process.execPath, transport: 'cli', sessionKey: 'gem', prompt: 'hi', nativeResume: { sessionId: 'g1', cwd: dir }, verifyNativeResume: () => true }),
    { code: 'NATIVE_RESUME_UNVERIFIED' }
  );
  await assert.rejects(
    rt.run({ cwd: dir, spec: getSpec('claude'), bin: process.execPath, transport: 'cli', sessionKey: 'cl', prompt: 'hi', nativeResume: { sessionId: 'bad', cwd: dir }, verifyNativeResume: () => true }),
    { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' }
  );
  await assert.rejects(
    rt.run({ cwd: dir, spec: getSpec('kimi'), bin: process.execPath, transport: 'acp', sessionKey: 'km', prompt: 'hi', nativeResume: { sessionId: 'k1', cwd: dir } }),
    { code: 'KIMI_NATIVE_RESUME_UNVERIFIED' }
  );
  assert.equal(claudeNativeResumeUnverified().code, 'CLAUDE_NATIVE_RESUME_UNVERIFIED');
  assert.equal(kimiNativeResumeUnverified().code, 'KIMI_NATIVE_RESUME_UNVERIFIED');
  assert.equal(cliNativeResumeUnverified('pi').code, 'NATIVE_RESUME_UNVERIFIED');

  // Pre-initialize exit race: openclaw exits after start() before initialize() is called.
  const openclaw = getSpec('openclaw');
  const eofBin = writeExecutableScript(dir, 'openclaw-early-eof', 'process.exit(0);');
  const earlyClient = new AcpClient({ spec: openclaw, bin: eofBin, cwd: dir });
  try {
    await earlyClient.start();
    await new Promise(resolve => setTimeout(resolve, 150));
    await assert.rejects(
      earlyClient.initialize(1000),
      err => err.code === 'OPENCLAW_GATEWAY_UNAVAILABLE' &&
        err.message === 'OpenClaw Gateway 未启动或无法连接（默认 127.0.0.1:19001），请先启动 OpenClaw Gateway 后重试'
    );
  } finally {
    await earlyClient.close();
  }

  // Real AgentRuntime -> runAgent integration with symlinked nativeResume.cwd for Pi and Codex.
  const linkDir = path.join(path.dirname(dir), 'rt-link-' + path.basename(dir));
  fs.symlinkSync(dir, linkDir);
  t.after(() => fs.rmSync(linkDir, { force: true }));
  const realRt = new AgentRuntime({ dir: path.join(dir, 'rt-real') });
  t.after(() => realRt.closeAll());

  const piMock = mockCliSpawn({
    stdout: [
      { type: 'session', id: 'pi-real-1', cwd: dir },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'pi real ok' } }
    ]
  });
  const piBin = writeExecutableScript(dir, 'real-pi', 'process.exit(0);');
  const piEvents = [];
  const piRealOut = await realRt.run({
    cwd: dir,
    spec: getSpec('pi'),
    bin: piBin,
    transport: 'cli',
    sessionKey: 'pi:real',
    prompt: 'hello real pi',
    model: 'anthropic/claude-sonnet-4-5',
    nativeResume: { sessionId: 'pi-real-1', cwd: linkDir },
    verifyNativeResume: () => true,
    spawn: piMock.spawn,
    onDispatch: () => piEvents.push('dispatch'),
    onSession: proof => piEvents.push(proof)
  });
  assert.equal(piRealOut.resumed, true);
  assert.equal(piRealOut.sessionEvidence, 'pi-cli-resume');
  assert.equal(piEvents[0], 'dispatch');
  assert.equal(piEvents[1].sessionId, 'pi-real-1');
  assert.equal(piMock.calls[0].args[piMock.calls[0].args.indexOf('--session') + 1], 'pi-real-1');
});
