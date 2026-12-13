'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWemikaWorkbench } = require('../src/wemika-workbench-actions.cjs');

function makeFixture(t, scriptBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wemika-wb-test-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, 'profile');
  const repoRoot = path.join(root, 'repo');
  const scriptDir = path.join(repoRoot, 'work', 'mac-finder-notes');
  fs.mkdirSync(profileDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(scriptDir, { mode: 0o700, recursive: true });
  const scriptPath = path.join(scriptDir, 'studio-session.py');
  fs.writeFileSync(scriptPath, scriptBody, { mode: 0o600 });
  return { root, profileDir, repoRoot, scriptPath };
}

const MOCK_SESSION_PY = `import json, sys
action = sys.argv[1]
if action == 'start':
    print(json.dumps({
        'ok': True, 'action': 'start', 'state': 'starting', 'completed': False,
        'sessionID': 'a' * 32, 'finderWindowVerified': False, 'notesContentVerified': False,
        'previewReady': [False, False], 'previewFrames': [0, 0],
        'restored': {'finder': None, 'notes': None},
    }))
    sys.exit(0)
if action == 'status':
    print(json.dumps({
        'ok': True, 'action': 'status', 'state': 'live', 'sessionID': 'a' * 32,
        'finderWindowVerified': True, 'notesContentVerified': True,
        'compactVisible': True, 'panelVisible': [False, False],
        'previewReady': [True, True], 'previewFrames': [4, 3],
        'restoreCounts': [1, 1], 'displayIDs': [61, 62], 'hoverOpens': 2,
        'restored': {'finder': None, 'notes': None},
    }))
    sys.exit(0)
if action == 'stop':
    print(json.dumps({
        'ok': True, 'action': 'stop', 'state': 'closed', 'completed': True,
        'sessionID': 'a' * 32, 'finderWindowVerified': True, 'notesContentVerified': True,
        'previewFrames': [4, 3], 'restoreCounts': [1, 1], 'displayIDs': [61, 62],
        'hoverOpens': 2, 'restored': {'finder': True, 'notes': True},
        'shutdownOutcome': 'acknowledged',
    }))
    sys.exit(0)
print(json.dumps({'ok': False, 'action': action, 'state': 'failed', 'code': 'other_live_round_running'}))
sys.exit(1)
`;

