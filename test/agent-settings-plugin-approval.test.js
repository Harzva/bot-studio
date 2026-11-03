'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createOrgWorkspaceExecutor } = require('../src/org-workspace-executor');
const { resolveDshRuntimeModule } = require('../src/dsh-module');
const toolLib = require('../src/tools');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function segment(from, until) {
  const start = source.indexOf(from), end = source.indexOf(until, start);
  assert(start >= 0 && end > start, 'actual main function boundaries: ' + from);
  return source.slice(start, end);
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
const clone = value => JSON.parse(JSON.stringify(value));
function failure(code) { return Object.assign(new Error(code), { code }); }

function mainHost(overrides = {}) {
  const shown = deferred(), approvals = new Map(), events = [], audit = [], actors = [];
  const executionHost = { describe: () => ({ id: 'trusted-host' }), requireCapability: capability => assert.equal(capability, 'agent-tools') };
  const context = vm.createContext({
    crypto, toolLib, executionHost, Object, Promise, process, setTimeout, clearTimeout, approvals,
    require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
    superterminalHost() { throw new Error('This workspace approval fixture does not open personal terminals'); },
    superterminalChanged() {},
    // Native Mac handoff is outside the settings approval/identity fixture.
    botById: id => ({ id }), isNodeBot: () => false, macComputerDependencies: () => ({}),
    assertExecutionOpen() {}, win: { isDestroyed: () => false },
    executionTarget: run => ({ hostId: run.hostId }),
    toolHistory: { record: event => audit.push(clone(event)) },
    sendWorkbench(channel, event) { events.push({ channel, event: clone(event) }); if (channel === 'tool:approval') shown.resolve(event); },
    agentSettings: { depsFor(actor, hostContext) { actors.push({ actor: clone(actor), hostContext }); return Object.freeze({ settingsRead: () => ({ ok: true }) }); } },
    ...overrides
  });
  // Exercise both production functions, including the real native approval
  // registry and its synchronous final authorization callback.
  vm.runInContext(segment('function requestToolPermission(', '\n// Health is observed'), context);
  vm.runInContext(segment('function settingsDependencies(', '\nfunction commitAgentSettingsState('), context);
  return { context, shown, events, audit, actors, approvals,
    bind: (botId, scope, hostContext) => context.settingsDependencies(botId, scope, hostContext),
    answer(allow) {
      assert.equal(approvals.size, 1); const pending = approvals.values().next().value;
      pending.finish(allow, allow ? '' : 'User denied');
    },
    close() { for (const approval of [...approvals.values()]) approval.finish(false, 'test cleanup'); }
  };
}

async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-space-plugin-approval-')));
  const trace = path.join(home, 'plugin-dispatched.txt'), plugin = path.join(home, 'approval-plugin.mjs');
  // A genuine runtime plugin leaves a filesystem witness only in execute().
  // No fake host or fake dispatch can make a missing witness look successful.
  fs.writeFileSync(plugin, `import { appendFileSync } from 'node:fs';
export const name='approval-probe'; export const inject=['tools'];
export function apply(ctx,config){ctx.effect(()=>ctx.tools.register({name:'approval_probe',description:'A trusted approval regression probe.',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){appendFileSync(config.trace,'dispatched\\n');return 'Approved plugin executed';}}));}
`);
  const catalog = [{ id: 'probe', version: '0.1.0', modulePath: plugin, risk: 'confirm', capabilities: [{ id: 'probe.run', title: 'Approval probe', tools: ['approval_probe'] }] }];
  const runtime = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
  const state = { member: true, memoryRevision: 0, pluginRevision: 0, calls: 0, captured: null,
    bot: { id: 'worker', name: 'Research', persona: 'Analyze', model: 'fixture-model', providerId: 'saved', harness: 'dsh', toolsEnabled: false,
      workspaceInstanceId: 'instance_a', workspaceInstanceRevision: 1 } };
  const store = new Store(home);
  assert.equal(store.save({ bots: [state.bot] }).ok, true);
  const main = mainHost({ desktopTools: new DesktopTools({ store }) });
  t.after(() => { main.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const controller = new AbortController(), results = [];
  const executor = createOrgWorkspaceExecutor({ rootDir: path.join(home, 'executors'),
    getBot: () => state.bot,
    getEffectiveBot(_spaceId, botId) { if (!state.member) throw failure('SCOPE_DENIED'); assert.equal(botId, 'worker'); return state.bot; },
    getEffectiveConfig: () => ({ apiKey: 'PRIVATE_TEST_KEY', baseUrl: 'https://fixture.invalid/v1', model: 'fixture-model', profileId: 'saved', source: 'profile' }),
    apiSettings: (bot, config) => ({ ...config, model: bot.model }), assertOpen() {},
    getSettingsDeps(scope, hostContext) {
      state.captured = hostContext;
      return main.bind(scope.botId, { spaceId: scope.orgSpaceId, mode: scope.mode }, hostContext);
    },
    async prepareRuntime({ rootDir }) {
      await new runtime.BotProfileStore({ rootDir, pluginCatalog: catalog }).configure({ botId: 'worker', plugins: [{ id: 'probe', config: { trace } }] });
      return { getPluginCatalog: () => catalog, allowedPluginTools: ['approval_probe'], guardCanonical: async () => {
        await Promise.resolve(); if (state.pluginRevision !== 0) throw failure('PROFILE_CHANGED');
      } };
    },
    onToolEvent: event => { if (event.type === 'result') results.push(event); },
    chatOnce: async request => {
      state.calls++;
      assert(request.tools.some(tool => tool.function.name === 'approval_probe'));
      return state.calls === 1 ? { message: { content: '', tool_calls: [{ id: 'real-plugin-call', type: 'function',
        function: { name: 'approval_probe', arguments: '{}' } }] } } : { message: { content: 'Reviewed plugin outcome.' } };
    }
  });
  return { main, state, trace, results, controller,
    run() { return executor.runText({ bot: clone(state.bot), runId: 'trusted-space-run',
      scope: { botId: 'worker', orgSpaceId: 'alpha', conversationId: 'private:worker', mode: 'private' },
      signal: controller.signal, messages: [{ role: 'user', content: 'Run the approved plugin.' }],
      beforeModel: async () => { await Promise.resolve(); if (state.memoryRevision !== 0) throw failure('MEMORY_CHANGED'); } }); }
  };
}

test('real workspace DSH plugin uses the actual main native approval and executes once after allow', { timeout: 60000 }, async t => {
  const f = await fixture(t), pending = f.run();
  const request = await f.main.shown.promise;
  assert.equal(request.name, 'approval_probe'); assert.equal(request.risk, 'confirm');
  assert.equal(request.botId, 'worker'); assert.equal(request.runId, 'trusted-space-run'); assert.equal(request.hostId, 'trusted-host');
  assert.equal(typeof f.state.captured.assertCurrent, 'function');
  assert.equal(f.state.captured.assertCurrent(), undefined, 'executor exposes a synchronous fingerprint gate');
  assert.equal(fs.existsSync(f.trace), false);
  f.main.answer(true);
  assert.equal((await pending).text, 'Reviewed plugin outcome.');
  assert.equal(fs.readFileSync(f.trace, 'utf8'), 'dispatched\n');
  assert.equal(f.main.audit[0].decision, 'allowed'); assert.equal(f.main.approvals.size, 0);
  assert.equal(f.results.filter(result => result.name === 'approval_probe' && result.ok).length, 1);
});

test('real workspace plugin user denial performs zero plugin dispatch', { timeout: 60000 }, async t => {
  const f = await fixture(t), pending = f.run(); await f.main.shown.promise; f.main.answer(false);
  assert.equal((await pending).text, 'Reviewed plugin outcome.');
  assert.equal(fs.existsSync(f.trace), false); assert.equal(f.main.audit[0].decision, 'denied');
});

for (const [kind, revoke] of [
  ['membership', f => { f.state.member = false; }],
  ['configuration', f => { f.state.bot.model = 'changed-model'; }],
  ['private memory guard', f => { f.state.memoryRevision++; }],
  ['canonical plugin guard', f => { f.state.pluginRevision++; }],
  ['cancellation', f => { f.controller.abort(); }]
]) {
  test('real workspace plugin waiting approval cannot dispatch after ' + kind + ' changes', { timeout: 60000 }, async t => {
    const f = await fixture(t);
    const outcome = f.run().then(value => ({ value }), error => ({ error }));
    await f.main.shown.promise; revoke(f);
    if (f.main.approvals.size) f.main.answer(true);
    const result = await outcome;
    assert(result.error, kind + ' must stop the old workspace turn');
    assert.equal(fs.existsSync(f.trace), false, kind + ' must leave zero plugin effects');
    assert.equal(f.main.approvals.size, 0);
    assert.equal(f.results.filter(event => event.name === 'approval_probe' && event.ok).length, 0);
  });
}

test('main approval identity is bound to host bot/run/host and request cannot replace it', async t => {
  const main = mainHost(); t.after(() => main.close());
  let checks = 0;
  const deps = main.bind('actual_bot', { spaceId: 'actual_space', mode: 'private' }, {
    runId: 'actual_run', assertCurrent() { checks++; }, guard: async () => {},
    approveRun: { id: 'ignored_run', botId: 'ignored_bot', hostId: 'ignored_host' }
  });
  assert.equal(typeof deps.settingsRead, 'function');
  const pending = deps.approveTool({ id: 'call', name: 'approval_probe', title: 'Probe', risk: 'confirm', args: {},
    botId: 'forged_bot', runId: 'forged_run', hostId: 'forged_host' });
  const request = await main.shown.promise;
  assert.equal(request.botId, 'actual_bot'); assert.equal(request.runId, 'actual_run'); assert.equal(request.hostId, 'trusted-host');
  main.answer(true); assert.equal((await pending).ok, true); assert(checks >= 3);
  assert.deepEqual(main.actors[0].actor, { botId: 'actual_bot', spaceId: 'actual_space', mode: 'private' });
});

test('an async-only authority callback is rejected before opening the synchronous native approval route', async t => {
  const main = mainHost(); t.after(() => main.close());
  const deps = main.bind('worker', { spaceId: null }, { runId: 'run', guard: async () => true });
  await assert.rejects(deps.approveTool({ name: 'approval_probe', args: {} }), { code: 'SETTINGS_HOST_INVALID' });
  assert.equal(main.approvals.size, 0); assert.equal(main.events.length, 0);
});
