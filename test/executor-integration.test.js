'use strict';

// Real framework schedulers and real child processes, with deterministic local
// model/protocol fixtures. This does not exercise desktop wiring or accounts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Store } = require('../src/store');
const agents = require('../src/agents');
const { AgentRuntime } = require('../src/agent-runtime');
const { runAgentTools, describeAgentDriver } = require('../src/agent-driver');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ExecutorService } = require('../src/executor-service');
const { createExecutorCheckpoint } = require('../src/executor-checkpoint');
const FAKE = path.join(__dirname, 'fake-agent.js');
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

async function waitFor(check, message) {
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(message);
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-executor-integration-')));
  let store = new Store(path.join(root, 'store'));
  const homes = path.join(root, 'native-home'); fs.mkdirSync(homes);
  // Only this owned bootstrap performs deterministic filesystem work; fake-agent
  // remains the existing actual ACP/CLI protocol process. It is not a vendor CLI.
  const bootstrap = path.join(root, 'protocol-bootstrap.cjs');
  fs.writeFileSync(bootstrap, `'use strict';
const fs = require('node:fs'), path = require('node:path');
if (process.cwd() !== process.env.OWNED_EXPECTED_CWD) throw Error('wrong fixture cwd');
const target = path.resolve(process.cwd(), '../files/handoff.txt');
const before = fs.readFileSync(target, 'utf8');
fs.appendFileSync(target, process.env.OWNED_APPEND + '\\n');
process.env.FAKE_AGENT_REPLY = 'native-protocol-fixture|' + process.env.OWNED_APPEND + '|before:' + before;
require(${JSON.stringify(FAKE)});
`);
  const specs = [
    { id: 'owned-acp', name: 'Owned ACP protocol fixture', bin: process.execPath, cli: null,
      acp: { args: [bootstrap, 'acp'] }, defaultTransport: 'acp',
      adapter: { capabilities: { models: 'native-default', sessions: 'acp-load', mcp: 'none' } } },
    { id: 'owned-cli', name: 'Owned CLI protocol fixture', bin: process.execPath,
      cli: { args: [bootstrap, 'exec', '--json', '-'], stdin: true }, acp: null,
      adapter: { capabilities: { models: 'native-default', sessions: 'oneshot', mcp: 'none' } } }
  ];
  const nativeCatalog = { CATALOG: specs, getSpec: id => specs.find(spec => spec.id === id), detectAgents: agents.detectAgents };
  const catalog = new ExecutorCatalog({ runtime: nativeCatalog, env: { PATH: path.dirname(process.execPath) } });
  const baseBots = ['bot_a', 'bot_b'].map((id, index) => ({ id, name: id, model: 'owned-model', harness: 'dsh', agent: null,
    persona: 'persona-' + id, memory: { profile: 'private-memory-' + id, journal: [] },
    messages: [{ role: 'user', content: 'original-context-' + id }], files: [], skills: [],
    permissionRevision: 0, settingsRevision: 0, toolsEnabled: true, containerEnabled: false,
    executionLocation: 'local', providerId: '', createdAt: index + 1 }));
  assert.equal(store.save({ bots: baseBots, primaryBotId: 'bot_a', activeId: 'bot_a' }).ok, true);
  for (const id of ['bot_a', 'bot_b']) { store.ensureWork(id); assert.equal(store.writeFile(id, 'handoff.txt', 'seed-' + id + '\n').ok, true); }
  let runtime = new AgentRuntime({ dir: path.join(root, 'native-sessions') });
  let service;
  const modelCalls = [], dispatches = [], approvals = [], apiChecks = [];
  const events = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  const checkpoint = bot => createExecutorCheckpoint({ store, dir: path.join(root, 'checkpoints') })(bot);
  const context = (bot, label) => [{ role: 'system', content: bot.persona + '\n' + bot.memory.profile },
    ...structuredClone(bot.messages), { role: 'user', content: 'owned-turn:' + label }];
  catalog.checkApi = (request, { bot }) => { apiChecks.push({ ...request, botId: bot?.id }); return { ok: true }; };

  const execute = async ({ bot, prepared, binding, options, signal, guard }) => {
    guard();
    const { label, expectedBefore } = options, messages = context(bot, label);
    assert.ok(JSON.stringify(messages).includes('original-context-' + bot.id));
    assert.ok(!JSON.stringify(messages).includes('private-memory-' + (bot.id === 'bot_a' ? 'bot_b' : 'bot_a')));
    const dispatch = { botId: bot.id, executorId: prepared.id, kind: prepared.kind, label, generation: binding.generation };
    dispatches.push(dispatch);
    if (prepared.kind === 'api') {
      let count = 0;
      const result = await runAgentTools({ botId: bot.id, context: { botId: bot.id }, messages, signal,
        dshRuntimeRoot: path.join(root, 'dsh-profiles'), dshRuntimeModule: '@openbot/bot-agent-runtime',
        dshNodeExecutable: process.execPath, allowedTools: ['files_read', 'files_write'], beforeModel: guard,
        callModel: async request => {
          guard(); count++;
          modelCalls.push({ botId: bot.id, engine: prepared.harness, label, number: count, messages: structuredClone(request.messages) });
          assert.ok(JSON.stringify(request.messages).includes('private-memory-' + bot.id));
          assert.ok(!JSON.stringify(request.messages).includes('private-memory-' + (bot.id === 'bot_a' ? 'bot_b' : 'bot_a')));
          if (count === 1) return { tool_calls: [call('files_read', { botId: bot.id, name: 'handoff.txt' }, label + '-read')] };
          if (count === 2) {
            const read = request.messages.filter(message => message.role === 'tool').at(-1);
            assert.ok(read && JSON.stringify(read).includes(expectedBefore.trim().split('\n').at(-1)));
            return { tool_calls: [call('files_write', { botId: bot.id, name: 'handoff.txt', content: expectedBefore + label + '\n' }, label + '-write')] };
          }
          assert.equal(count, 3, 'no framework replays the completed fixture turn');
          return { content: 'actual-api-framework|' + prepared.harness + '|' + label };
        },
        approve: async request => { guard(); approvals.push({ botId: bot.id, label, name: request.name }); return true; },
        deps: {
          readFile: async (id, name) => { guard(); assert.equal(id, bot.id); return store.readFile(id, name, { strict: true }); },
          writeFile: async input => { guard(); assert.equal(input.botId, bot.id); return store.writeFile(input.botId, input.name, input.content); }
        }
      }, prepared.harness);
      assert.equal(result.stop, 'done'); assert.equal(result.engine, prepared.harness);
      assert.equal(result.engineVersion, describeAgentDriver(prepared.harness).version);
      assert.equal(result.calls.length, 2); assert.ok(result.calls.every(row => row.ok));
      dispatch.evidence = 'actual-api-framework';
      return result;
    }
    const stat = fs.statSync(prepared.executableIdentity.path);
    for (const key of ['dev', 'ino', 'size', 'mtimeMs']) assert.equal(stat[key], prepared.executableIdentity[key]);
    const cwd = store.ensureWork(bot.id), stem = path.join(root, bot.id + '-' + binding.generation);
    dispatch.cwd = cwd; dispatch.bin = prepared.executableIdentity.path;
    dispatch.log = stem + '.jsonl'; dispatch.pidFile = stem + '.pid'; dispatch.evidence = 'native-protocol-fixture';
    const nativeOptions = { spec: nativeCatalog.getSpec(prepared.agent.id), bin: prepared.executableIdentity.path,
      transport: prepared.transport, cwd, prompt: agents.composePrompt(messages), signal, beforeExecute: guard,
      sessionKey: 'integration:' + bot.id, timeoutMs: 15000,
      env: { PATH: path.dirname(process.execPath), HOME: homes, LANG: 'C.UTF-8',
        OWNED_EXPECTED_CWD: cwd, OWNED_APPEND: label,
        FAKE_AGENT_FAST: '1', FAKE_AGENT_ECHO: '1', FAKE_AGENT_ACP_LOAD: '1',
        FAKE_AGENT_DELAY: String(options.delay || 0), FAKE_AGENT_LOG: dispatch.log, FAKE_AGENT_PID_FILE: dispatch.pidFile } };
    return prepared.transport === 'acp' ? runtime.run(nativeOptions) : agents.runAgent(nativeOptions);
  };
  const buildService = () => new ExecutorService({ catalog, getState: () => store.load(), commitState: next => store.save(next),
    authorize: () => true, checkpoint, execute, closeSessions: id => runtime.reset('integration:' + id) });
  service = buildService();
  t.after(async () => { await runtime.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const bot = id => store.load().bots.find(row => row.id === id);
  return { root, catalog, modelCalls, dispatches, approvals, apiChecks, events, bot, checkpoint,
    store: () => store, service: () => service, runtime: () => runtime,
    async switch(id, executorId) {
      const binding = service.binding(id);
      return service.switch({ botId: id, executorId, ...(executorId.startsWith('agent:') ? {} : { model: 'owned-model' }),
        expectedRevision: binding.revision, requestId: 'switch-' + id + '-' + binding.revision });
    },
    async run(id, label, extra = {}) {
      const expectedBefore = store.readFile(id, 'handoff.txt', { strict: true });
      const result = await service.run({ botId: id, label, expectedBefore, ...extra });
      const state = store.load(), own = state.bots.find(row => row.id === id);
      own.messages.push({ role: 'assistant', content: result.text });
      assert.equal(store.save(state).ok, true);
      return result;
    },
    async restart() {
      await runtime.closeAll();
      store = new Store(path.join(root, 'store'));
      runtime = new AgentRuntime({ dir: path.join(root, 'native-sessions') });
      service = buildService();
      await service.recover();
    }
  };
}

test('actual API frameworks + ACP/CLI child fixtures share one Bot across DSH → Pi Core → ACP → CLI → DSH with independent second Bot', { timeout: 60000 }, async t => {
  const x = fixture(t), bBefore = structuredClone(x.bot('bot_b')), bFiles = await x.checkpoint(x.bot('bot_b'));
  const receipts = [], nativePids = [];
  const first = await x.run('bot_a', 'dsh-first'); receipts.push(first.executorReceipt);
  assert.equal(first.engine, 'dsh'); assert.ok(first.dsh.sessionId);
  await x.switch('bot_a', 'pi');
  const pi = await x.run('bot_a', 'pi-core'); receipts.push(pi.executorReceipt); assert.equal(pi.engine, 'pi');
  await x.switch('bot_a', 'agent:owned-acp');
  const acp = await x.run('bot_a', 'acp-fixture'); receipts.push(acp.executorReceipt);
  assert.equal(acp.transport, 'acp'); assert.equal(acp.sessionMode, 'new');
  assert.match(acp.text, /before:seed-bot_a\ndsh-first\npi-core\n/);
  assert.ok(acp.text.includes('original-context-bot_a'));
  const acpDispatch = x.dispatches.at(-1), acpEvents = x.events(acpDispatch.log);
  assert.equal(acpEvents.filter(event => event.method === 'session/prompt').length, 1);
  assert.equal(acpEvents.find(event => event.method === 'session/new').params.cwd, x.store().workDir('bot_a'));
  const acpPid = Number(fs.readFileSync(acpDispatch.pidFile, 'utf8')); nativePids.push(acpPid); assert.ok(alive(acpPid));
  await x.switch('bot_a', 'agent:owned-cli');
  assert.equal(alive(acpPid), false, 'switch waits for the actual ACP process to exit');
  assert.equal(x.runtime().status('integration:bot_a').sessionId, null);
  const cli = await x.run('bot_a', 'cli-fixture'); receipts.push(cli.executorReceipt);
  assert.equal(cli.transport, 'cli'); assert.equal(cli.sessionMode, 'oneshot');
  assert.match(cli.text, /before:seed-bot_a\ndsh-first\npi-core\nacp-fixture\n/);
  const cliDispatch = x.dispatches.at(-1), cliEvents = x.events(cliDispatch.log);
  assert.equal(cliEvents.length, 1); assert.ok(cliEvents[0].prompt.includes('original-context-bot_a'));
  assert.ok(cliEvents[0].prompt.includes('private-memory-bot_a')); assert.ok(!cliEvents[0].prompt.includes('private-memory-bot_b'));
  const cliPid = Number(fs.readFileSync(cliDispatch.pidFile, 'utf8')); nativePids.push(cliPid); assert.equal(alive(cliPid), false);
  await x.switch('bot_a', 'dsh');
  const final = await x.run('bot_a', 'dsh-return'); receipts.push(final.executorReceipt);
  assert.equal(final.engine, 'dsh');
  const expected = 'seed-bot_a\ndsh-first\npi-core\nacp-fixture\ncli-fixture\ndsh-return\n';
  assert.equal(x.store().readFile('bot_a', 'handoff.txt'), expected);
  assert.deepEqual(receipts.map(receipt => receipt.executorId), ['dsh', 'pi', 'agent:owned-acp', 'agent:owned-cli', 'dsh']);
  assert.deepEqual(receipts.map(receipt => receipt.generation), [0, 1, 2, 3, 4]);
  assert.equal(new Set(receipts.map(receipt => receipt.runId)).size, 5);
  assert.equal(x.bot('bot_a').executorState.status, 'idle');
  assert.deepEqual(x.bot('bot_b'), bBefore); assert.deepEqual(await x.checkpoint(x.bot('bot_b')), bFiles);
  assert.equal(x.store().load().primaryBotId, 'bot_a'); assert.equal(x.store().load().activeId, 'bot_a');
  const aBeforeB = structuredClone(x.bot('bot_a')), aFiles = await x.checkpoint(x.bot('bot_a'));
  await x.switch('bot_b', 'legacy');
  const legacy = await x.run('bot_b', 'legacy-second-bot');
  assert.equal(legacy.engine, 'legacy'); assert.equal(x.store().readFile('bot_b', 'handoff.txt'), 'seed-bot_b\nlegacy-second-bot\n');
  assert.deepEqual(x.bot('bot_a'), aBeforeB); assert.deepEqual(await x.checkpoint(x.bot('bot_a')), aFiles);
  assert.deepEqual(x.dispatches.map(row => row.evidence), ['actual-api-framework', 'actual-api-framework', 'native-protocol-fixture',
    'native-protocol-fixture', 'actual-api-framework', 'actual-api-framework']);
  assert.equal(x.modelCalls.length, 12); assert.equal(x.approvals.length, 4);
  const dispatchCount = x.dispatches.length, saved = structuredClone(x.store().load().bots);
  await x.restart();
  assert.deepEqual(x.store().load().bots, saved); assert.equal(x.dispatches.length, dispatchCount, 'restart does not replay any task');
  assert.equal(x.store().readFile('bot_a', 'handoff.txt'), expected);
  for (const pid of nativePids) assert.equal(alive(pid), false);
});

test('actual ACP cancellation drains its child, preserves partial file effects and blocks switch/replay across Store restart until explicit resolution', { timeout: 60000 }, async t => {
  const x = fixture(t);
  await x.switch('bot_a', 'agent:owned-acp');
  const running = x.run('bot_a', 'cancelled-native-effect', { delay: 5000 });
  const rejected = assert.rejects(running, error => error.code === 'ABORTED' || /已停止/.test(error.message));
  await waitFor(() => x.dispatches.length && x.events(x.dispatches[0].log).some(row => row.method === 'session/prompt'), 'owned ACP prompt was not submitted');
  const dispatch = x.dispatches[0], pid = Number(fs.readFileSync(dispatch.pidFile, 'utf8'));
  assert.equal(alive(pid), true);
  await assert.rejects(x.switch('bot_a', 'dsh'), { code: 'EXECUTOR_BUSY' });
  const stopped = await x.service().stop('bot_a'); await rejected;
  assert.equal(alive(pid), false); assert.equal(stopped.state.status, 'unknown');
  assert.equal(stopped.state.effectMayHaveStarted, true);
  assert.equal(x.store().readFile('bot_a', 'handoff.txt'), 'seed-bot_a\ncancelled-native-effect\n');
  assert.equal(x.events(dispatch.log).filter(row => row.method === 'session/prompt').length, 1);
  await x.restart();
  assert.equal(x.service().inspect('bot_a').state.status, 'unknown');
  await assert.rejects(x.run('bot_a', 'forbidden-replay'), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  await assert.rejects(x.switch('bot_a', 'dsh'), { code: 'EXECUTOR_OUTCOME_UNKNOWN' });
  assert.equal(x.dispatches.length, 1);
  const unknown = x.service().inspect('bot_a');
  await x.service().resolveUnknown({ botId: 'bot_a', expectedRevision: unknown.binding.revision,
    runId: unknown.state.runId, confirmed: true, note: 'Owned protocol fixture process exited; partial handoff file inspected.' });
  await x.switch('bot_a', 'legacy');
  const resumed = await x.run('bot_a', 'after-explicit-resolution'); assert.equal(resumed.engine, 'legacy');
  assert.equal(x.store().readFile('bot_a', 'handoff.txt'), 'seed-bot_a\ncancelled-native-effect\nafter-explicit-resolution\n');
  assert.equal(x.store().readFile('bot_b', 'handoff.txt'), 'seed-bot_b\n');
});

test('two Bots concurrently use distinct real ACP processes, sessions, files and prompts; switching one drains only its process', { timeout: 60000 }, async t => {
  const x = fixture(t);
  await x.switch('bot_a', 'agent:owned-acp');
  await x.switch('bot_b', 'agent:owned-acp');
  const [a, b] = await Promise.all([x.run('bot_a', 'parallel-a'), x.run('bot_b', 'parallel-b')]);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.ok(a.text.includes('private-memory-bot_a')); assert.ok(!a.text.includes('private-memory-bot_b'));
  assert.ok(b.text.includes('private-memory-bot_b')); assert.ok(!b.text.includes('private-memory-bot_a'));
  assert.equal(x.store().readFile('bot_a', 'handoff.txt'), 'seed-bot_a\nparallel-a\n');
  assert.equal(x.store().readFile('bot_b', 'handoff.txt'), 'seed-bot_b\nparallel-b\n');
  const da = x.dispatches.find(row => row.botId === 'bot_a'), db = x.dispatches.find(row => row.botId === 'bot_b');
  const pa = Number(fs.readFileSync(da.pidFile, 'utf8')), pb = Number(fs.readFileSync(db.pidFile, 'utf8'));
  assert.notEqual(pa, pb); assert.ok(alive(pa)); assert.ok(alive(pb));
  assert.equal(x.events(da.log).filter(row => row.method === 'session/prompt').length, 1);
  assert.equal(x.events(db.log).filter(row => row.method === 'session/prompt').length, 1);
  const bBefore = structuredClone(x.bot('bot_b'));
  await x.switch('bot_a', 'dsh');
  assert.equal(alive(pa), false); assert.equal(alive(pb), true);
  assert.deepEqual(x.bot('bot_b'), bBefore);
  assert.equal(x.runtime().status('integration:bot_a').active, false);
  assert.equal(x.runtime().status('integration:bot_b').sessionId, b.sessionId);
  await x.restart();
  assert.equal(alive(pb), false); assert.equal(x.dispatches.length, 2);
  assert.equal(x.bot('bot_a').executorState.status, 'idle'); assert.equal(x.bot('bot_b').executorState.status, 'idle');
});