test('validates private paths, botId, and rejects symlinked or world-writable script bindings', (t) => {
  const { profileDir, repoRoot, scriptPath } = makeFixture(t, MOCK_SESSION_PY);
  assert.throws(
    () => createWemikaWorkbench({ profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: '__proto__' }),
    { code: 'WEMIKA_BINDING_INVALID' }
  );
  assert.throws(
    () => createWemikaWorkbench({ profileDir: 'relative/path', repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: 'wemika_local_workbench' }),
    { code: 'WEMIKA_BINDING_INVALID' }
  );
  fs.chmodSync(scriptPath, 0o666);
  assert.throws(
    () => createWemikaWorkbench({ profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: 'wemika_local_workbench' }),
    { code: 'WEMIKA_BINDING_INVALID' }
  );
  fs.chmodSync(scriptPath, 0o600);
  const wb = createWemikaWorkbench({ profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: 'wemika_local_workbench' });
  assert.equal(wb.botId, 'wemika_local_workbench');
  assert.match(wb.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(wb.panels[0].actions.map(a => a.id), ['start_live', 'status_live', 'stop_live']);
});

test('Mac ScreenHost preview bits are normalized without accepting truthy data as proof', async t => {
  for (const [raw, expected] of [
    ['[1, 1]', [true, true]], ['[0, 1]', [false, true]], ['[True, False]', [true, false]],
    ['[2, 1]', undefined], ['["1", 1]', undefined], ['[1]', undefined], ['[None, 0]', undefined],
  ]) {
    const { profileDir, repoRoot } = makeFixture(t, MOCK_SESSION_PY.replace('[True, True]', raw));
    const binding = { profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: 'wemika_local_workbench' };
    await createWemikaWorkbench(binding).execute('wemika/mac', 'start_live', {});
    const live = await createWemikaWorkbench(binding).execute('wemika/mac', 'status_live', {});
    assert.deepEqual(live.previewReady, expected, raw);
    assert.deepEqual(live.previewFrames, [4, 3]);
  }
});

test('executes start_live, status_live, stop_live and enforces args, stale digest, and abort checks', async (t) => {
  const { profileDir, repoRoot, scriptPath } = makeFixture(t, MOCK_SESSION_PY);
  const wb = createWemikaWorkbench({ profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: 'wemika_local_workbench' });

  // Before start, status_live returns idle without creating state dir
  const idle = await wb.execute('wemika/mac', 'status_live', {});
  assert.deepEqual(idle, { state: 'idle' });

  // Unknown action and unexpected args fail closed
  await assert.rejects(wb.execute('wemika/mac', 'bad_action', {}), { code: 'DSH_WORKBENCH_ACTION_UNAVAILABLE' });
  await assert.rejects(wb.execute('wemika/mac', 'start_live', { extra: 1 }), { code: 'BAD_ARGS' });

  // Aborted signal fails closed
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(wb.execute('wemika/mac', 'start_live', {}, { signal: controller.signal }), { code: 'ABORTED' });

  // Normal lifecycle receipts
  const started = await wb.execute('wemika/mac', 'start_live', {});
  assert.equal(started.state, 'starting');
  assert.equal(started.sessionID, 'a'.repeat(32));

  const live = await wb.execute('wemika/mac', 'status_live', {});
  assert.equal(live.state, 'live');
  assert.deepEqual(live.displayIDs, [61, 62]);
  assert.equal(live.hoverOpens, 2);
  assert.deepEqual(live.restoreCounts, [1, 1]);

  const stopped = await wb.execute('wemika/mac', 'stop_live', {});
  assert.equal(stopped.state, 'closed');
  assert.equal(stopped.completed, true);
  assert.deepEqual(stopped.restored, { finder: true, notes: true });
  assert.equal(stopped.shutdownOutcome, 'acknowledged');

  // Script modification triggers DSH_WORKBENCH_STALE
  fs.appendFileSync(scriptPath, '\n# modified\n');
  await assert.rejects(wb.execute('wemika/mac', 'status_live', {}), { code: 'DSH_WORKBENCH_STALE' });
});

test('maps CLI error codes cleanly for failed start/stop calls', async (t) => {
  const failingScript = `import json, sys
print(json.dumps({'ok': False, 'action': sys.argv[1], 'state': 'failed', 'code': 'other_live_round_running'}))
sys.exit(1)
`;
  const { profileDir, repoRoot } = makeFixture(t, failingScript);
  const wb = createWemikaWorkbench({ profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: 'wemika_local_workbench' });
  await assert.rejects(wb.execute('wemika/mac', 'start_live', {}), { code: 'WEMIKA_ROUND_BUSY' });
});

test('WeMika uses owner approval, effect boundary, scoped durable receipts and replay', async t => {
  const { createDsh2AgentWorkbench } = require('../src/dsh2agent-workbench');
  const { randomUUID } = require('node:crypto');
  const { setTimeout: wait } = require('node:timers/promises');
  const { root, profileDir, repoRoot } = makeFixture(t, MOCK_SESSION_PY);
  let bot = { id: 'wemika_local_workbench', harness: 'dsh' };
  const adapter = () => createWemikaWorkbench({ profileDir, repositoryRoot: repoRoot, pythonPath: '/usr/bin/python3', botId: bot.id });
  let approve = false, effects = 0;
  const service = createDsh2AgentWorkbench({
    directory: path.join(root, 'receipts'), getBot: id => id === bot.id ? bot : null,
    inspect: async () => { const view = adapter(); return { botId: bot.id, revision: view.revision, panels: view.panels }; },
    approve: async () => approve,
    execute: async options => {
      const live = adapter();
      assert.equal(live.revision, options.workbenchRevision);
      const action = live.panels.find(p => p.id === options.panelId).actions.find(a => a.id === options.actionId);
      assert.equal(options.approve({ name: action.tool, args: options.arguments, signal: options.signal }), true);
      options.onExecutionBoundary({ kind: 'tool-effect', toolName: action.tool });
      effects++;
      const data = await live.execute(options.panelId, options.actionId, options.arguments, { signal: options.signal });
      return { ok: true, botId: bot.id, workbenchRevision: live.revision, panelId: options.panelId, actionId: options.actionId, data };
    },
  });
  t.after(() => service.close());
  const scope = { consumerBotId: bot.id, providerBotId: bot.id, guard: () => true };
  const view = await service.list(bot.id, scope);
  const request = { requestId: randomUUID(), botId: bot.id, workbenchRevision: view.revision, panelId: 'wemika/mac', actionId: 'start_live', arguments: {} };
  async function terminal(id) {
    for (let n = 0; n < 200; n++) {
      const receipt = service.status(id, scope);
      if (receipt.status !== 'accepted') return receipt;
      await wait(20);
    }
    assert.fail('no terminal receipt');
  }
  await service.invoke(request, scope);
  assert.equal((await terminal(request.requestId)).status, 'canceled');
  assert.equal(effects, 0);
  approve = true;
  const accepted = { ...request, requestId: randomUUID() };
  await service.invoke(accepted, scope);
  const receipt = await terminal(accepted.requestId);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.result.state, 'starting');
  assert.equal(effects, 1);
  assert.deepEqual(await service.invoke(accepted, scope), receipt);
  assert.equal(effects, 1);
  assert.throws(() => service.status(accepted.requestId, { ...scope, consumerBotId: 'other_bot' }), { code: 'DSH2AGENT_REQUEST_NOT_FOUND' });
});

