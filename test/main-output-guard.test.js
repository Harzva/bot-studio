'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { DesktopTools } = require('../src/desktop-tools');
const { TEXT, UNAVAILABLE_TEXT } = require('../src/memory-output-guard');
const personalMemory = require('../src/personal-memory');
const { createAgentSettingsHost } = require('../src/agent-settings-host');
const { runToolLoop } = require('../src/tools');
// Reuse the existing actual-main/real Store/Executor/Dispatch/Steering fixture
// without registering its test cases a second time. Only model/native protocol
// responses are controlled here; no GUI, provider or real user home is used.
const fixturePath = path.join(__dirname, 'main-desktop-steering.test.js');
const fixtureSource = fs.readFileSync(fixturePath, 'utf8');
const fixture = new Function('require', '__dirname', fixtureSource.slice(0, fixtureSource.indexOf("\ntest('")) + '\nreturn fixture;')(
  createRequire(fixturePath), __dirname);
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function block(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert(a >= 0 && b > a); return source.slice(a, b);
}
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }
function memoryHost(f) { return new DesktopTools({ store: f.store, getState: () => f.sandbox.currentState }); }
function bindActualSettings(f) {
  const host = createAgentSettingsHost({ home: f.dir, getState: () => f.sandbox.currentState,
    commitState: next => { const saved = f.store.save(next); if (saved.ok) f.sandbox.replaceCurrentState(next); return saved; } });
  Object.assign(f.sandbox, { require: createRequire(path.join(__dirname, '../main.js')), desktopTools: memoryHost(f),
    // JSON-only actor identity crosses the VM realm; native functions/signals
    // and all real AgentSettingsHost authorization checks remain intact.
    agentSettings: { depsFor: (actor, context) => host.depsFor(JSON.parse(JSON.stringify(actor)), context) },
    superterminalHost: () => { throw Error('Optional terminal is inactive'); },
    superterminalScope: () => { throw Error('Optional terminal is inactive'); }, superterminalChanged() {},
    desktopPluginHost: { contributions: null }, primaryIdentity: require('../src/primary-identity').primaryIdentity });
  vm.runInContext(block('function settingsToolEvent(', '\nfunction commitAgentSettingsState('), f.sandbox);
}
function settingsReadReply(botId) { return { message: { role: 'assistant', content: '', tool_calls: [
  { id: 'read-class', type: 'function', function: { name: 'settings_read', arguments: JSON.stringify({ target: 'class', botId }) } }
] } }; }
function remove(f) {
  const deps = memoryHost(f).depsFor('writer'), view = deps.readMemory('writer');
  return deps.writeMemory('writer', { operation: 'remove', recordId: view.records[0].id,
    expectedVersion: view.records[0].version, expectedRevision: view.revision });
}
async function finished(f, id) {
  assert.equal((await f.terminal(id)).status, 'succeeded');
  await Promise.allSettled([...f.sandbox.executionSet]);
  // Completion publication is the coordinator's promise continuation.
  await new Promise(resolve => setImmediate(resolve));
  const done = f.outputs.find(row => row.channel === 'llm:done' && row.streamId === id);
  const disk = f.store.load().bots[0].messages.find(row => row.runId === id);
  assert(done); assert(disk); assert.equal(done.text, disk.text);
  assert.equal(done.message.text, disk.text);
  return { done, disk };
}

test('actual native deltas split across a deletion never escape before the guarded durable final', async t => {
  const entered = deferred(), complete = deferred();
  const f = await fixture(t, { bot: { agent: { id: 'fixture-native', transport: 'cli' }, memory: { profile: 'Velvet CODE-7391', journal: [] } },
    runNativeTask: async request => { request.onDelta('Velvet CO'); entered.resolve(request); await complete.promise;
      request.onDelta('DE-7391'); return { text: 'I recall Velvet CODE-7391.' }; } });
  t.after(() => complete.resolve());
  await f.chat(f.request('split-delete')); await entered.promise;
  assert.equal(f.outputs.some(row => row.channel === 'llm:delta'), false);
  const receipt = remove(f); assert.equal(receipt.records[0].deleted, true);
  assert.equal(receipt.records[0].version, 2);
  complete.resolve();
  const { done } = await finished(f, 'split-delete');
  assert.equal(done.text, TEXT); assert.equal(done.outputGuard.modelReplyBlocked, true);
  const deltas = f.outputs.filter(row => row.channel === 'llm:delta');
  assert.equal(deltas.length, 1); assert.equal(deltas[0].text, TEXT);
  assert(!JSON.stringify(f.outputs).includes('CODE-7391'));
});

