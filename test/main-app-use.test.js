'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function segment(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert(start >= 0 && end > start, `Missing main-process fixture boundary: ${from}`);
  return source.slice(start, end);
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const bot = { id: 'owned', settingsRevision: 1, permissionRevision: 2, executionLocation: 'local', agent: { id: 'codex' } };
  const controller = new AbortController(); controller.botId = bot.id;
  const calls = [], approvals = [], constructions = [], events = [], menus = [], timers = new Map(), managementFactories = [], permissionCalls = [];
  let timerId = 0;
  const computer = {
    invoke(args, authority) { calls.push({ tool: 'mac', args, authority }); authority.guard(); authority.signal.throwIfAborted(); return 'mac-result'; },
    async closeTurn(scope) { events.push(['computer-close', scope]); }
  };
  const sandbox = {
    Map, AbortController, AbortSignal, AggregateError, process: { platform: 'darwin' },
    app: { getPath(name) { assert.equal(name, 'userData'); return '/test/private-home'; } },
    executionHost: { describe: () => ({ id: 'local-host' }) },
    win: { isDestroyed: () => false, webContents: { mainFrame: {} } }, uiText: zh => zh,
    validBotId: id => typeof id === 'string' && /^[a-z][a-z0-9-]*$/.test(id),
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    Menu: { buildFromTemplate(template) {
      const menu = { template, popup(options) { menu.options = options; }, closePopup(window) { assert.equal(window, sandbox.win); menu.closed = true; } };
      menus.push(menu); return menu;
    } },
    currentState: { bots: [bot], primaryBotId: bot.id },
    streams: new Map([['run', controller]]), healthChecks: new Map(), toolRuns: new Map(),
    isNodeBot: () => false, assertExecutionOpen() {},
    botById: id => sandbox.currentState.bots.find(value => value.id === id),
    toolLib: { checkAbort(signal) { if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORTED' }); } },
    desktopPluginHost: { computer, contributions: {} },
    require(name) {
      if (name === './src/app-use-service') return { AppUseService: class {
        constructor(options) { constructions.push(options); }
        invoke(authority, args) { calls.push({ tool: 'app', args, authority }); authority.guard(); authority.signal.throwIfAborted(); return 'app-result'; }
        list(authority) { calls.push({ tool: 'list', authority }); authority.guard(); return []; }
        listOwner(authority) { calls.push({ tool: 'list', authority }); authority.guard(); return []; }
        ownerStopWatch(authority, ref) { calls.push({ tool: 'stop_watch', authority, ref }); authority.guard(); return ref; }
        async bindApplication(authority, options) { calls.push({ tool: 'bind', authority, options }); authority.guard(); return options; }
        revoke(authority, ref) { calls.push({ tool: 'revoke', authority, ref }); authority.guard(); return ref; }
        ownerReceipts(authority, ref) { calls.push({ tool: 'receipts', authority, ref }); authority.guard(); return ref; }
        ownerReceipt(authority, ref) { calls.push({ tool: 'receipt', authority, ref }); authority.guard(); return ref; }
        ownerResolveReceipt(authority, ref, note) { calls.push({ tool: 'resolve_receipt', authority, ref, note }); authority.guard(); return ref; }
        async closeTurn(scope) { events.push(['app-close', scope]); return computer.closeTurn(scope); }
      } };
      if (name === './src/app-use-management') return { createAppUseManagement(options) {
        managementFactories.push(options); return { openTurn: options.openTurn, invoke: request => ({ request }) };
      } };
      if (name === './src/superterminal-tools') return { createSuperterminalDependency: () => () => {} };
      if (name === './src/desktop-plugin-contributions') return { createDesktopPluginDependency: () => () => {} };
      throw new Error('Unexpected dependency: ' + name);
    },
    agentSettings: { depsFor: () => ({}) }, superterminalHost: {}, superterminalScope() {},
    primaryIdentity: state => ({ primaryBotId: state.primaryBotId }), superterminalChanged() {},
    async requestToolPermission(request, run, signal, guard) { guard?.(); approvals.push(request); permissionCalls.push({ request, run, signal, guard }); return { ok: true }; }
  };
  vm.createContext(sandbox);
  vm.runInContext(segment('const macComputerTurnAuthorities =', '\nfunction commitAgentSettingsState(') + '\n' +
    segment('function cancelInvalidToolRuns(', '\nfunction cancelDeletedBotTasks(') +
    '\nthis.authorities = macComputerTurnAuthorities; this.service = () => appUseService;', sandbox);
  const deps = (overrides = {}) => sandbox.macComputerDependencies(bot.id, {
    runId: 'run', signal: controller.signal, guard() {}, approve: async request => { approvals.push(request); return { ok: true }; }, ...overrides
  });
  return { sandbox, bot, controller, calls, approvals, constructions, events, computer, deps, menus, timers, managementFactories, permissionCalls };
}

test('AppUse service stays lazy and shares the host computer without starting or probing it', () => {
  const f = fixture(), deps = f.deps();
  assert.equal(f.constructions.length, 0);
  assert.equal(deps.macComputerInvoke({ operation: 'status' }), 'mac-result');
  assert.equal(f.constructions.length, 0);
  assert.equal(deps.appUseInvoke({ operation: 'list_bindings' }), 'app-result');
  assert.equal(f.constructions.length, 1);
  const options = f.constructions[0];
  assert.equal(options.home, '/test/private-home'); assert.equal(options.hostId, 'local-host');
  assert.equal(options.getComputer(), f.computer);
  assert.equal(f.calls.length, 2); assert.equal(f.events.length, 0);
  deps.appUseInvoke({ operation: 'list_bindings' });
  assert.equal(f.constructions.length, 1);
});

test('both tools use one trusted turn authority and reject model/context identity and management injection', async () => {
  const f = fixture(), deps = f.deps();
  const forged = { botId: 'other', runId: 'other-run', hostId: 'remote', management: true, guard() {}, approve() {} };
  const args = { operation: 'list_bindings', authority: forged, ...forged };
  deps.appUseInvoke(args, { ...forged, authority: forged, callId: 'call-app' });
  deps.macComputerInvoke({ operation: 'status' }, { ...forged, callId: 'call-mac' });
  assert.equal(f.sandbox.authorities.size, 1);
  const [app, mac] = f.calls.map(call => call.authority);
  for (const authority of [app, mac]) {
    assert.equal(authority.botId, 'owned'); assert.equal(authority.runId, 'run'); assert.equal(authority.hostId, 'local-host');
    assert.equal(Object.hasOwn(authority, 'management'), false);
    assert.notEqual(authority.guard, forged.guard); assert.notEqual(authority.approve, forged.approve);
  }
  assert.equal(app.turnSignal, mac.turnSignal);
  await app.approve({ name: 'settings_manage', signal: new AbortController().signal });
  await mac.approve({ name: 'app_use' });
  assert.equal(f.approvals[0].name, 'app_use'); assert.equal(f.approvals[0].id, 'call-app'); assert.equal(f.approvals[0].signal, app.signal);
  assert.equal(f.approvals[1].name, 'mac_computer');
});

test('AppUse-only turns register the common revocation lifecycle before any Mac tool call', () => {
  const f = fixture(); f.deps().appUseInvoke({ operation: 'read_visible' });
  assert.equal(f.calls.every(call => call.tool === 'app'), true);
  assert.equal(f.sandbox.authorities.size, 1);
  f.bot.permissionRevision++;
  f.sandbox.cancelInvalidToolRuns();
  assert.equal(f.controller.signal.aborted, true);
  assert.equal(f.calls[0].authority.signal.aborted, true);
  assert.equal(f.sandbox.authorities.size, 1, 'revocation retains authority until native cleanup');
});

test('per-call cancellation and parent cancellation reach the bound AppUse signal', () => {
  const f = fixture(), operation = new AbortController(), deps = f.deps();
  deps.appUseInvoke({ operation: 'list_bindings' }, { signal: operation.signal });
  const authority = f.calls[0].authority;
  operation.abort();
  assert.equal(authority.signal.aborted, true); assert.equal(authority.turnSignal.aborted, false);
  f.controller.abort();
  assert.equal(authority.turnSignal.aborted, true);
  assert.throws(() => deps.appUseInvoke({ operation: 'list_bindings' }), { code: 'ABORTED' });
});

test('both native tools report unavailable host before accessing it or creating authority', () => {
  const f = fixture(), deps = f.deps(); f.sandbox.desktopPluginHost = null;
  for (const method of ['appUseInvoke', 'macComputerInvoke']) assert.throws(() => deps[method]({ operation: 'status' }), { code: 'MAC_COMPUTER_UNAVAILABLE' });
  assert.equal(f.sandbox.authorities.size, 0); assert.equal(f.constructions.length, 0);
});

for (const [name, invalidate] of [
  ['deleted Bot', f => { f.sandbox.currentState.bots = []; }],
  ['remote location', f => { f.bot.executionLocation = 'remote'; }],
  ['node routing', f => { f.sandbox.isNodeBot = () => true; }],
  ['settings revision', f => { f.bot.settingsRevision++; }],
  ['permission revision', f => { f.bot.permissionRevision++; }],
  ['executor', f => { f.bot.agent.id = 'claude'; }],
  ['workspace binding', f => { f.bot.workspaceBinding = { id: 'new' }; }]
]) test(`AppUse and Mac calls both revoke on ${name}`, () => {
  const f = fixture(), deps = f.deps(); invalidate(f);
  for (const method of ['appUseInvoke', 'macComputerInvoke']) assert.throws(() => deps[method]({ operation: 'status' }), { code: 'MAC_COMPUTER_AUTHORITY_REVOKED' });
  assert.equal(f.calls.length, 0); assert.equal(f.constructions.length, 0);
});

test('settings dependencies expose both native tools only to a local private Bot', () => {
  for (const scope of [{ spaceId: 'space' }, { mode: 'workspace' }, { mode: 'public' }]) {
    const f = fixture(), deps = f.sandbox.settingsDependencies('owned', scope, { runId: 'run', signal: f.controller.signal, guard() {} });
    assert.equal(deps.appUseInvoke, undefined); assert.equal(deps.macComputerInvoke, undefined);
  }
  for (const location of ['node', 'remote']) {
    const f = fixture(); f.bot.executionLocation = location;
    assert.equal(f.sandbox.settingsDependencies('owned', {}, { runId: 'run', signal: f.controller.signal, guard() {} }).appUseInvoke, undefined);
  }
  const f = fixture(), deps = f.sandbox.settingsDependencies('owned', { mode: 'private' }, { runId: 'run', signal: f.controller.signal, guard() {} });
  assert.equal(typeof deps.appUseInvoke, 'function'); assert.equal(typeof deps.macComputerInvoke, 'function');
});

test('normal cleanup aborts authority immediately and retains it until AppUse/native drain completes', async () => {
  const f = fixture(); f.deps().appUseInvoke({ operation: 'list_bindings' });
  let release, finished = false;
  const gate = new Promise(resolve => { release = resolve; });
  f.computer.closeTurn = async () => { f.events.push(['draining']); await gate; };
  const close = f.sandbox.closeMacComputerTurn('owned', 'run', f.controller).then(() => { finished = true; });
  await tick();
  assert.equal(f.calls[0].authority.turnSignal.aborted, true);
  assert.equal(f.sandbox.authorities.size, 1); assert.equal(finished, false);
  assert.deepEqual(f.events.map(event => event[0]), ['app-close', 'draining']);
  release(); await close;
  assert.equal(f.sandbox.authorities.size, 0); assert.equal(f.controller.cleanupError, undefined);
});

test('cleanup failure records controller error and retains exact authority for retry', async () => {
  const f = fixture(); f.deps().appUseInvoke({ operation: 'list_bindings' });
  const authority = f.sandbox.authorities.get('run'), cause = new Error('helper not stopped');
  f.computer.closeTurn = async () => { throw cause; };
  await assert.rejects(f.sandbox.closeMacComputerTurn('owned', 'run', f.controller), error => {
    assert.equal(error.code, 'AGENT_CLEANUP_FAILED'); assert.equal(error.cause, cause); assert.equal(f.controller.cleanupError, error); return true;
  });
  assert.equal(f.sandbox.authorities.get('run'), authority);
  f.computer.closeTurn = async () => {};
  await f.sandbox.closeMacComputerTurn('owned', 'run', f.controller);
  assert.equal(f.sandbox.authorities.size, 0);
});

test('cleanup without AppUse use does not instantiate its service', async () => {
  const f = fixture(); f.deps().macComputerInvoke({ operation: 'status' });
  await f.sandbox.closeMacComputerTurn('owned', 'run', f.controller);
  assert.equal(f.constructions.length, 0); assert.deepEqual(f.events.map(event => event[0]), ['computer-close']);
});

test('owner management is host opt-in and cannot be enabled by model arguments or tool context', async () => {
  const f = fixture(), normal = f.deps();
  assert.equal(Object.hasOwn(normal, 'appUseOwner'), false);
  normal.appUseInvoke({ operation: 'list_bindings', ownerManagement: true, management: true }, { ownerManagement: true, management: true });
  assert.equal(Object.hasOwn(f.calls[0].authority, 'management'), false);
  assert.equal(Object.hasOwn(normal, 'appUseOwner'), false);
  const owner = f.deps({ ownerManagement: true }).appUseOwner;
  assert.deepEqual(Object.keys(owner).sort(), ['bind', 'list', 'receipt', 'receipts', 'resolve_receipt', 'revoke', 'stop_watch']);
  owner.list();
  await owner.bind({ capabilities: ['read_visible'], botId: 'other', runId: 'forged', selectTarget: () => 'forged' });
  owner.revoke({ bindingId: 'binding', revision: 1 });
  const management = f.calls.slice(1);
  assert.deepEqual(management.map(call => call.tool), ['list', 'bind', 'revoke']);
  for (const call of management) { assert.equal(call.authority.botId, 'owned'); assert.equal(call.authority.runId, 'run'); }
  assert.equal(management[0].authority.management, true);
  assert.equal(management[1].authority.management, true); assert.equal(management[2].authority.management, true);
  assert.deepEqual(Object.keys(management[1].options).sort(), ['capabilities', 'selectTarget']);
});

const targets = () => [
  { targetId: 'discovered-a', application: 'Calculator\nlocal', window: 'Main\u0000window' },
  { targetId: 'discovered-b', application: 'WeChat', window: 'Visible window' }
];
function selection(f, candidates = targets()) {
  f.deps().appUseInvoke({ operation: 'read_visible' }, { selectWindow: () => 'forged-target' });
  return f.calls.at(-1).authority.selectWindow(candidates);
}
test('owner binding selects only a discovered target through native popup and clears its timer', async () => {
  const f = fixture(), options = await f.deps({ ownerManagement: true }).appUseOwner.bind({ capabilities: ['read_visible'] });
  const pending = options.selectTarget(targets()), menu = f.menus.at(-1);
  assert.equal(menu.options.window, f.sandbox.win);
  assert.equal(menu.template[0].label, 'Calculator local — Main window');
  assert.equal(f.timers.size, 1); assert.equal([...f.timers.values()][0].delay, 60000);
  menu.template[1].click({ targetId: 'forged-target' });
  assert.equal(await pending, 'discovered-b'); assert.equal(f.timers.size, 0);
  menu.options.callback(); menu.template[0].click();
  assert.equal(await pending, 'discovered-b', 'popup completion is single use');
});

test('ordinary AppUse window selection ignores a model-supplied selector', async () => {
  const f = fixture(), pending = selection(f), menu = f.menus[0];
  menu.template[0].click();
  assert.equal(await pending, 'discovered-a'); assert.equal(f.timers.size, 0);
});

for (const reason of ['dismiss', 'timeout', 'abort']) test(`native target selection ${reason} rejects and removes its timeout`, async () => {
  const f = fixture(), pending = selection(f), menu = f.menus[0];
  const rejected = assert.rejects(pending, { code: 'ABORTED' });
  if (reason === 'dismiss') menu.options.callback();
  else if (reason === 'timeout') [...f.timers.values()][0].callback();
  else f.controller.abort();
  await rejected;
  assert.equal(f.timers.size, 0);
  if (reason !== 'dismiss') assert.equal(menu.closed, true);
  menu.template[0].click();
});

test('native selection rechecks the Bot authority at click and rejects unavailable discovery', async () => {
  const f = fixture(), pending = selection(f);
  f.bot.permissionRevision++;
  f.menus[0].template[0].click();
  await assert.rejects(pending, { code: 'MAC_COMPUTER_AUTHORITY_REVOKED' });
  assert.equal(f.timers.size, 0);
  const empty = fixture(); await assert.rejects(selection(empty, []), { code: 'APP_USE_TARGET_UNAVAILABLE' });
  assert.equal(empty.menus.length, 0); assert.equal(empty.timers.size, 0);
  const unavailable = fixture(); unavailable.sandbox.win = null;
  await assert.rejects(selection(unavailable), { code: 'APP_USE_WINDOW_SELECTION_REQUIRED' });
  assert.equal(unavailable.menus.length, 0);
});

test('native popup failure removes timeout and does not return a target', async () => {
  const f = fixture(), error = new Error('popup unavailable');
  f.sandbox.Menu.buildFromTemplate = () => ({ popup() { throw error; } });
  await assert.rejects(selection(f), cause => cause === error);
  assert.equal(f.timers.size, 0);
});

test('native menu construction failure removes timeout and does not leave selection work behind', async () => {
  const f = fixture(), error = new Error('native menu cannot be constructed');
  f.sandbox.Menu.buildFromTemplate = () => { throw error; };
  await assert.rejects(selection(f), cause => cause === error);
  assert.equal(f.timers.size, 0);
});

test('management factory opens a trusted Bot/run scope with audited approval and lifecycle cleanup', async () => {
  const f = fixture(); assert.equal(f.managementFactories.length, 0);
  const management = f.sandbox.getAppUseManagement();
  assert.equal(f.sandbox.getAppUseManagement(), management); assert.equal(f.managementFactories.length, 1);
  const controller = new AbortController(), turn = management.openTurn({ botId: 'owned', runId: 'owner-run', signal: controller.signal, management: false, hostId: 'remote' });
  assert.deepEqual(Object.keys(turn).sort(), ['bind', 'close', 'list', 'receipt', 'receipts', 'resolve_receipt', 'revoke', 'stop_watch']);
  await turn.bind({ capabilities: ['read_visible'] });
  const authority = f.calls[0].authority;
  assert.equal(authority.botId, 'owned'); assert.equal(authority.runId, 'owner-run'); assert.equal(authority.hostId, 'local-host'); assert.equal(authority.management, true);
  await authority.approve({ id: 'host-receipt', title: 'Bind app' });
  const permission = f.permissionCalls[0];
  assert.equal(permission.request.name, 'app_use'); assert.equal(permission.run.id, 'owner-run'); assert.equal(permission.run.botId, 'owned'); assert.equal(permission.run.hostId, 'local-host');
  assert.equal(permission.signal, authority.signal);
  controller.abort(); assert.throws(permission.guard, { code: 'ABORTED' });
  await turn.close();
  assert.equal(f.sandbox.authorities.size, 0); assert.deepEqual(f.events.map(event => event[0]), ['app-close', 'computer-close']);
});

test('management openTurn rejects unsupported platform and unknown Bot before service creation', () => {
  const f = fixture(), management = f.sandbox.getAppUseManagement();
  for (const botId of ['missing', '../escape']) assert.throws(() => management.openTurn({ botId, runId: 'owner-run' }), { code: 'APP_USE_UNAVAILABLE' });
  f.sandbox.process.platform = 'linux';
  assert.throws(() => management.openTurn({ botId: 'owned', runId: 'owner-run' }), { code: 'APP_USE_UNAVAILABLE' });
  assert.equal(f.constructions.length, 0); assert.equal(f.sandbox.authorities.size, 0);
});

test('management IPC accepts only the workbench main frame and keeps stop available during shutdown', () => {
  const f = fixture(), handlers = new Map(), invoked = [];
  Object.assign(f.sandbox, {
    OWNER_SETTING_CHANNELS: new Set(), ownerSettingHandlers: new Map(), ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    unifiedProfileShutdownFence: false, executionClosing: false, profileWriteBlocked: false, inFlightWorkbenchIpc: new Set(),
    getAppUseManagement: () => ({ invoke: request => { invoked.push(request); return { ok: true }; } })
  });
  f.sandbox.handle = vm.runInContext('(() => {' + segment('  const handle = (channel, handler)', "  handle('mobile-web:status'") + '\nreturn handle; })()', f.sandbox);
  vm.runInContext(segment("  handle('app-use:manage'", "  handle('app-observation:capture'"), f.sandbox);
  const handler = handlers.get('app-use:manage'), event = { sender: f.sandbox.win.webContents, senderFrame: f.sandbox.win.webContents.mainFrame };
  assert.throws(() => handler({ sender: {}, senderFrame: event.senderFrame }, { action: 'bind' }), /拒绝/);
  assert.throws(() => handler({ sender: event.sender, senderFrame: {} }, { action: 'bind' }), /拒绝/);
  assert.equal(invoked.length, 0);
  assert.equal(handler(event, { action: 'list', botId: 'owned' }).ok, true);
  f.sandbox.executionClosing = true;
  f.sandbox.assertExecutionOpen = () => { throw Object.assign(new Error('closing'), { code: 'APP_SHUTTING_DOWN' }); };
  assert.throws(() => handler(event, { action: 'bind', botId: 'owned' }), { code: 'APP_SHUTTING_DOWN' });
  assert.equal(handler(event, { action: 'stop', botId: 'owned' }).ok, true);
  assert.deepEqual(invoked.map(request => request.action), ['list', 'stop']);
});

test('native bridge, explicit API tool lists and shutdown retain AppUse wiring', () => {
  const native = segment('async function runAgentChat(', '\nfunction runNativeBrowserChat(');
  assert.match(native, /invoke: deps\.macComputerInvoke, appUseInvoke: deps\.appUseInvoke/);
  const browser = segment('function browserToolOptions(', '\nfunction runApiQueuedTask(');
  assert.match(browser, /'mac_computer','app_use'/);
  assert.match(source, /allowedTools: \[\.\.\.SETTINGS_TOOL_NAMES,[^\n]*'mac_computer', 'app_use'/);
  const shutdown = source.slice(source.indexOf("app.on('before-quit'"));
  assert(shutdown.indexOf('await appUseManagement?.close();') >= 0);
  assert(shutdown.indexOf('await appUseManagement?.close();') < shutdown.indexOf('await appUseService?.close();'));
  assert(shutdown.indexOf('await appUseService?.close();') >= 0);
  assert(shutdown.indexOf('await appUseService?.close();') < shutdown.indexOf('await desktopPluginHost?.close();'));
  const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  assert.match(preload, /appUseManage: req => ipcRenderer\.invoke\('app-use:manage', req\)/);
});


test('retained receipt access is owner-only host authority and never a model dependency', () => {
  const f = fixture(), owner = f.deps({ ownerManagement: true }).appUseOwner;
  const ref = { bindingId: 'binding', revision: 2, journalEpoch: 1, requestId: 'app-use:1:test', digest: 'a'.repeat(64) };
  owner.receipts(ref); owner.receipt(ref); owner.resolve_receipt({ ...ref, resolution: 'dismissed', statement: 'owner note' });
  assert.deepEqual(f.calls.map(call => call.tool), ['receipts', 'receipt', 'resolve_receipt']);
  for (const call of f.calls) { assert.equal(call.authority.management, true); assert.equal(call.authority.botId, 'owned'); assert.equal(call.authority.runId, 'run'); }
  assert.equal(Object.hasOwn(f.deps(), 'appUseOwner'), false);
});

test('owner journal-only management close carries a local cleanup scope', async () => {
  const f = fixture(), management = f.sandbox.getAppUseManagement();
  const turn = management.openTurn({ botId: 'owned', runId: 'owner-readback', signal: new AbortController().signal, action: 'receipt' });
  turn.receipt({ bindingId: 'binding', revision: 2 }); await turn.close();
  const scope = f.events.find(event => event[0] === 'app-close')[1];
  assert.equal(scope.journalOnly, true); assert.equal(scope.botId, 'owned'); assert.equal(scope.runId, 'owner-readback');
});