function desktopHarness(t, body = MOCK_SESSION_PY) {
  const { randomUUID } = require('node:crypto');
  const { createDsh2AgentWorkbench } = require('../src/dsh2agent-workbench');
  const { registerDshAndMiscIpc } = require('../src/main-domains/ipc-dsh-and-misc');
  const trace = "with open('calls.txt', 'a') as handle: handle.write(action + '\\n')\n";
  const { profileDir, repoRoot, scriptPath } = makeFixture(t, body.replace('action = sys.argv[1]\n', 'action = sys.argv[1]\n' + trace));
  let bot = { id: 'wemika_local_workbench', harness: 'dsh' };
  const currentState = { botMode: 'personal', activeId: bot.id };
  const botById = id => id === bot.id ? bot : { id, harness: 'dsh' };
  const win = { webContents: { mainFrame: {}, isDestroyed: () => false } };
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const prompts = [];
  const native = { decide: () => false };
  const root = path.resolve(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  function section(from, to) {
    const start = source.indexOf(from), end = source.indexOf(to, start + from.length);
    assert(start >= 0 && end > start);
    return source.slice(start, end);
  }
  let bridge;
  const deps = {
    require: require('node:module').createRequire(path.join(root, 'main.js')), crypto: require('node:crypto'), path, botById, win, currentState,
    process: { platform: 'darwin', env: { OPENBOT_WEMIKA_ROOT: repoRoot } }, app: { getPath: () => profileDir },
    executorBindingFromBot: require('../src/executor-catalog').executorBindingFromBot,
    validBotId: require('../src/persistence').validBotId, toolLib: require('../src/tools'), createDsh2AgentWorkbench,
    assertExecutionOpen() {}, settingsCommitContext: { assertCurrent() {} }, trackExecution: task => task,
    cliBridgeHost: () => ({ workbench: bridge }), uiText: label => label,
    ownerApproval: async detail => { prompts.push(detail); return native.decide(detail); },
  };
  // Exercise the actual main-process binding, execution boundary and approval
  // callback. Only Electron state, the user decision and the Python driver are fixtures.
  const extracted = new Function(...Object.keys(deps),
    section('function localWorkbenchConsumer(', 'function canUseWorkbenchAgentTools(') +
    section('function localWemikaWorkbench(', 'function desktopWemediaScope(') +
    section('function ownerDshWorkbenchBridge(', 'let sharedDelegationRegistry') +
    '\nreturn { connectDesktopWemika, ownerDshWorkbenchBridge };')(...Object.values(deps));
  bridge = extracted.ownerDshWorkbenchBridge();
  t.after(() => bridge.close());
  const handlers = {};
  registerDshAndMiscIpc({ ctx: { ...deps, ...extracted, dshHubEligible: () => false,
    normalizeDeepSeekL2BotSettings: () => ({}), projectBotCapabilityManifest: () => null,
    buildCatalogFallbackInventory: () => ({}), redactSecrets: value => value },
    handle(channel, fn) { handlers[channel] = fn; } });
  const view = (sender = event, options = {}) => handlers['dsh-workbench:view'](sender, bot.id, options);
  const invoke = (payload, sender = event, id = bot.id) => handlers['dsh-workbench:action'](sender, id, payload);
  const request = (workbench, actionId = 'start_live') => ({ actionNonce: randomUUID(), panelId: 'wemika/mac',
    actionId, workbenchRevision: workbench.revision, arguments: {}, approved: true });
  const log = path.join(path.dirname(scriptPath), 'calls.txt');
  return { view, invoke, request, event, get bot() { return bot; }, replaceBot(next) { bot = next; },
    currentState, native, prompts, scriptPath, profileDir,
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
    restart: async () => { await bridge.close(); bridge = extracted.ownerDshWorkbenchBridge(); } };
}

test('desktop WeMika IPC waits for native approval, binds the receipt to its request and never replays the driver', async t => {
  const { view, invoke, request, native, prompts, calls, restart } = desktopHarness(t);
  const result = await view();
  assert.equal(result.ok, true);
  assert.deepEqual(result.workbench.panels[0].actions.map(item => item.id), ['start_live', 'status_live', 'stop_live']);
  const canceled = request(result.workbench);
  assert.equal((await invoke({ ...canceled, approved: false })).canceled, true);
  assert.equal(prompts.length, 0);
  assert.equal((await invoke(canceled)).canceled, true);
  assert.match(prompts[0].detail, /Finder.*备忘录/);
  assert.deepEqual(calls(), []);
  native.decide = () => true;
  assert.equal((await invoke(canceled)).canceled, true);
  assert.equal(prompts.length, 1);
  const input = request(result.workbench);
  const [opened, duplicate] = await Promise.all([invoke(input), invoke(input)]);
  assert.equal(opened.status, 'completed');
  assert.equal(opened.data.state, 'starting');
  assert.deepEqual(opened, duplicate);
  assert.equal((await invoke({ ...input, actionId: 'stop_live' })).code, 'DSH2AGENT_REQUEST_CONFLICT');
  assert.deepEqual(calls(), ['start']);
  await restart();
  assert.deepEqual(await invoke(input), opened);
  assert.equal((await invoke(request(result.workbench, 'status_live'))).data.state, 'live');
  const stopped = await invoke(request(result.workbench, 'stop_live'));
  assert.equal(stopped.data.state, 'closed');
  assert.deepEqual(stopped.data.restored, { finder: true, notes: true });
  assert.deepEqual(calls(), ['start', 'status', 'stop']);
  assert.equal(prompts.length, 4);
});

test('desktop WeMika rejects other frames, spaces, instances, Bots, arbitrary args, stale scripts and revoked approvals', async t => {
  const { view, invoke, request, native, prompts, calls, event, currentState, bot, scriptPath } = desktopHarness(t);
  const { workbench } = await view();
  const input = request(workbench);
  const child = { ...event, senderFrame: {} };
  assert.equal((await view(child)).code, 'DSH2AGENT_SCOPE_DENIED');
  assert.equal((await view(event, { instanceId: 'other' })).code, 'DSH2AGENT_SCOPE_DENIED');
  assert.equal((await invoke(input, child)).code, 'DSH2AGENT_SCOPE_DENIED');
  assert.equal((await invoke(input, event, 'other_bot')).code, 'DSH2AGENT_SCOPE_DENIED');
  currentState.botMode = 'space';
  assert.equal((await invoke(input)).code, 'DSH2AGENT_SCOPE_DENIED');
  currentState.botMode = 'personal';
  bot.executionLocation = 'node';
  assert.equal((await invoke(input)).code, 'WEMIKA_BINDING_INVALID');
  bot.executionLocation = 'local';
  for (const extra of [{ arguments: { message: 'private' } }, { actionId: 'run-tool' }, { instanceId: 'remote' }, { repositoryRoot: '/' }]) {
    assert.equal((await invoke({ ...input, ...extra })).code, 'DSH_REQUEST_INVALID');
  }
  assert.equal((await invoke({ ...input, actionNonce: 'invalid' })).code, 'INVALID_ARGUMENT');
  assert.equal(prompts.length, 0);
  native.decide = () => { currentState.activeId = 'other_bot'; return true; };
  assert.equal((await invoke(input)).code, 'DSH2AGENT_SCOPE_DENIED');
  currentState.activeId = bot.id;
  native.decide = () => { fs.appendFileSync(scriptPath, '\n# changed\n'); return true; };
  assert.equal((await invoke(request(workbench))).ok, false);
  assert.equal((await invoke(request(workbench))).code, 'DSH_WORKBENCH_STALE');
  assert.equal(prompts.length, 2);
  assert.deepEqual(calls(), []);
});

test('desktop WeMika binds approvals to the current creation record and keeps legacy profiles usable', async t => {
  const f = desktopHarness(t);
  const initial = (await f.view()).workbench;
  assert.equal((await f.view()).workbench.revision, initial.revision);
  const stale = f.request(initial);
  f.native.decide = () => { f.replaceBot({ ...f.bot }); return true; };
  assert.equal((await f.invoke(stale)).code, 'DSH2AGENT_SCOPE_DENIED');
  const legacy = (await f.view()).workbench;
  assert.notEqual(legacy.revision, initial.revision);
  assert.equal((await f.invoke(stale)).code, 'DSH_WORKBENCH_STALE');
  assert.deepEqual(f.calls(), []);
  f.native.decide = () => true;
  assert.equal((await f.invoke(f.request(legacy))).data.state, 'starting');
  assert.equal(Object.hasOwn(f.bot, 'createdAt'), false);

  const createdAt = 1796900000000;
  f.native.decide = () => { f.bot.createdAt = createdAt; return true; };
  assert.equal((await f.invoke(f.request(legacy, 'stop_live'))).code, 'DSH2AGENT_SCOPE_DENIED');
  const migrated = (await f.view()).workbench;
  assert.notEqual(migrated.revision, legacy.revision);
  f.replaceBot({ ...f.bot, name: 'renamed' });
  assert.equal((await f.view()).workbench.revision, migrated.revision);
  f.native.decide = () => { f.replaceBot({ ...f.bot, createdAt: createdAt + 1 }); return true; };
  assert.equal((await f.invoke(f.request(migrated, 'stop_live'))).code, 'DSH2AGENT_SCOPE_DENIED');
  const replacement = (await f.view()).workbench;
  assert.notEqual(replacement.revision, migrated.revision);
  assert.equal((await f.invoke(f.request(migrated, 'stop_live'))).code, 'DSH_WORKBENCH_STALE');
  assert.deepEqual(f.calls(), ['start']);
  f.native.decide = () => true;
  assert.equal((await f.invoke(f.request(replacement, 'stop_live'))).data.state, 'closed');
  assert.deepEqual(f.calls(), ['start', 'stop']);
  assert.equal(f.prompts.length, 5);
});

test('desktop WeMika reports unknown after an invalid post-effect receipt, with no retries or private payloads', async t => {
  const { view, invoke, request, native, calls, restart } = desktopHarness(t,
    "import sys\naction = sys.argv[1]\nprint('private-invalid-receipt')\n");
  native.decide = () => true;
  const input = request((await view()).workbench);
  const unknown = await invoke(input);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.code, 'WEMIKA_OUTCOME_UNKNOWN');
  assert(!JSON.stringify(unknown).includes('private-invalid-receipt'));
  await restart();
  assert.deepEqual(await invoke(input), unknown);
  assert.deepEqual(calls(), ['start']);
});