test('actual plain API completion reads the latest committed deletion after its model promise', async t => {
  const entered = deferred(), complete = deferred();
  const raw = { text: 'The removed value is Velvet CODE-7391.' };
  const f = await fixture(t, { bot: { memory: { profile: 'Velvet CODE-7391', journal: [] } },
    chatOnce: async () => { entered.resolve(); await complete.promise; return raw; } });
  t.after(() => complete.resolve());
  await f.chat(f.request('api-delete')); await entered.promise; remove(f); complete.resolve();
  const { done } = await finished(f, 'api-delete');
  assert.equal(done.text, TEXT); assert.equal(done.outputGuard.modelReplyBlocked, true);
  assert.equal(raw.text, 'The removed value is Velvet CODE-7391.', 'provider response evidence is not rewritten');
});
test('ordinary API actual main settings composition protects real settings result events and keeps raw provider evidence', async t => {
  const value = 'forgotten-' + crypto.randomBytes(12).toString('hex'), raw = [settingsReadReply('writer'), { text: 'Quoted ' + value }];
  const original = JSON.stringify(raw), audit = []; let round = 0;
  const f = await fixture(t, { bot: { persona: value, memory: { profile: value, journal: [] } },
    runAgentTask: request => runToolLoop(request), chatOnce: async () => raw[round++] });
  bindActualSettings(f); f.sandbox.toolHistory.record = event => audit.push(event); remove(f);
  await f.chat(f.request('actual-settings-events')); const { done } = await finished(f, 'actual-settings-events');
  const results = f.outputs.filter(event => event.channel === 'tool:event' && event.type === 'result' && event.name === 'settings_read');
  assert.equal(results.length, 1); assert.equal(results[0].ok, true);
  assert.equal(done.text, TEXT); assert.equal(done.outputGuard.modelReplyBlocked, true);
  assert(!JSON.stringify(f.outputs).includes(value), 'public settings events and terminal cannot leak the removed value');
  assert(!JSON.stringify(audit).includes(value), 'public tool audit uses the same protected events');
  assert.equal(JSON.stringify(raw), original, 'private raw provider responses are preserved, not rewritten into a passing trace');
  assert.equal(round, 2); assert.equal(f.store.load().bots[0].persona, value, 'this does not silently rewrite unrelated settings');
  const deps = f.agentCalls[0].deps;
  assert.equal(typeof deps.memoryOutputGuard.check, 'function'); assert(Object.isFrozen(deps.memoryOutputGuard));
  assert.equal(deps.guardMemoryOutput, undefined);
  assert.equal(f.agentCalls[0].allowedTools.includes('memoryOutputGuard'), false);
});
test('actual main settings guard is actor-bound and does not apply another Bot deletion to its legitimate settings read', async t => {
  const value = 'isolated-' + crypto.randomBytes(12).toString('hex');
  const f = await fixture(t, { bot: { persona: value, memory: { profile: value, journal: [] } } });
  bindActualSettings(f); remove(f);
  f.sandbox.currentState.bots.push({ id: 'other', persona: value, messages: [], memory: { profile: '', journal: [] } });
  assert.equal(f.store.save(f.sandbox.currentState).ok, true);
  for (const botId of ['writer', 'other']) {
    const deps = f.sandbox.settingsDependencies(botId, { spaceId: null }, { runId: 'bound-' + botId, guard() {} }); let round = 0;
    const result = await runToolLoop({ deps, allowedTools: ['settings_read'], context: { botId }, maxSteps: 2,
      onEvent: event => f.sandbox.settingsToolEvent(event, { botId, runId: 'bound-' + botId }),
      callModel: async ({ tools }) => { assert.deepEqual(tools.map(tool => tool.function.name), ['settings_read']); return round++ ? { text: value } : settingsReadReply(botId); } });
    assert.equal(result.calls[0].ok, true);
    assert.equal(result.text, botId === 'writer' ? TEXT : value);
  }
  assert(!JSON.stringify(f.outputs.filter(row => row.botId === 'writer')).includes(value));
  assert(JSON.stringify(f.outputs.filter(row => row.botId === 'other')).includes(value));
});
test('settings policy created before a fresh Store deletion protects its later event against the latest committed tombstone', async t => {
  const value = 'fresh-' + crypto.randomBytes(12).toString('hex'), entered = deferred(), release = deferred();
  const f = await fixture(t, { bot: { persona: value, memory: { profile: value, journal: [] } } });
  t.after(() => release.resolve()); bindActualSettings(f);
  const deps = f.sandbox.settingsDependencies('writer', { spaceId: null }, { runId: 'fresh-settings', guard() {} }); let round = 0;
  const pending = runToolLoop({ deps, allowedTools: ['settings_read'], context: { botId: 'writer' }, maxSteps: 2,
    onEvent: event => f.sandbox.settingsToolEvent(event, { botId: 'writer', runId: 'fresh-settings' }),
    callModel: async () => { if (round++) return { text: 'Configuration inspected.' }; entered.resolve(); await release.promise; return settingsReadReply('writer'); } });
  await entered.promise;
  const store = new (require('../src/store').Store)(f.dir), next = store.load();
  next.bots[0].memory = personalMemory.clearPersonalMemory(next.bots[0].memory, 'writer', 'profile'); assert.equal(store.save(next).ok, true);
  release.resolve(); const result = await pending;
  assert.equal(result.calls[0].ok, true); assert.equal(result.outputGuard.publicTextBlocked, true);
  assert(!JSON.stringify(f.outputs).includes(value));
  assert.equal(f.bot.memory.profile, value, 'the original in-flight state really was stale');
});

