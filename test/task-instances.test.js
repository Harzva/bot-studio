'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { TaskBoard, newTask, publicTask } = require('../src/tasks');
const { planApiDispatch, runApiDispatch, apiTextConcurrencyKey } = require('../src/delegation');
const { taskInstanceDirectory, dshInstanceDirectory } = require('../src/task-instance');
const { describeAgentDriver } = require('../src/agent-driver');
const { createDshHost } = require('../src/dsh-host');
const { runDshAgent, inspectDshCapabilities } = require('../src/dsh-agent');

const runtimeModule = pathToFileURL(require.resolve('@openbot/bot-agent-runtime')).href;
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
async function until(check) {
  for (let n = 0; n < 1000; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail('owned execution fixture timed out');
}
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-task-instances-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function assignment(id, harness = 'pi', extra = {}) {
  const bot = { id: 'resident_bot', providerId: 'fixture', harness };
  const api = { apiKey: 'OWNED_GATEWAY_KEY', providerId: 'fixture', baseUrl: 'http://owned.invalid/v1', model: 'fixture-model' };
  const driver = describeAgentDriver(harness);
  return { bot, api, driver, task: newTask({ id, botId: bot.id, ...planApiDispatch(bot, api, driver),
    title: id, instruction: id, prompt: 'PRIVATE_TASK_' + id, ...extra }) };
}

for (const harness of ['pi', 'dsh']) {
  test('same resident Bot has two genuinely in-flight ' + harness + ' executions with independent contexts and results', { timeout: 60000 }, async t => {
    const root = fixture(t), requests = [], hosts = [], results = new Map(), releases = new Map();
    const host = createDshHost({ rootDir: path.join(root, 'dsh'), runtimeModule });
    const board = new TaskBoard({ concurrencyKey: apiTextConcurrencyKey, runner: async (task, context) => {
      const a = assignment(task.id, harness);
      task.cwd = taskInstanceDirectory({ rootDir: root, task, create: true });
      const out = await runApiDispatch(task, context, { ...a, executionHost: { runAgentTask: (options, driver) => {
        hosts.push(options); return host.runAgentTools(options, driver);
      } }, llm: { chatOnce: request => {
        const gate = deferred(); requests.push(request); releases.set(task.id, gate);
        request.signal.addEventListener('abort', () => gate.reject(Object.assign(new Error('owned canceled request'), { code: 'ABORTED' })), { once: true });
        return gate.promise;
      } } });
      results.set(task.id, out); return out;
    } });
    t.after(() => board.close());
    const a = assignment('task_alpha', harness).task, b = assignment('task_beta', harness).task;
    board.enqueue(a); board.enqueue(b);
    await until(() => requests.length === 2);
    assert.equal(board.live.size, 2);
    assert.equal(a.status, 'running'); assert.equal(b.status, 'running');
    assert.equal(results.size, 0, 'both model calls must enter before either returns');
    assert.notEqual(hosts[0].messages, hosts[1].messages);
    assert.notEqual(requests[0].messages, requests[1].messages);
    assert.notEqual(a.cwd, b.cwd);
    assert.deepEqual(hosts.map(options => options.context.instanceId).sort(), [a.id, b.id]);
    for (const request of requests) {
      const text = JSON.stringify(request.messages);
      assert.notEqual(text.includes('PRIVATE_TASK_task_alpha'), text.includes('PRIVATE_TASK_task_beta'));
      assert.equal(request.tools.length, 0);
    }
    if (harness === 'dsh') {
      const runtime = await import(runtimeModule), canonicalStore = new runtime.BotProfileStore({ rootDir: path.join(root, 'dsh') });
      const canonical = await canonicalStore.get(a.botId);
      const profiles = await Promise.all([a, b].map(task => new runtime.BotProfileStore({
        rootDir: path.join(root, 'dsh', 'executions', task.id)
      }).get(task.botId)));
      for (const profile of profiles) {
        assert.equal(profile.botId, canonical.botId);
        assert.deepEqual(profile.configuration, canonical.configuration);
        assert.notEqual(profile.envDir, canonical.envDir);
        assert(fs.existsSync(path.join(profile.envDir, 'run.lock')), 'real vendored runner owns an independent wx lock');
        for (const name of ['homeDir', 'dshHome', 'workDir', 'profileDir']) assert(profile[name].startsWith(profile.envDir + path.sep));
      }
      assert.notEqual(profiles[0].homeDir, profiles[1].homeDir);
      assert.equal(fs.existsSync(path.join(canonical.envDir, 'run.lock')), false);
    }
    releases.get(a.id).resolve({ content: 'alpha result' }); releases.get(b.id).resolve({ content: 'beta result' });
    await until(() => a.status === 'done' && b.status === 'done');
    assert.equal(a.output, 'alpha result'); assert.equal(b.output, 'beta result');
    assert.equal(a.instanceId, a.id); assert.equal(publicTask(b).instanceId, b.id);
    assert.equal(JSON.stringify(board.tasks).includes('OWNED_GATEWAY_KEY'), false);
    if (harness === 'dsh') {
      const ar = results.get(a.id).dsh, br = results.get(b.id).dsh;
      assert.equal(ar.canonicalProfileRevision, br.canonicalProfileRevision);
      assert.notEqual(ar.instanceProfileRevision, br.instanceProfileRevision);
      assert.equal(ar.profileRevision, ar.instanceProfileRevision);
      assert.notEqual(ar.sessionId, br.sessionId);
      assert.notEqual(ar.harnessPlan.revision, br.harnessPlan.revision);
    }
  });

  test('canceling one ' + harness + ' instance leaves the other same-Bot request running', { timeout: 60000 }, async t => {
    const root = fixture(t), entered = new Map(), host = createDshHost({ rootDir: path.join(root, 'dsh'), runtimeModule });
    const board = new TaskBoard({ concurrencyKey: apiTextConcurrencyKey, runner: (task, context) => runApiDispatch(task, context, {
      ...assignment(task.id, harness), executionHost: { runAgentTask: (opts, driver) => host.runAgentTools(opts, driver) },
      llm: { chatOnce: request => {
        const gate = deferred(); entered.set(task.id, { ...gate, signal: request.signal });
        request.signal.addEventListener('abort', () => gate.reject(Object.assign(new Error('owned cancel'), { code: 'ABORTED' })), { once: true });
        return gate.promise;
      } }
    }) });
    t.after(() => board.close());
    const a = assignment('cancel_alpha', harness).task, b = assignment('keep_beta', harness).task;
    board.enqueue(a); board.enqueue(b); await until(() => entered.size === 2);
    board.cancel(a.id); await until(() => !board.live.has(a.id));
    assert.equal(entered.get(a.id).signal.aborted, true);
    assert.equal(entered.get(b.id).signal.aborted, false);
    assert.equal(b.status, 'running'); assert.equal(a.status, 'canceled'); assert.equal(a.output, '');
    entered.get(b.id).resolve({ content: 'surviving result' });
    await until(() => b.status === 'done'); assert.equal(b.output, 'surviving result');
  });
}

test('trusted isolated lanes retain exclusive browser, CLI, Node and legacy resources until canceled runners settle', async t => {
  const gates = new Map(), started = [];
  const board = new TaskBoard({ limits: { parallel: 3 }, concurrencyKey: apiTextConcurrencyKey, runner: (task) => {
    const gate = deferred(); started.push(task.id); gates.set(task.id, gate); return gate.promise;
  } });
  t.after(() => board.close());
  const a = assignment('isolated_a').task, b = assignment('isolated_b').task;
  const cli = newTask({ id: 'shared_cli', botId: a.botId, agentId: 'codex' });
  board.enqueue(a); board.enqueue(cli); board.enqueue(b); await turn();
  assert.deepEqual(started, [a.id, b.id]); assert.equal(cli.status, 'queued');
  board.cancel(a.id); await turn();
  assert.equal(board.live.has(a.id), true); assert.equal(cli.status, 'queued');
  gates.get(b.id).resolve({ text: 'b' }); await until(() => b.status === 'done'); assert.equal(cli.status, 'queued');
  gates.get(a.id).resolve({ text: 'late canceled value' }); await until(() => gates.has(cli.id));
  assert.equal(a.status, 'canceled'); assert.equal(a.output, '');
  board.finish(cli.id, null, { text: 'stale result' }, new AbortController());
  assert.equal(cli.status, 'running'); assert.equal(board.live.has(cli.id), true);
  gates.get(cli.id).resolve({ text: 'cli result' }); await until(() => cli.status === 'done');
  const unsafe = [assignment('legacy', 'legacy').task,
    { ...a, id: 'node', instanceId: 'node', transport: 'node' },
    { ...a, id: 'browser', instanceId: 'browser', apiExecution: { ...a.apiExecution, version: 2, mode: 'browser', screenDriverId: 'screen_a' }, screenDriverId: 'screen_a' },
    { ...a, apiExecution: { ...a.apiExecution, harness: undefined } },
    { ...a, apiExecution: { ...a.apiExecution, engineVersion: 'unreviewed' } },
    { ...a, apiExecution: { ...a.apiExecution, fingerprint: 'forged' } }];
  for (const task of unsafe) assert.equal(apiTextConcurrencyKey(task), 'bot:' + a.botId);
});

test('default TaskBoard stays exclusive and durable instances reject duplicate IDs without restart replay', async t => {
  let saved, calls = 0;
  const gate = deferred(), board = new TaskBoard({ persist: tasks => { saved = structuredClone(tasks); }, runner: () => { calls++; return gate.promise; } });
  t.after(() => board.close());
  const a = assignment('recover_a').task, b = assignment('recover_b').task;
  board.enqueue(a); board.enqueue(b); await turn(); assert.equal(calls, 1); assert.equal(b.status, 'queued');
  assert.throws(() => board.enqueue(assignment(a.id).task), { code: 'DUPLICATE_TASK_ID' });
  assert.throws(() => newTask({ id: 'task_x', instanceId: 'task_y' }), { code: 'INVALID_TASK_INSTANCE' });
  const restored = new TaskBoard({ concurrencyKey: apiTextConcurrencyKey, runner: () => { assert.fail('replayed old instance'); } });
  restored.load(saved); restored.pump(); await turn();
  assert.deepEqual(restored.tasks.map(task => task.status), ['interrupted', 'interrupted']);
  assert(restored.tasks.every(task => task.instanceId === task.id));
  assert.throws(() => restored.enqueue(assignment(a.id).task), { code: 'DUPLICATE_TASK_ID' });
  board.cancel(a.id); gate.resolve({ text: 'late' }); await until(() => !board.live.has(a.id));
});

test('instance directories reject forged identity, traversal and symbolic-link escapes', t => {
  const root = fixture(t), a = assignment('path_alpha').task;
  const cwd = taskInstanceDirectory({ rootDir: root, task: a, create: true });
  assert.equal(cwd, path.join(root, 'task-instances', a.id, 'workspace'));
  for (const task of [{ ...a, instanceId: 'other' }, { ...a, id: '../outside', instanceId: '../outside' }]) {
    assert.throws(() => taskInstanceDirectory({ rootDir: root, task, create: true }), { code: 'INVALID_TASK_INSTANCE' });
  }
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'task-instances', 'linked'));
  assert.throws(() => taskInstanceDirectory({ rootDir: root, task: { id: 'linked' }, create: true }), { code: 'INVALID_TASK_INSTANCE' });
  fs.symlinkSync(path.join(root, 'not-created'), path.join(root, 'task-instances', 'dangling'));
  assert.throws(() => taskInstanceDirectory({ rootDir: root, task: { id: 'dangling' }, create: true }), { code: 'INVALID_TASK_INSTANCE' });
  fs.symlinkSync(outside, path.join(root, 'executions'));
  assert.throws(() => dshInstanceDirectory({ rootDir: root, instanceId: 'dsh_linked', create: true }), { code: 'INVALID_TASK_INSTANCE' });
});