test('renderer and preload mint an owner-compatible WeMika nonce, keep native approval and preserve the exact receipt', async t => {
  const f = desktopHarness(t);
  const requests = [], receipts = [];
  // Structured clone models Electron's IPC boundary, so the main handlers see
  // ordinary objects even when the renderer runs in a different JS realm.
  const ipcRenderer = {
    on() {}, removeListener() {},
    async invoke(channel, botId, input) {
      assert.equal(botId, f.bot.id);
      if (channel === 'dsh-workbench:view') return f.view(f.event, structuredClone(input));
      assert.equal(channel, 'dsh-workbench:action');
      const payload = structuredClone(input);
      requests.push(payload);
      const receipt = await f.invoke(payload);
      receipts.push(receipt);
      return receipt;
    }
  };
  const vm = require('node:vm');
  let bridge;
  vm.runInNewContext(fs.readFileSync(require.resolve('../preload.js'), 'utf8'), {
    process: { platform: 'darwin', argv: [] },
    require(id) {
      assert.equal(id, 'electron');
      return { ipcRenderer, contextBridge: { exposeInMainWorld(name, value) { if (name === 'grokbot') bridge = value; } } };
    }
  });
  const view = await bridge.dshWorkbenchView(f.bot.id);
  assert.equal(view.ok, true);
  const source = fs.readFileSync(require.resolve('../renderer/openbot-bot-workbench-pane.js'), 'utf8');
  const start = source.indexOf('async function executeDshAction(');
  const end = source.indexOf('var sharedWorkbench=mountSharedWorkbench(', start);
  assert.ok(start >= 0 && end > start);
  const crypto = require('node:crypto').webcrypto;
  const context = { bridge, current: f.bot, visible: true, generation: 1, pendingApproval: null,
    crypto, window: { crypto }, tr: cn => cn, dshStatus: { dataset: {} }, clearApprovalBar() {},
    sanitizeErrorText: (text, fallback) => text || fallback };
  vm.runInNewContext(source.slice(start, end), context);
  const run = (action, confirmed = true) => context.executeDshAction('wemika/mac', action, view.workbench.revision, confirmed);
  context.window.crypto = {};
  await run('start_live');
  assert.equal(context.dshStatus.dataset.code, 'WEMIKA_SECURE_NONCE_UNAVAILABLE');
  assert.deepEqual(requests, []);
  context.window.crypto = crypto;
  await run('start_live', false);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.calls(), []);
  await run('start_live');
  assert.equal(f.prompts.length, 1);
  assert.equal(receipts.at(-1).status, 'canceled');
  assert.deepEqual(f.calls(), []);
  f.native.decide = () => true;
  for (const [action, state] of [['start_live','starting'],['status_live','live'],['stop_live','closed']]) {
    await run(action);
    const receipt = receipts.at(-1);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.requestId, requests.at(-1).actionNonce);
    assert.equal(receipt.data.state, state);
    assert.match(context.dshStatus.textContent, { starting: /启动中/, live: /运行中/, closed: /已关闭.*Finder已归位.*Notes已归位/ }[state]);
  }
  assert.equal(f.prompts.length, 4);
  assert.equal(new Set(requests.map(item => item.actionNonce)).size, requests.length);
  assert.deepEqual(await f.invoke(requests.at(-1)), receipts.at(-1));
  const lastRequest = requests.at(-1).actionNonce;
  ipcRenderer.invoke = async () => { throw new Error('IPC transport lost'); };
  await run('status_live');
  assert.equal(context.dshStatus.dataset.code, 'WEMIKA_OUTCOME_UNKNOWN');
  assert.equal(requests.at(-1).actionNonce, lastRequest);
  assert.deepEqual(f.calls(), ['start', 'status', 'stop']);
});