test('deletion while terminal waits for tracked cleanup is checked again before publication', async t => {
  const held = deferred(), returned = deferred(), allowFinal = deferred();
  const f = await fixture(t, { bot: { memory: { profile: 'Velvet CODE-7391', journal: [] } }, runAgentTask: async request => {
    request.trackDependency(held.promise); returned.resolve(); await allowFinal.promise; return { text: 'Velvet CODE-7391', stop: 'done' };
  } });
  t.after(() => { allowFinal.resolve(); held.resolve(); });
  await f.chat(f.request('late-delete')); await returned.promise;
  const controller = f.sandbox.streams.get('late-delete'); assert(controller); allowFinal.resolve();
  for (let i = 0; i < 100 && !controller.desktopTerminal; i++) await new Promise(resolve => setImmediate(resolve));
  assert(controller.desktopTerminal);
  assert.equal(f.outputs.some(row => row.channel === 'llm:done'), false);
  remove(f); held.resolve();
  const { done } = await finished(f, 'late-delete');
  assert.equal(done.text, TEXT); assert.equal(done.outputGuard.modelReplyBlocked, true);
});

test('current Bot guard failure closes generated/error exits; another Bot is not filtered by this owner', async t => {
  const f = await fixture(t, { bot: { memory: { profile: 'Velvet CODE-7391', journal: [] } } });
  remove(f);
  assert.equal(f.sandbox.guardBotGeneratedOutput('writer', 'Velvet CODE-7391').text, TEXT);
  const state = f.sandbox.currentState;
  state.bots.push({ id: 'other', messages: [], memory: { profile: '', journal: [] } }); assert.equal(f.store.save(state).ok, true);
  assert.equal(f.sandbox.guardBotGeneratedOutput('other', 'Velvet CODE-7391').text, 'Velvet CODE-7391');
  f.sandbox.desktopTools.guardMemoryOutput = () => { throw new Error('raw Velvet CODE-7391'); };
  const result = f.sandbox.guardDesktopTerminal({ botId: 'writer' }, 'llm:error', { message: 'raw Velvet CODE-7391' });
  assert.equal(result.message, UNAVAILABLE_TEXT); assert.equal(result.outputGuard.unavailable, true);
  assert(!JSON.stringify(result).includes('CODE-7391'));
});