test('DSH checks canonical workbench and revision before deriving an isolated profile, and copies only configuration', { timeout: 60000 }, async t => {
  const root = fixture(t), runtime = await import(runtimeModule), runtimeRoot = path.join(root, 'dsh');
  const pluginCatalog = [{ id: 'identity', version: '0.1.0',
    modulePath: fileURLToPath(new URL('../examples/identity-plugin.js', runtimeModule)),
    capabilities: [{ id: 'bot.identity', title: 'BOT 身份能力', tools: ['bot_identity'] }] }];
  const store = new runtime.BotProfileStore({ rootDir: runtimeRoot, pluginCatalog });
  const canonical = await store.configure({ botId: 'resident_bot',
    plugins: [{ id: 'identity', config: { label: 'resident identity', apiKey: 'PRIVATE_SNAPSHOT_PLUGIN_KEY' } }],
    capabilityIds: ['bot.identity'], workbench: { title: 'Canonical workbench' } });
  fs.writeFileSync(path.join(canonical.homeDir, 'ACCOUNT_PRIVATE_SENTINEL'), 'account data');
  const options = { botId: canonical.botId, dshRuntimeRoot: runtimeRoot, dshRuntimeModule: runtimeModule, dshPluginCatalog: pluginCatalog, allowedTools: [],
    messages: [{ role: 'user', content: 'isolated revision fixture' }] };
  const view = await inspectDshCapabilities(options), expected = { botId: canonical.botId, profileRevision: canonical.revision,
    planRevision: view.harnessPlan.revision, workbenchRevision: view.workbench.revision };
  let modelCalls = 0;
  await assert.rejects(runDshAgent({ ...options, instanceId: 'stale_revision', dshExpectedProfileRevision: '0'.repeat(64),
    callModel: async () => { modelCalls++; } }), { code: 'PROFILE_CHANGED' });
  await assert.rejects(runDshAgent({ ...options, instanceId: 'stale_workbench', callModel: async () => { modelCalls++; } },
    { ...expected, planRevision: '0'.repeat(64) }), { code: 'DSH_WORKBENCH_STALE' });
  assert.equal(fs.existsSync(path.join(runtimeRoot, 'executions')), false);
  const result = await runDshAgent({ ...options, instanceId: 'good_snapshot', dshExpectedProfileRevision: canonical.revision,
    callModel: async () => { modelCalls++; return { content: 'snapshot result' }; } }, expected);
  const isolated = await new runtime.BotProfileStore({ rootDir: path.join(runtimeRoot, 'executions', 'good_snapshot'), pluginCatalog }).get(canonical.botId);
  assert.equal(result.dsh.canonicalProfileRevision, canonical.revision);
  assert.equal(result.dsh.instanceProfileRevision, isolated.revision);
  assert.equal(modelCalls, 1); assert.deepEqual(isolated.configuration, canonical.configuration);
  assert.equal(JSON.stringify(result.dsh).includes('PRIVATE_SNAPSHOT_PLUGIN_KEY'), false);
  assert.equal(fs.existsSync(path.join(isolated.homeDir, 'ACCOUNT_PRIVATE_SENTINEL')), false);
  assert.equal((await store.get(canonical.botId)).revision, canonical.revision);
});

test('DSH isolates its run lock yet rejects a canonical revision changed during the request', { timeout: 60000 }, async t => {
  const root = fixture(t), runtime = await import(runtimeModule), runtimeRoot = path.join(root, 'dsh');
  const store = new runtime.BotProfileStore({ rootDir: runtimeRoot });
  const canonical = await store.configure({ botId: 'resident_bot', plugins: [] });
  let requests = 0;
  await assert.rejects(runDshAgent({ botId: canonical.botId, instanceId: 'revision_during_request', dshRuntimeRoot: runtimeRoot,
    dshRuntimeModule: runtimeModule, allowedTools: [], messages: [{ role: 'user', content: 'canonical revision guard' }],
    callModel: async () => { requests++; await store.configure({ botId: canonical.botId, plugins: [], workbench: { title: 'changed canonical' } });
      return { content: 'must not become success' }; }
  }), { code: 'PROFILE_CHANGED' });
  assert.equal(requests, 1);
});

test('DSH rechecks canonical revision after a waiting beforeModel guard and restricts instances to text', { timeout: 60000 }, async t => {
  const root = fixture(t), runtime = await import(runtimeModule), runtimeRoot = path.join(root, 'dsh');
  const store = new runtime.BotProfileStore({ rootDir: runtimeRoot });
  const canonical = await store.configure({ botId: 'resident_bot', plugins: [] });
  const options = { botId: canonical.botId, dshRuntimeRoot: runtimeRoot, dshRuntimeModule: runtimeModule,
    allowedTools: [], messages: [{ role: 'user', content: 'guard revision check' }] };
  let requests = 0;
  await assert.rejects(runDshAgent({ ...options, instanceId: 'tool_scope', allowedTools: ['files_write'],
    callModel: async () => { requests++; } }), { code: 'DSH_INSTANCE_TEXT_ONLY' });
  assert.equal(fs.existsSync(path.join(runtimeRoot, 'executions')), false);
  await assert.rejects(runDshAgent({ ...options, instanceId: 'waiting_guard',
    beforeModel: async () => {
      await turn();
      await store.configure({ botId: canonical.botId, plugins: [], workbench: { title: 'changed during guard' } });
    }, callModel: async () => { requests++; return { content: 'must not run' }; }
  }), { code: 'PROFILE_CHANGED' });
  assert.equal(requests, 0);
});