test('new task result message, private artifact, journal and outward task payload share the guard', async t => {
  const f = await fixture(t, { bot: { memory: { profile: 'Velvet CODE-7391', journal: [] } } });
  remove(f);
  Object.assign(f.sandbox, { tasksLib: require('../src/tasks'), safeName: require('../src/store').safeName,
    supervisor: null, board: { save() {} }, require: createRequire(path.join(__dirname, '../main.js')) });
  vm.runInContext(block('function taskResultFile(', '\n/* ---------- 云上节点'), f.sandbox);
  const task = { id: 'generated-task', botId: 'writer', status: 'done', title: 'Result Velvet CODE-7391', instruction: 'Summarize Velvet CODE-7391', output: 'Velvet CODE-7391',
    agentName: 'fixture', personalMemoryRevision: personalMemory.personalMemoryRevision(f.bot.memory, 'writer') };
  const result = f.sandbox.deliverTaskResult(task);
  assert.equal(result.message.text, TEXT); assert.equal(result.file.content, TEXT); assert.equal(result.task.preview, TEXT);
  assert.equal(result.task.title, TEXT); assert.equal(result.task.instruction, TEXT);
  assert(!result.file.name.includes('CODE-7391'));
  assert.equal(task.title, 'Result Velvet CODE-7391', 'private original task evidence remains intact');
  assert.equal(task.instruction, 'Summarize Velvet CODE-7391');
  assert(!JSON.stringify(result).includes('CODE-7391'));
  const disk = f.store.load().bots[0];
  assert.equal(disk.messages.at(-1).text, TEXT); assert.equal(disk.files.at(-1).content, TEXT);
  assert(!disk.memory.journal.some(row => row.text.includes('CODE-7391')));
  assert.equal(f.store.readFile('writer', result.file.name), TEXT);
});

test('a later safe template preserves the original SDK model/public rejection flags', async t => {
  const f = await fixture(t);
  const out = f.sandbox.guardBotGeneratedResult('writer', { text: 'Safe template', outputGuard: {
    enabled: true, modelReplyBlocked: true, publicTextBlocked: true, unavailable: true } });
  const terminal = f.sandbox.guardDesktopTerminal({ botId: 'writer' }, 'llm:done', out);
  assert.deepEqual(JSON.parse(JSON.stringify(terminal.outputGuard)), {
    enabled: true, modelReplyBlocked: true, publicTextBlocked: true, unavailable: true });
});

test('actual summary and screen-description IPC results guard new generated text before returning', async t => {
  const f = await fixture(t, { bot: { memory: { profile: 'Velvet CODE-7391', journal: [] } },
    chatOnce: async () => ({ text: 'Quoted Velvet CODE-7391.' }) });
  remove(f); f.sandbox.desktopTools = memoryHost(f);
  f.sandbox.config.view = () => ({ summaryModel: 'fixture-model' });
  Object.assign(f.sandbox, { require: createRequire(path.join(__dirname, '../main.js')),
    handle: (name, fn) => f.ipc.set(name, fn), memorySummaryReceipts: { capture: () => ({}), issue: () => true } });
  vm.runInContext(block("  handle('llm:summarize',", "\n  handle('space:import',"), f.sandbox);
  for (const botId of [undefined, '', '../writer', 'missing']) {
    const rejected = await f.ipc.get('llm:summarize')(f.event, { botId, messages: [{ role: 'bot', text: 'old summary' }] });
    assert.equal(rejected.ok, false); assert.equal(rejected.code, 'SUMMARY_BOT_REQUIRED');
  }
  assert.equal(f.modelCalls.length, 0, 'missing/invalid/nonexistent owner is rejected before any model dispatch');
  const summary = await f.ipc.get('llm:summarize')(f.event, { botId: 'writer', messages: [{ role: 'bot', text: 'old summary' }] });
  assert.equal(summary.ok, true, JSON.stringify(summary)); assert.equal(summary.text, TEXT);
  f.sandbox.screens.capture = async () => ({ ok: true, dataUrl: 'data:image/png;base64,AA==' });
  vm.runInContext(block('async function describeScreen(', '\n/* ============================================================'), f.sandbox);
  const description = await f.sandbox.describeScreen('writer');
  assert.equal(description.ok, true); assert.equal(description.text, TEXT);
});
